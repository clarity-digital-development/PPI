import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { compressImageDataUri } from '@/lib/images/compress'
import { getCurrentUser, generateOrderNumber, canActOnBehalfOf } from '@/lib/auth-utils'
import { createOrderSchema } from '@/lib/validations'
import { validateScheduling } from '@/lib/scheduling'
import { audit, AuditAction } from '@/lib/audit'
import { createPaymentIntent, createCustomer, calculateTax, getStripeErrorMessage } from '@/lib/stripe/server'
import { sendOrderConfirmationEmail, sendAdminOrderNotification } from '@/lib/email'
import { resolveServiceArea } from '@/lib/service-area'
import { resolveAssignedAgent } from '@/lib/orders/assigned-agent'
import { resolveActiveBillToBroker } from '@/lib/orders/effective-payer'
import { computeFlatFeePricing, computeOrderPricing, computeDiscountableSubtotal, FLAT_FEE_BASE, isTaxExemptPostType, postRentalApplies, UNTAXED_ITEM_TYPES } from '@/lib/orders/pricing'
import { applyPickupFeePolicy } from '@/lib/orders/pickup-fee'
import { isPickupFeeWaivedForPayer } from '@/lib/orders/pickup-fee-waiver'
import { allowedInventoryOwnerIds, checkInventoryOwnership, describeInventoryFailures } from '@/lib/orders/inventory-ownership'

export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser()

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const agent = searchParams.get('agent') // team_admin: filter by placed-for agent name
    const limit = parseInt(searchParams.get('limit') || '50')
    const offset = parseInt(searchParams.get('offset') || '0')
    // Optional ISO date range used by the accounting report. Inclusive of both
    // ends — endDate is treated as "end of that day" so a range like
    // 2026-06-08..2026-06-14 captures the full week. Invalid dates are ignored.
    const startDateRaw = searchParams.get('startDate')
    const endDateRaw = searchParams.get('endDate')
    const startDate = startDateRaw && !isNaN(Date.parse(startDateRaw)) ? new Date(startDateRaw) : null
    const endDate = endDateRaw && !isNaN(Date.parse(endDateRaw)) ? new Date(endDateRaw) : null
    if (endDate) {
      // Roll forward to 23:59:59.999 so a same-day range matches that day's orders.
      endDate.setHours(23, 59, 59, 999)
    }
    const createdAtFilter = startDate || endDate
      ? { createdAt: { ...(startDate ? { gte: startDate } : {}), ...(endDate ? { lte: endDate } : {}) } }
      : {}
    // Optional min/max price (in dollars). Lets accounting filter out any order
    // at-or-below a threshold — Seminen wants to exclude the "standard" base
    // order, so they set min to ~63.95 and only see add-on orders.
    const minPriceRaw = parseFloat(searchParams.get('minPrice') || '')
    const maxPriceRaw = parseFloat(searchParams.get('maxPrice') || '')
    const totalFilter = Number.isFinite(minPriceRaw) || Number.isFinite(maxPriceRaw)
      ? {
          total: {
            ...(Number.isFinite(minPriceRaw) ? { gte: minPriceRaw } : {}),
            ...(Number.isFinite(maxPriceRaw) ? { lte: maxPriceRaw } : {}),
          },
        }
      : {}

    // team_admins see orders they own AND orders they placed on behalf of an
    // agent (placedByUserId). Regular customers see only their own.
    const ownership =
      user.role === 'team_admin'
        ? { OR: [{ userId: user.id }, { placedByUserId: user.id }] }
        : { userId: user.id }

    const orders = await prisma.order.findMany({
      where: {
        ...ownership,
        ...(status ? { status: status as any } : {}),
        ...(agent ? { placedForAgentName: agent } : {}),
        ...createdAtFilter,
        ...totalFilter,
      },
      // The install photo is a data URI of up to ~1 MB that no list screen
      // shows; 50 of them would blow past the host's 4.5 MB response limit.
      omit: { installationLocationImage: true },
      include: {
        orderItems: true,
        postType: { select: { name: true } },
        // Surface the bundled-invoice number so the order list can show an
        // "Invoiced: PPI-INV-…" badge for orders already attached to a
        // bundled invoice (otherwise brokers see paymentStatus='succeeded'
        // and have no idea which invoice it landed on).
        invoice: { select: { id: true, invoiceNumber: true, status: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    })

    return NextResponse.json({ orders })
  } catch (error) {
    console.error('Error fetching orders:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const actor = await getCurrentUser()

    if (!actor) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await request.json()

    // If an admin or team_admin is placing an order on behalf of an agent,
    // the order's `userId` is the agent (so it shows in their account, their
    // inventory tracks correctly, etc.) but the Stripe customer + payment
    // method are the actor's (so they get charged).
    //
    // `user` below = the customer/agent who OWNS the order (= actor when
    // self-placing). `payer` = whoever is charged: the actor, or the broker
    // for a broker-billed agent (below).
    const onBehalfOfUserId: string | undefined = body.on_behalf_of_user_id
    let user = actor
    let payer = actor
    let placedByUserId: string | null = null
    // Broker billing (Ryan, 2026-11-05): an agent with "bill to broker" on is
    // billed to that broker — the broker's invoice, or the broker's card.
    // Stamped on the order and never changed. Not for on-behalf orders: the
    // team_admin placing it already pays.
    let billedToUserId: string | null = null
    // The agent's name on the broker's roster — stamped as placedForAgentName
    // so the broker's per-agent invoices include the order.
    let billedAgentRosterName: string | null = null
    if (onBehalfOfUserId && onBehalfOfUserId !== actor.id) {
      if (!(await canActOnBehalfOf(actor, onBehalfOfUserId))) {
        return NextResponse.json({ error: 'Forbidden — cannot place order for this user' }, { status: 403 })
      }
      const agent = await prisma.user.findUnique({ where: { id: onBehalfOfUserId } })
      if (!agent) {
        return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
      }
      user = agent
      placedByUserId = actor.id
    } else {
      // Only while the agent is still on that broker's roster (see
      // resolveActiveBillToBroker) — a removed agent pays for themselves.
      const billing = await resolveActiveBillToBroker(actor)
      if (billing) {
        payer = billing.broker
        billedToUserId = billing.broker.id
        billedAgentRosterName = billing.rosterName
      }
    }

    const validationResult = createOrderSchema.safeParse(body)

    if (!validationResult.success) {
      // Log the validation errors and request body for debugging
      console.error('Order validation failed:', JSON.stringify(validationResult.error.errors, null, 2))
      console.error('Request body keys:', Object.keys(body))

      // Build a user-friendly error message from validation errors
      const fieldErrors = validationResult.error.errors.map(e => {
        const field = e.path.join('.')
        if (field === 'items' && e.code === 'too_small') return 'At least one item is required'
        if (field === 'property_address') return 'Street address is required'
        if (field === 'property_city') return 'City is required'
        if (field === 'property_zip') return 'ZIP code is required'
        if (field === 'property_type') return 'Property type is required'
        if (field.startsWith('items.')) return `Order item issue: ${e.message}`
        return `${field}: ${e.message}`
      })
      const message = fieldErrors.length === 1
        ? fieldErrors[0]
        : `Please fix the following: ${fieldErrors.join('; ')}`

      return NextResponse.json(
        { error: message, details: validationResult.error.errors },
        { status: 400 }
      )
    }

    const orderData = validationResult.data

    // Sign-pickup fee: re-derived here from the sign lines, never taken from
    // the client. Waiver follows the wallet (payer), same as the OOA exemption.
    const pickupPolicy = applyPickupFeePolicy(orderData.items, {
      waived: await isPickupFeeWaivedForPayer(payer.id),
    })
    if (pickupPolicy.error) {
      return NextResponse.json({ error: pickupPolicy.error, code: 'pickup_address_required' }, { status: 400 })
    }
    orderData.items = pickupPolicy.items

    // Service-area gate. The payer gets the exemption per Ryan — they're
    // the wallet (the actor, or the broker for a broker-billed agent).
    // team_admin and isServiceAreaExempt customers always pass (while still
    // honoring any pre-launch `availableFrom` date on the winning center).
    const effectiveUser = {
      id: payer.id,
      role: payer.role,
      isServiceAreaExempt: payer.isServiceAreaExempt ?? false,
    }
    const sa = await resolveServiceArea({
      zip: orderData.property_zip,
      user: effectiveUser,
      address: {
        street: orderData.property_address,
        city: orderData.property_city,
        // WHY: property_state isn't a required field on the property step,
        // so it can reach here blank even though the form pre-fills 'KY'.
        // Matches the fallback already used for tax (line ~315 below) and
        // for the batch-order path (orders/batch/route.ts).
        state: orderData.property_state || 'KY',
        zip: orderData.property_zip,
      },
    })
    if (sa.tier === 'out_of_area') {
      await audit({
        actor: { id: actor.id, email: actor.email, role: actor.role },
        action: AuditAction.ServiceAreaBlock,
        targetType: 'order',
        metadata: {
          zip: orderData.property_zip,
          reason: sa.reason ?? null,
          attemptedTotal: orderData.items.reduce((s, i) => s + i.total_price, 0),
          centersChecked: 5,
        },
        request,
      })
      return NextResponse.json(
        {
          error: `We don't currently service ZIP ${orderData.property_zip}. Please call ${sa.contactPhone} to discuss options.`,
          code: 'service_area_unavailable',
          contactPhone: sa.contactPhone,
        },
        { status: 400 }
      )
    }

    // Server-side schedule gate. Runs after resolveServiceArea so a pre-launch
    // service center (e.g. Atlanta launching 2027-02-01) enforces pre-booking
    // dates on or after its launch date as well as closed days and the 4pm ET
    // cutoff.
    const scheduleCheck = validateScheduling({
      requestedDate: orderData.requested_date,
      isExpedited: orderData.is_expedited,
      availableFrom: sa.decidedBy?.availableFrom,
      centerName: sa.decidedBy?.centerName,
    })
    if (!scheduleCheck.ok) {
      return NextResponse.json(
        { error: scheduleCheck.error, code: scheduleCheck.code },
        { status: 400 }
      )
    }
    // surcharge → push a synthetic OrderItem so it flows through pricing + display.
    // Round 27 (per Tanner 2026-07-06): customer-facing description is just
    // "Out of Area Service Fee" — no ZIP, no center name, no drive minutes.
    // The internal signal (winning center + drive time + source) is still
    // persisted on the Order row (serviceAreaCenterId / DriveMinutes /
    // DriveTimeSource) so admin can audit without leaking to the customer.
    //
    // Split fee (Ryan, 2026-07-09/12): every payer pays HALF now (this item)
    // and half when removal gets scheduled — see lib/orders/out-of-area-charge.ts.
    // A card payer's pickup half is charged to their saved card; an
    // invoice-billing payer's is added to their next bundled invoice (Ryan,
    // 2026-09-28: "add to invoice instead of charge card"). Invoice payers
    // used to be the one exception — the whole both-trips fee as one item, no
    // consent, no second charge — because the pickup half could only go to a
    // card. Orders placed then keep that (lib/orders/service-area-lock.ts).
    //
    // Flat-fee used to be exempted from the split here too, on the grounds
    // that its total ignored item prices. It no longer does for this fee — the
    // fee rides on top of the flat rate (see the flat-fee block below) — so
    // flat fee by itself is no reason to skip the split (Ryan, 2026-09-27).
    //
    // orderItemSurchargeCents tracks exactly what dollar amount ends up in
    // THIS item (the install half) — Order.serviceAreaSurchargeCents below is
    // set to this, not the always-full sa.surchargeCents, because the edit
    // route (app/api/orders/[id]/edit/route.ts) treats that column as the
    // ground truth for how much of the order's total is "the surcharge
    // line" when reconciling a diff — if it disagreed with what's actually
    // in the OrderItem, every edit to a split order would overcharge the
    // customer by the difference.
    let pendingSecondChargeCents = 0
    let orderItemSurchargeCents = 0
    if (sa.tier === 'surcharge' && sa.surchargeCents > 0) {
      const description = 'Out of Area Service Fee'
      // Required consent — server-side gate; the review-step checkbox is
      // client-side only and can't be trusted alone for a billing decision.
      if (orderData.service_area_fee_agreed !== true) {
        return NextResponse.json(
          {
            error: 'Please agree to the out-of-area fee terms before placing your order.',
            code: 'service_area_consent_required',
          },
          { status: 400 }
        )
      }
      const firstChargeCents = Math.round(sa.surchargeCents / 2)
      pendingSecondChargeCents = sa.surchargeCents - firstChargeCents
      orderItemSurchargeCents = firstChargeCents
      const itemDollars = orderItemSurchargeCents / 100
      orderData.items.push({
        // Server-injected: 'surcharge' is intentionally NOT in the client Zod enum
        // (clients can't fake a $0 surcharge line). The outer object cast widens to the
        // route's items[] union; this property cast bridges through `any`.
        item_type: 'surcharge' as never,
        item_category: undefined,
        description,
        quantity: 1,
        unit_price: itemDollars,
        total_price: itemDollars,
      } as typeof orderData.items[number])
    }

    // Compute the discount base — shared with the edit route so create + edit
    // apply % promos to the same eligible-items subtotal (brochure-box
    // purchases are excluded; see lib/orders/pricing.ts for the rationale).
    const discountableSubtotal = computeDiscountableSubtotal(orderData.items)

    // Handle promo code discount
    let discount = 0
    let promoCodeId: string | undefined = undefined
    let fuelSurchargeWaived = false
    if (orderData.promo_code_id) {
      const promoCode = await prisma.promoCode.findUnique({
        where: { id: orderData.promo_code_id },
      })
      if (promoCode && promoCode.isActive) {
        // Check per-customer usage before applying
        const maxUsesPerCustomer = promoCode.maxUses ?? 1
        const userUsageCount = await prisma.promoCodeUsage.count({
          where: {
            userId: user.id,
            promoCodeId: promoCode.id,
          },
        })
        if (userUsageCount >= maxUsesPerCustomer) {
          return NextResponse.json({ error: 'You have already used this promo code' }, { status: 400 })
        }

        // Validate and calculate discount (only on discountable items - excludes brochure box purchases)
        if (promoCode.discountType === 'percentage') {
          discount = discountableSubtotal * (Number(promoCode.discountValue) / 100)
        } else {
          discount = Math.min(Number(promoCode.discountValue), discountableSubtotal)
        }
        discount = Math.round(discount * 100) / 100
        promoCodeId = promoCode.id
        fuelSurchargeWaived = promoCode.waiveFuelSurcharge

        // NOTE: Usage is recorded AFTER order creation succeeds (below)
      }
    }

    // First-pass pricing using the shared helper (6% fallback tax, or $0 when
    // the customer supplies their own post — Ryan, Slack 2026-12-23). Stripe
    // Tax may override below for taxable orders if it returns > 0; if so we
    // re-compute via the helper with `taxOverride` so all totals stay consistent.
    const taxExempt = isTaxExemptPostType(orderData.post_type)
    const fallbackPricing = computeOrderPricing({
      items: orderData.items,
      hasPostType: !!orderData.post_type,
      isExpedited: orderData.is_expedited,
      discount,
      fuelSurchargeWaived,
      taxExempt,
    })

    // Try Stripe Tax for a more accurate rate. Skipped when the order is
    // tax-exempt ("My Own Post"). For taxable orders, if Stripe returns 0
    // or throws, the fallback's 6% is the business-policy floor.
    let taxOverride: number | undefined
    if (!taxExempt) {
      try {
        // Build line items for Stripe Tax calculation — EXCLUDE the untaxed
        // service charges (OOA 'surcharge', 'pickup_fee') so Stripe doesn't tax
        // them. KY non-taxable rule, the same set the helper's tax base uses.
        const taxLineItems = orderData.items
          .filter(item => !UNTAXED_ITEM_TYPES.has(item.item_type as string))
          .map((item, index) => ({
            amount: Math.round(item.total_price * 100), // Convert to cents
            reference: `item_${index}_${item.item_type}`,
            // Use general services tax code - Stripe will apply appropriate rate
            tax_code: 'txcd_99999999',
          }))

        // Add expedite fee as a line item if applicable
        if (fallbackPricing.expediteFee > 0) {
          taxLineItems.push({
            amount: Math.round(fallbackPricing.expediteFee * 100),
            reference: 'expedite_fee',
            tax_code: 'txcd_99999999',
          })
        }

        // Same for the no-post service-trip fee. The helper's tax base includes
        // it, so leaving it out here meant Stripe priced a base $40 short and
        // that result became the taxOverride — the same order was taxed $2.40
        // less when Stripe answered than when the 6% fallback ran, and less
        // than the identical order placed through the cart. Not in
        // orderData.items (the helper derives it from hasPostType), so it has
        // to be pushed explicitly, like the expedite fee above.
        if (fallbackPricing.noPostSurcharge > 0) {
          taxLineItems.push({
            amount: Math.round(fallbackPricing.noPostSurcharge * 100),
            reference: 'no_post_surcharge',
            tax_code: 'txcd_99999999',
          })
        }

        // Apply discount proportionally (reduce first item amount for simplicity)
        if (discount > 0 && taxLineItems.length > 0) {
          const discountCents = Math.round(discount * 100)
          taxLineItems[0].amount = Math.max(0, taxLineItems[0].amount - discountCents)
        }

        const taxResult = await calculateTax(taxLineItems, {
          line1: orderData.property_address,
          city: orderData.property_city,
          state: orderData.property_state || 'KY',
          postal_code: orderData.property_zip,
          country: 'US',
        })

        const stripeTax = taxResult.taxAmountExclusive / 100 // Convert back from cents

        // If Stripe Tax returns 0 (e.g., services classified as non-taxable), use fallback
        // Pink Posts charges 6% on all orders as a business decision
        if (stripeTax > 0) {
          taxOverride = stripeTax
          console.log('Stripe Tax calculated:', { tax: stripeTax, breakdown: taxResult.taxBreakdown })
        } else {
          console.log('Stripe Tax returned 0, using fallback:', { tax: fallbackPricing.tax })
        }
      } catch (taxError) {
        // Fallback to manual calculation if Stripe Tax fails
        console.warn('Stripe Tax calculation failed, using fallback rate:', taxError)
      }
    }

    // Final pricing: re-run the helper with the Stripe Tax override if one
    // was returned, so the total is consistent with the actual tax used.
    const pricing = taxOverride !== undefined
      ? computeOrderPricing({
          items: orderData.items,
          hasPostType: !!orderData.post_type,
          isExpedited: orderData.is_expedited,
          discount,
          fuelSurchargeWaived,
          taxOverride,
          taxExempt,
        })
      : fallbackPricing

    // CR4 (Round 22): flat-fee accounts pay a fixed rate regardless of items
    // selected. Enforced HERE on the server (item totals are client-trusted, so
    // the UI alone can't be authoritative). Real items are still persisted below
    // for fulfillment; only the money fields are clamped. Suppresses expedite,
    // no-post and promo discount.
    //
    // NOT the out-of-area fee. That used to be swallowed too, so an out-of-area
    // flat-fee order billed the same as one next door; Ryan wants it charged
    // on top, in its own bucket, and exempts an account per-profile when he
    // doesn't (2026-09-27). The amount is the one already decided above —
    // the install half.
    const isFlatFee = !!payer.flatFeeBilling
    const flat = isFlatFee
      ? computeFlatFeePricing(undefined, undefined, orderItemSurchargeCents / 100, taxExempt)
      : null
    const finalSubtotal = flat ? flat.subtotal : pricing.subtotal
    const finalDiscount = flat ? 0 : discount
    const finalFuelSurcharge = flat ? flat.fuelSurcharge : pricing.fuelSurcharge
    const finalNoPostSurcharge = flat ? 0 : pricing.noPostSurcharge
    const finalExpediteFee = flat ? 0 : pricing.expediteFee
    const finalTax = flat ? flat.tax : pricing.tax
    const total = flat ? flat.total : pricing.total
    // Matches orderItemSurchargeCents (the actual OrderItem amount — the
    // install half) so the edit route's
    // reconciliation math stays correct. NOT the always-full sa.surchargeCents.
    // Flat-fee orders keep it too now: it is how the edit route recovers the
    // locked flat rate (subtotal − this; lib/orders/pricing.ts lockedFlatBase).
    const finalServiceAreaSurchargeCents = orderItemSurchargeCents

    // Invoice-billing payers skip the Stripe charge at checkout — their orders
    // accumulate as pending_invoice and an admin collects via /admin/invoices.
    const isInvoiceBilling = !!payer.invoiceBilling

    // INVENTORY OWNERSHIP. Every customer_*_id on this order must belong to
    // the agent or the actor, and must still be in storage. Until now the
    // create path flipped these rows by id alone — see
    // lib/orders/inventory-ownership.ts for why that was survivable and why it
    // stops being so the moment agents can see a shared brokerage pool.
    // Runs here, with the other 400s, so a bad id never reaches Stripe.
    const allowedOwners = await allowedInventoryOwnerIds({
      orderUserId: user.id,
      actorId: actor.id,
    })
    const inventoryFailures = await checkInventoryOwnership(orderData.items, allowedOwners)
    if (inventoryFailures.length > 0) {
      console.warn('[orders] inventory ownership check failed', {
        actorId: actor.id,
        orderUserId: user.id,
        failures: inventoryFailures.map((f) => ({ field: f.field, id: f.id, reason: f.reason })),
      })
      return NextResponse.json(
        { error: describeInventoryFailures(inventoryFailures), code: 'inventory_unavailable' },
        { status: 400 }
      )
    }

    // EVERY 400 MUST FIRE BEFORE THE CARD IS TOUCHED. These two checks used to
    // sit just above prisma.order.create — i.e. AFTER createPaymentIntent had
    // already captured. An unknown post type therefore charged the customer and
    // then returned "Invalid post type" with no Order row, no confirmation
    // email, and no refund or PI cancel; the agent retried and was charged
    // again. Latent until now (the wizard only ever sent names that existed),
    // but shipping a new post tile whose DB row lands separately would have
    // made it fire on every "My Own Post" order in the gap between the deploy
    // and the insert script. The batch route already validates before it
    // charges (batch/route.ts:271-281 then :738).
    //
    // Both blocks read only `orderData` and write only `postTypeId`, which is
    // not consumed until prisma.order.create far below — so this is a pure
    // move with no reordering of anything else.

    // Get the post type (optional - orders can be for other services only)
    // open_house is handled as no-post (wire frames are the service)
    let postTypeId: string | null = null
    if (orderData.post_type && orderData.post_type !== 'open_house') {
      console.log('Looking up post type:', orderData.post_type)
      const postType = await prisma.postType.findFirst({
        where: { name: orderData.post_type },
      })

      if (!postType) {
        console.error('Post type not found:', orderData.post_type)
        // List available post types for debugging
        const availableTypes = await prisma.postType.findMany({ select: { name: true } })
        console.error('Available post types:', availableTypes.map(t => t.name))
        return NextResponse.json({ error: `Invalid post type: ${orderData.post_type}` }, { status: 400 })
      }
      console.log('Found post type:', postType.name, postType.id)
      postTypeId = postType.id
    } else {
      console.log('No post type selected (or open house) - order is for other services only')
    }

    // Validate property type before creating order
    const validPropertyTypes = ['residential', 'commercial', 'land', 'multi_family', 'house', 'construction', 'bare_land']
    if (!validPropertyTypes.includes(orderData.property_type)) {
      console.error('Invalid property type:', orderData.property_type)
      return NextResponse.json({ error: `Invalid property type: ${orderData.property_type}` }, { status: 400 })
    }
    console.log('Property type valid:', orderData.property_type)

    // Shrink the install-location photo BEFORE any Stripe call. Phones hand us
    // 4–5 MB, which used to blow past the installer email's photo cap and bloat
    // every admin page load (Ryan, 2026-09-08). Re-encoding takes a few hundred
    // ms, and the PaymentIntent below captures immediately — doing this after
    // the charge would widen the charged-but-no-order window for no reason.
    // The batch route compresses before its transaction for the same reason.
    // Best-effort: on any failure this returns the original string.
    const locationImage = await compressImageDataUri(orderData.installation_location_image)

    // Broker-billed card order: charge the BROKER's default card. The agent
    // can't pick one (their own cards belong to their own Stripe customer and
    // the checkout UI shows "Billed to [broker]" instead of a picker), so any
    // payment_method_id from the client is ignored. No default card = refuse
    // before Stripe is touched, rather than charging the agent.
    let paymentMethodId = orderData.payment_method_id
    if (billedToUserId && !isInvoiceBilling && total > 0) {
      const brokerCard = await prisma.paymentMethod.findFirst({
        where: { userId: payer.id, isDefault: true },
        select: { stripePaymentMethodId: true },
      })
      if (!brokerCard || !payer.stripeCustomerId) {
        return NextResponse.json(
          {
            error: `Your orders are billed to ${payer.fullName || payer.name || 'your broker'}, but there's no card on file for them. Please contact Pink Posts.`,
            code: 'broker_no_card',
          },
          { status: 400 }
        )
      }
      paymentMethodId = brokerCard.stripePaymentMethodId
    }

    // Create or get Stripe customer — always the payer (who is charged),
    // never the agent. For on-behalf-of orders this means the team_admin's
    // Stripe customer. Skipped entirely for invoice-billing payers.
    let stripeCustomerId = payer.stripeCustomerId
    if (!isInvoiceBilling && !stripeCustomerId) {
      try {
        const stripeCustomer = await createCustomer(payer.email, payer.fullName || payer.name || '')
        stripeCustomerId = stripeCustomer.id

        await prisma.user.update({
          where: { id: payer.id },
          data: { stripeCustomerId },
        })
      } catch (customerError) {
        console.error('Error creating Stripe customer:', customerError)
        const friendlyMessage = getStripeErrorMessage(customerError)
        return NextResponse.json(
          { error: friendlyMessage || 'Unable to set up payment. Please try again or contact support.' },
          { status: 400 }
        )
      }
    }

    // Create payment intent (skip for $0 orders - fully discounted; skip
    // entirely for invoice-billing payers — collection happens later).
    let paymentIntent: { id: string; status: string; client_secret: string | null } | null = null
    if (!isInvoiceBilling && total > 0) {
      try {
        paymentIntent = await createPaymentIntent(
          total,
          stripeCustomerId ?? undefined,
          paymentMethodId,
          // The broker's stored card, charged while the AGENT is at checkout:
          // merchant-initiated, so a bank check can't land on the agent.
          billedToUserId ? { offSession: true } : undefined
        )
      } catch (paymentError) {
        console.error('Payment intent creation failed:', paymentError)
        const friendlyMessage = getStripeErrorMessage(paymentError)
        // Forensic trail — without this row, debugging a customer's failed
        // checkout requires logs we may not retain. This was the gap that
        // hid the round-5 createPaymentIntent regression for ~18h.
        try {
          await audit({
            actor: { id: actor.id, email: actor.email, role: actor.role },
            action: AuditAction.CartCheckoutFail,
            targetType: 'order',
            targetId: null,
            metadata: {
              stage: 'single_pi_create',
              total,
              payment_method_id: paymentMethodId ?? null,
              billed_to_user_id: billedToUserId,
              stripe_message: friendlyMessage ?? (paymentError instanceof Error ? paymentError.message : String(paymentError)),
            },
            request,
          })
        } catch {}
        return NextResponse.json(
          {
            error: billedToUserId
              ? `We couldn't charge ${payer.fullName || payer.name || 'your broker'}'s card on file. Please contact them or Pink Posts.`
              : friendlyMessage || 'Payment failed. Please check your card details and try again.',
          },
          { status: 400 }
        )
      }
    }

    // Create order
    console.log('Creating order with data:', {
      postTypeId,
      propertyType: orderData.property_type,
      propertyAddress: orderData.property_address,
    })
    const order = await prisma.order.create({
      data: {
        orderNumber: generateOrderNumber(),
        userId: user.id,
        placedByUserId,
        billedToUserId,
        // Team-admin-only field: free-text name of the agent who sold the
        // property. Trimmed; null if blank.
        // Broker-billed: always the agent's own roster name (it decides which
        // of the broker's per-agent invoices the order lands on), never the
        // client's free text.
        placedForAgentName: billedAgentRosterName ?? ((body.placed_for_agent_name ?? '').toString().trim() || null),
        postTypeId,
        propertyType: orderData.property_type as any,
        propertyAddress: orderData.property_address,
        propertyCity: orderData.property_city,
        propertyState: orderData.property_state || 'KY',
        propertyZip: orderData.property_zip,
        propertyNotes: orderData.installation_notes,
        installationLocationImage: locationImage,
        // Installation details
        isGatedCommunity: orderData.is_gated_community || false,
        gateCode: orderData.gate_code,
        hasMarkerPlaced: orderData.has_marker_placed || false,
        streetNumbersVisible: orderData.street_numbers_visible ?? null,
        signOrientation: orderData.sign_orientation,
        signOrientationOther: orderData.sign_orientation_other,
        installationLocation: orderData.installation_location,
        scheduledDate: orderData.requested_date ? new Date(orderData.requested_date + 'T12:00:00Z') : null,
        isExpedited: orderData.is_expedited,
        subtotal: finalSubtotal,
        fuelSurcharge: finalFuelSurcharge,
        noPostSurcharge: finalNoPostSurcharge,
        // CR2: no PPI post in the ground (agent's own post / open house / no
        // post) ⇒ no recurring post-rental. See postRentalApplies — this used
        // to be `!post_type`, which could not actually cover the "agent's own
        // post" case its comment claimed.
        postRentalDisabled: !postRentalApplies(orderData.post_type),
        expediteFee: finalExpediteFee,
        discount: finalDiscount,
        tax: finalTax,
        total,
        // CR4: mark flat-fee orders so edits recompute as flat (no diff-charge).
        flatFeeApplied: isFlatFee,
        // The flat rate itself, stored outright — see lockedFlatBase.
        flatFeeBase: isFlatFee ? FLAT_FEE_BASE : null,
        // WHY: persist actual surcharge so reporting + invoice math match what the customer paid.
        serviceAreaSurchargeCents: finalServiceAreaSurchargeCents,
        serviceAreaCenterId: sa.decidedBy?.centerId ?? null,
        serviceAreaDriveMinutes: sa.decidedBy?.driveTimeMinutes ?? null,
        serviceAreaDriveMiles: sa.decidedBy?.driveMiles ?? null,
        serviceAreaDriveTimeSource: sa.decidedBy?.driveTimeSource ?? null,
        serviceAreaSecondChargeCents: pendingSecondChargeCents > 0 ? pendingSecondChargeCents : null,
        serviceAreaSecondChargeStatus: pendingSecondChargeCents > 0 ? 'pending' : null,
        promoCodeId,
        paymentIntentId: paymentIntent?.id || null,
        paymentStatus: isInvoiceBilling
          ? 'pending_invoice'
          : !paymentIntent ? 'succeeded' : paymentIntent.status === 'succeeded' ? 'succeeded' : 'processing',
        orderItems: {
          create: orderData.items.map((item) => ({
            itemType: item.item_type,
            itemCategory: item.item_category,
            description: item.description,
            quantity: item.quantity,
            unitPrice: item.unit_price,
            totalPrice: item.total_price,
            customerSignId: item.customer_sign_id,
            customerRiderId: item.customer_rider_id,
            customerLockboxId: item.customer_lockbox_id,
            customerBrochureBoxId: item.customer_brochure_box_id,
            customValue: item.custom_value,
          })),
        },
      },
      include: {
        orderItems: true,
      },
    })

    // Audit surcharge application now that the order row exists.
    if (sa.tier === 'surcharge' && sa.decidedBy) {
      await audit({
        actor: { id: actor.id, email: actor.email, role: actor.role },
        action: AuditAction.ServiceAreaSurchargeApplied,
        targetType: 'order',
        targetId: order.id,
        metadata: {
          centerId: sa.decidedBy.centerId,
          centerName: sa.decidedBy.centerName,
          driveTimeMinutes: sa.decidedBy.driveTimeMinutes,
          surchargeCents: sa.surchargeCents,
          zip: orderData.property_zip,
        },
        request,
      })
    }

    // Mark inventory items as no longer in storage after order is created.
    // If payment later fails (3DS abandoned, card declined, etc.), the webhook
    // for payment_intent.payment_failed / canceled restores these items —
    // see app/api/webhooks/stripe/route.ts.
    // updateMany, not update, so `inStorage: true` and the owner allowlist can
    // both sit in the WHERE. The ownership check above runs before Stripe, but
    // a concurrent order could consume the same row in between — a bare
    // `update({ where: { id } })` would happily flip an item already out at a
    // property and attach it to a second live order. A zero match here means
    // we lost that race; it is logged loudly rather than passing silently.
    // (The single-order path still has no reservations; holds arrive with the
    // shared brokerage pool, where contention becomes real.)
    const allowedOwnerList = Array.from(allowedOwners)
    const guard = (id: string) => ({ id, inStorage: true, userId: { in: allowedOwnerList } })
    const inventoryUpdates: Promise<{ count: number }>[] = []
    const inventoryRefs: Array<{ kind: string; id: string }> = []
    // ONE ROW, ONE UPDATE. The wizard can legitimately put the same stored
    // sign on the main post and the second post, and a second guarded
    // updateMany for an id we just flipped necessarily matches 0 rows — which
    // the race check below would report as a lost race on a perfectly fine
    // order.
    const seenInventory = new Set<string>()
    const queue = (
      kind: string,
      id: string | null | undefined,
      run: (id: string) => Promise<{ count: number }>
    ) => {
      if (!id) return
      const key = `${kind}:${id}`
      if (seenInventory.has(key)) return
      seenInventory.add(key)
      inventoryRefs.push({ kind, id })
      inventoryUpdates.push(run(id))
    }
    for (const item of orderData.items) {
      queue('sign', item.customer_sign_id, (id) =>
        prisma.customerSign.updateMany({ where: guard(id), data: { inStorage: false } }))
      queue('rider', item.customer_rider_id, (id) =>
        prisma.customerRider.updateMany({ where: guard(id), data: { inStorage: false } }))
      queue('lockbox', item.customer_lockbox_id, (id) =>
        prisma.customerLockbox.updateMany({ where: guard(id), data: { inStorage: false } }))
      queue('brochure_box', item.customer_brochure_box_id, (id) =>
        prisma.customerBrochureBox.updateMany({ where: guard(id), data: { inStorage: false } }))
    }
    if (inventoryUpdates.length > 0) {
      const results = await Promise.all(inventoryUpdates)
      const missed = results
        .map((r, i) => ({ r, ref: inventoryRefs[i] }))
        .filter((x) => x.r.count === 0)
        .map((x) => x.ref)
      if (missed.length > 0) {
        console.error(
          `[orders] inventory race on ${order.orderNumber} — ${missed.length} item(s) were consumed between validation and write; they remain out of storage and the order still references them`,
          { orderNumber: order.orderNumber, missed }
        )
      }
      console.log(`Marked ${inventoryUpdates.length - missed.length} inventory item(s) as out of storage for order ${order.orderNumber}`)
    }

    // Record promo code usage AFTER order is successfully created
    if (promoCodeId) {
      await prisma.promoCodeUsage.create({
        data: {
          userId: user.id,
          promoCodeId,
        },
      })
    }

    // Send emails if payment succeeded (or order is free). Invoice-billing
    // orders also send synchronously since no PI / webhook will fire later.
    const orderPaymentStatus = isInvoiceBilling
      ? 'pending_invoice'
      : !paymentIntent ? 'succeeded' : paymentIntent.status
    console.log(`Order ${order.orderNumber} created, payment status: ${orderPaymentStatus}`)
    if (orderPaymentStatus === 'succeeded' || isInvoiceBilling) {
      // Reserve the email slot first so the webhook (which also fires for this
      // PI) can't double-send. Whichever path wins the conditional update sends.
      const emailReserved = await prisma.order.updateMany({
        where: { id: order.id, confirmationEmailSentAt: null },
        data: { confirmationEmailSentAt: new Date() },
      })
      if (emailReserved.count > 0) {
        console.log(`Payment succeeded immediately, sending emails for order ${order.orderNumber}`)
        const assignedAgent = await resolveAssignedAgent({
          placedForAgentName: order.placedForAgentName,
          teamId: user.teamId,
        })
        try {
          await Promise.all([
            sendOrderConfirmationEmail({
              customerName: user.fullName || user.name || '',
              customerEmail: user.email,
              orderNumber: order.orderNumber,
              propertyAddress: `${order.propertyAddress}, ${order.propertyCity}, ${order.propertyState} ${order.propertyZip}`,
              total: Number(order.total),
              items: orderData.items,
              requestedDate: orderData.requested_date,
              installationNotes: orderData.installation_notes || undefined,
              // Pref gate — checkout user is the recipient of the order confirmation.
              recipientUserId: user.id,
              isInvoiceBilling,
              ...(billedToUserId ? { billedToName: payer.fullName || payer.name || payer.email } : {}),
            }),
            // Broker billing: the broker it's billed to gets a copy too
            // (Ryan, 2026-11-09 — "both would be much better").
            ...(billedToUserId
              ? [
                  sendOrderConfirmationEmail({
                    customerName: payer.fullName || payer.name || '',
                    customerEmail: payer.email,
                    orderNumber: order.orderNumber,
                    propertyAddress: `${order.propertyAddress}, ${order.propertyCity}, ${order.propertyState} ${order.propertyZip}`,
                    total: Number(order.total),
                    items: orderData.items,
                    requestedDate: orderData.requested_date,
                    installationNotes: orderData.installation_notes || undefined,
                    recipientUserId: payer.id,
                    isInvoiceBilling,
                    billedForAgentName: user.fullName || user.name || user.email,
                  }),
                ]
              : []),
            sendAdminOrderNotification({
              orderNumber: order.orderNumber,
              customerName: user.fullName || user.name || '',
              customerEmail: user.email,
              customerPhone: user.phone || '',
              propertyAddress: `${order.propertyAddress}, ${order.propertyCity}, ${order.propertyState} ${order.propertyZip}`,
              total: Number(order.total),
              items: orderData.items,
              requestedDate: orderData.requested_date,
              isExpedited: orderData.is_expedited,
              propertyType: orderData.property_type,
              postType: orderData.post_type || undefined,
              installationNotes: orderData.installation_notes || undefined,
              installationLocation: orderData.installation_location || undefined,
              isGatedCommunity: orderData.is_gated_community,
              gateCode: orderData.gate_code || undefined,
              hasMarkerPlaced: orderData.has_marker_placed,
              signOrientation: orderData.sign_orientation || undefined,
              signOrientationOther: orderData.sign_orientation_other || undefined,
              // The CLAMPED figures — the same ones written to the order row
              // and summing to `total` above. This block used to pass the raw
              // `pricing.*`, so a flat-fee account's admin email itemised a
              // subtotal, discount, expedite fee, $40 no-post fee and tax that
              // were never charged, next to a flat-fee total they don't add up
              // to. Flat-fee clamps every one of these to 0 or a fixed value
              // (see finalSubtotal/finalNoPostSurcharge etc. above).
              subtotal: finalSubtotal,
              discount: finalDiscount,
              promoCode: orderData.promo_code || undefined,
              fuelSurcharge: finalFuelSurcharge,
              noPostSurcharge: finalNoPostSurcharge,
              expediteFee: finalExpediteFee,
              tax: finalTax,
              installationLocationImage: order.installationLocationImage,
              assignedAgentName: assignedAgent?.name ?? null,
              assignedAgentPhone: assignedAgent?.phone ?? null,
              isInvoiceBilling,
            }),
          ])
          console.log(`Emails sent successfully for order ${order.orderNumber}`)
        } catch (emailError) {
          console.error(`Error sending emails for order ${order.orderNumber}:`, emailError)
          // Roll back the reservation so the webhook (or a manual replay) can retry.
          await prisma.order.updateMany({
            where: { id: order.id, confirmationEmailSentAt: { not: null } },
            data: { confirmationEmailSentAt: null },
          }).catch(() => {})
        }
      } else {
        console.log(`Order ${order.orderNumber}: confirmation email already reserved (webhook beat us) — skipping send`)
      }
    } else {
      console.log(`Payment not immediately succeeded (status: ${orderPaymentStatus}), emails will be sent via webhook`)
    }

    return NextResponse.json({
      order,
      clientSecret: paymentIntent?.client_secret || null,
      paymentStatus: orderPaymentStatus,
    })
  } catch (error) {
    console.error('Error creating order:', error)

    // Check if it's a Stripe error that slipped through
    const stripeMessage = getStripeErrorMessage(error)
    if (stripeMessage) {
      return NextResponse.json({ error: stripeMessage }, { status: 400 })
    }

    // For other errors, return a helpful message
    return NextResponse.json(
      { error: 'Something went wrong while placing your order. Please try again or contact support if the issue persists.' },
      { status: 500 }
    )
  }
}
