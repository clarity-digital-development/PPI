'use client'

import { useState, useEffect, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { CreditCard, Lock, AlertCircle, Tag, CheckCircle, Loader2, Plus } from 'lucide-react'
import { Button, Input } from '@/components/ui'
import { AddCardModal } from '@/components/billing'
import { cn } from '@/lib/utils'
import { getStripe } from '@/lib/stripe/client'
import { useCart, NO_AGENT_LABEL } from '@/lib/cart'
import { lockboxDescriptionSuffix } from '@/lib/orders/lockbox-description'
import type { StepProps } from '../types'
import { PRICING } from '../types'
import { FLAT_FEE_BASE, computeOrderPricing, computeDiscountableSubtotal, isTaxExemptPostType, type OrderItemForPricing } from '@/lib/orders/pricing'
import { PICKUP_FEE_DESCRIPTION, sanitizePickupAddress, signInstallDescription, signLocationToCategory } from '@/lib/orders/sign-descriptions'
import { mainSignIsPickup, secondSignIsPickup, signChoiceProblem } from '../sign-choice'
import { customRiderLabel } from '../RiderSelector/constants'
import { withPickupLocation } from '@/lib/orders/rider-pickup'
import { closedDayReason, getNextAvailableDate, toDateStr } from '@/lib/scheduling'

// Post type values are now the display names themselves

export function ReviewStep({
  formData,
  updateFormData,
  inventory,
  paymentMethods,
  isSubmitting,
  setIsSubmitting,
  onBehalfOf,
  placedForMemberId,
  currentUserRole,
  mode = 'create',
  orderId,
  editMeta,
  lockboxInstallFee,
  pickupFee,
  flatFee,
  invoiceBilling,
  billedTo,
  adminView,
  editingCartItemId,
  originalRequestedDate,
}: StepProps) {
  // Edit mode reuses this step to save changes to an existing order (PATCH,
  // no re-charge) rather than creating + paying for a new one.
  const isEdit = mode === 'edit'
  // Owned-lockbox install fee (sentri/supra, mechanical-owned, at-property).
  // Normally $5; $0 for free-install brokers (e.g. Semonin). Rental unaffected.
  const lockboxInstall = lockboxInstallFee ?? PRICING.lockbox_install
  // $10 sign-pickup fee (Ryan, 2026-09-15): once per ORDER when either post's
  // sign is picked up from another location; $0 for waived teams. A preview —
  // the server re-derives it (lib/orders/pickup-fee.ts) with the same rule.
  const pickupFeeAmount = pickupFee ?? PRICING.pickup_fee
  const pickupFeeCharged =
    (mainSignIsPickup(formData) || secondSignIsPickup(formData)) && pickupFeeAmount > 0 ? pickupFeeAmount : 0
  // Cart + agent-name input are enabled for team-admin accounts AND for
  // Pink Posts internal admins (so admin@pinkposts.com can test/use the
  // same flow). Also enabled when an admin is placing on behalf of a
  // specific agent. Regular customers get the classic single-order flow.
  // Never enabled while editing (an edit is a single in-place update).
  const isTeamAdmin = currentUserRole === 'team_admin' || currentUserRole === 'admin'
  const cartEnabled = (isTeamAdmin || !!onBehalfOf) && !isEdit
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [promoCodeInput, setPromoCodeInput] = useState(formData.promo_code || '')
  const [promoCodeError, setPromoCodeError] = useState<string | null>(null)
  const [promoCodeSuccess, setPromoCodeSuccess] = useState<string | null>(
    formData.promo_code_id ? `Promo code "${formData.promo_code}" applied!` : null
  )
  const [applyingPromo, setApplyingPromo] = useState(false)
  const [showAddCard, setShowAddCard] = useState(false)
  const [localPaymentMethods, setLocalPaymentMethods] = useState(paymentMethods || [])
  const [calculatedTax, setCalculatedTax] = useState<number | null>(null)
  const [taxRate, setTaxRate] = useState<string>('6%') // Default display
  const [loadingTax, setLoadingTax] = useState(false)
  // True while an address-aware requote is in flight — gates submit so the
  // customer can never confirm against a stale/haversine-only number that a
  // moment later resolves to a different (Google Routes) surcharge.
  const [loadingServiceAreaQuote, setLoadingServiceAreaQuote] = useState(false)
  // True when the quote endpoint errored or timed out. Distinct from "quote
  // came back and there's no fee": on a failure we do NOT know whether this
  // address carries an out-of-area fee, and the server will refuse the order
  // if it does and no agreement was captured.
  const [serviceAreaQuoteFailed, setServiceAreaQuoteFailed] = useState(false)
  // WHY: cart preview needs the same surcharge the server will inject — otherwise display ≠ charge.
  const [serviceAreaQuote, setServiceAreaQuote] = useState<{
    tier: 'standard' | 'surcharge' | 'out_of_area' | 'exempt'
    surchargeCents: number
    centerName?: string
    driveTimeMinutes?: number
    driveMiles?: number
    overMiles?: number
    explanation?: string
    contactPhone?: string
    reason?: string
  } | null>(null)

  // Build the "— Box: X · Code: Y" suffix for a selected stored lockbox so the
  // install crew can see which physical box to bring (flows into emails too).
  // The inventory identity and the code typed on the order are separate values
  // and both go out — see lib/orders/lockbox-description.ts.
  const lockboxIdentifierSuffix = (): string => {
    // A box that's already held or out of storage can be missing from the
    // loaded inventory list; that must not swallow the typed code as well.
    const lb = formData.customer_lockbox_id
      ? inventory?.lockboxes.find(l => l.id === formData.customer_lockbox_id)
      : undefined
    return lockboxDescriptionSuffix({
      serialNumber: lb?.serial_number,
      code: lb?.lockbox_code,
      accessCode: formData.lockbox_code,
    })
  }

  // Calculate order items and totals. `untaxedType` tags a line the server keeps
  // out of the sales-tax base (UNTAXED_ITEM_TYPES in lib/orders/pricing.ts).
  const orderItems: Array<{ description: string; price: number; excludeFromDiscount?: boolean; untaxedType?: 'pickup_fee' }> = []

  // Post
  if (formData.post_type && formData.post_type !== 'open_house') {
    orderItems.push({
      description: `${formData.post_type} (install & pickup)`,
      price: PRICING.posts[formData.post_type],
    })
    // Wood Panel Post add-ons (only when Wood Panel is selected)
    if (formData.post_type === 'Wood Panel Post' && formData.wood_panel_sign_build) {
      orderItems.push({
        description: 'Wood Panel: sign build',
        price: PRICING.wood_panel_sign_build,
      })
      if (formData.wood_panel_materials) {
        orderItems.push({
          description: 'Wood Panel: materials (4x4 posts, screws, washers)',
          price: PRICING.wood_panel_materials,
        })
      }
    }
  }
  // open_house: no charge for the post itself — wire frames charged separately

  // No-post surcharge (service trip fee when no post is selected; open_house is its own service so no surcharge)
  const noPostSurcharge = !formData.post_type ? PRICING.no_post_surcharge : 0

  // Sign
  if (formData.sign_option === 'stored') {
    const selectedSign = inventory?.signs.find(s => s.id === formData.stored_sign_id)
    orderItems.push({
      description: selectedSign ? `Sign Install: ${selectedSign.description} (from storage)` : 'Sign Install (from storage)',
      price: PRICING.sign_install,
    })
  } else if (formData.sign_option === 'at_property') {
    orderItems.push({
      description: signInstallDescription(formData.sign_location ?? 'listing', formData.sign_pickup_address, false),
      price: PRICING.sign_install,
    })
  }

  // Riders
  formData.riders.forEach((rider) => {
    const source = rider.source ?? (rider.is_rental ? 'rental' : 'owned')
    const price = source === 'rental' ? PRICING.rider_rental : PRICING.rider_install
    // Custom free-text riders (pickup/at-property) — render as "Custom: <name>"
    // so the agent's typed name flows into the review, admin detail, and emails.
    const isCustomText = rider.rider_type.startsWith('custom-text-')
    const valuedLabel = rider.custom_value && !isCustomText
      ? customRiderLabel(rider.rider_type, rider.custom_value)
      : null
    const name = isCustomText
      ? `Custom: ${rider.custom_value || 'rider'}`
      : valuedLabel
        ?? rider.rider_type.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
    const description = source === 'rental'
      ? `Rider Rental: ${name}`
      : source === 'at_property'
        ? withPickupLocation(`Rider Install: ${name} (pickup)`, formData.rider_pickup_location)
        : `Rider Install: ${name} (from storage)`
    orderItems.push({
      description,
      price,
    })
  })

  // Lockbox — enrich description with the selected stored lockbox's serial/code
  // so the install crew knows which physical unit to grab from storage
  if (formData.lockbox_option === 'sentrilock' || formData.lockbox_option === 'mechanical_own') {
    const base = formData.lockbox_option === 'sentrilock' ? 'Sentrilock/Supra Install' : 'Mechanical Lockbox Install'
    orderItems.push({
      description: `${base}${lockboxIdentifierSuffix()}`,
      price: lockboxInstall,
    })
  } else if (formData.lockbox_option === 'at_property') {
    orderItems.push({
      description: `Lockbox Install (at property / pickup)${lockboxIdentifierSuffix()}`,
      price: lockboxInstall,
    })
  } else if (formData.lockbox_option === 'mechanical_rent') {
    orderItems.push({
      description: `Mechanical Lockbox Rental${lockboxIdentifierSuffix()}`,
      price: PRICING.lockbox_rental,
    })
  }

  // Wire Frame Signs
  if (formData.wire_frame_quantity > 0) {
    orderItems.push({
      description: `Wire Frame Sign Install \u00d7 ${formData.wire_frame_quantity}${formData.wire_frame_notes ? ` \u2014 ${formData.wire_frame_notes}` : ''}`,
      price: formData.wire_frame_quantity * PRICING.wire_frame_sign,
    })
  }

  // Solar Lighting
  if (formData.solar_lighting_quantity > 0) {
    orderItems.push({
      description: `Solar Lighting \u00d7 ${formData.solar_lighting_quantity}`,
      price: formData.solar_lighting_quantity * PRICING.solar_lighting,
    })
  }

  // Second Post
  if (formData.second_post_enabled) {
    orderItems.push({
      description: `Second Post${formData.second_post_install_location ? ` \u2014 ${formData.second_post_install_location}` : ''}`,
      price: PRICING.second_post,
    })
    if (formData.second_post_sign_option !== 'none') {
      const storedSign2 = formData.second_post_sign_option === 'stored'
        ? inventory?.signs.find(s => s.id === formData.second_post_stored_sign_id)
        : null
      orderItems.push({
        description: storedSign2
          ? `Second Post Sign Install: ${storedSign2.description} (from storage)`
          : formData.second_post_sign_option === 'at_property'
            ? signInstallDescription(formData.second_post_sign_location ?? 'listing', formData.second_post_pickup_address, true)
            : 'Second Post Sign Install',
        price: PRICING.sign_install,
      })
    }
    if (formData.second_post_riders.length > 0) {
      const ridersTotal = formData.second_post_riders.reduce((sum, r) => sum + (r.is_rental ? PRICING.rider_rental : PRICING.rider_install), 0)
      orderItems.push({
        description: `Second Post Riders \u00d7 ${formData.second_post_riders.length}`,
        price: ridersTotal,
      })
    }
    if (formData.second_post_wire_frame_quantity > 0) {
      orderItems.push({
        description: `Second Post Wire Frame Signs \u00d7 ${formData.second_post_wire_frame_quantity}`,
        price: formData.second_post_wire_frame_quantity * PRICING.wire_frame_sign,
      })
    }
    if (formData.second_post_solar_lighting_quantity > 0) {
      orderItems.push({
        description: `Second Post Solar Lighting \u00d7 ${formData.second_post_solar_lighting_quantity}`,
        price: formData.second_post_solar_lighting_quantity * PRICING.solar_lighting,
      })
    }
  }

  // One sign-pickup fee covers both posts.
  if (pickupFeeCharged > 0) {
    orderItems.push({ description: PICKUP_FEE_DESCRIPTION, price: pickupFeeCharged, untaxedType: 'pickup_fee' })
  }

  // Brochure box (purchases excluded from promo discounts)
  if (formData.brochure_option === 'purchase') {
    orderItems.push({
      description: 'Brochure Box Purchase (includes install)',
      price: PRICING.brochure_box_purchase,
      excludeFromDiscount: true,
    })
  } else if (formData.brochure_option === 'own') {
    orderItems.push({
      description: 'Brochure Box Install (your own)',
      price: PRICING.brochure_box_install,
    })
  }

  // WHY: server pushes a synthetic surcharge OrderItem into items[] then sums — mirror that here.
  // Flat-fee orders DO carry it now: the fee is charged on top of the flat rate rather than
  // swallowed by it (Ryan, 2026-09-27), so this used to zero it for flat accounts and no longer
  // does. An account that shouldn't pay it is exempted in its profile, and the quote endpoint
  // honours that exemption.
  //
  // Split fee (Ryan, 2026-07-09/12): the quote endpoint always returns the
  // FULL surcharge, and every payer sees/pays only HALF now; mirror the
  // server's Math.round(cents / 2) exactly so the confirmed total on this
  // screen matches what is actually charged. The pickup half goes to the card
  // at removal — or, for an invoice-billing payer, onto their next invoice
  // (Ryan, 2026-09-28), which only changes the agreement wording below.
  // The PAYER's flag: the broker's for a broker-billed agent (their invoice
  // gets the pickup half), else this account's.
  const isInvoiceBillingPayer = billedTo ? billedTo.invoice_billing : !!invoiceBilling
  // The one exception is an EDIT of an invoice-account order placed before
  // those split: it carries the whole fee and the server re-prices it whole
  // (keepsUnsplitServiceAreaFee, lib/orders/service-area-lock.ts).
  const skipsOOASplit = isEdit && !!editMeta?.keepsUnsplitFee
  const liveServiceAreaFee = serviceAreaQuote?.tier === 'surcharge'
    ? skipsOOASplit
      ? serviceAreaQuote.surchargeCents / 100
      : Math.round(serviceAreaQuote.surchargeCents / 2) / 100
    : 0
  // EDIT mode mirrors app/api/orders/[id]/edit/route.ts: the order keeps the fee
  // it's locked at, and only an address change re-prices it from a fresh quote.
  // Showing the live quote regardless previewed a different number from the one
  // saved — and, before the edit pages passed invoiceBilling, half of it for an
  // invoice-billed broker whose order carries the whole fee.
  const savedAddress = editMeta?.originalAddress
  // Same test the edit route applies: a blank field counts as unchanged.
  const fieldChanged = (input: string | undefined, saved: string) => {
    const t = input?.trim()
    return !!t && t !== saved
  }
  const addressChanged = !!savedAddress && (
    fieldChanged(formData.property_address, savedAddress.street) ||
    fieldChanged(formData.property_city, savedAddress.city) ||
    fieldChanged(formData.property_state, savedAddress.state) ||
    fieldChanged(formData.property_zip, savedAddress.zip)
  )
  // ...unless the server keeps it anyway: a now-exempt payer with a fee, or a
  // flat order placed before the fee rode on top (lib/orders/service-area-lock.ts).
  const feeRepricesOnAddressChange = addressChanged && !editMeta?.keepsLockedFee
  const useLockedFee = isEdit && editMeta?.lockedServiceAreaFee !== undefined && !feeRepricesOnAddressChange
  const serviceAreaSurcharge = useLockedFee ? editMeta!.lockedServiceAreaFee! : liveServiceAreaFee
  // Consent is required wherever money will actually move in two parts: the
  // direct checkout AND the cart — invoice-billing payers included now that
  // their fee splits too. Never in edit mode (no re-charge there).
  const requiresOOAConsent =
    !isEdit && serviceAreaSurcharge > 0 && serviceAreaQuote?.tier === 'surcharge'
  // When the quote failed we cannot know whether this address carries a
  // splittable fee. Proceeding is a dead end either way: requiresOOAConsent is
  // false so no agreement box renders, yet the server refuses the order if a
  // fee turns out to apply — leaving the customer staring at "please agree to
  // the out-of-area fee terms" with nothing to agree to. On the cart path it
  // is worse: the bad row is persisted and then kills the whole batch at
  // checkout. Block instead, and say why. Edit mode and payers who can never
  // be charged a split fee are unaffected.
  // Flat fee no longer exempts: a flat-fee card payer can owe a split fee too,
  // and since 2026-09-28 neither does invoice billing — the server requires
  // their agreement as well, so letting them through on a $0 preview is the
  // same dead end.
  // In EDIT mode it blocks only when the save will re-price the fee from this
  // address (and then for every payer, invoice-billed included — the server
  // re-resolves for them too): previewing $0 and saving the real fee is the
  // same dead end in a different place.
  const blockedOnQuoteFailure = isEdit
    ? serviceAreaQuoteFailed && feeRepricesOnAddressChange
    : serviceAreaQuoteFailed
  const itemsSubtotal = orderItems.reduce((sum, item) => sum + item.price, 0)
  // Promo codes (and the fuel waiver, which only a promo sets) apply to the
  // single-order checkout only. The cart checkout — every team_admin and
  // on-behalf order — sends no promo fields and app/api/orders/batch prices
  // with no discount, so letting a promo move the total here showed a price
  // the card was never charged: apply 20%, see $80, pay $100. In cart mode
  // the total ignores promos, and the Promo Code box below is hidden, so what
  // is shown is what is charged. This also covers a cart row re-opened with a
  // promo already saved in its form data.
  const promosApply = !cartEnabled
  const fuelSurchargeWaived = promosApply && (formData.fuel_surcharge_waived || false)

  // Build the items array for the shared pricing helper. Mirror the server's
  // items[] shape — only item_type + item_category matter to the helper:
  //   - itemType='surcharge' / 'pickup_fee' → excluded from tax base (the
  //     service-charge non-taxable rule, UNTAXED_ITEM_TYPES)
  //   - itemType='brochure_box' AND itemCategory='purchase' → excluded from
  //     discountable subtotal (Ryan's policy)
  // Other items pass through as 'item' / undefined — the helper sums them
  // into subtotal + tax base equally regardless of their tag.
  const pricingItemsTagged: OrderItemForPricing[] = [
    ...orderItems.map(item => item.excludeFromDiscount
      ? { item_type: 'brochure_box', item_category: 'purchase', total_price: item.price }
      : { item_type: item.untaxedType ?? 'item', total_price: item.price }
    ),
    ...(serviceAreaSurcharge > 0
      ? [{ item_type: 'surcharge', total_price: serviceAreaSurcharge }]
      : []),
  ]

  // Recompute the live discount from the stored promo type+value (set at
  // apply-promo time). Pre-Round 27 this came from `formData.discount` which
  // was frozen at apply time, so the displayed total drifted away from the
  // server's recomputation whenever items changed afterwards.
  const discountableSubtotal = computeDiscountableSubtotal(pricingItemsTagged)
  let discount = 0
  if (!promosApply) {
    // See promosApply above — the cart can't carry a promo.
  } else if (formData.promo_code_id && formData.promo_discount_type && formData.promo_discount_value !== undefined) {
    if (formData.promo_discount_type === 'percentage') {
      discount = discountableSubtotal * (Number(formData.promo_discount_value) / 100)
    } else {
      discount = Math.min(Number(formData.promo_discount_value), discountableSubtotal)
    }
    discount = Math.round(discount * 100) / 100
  } else if (formData.discount) {
    // Legacy fallback: formData.discount was set without the type+value
    // captured (e.g., the form was opened on an order placed before this fix).
    // Use the stale value rather than display $0.
    discount = formData.discount
  }

  const taxExempt = isTaxExemptPostType(formData.post_type) && !(isEdit && editMeta?.keepsLegacyOwnPostTax)

  const pricing = computeOrderPricing({
    items: pricingItemsTagged,
    hasPostType: !!formData.post_type,
    isExpedited: formData.schedule_type === 'expedited',
    discount,
    fuelSurchargeWaived,
    // The helper computes 6% fallback tax; if the server's Stripe Tax preview
    // returned a different value, override here so the display matches.
    taxOverride: calculatedTax !== null ? calculatedTax : undefined,
    taxExempt,
  })

  const subtotal = pricing.subtotal
  const expediteFee = pricing.expediteFee
  const fuelSurcharge = pricing.fuelSurcharge
  const discountedSubtotal = Math.max(0, subtotal - discount)
  const tax = pricing.tax
  const total = pricing.total

  // CR4: flat-fee accounts are billed a fixed amount per order regardless of
  // items. The server is authoritative (it clamps on create/edit); this only
  // changes what the review screen DISPLAYS so it matches what will be charged.
  const isFlatFee = !!flatFee
  // Edit mode preserves the order's OWN locked base + fuel rate (pre-rate-
  // bump orders keep their original amounts — matches the server's
  // baseOverride/fuelOverride in computeFlatFeePricing). Create mode has no
  // editMeta and uses the current constants, correct for a brand-new order.
  // Guarded with a real-positive-number check (not just !== undefined) so a
  // corrupt/zero persisted value falls back to the constant instead of
  // silently rendering $0.00 or $NaN.
  const isPositiveNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
  const flatFeeBase = isEdit && isPositiveNumber(editMeta?.flatFeeBase) ? editMeta!.flatFeeBase! : FLAT_FEE_BASE
  const flatFeeFuel = isEdit && isPositiveNumber(editMeta?.flatFeeFuel) ? editMeta!.flatFeeFuel! : PRICING.fuel_surcharge
  const flatTax = taxExempt ? 0 : Math.round(flatFeeBase * PRICING.tax_rate * 100) / 100
  // The flat rate alone, for the "billed a flat $X per order" note...
  const flatRateTotal = Math.round((flatFeeBase + flatFeeFuel + flatTax) * 100) / 100
  // ...and what is actually charged: the out-of-area fee rides on top, untaxed,
  // matching computeFlatFeePricing on the server.
  const flatTotal = Math.round((flatRateTotal + serviceAreaSurcharge) * 100) / 100
  const displayTotal = isFlatFee ? flatTotal : total

  // The out-of-area "couldn't check" notice and the split-fee agreement box.
  // Rendered in BOTH total layouts: they used to live only inside the
  // non-flat one, which was harmless while flat-fee accounts never carried
  // the fee. Now they can, and a flat-fee card payer would be required to
  // agree to a box that was never shown — a disabled button with no way on.
  const ooaGate = (
    <>
    {/* Required consent for the split out-of-area fee (Ryan,
        2026-07-09/12): half charged now (the line above), half more when
        removal gets scheduled — auto-charged to the card, or for an
        invoice-billing payer added to their next invoice (2026-09-28).
        Full details live in the "What's this?" expander on the fee line
        right above — deliberately not duplicated here. */}
    {/* A disabled button with no stated reason reads as a broken page. */}
    {blockedOnQuoteFailure && (
      <div className="rounded-lg border border-amber-300 bg-amber-50 p-3">
        <p className="text-xs text-amber-900 leading-relaxed">
          We couldn&apos;t check this address for out-of-area fees just now. Give it a
          moment — this usually clears on its own. If it keeps happening, call us on
          859-395-8188 and we&apos;ll place the order for you.
        </p>
      </div>
    )}
    {requiresOOAConsent && (
      <div className="rounded-lg border border-pink-200 bg-pink-50/60 p-3">
        <label className="flex items-start gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={formData.service_area_fee_agreed || false}
            onChange={(e) => updateFormData({ service_area_fee_agreed: e.target.checked })}
            className="mt-0.5 w-4 h-4 text-pink-500 border-gray-300 rounded focus:ring-pink-500"
          />
          {/* The amount is COMPUTED, not the old hardcoded "$25". Under
              per-mile pricing a distant property can owe $45 or more per
              trip, and agreeing to "$25" then being charged $45 is the
              kind of surprise that generates a chargeback. Ryan asked us
              not to re-prompt everyone on the standing policy notice
              ("keep it as is and I'll handle those that have questions"),
              so lib/policy-notices.ts and CURRENT_NOTICE_VERSION are
              untouched — this per-order consent line is separate and has
              to state the real number. */}
          <span className="text-xs text-gray-700 leading-relaxed">
            {/* Invoice-billing payers are never charged at checkout or at
                pickup — both halves land on their invoices, so "will be
                charged" would read as a card charge they didn't expect. */}
            By selecting I Agree, there is a ${serviceAreaSurcharge.toFixed(2)} out of area fee to install{isInvoiceBillingPayer ? ', billed on your invoice' : ''}. When removal is scheduled, ${(
              serviceAreaQuote && serviceAreaQuote.tier === 'surcharge'
                ? (serviceAreaQuote.surchargeCents - Math.round(serviceAreaQuote.surchargeCents / 2)) / 100
                : serviceAreaSurcharge
            ).toFixed(2)} to pickup will be {isInvoiceBillingPayer ? 'added to your next invoice' : 'charged'}.
          </span>
        </label>
      </div>
    )}
    </>
  )

  // Build items for tax calculation (same structure used in submit)
  const buildTaxItems = useCallback(() => {
    const items: Array<{ item_type: string; total_price: number }> = []

    if (formData.post_type && formData.post_type !== 'open_house') {
      items.push({ item_type: 'post', total_price: PRICING.posts[formData.post_type] })
      // Wood panel add-ons count as taxable items too
      if (formData.post_type === 'Wood Panel Post' && formData.wood_panel_sign_build) {
        items.push({ item_type: 'post', total_price: PRICING.wood_panel_sign_build })
        if (formData.wood_panel_materials) {
          items.push({ item_type: 'post', total_price: PRICING.wood_panel_materials })
        }
      }
    }
    if (formData.sign_option === 'stored' || formData.sign_option === 'at_property') {
      items.push({ item_type: 'sign', total_price: PRICING.sign_install })
    }
    formData.riders.forEach((rider) => {
      const price = rider.is_rental ? PRICING.rider_rental : PRICING.rider_install
      items.push({ item_type: 'rider', total_price: price })
    })
    if (formData.lockbox_option === 'sentrilock' || formData.lockbox_option === 'mechanical_own' || formData.lockbox_option === 'at_property') {
      items.push({ item_type: 'lockbox', total_price: lockboxInstall })
    } else if (formData.lockbox_option === 'mechanical_rent') {
      items.push({ item_type: 'lockbox', total_price: PRICING.lockbox_rental })
    }
    if (formData.wire_frame_quantity > 0) {
      items.push({ item_type: 'wire_frame_sign', total_price: formData.wire_frame_quantity * PRICING.wire_frame_sign })
    }
    if (formData.solar_lighting_quantity > 0) {
      items.push({ item_type: 'solar_lighting', total_price: formData.solar_lighting_quantity * PRICING.solar_lighting })
    }
    if (formData.second_post_enabled) {
      items.push({ item_type: 'second_post', total_price: PRICING.second_post })
      if (formData.second_post_sign_option !== 'none') {
        items.push({ item_type: 'sign', total_price: PRICING.sign_install })
      }
      formData.second_post_riders.forEach(rider => {
        items.push({ item_type: 'rider', total_price: rider.is_rental ? PRICING.rider_rental : PRICING.rider_install })
      })
      if (formData.second_post_wire_frame_quantity > 0) {
        items.push({ item_type: 'wire_frame_sign', total_price: formData.second_post_wire_frame_quantity * PRICING.wire_frame_sign })
      }
      if (formData.second_post_solar_lighting_quantity > 0) {
        items.push({ item_type: 'solar_lighting', total_price: formData.second_post_solar_lighting_quantity * PRICING.solar_lighting })
      }
    }
    if (formData.brochure_option === 'purchase') {
      items.push({ item_type: 'brochure_box', total_price: PRICING.brochure_box_purchase })
    } else if (formData.brochure_option === 'own') {
      items.push({ item_type: 'brochure_box', total_price: PRICING.brochure_box_install })
    }

    // The $40 no-post service-trip fee IS in the tax base on the server
    // (lib/orders/pricing.ts:138) but was missing here, so the preview quoted
    // tax on a base $40 short and the cart charged $2.40 more than the screen
    // showed. Mirrors `hasPostType: !!post_type` exactly — an open_house order
    // has a truthy post_type and pays no surcharge, so it must not be added.
    if (!formData.post_type) {
      items.push({ item_type: 'no_post_surcharge', total_price: PRICING.no_post_surcharge })
    }

    return items
    // wood_panel_* and lockboxInstall were read above but missing here, so
    // toggling a Wood Panel add-on left the tax preview stale — the same
    // "quoted tax ≠ charged tax" problem this function was just fixed for.
  }, [formData.post_type, formData.sign_option, formData.riders, formData.lockbox_option, formData.wire_frame_quantity, formData.solar_lighting_quantity, formData.second_post_enabled, formData.second_post_sign_option, formData.second_post_riders, formData.second_post_wire_frame_quantity, formData.second_post_solar_lighting_quantity, formData.brochure_option, formData.wood_panel_sign_build, formData.wood_panel_materials, lockboxInstall])

  // Fetch tax from Stripe Tax API (skipped when customer supplies their own post)
  useEffect(() => {
    if (taxExempt) {
      setCalculatedTax(0)
      setTaxRate('0%')
      setLoadingTax(false)
      return
    }

    // Reset any prior exempt/stale preview before re-fetching for a taxable post.
    setCalculatedTax(null)
    setTaxRate('6%')

    // Only calculate if we have address info and items
    if (!formData.property_city || !formData.property_state || !formData.property_zip) {
      setLoadingTax(false)
      return
    }

    const items = buildTaxItems()
    if (items.length === 0) {
      setLoadingTax(false)
      return
    }

    let cancelled = false
    const fetchTax = async () => {
      setLoadingTax(true)
      try {
        const res = await fetch('/api/tax/calculate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items,
            expedite_fee: expediteFee,
            discount: discount,
            post_type: formData.post_type,
            address: {
              line1: formData.property_address,
              city: formData.property_city,
              state: formData.property_state,
              postal_code: formData.property_zip,
            },
          }),
        })

        if (!cancelled && res.ok) {
          const data = await res.json()
          setCalculatedTax(data.tax)
          if (typeof data.tax_rate === 'number' && Number.isFinite(data.tax_rate) && data.tax_rate > 0) {
            setTaxRate(`${(data.tax_rate * 100).toFixed(1)}%`)
          }
        }
      } catch (err) {
        console.error('Error fetching tax:', err)
        // Keep using fallback tax
      } finally {
        if (!cancelled) setLoadingTax(false)
      }
    }

    fetchTax()
    return () => {
      cancelled = true
    }
  }, [
    taxExempt,
    formData.post_type,
    formData.property_address,
    formData.property_city,
    formData.property_state,
    formData.property_zip,
    expediteFee,
    discount,
    buildTaxItems,
  ])

  // WHY: customer must see the out-of-area surcharge BEFORE submit — server-side injection alone hides it.
  // Sends street/city/state alongside zip so this preview gets the same
  // Google Routes upgrade the order-creation route always uses — otherwise
  // this falls back to haversine-only, which can under-predict a rural/back-
  // road drive and show a lower number than what actually gets charged.
  useEffect(() => {
    const zip = (formData.property_zip || '').trim()
    if (!/^\d{5}$/.test(zip)) {
      setServiceAreaQuote(null)
      setLoadingServiceAreaQuote(false)
      return
    }
    let cancelled = false
    setLoadingServiceAreaQuote(true)
    const t = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ zip })
        const street = (formData.property_address || '').trim()
        const city = (formData.property_city || '').trim()
        // Default to 'KY' matching every other property_state read in the
        // codebase (order-to-formdata.ts, orders/route.ts) — property-step's
        // canProceed() doesn't require this field, so it can reach Review
        // blank even though the field is pre-filled 'KY'. Without this
        // default, a blank state here would silently skip the address-aware
        // upgrade on the preview while order-creation still attempts it
        // (unconditionally, on the same field with no fallback) — reopening
        // the exact preview-vs-charge gap this fix exists to close.
        const state = (formData.property_state || 'KY').trim()
        if (street && city && state) {
          params.set('street', street)
          params.set('city', city)
          params.set('state', state)
        }
        // In edit mode pass orderId so the server resolves exemption against the
        // order's payer (broker), not the logged-in user. Critical for admin-as-
        // support edits of broker orders where admin isn't exempt but the broker
        // is — without orderId the preview would wrongly show a $50 surcharge.
        if (isEdit && orderId) params.set('orderId', orderId)
        const res = await fetch(`/api/service-area/quote?${params.toString()}`)
        if (!res.ok) {
          if (!cancelled) { setServiceAreaQuote(null); setServiceAreaQuoteFailed(true) }
          return
        }
        const data = await res.json()
        if (!cancelled) { setServiceAreaQuote(data); setServiceAreaQuoteFailed(false) }
      } catch {
        if (!cancelled) { setServiceAreaQuote(null); setServiceAreaQuoteFailed(true) }
      } finally {
        if (!cancelled) setLoadingServiceAreaQuote(false)
      }
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [
    formData.property_zip,
    formData.property_address,
    formData.property_city,
    formData.property_state,
    isEdit,
    orderId,
  ])

  // Handle promo code application
  const handleApplyPromoCode = async () => {
    if (!promoCodeInput.trim()) {
      setPromoCodeError('Please enter a promo code')
      return
    }

    setApplyingPromo(true)
    setPromoCodeError(null)
    setPromoCodeSuccess(null)

    try {
      const res = await fetch('/api/promo-codes/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: promoCodeInput.trim(),
          subtotal: discountableSubtotal,
        }),
      })

      const data = await res.json()

      if (!res.ok) {
        throw new Error(data.error || 'Invalid promo code')
      }

      updateFormData({
        promo_code: data.promoCode.code,
        promo_code_id: data.promoCode.id,
        discount: data.discount,
        // Capture the promo's rate/value so the review-step can recompute the
        // dollar discount as items change. Without these, formData.discount
        // stays frozen at apply-time and drifts from the server's recomputation.
        promo_discount_type: data.promoCode.discountType,
        promo_discount_value: data.promoCode.discountValue,
        fuel_surcharge_waived: data.promoCode.waiveFuelSurcharge || false,
      })
      const savings = data.discount + (data.promoCode.waiveFuelSurcharge ? PRICING.fuel_surcharge : 0)
      const brochureExcluded = formData.brochure_option === 'purchase'
      setPromoCodeSuccess(`Promo code "${data.promoCode.code}" applied! You save $${savings.toFixed(2)}${data.promoCode.waiveFuelSurcharge ? ' (includes fuel surcharge waiver)' : ''}${brochureExcluded ? ' (excludes brochure box purchase)' : ''}`)
    } catch (err) {
      setPromoCodeError(err instanceof Error ? err.message : 'Failed to apply promo code')
    } finally {
      setApplyingPromo(false)
    }
  }

  const handleRemovePromoCode = () => {
    updateFormData({
      promo_code: undefined,
      promo_code_id: undefined,
      discount: undefined,
      promo_discount_type: undefined,
      promo_discount_value: undefined,
      fuel_surcharge_waived: false,
    })
    setPromoCodeInput('')
    setPromoCodeSuccess(null)
    setPromoCodeError(null)
  }

  // Use local state that can be updated after adding a card
  const activePaymentMethods = localPaymentMethods.length > 0 ? localPaymentMethods : paymentMethods
  const defaultPaymentMethod = activePaymentMethods?.find((pm) => pm.is_default)

  // Handler for when a new card is added
  const handleCardAdded = async () => {
    setShowAddCard(false)
    try {
      const res = await fetch('/api/payments/methods')
      if (res.ok) {
        const data = await res.json()
        setLocalPaymentMethods(data.paymentMethods || [])
        // Auto-select the newly added card if it's the first one
        if (data.paymentMethods?.length > 0 && !formData.payment_method_id) {
          const defaultCard = data.paymentMethods.find((pm: { is_default: boolean }) => pm.is_default)
          if (defaultCard) {
            updateFormData({ payment_method_id: defaultCard.id })
          }
        }
      }
    } catch (err) {
      console.error('Error fetching payment methods:', err)
    }
  }

  // Cart support (for admin/team_admin batching multiple agent orders)
  const cart = useCart()
  const [addingToCart, setAddingToCart] = useState(false)

  const handleAddToCart = async () => {
    if (orderItems.length === 0) {
      setError(editingCartItemId
        ? 'Please keep at least one item on the order'
        : 'Please select at least one item for the order')
      return
    }
    if (!cartEnabled) {
      setError('Cart is only available for team admin accounts.')
      return
    }
    // Cart re-edit also allows free step jumps — same guard as handleSaveEdit.
    if (formData.street_numbers_visible === undefined) {
      setError('Please answer "Are the street numbers visible?" on the Property Info step.')
      return
    }
    const signProblem = signChoiceProblem(formData)
    if (signProblem) {
      setError(signProblem)
      return
    }
    if (formData.schedule_type === 'specific_date' && formData.requested_date) {
      const closed = closedDayReason(formData.requested_date)
      if (closed) {
        setError(closed)
        return
      }
      const minDate = toDateStr(getNextAvailableDate())
      if (formData.requested_date < minDate) {
        setError(`Earliest available install date is ${minDate}. Please update the date on the Scheduling step.`)
        return
      }
    }
    // The cart splits the out-of-area fee too now, so the agreement is captured
    // per row here rather than once at checkout — the batch endpoint rejects a
    // row without it.
    if (requiresOOAConsent && !formData.service_area_fee_agreed) {
      setError('Please agree to the out-of-area fee terms before adding this order to the cart')
      return
    }
    if (blockedOnQuoteFailure) {
      setError("We couldn't check this address for out-of-area fees just now. Give it a moment and try again.")
      return
    }
    setAddingToCart(true)
    setError(null)
    try {
      // Use the FULL-fidelity items shape (with customer_*_id refs preserved)
      // so the cart can carry inventory ids through to checkout. Previously
      // we threw all of these away, so the cart was untrackable.
      const items = buildItems() as Array<Record<string, unknown>>

      const { getOrCreateCartSessionId } = await import('@/lib/cart-session')
      const cartSessionId = getOrCreateCartSessionId()

      // Edit flow: reuse the existing row id so the new holds attach to the
      // same cart_item_id. Create flow: mint a fresh id.
      const cartItemId = editingCartItemId
        || `cart_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

      // Existing row (only meaningful in edit mode) — used for the hold diff.
      const existingRow = editingCartItemId
        ? cart.items.find(i => i.id === editingCartItemId)
        : undefined
      // If the heartbeat marked the row's holds dead server-side, treat every
      // pick as a fresh acquire and skip the release step.
      const existingHoldsAreDead = !!editingCartItemId
        && !!existingRow?.holdsExpireAt
        && new Date(existingRow.holdsExpireAt).getTime() < Date.now()
      const oldHoldIds: Record<string, string> = existingHoldsAreDead
        ? {}
        : (existingRow?.holdIds || {})
      // A row marked dead can still have a LIVE leftover (a checkout conflict
      // flags the whole row though only one reservation failed). Clear them
      // before reserving afresh, or the row collides with its own old hold
      // and reports the item as "already in another cart". 404s on holds that
      // are already gone are harmless.
      if (existingHoldsAreDead && existingRow?.holdIds) {
        await Promise.all(
          Object.values(existingRow.holdIds).map(holdId =>
            fetch(`/api/inventory/holds?id=${encodeURIComponent(holdId)}`, { method: 'DELETE' }).catch(() => undefined)
          )
        )
      }

      // Each Customer*-typed line item needs a hold. Brochure boxes don't
      // participate in the hold infrastructure (quantity-aggregated).
      const holdRequests: Array<{ key: string; field: 'customer_sign_id' | 'customer_rider_id' | 'customer_lockbox_id'; itemType: 'sign' | 'rider' | 'lockbox'; itemId: string }> = []
      for (const it of items) {
        if (it.customer_sign_id) {
          const id = String(it.customer_sign_id)
          holdRequests.push({ key: `customer_sign_id:${id}`, field: 'customer_sign_id', itemType: 'sign', itemId: id })
        }
        if (it.customer_rider_id) {
          const id = String(it.customer_rider_id)
          holdRequests.push({ key: `customer_rider_id:${id}`, field: 'customer_rider_id', itemType: 'rider', itemId: id })
        }
        if (it.customer_lockbox_id) {
          const id = String(it.customer_lockbox_id)
          holdRequests.push({ key: `customer_lockbox_id:${id}`, field: 'customer_lockbox_id', itemType: 'lockbox', itemId: id })
        }
      }

      // One physical item can only be reserved once. Two lines carrying the
      // same id (both posts on one sign) used to reserve it twice, collide with
      // themselves, and report "already in another cart" on every retry.
      const newKeys = new Set(holdRequests.map(r => r.key))
      if (newKeys.size !== holdRequests.length) {
        const dupField = holdRequests.find((r, i) => holdRequests.findIndex(o => o.key === r.key) !== i)?.field
        throw new Error(
          dupField === 'customer_sign_id'
            ? 'The main post and the second post are set to the same sign. Go back to the Second Post step and pick a different sign.'
            : dupField === 'customer_rider_id'
              ? 'The same inventory rider is on both posts. An inventory rider can only go on one post per order — remove it from one post, or rent one for it.'
              : 'The same item is picked twice on this order. Go back and pick a different one for one of them.'
        )
      }
      const toAcquire = holdRequests.filter(r => !oldHoldIds[r.key])
      const toReleaseHoldIds = Object.entries(oldHoldIds)
        .filter(([k]) => !newKeys.has(k))
        .map(([, hid]) => hid)

      const holdIds: Record<string, string> = {}
      // Carry forward unchanged keys reusing their existing hold id.
      for (const r of holdRequests) {
        if (oldHoldIds[r.key]) holdIds[r.key] = oldHoldIds[r.key]
      }

      // ACQUIRE FIRST — if any new pick conflicts we unwind only the holds
      // we just minted, leaving the user's pre-edit reservations intact.
      const acquired: string[] = []
      let holdsExpireAt: string | undefined = existingRow?.holdsExpireAt
      try {
        for (const req of toAcquire) {
          // Gate path: actor IS the team_admin (no on-behalf-of). Send the
          // TeamMember.id as assigned_to_member_id_snapshot instead so the
          // hold is correctly tagged to the agent. Mixing it into
          // on_behalf_of_user_id would 403 (canActOnBehalfOf would try to
          // findUnique a User with that TeamMember.id and return false).
          const holdBody: Record<string, unknown> = {
            item_type: req.itemType,
            item_id: req.itemId,
            cart_session_id: cartSessionId,
            cart_item_id: cartItemId,
          }
          if (placedForMemberId) {
            holdBody.assigned_to_member_id_snapshot = placedForMemberId
          } else if (onBehalfOf) {
            holdBody.on_behalf_of_user_id = onBehalfOf
          }
          const res = await fetch('/api/inventory/holds', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(holdBody),
          })
          if (!res.ok) {
            const errBody = await res.json().catch(() => ({}))
            if (res.status === 409) {
              throw new Error(
                errBody.code === 'item_already_held'
                  ? 'One of these items is already in another cart. Please refresh the inventory list and re-pick.'
                  : `Could not reserve item: ${errBody.error || errBody.code || 'conflict'}`
              )
            }
            throw new Error(errBody.error || 'Could not reserve item for cart')
          }
          const body = (await res.json()) as { hold_id: string; expires_at: string }
          holdIds[req.key] = body.hold_id
          acquired.push(body.hold_id)
          if (!holdsExpireAt || body.expires_at < holdsExpireAt) holdsExpireAt = body.expires_at
        }
      } catch (acqErr) {
        // Unwind any holds we just acquired so we don't strand inventory.
        // toRelease (the user's original picks they're swapping away) is
        // untouched so they can recover by cancelling out of the wizard.
        await Promise.all(
          acquired.map(holdId =>
            fetch(`/api/inventory/holds?id=${encodeURIComponent(holdId)}`, { method: 'DELETE' }).catch(() => undefined)
          )
        )
        throw acqErr
      }

      // THEN release stale holds. 404s on already-dead holds are harmless —
      // swallow them so the save still completes for expired-row edits.
      await Promise.all(
        toReleaseHoldIds.map(holdId =>
          fetch(`/api/inventory/holds?id=${encodeURIComponent(holdId)}`, { method: 'DELETE' }).catch(() => undefined)
        )
      )

      // Use the typed agent name if provided; otherwise fall back to the
      // agent's full name from /api/admin/customers (legacy on-behalf-of flow)
      let agentName = formData.placed_for_agent_name?.trim() || ''
      let agentEmail = ''
      if (!agentName && onBehalfOf) {
        try {
          const res = await fetch(`/api/admin/customers/${onBehalfOf}`)
          if (res.ok) {
            const data = await res.json()
            agentName = data.customer.full_name || data.customer.email || ''
            agentEmail = data.customer.email || ''
          }
        } catch {
          // Best-effort
        }
      }

      if (editingCartItemId && existingRow) {
        // Update in place — preserve original agentId/agentEmail/addedAt so
        // the row's identity stays stable. Refresh display fields and holds.
        cart.updateItem(editingCartItemId, {
          agentName: agentName || existingRow.agentName || NO_AGENT_LABEL,
          formData,
          items,
          estimatedTotal: displayTotal,
          propertyAddress: `${formData.property_address}, ${formData.property_city}`,
          holdIds,
          holdsExpireAt,
        })
      } else {
        // Create flow — write the row with the pre-minted id so the hold's
        // cart_item_id matches.
        const newItem = {
          id: cartItemId,
          // Cart row's agentId is the TeamMember.id when we're in the
          // team_admin gate path (so on edit, /api/inventory?member_id=
          // returns the agent's scoped inventory). Falls back to the
          // legacy onBehalfOf (User.id) for the admin on_behalf_of flow.
          // Without this fix the gate path wrote an empty agentId and
          // edit fetched the team_admin's entire pool — Ryan's "showed
          // every rider in inventory for everyone" bug.
          agentId: placedForMemberId || onBehalfOf || '',
          agentName: agentName || NO_AGENT_LABEL,
          agentEmail,
          // Discriminated TeamMember.id (gate path only). Lets cart's
          // "Next order" route back with ?team_member_id= instead of
          // misusing ?on_behalf_of= which expects a User.id and 403s.
          placedForMemberId: placedForMemberId || undefined,
          formData,
          items,
          estimatedTotal: displayTotal,
          propertyAddress: `${formData.property_address}, ${formData.property_city}`,
          addedAt: new Date().toISOString(),
          holdIds,
          holdsExpireAt,
        }
        const raw = window.localStorage.getItem('pp_cart_v1')
        const existing = raw ? (JSON.parse(raw) as unknown[]) : []
        const next = Array.isArray(existing) ? [...existing, newItem] : [newItem]
        window.localStorage.setItem('pp_cart_v1', JSON.stringify(next))
        window.dispatchEvent(new Event('pp_cart_change'))
      }

      router.push('/dashboard/cart')
    } catch (err) {
      setError(err instanceof Error ? err.message : editingCartItemId ? 'Could not save changes' : 'Could not add to cart')
    } finally {
      setAddingToCart(false)
    }
  }

  // Build the typed order items[] array from the current form selections.
  // Shared by create (POST /api/orders) and edit (PATCH /api/orders/[id]/edit).
  const buildItems = () => {
      const items: Array<{
        item_type: string
        item_category?: string
        description: string
        quantity: number
        unit_price: number
        total_price: number
        customer_rider_id?: string
        customer_brochure_box_id?: string
        customer_lockbox_id?: string
        customer_sign_id?: string
        custom_value?: string
      }> = []

      // Post
      if (formData.post_type && formData.post_type !== 'open_house') {
        items.push({
          item_type: 'post',
          item_category: 'new',
          description: `${formData.post_type} (install & pickup)`,
          quantity: 1,
          unit_price: PRICING.posts[formData.post_type],
          total_price: PRICING.posts[formData.post_type],
        })

        // Wood Panel Post add-ons
        if (formData.post_type === 'Wood Panel Post' && formData.wood_panel_sign_build) {
          items.push({
            item_type: 'post',
            item_category: 'new',
            description: 'Wood Panel: sign build',
            quantity: 1,
            unit_price: PRICING.wood_panel_sign_build,
            total_price: PRICING.wood_panel_sign_build,
          })
          if (formData.wood_panel_materials) {
            items.push({
              item_type: 'post',
              item_category: 'new',
              description: 'Wood Panel: materials (4x4 posts, screws, washers)',
              quantity: 1,
              unit_price: PRICING.wood_panel_materials,
              total_price: PRICING.wood_panel_materials,
            })
          }
        }
      }

      // Sign
      if (formData.sign_option === 'stored') {
        const storedSign = inventory?.signs.find(s => s.id === formData.stored_sign_id)
        items.push({
          item_type: 'sign',
          item_category: 'storage',
          description: storedSign ? `Sign Install: ${storedSign.description} (from storage)` : 'Sign Install (from storage)',
          quantity: 1,
          unit_price: PRICING.sign_install,
          total_price: PRICING.sign_install,
          customer_sign_id: formData.stored_sign_id,
        })
      } else if (formData.sign_option === 'at_property') {
        // Listing keeps the legacy category ('owned'); the line text says
        // "(at property)". The other two record where the sign is coming from,
        // and a pickup carries its address so the crew's dispatch email shows it.
        const location = formData.sign_location ?? 'listing'
        const address = sanitizePickupAddress(formData.sign_pickup_address)
        items.push({
          item_type: 'sign',
          item_category: signLocationToCategory(location, false),
          description: signInstallDescription(location, address, false),
          quantity: 1,
          unit_price: PRICING.sign_install,
          total_price: PRICING.sign_install,
          ...(location === 'pickup' ? { custom_value: address } : {}),
        })
      }

      // Riders
      formData.riders.forEach((rider) => {
        const source = rider.source ?? (rider.is_rental ? 'rental' : 'owned')
        const price = source === 'rental' ? PRICING.rider_rental : PRICING.rider_install
        // Custom free-text riders (pickup/at-property) flow the agent's typed
        // name through to the order item description as "Custom: <name>".
        const isCustomText = rider.rider_type.startsWith('custom-text-')
        // This description is what gets SAVED on the order and read by the
        // crew, so the unit has to come from the rider itself: a Car Garage
        // rider was being stored as "4 Acres" (Ryan, 2026-09-22). Riders that
        // take no typed value keep their own name, exactly as before.
        const valuedLabel = rider.custom_value && !isCustomText
          ? customRiderLabel(rider.rider_type, rider.custom_value)
          : null
        const name = isCustomText
          ? `Custom: ${rider.custom_value || 'rider'}`
          : valuedLabel
            ?? rider.rider_type.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
        const description = source === 'rental'
          ? `Rider Rental: ${name}`
          : source === 'at_property'
            ? withPickupLocation(`Rider Install: ${name} (pickup)`, formData.rider_pickup_location)
            : `Rider Install: ${name} (from storage)`
        const itemCategory: 'rental' | 'owned' | 'storage' = source === 'rental'
          ? 'rental'
          : source === 'at_property'
            ? 'owned'
            : 'storage'

        items.push({
          item_type: 'rider',
          item_category: itemCategory,
          description,
          quantity: 1,
          unit_price: price,
          total_price: price,
          customer_rider_id: rider.customer_rider_id,
          custom_value: rider.custom_value,
        })
      })

      // Lockbox — description carries the selected stored unit's serial+code so
      // installers, admins, and emails all reference the same physical box
      const lbSuffix = lockboxIdentifierSuffix()
      if (formData.lockbox_option === 'sentrilock') {
        items.push({
          item_type: 'lockbox',
          item_category: 'owned',
          description: `Sentrilock/Supra Install${lbSuffix}`,
          quantity: 1,
          unit_price: lockboxInstall,
          total_price: lockboxInstall,
          customer_lockbox_id: formData.customer_lockbox_id,
          custom_value: formData.lockbox_code || undefined,
        })
      } else if (formData.lockbox_option === 'mechanical_own') {
        items.push({
          item_type: 'lockbox',
          item_category: 'owned',
          description: `Mechanical Lockbox Install${lbSuffix}`,
          quantity: 1,
          unit_price: lockboxInstall,
          total_price: lockboxInstall,
          customer_lockbox_id: formData.customer_lockbox_id,
          custom_value: formData.lockbox_code || undefined,
        })
      } else if (formData.lockbox_option === 'at_property') {
        items.push({
          item_type: 'lockbox',
          item_category: 'owned',
          description: `Lockbox Install (at property / pickup)${lbSuffix}`,
          quantity: 1,
          unit_price: lockboxInstall,
          total_price: lockboxInstall,
          // Persist the code so it round-trips when the order is edited
          custom_value: formData.lockbox_code || undefined,
        })
      } else if (formData.lockbox_option === 'mechanical_rent') {
        items.push({
          item_type: 'lockbox',
          item_category: 'rental',
          description: `Mechanical Lockbox Rental${lbSuffix}`,
          quantity: 1,
          unit_price: PRICING.lockbox_rental,
          total_price: PRICING.lockbox_rental,
          custom_value: formData.lockbox_code || undefined,
        })
      }

      // Wire Frame Signs
      if (formData.wire_frame_quantity > 0) {
        items.push({
          item_type: 'wire_frame_sign',
          item_category: 'install',
          description: `Wire Frame Sign Install \u00d7 ${formData.wire_frame_quantity}${formData.wire_frame_notes ? ` \u2014 ${formData.wire_frame_notes}` : ''}`,
          quantity: formData.wire_frame_quantity,
          unit_price: PRICING.wire_frame_sign,
          total_price: formData.wire_frame_quantity * PRICING.wire_frame_sign,
        })
      }

      // Solar Lighting
      if (formData.solar_lighting_quantity > 0) {
        items.push({
          item_type: 'solar_lighting',
          item_category: 'install',
          description: `Solar Lighting \u00d7 ${formData.solar_lighting_quantity}`,
          quantity: formData.solar_lighting_quantity,
          unit_price: PRICING.solar_lighting,
          total_price: formData.solar_lighting_quantity * PRICING.solar_lighting,
        })
      }

      // Second Post + add-ons
      if (formData.second_post_enabled) {
        items.push({
          item_type: 'second_post',
          item_category: 'second',
          description: `Second Post${formData.second_post_install_location ? ` \u2014 ${formData.second_post_install_location}` : ''}`,
          quantity: 1,
          unit_price: PRICING.second_post,
          total_price: PRICING.second_post,
        })

        if (formData.second_post_sign_option === 'stored') {
          const storedSign2 = inventory?.signs.find(s => s.id === formData.second_post_stored_sign_id)
          items.push({
            item_type: 'sign',
            item_category: 'storage',
            description: storedSign2 ? `Second Post Sign Install: ${storedSign2.description} (from storage)` : 'Second Post Sign Install (from storage)',
            quantity: 1,
            unit_price: PRICING.sign_install,
            total_price: PRICING.sign_install,
            customer_sign_id: formData.second_post_stored_sign_id,
          })
        } else if (formData.second_post_sign_option === 'at_property') {
          const location = formData.second_post_sign_location ?? 'listing'
          const address = sanitizePickupAddress(formData.second_post_pickup_address)
          items.push({
            item_type: 'sign',
            item_category: signLocationToCategory(location, true),
            description: signInstallDescription(location, address, true),
            quantity: 1,
            unit_price: PRICING.sign_install,
            total_price: PRICING.sign_install,
            ...(location === 'pickup' ? { custom_value: address } : {}),
          })
        }

        for (const rider of formData.second_post_riders) {
          const source = rider.source ?? (rider.is_rental ? 'rental' : 'owned')
          const price = source === 'rental' ? PRICING.rider_rental : PRICING.rider_install
          const suffix = source === 'rental' ? '' : source === 'at_property' ? ' (pickup)' : ' (from storage)'
          // Custom free-text riders render with their typed name instead of
          // the synthetic "custom-text-..." slug.
          const isCustomText = rider.rider_type.startsWith('custom-text-')
          // A rider with a typed number reads as "4 Car Garage" / "5 Acres",
          // same as the main post. Every other rider keeps the existing
          // "<slug> (<value>)" shape so older orders still read back.
          const valuedLabel = rider.custom_value && !isCustomText
            ? customRiderLabel(rider.rider_type, rider.custom_value)
            : null
          const displayName = isCustomText
            ? `Custom: ${rider.custom_value || 'rider'}`
            : valuedLabel ?? `${rider.rider_type}${rider.custom_value ? ` (${rider.custom_value})` : ''}`
          items.push({
            item_type: 'rider',
            item_category: source === 'rental' ? 'rental' : 'owned',
            description: source === 'at_property'
              ? withPickupLocation(`Second Post Rider: ${displayName}${suffix}`, formData.second_post_rider_pickup_location)
              : `Second Post Rider: ${displayName}${suffix}`,
            quantity: 1,
            unit_price: price,
            total_price: price,
            custom_value: rider.custom_value,
          })
        }

        if (formData.second_post_wire_frame_quantity > 0) {
          items.push({
            item_type: 'wire_frame_sign',
            item_category: 'install',
            description: `Second Post Wire Frame Signs \u00d7 ${formData.second_post_wire_frame_quantity}`,
            quantity: formData.second_post_wire_frame_quantity,
            unit_price: PRICING.wire_frame_sign,
            total_price: formData.second_post_wire_frame_quantity * PRICING.wire_frame_sign,
          })
        }

        if (formData.second_post_solar_lighting_quantity > 0) {
          items.push({
            item_type: 'solar_lighting',
            item_category: 'install',
            description: `Second Post Solar Lighting \u00d7 ${formData.second_post_solar_lighting_quantity}`,
            quantity: formData.second_post_solar_lighting_quantity,
            unit_price: PRICING.solar_lighting,
            total_price: formData.second_post_solar_lighting_quantity * PRICING.solar_lighting,
          })
        }
      }

      // Sign-pickup fee: a preview of what the server will charge. The server
      // drops this line and re-derives the fee from the sign lines above, so
      // a stale or edited value here can never change what's charged.
      if (pickupFeeCharged > 0) {
        items.push({
          item_type: 'pickup_fee',
          description: PICKUP_FEE_DESCRIPTION,
          quantity: 1,
          unit_price: pickupFeeCharged,
          total_price: pickupFeeCharged,
        })
      }

      // Brochure box
      if (formData.brochure_option === 'purchase') {
        items.push({
          item_type: 'brochure_box',
          item_category: 'purchase',
          description: 'Brochure Box Purchase (includes install)',
          quantity: 1,
          unit_price: PRICING.brochure_box_purchase,
          total_price: PRICING.brochure_box_purchase,
        })
      } else if (formData.brochure_option === 'own') {
        items.push({
          item_type: 'brochure_box',
          item_category: 'install',
          description: 'Brochure Box Install (your own)',
          quantity: 1,
          unit_price: PRICING.brochure_box_install,
          total_price: PRICING.brochure_box_install,
        })
      }

    return items
  }

  // Edit mode: PATCH the full order payload to the edit endpoint. The server
  // rebuilds the order (items, post, pricing, inventory) but does NOT re-charge
  // — fuel/delivery fees and the existing payment are preserved.
  const handleSaveEdit = async () => {
    if (orderItems.length === 0) {
      setError('Please keep at least one item on the order')
      return
    }
    // The button is disabled for this too; mirrors the create/cart handlers.
    if (blockedOnQuoteFailure) {
      setError("We couldn't check the new address for out-of-area fees. Try again in a moment.")
      return
    }
    // Edit mode allows jumping straight to Review, so canProceed's property-
    // step gate never runs — enforce the required question here too.
    if (formData.street_numbers_visible === undefined) {
      setError('Please answer "Are the street numbers visible?" on the Property Info step.')
      return
    }
    // Same for the Sign step's dropdown and pickup address.
    const signProblem = signChoiceProblem(formData)
    if (signProblem) {
      setError(signProblem)
      return
    }
    if (
      formData.schedule_type === 'specific_date' &&
      formData.requested_date &&
      formData.requested_date !== originalRequestedDate
    ) {
      const closed = closedDayReason(formData.requested_date)
      if (closed) {
        setError(closed)
        return
      }
      const minDate = toDateStr(getNextAvailableDate())
      if (formData.requested_date < minDate) {
        setError(`Earliest available install date is ${minDate}. Please update the date on the Scheduling step.`)
        return
      }
    }
    setIsSubmitting?.(true)
    setError(null)
    try {
      const items = buildItems()

      // Tell the server which customer-inventory ids the form's pickers had
      // rendered (or could render). Anything on the existing order that's
      // NOT in this set AND NOT in items[] is treated as "form silently
      // dropped" and preserved server-side. Without this, an admin-added
      // rider like "Sarah Arvin" (no catalog match, sometimes no inventory
      // link) would silently disappear on customer self-edit.
      const clientAwareInventory = {
        sign_ids: (inventory?.signs ?? []).map(s => s.id),
        rider_ids: (inventory?.riders ?? []).map(r => r.id),
        lockbox_ids: (inventory?.lockboxes ?? []).map(l => l.id),
        brochure_box_ids: [] as string[],
      }

      const response = await fetch(`/api/orders/${orderId}/edit`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items,
          // undefined post_type means "no post" — send explicit 'none' so the
          // server applies the no-post service trip fee
          post_type: formData.post_type ?? 'none',
          property_type: formData.property_type,
          property_address: formData.property_address,
          property_city: formData.property_city,
          property_state: formData.property_state,
          property_zip: formData.property_zip,
          installation_location: formData.installation_location,
          installation_location_image: formData.installation_location_image,
          installation_notes: formData.installation_notes,
          is_gated_community: formData.is_gated_community,
          gate_code: formData.gate_code,
          has_marker_placed: formData.has_marker_placed,
          street_numbers_visible: formData.street_numbers_visible,
          sign_orientation: formData.sign_orientation,
          sign_orientation_other: formData.sign_orientation_other,
          requested_date: formData.requested_date,
          is_expedited: formData.schedule_type === 'expedited',
          // Optimistic concurrency token — the total we observed at page
          // load. Server 409s if it doesn't match the current DB value so
          // two admins editing the same order can't silently overwrite
          // each other or charge against stale baselines.
          expected_total: editMeta?.originalTotal,
          client_aware_inventory: clientAwareInventory,
        }),
      })

      const data = await response.json()
      if (!response.ok) {
        if (response.status === 409 && data.code === 'concurrent_edit') {
          // Conflict — surface a more useful prompt than the generic error.
          setError(`${data.error} (Page will reload to show the latest version.)`)
          setTimeout(() => window.location.reload(), 2500)
          return
        }
        throw new Error(data.error || 'Failed to save changes')
      }
      // Pass the edit-charge outcome through to the order detail page via
      // sessionStorage so it can toast a charge_failed / credit_pending /
      // no_payment_method warning rather than the bland "saved" message.
      if (data.editChargeOutcome && data.editChargeOutcome.kind !== 'no_change') {
        try {
          sessionStorage.setItem(
            `edit-charge-toast:${orderId}`,
            JSON.stringify(data.editChargeOutcome),
          )
        } catch {
          // sessionStorage may be unavailable (private mode, quota); ignore.
        }
      }
      router.push(`/dashboard/orders/${orderId}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred')
    } finally {
      setIsSubmitting?.(false)
    }
  }

  const handleSubmit = async () => {
    // Ensure at least one item is in the order
    if (orderItems.length === 0) {
      setError('Please select at least one item for your order')
      return
    }
    const signProblem = signChoiceProblem(formData)
    if (signProblem) {
      setError(signProblem)
      return
    }
    if (formData.schedule_type === 'specific_date' && formData.requested_date) {
      const closed = closedDayReason(formData.requested_date)
      if (closed) {
        setError(closed)
        return
      }
      const minDate = toDateStr(getNextAvailableDate())
      if (formData.requested_date < minDate) {
        setError(`Earliest available install date is ${minDate}. Please update the date on the Scheduling step.`)
        return
      }
    }

    // Check for payment method — not for a broker-billed agent: the server
    // charges the broker's invoice or card, never a card picked here.
    const selectedPaymentMethodId = formData.payment_method_id || defaultPaymentMethod?.id
    if (!billedTo && !selectedPaymentMethodId) {
      setError('Please add a payment method before placing your order')
      return
    }

    // Required consent for the split out-of-area fee — mirrors the server's
    // own check so the customer sees a friendly message before submitting
    // rather than a generic request failure.
    if (requiresOOAConsent && !formData.service_area_fee_agreed) {
      setError('Please agree to the out-of-area fee terms before placing your order')
      return
    }
    if (blockedOnQuoteFailure) {
      setError("We couldn't check this address for out-of-area fees just now. Give it a moment and try again.")
      return
    }

    setIsSubmitting?.(true)
    setError(null)

    try {
      const items = buildItems()

      const response = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          property_type: formData.property_type,
          property_address: formData.property_address,
          property_city: formData.property_city,
          property_state: formData.property_state,
          property_zip: formData.property_zip,
          installation_location: formData.installation_location,
          installation_location_image: formData.installation_location_image,
          installation_notes: formData.installation_notes,
          // Installation details
          is_gated_community: formData.is_gated_community,
          gate_code: formData.gate_code,
          has_marker_placed: formData.has_marker_placed,
          street_numbers_visible: formData.street_numbers_visible,
          sign_orientation: formData.sign_orientation,
          sign_orientation_other: formData.sign_orientation_other,
          post_type: formData.post_type,
          items,
          requested_date: formData.requested_date,
          is_expedited: formData.schedule_type === 'expedited',
          ...(billedTo
            ? {}
            : {
                payment_method_id: formData.payment_method_id || defaultPaymentMethod?.id,
                save_payment_method: formData.save_payment_method,
              }),
          promo_code: formData.promo_code,
          promo_code_id: formData.promo_code_id,
          fuel_surcharge_waived: fuelSurchargeWaived,
          service_area_fee_agreed: formData.service_area_fee_agreed || false,
          // When admin/team_admin places on behalf of an agent the API needs
          // the agent's user id so the order is owned by them
          on_behalf_of_user_id: onBehalfOf,
          // Free-text agent attribution (team_admin accounts use this to label
          // which agent on their team sold the property)
          placed_for_agent_name: formData.placed_for_agent_name?.trim() || undefined,
        }),
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data.error || 'Failed to create order')
      }

      // If the bank required 3D Secure, Stripe parks the PaymentIntent in
      // 'requires_action' until the customer completes the challenge. Trigger
      // the bank's verification popup here so the order doesn't get stuck.
      if (
        data.paymentStatus === 'requires_action' &&
        data.clientSecret
      ) {
        const stripe = await getStripe()
        if (!stripe) {
          throw new Error('Could not load payment service. Please try again.')
        }
        const { paymentIntent, error: stripeError } = await stripe.handleNextAction({
          clientSecret: data.clientSecret,
        })

        if (stripeError) {
          // Bank or browser threw an error (popup blocked, card declined during
          // 3DS, etc.) — stay on review step so the customer can pick a different
          // card and retry without re-entering the whole order
          throw new Error(stripeError.message || 'Payment verification failed. Please try again.')
        }

        if (paymentIntent?.status === 'requires_action' || paymentIntent?.status === 'requires_payment_method') {
          // Customer closed the popup, the bank timed out, or 3DS failed — but
          // the order already exists. Send them to the order detail page where
          // the Complete Payment / failed-payment banner takes over so they
          // never see a dead end here.
          router.push(`/dashboard/orders/${data.order.id}`)
          return
        }
        // status is succeeded or processing — fall through to the confirmation page
      }

      // Redirect to confirmation page
      router.push(`/dashboard/order-confirmation?order=${data.order.id}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred')
    } finally {
      setIsSubmitting?.(false)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-900 mb-2">
          {isEdit ? 'Review Changes' : 'Review & Pay'}
        </h2>
        <p className="text-gray-600">
          {isEdit
            ? `Review your updated order${editMeta ? ` ${editMeta.orderNumber}` : ''} and save your changes.`
            : 'Review your order details and complete payment.'}
        </p>
      </div>

      {/* Order Summary */}
      <div className="bg-gray-50 rounded-xl p-6">
        <h3 className="font-semibold text-gray-900 mb-4">Order Summary</h3>

        {/* Property */}
        <div className="mb-4 pb-4 border-b border-gray-200">
          <p className="text-sm text-gray-600">Property</p>
          <p className="font-medium text-gray-900">
            {formData.property_address}, {formData.property_city}, {formData.property_state} {formData.property_zip}
          </p>
          <p className="text-sm text-gray-500 capitalize">{formData.property_type?.replace('_', ' ')}</p>
        </div>

        {/* Schedule */}
        <div className="mb-4 pb-4 border-b border-gray-200">
          <p className="text-sm text-gray-600">Requested Date</p>
          <p className="font-medium text-gray-900">
            {formData.schedule_type === 'next_available' && 'Next Available'}
            {formData.schedule_type === 'expedited' && 'Same Day (Expedited)'}
            {formData.schedule_type === 'specific_date' && formData.requested_date}
          </p>
        </div>

        {/* Line Items */}
        <div className="space-y-2">
          {orderItems.map((item, index) => (
            <div key={index} className="flex justify-between text-sm">
              <span className="text-gray-600">{item.description}</span>
              {isFlatFee ? (
                <span className="text-gray-400 text-xs">included</span>
              ) : (
                <span className="font-medium text-gray-900">${item.price.toFixed(2)}</span>
              )}
            </div>
          ))}
        </div>

        {/* Promo Code — hidden while editing (the server keeps the order's
            existing promo and recomputes the discount; promo can't be changed
            during an edit), hidden for flat-fee accounts (promo doesn't
            apply to the flat $66.07), and hidden in cart mode, whose checkout
            can't carry one (see promosApply). */}
        {!isEdit && !isFlatFee && promosApply && (
        <div className="mt-4 pt-4 border-t border-gray-200">
          <div className="flex items-center gap-2 mb-2">
            <Tag className="w-4 h-4 text-gray-500" />
            <span className="text-sm font-medium text-gray-700">Promo Code</span>
          </div>
          {formData.promo_code_id ? (
            <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-lg p-3">
              <div className="flex items-center gap-2">
                <CheckCircle className="w-4 h-4 text-green-600" />
                <span className="text-sm text-green-800">
                  <strong>{formData.promo_code}</strong> - You save ${discount.toFixed(2)}
                </span>
              </div>
              <button
                type="button"
                onClick={handleRemovePromoCode}
                className="text-sm text-green-700 hover:text-green-900 underline"
              >
                Remove
              </button>
            </div>
          ) : (
            <div className="flex gap-2">
              <Input
                type="text"
                placeholder="Enter promo code"
                value={promoCodeInput}
                onChange={(e) => setPromoCodeInput(e.target.value.toUpperCase())}
                className="flex-1"
              />
              <Button
                type="button"
                variant="outline"
                onClick={handleApplyPromoCode}
                disabled={applyingPromo || !promoCodeInput.trim()}
              >
                {applyingPromo ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  'Apply'
                )}
              </Button>
            </div>
          )}
          {promoCodeError && (
            <p className="mt-2 text-sm text-red-600">{promoCodeError}</p>
          )}
        </div>
        )}

        {/* Totals */}
        <div className="mt-4 pt-4 border-t border-gray-200 space-y-2">
          {isFlatFee && (
            <>
              <div className="rounded-lg bg-pink-50 border border-pink-200 p-2 text-xs text-pink-700">
                {taxExempt
                  ? `Flat-fee account — billed $${flatRateTotal.toFixed(2)} (tax-exempt with your own post${serviceAreaSurcharge > 0 ? ', plus the out-of-area fee below' : ''}).`
                  : `Flat-fee account — billed a flat $${flatRateTotal.toFixed(2)} per order regardless of items selected${serviceAreaSurcharge > 0 ? ', plus the out-of-area fee below' : ''}.`}
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">Flat Installation Fee</span>
                <span className="text-gray-900">${flatFeeBase.toFixed(2)}</span>
              </div>
              {serviceAreaSurcharge > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">Out of Area Service Fee</span>
                  <span className="text-gray-900">${serviceAreaSurcharge.toFixed(2)}</span>
                </div>
              )}
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">Fuel Surcharge</span>
                <span className="text-gray-900">${flatFeeFuel.toFixed(2)}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">Sales Tax ({taxExempt ? 'Exempt — own post' : '6%'})</span>
                <span className="text-gray-900">${flatTax.toFixed(2)}</span>
              </div>
              {ooaGate}
              {/* Stated outright now: with the out-of-area fee on top, the flat
                  rate in the note above is no longer the whole charge. */}
              <div className="flex justify-between text-lg font-bold pt-2 border-t border-gray-200">
                <span className="text-gray-900">{isEdit ? 'New Total' : 'Total'}</span>
                <span className="text-pink-600">${flatTotal.toFixed(2)}</span>
              </div>
            </>
          )}
          {!isFlatFee && (
          <>
          <div className="flex justify-between text-sm">
            <span className="text-gray-600">Subtotal</span>
            <span className="text-gray-900">${subtotal.toFixed(2)}</span>
          </div>
          {discount > 0 && (
            <div className="flex justify-between text-sm text-green-600">
              <span>Discount ({formData.promo_code})</span>
              <span>-${discount.toFixed(2)}</span>
            </div>
          )}
          {noPostSurcharge > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Service Trip Fee (no post)</span>
              <span className="text-gray-900">${noPostSurcharge.toFixed(2)}</span>
            </div>
          )}
          {/* Rendered whenever the fee is in the total. It used to also need a live
              'surcharge' quote, so an edit keeping a locked fee (payer since made
              exempt, quote failed, centre moved) counted it in Subtotal with no
              row to explain it. */}
          {serviceAreaSurcharge > 0 && (
            <details className="group">
              {/* The whole <summary> is the native click target — clicking
                  anywhere on the row toggles the explainer. The "What's this?"
                  / "Hide" text is a visual hint that swaps via group-open:.
                  Don't wrap inner <button>s in summary: they steal the click
                  and break the native toggle (and it's an a11y violation). */}
              <summary className="flex justify-between text-sm cursor-pointer list-none [&::-webkit-details-marker]:hidden hover:bg-pink-50/50 rounded px-1 -mx-1 py-0.5">
                <span className="text-gray-600 inline-flex items-center gap-1.5 flex-wrap">
                  Out-of-area service fee
                  {/* Internal breadcrumb: which service center triggered the fee
                      and the estimated drive time. Customer view hides this
                      because "Bardstown (~51 min)" on a Harrodsburg install
                      reads like the install routes through Bardstown — caused a
                      cart cancellation 2026-06-27. Admin edit shell passes
                      adminView=true so admins still see which center triggered. */}
                  {/* Mileage is now shown to the CUSTOMER too (Ryan 2026-09-08):
                      under per-mile pricing the amount varies, so an
                      unexplained number invites a support call. The old
                      drive-time breadcrumb stayed admin-only because
                      "Bardstown (~51 min)" on a Harrodsburg install read like
                      the install routed through Bardstown (cart cancellation,
                      2026-06-27); "40 road miles from Cincinnati" cannot be
                      misread that way. Falls back to the admin-only minutes
                      line for any centre still on legacy minute bands. */}
                  {/* The live quote's miles/centre describe the LIVE fee — never
                      pair them with a locked amount they may not match. */}
                  {useLockedFee || !serviceAreaQuote
                    ? ''
                    : serviceAreaQuote.explanation
                      ? ` — ${serviceAreaQuote.explanation}`
                      : adminView && serviceAreaQuote.centerName && serviceAreaQuote.driveTimeMinutes != null
                        ? ` — ${serviceAreaQuote.centerName} (~${serviceAreaQuote.driveTimeMinutes} min)`
                        : ''}
                  <span className="text-pink-600 underline text-xs font-medium group-open:hidden">
                    What&apos;s this?
                  </span>
                  <span className="text-pink-600 underline text-xs font-medium hidden group-open:inline">
                    Hide
                  </span>
                </span>
                <span className="text-gray-900">${serviceAreaSurcharge.toFixed(2)}</span>
              </summary>
              <p className="mt-2 text-xs text-gray-600 leading-relaxed bg-pink-50 rounded-lg p-3 border border-pink-100">
                Each city we service has a free radius measured in road miles — actual driving distance, not straight-line. Once a property sits outside that radius, a $25 fee per trip covers the first 20 extra miles, and anything past that is $2 per mile. It&apos;s charged twice: once to install, and again when we come back to pick up. Pink Posts strives to keep prices as low and attainable as possible. When an installer drives out this far it can mean 4 hours of payroll (there and back to install, install time, there and back for pickup), which is beyond what we charge for the install itself. This fee is what lets us accommodate your rural listings just as we do in town. We are consistently monitoring our service area and as we continue to grow, we hope to be able to service more areas without a fee.
              </p>
            </details>
          )}
          {ooaGate}
          <div className="flex justify-between text-sm">
            <span className="text-gray-600">Fuel Surcharge</span>
            <span className={cn("text-gray-900", fuelSurchargeWaived && "line-through text-gray-400")}>
              ${PRICING.fuel_surcharge.toFixed(2)}
            </span>
            {fuelSurchargeWaived && <span className="text-green-600 text-xs ml-1">Waived</span>}
          </div>
          {expediteFee > 0 && (
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Expedite Fee</span>
              <span className="text-gray-900">${expediteFee.toFixed(2)}</span>
            </div>
          )}
          <div className="flex justify-between text-sm">
            <span className="text-gray-600">
              Sales Tax ({taxExempt ? 'Exempt — own post' : taxRate})
              {loadingTax && <Loader2 className="w-3 h-3 inline ml-1 animate-spin" />}
            </span>
            <span className="text-gray-900">${tax.toFixed(2)}</span>
          </div>
          <div className="flex justify-between text-lg font-bold pt-2 border-t border-gray-200">
            <span className="text-gray-900">{isEdit ? 'New Total' : 'Total'}</span>
            <span className="text-pink-600">${total.toFixed(2)}</span>
          </div>
          {total > 0 && (
            <p className="text-xs text-gray-500 italic text-right">
              Pickup is included &mdash; that&apos;s about ${(total / 2).toFixed(2)} per trip.
            </p>
          )}
          </>
          )}
          {isEdit && editMeta && Math.abs(displayTotal - editMeta.originalTotal) >= 0.01 && (
            <div className={cn(
              'flex justify-between text-sm font-medium pt-1',
              displayTotal > editMeta.originalTotal ? 'text-amber-600' : 'text-green-600'
            )}>
              <span>{displayTotal > editMeta.originalTotal ? 'Additional charge vs. original' : 'Reduced vs. original'}</span>
              <span>
                {displayTotal > editMeta.originalTotal ? '+' : '-'}${Math.abs(displayTotal - editMeta.originalTotal).toFixed(2)}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Payment Method — hidden while editing (no re-charge on edit) and
          hidden for cart accounts (team_admin / on-behalf-of), which select the
          card on the cart checkout screen for the single combined charge. */}
      {!isEdit && !cartEnabled && billedTo && (
      <div className="bg-white border border-gray-200 rounded-xl p-6">
        <h3 className="font-semibold text-gray-900 flex items-center gap-2 mb-2">
          <CreditCard className="w-5 h-5" />
          Billed to {billedTo.name}
        </h3>
        <p className="text-sm text-gray-600">
          {billedTo.invoice_billing
            ? `Your orders are billed to ${billedTo.name}. This one is added to their next invoice, with nothing charged today.`
            : `Your orders are billed to ${billedTo.name} and charged to their card on file.`}
        </p>
      </div>
      )}
      {!isEdit && !cartEnabled && !billedTo && (
      <div className="bg-white border border-gray-200 rounded-xl p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-semibold text-gray-900 flex items-center gap-2">
            <CreditCard className="w-5 h-5" />
            Payment Method
          </h3>
          {activePaymentMethods && activePaymentMethods.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowAddCard(true)}
              className="text-pink-600 hover:text-pink-700"
            >
              <Plus className="w-4 h-4 mr-1" />
              Add Card
            </Button>
          )}
        </div>

        {activePaymentMethods && activePaymentMethods.length > 0 ? (
          <div className="space-y-3">
            {activePaymentMethods.map((pm) => (
              <button
                key={pm.id}
                type="button"
                onClick={() => updateFormData({ payment_method_id: pm.id })}
                className={cn(
                  'w-full flex items-center justify-between p-3 rounded-lg border-2 transition-all',
                  (formData.payment_method_id || defaultPaymentMethod?.id) === pm.id
                    ? 'border-pink-500 bg-pink-50'
                    : 'border-gray-200 hover:border-gray-300'
                )}
              >
                <div className="flex items-center gap-3 min-w-0">
                  {pm.nickname && <span className="font-medium text-gray-900 truncate">{pm.nickname}</span>}
                  <span className="text-sm font-medium text-gray-700 uppercase">
                    {pm.card_brand}••••
                  </span>
                  <span className="text-gray-900">{pm.card_last4}</span>
                  {pm.is_default && (
                    <span className="text-xs px-2 py-0.5 bg-gray-100 text-gray-600 rounded">Default</span>
                  )}
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div className="text-center py-6">
            <CreditCard className="w-12 h-12 text-gray-300 mx-auto mb-3" />
            <p className="text-gray-700 font-medium mb-1">No payment method on file</p>
            <p className="text-sm text-gray-500 mb-4">Add a card to complete your order</p>
            <Button
              type="button"
              variant="primary"
              onClick={() => setShowAddCard(true)}
            >
              <Plus className="w-4 h-4 mr-2" />
              Add Payment Method
            </Button>
          </div>
        )}

        {activePaymentMethods && activePaymentMethods.length > 0 && (
          <label className="flex items-center gap-2 mt-4 cursor-pointer">
            <input
              type="checkbox"
              checked={formData.save_payment_method}
              onChange={(e) => updateFormData({ save_payment_method: e.target.checked })}
              className="w-4 h-4 text-pink-500 border-gray-300 rounded focus:ring-pink-500"
            />
            <span className="text-sm text-gray-600">Save card for future orders</span>
          </label>
        )}
      </div>
      )}

      {/* Edit mode: explain payment handling in place of the payment selector */}
      {isEdit && (
        <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 flex-shrink-0 text-blue-600 mt-0.5" />
          <p className="text-sm text-blue-800">
            Saving updates this order&apos;s details and totals. We do not automatically
            re-charge your card for edits — the Pink Posts team will reconcile any
            balance change with you directly.
          </p>
        </div>
      )}

      {/* Disclosure & Terms */}
      <div className="bg-gray-50 rounded-lg p-4 text-sm text-gray-600 space-y-3">
        <div className="flex items-start gap-3">
          <Lock className="w-4 h-4 flex-shrink-0 mt-0.5 text-gray-400" />
          <p>
            {fuelSurchargeWaived
              ? 'Fuel surcharge has been waived with your promo code.'
              : `A fuel surcharge of $${PRICING.fuel_surcharge.toFixed(2)} is applied to all orders.`
            }
            {' '}Your payment information is securely processed via Stripe.
          </p>
        </div>
        <div className="border-t border-gray-200 pt-3">
          <p className="font-medium text-gray-700 mb-2">Important Disclosures:</p>
          <ul className="list-disc list-inside space-y-1 text-gray-600">
            <li>Rental items (posts, riders, lockboxes) remain property of Pink Posts Installations</li>
            <li>Lost, damaged, or unreturned rental items are subject to replacement fees</li>
            <li>Replacement fees will be charged to your payment method on file</li>
          </ul>
        </div>
      </div>

      {/* Out-of-area pre-empt — mirrors server 400 so customer isn't stranded at submit */}
      {serviceAreaQuote?.tier === 'out_of_area' && (
        <div className="flex items-start gap-2 p-4 bg-amber-50 border border-amber-200 rounded-lg text-amber-800">
          <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
          <p>
            We don&apos;t currently service ZIP {formData.property_zip}. Please call{' '}
            <a href={`tel:${serviceAreaQuote.contactPhone ?? '859-395-8188'}`} className="font-medium underline">
              {serviceAreaQuote.contactPhone ?? '859-395-8188'}
            </a>{' '}
            to discuss options.
          </p>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="flex items-center gap-2 p-4 bg-red-50 border border-red-200 rounded-lg text-red-700">
          <AlertCircle className="w-5 h-5 flex-shrink-0" />
          <p>{error}</p>
        </div>
      )}

      {/* Submit Buttons — edit mode saves in place; cart mode (team_admin or
          on-behalf-of) shows batching; everyone else places + pays now */}
      {isEdit ? (
        <Button
          size="lg"
          className="w-full"
          onClick={handleSaveEdit}
          disabled={isSubmitting || loadingServiceAreaQuote || serviceAreaQuote?.tier === 'out_of_area' || blockedOnQuoteFailure}
        >
          {isSubmitting ? 'Saving…' : loadingServiceAreaQuote ? 'Checking address…' : 'Save Changes'}
        </Button>
      ) : cartEnabled ? (
        <div className="space-y-3">
          <Button
            size="lg"
            className="w-full"
            onClick={handleAddToCart}
            disabled={
              isSubmitting ||
              addingToCart ||
              loadingServiceAreaQuote ||
              serviceAreaQuote?.tier === 'out_of_area' ||
              // Same gate as Place Order — the cart splits the fee now, so the
              // agreement has to be captured on the row before it can be added.
              (requiresOOAConsent && !formData.service_area_fee_agreed) ||
              blockedOnQuoteFailure
            }
          >
            {addingToCart
              ? (editingCartItemId ? 'Saving…' : 'Adding…')
              : loadingServiceAreaQuote
                ? 'Checking address…'
                : editingCartItemId
                  ? `Update cart item — $${displayTotal.toFixed(2)}`
                  : `Add to Cart — $${displayTotal.toFixed(2)}`}
          </Button>
          <p className="text-xs text-center text-gray-500">
            {editingCartItemId
              ? 'Saves your changes back to the cart — your reserved inventory is adjusted to match.'
              : 'Build a batch of orders, then check out all at once — a single combined charge is collected on the cart screen.'}
          </p>
        </div>
      ) : (
        <Button
          size="lg"
          className="w-full"
          onClick={handleSubmit}
          disabled={
            isSubmitting ||
            loadingServiceAreaQuote ||
            (!billedTo && !activePaymentMethods?.length && !formData.payment_method_id) ||
            serviceAreaQuote?.tier === 'out_of_area' ||
            (requiresOOAConsent && !formData.service_area_fee_agreed) ||
            blockedOnQuoteFailure
          }
        >
          {isSubmitting ? 'Processing...' : loadingServiceAreaQuote ? 'Checking address…' : `Place Order — $${displayTotal.toFixed(2)}`}
        </Button>
      )}

      {/* Add Card Modal */}
      <AddCardModal
        isOpen={showAddCard}
        onClose={() => setShowAddCard(false)}
        onSuccess={handleCardAdded}
      />
    </div>
  )
}
