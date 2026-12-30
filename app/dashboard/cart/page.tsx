'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { Header } from '@/components/dashboard'
import { Card, CardContent, Button, Select } from '@/components/ui'
import { useCart, useHoldHeartbeat, NO_AGENT_LABEL } from '@/lib/cart'
import { getOrCreateCartSessionId } from '@/lib/cart-session'
import {
  ShoppingCart,
  Trash2,
  Loader2,
  CheckCircle,
  AlertCircle,
  Package,
  User,
  MapPin,
  Plus,
  Clock,
  Pencil,
} from 'lucide-react'
import { getStripe } from '@/lib/stripe/client'
import { isTaxExemptPostType } from '@/lib/orders/pricing'

interface PaymentMethod {
  id: string
  card_brand: string | null
  card_last4: string | null
  nickname?: string | null
  is_default: boolean
}

interface CheckoutResult {
  cartItemId: string
  status: 'pending' | 'processing' | 'success' | 'error'
  orderNumber?: string
  error?: string
}

export default function CartPage() {
  const { items, loaded, updateItem, removeItem, clearCart } = useCart()
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethod[]>([])
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState<string>('')
  const [checkingOut, setCheckingOut] = useState(false)
  const [results, setResults] = useState<CheckoutResult[]>([])
  const [done, setDone] = useState(false)
  // Admin-set flag on the actor — when true, the "Pay now" CTA becomes
  // "Add to invoice" and we skip the payment-method requirement.
  const [invoiceBilling, setInvoiceBilling] = useState(false)
  // Broker billing: this agent's orders are billed to their broker (their
  // invoice or their card) — no card picker, the server charges the broker.
  const [billedTo, setBilledTo] = useState<{ name: string; invoice_billing: boolean } | null>(null)
  // Track whether the profile fetch has completed so we don't render the
  // misleading "No payment method on file" message during the first ~200ms
  // window when invoiceBilling defaults to false but the real value is true.
  const [profileLoaded, setProfileLoaded] = useState(false)
  // Role drives the legacy cart-row migration in nextOrderHref: rows in
  // localStorage from before the placedForMemberId discriminator was added
  // have agentId set but no placedForMemberId. For team_admins, those rows
  // came from the gate path (TeamMember.id) and must route via
  // ?team_member_id= — sending ?on_behalf_of=<TeamMember.id> is exactly
  // the 403 bug this round fixed. For admins it's the legacy User.id path
  // and ?on_behalf_of= is correct.
  const [actorRole, setActorRole] = useState<string | null>(null)
  // Rows where the bump heartbeat returned extended:false — checkout for
  // these is blocked until the user re-picks (we don't auto-reacquire to
  // avoid silently re-grabbing inventory that may have changed hands).
  const [expiredRows, setExpiredRows] = useState<Set<string>>(new Set())

  useHoldHeartbeat({
    items,
    updateItem,
    // Keeps running after a FAILED checkout too (done is set either way): the
    // rows left in the cart keep their reservations for the retry, and a row
    // whose reservation the failure released gets flagged straight away. After
    // a successful checkout the cart is empty, so there is nothing to renew.
    enabled: !checkingOut,
    onConflict: (cartItemId) => {
      setExpiredRows(prev => {
        if (prev.has(cartItemId)) return prev
        const next = new Set(prev)
        next.add(cartItemId)
        return next
      })
    },
  })

  useEffect(() => {
    async function fetchPayments() {
      try {
        const res = await fetch('/api/payments/methods')
        if (res.ok) {
          const data = await res.json()
          const methods: PaymentMethod[] = data.paymentMethods || []
          setPaymentMethods(methods)
          const def = methods.find(m => m.is_default) || methods[0]
          if (def) setSelectedPaymentMethod(def.id)
        }
      } catch (err) {
        console.error('Error loading payment methods:', err)
      }
    }
    async function fetchProfile() {
      try {
        // cache: 'no-store' so a stale browser cache can't pin invoiceBilling=false
        // after an admin flips the flag — fetch always hits the server.
        const res = await fetch('/api/profile', { cache: 'no-store' })
        if (res.ok) {
          const data = await res.json()
          setInvoiceBilling(!!data.user?.invoice_billing)
          setBilledTo(data.user?.billed_to ?? null)
          setActorRole(data.user?.role ?? null)
        }
      } catch {
        // Default (false) keeps the regular cart behavior on any failure.
      } finally {
        setProfileLoaded(true)
      }
    }
    fetchPayments()
    fetchProfile()
  }, [])

  const grandTotal = items.reduce((sum, item) => sum + item.estimatedTotal, 0)
  // Where this cart's money goes: the broker's invoice/card when billed to a
  // broker, else this account's own setting. Only a self-paying card account
  // picks a card.
  const payByInvoice = billedTo ? billedTo.invoice_billing : invoiceBilling
  const needsCard = !billedTo && !invoiceBilling

  // "Next order" → back to the place-order flow to add another order to the
  // batch, preserving the agent selection so the team_admin doesn't have to
  // re-pick from the gate every time. Resolution rules:
  //   - placedForMemberId is set (gate-path row, post-Round 22) →
  //     ?team_member_id= so place-order pre-selects that member and fetches
  //     /api/inventory?member_id=. Previously we mis-stuffed this into
  //     ?on_behalf_of= which 403s because that expects a User.id.
  //   - placedForMemberId missing AND agentId set: ambiguous. For team_admin
  //     actors, treat agentId as a TeamMember.id (gate path is the ONLY way
  //     a team_admin's cart row gets a non-empty agentId — admin/on_behalf_of
  //     flow is never used by them). For admin actors, treat agentId as a
  //     User.id (legacy on_behalf_of path). This migrates pre-Round-22
  //     localStorage carts that have agentId but no placedForMemberId.
  //   - Neither set → plain URL.
  const explicitTeamMember = items.find(i => i.placedForMemberId)?.placedForMemberId
  const legacyAgentId = items.find(i => i.agentId)?.agentId || ''
  let nextOrderHref = '/dashboard/place-order'
  if (explicitTeamMember) {
    nextOrderHref = `/dashboard/place-order?team_member_id=${encodeURIComponent(explicitTeamMember)}`
  } else if (legacyAgentId) {
    if (actorRole === 'team_admin') {
      nextOrderHref = `/dashboard/place-order?team_member_id=${encodeURIComponent(legacyAgentId)}`
    } else {
      nextOrderHref = `/dashboard/place-order?on_behalf_of=${encodeURIComponent(legacyAgentId)}`
    }
  }

  async function handleCheckoutAll() {
    if (items.length === 0) return
    // Invoice-billing and broker-billed carts don't send a payment method.
    if (needsCard && !selectedPaymentMethod) return
    setCheckingOut(true)
    setDone(false)
    setResults(items.map(i => ({ cartItemId: i.id, status: 'processing' })))

    try {
      // Build the batch payload — every cart row becomes one order in the batch,
      // all sharing a SINGLE Stripe charge for the combined total. Invoice-
      // billing carts omit payment_method_id; the server saves orders as
      // pending_invoice and collection happens later via /admin/invoices.
      const batchPayload = {
        ...(needsCard ? { payment_method_id: selectedPaymentMethod } : {}),
        cart_session_id: getOrCreateCartSessionId(),
        orders: items.map(cartItem => {
          const fd = cartItem.formData
          const holdIds = cartItem.holdIds || {}
          const itemsWithHolds = cartItem.items.map(item => {
            const itemHolds: Record<string, string> = {}
            for (const field of ['customer_sign_id', 'customer_rider_id', 'customer_lockbox_id']) {
              const id = item[field]
              if (typeof id === 'string') {
                const holdId = holdIds[`${field}:${id}`]
                if (holdId) itemHolds[field] = holdId
              }
            }
            return Object.keys(itemHolds).length > 0
              ? { ...item, hold_ids: itemHolds }
              : item
          })
          return {
            property_type: fd.property_type,
            property_address: fd.property_address,
            property_city: fd.property_city,
            property_state: fd.property_state,
            property_zip: fd.property_zip,
            installation_location: fd.installation_location,
            installation_location_image: fd.installation_location_image,
            installation_notes: fd.installation_notes,
            is_gated_community: fd.is_gated_community,
            gate_code: fd.gate_code,
            has_marker_placed: fd.has_marker_placed,
            street_numbers_visible: fd.street_numbers_visible,
            sign_orientation: fd.sign_orientation,
            sign_orientation_other: fd.sign_orientation_other,
            post_type: fd.post_type,
            items: itemsWithHolds,
            requested_date: fd.requested_date,
            is_expedited: fd.schedule_type === 'expedited',
            // Captured per row when the order was added to the cart. The batch
            // endpoint refuses any row that would incur a split out-of-area
            // fee without it, exactly like the single-order route.
            service_area_fee_agreed: fd.service_area_fee_agreed,
            // The row's agentName is a display label; for a self-placed row it's
            // the NO_AGENT_LABEL placeholder, which must not become the agent.
            placed_for_agent_name:
              fd.placed_for_agent_name?.trim() ||
              (cartItem.agentName && cartItem.agentName !== NO_AGENT_LABEL ? cartItem.agentName : undefined),
          }
        }),
      }

      const res = await fetch('/api/orders/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchPayload),
      })
      const data = await res.json()

      if (!res.ok) {
        // The server names the offending row for per-order failures (missing
        // out-of-area agreement, bad schedule). Flag THAT row rather than
        // stamping one message across all N — "Order 2: please agree…" on
        // every row gives the broker nothing to act on.
        // Some failures name several rows at once (every row missing its
        // out-of-area agreement, every unserviceable ZIP) — flag each of them.
        const badIndexes = new Set<number>(
          Array.isArray(data.failed_orders)
            ? data.failed_orders
                .map((f: { order_index?: unknown }) => f.order_index)
                .filter((n: unknown): n is number => typeof n === 'number')
            : typeof data.order_index === 'number'
              ? [data.order_index]
              : []
        )
        setResults(items.map((i, idx) => ({
          cartItemId: i.id,
          status: 'error' as const,
          error:
            badIndexes.size === 0 || badIndexes.has(idx)
              ? (data.error || 'Batch failed')
              : 'Not placed — fix the flagged order above, then check out again.',
        })))
        // A reservation conflict names the holds that failed. Their rows can't
        // be retried as they are: mark them expired so checkout stays blocked
        // until they're re-picked, and so opening the row re-reserves every
        // pick from scratch instead of carrying a dead reservation forward.
        if (data.code === 'hold_conflict' && Array.isArray(data.conflicts)) {
          const deadHoldIds = new Set<string>(
            data.conflicts
              .map((c: { hold_id?: unknown }) => c.hold_id)
              .filter((h: unknown): h is string => typeof h === 'string')
          )
          const deadRows = items.filter(i => Object.values(i.holdIds || {}).some(h => deadHoldIds.has(h)))
          for (const row of deadRows) updateItem(row.id, { holdsExpireAt: new Date(0).toISOString() })
          if (deadRows.length > 0) {
            setExpiredRows(prev => {
              const next = new Set(prev)
              for (const r of deadRows) next.add(r.id)
              return next
            })
          }
        }
        setCheckingOut(false)
        setDone(true)
        return
      }

      // If 3DS is required, ask Stripe.js to handle the challenge on the
      // single combined PaymentIntent
      if (data.status === 'requires_action' && data.client_secret) {
        const stripe = await getStripe()
        if (!stripe) throw new Error('Could not load payment service.')
        const { paymentIntent, error: stripeError } = await stripe.handleNextAction({
          clientSecret: data.client_secret,
        })
        if (stripeError) throw new Error(stripeError.message || 'Payment verification failed.')
        if (paymentIntent?.status !== 'succeeded' && paymentIntent?.status !== 'processing') {
          throw new Error('Your bank did not approve the payment. Please try a different card.')
        }
      }

      // All N orders placed under one charge — mark each row success
      const placedOrders = data.orders || []
      setResults(items.map((cartItem, idx) => ({
        cartItemId: cartItem.id,
        status: 'success',
        orderNumber: placedOrders[idx]?.orderNumber,
      })))
      // Clear the cart now that everything is placed
      clearCart()
    } catch (err) {
      setResults(items.map(i => ({
        cartItemId: i.id,
        status: 'error',
        error: err instanceof Error ? err.message : 'Network error',
      })))
    } finally {
      setCheckingOut(false)
      setDone(true)
    }
  }

  if (!loaded) {
    return (
      <div>
        <Header title="Cart" />
        <div className="flex items-center justify-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-pink-500" />
        </div>
      </div>
    )
  }

  if (items.length === 0 && !done) {
    return (
      <div>
        <Header title="Cart" />
        <div className="p-6 max-w-2xl mx-auto">
          <Card>
            <CardContent className="p-12 text-center">
              <ShoppingCart className="w-12 h-12 text-gray-300 mx-auto mb-4" />
              <h2 className="text-lg font-semibold text-gray-900 mb-2">Your cart is empty</h2>
              <p className="text-gray-600 mb-6">
                Go to a customer&apos;s page and click <strong>Place Order for This Customer</strong> →{' '}
                <strong>Add to Cart</strong> to start batching orders.
              </p>
              <Link href="/admin/customers">
                <Button>Browse Customers</Button>
              </Link>
            </CardContent>
          </Card>
        </div>
      </div>
    )
  }

  const successCount = results.filter(r => r.status === 'success').length
  const errorCount = results.filter(r => r.status === 'error').length

  // `done` alone used to hide Edit / Remove / Clear cart — but done is set on
  // FAILURE too, so a failed checkout stripped every control while the summary
  // told the agent to "fix the issue and try again". There was nothing left to
  // fix it with: no edit, no cancel, no clear (Ryan, 2026-07-24 — the agent had
  // to leave for the dashboard and dump the whole cart). Keep the controls live
  // whenever rows failed; a fully successful checkout empties the cart anyway.
  const cartStillActionable = !done || errorCount > 0
  const rowsEditable = !checkingOut && cartStillActionable

  return (
    <div>
      <Header title="Cart" />
      <div className="p-6 max-w-4xl mx-auto space-y-4">
        {/* Cart summary */}
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-xl font-bold text-gray-900">
              {items.length} order{items.length === 1 ? '' : 's'} in cart
            </h2>
            <p className="text-sm text-gray-600 mt-0.5">
              Grand total: <span className="font-semibold text-gray-900">${grandTotal.toFixed(2)}</span>{' '}
              <span className="text-gray-400">
                {items.length > 0 && items.every((i) => isTaxExemptPostType(i.formData.post_type))
                  ? '(no sales tax — own post)'
                  : '(approx. — final total confirmed at checkout)'}
              </span>
            </p>
          </div>
          {items.length > 0 && rowsEditable && (
            <div className="flex items-center gap-2">
              <Link href={nextOrderHref}>
                <Button variant="outline">
                  <Plus className="w-4 h-4 mr-1" />
                  Next order
                </Button>
              </Link>
              <Button variant="outline" onClick={clearCart}>Clear cart</Button>
            </div>
          )}
        </div>

        {/* Cart items */}
        {items.map((item, idx) => {
          const result = results.find(r => r.cartItemId === item.id)
          return (
            <Card key={item.id}>
              <CardContent className="p-5">
                <div className="flex items-start gap-4">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 text-sm text-gray-600 mb-1">
                      <User className="w-4 h-4" />
                      <span className="font-semibold text-gray-900">{item.agentName || item.agentEmail}</span>
                    </div>
                    <div className="flex items-center gap-2 text-sm text-gray-600 mb-2">
                      <MapPin className="w-4 h-4" />
                      <span>{item.propertyAddress}</span>
                    </div>
                    <div className="flex items-start gap-2 text-sm text-gray-600">
                      <Package className="w-4 h-4 mt-0.5 flex-shrink-0" />
                      <ul className="text-xs space-y-0.5">
                        {item.items.slice(0, 4).map((oi, i) => (
                          <li key={i}>· {String(oi.description)}</li>
                        ))}
                        {item.items.length > 4 && <li className="text-gray-400">… and {item.items.length - 4} more</li>}
                      </ul>
                    </div>
                  </div>
                  <div className="text-right flex-shrink-0">
                    <p className="text-lg font-bold text-gray-900">${item.estimatedTotal.toFixed(2)}</p>
                    {item.holdsExpireAt && !expiredRows.has(item.id) && (
                      <p className="mt-1 text-xs text-gray-500 inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        Reserved for <HoldCountdown until={item.holdsExpireAt} />
                      </p>
                    )}
                    {expiredRows.has(item.id) && (
                      <p className="mt-1 text-xs text-red-600 inline-flex items-center gap-1">
                        <AlertCircle className="w-3 h-3" />
                        Reservation expired — remove & re-pick
                      </p>
                    )}
                    {rowsEditable && (
                      <div className="mt-2 flex items-center justify-end gap-3">
                        <Link
                          href={`/dashboard/place-order?cart_item_id=${encodeURIComponent(item.id)}`}
                          className="text-sm text-gray-400 hover:text-pink-600 inline-flex items-center gap-1"
                        >
                          <Pencil className="w-4 h-4" />
                          Edit
                        </Link>
                        <button
                          type="button"
                          onClick={() => {
                            removeItem(item.id)
                            setExpiredRows(prev => {
                              if (!prev.has(item.id)) return prev
                              const next = new Set(prev)
                              next.delete(item.id)
                              return next
                            })
                          }}
                          className="text-sm text-gray-400 hover:text-red-500 inline-flex items-center gap-1"
                        >
                          <Trash2 className="w-4 h-4" />
                          Remove
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Checkout status for this row */}
                {result && (
                  <div className={`mt-3 pt-3 border-t flex items-center gap-2 text-sm ${
                    result.status === 'success' ? 'text-green-700' :
                    result.status === 'error' ? 'text-red-700' :
                    result.status === 'processing' ? 'text-pink-700' :
                    'text-gray-500'
                  }`}>
                    {result.status === 'success' && <><CheckCircle className="w-4 h-4" /> Placed — {result.orderNumber}</>}
                    {result.status === 'error' && <><AlertCircle className="w-4 h-4" /> {result.error}</>}
                    {result.status === 'processing' && <><Loader2 className="w-4 h-4 animate-spin" /> Placing order {idx + 1} of {items.length}…</>}
                    {result.status === 'pending' && <>Queued</>}
                  </div>
                )}
              </CardContent>
            </Card>
          )
        })}

        {/* Done summary */}
        {done && (
          <Card className={successCount > 0 && errorCount === 0 ? 'border-green-200 bg-green-50' : errorCount > 0 ? 'border-amber-200 bg-amber-50' : ''}>
            <CardContent className="p-5">
              <p className="font-semibold text-gray-900">
                {successCount} placed{errorCount > 0 ? `, ${errorCount} failed` : ''}
              </p>
              {errorCount > 0 && (
                <p className="text-sm text-gray-700 mt-1">
                  Failed orders are still in your cart — fix the issue (different card, valid date, etc.) and try again.
                </p>
              )}
              {successCount > 0 && (
                // /admin/orders bounces anyone who isn't a platform admin back
                // to /dashboard, so a team_admin checking out their cart landed
                // on the overview instead of their orders.
                <Link href={actorRole === 'admin' ? '/admin/orders' : '/dashboard/order-history'}>
                  <Button className="mt-3">View placed orders</Button>
                </Link>
              )}
            </CardContent>
          </Card>
        )}

        {/* Re-pick prompt for expired rows */}
        {expiredRows.size > 0 && rowsEditable && (
          <Card className="border-amber-200 bg-amber-50">
            <CardContent className="p-4 text-sm text-amber-900">
              <p className="font-semibold mb-1">Some reservations expired while your cart was open.</p>
              <p>Remove the affected orders above and re-add them from the customer&apos;s page. Inventory may have changed in the meantime.</p>
            </CardContent>
          </Card>
        )}

        {/* Payment method + checkout — stays mounted after a FAILED checkout so
            "try again" is actually possible without dumping the whole cart. */}
        {items.length > 0 && cartStillActionable && (
          <Card>
            <CardContent className="p-5 space-y-3">
              {!profileLoaded ? (
                <div className="text-sm text-gray-500 flex items-center gap-2 p-3">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Checking billing setup…
                </div>
              ) : billedTo ? (
                <div className="text-sm text-pink-900 bg-pink-50 border border-pink-200 rounded-lg p-3">
                  <p className="font-semibold mb-1">Billed to {billedTo.name}</p>
                  <p>
                    {billedTo.invoice_billing
                      ? `Your orders are billed to ${billedTo.name}. They're added to ${billedTo.name}'s next invoice, with nothing charged today.`
                      : `Your orders are billed to ${billedTo.name} and charged to their card on file.`}
                  </p>
                </div>
              ) : invoiceBilling ? (
                <div className="text-sm text-pink-900 bg-pink-50 border border-pink-200 rounded-lg p-3">
                  <p className="font-semibold mb-1">Pay on invoice</p>
                  <p>Your account is set up to pay by invoice. Orders are placed without charge and added to your next invoice.</p>
                </div>
              ) : paymentMethods.length === 0 ? (
                <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
                  No payment method on file. Add one from your{' '}
                  <Link href="/dashboard/billing" className="underline font-medium">billing page</Link>.
                </div>
              ) : (
                <Select
                  label="Charge to (your card on file)"
                  value={selectedPaymentMethod}
                  onChange={(e) => setSelectedPaymentMethod(e.target.value)}
                  disabled={checkingOut}
                  placeholder=""
                  options={paymentMethods.map(pm => ({
                    value: pm.id,
                    label: `${pm.nickname ? `${pm.nickname} · ` : ''}${pm.card_brand?.toUpperCase() || 'Card'} •••• ${pm.card_last4}${pm.is_default ? ' (default)' : ''}`,
                  }))}
                />
              )}

              {expiredRows.size > 0 && (
                <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
                  {expiredRows.size === 1 ? 'One order has' : `${expiredRows.size} orders have`} expired reservations. Remove and re-add to continue.
                </div>
              )}
              <Button
                size="lg"
                className="w-full"
                onClick={handleCheckoutAll}
                disabled={
                  checkingOut ||
                  !profileLoaded ||
                  expiredRows.size > 0 ||
                  (needsCard && (!selectedPaymentMethod || paymentMethods.length === 0))
                }
              >
                {checkingOut ? (
                  <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> {payByInvoice ? 'Adding to invoice…' : `Placing ${items.length} orders…`}</>
                ) : payByInvoice ? (
                  `Add ${items.length} order${items.length === 1 ? '' : 's'} to invoice — $${grandTotal.toFixed(2)}+`
                ) : (
                  `Place ${items.length} order${items.length === 1 ? '' : 's'} — $${grandTotal.toFixed(2)}+`
                )}
              </Button>
              <p className="text-xs text-center text-gray-500">
                {billedTo
                  ? `Billed to ${billedTo.name}.`
                  : invoiceBilling
                    ? 'No charge today — Pink Posts will send a consolidated invoice for collection.'
                    : 'Single charge for the combined total — appears once on your statement.'}
              </p>
              <Link href={nextOrderHref} className="block">
                <Button variant="outline" className="w-full" disabled={checkingOut}>
                  <Plus className="w-4 h-4 mr-1" />
                  Add another order
                </Button>
              </Link>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  )
}

function HoldCountdown({ until }: { until: string }) {
  const target = new Date(until).getTime()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  const remainingMs = Math.max(0, target - now)
  const totalSec = Math.floor(remainingMs / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return <span>{m}:{s.toString().padStart(2, '0')}</span>
}
