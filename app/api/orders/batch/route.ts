import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { compressImageDataUri } from '@/lib/images/compress'
import { getCurrentUser, generateOrderNumber } from '@/lib/auth-utils'
import { createPaymentIntent, createCustomer, getStripeErrorMessage, stripe } from '@/lib/stripe/server'
import { computeOrderPricing, computeFlatFeePricing, FLAT_FEE_BASE, isTaxExemptPostType, postRentalApplies } from '@/lib/orders/pricing'
import { applyPickupFeePolicy } from '@/lib/orders/pickup-fee'
import { isPickupFeeWaivedForPayer } from '@/lib/orders/pickup-fee-waiver'
import { claimHoldsInTx, HoldConflictError, releaseHolds, describeHoldItems, type HoldClaim } from '@/lib/inventory-holds'
import { validateScheduling } from '@/lib/scheduling'
import crypto from 'node:crypto'
import { audit, AuditAction } from '@/lib/audit'
import { resolveServiceArea, type ResolveResult } from '@/lib/service-area'
import type { HoldItemType } from '@prisma/client'
import { sendOrderConfirmationEmail, sendAdminOrderNotification } from '@/lib/email'
import { resolveAssignedAgent } from '@/lib/orders/assigned-agent'
import { getBilledToContact, resolveActiveBillToBroker } from '@/lib/orders/effective-payer'
import { allowedInventoryOwnerIds, checkInventoryOwnership, describeInventoryFailures } from '@/lib/orders/inventory-ownership'

type HoldConflict = {
  code: string
  item_type: HoldItemType | null
  item_id: string | null
  hold_id: string | null
  label?: string
}

const GENERIC_ITEM_NAME: Record<HoldItemType, string> = {
  sign: 'a sign',
  rider: 'a rider',
  lockbox: 'a lockbox',
}

/**
 * Turn raw hold-conflict codes into a sentence that NAMES the offending item.
 * Before this, checkout failures rendered the bare string "item_unavailable"
 * in the cart, so an agent had no idea which of their items blocked the order
 * (Ryan, 2026-07-24: "can we have whatever it's stating it's unable to add be
 * selected... such as 'coming soon rider' unable to be added").
 *
 * `hold_lost` is by far the most common in practice: reservations last 15
 * minutes, and editing a cart row can easily outlast that — so it gets copy
 * that says what actually happened rather than implying someone took the item.
 */
async function describeConflicts(conflicts: HoldConflict[]): Promise<{
  conflicts: HoldConflict[]
  message: string
}> {
  const labels = await describeHoldItems(
    conflicts
      .filter((c): c is HoldConflict & { item_type: HoldItemType; item_id: string } =>
        !!c.item_type && !!c.item_id
      )
      .map((c) => ({ itemType: c.item_type, itemId: c.item_id }))
  ).catch(() => new Map<string, string>())

  const withLabels = conflicts.map((c) => ({
    ...c,
    label:
      (c.item_type && c.item_id ? labels.get(`${c.item_type}:${c.item_id}`) : undefined) ??
      (c.item_type ? GENERIC_ITEM_NAME[c.item_type] : 'An item'),
  }))

  const names = Array.from(new Set(withLabels.map((c) => c.label))).filter(Boolean)
  const nameList =
    names.length === 1
      ? names[0]
      : names.length === 2
        ? `${names[0]} and ${names[1]}`
        : `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`

  // All conflicts in one response share a stage, so the first code is
  // representative for the headline copy.
  const code = withLabels[0]?.code ?? 'item_unavailable'
  let message: string
  switch (code) {
    case 'hold_lost':
    case 'item_gone':
      message = `Your 15-minute reservation on ${nameList} ran out, so it couldn't be added. Nothing was charged — open the order, re-pick the item, and check out again.`
      break
    case 'agent_reassigned':
      message = `${nameList} was reassigned to a different agent while this order sat in the cart, so it couldn't be added. Nothing was charged — re-pick and try again.`
      break
    case 'already_assigned':
      message = `${nameList} is already out on another property, so it couldn't be added. Nothing was charged — re-pick and try again.`
      break
    default:
      message = `${nameList} is reserved on another order right now, so it couldn't be added. Nothing was charged — re-pick and try again.`
  }

  return { conflicts: withLabels, message }
}

/**
 * Batch order placement. The cart hits this endpoint once with N orders
 * so the customer's card is hit with a SINGLE combined charge instead of
 * N separate transactions on their statement.
 *
 * - All N orders share one PaymentIntent (Order.paymentIntentId)
 * - The webhook's payment_intent.succeeded handler already uses findMany
 *   to update every order with that PI id together
 * - Inventory updates happen per-order inside the same transaction as
 *   order creation
 * - If the bank requires 3DS, returns client_secret so the cart can call
 *   stripe.handleNextAction() to finish authentication
 */

type BatchOrderBody = {
  property_type: string
  property_address: string
  property_city: string
  property_state?: string
  property_zip: string
  installation_location?: string
  installation_location_image?: string
  installation_notes?: string
  is_gated_community?: boolean
  gate_code?: string
  has_marker_placed?: boolean
  street_numbers_visible?: boolean
  sign_orientation?: string
  sign_orientation_other?: string
  post_type?: string
  items: Array<{
    item_type: string
    item_category?: string
    description: string
    quantity: number
    unit_price: number
    total_price: number
    customer_sign_id?: string
    customer_rider_id?: string
    customer_lockbox_id?: string
    customer_brochure_box_id?: string
    custom_value?: string
    // Map of inventory-field-name (customer_sign_id | customer_rider_id |
    // customer_lockbox_id) -> InventoryHold.id acquired earlier in the cart.
    // Absent => fall back to the blind inStorage flip (brochure boxes or
    // pre-holds-rollout carts).
    hold_ids?: Record<string, string>
  }>
  requested_date?: string
  is_expedited?: boolean
  placed_for_agent_name?: string
  // Per-row agreement to the split out-of-area fee, captured in the wizard
  // when the row was added to the cart.
  service_area_fee_agreed?: boolean
}

// Field-to-itemType map for hold_ids: the cart sends the inventory column
// name as the key so the client doesn't have to know about HoldItemType.
const HOLD_FIELD_TO_TYPE: Record<string, HoldItemType> = {
  customer_sign_id: 'sign',
  customer_rider_id: 'rider',
  customer_lockbox_id: 'lockbox',
}

export async function POST(request: NextRequest) {
  try {
    const actor = await getCurrentUser()
    if (!actor) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await request.json()
    const orders: BatchOrderBody[] = body.orders || []
    let paymentMethodId: string | undefined = body.payment_method_id
    const cartSessionId: string | null = typeof body.cart_session_id === 'string' ? body.cart_session_id : null

    // Broker billing (Ryan, 2026-11-05): an agent with "bill to broker" on is
    // billed to that broker — the broker's invoice, or the broker's card.
    // Every order in the cart stamps billedToUserId and never changes it.
    // `payer` is the wallet everywhere below (invoice flag, Stripe customer,
    // card, flat fee, pickup waiver, service-area exemption); the orders are
    // still the actor's.
    // Only while the agent is still on that broker's roster (see
    // resolveActiveBillToBroker) — a removed agent pays for themselves.
    const billing = await resolveActiveBillToBroker(actor)
    const broker = billing?.broker ?? null
    const payer = broker ?? actor
    const billedToUserId: string | null = broker?.id ?? null
    // The agent's roster name, stamped as placedForAgentName so the broker's
    // per-agent invoices include these orders.
    const billedAgentRosterName: string | null = billing?.rosterName ?? null

    // Invoice-billing accounts (admin-toggled at /admin/customers/[id]) skip
    // the Stripe charge at checkout entirely. Orders are saved as
    // pending_invoice and bundled later by an admin from /admin/invoices.
    const isInvoiceBilling = !!payer.invoiceBilling

    if (!Array.isArray(orders) || orders.length === 0) {
      return NextResponse.json({ error: 'Batch must contain at least one order' }, { status: 400 })
    }
    // Broker-billed card cart: charge the BROKER's default card. The agent's
    // own cards belong to the agent's Stripe customer, so any client-sent
    // payment_method_id is ignored. No default card = refuse up front.
    if (broker && !isInvoiceBilling) {
      const brokerCard = await prisma.paymentMethod.findFirst({
        where: { userId: broker.id, isDefault: true },
        select: { stripePaymentMethodId: true },
      })
      if (!brokerCard || !broker.stripeCustomerId) {
        return NextResponse.json(
          {
            error: `Your orders are billed to ${broker.fullName || broker.name || 'your broker'}, but there's no card on file for them. Please contact Pink Posts.`,
            code: 'broker_no_card',
          },
          { status: 400 }
        )
      }
      paymentMethodId = brokerCard.stripePaymentMethodId
    }
    if (!isInvoiceBilling && !paymentMethodId) {
      return NextResponse.json({ error: 'payment_method_id is required' }, { status: 400 })
    }

    // ---- Step 1: validate and compute pricing for each order ----
    type Computed = {
      orderBody: BatchOrderBody
      pricing: ReturnType<typeof computeOrderPricing>
      postTypeId: string | null
      // Holds claimed during checkout (one entry per item that came with a hold_id).
      claims: HoldClaim[]
      // Service-area resolution for this order (surcharge winner is carried to OrderItem create).
      serviceArea: ResolveResult
      // Cents that actually land in THIS order's surcharge OrderItem (the
      // install half), and the remainder collected when removal is scheduled.
      surchargeItemCents: number
      secondChargeCents: number
    }
    const computed: Computed[] = []

    // Service-area gate runs per-order. ANY out_of_area aborts the whole batch
    // so the customer's card isn't charged for a partially-doomed cart.
    const saBlocks: Array<{ orderIndex: number; zip: string; reason?: string; contactPhone?: string }> = []
    // Rows carrying an out-of-area fee whose agreement box was never ticked.
    const consentMissing: number[] = []

    // Loop-invariant: the cart is always placed by the actor under their own
    // account, so the allow-list is the same for every row. Resolved once --
    // it now hits the DB to look up any linked brokerage pool, and a 20-row
    // cart was otherwise repeating that lookup 20 times.
    const batchAllowedOwners = await allowedInventoryOwnerIds({
      orderUserId: actor.id,
      actorId: actor.id,
    })
    // The payer is the wallet for every row, so the pickup-fee waiver is too.
    const pickupFeeWaived = await isPickupFeeWaivedForPayer(payer.id)

    for (let i = 0; i < orders.length; i++) {
      const o = orders[i]
      if (!o.items || o.items.length === 0) {
        return NextResponse.json({ error: `Order ${i + 1} has no items` }, { status: 400 })
      }
      // Sign-pickup fee, re-derived from the sign lines (the cart row's own
      // fee line was priced in the browser and is never trusted).
      const pickupPolicy = applyPickupFeePolicy(o.items, { waived: pickupFeeWaived })
      if (pickupPolicy.error) {
        return NextResponse.json(
          { error: `Order ${i + 1}: ${pickupPolicy.error}`, code: 'pickup_address_required', order_index: i },
          { status: 400 }
        )
      }
      o.items = pickupPolicy.items
      if (!o.property_address || !o.property_city || !o.property_zip || !o.property_type) {
        return NextResponse.json({ error: `Order ${i + 1} is missing a required property field` }, { status: 400 })
      }

      // INVENTORY OWNERSHIP — same gate as the single-order and edit routes.
      // The cart is always placed by the actor under their own account, so the
      // allowlist is just them. Holds cover contention for rows that carry a
      // hold_id, but the blind-flip fallback (brochure boxes, pre-holds carts)
      // had no ownership check at all. See lib/orders/inventory-ownership.ts.
      const batchInventoryFailures = await checkInventoryOwnership(o.items, batchAllowedOwners)
      if (batchInventoryFailures.length > 0) {
        console.warn('[orders/batch] inventory ownership check failed', {
          actorId: actor.id,
          orderIndex: i,
          failures: batchInventoryFailures.map((f) => ({ field: f.field, id: f.id, reason: f.reason })),
        })
        return NextResponse.json(
          {
            error: `Order ${i + 1}: ${describeInventoryFailures(batchInventoryFailures)}`,
            code: 'inventory_unavailable',
            order_index: i,
          },
          { status: 400 }
        )
      }

      // Service-area gate. The payer is the wallet → exemption check is on
      // the payer (the actor, or the broker for a broker-billed agent).
      const effectiveUser = {
        id: payer.id,
        role: payer.role,
        isServiceAreaExempt: payer.isServiceAreaExempt ?? false,
      }
      const sa = await resolveServiceArea({
        zip: o.property_zip,
        user: effectiveUser,
        address: {
          street: o.property_address,
          city: o.property_city,
          state: o.property_state ?? 'KY',
          zip: o.property_zip,
        },
      })
      if (sa.tier === 'out_of_area') {
        saBlocks.push({
          orderIndex: i,
          zip: o.property_zip,
          reason: sa.reason,
          contactPhone: sa.contactPhone,
        })
        await audit({
          actor: { id: actor.id, email: actor.email, role: actor.role },
          action: AuditAction.ServiceAreaBlock,
          targetType: 'cart',
          targetId: cartSessionId,
          metadata: {
            orderIndex: i,
            zip: o.property_zip,
            reason: sa.reason ?? null,
            attemptedTotal: o.items.reduce((s, it) => s + it.total_price, 0),
            centersChecked: 5,
          },
          request,
        })
        // Continue scanning so the response can list every failed order at once.
        continue
      }

      // Server-side schedule gate (same reason as /api/orders POST — runs after
      // resolveServiceArea so pre-launch centers like Atlanta enforce their
      // launch date on cart checkouts too).
      const scheduleCheck = validateScheduling({
        requestedDate: o.requested_date,
        isExpedited: o.is_expedited,
        availableFrom: sa.decidedBy?.availableFrom,
        centerName: sa.decidedBy?.centerName,
      })
      if (!scheduleCheck.ok) {
        return NextResponse.json(
          { error: `Order ${i + 1}: ${scheduleCheck.error}`, code: scheduleCheck.code },
          { status: 400 }
        )
      }
      // surcharge → push a synthetic OrderItem so it flows through pricing + display.
      // Round 27 (per Tanner 2026-07-06): customer-facing description is just
      // "Out of Area Service Fee" — no ZIP, no center name, no drive minutes.
      // Mirrors the single-order create route; adversarial review 2026-07-06
      // caught that this batch path was still emitting the old leaky text.
      // SPLIT 50/50, exactly like the single-order route — for every payer.
      // This path used to push the full both-trips amount as one line with no
      // second charge and no consent — which meant a broker was charged double
      // what the cart screen quoted. Ryan: "split like everyone else... Semonin
      // eventually will have out of area fees so this will be for everyone at
      // some point" (2026-09-19). Invoice-billing carts kept the unsplit fee
      // until 2026-09-28, when their pickup half started going onto the next
      // invoice instead of a card (lib/orders/out-of-area-charge.ts).
      let surchargeItemCents = 0
      let secondChargeCents = 0
      if (sa.tier === 'surcharge' && sa.surchargeCents > 0) {
        // Server-side gate — the wizard's checkbox is client-side only and
        // can't be trusted alone for a billing decision. Collected rather than
        // returned on the first miss: a cart saved before invoice accounts
        // split can hold several rows that were never asked, and flagging one
        // per checkout attempt meant N round-trips to find them all.
        if (o.service_area_fee_agreed !== true) {
          consentMissing.push(i)
          continue
        }
        surchargeItemCents = Math.round(sa.surchargeCents / 2)
        secondChargeCents = sa.surchargeCents - surchargeItemCents
        const surchargeDollars = surchargeItemCents / 100
        const description = 'Out of Area Service Fee'
        o.items.push({
          item_type: 'surcharge',
          item_category: undefined,
          description,
          quantity: 1,
          unit_price: surchargeDollars,
          total_price: surchargeDollars,
        } as BatchOrderBody['items'][number])
      }

      // Look up the post type (skip 'open_house' and missing post_type)
      let postTypeId: string | null = null
      if (o.post_type && o.post_type !== 'open_house') {
        const pt = await prisma.postType.findFirst({ where: { name: o.post_type } })
        if (!pt) {
          return NextResponse.json(
            { error: `Order ${i + 1}: invalid post type "${o.post_type}"` },
            { status: 400 }
          )
        }
        postTypeId = pt.id
      }

      // CR4 (Round 22): flat-fee accounts pay a fixed rate per order
      // regardless of items. Clamp here so grandTotal, the PaymentIntent, and
      // the persisted totals are all flat; real items still flow to fulfillment.
      // The out-of-area fee is charged ON TOP of the flat rate, not swallowed
      // by it (Ryan, 2026-09-27) — the same amount decided above.
      const taxExempt = isTaxExemptPostType(o.post_type)
      const pricing = payer.flatFeeBilling
        ? computeFlatFeePricing(undefined, undefined, surchargeItemCents / 100, taxExempt)
        : computeOrderPricing({
            items: o.items,
            hasPostType: !!o.post_type,
            isExpedited: !!o.is_expedited,
            taxExempt,
          })

      // Build the claim list for this order from any hold_ids the cart sent.
      const claims: HoldClaim[] = []
      for (const item of o.items) {
        if (!item.hold_ids) continue
        for (const [field, holdId] of Object.entries(item.hold_ids)) {
          const itemType = HOLD_FIELD_TO_TYPE[field]
          if (!itemType) continue
          const itemId =
            field === 'customer_sign_id' ? item.customer_sign_id
            : field === 'customer_rider_id' ? item.customer_rider_id
            : field === 'customer_lockbox_id' ? item.customer_lockbox_id
            : undefined
          if (!itemId || !holdId) continue
          claims.push({ holdId, itemType, itemId })
        }
      }

      computed.push({ orderBody: o, pricing, postTypeId, claims, serviceArea: sa, surchargeItemCents, secondChargeCents })
    }

    // Any out-of-area order kills the whole batch — abort BEFORE Stripe.
    if (saBlocks.length > 0) {
      const firstPhone = saBlocks.find((b) => b.contactPhone)?.contactPhone
      const list = saBlocks.map((b) => `#${b.orderIndex + 1} (${b.zip})`).join(', ')
      return NextResponse.json(
        {
          error: `We don't currently service the ZIP for order(s) ${list}. Please call ${firstPhone ?? '859-395-8188'} to discuss options.`,
          code: 'service_area_unavailable',
          contactPhone: firstPhone,
          failed_orders: saBlocks.map((b) => ({
            order_index: b.orderIndex,
            zip: b.zip,
            reason: b.reason,
          })),
        },
        { status: 400 }
      )
    }
    if (consentMissing.length > 0) {
      const list = consentMissing.map((idx) => `#${idx + 1}`).join(', ')
      return NextResponse.json(
        {
          error: `Order${consentMissing.length === 1 ? '' : 's'} ${list}: please agree to the out-of-area fee terms before checking out. Open ${consentMissing.length === 1 ? 'that order' : 'each one'} from the cart and tick the agreement.`,
          code: 'service_area_consent_required',
          order_index: consentMissing[0],
          failed_orders: consentMissing.map((idx) => ({ order_index: idx })),
        },
        { status: 400 }
      )
    }

    const grandTotal = computed.reduce((sum, c) => sum + c.pricing.total, 0)
    if (grandTotal <= 0) {
      return NextResponse.json({ error: 'Batch total must be greater than $0' }, { status: 400 })
    }

    // ---- Step 1.5: PRE-VALIDATE holds BEFORE touching Stripe ----
    // If any hold is stale/lost/foreign, we return 409 now — no PaymentIntent
    // ever created, so the customer cannot be charged for a doomed checkout.
    const allClaims = computed.flatMap((c) => c.claims)
    if (allClaims.length > 0) {
      const liveHolds = await prisma.inventoryHold.findMany({
        where: {
          id: { in: allClaims.map((h) => h.holdId) },
          consumedByOrderId: null,
          releasedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true, ownerUserId: true, itemType: true, itemId: true },
      })
      const liveById = new Map(liveHolds.map((h) => [h.id, h]))
      const conflicts: Array<{ code: string; item_type: HoldItemType; item_id: string; hold_id: string }> = []
      for (const claim of allClaims) {
        const live = liveById.get(claim.holdId)
        if (!live) {
          conflicts.push({ code: 'hold_lost', item_type: claim.itemType, item_id: claim.itemId, hold_id: claim.holdId })
          continue
        }
        if (live.ownerUserId !== actor.id) {
          // Foreign hold — never leak which item or who. Treat as unavailable.
          conflicts.push({ code: 'item_unavailable', item_type: claim.itemType, item_id: claim.itemId, hold_id: claim.holdId })
          continue
        }
        if (live.itemType !== claim.itemType || live.itemId !== claim.itemId) {
          conflicts.push({ code: 'hold_lost', item_type: claim.itemType, item_id: claim.itemId, hold_id: claim.holdId })
        }
      }
      if (conflicts.length > 0) {
        const described = await describeConflicts(conflicts)
        await audit({
          actor: { id: actor.id, email: actor.email, role: actor.role },
          action: AuditAction.CartCheckoutFail,
          targetType: 'cart',
          targetId: cartSessionId,
          metadata: { stage: 'prevalidate', conflicts: described.conflicts, grandTotal },
          request,
        })
        return NextResponse.json(
          { error: described.message, code: 'hold_conflict', conflicts: described.conflicts },
          { status: 409 }
        )
      }
    }

    // ---- Step 2: ensure actor has a Stripe customer (the payer) ----
    // Skipped for invoice-billing accounts; the Stripe customer is created
    // lazily on the customer-facing invoice page when the customer pays.
    let stripeCustomerId = payer.stripeCustomerId
    if (!isInvoiceBilling && !stripeCustomerId) {
      try {
        const c = await createCustomer(payer.email, payer.fullName || payer.name || '')
        stripeCustomerId = c.id
        await prisma.user.update({ where: { id: payer.id }, data: { stripeCustomerId } })
      } catch (err) {
        console.error('Batch: could not create Stripe customer:', err)
        return NextResponse.json(
          { error: getStripeErrorMessage(err) || 'Unable to set up payment for this batch.' },
          { status: 400 }
        )
      }
    }

    // ---- Step 3: create all orders in a transaction (NO PaymentIntent yet) ----
    //
    // Tx-first is the headline money-safety guarantee. Creating the PI BEFORE
    // the order tx means a tx failure leaves a captured PI with no order —
    // customer is charged for nothing. Creating it AFTER means a PI failure
    // leaves un-billed orders, which an operator can charge manually or
    // cancel. Un-billed orders are dramatically safer than un-ordered charges.
    //
    // Orders are created with paymentIntentId: null and paymentStatus: 'pending',
    // then updated with the real PI id once Stripe accepts it (Step 5).

    // Track which item ids were claimed-via-hold so the blind path skips them.
    const heldItemIds = new Set<string>()
    for (const claim of allClaims) heldItemIds.add(`${claim.itemType}:${claim.itemId}`)

    // Shrink the install-location photos BEFORE the tx opens — re-encoding a
    // 5 MB phone photo takes long enough that doing it inside would hold the
    // transaction open (Ryan, 2026-09-08). Sequential to bound peak memory.
    const compressedImages: Array<string | null | undefined> = []
    for (const c of computed) {
      compressedImages.push(await compressImageDataUri(c.orderBody.installation_location_image))
    }

    let createdOrders: Array<{ id: string; orderNumber: string; total: number }>
    try {
      createdOrders = await prisma.$transaction(async (tx) => {
        const out: Array<{ id: string; orderNumber: string; total: number }> = []
        for (let ci = 0; ci < computed.length; ci++) {
          const c = computed[ci]
          const o = c.orderBody
          const order = await tx.order.create({
            data: {
              orderNumber: generateOrderNumber(),
              userId: actor.id, // batch is always under the actor (no on-behalf-of in cart)
              billedToUserId, // broker billing: frozen payer, see top of POST
              // Broker-billed: always the agent's own roster name (it decides which
              // of the broker's per-agent invoices the order lands on), never the
              // client's free text.
              placedForAgentName: billedAgentRosterName ?? (o.placed_for_agent_name?.trim() || null),
              postTypeId: c.postTypeId,
              propertyType: o.property_type as any,
              propertyAddress: o.property_address,
              propertyCity: o.property_city,
              propertyState: o.property_state || 'KY',
              propertyZip: o.property_zip,
              propertyNotes: o.installation_notes,
              installationLocation: o.installation_location,
              installationLocationImage: compressedImages[ci],
              isGatedCommunity: o.is_gated_community || false,
              gateCode: o.gate_code,
              hasMarkerPlaced: o.has_marker_placed || false,
              streetNumbersVisible: o.street_numbers_visible ?? null,
              signOrientation: o.sign_orientation,
              signOrientationOther: o.sign_orientation_other,
              scheduledDate: o.requested_date ? new Date(o.requested_date + 'T12:00:00Z') : null,
              isExpedited: !!o.is_expedited,
              subtotal: c.pricing.subtotal,
              fuelSurcharge: c.pricing.fuelSurcharge,
              noPostSurcharge: c.pricing.noPostSurcharge,
              // CR2: agent's own post / no PPI post ⇒ no recurring post-rental.
              postRentalDisabled: !postRentalApplies(o.post_type),
              expediteFee: c.pricing.expediteFee,
              discount: c.pricing.discount,
              tax: c.pricing.tax,
              total: c.pricing.total,
              // CR4: mark flat-fee orders so edits recompute as flat (no diff).
              flatFeeApplied: !!payer.flatFeeBilling,
              // The flat rate itself, stored outright — see lockedFlatBase.
              flatFeeBase: payer.flatFeeBilling ? FLAT_FEE_BASE : null,
              // WHY: persist actual surcharge so reporting + invoice math match
              // what the customer paid. This MUST be what landed in the
              // OrderItem (the install half for a split order), not the
              // always-full surchargeCents — the edit route treats this column
              // as ground truth for "how much of the total is the surcharge
              // line" when reconciling a diff, and a disagreement overcharges
              // on every subsequent edit. Mirrors app/api/orders/route.ts.
              // Flat-fee orders keep it too: the fee is charged on top of the
              // flat rate, and the edit route recovers that rate as subtotal −
              // this column (lib/orders/pricing.ts lockedFlatBase).
              serviceAreaSurchargeCents: c.surchargeItemCents,
              // The pickup half, collected when removal is scheduled
              // (lib/orders/out-of-area-charge.ts reads these two).
              serviceAreaSecondChargeCents: c.secondChargeCents > 0 ? c.secondChargeCents : null,
              serviceAreaSecondChargeStatus: c.secondChargeCents > 0 ? 'pending' : null,
              serviceAreaCenterId: c.serviceArea.decidedBy?.centerId ?? null,
              serviceAreaDriveMinutes: c.serviceArea.decidedBy?.driveTimeMinutes ?? null,
              serviceAreaDriveMiles: c.serviceArea.decidedBy?.driveMiles ?? null,
              serviceAreaDriveTimeSource: c.serviceArea.decidedBy?.driveTimeSource ?? null,
              paymentIntentId: null,
              paymentStatus: isInvoiceBilling ? 'pending_invoice' : 'pending',
              paidAt: null,
              orderItems: {
                create: o.items.map((item) => ({
                  itemType: item.item_type,
                  itemCategory: item.item_category || null,
                  description: item.description,
                  quantity: item.quantity,
                  unitPrice: item.unit_price,
                  totalPrice: item.total_price,
                  customerSignId: item.customer_sign_id || null,
                  customerRiderId: item.customer_rider_id || null,
                  customerLockboxId: item.customer_lockbox_id || null,
                  customerBrochureBoxId: item.customer_brochure_box_id || null,
                  customValue: item.custom_value || null,
                })),
              },
            },
            select: { id: true, orderNumber: true, total: true },
          })
          out.push({ id: order.id, orderNumber: order.orderNumber, total: Number(order.total) })

          // Hold-backed items: convert holds -> assignments atomically. This
          // flips inStorage, clears the hold cols, and marks the hold
          // consumed in a single conditional UPDATE. Throws HoldConflictError
          // on any race — the surrounding tx rolls back and the catch below
          // cancels the PaymentIntent.
          if (c.claims.length > 0) {
            await claimHoldsInTx(
              tx,
              c.claims,
              order.id,
              { id: actor.id, email: actor.email, role: actor.role },
              request
            )
          }

          // Blind path: only items WITHOUT a live hold (brochure boxes always;
          // signs/riders/lockboxes only for pre-rollout carts that didn't send
          // a hold_id). Skip any item that was already claimed above.
          const invUpdates: Promise<unknown>[] = []
          for (const item of o.items) {
            if (item.customer_sign_id && !heldItemIds.has(`sign:${item.customer_sign_id}`))
              invUpdates.push(tx.customerSign.update({ where: { id: item.customer_sign_id }, data: { inStorage: false } }))
            if (item.customer_rider_id && !heldItemIds.has(`rider:${item.customer_rider_id}`))
              invUpdates.push(tx.customerRider.update({ where: { id: item.customer_rider_id }, data: { inStorage: false } }))
            if (item.customer_lockbox_id && !heldItemIds.has(`lockbox:${item.customer_lockbox_id}`))
              invUpdates.push(tx.customerLockbox.update({ where: { id: item.customer_lockbox_id }, data: { inStorage: false } }))
            if (item.customer_brochure_box_id)
              invUpdates.push(tx.customerBrochureBox.update({ where: { id: item.customer_brochure_box_id }, data: { inStorage: false } }))
          }
          if (invUpdates.length) await Promise.all(invUpdates)
        }
        return out
      })
    } catch (txError) {
      // Tx failed → no orders, no PI, no charge. The rollback leaves every
      // hold valid, and they are what keep the cart's items reserved for the
      // retry — so only the ROW whose claim failed gives its holds up.
      // Releasing every row's (as this used to) left the whole cart pointing
      // at dead reservations the cart still showed as live, so each retry
      // failed until they timed out ~15 min later. The failed row is released
      // WHOLE, not just the one hold: a row left half-live is still reported
      // as renewed by the heartbeat, so nothing would ever flag it — the cart
      // marks it for re-picking from the conflict (app/dashboard/cart).
      // (releaseHolds.{actor} expects the AuditActor shape.)
      const failedHoldId =
        txError instanceof HoldConflictError && typeof txError.details.holdId === 'string'
          ? txError.details.holdId
          : null
      const failedRow = failedHoldId
        ? computed.find((c) => c.claims.some((cl) => cl.holdId === failedHoldId))
        : undefined
      const toRelease = failedRow ? Array.from(new Set(failedRow.claims.map((cl) => cl.holdId))) : []
      await Promise.all(
        toRelease.map((holdId) =>
          releaseHolds(
            { actor: { id: actor.id, email: actor.email, role: actor.role }, holdId },
            { reason: 'tx_rollback' }
          ).catch((err) => console.error('Batch: release after tx fail:', holdId, err))
        )
      )

      if (txError instanceof HoldConflictError) {
        const conflict: HoldConflict = {
          code: txError.code,
          item_type: (txError.details.itemType as HoldItemType) ?? null,
          item_id: (txError.details.itemId as string) ?? null,
          hold_id: (txError.details.holdId as string) ?? null,
        }
        const described = await describeConflicts([conflict])
        try {
          await audit({
            actor: { id: actor.id, email: actor.email, role: actor.role },
            action: AuditAction.CartCheckoutFail,
            targetType: 'cart',
            targetId: cartSessionId,
            metadata: { stage: 'tx_claim', conflict: described.conflicts[0] },
            request,
          })
        } catch (auditErr) {
          console.error('Batch: failed to audit tx_claim conflict:', auditErr)
        }
        return NextResponse.json(
          { error: described.message, code: 'hold_conflict', conflicts: described.conflicts },
          { status: 409 }
        )
      }

      try {
        await audit({
          actor: { id: actor.id, email: actor.email, role: actor.role },
          action: AuditAction.CartCheckoutFail,
          targetType: 'cart',
          targetId: cartSessionId,
          metadata: { stage: 'tx_other', message: (txError as Error)?.message ?? null },
          request,
        })
      } catch (auditErr) {
        console.error('Batch: failed to audit tx_other failure:', auditErr)
      }
      throw txError
    }

    // ---- Step 3.5: invoice-billing branch — orders are saved as
    //                pending_invoice, no Stripe PI, no charge. Send confirmation
    //                emails so the customer + admin know the order landed, then
    //                return successfully. The admin bundles + collects later.
    if (isInvoiceBilling) {
      // Audit each surcharge — same as the paid flow.
      for (let i = 0; i < createdOrders.length; i++) {
        const sa = computed[i].serviceArea
        if (sa.tier === 'surcharge' && sa.decidedBy) {
          await audit({
            actor: { id: actor.id, email: actor.email, role: actor.role },
            action: AuditAction.ServiceAreaSurchargeApplied,
            targetType: 'order',
            targetId: createdOrders[i].id,
            metadata: {
              centerId: sa.decidedBy.centerId,
              centerName: sa.decidedBy.centerName,
              driveTimeMinutes: sa.decidedBy.driveTimeMinutes,
              surchargeCents: sa.surchargeCents,
              zip: computed[i].orderBody.property_zip,
            },
            request,
          })
        }
      }

      for (const co of createdOrders) {
        const reserved = await prisma.order.updateMany({
          where: { id: co.id, confirmationEmailSentAt: null },
          data: { confirmationEmailSentAt: new Date() },
        })
        if (reserved.count === 0) continue
        try {
          const full = await prisma.order.findUnique({
            where: { id: co.id },
            include: { orderItems: true, user: true, postType: { select: { name: true } } },
          })
          if (!full) continue
          const assignedAgent = await resolveAssignedAgent({
            placedForAgentName: full.placedForAgentName,
            teamId: full.user.teamId,
          })
          const confirmation = {
            customerName: full.user.fullName || full.user.name || '',
            customerEmail: full.user.email,
            orderNumber: full.orderNumber,
            propertyAddress: `${full.propertyAddress}, ${full.propertyCity}, ${full.propertyState} ${full.propertyZip}`,
            total: Number(full.total),
            items: full.orderItems.map((it) => ({
              description: it.description,
              quantity: it.quantity,
              total_price: Number(it.totalPrice),
            })),
            requestedDate: full.scheduledDate?.toISOString(),
            installationNotes: full.propertyNotes || undefined,
            recipientUserId: full.userId,
            isInvoiceBilling: true,
          }
          // Broker billing: agent's copy names the broker; broker gets a copy.
          const billedTo = await getBilledToContact(full.billedToUserId)
          await Promise.all([
            sendOrderConfirmationEmail({
              ...confirmation,
              ...(billedTo ? { billedToName: billedTo.name } : {}),
            }),
            ...(billedTo
              ? [
                  sendOrderConfirmationEmail({
                    ...confirmation,
                    customerName: billedTo.name,
                    customerEmail: billedTo.email,
                    recipientUserId: billedTo.id,
                    billedForAgentName: full.user.fullName || full.user.name || full.user.email,
                  }),
                ]
              : []),
            sendAdminOrderNotification({
              orderNumber: full.orderNumber,
              customerName: full.user.fullName || full.user.name || '',
              customerEmail: full.user.email,
              customerPhone: full.user.phone || '',
              propertyAddress: `${full.propertyAddress}, ${full.propertyCity}, ${full.propertyState} ${full.propertyZip}`,
              total: Number(full.total),
              items: full.orderItems.map((it) => ({
                description: it.description,
                quantity: it.quantity,
                total_price: Number(it.totalPrice),
              })),
              requestedDate: full.scheduledDate?.toISOString(),
              isExpedited: full.isExpedited,
              // Pass postType so the email shows the real post (e.g. "Black
              // Vinyl Post") instead of falling through to the "None
              // (service trip only)" default. Real service trips have
              // postType=null and correctly land on the default copy.
              postType: full.postType?.name || undefined,
              installationNotes: full.propertyNotes || undefined,
              installationLocation: full.installationLocation || undefined,
              isGatedCommunity: full.isGatedCommunity,
              gateCode: full.gateCode || undefined,
              hasMarkerPlaced: full.hasMarkerPlaced,
              signOrientation: full.signOrientation || undefined,
              signOrientationOther: full.signOrientationOther || undefined,
              subtotal: Number(full.subtotal),
              discount: Number(full.discount),
              fuelSurcharge: Number(full.fuelSurcharge),
              noPostSurcharge: Number(full.noPostSurcharge),
              expediteFee: Number(full.expediteFee),
              tax: Number(full.tax),
              installationLocationImage: full.installationLocationImage,
              assignedAgentName: assignedAgent?.name ?? null,
              assignedAgentPhone: assignedAgent?.phone ?? null,
              isInvoiceBilling: true,
            }),
          ])
        } catch (emailError) {
          console.error(`Batch (invoice): failed to send emails for order ${co.orderNumber}:`, emailError)
          await prisma.order.updateMany({
            where: { id: co.id, confirmationEmailSentAt: { not: null } },
            data: { confirmationEmailSentAt: null },
          }).catch(() => {})
        }
      }

      try {
        await audit({
          actor: { id: actor.id, email: actor.email, role: actor.role },
          action: AuditAction.CartCheckoutSucceed,
          targetType: 'cart',
          targetId: cartSessionId,
          metadata: {
            orderIds: createdOrders.map((o) => o.id),
            orderCount: createdOrders.length,
            grandTotal,
            paymentIntentId: null,
            paymentStatus: 'pending_invoice',
            invoiceBilling: true,
          },
          request,
        })
      } catch (auditErr) {
        console.error('Batch (invoice): failed to audit success:', auditErr)
      }

      return NextResponse.json({
        status: 'pending_invoice',
        client_secret: null,
        grand_total: grandTotal,
        orders: createdOrders,
        invoice_billing: true,
      })
    }

    // ---- Step 4: create the PaymentIntent NOW that orders exist ----
    //
    // Deterministic idempotency key — same cart + same actor + same total
    // within 24h returns the same PI from Stripe, so a network-retry double-
    // submit can't create two PIs and double-charge. (The hold-claim race
    // already prevents double-orders at the DB level; this is belt-and-
    // suspenders for the rarer "client retried, server already responded"
    // case.)
    const idemKey = crypto
      .createHash('sha256')
      .update(`${actor.id}|${cartSessionId ?? createdOrders.map((o) => o.id).sort().join(',')}|${grandTotal.toFixed(2)}`)
      .digest('hex')
      .slice(0, 64)

    let paymentIntent
    try {
      paymentIntent = await createPaymentIntent(grandTotal, stripeCustomerId ?? undefined, paymentMethodId, {
        idempotencyKey: idemKey,
        // The broker's stored card, charged while the AGENT is at checkout:
        // merchant-initiated, so a bank check can't land on the agent.
        ...(broker ? { offSession: true } : {}),
      })
    } catch (err) {
      console.error('Batch: PI creation failed AFTER tx commit. Orders exist unpaid:', createdOrders.map((o) => o.id), err)
      try {
        await audit({
          actor: { id: actor.id, email: actor.email, role: actor.role },
          action: AuditAction.CartCheckoutFail,
          targetType: 'cart',
          targetId: cartSessionId,
          metadata: {
            stage: 'pi_create_failed_after_tx',
            orderIds: createdOrders.map((o) => o.id),
            grandTotal,
            stripeMessage: getStripeErrorMessage(err) ?? null,
          },
          request,
        })
      } catch (auditErr) {
        console.error('Batch: failed to audit pi_create_failed_after_tx:', auditErr)
      }
      return NextResponse.json(
        {
          error: broker
            ? `We couldn't charge ${broker.fullName || broker.name || 'your broker'}'s card on file. Your orders were saved but not charged. Please contact them or Pink Posts.`
            : getStripeErrorMessage(err) || 'Payment failed. Your orders were saved but not charged. Please contact support.',
          orders_pending_payment: createdOrders.map((o) => ({ id: o.id, orderNumber: o.orderNumber })),
        },
        { status: 502 }
      )
    }

    const piId = paymentIntent.id
    const piSucceeded = paymentIntent.status === 'succeeded'

    // Stamp the PI id on every order so the webhook can find them.
    try {
      await prisma.order.updateMany({
        where: { id: { in: createdOrders.map((o) => o.id) } },
        data: {
          paymentIntentId: piId,
          paymentStatus: piSucceeded ? 'succeeded' : 'processing',
          paidAt: piSucceeded ? new Date() : null,
        },
      })
    } catch (updErr) {
      console.error('Batch: failed to stamp PI on orders. Webhook will not find them:', updErr)
      // Don't fail the response — the customer's charge is real; the orders
      // exist; only the linkage failed. The webhook will log "no orders found"
      // and operations can reconcile from the audit log.
    }

    console.log(
      `Batch order placed: ${createdOrders.length} orders, $${grandTotal.toFixed(2)} total, PI ${piId} status=${paymentIntent.status}`
    )

    // Audit each surcharge that landed on a successfully-created order.
    for (let i = 0; i < createdOrders.length; i++) {
      const sa = computed[i].serviceArea
      if (sa.tier === 'surcharge' && sa.decidedBy) {
        await audit({
          actor: { id: actor.id, email: actor.email, role: actor.role },
          action: AuditAction.ServiceAreaSurchargeApplied,
          targetType: 'order',
          targetId: createdOrders[i].id,
          metadata: {
            centerId: sa.decidedBy.centerId,
            centerName: sa.decidedBy.centerName,
            driveTimeMinutes: sa.decidedBy.driveTimeMinutes,
            surchargeCents: sa.surchargeCents,
            zip: computed[i].orderBody.property_zip,
          },
          request,
        })
      }
    }

    // Synchronously send confirmation + admin notification for each order whose
    // payment already succeeded. Prior to this, batch checkout relied entirely
    // on the payment_intent.succeeded webhook for emails — but webhook delivery
    // can lag or silently fail (esp. for admin team accounts whose orders
    // never trigger the single-order POST path). Reservation flag stops the
    // webhook from double-sending if it arrives later.
    if (piSucceeded) {
      for (const co of createdOrders) {
        const reserved = await prisma.order.updateMany({
          where: { id: co.id, confirmationEmailSentAt: null },
          data: { confirmationEmailSentAt: new Date() },
        })
        if (reserved.count === 0) continue
        try {
          const full = await prisma.order.findUnique({
            where: { id: co.id },
            include: { orderItems: true, user: true, postType: { select: { name: true } } },
          })
          if (!full) continue
          const assignedAgent = await resolveAssignedAgent({
            placedForAgentName: full.placedForAgentName,
            teamId: full.user.teamId,
          })
          const confirmation = {
            customerName: full.user.fullName || full.user.name || '',
            customerEmail: full.user.email,
            orderNumber: full.orderNumber,
            propertyAddress: `${full.propertyAddress}, ${full.propertyCity}, ${full.propertyState} ${full.propertyZip}`,
            total: Number(full.total),
            items: full.orderItems.map((it) => ({
              description: it.description,
              quantity: it.quantity,
              total_price: Number(it.totalPrice),
            })),
            requestedDate: full.scheduledDate?.toISOString(),
            installationNotes: full.propertyNotes || undefined,
            // Pref gate — order recipient is the order's userId.
            recipientUserId: full.userId,
          }
          // Broker billing: agent's copy names the broker; broker gets a copy.
          const billedTo = await getBilledToContact(full.billedToUserId)
          await Promise.all([
            sendOrderConfirmationEmail({
              ...confirmation,
              ...(billedTo ? { billedToName: billedTo.name } : {}),
            }),
            ...(billedTo
              ? [
                  sendOrderConfirmationEmail({
                    ...confirmation,
                    customerName: billedTo.name,
                    customerEmail: billedTo.email,
                    recipientUserId: billedTo.id,
                    billedForAgentName: full.user.fullName || full.user.name || full.user.email,
                  }),
                ]
              : []),
            sendAdminOrderNotification({
              orderNumber: full.orderNumber,
              customerName: full.user.fullName || full.user.name || '',
              customerEmail: full.user.email,
              customerPhone: full.user.phone || '',
              propertyAddress: `${full.propertyAddress}, ${full.propertyCity}, ${full.propertyState} ${full.propertyZip}`,
              total: Number(full.total),
              items: full.orderItems.map((it) => ({
                description: it.description,
                quantity: it.quantity,
                total_price: Number(it.totalPrice),
              })),
              requestedDate: full.scheduledDate?.toISOString(),
              isExpedited: full.isExpedited,
              // Pass postType so the email shows the real post (e.g. "Black
              // Vinyl Post") instead of falling through to the "None
              // (service trip only)" default. Real service trips have
              // postType=null and correctly land on the default copy.
              postType: full.postType?.name || undefined,
              installationNotes: full.propertyNotes || undefined,
              installationLocation: full.installationLocation || undefined,
              isGatedCommunity: full.isGatedCommunity,
              gateCode: full.gateCode || undefined,
              hasMarkerPlaced: full.hasMarkerPlaced,
              signOrientation: full.signOrientation || undefined,
              signOrientationOther: full.signOrientationOther || undefined,
              subtotal: Number(full.subtotal),
              discount: Number(full.discount),
              fuelSurcharge: Number(full.fuelSurcharge),
              noPostSurcharge: Number(full.noPostSurcharge),
              expediteFee: Number(full.expediteFee),
              tax: Number(full.tax),
              installationLocationImage: full.installationLocationImage,
              assignedAgentName: assignedAgent?.name ?? null,
              assignedAgentPhone: assignedAgent?.phone ?? null,
            }),
          ])
        } catch (emailError) {
          console.error(`Batch: failed to send emails for order ${co.orderNumber}:`, emailError)
          // Release the reservation so the webhook (or manual replay) can retry.
          await prisma.order.updateMany({
            where: { id: co.id, confirmationEmailSentAt: { not: null } },
            data: { confirmationEmailSentAt: null },
          }).catch(() => {})
        }
      }
    }

    try {
      await audit({
        actor: { id: actor.id, email: actor.email, role: actor.role },
        action: AuditAction.CartCheckoutSucceed,
        targetType: 'cart',
        targetId: cartSessionId,
        metadata: {
          orderIds: createdOrders.map((o) => o.id),
          orderCount: createdOrders.length,
          grandTotal,
          paymentIntentId: piId,
          paymentStatus: paymentIntent.status,
        },
        request,
      })
    } catch (auditErr) {
      // Audit must never break the response. Orders exist, PI succeeded —
      // the user gets their confirmation.
      console.error('Batch: failed to audit success:', auditErr)
    }

    return NextResponse.json({
      status: paymentIntent.status, // 'succeeded' | 'requires_action' | etc.
      client_secret: paymentIntent.client_secret,
      grand_total: grandTotal,
      orders: createdOrders,
    })
  } catch (error) {
    console.error('Batch order error:', error)
    const stripeMessage = getStripeErrorMessage(error)
    if (stripeMessage) {
      return NextResponse.json({ error: stripeMessage }, { status: 400 })
    }
    return NextResponse.json(
      { error: 'Something went wrong placing the batch. Please try again.' },
      { status: 500 }
    )
  }
}
