import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getCurrentUser } from '@/lib/auth-utils'
import { validateScheduling } from '@/lib/scheduling'
import { audit, AuditAction } from '@/lib/audit'
import { computePostRentalView } from '@/lib/post-rental/admin-view'
import { isSettableOrderStatus, orderStatusErrorResponse, setOrderStatus, type SettableOrderStatus } from '@/lib/orders/set-order-status'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser()

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (user.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const { id } = await params

    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        orderItems: true,
        postType: true,
        // The admin page previews "Remove out-of-area fee" with the order's
        // promo rule (lib/orders/ooa-waive-rules.ts repriceWithoutFee).
        promoCode: {
          select: { code: true, isActive: true, discountType: true, discountValue: true },
        },
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            stripeCustomerId: true,
            role: true,
            isServiceAreaExempt: true,
            invoiceBilling: true,
            postRentalChargedFrom: true,
          },
        },
        // Whoever paid for the order (placedBy ?? user) decides how a failed
        // out-of-area pickup half is retried: a card charge, or a line on
        // their next invoice (lib/orders/out-of-area-charge.ts routes on the
        // payer's CURRENT flag, so the admin page labels the button by it).
        placedBy: {
          // postRentalChargedFrom: the same payer decides post rental.
          select: { id: true, fullName: true, email: true, invoiceBilling: true, postRentalChargedFrom: true, stripeCustomerId: true },
        },
        // Broker billing: the broker this agent's order is billed to. When
        // set it is the payer (billedTo ?? placedBy ?? user) everywhere.
        billedTo: {
          select: { id: true, fullName: true, email: true, invoiceBilling: true, postRentalChargedFrom: true, stripeCustomerId: true },
        },
        // The invoice the order itself was bundled on, and the (usually
        // later) invoice its out-of-area pickup half was billed on — Ryan,
        // 2026-09-28, so the admin page can name the invoice a pickup is on.
        invoice: {
          select: { id: true, invoiceNumber: true, status: true },
        },
        ooaPickupInvoice: {
          select: { id: true, invoiceNumber: true, status: true, paidAt: true },
        },
        installation: {
          select: {
            id: true,
            installedAt: true,
            status: true,
            removalDate: true,
            removedAt: true,
          },
        },
        postRentalCharges: {
          orderBy: { periodStart: 'desc' },
          // The invoice an invoice account's rental was billed on.
          include: { invoice: { select: { id: true, invoiceNumber: true } } },
        },
      },
    })

    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    }

    // Computed admin-view block: status badge + next-charge preview + history.
    const postRental = computePostRentalView({
      order,
      installation: order.installation,
      user: order.user,
      // Rental goes by the account that pays (billedTo ?? placedBy ?? user).
      payer: (() => {
        const p = order.billedTo ?? order.placedBy ?? order.user
        return {
          id: p.id,
          name: p.fullName || p.email,
          placedForAgent: !!(order.billedTo ?? order.placedBy),
          postRentalChargedFrom: p.postRentalChargedFrom,
          invoiceBilling: p.invoiceBilling,
        }
      })(),
      charges: order.postRentalCharges,
      now: new Date(),
    })

    return NextResponse.json({ order, postRental })
  } catch (error) {
    console.error('Error fetching order:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser()

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (user.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const { id } = await params
    const body = await request.json()

    const updateData: Record<string, any> = {}
    let newStatus: SettableOrderStatus | null = null

    if (body.status) {
      // Cancelling is never a bare status flip: a paid order cancelled here
      // was never refunded (and the Refund button then hid itself), which
      // became a bank dispute (Ryan, 2026-11-09); an unpaid one skipped the
      // Stripe/inventory cleanup and could still be swept onto an invoice.
      // The Cancel Order / Refund Order flows handle both properly.
      if (body.status === 'cancelled') {
        return NextResponse.json(
          { error: 'Use Cancel Order or Refund Order to cancel an order.', code: 'USE_CANCEL_FLOW' },
          { status: 400 }
        )
      }
      if (!isSettableOrderStatus(body.status)) {
        return NextResponse.json({ error: 'Invalid status' }, { status: 400 })
      }
      // Applied through the same path as the orders list
      // (lib/orders/set-order-status.ts), before the other fields so a refused
      // change (cancelled order) changes nothing. Setting it here as a bare
      // column meant an order completed from its own page never got an
      // active install (Ryan, 2026-12-04).
      newStatus = body.status
    }

    if (body.payment_status) {
      updateData.paymentStatus = body.payment_status
    }

    // propertyZip override on admin edit. The service-area gate is NOT
    // re-applied — admins are trusted to override intentionally — but we log a
    // WARN audit when the customer is non-exempt so there's a paper trail of
    // who pushed an order outside the normal coverage rules.
    if (typeof body.property_zip === 'string' && body.property_zip.trim()) {
      const newZip = body.property_zip.trim().slice(0, 5)
      const existing = await prisma.order.findUnique({
        where: { id },
        select: {
          propertyZip: true,
          user: { select: { id: true, role: true, isServiceAreaExempt: true } },
        },
      })
      if (existing && existing.propertyZip !== newZip) {
        const owner = existing.user
        // Mirrors lib/service-area.ts — only the per-account flag exempts.
        // Brokers are no longer exempt by role, so an admin ZIP override on a
        // broker order must raise the WARN audit again.
        const isExempt = owner.isServiceAreaExempt
        if (!isExempt) {
          await audit({
            actor: { id: user.id, email: user.email, role: user.role },
            action: AuditAction.ServiceAreaBlock, // WARN: admin override on non-exempt user's ZIP
            targetType: 'order',
            targetId: id,
            metadata: {
              warn: 'admin_zip_override_no_regate',
              from: existing.propertyZip,
              to: newZip,
              ownerUserId: owner.id,
            },
            request,
          })
        }
        updateData.propertyZip = newZip
      }
    }

    if (body.scheduled_date) {
      // Same business rules apply to admin-initiated schedule changes —
      // support can't "fix a date" past the 4pm cutoff via this route.
      // Override escape hatch: pass override_schedule: true. Override use
      // is audit-logged below so there's a paper trail of who bypassed
      // the cutoff for which order.
      if (!body.override_schedule) {
        const dateStr =
          typeof body.scheduled_date === 'string' && body.scheduled_date.length >= 10
            ? body.scheduled_date.slice(0, 10)
            : null
        const scheduleCheck = validateScheduling({ requestedDate: dateStr, isExpedited: false })
        if (!scheduleCheck.ok) {
          return NextResponse.json(
            { error: scheduleCheck.error, code: scheduleCheck.code },
            { status: 400 }
          )
        }
      } else {
        await audit({
          actor: { id: user.id, email: user.email, role: user.role },
          action: AuditAction.OrderCancel, // reusing as 'order admin op'; no dedicated 'order.schedule_override' yet
          targetType: 'order',
          targetId: id,
          metadata: {
            action: 'schedule_override',
            new_scheduled_date: body.scheduled_date,
            override_reason: typeof body.override_reason === 'string' ? body.override_reason.slice(0, 500) : null,
          },
          request,
        })
      }
      updateData.scheduledDate = new Date(body.scheduled_date)
    }

    // No charge on Completed here: this page collects with Charge Card.
    if (newStatus) await setOrderStatus(id, newStatus, { chargeOnCompletion: false })

    const include = {
      orderItems: true,
      postType: true,
      user: {
        select: {
          id: true,
          fullName: true,
          email: true,
          phone: true,
        },
      },
    } as const
    const order = Object.keys(updateData).length
      ? await prisma.order.update({ where: { id }, data: updateData, include })
      : await prisma.order.findUniqueOrThrow({ where: { id }, include })

    return NextResponse.json({ order })
  } catch (error) {
    const known = orderStatusErrorResponse(error)
    if (known) return NextResponse.json(known.body, { status: known.status })
    console.error('Error updating order:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
