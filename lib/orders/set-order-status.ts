import { Prisma, type Order } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { sendInstallationCompleteEmail } from '@/lib/email'
import { createOrderNotification } from '@/lib/notifications'
import { chargePaymentMethod, stripe } from '@/lib/stripe'
import { isInvoicePathOrder } from '@/lib/orders/service-area-lock'
import { payerIdOf } from '@/lib/orders/effective-payer'

export const SETTABLE_ORDER_STATUSES = ['pending', 'confirmed', 'scheduled', 'in_progress', 'completed'] as const
export type SettableOrderStatus = (typeof SETTABLE_ORDER_STATUSES)[number]

export function isSettableOrderStatus(s: unknown): s is SettableOrderStatus {
  return typeof s === 'string' && (SETTABLE_ORDER_STATUSES as readonly string[]).includes(s)
}

export class OrderStatusError extends Error {
  constructor(public code: 'not_found' | 'cancelled') {
    super(code === 'cancelled' ? "This order was cancelled, so its status can't be changed." : 'Order not found')
  }
}

/** Both status routes answer an OrderStatusError the same way. */
export function orderStatusErrorResponse(err: unknown): { status: number; body: { error: string; code: string } } | null {
  if (!(err instanceof OrderStatusError)) return null
  return { status: err.code === 'cancelled' ? 409 : 404, body: { error: err.message, code: err.code } }
}

/**
 * An admin changing an order's status, from the orders list or the order page.
 * Both have to run this: Completed is what creates the order's active install
 * (the Active Posts list, Currently Deployed, the removal-request picker) and
 * moves its riders and lockboxes out of storage. The order page's status
 * dropdown used to save through a route that only changed the label, so
 * orders completed there never got an install, and the post was missing from
 * everywhere it should show (Ryan, 2026-12-04: Semonin, 7501 Nicole Court).
 *
 * chargeOnCompletion: whether Completed also charges an unpaid card order.
 * The orders list always has (it has no Charge Card button). The order page
 * never did and still doesn't: it has its own Charge Card button, and an
 * automatic charge next to it could run at the same moment as a click on it,
 * or as a Cancel Order click, and charge twice or charge a cancelled order.
 *
 * Cancelling is not a status here; it goes through the Cancel Order / Refund
 * Order flows, which handle the payment.
 */
export async function setOrderStatus(
  id: string,
  status: SettableOrderStatus,
  { chargeOnCompletion: charge }: { chargeOnCompletion: boolean },
) {
  // A cancelled order stays cancelled. Its payment was refunded or released
  // and its items went back to storage, so moving it to Completed charged the
  // full total again and put a phantom post up. Conditional, so a cancel that
  // lands at the same moment can't be overwritten either.
  const moved = await prisma.order.updateMany({
    where: { id, status: { not: 'cancelled' } },
    data: { status },
  })
  if (moved.count === 0) {
    const exists = await prisma.order.findUnique({ where: { id }, select: { id: true } })
    throw new OrderStatusError(exists ? 'cancelled' : 'not_found')
  }

  const order = await prisma.order.findUniqueOrThrow({
    where: { id },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          name: true,
          fullName: true,
          stripeCustomerId: true,
          // CRITICAL: must be selected so the completed branch can
          // refuse to auto-charge invoice-billing customers. Their cards
          // may only be charged via the customer-initiated Stripe Payment
          // Link on a bundled invoice — never automatically here.
          invoiceBilling: true,
        },
      },
      orderItems: true,
    },
  })

  // Create notification for status change (skip pending as that's initial state)
  if (status !== 'pending') {
    try {
      await createOrderNotification(
        order.userId,
        order.orderNumber,
        order.id,
        status
      )
    } catch (notifError) {
      console.error('Error creating notification:', notifError)
    }
  }

  // If order is completed, charge customer and create installation record
  if (status === 'completed') {
    // Invoice-billing customers are NEVER auto-charged on completion.
    // Their orders are placed with paymentStatus='pending_invoice' and
    // must stay that way so they roll up into the next bundled invoice
    // generated from /admin/invoices or the broker's self-serve flow.
    // The only path that may charge their card is the customer-initiated
    // Stripe Payment Link on a bundled invoice — never an admin button.
    //
    // Previously this branch only gated on `paymentStatus !== 'succeeded'`,
    // which matched 'pending_invoice' and silently auto-charged invoice
    // customers when admin clicked Complete. Double-billed them once the
    // order also appeared on their invoice + enrolled them in the
    // post-rental cron's daily auto-charges.
    //
    // Read off the ORDER and its PAYER, not order.user: on a team_admin's
    // on-behalf order, order.user is the agent while the broker is the
    // payer. Gating on the agent's flag charged the agent's card for an
    // order sitting on the broker's invoice and knocked it off the invoice
    // path — its out-of-area pickup half would then go to a card too.
    //
    // The card charged below is the PAYER's too (billedTo ?? placedBy ??
    // user). It used to be order.user's, so a team_admin's on-behalf order —
    // or a broker-billed agent's — whose payer isn't invoice-billed charged
    // the AGENT's card on completion.
    const payerId = payerIdOf(order)
    const payerUser =
      payerId === order.userId
        ? order.user
        : await prisma.user.findUnique({
            where: { id: payerId },
            select: { invoiceBilling: true, stripeCustomerId: true },
          })
    const payerInvoiceBilling = !!payerUser?.invoiceBilling
    if (!charge) {
      // Order page: collected with its Charge Card button, never here.
    } else if (isInvoicePathOrder(order) || payerInvoiceBilling) {
      console.log(
        `Order ${order.orderNumber}: skipping auto-charge — billed by invoice. ` +
        `Order will be bundled onto the next invoice (paymentStatus stays as '${order.paymentStatus}').`
      )
    } else {
      // Logs and never throws: a failed charge must not block the install.
      await chargeOnCompletion(order, payerId, payerUser?.stripeCustomerId ?? null)
    }

    // Cancelled while the charge was running: no post goes up for it. (A
    // charge that went through anyway is recorded, so its Refund shows.)
    const now = await prisma.order.findUnique({ where: { id }, select: { status: true } })
    if (now?.status === 'cancelled') {
      console.error(`Order ${order.orderNumber} was cancelled while being completed; no install created`)
      return order
    }

    // Check if installation already exists
    const existingInstallation = await prisma.installation.findUnique({
      where: { orderId: id },
    })

    if (!existingInstallation) {
      let installation
      try {
        installation = await prisma.installation.create({
          data: {
            orderId: order.id,
            userId: order.userId,
            propertyAddress: order.propertyAddress,
            propertyCity: order.propertyCity,
            propertyState: order.propertyState,
            propertyZip: order.propertyZip,
            status: 'active',
          },
        })
      } catch (err) {
        // Completed picked twice at once: the other request made the install
        // (orderId is unique) and is moving the items and sending the email.
        if (isUniqueViolation(err)) return order
        throw err
      }

      // Create InstallationRider and InstallationLockbox records from order items
      for (const item of order.orderItems) {
        // Handle riders
        if (item.itemType === 'rider') {
          const isRental = item.itemCategory === 'rental'
          let riderId = item.riderId

          // If no direct riderId, try to get it from customer's rider
          if (!riderId && item.customerRiderId) {
            const customerRider = await prisma.customerRider.findUnique({
              where: { id: item.customerRiderId },
            })
            riderId = customerRider?.riderId || null
          }

          if (riderId) {
            await prisma.installationRider.create({
              data: {
                installationId: installation.id,
                riderId,
                isRental,
              },
            })

            // Update customer's rider status if from storage
            if (item.customerRiderId && item.itemCategory === 'storage') {
              await prisma.customerRider.update({
                where: { id: item.customerRiderId },
                data: { inStorage: false },
              })
            }
          }
        }

        // Handle lockboxes
        if (item.itemType === 'lockbox') {
          const isRental = item.itemCategory === 'rental'
          let lockboxTypeId: string | null = null
          let code: string | null = null

          // Get lockbox type from customer's lockbox
          if (item.customerLockboxId) {
            const customerLockbox = await prisma.customerLockbox.findUnique({
              where: { id: item.customerLockboxId },
            })
            lockboxTypeId = customerLockbox?.lockboxTypeId || null
            code = customerLockbox?.code || null

            // Update customer's lockbox status if from storage
            if (item.itemCategory === 'storage') {
              await prisma.customerLockbox.update({
                where: { id: item.customerLockboxId },
                data: { inStorage: false },
              })
            }
          } else {
            // No inventory link (rental, at-property/pickup, or a typed-in
            // box): resolve the type from what the order actually says.
            // This used to hardcode Sentrilock/Supra for EVERY such item, so
            // a "Mechanical Lockbox Rental" showed up on the removal request
            // as a phantom "Sentrilock/Supra — (no code on file)" alongside
            // the real rental — installers went looking for two boxes
            // (Ryan, 2026-08-14). The code the agent typed lives on
            // customValue; carry it too instead of dropping it.
            const wantSentri = /sentri|supra/i.test(item.description)
            const activeTypes = await prisma.lockboxType.findMany({ where: { isActive: true } })
            const pick = (pred: (n: string) => boolean) => activeTypes.find(t => pred(t.name.toLowerCase()))
            const chosen = wantSentri
              ? pick(n => /sentri|supra/.test(n))
              : isRental
                ? pick(n => /mechanical/.test(n) && /rental/.test(n)) ?? pick(n => /mechanical/.test(n))
                : pick(n => /mechanical/.test(n) && !/rental/.test(n)) ?? pick(n => /mechanical/.test(n))
            lockboxTypeId = chosen?.id || null
            code = item.customValue || null
          }

          if (lockboxTypeId) {
            await prisma.installationLockbox.create({
              data: {
                installationId: installation.id,
                lockboxTypeId,
                isRental,
                code,
                // WHY: link back to inventory CustomerLockbox so SR emails can show live code/serial
                customerLockboxId: item.customerLockboxId ?? null,
              },
            })
          }
        }
      }

      // Send completion email to customer — gated on emailOrderConfirmations pref.
      try {
        await sendInstallationCompleteEmail(
          order.user.email,
          order.user.fullName || order.user.name || 'Customer',
          `${order.propertyAddress}, ${order.propertyCity}, ${order.propertyState} ${order.propertyZip}`,
          order.userId,
        )
      } catch (emailError) {
        console.error('Error sending completion email:', emailError)
      }
    }
  }

  return order
}

type ChargeableOrder = Pick<
  Order,
  'id' | 'orderNumber' | 'propertyAddress' | 'total' | 'paymentStatus' | 'paymentIntentId' | 'refundId' | 'refundInitiatedAt' | 'cancelledAt'
>

/**
 * Charges the payer's default card for an order nothing has been collected on
 * yet. Every guard here is a way this used to charge someone who'd already paid:
 * - Only 'pending' or 'failed', and never once a refund or cancel has touched
 *   the order. Anything else ('refunded', 'processing', 'succeeded') means the
 *   money already moved or is moving.
 * - If the order already has a PaymentIntent (its checkout charge), Stripe is
 *   asked what happened to it first. A succeeded or still-live one would have
 *   been paid twice. A cart PaymentIntent shared by several orders is never
 *   re-charged for just one of them; that goes through Charge Card.
 * - The order is claimed ('processing') before Stripe is called, so two clicks,
 *   or the orders list and the order page at once, can't both charge.
 * Logs and returns on any problem; completing the install must not fail on it.
 */
async function chargeOnCompletion(order: ChargeableOrder, payerId: string, payerStripeCustomerId: string | null) {
  const tag = `Order ${order.orderNumber}`
  if (order.paymentStatus !== 'pending' && order.paymentStatus !== 'failed') return
  if (order.refundId || order.refundInitiatedAt || order.cancelledAt) {
    console.log(`${tag}: not charging on completion, it was refunded or cancelled before`)
    return
  }

  try {
    if (order.paymentIntentId) {
      const sharing = await prisma.order.count({ where: { paymentIntentId: order.paymentIntentId } })
      if (sharing > 1) {
        console.log(`${tag}: not charging on completion, its checkout payment ${order.paymentIntentId} covers ${sharing} orders; use Charge Card`)
        return
      }
      const existing = await stripe.paymentIntents.retrieve(order.paymentIntentId)
      if (existing.status === 'succeeded') {
        // Paid at checkout and the webhook never landed: record it, don't charge.
        await prisma.order.updateMany({
          where: { id: order.id, paymentStatus: order.paymentStatus, paymentIntentId: order.paymentIntentId },
          data: { paymentStatus: 'succeeded', paidAt: new Date() },
        })
        console.log(`${tag}: checkout payment ${existing.id} had already succeeded; marked paid, no new charge`)
        return
      }
      if (existing.status !== 'requires_payment_method' && existing.status !== 'canceled') {
        console.log(`${tag}: not charging on completion, checkout payment ${existing.id} is still ${existing.status}`)
        return
      }
    }

    const card = await prisma.paymentMethod.findFirst({ where: { userId: payerId, isDefault: true } })
    if (!card || !payerStripeCustomerId) {
      console.log(`${tag}: no card on file for the payer, skipping charge`)
      return
    }

    const claim = await prisma.order.updateMany({
      where: {
        id: order.id,
        paymentStatus: order.paymentStatus,
        paymentIntentId: order.paymentIntentId,
        status: { not: 'cancelled' },
        cancelledAt: null,
        refundId: null,
        refundInitiatedAt: null,
      },
      data: { paymentStatus: 'processing' },
    })
    if (claim.count === 0) {
      console.log(`${tag}: payment changed while completing (another request is charging it), skipping`)
      return
    }

    let charged
    try {
      charged = await chargePaymentMethod(
        payerStripeCustomerId,
        card.stripePaymentMethodId,
        Math.round(Number(order.total) * 100),
        `Order ${order.orderNumber} - ${order.propertyAddress}`,
        { orderId: order.id, orderNumber: order.orderNumber },
      )
    } catch (chargeError) {
      console.error(`${tag}: charge on completion failed`, chargeError)
      // The declined PaymentIntent is NOT put on the order: its
      // payment_intent.payment_failed webhook would then match this order and
      // put its items back in storage while the post is going up.
      await prisma.order.updateMany({
        where: { id: order.id, paymentStatus: 'processing' },
        data: { paymentStatus: 'failed' },
      })
      return
    }

    try {
      await prisma.order.update({
        where: { id: order.id },
        data:
          charged.status === 'succeeded'
            ? { paymentStatus: 'succeeded', paymentIntentId: charged.id, paidAt: new Date() }
            : // Still settling at Stripe: the payment_intent webhook finishes it by this id.
              { paymentStatus: 'processing', paymentIntentId: charged.id },
      })
      console.log(`${tag}: charged on completion, ${charged.id} ${charged.status}`)
    } catch (dbError) {
      console.error(`${tag}: CHARGED ${charged.id} (${charged.status}) BUT COULD NOT RECORD IT ON THE ORDER`, dbError)
    }
  } catch (err) {
    console.error(`${tag}: charge on completion stopped`, err)
  }
}

function isUniqueViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return true
  const e = err as { code?: string; cause?: { name?: string }; message?: string } | null
  return e?.code === '23505' || e?.cause?.name === 'UniqueConstraintViolation' || /UniqueConstraintViolation|23505/.test(String(e?.message ?? ''))
}
