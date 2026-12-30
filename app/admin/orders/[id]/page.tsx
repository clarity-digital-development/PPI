'use client'

import { useState, useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  ArrowLeft,
  CreditCard,
  MapPin,
  Calendar,
  Package,
  User,
  Phone,
  Mail,
  Loader2,
  CheckCircle,
  AlertCircle,
  DollarSign,
  RotateCcw,
  Clock,
  ExternalLink,
  Pencil,
  CalendarClock,
} from 'lucide-react'
import { Button, Badge, Card, CardContent, Modal } from '@/components/ui'
import { DateInput } from '@/components/ui/DateInput'
import { getNextAvailableDate, toDateStr, isClosedDay, closedDayReason } from '@/lib/scheduling'
import { isTaxExemptPostType } from '@/lib/orders/pricing'
import { dollarsToCents, planOOAWaive, repriceWithoutFee, waiveRepriceProblem } from '@/lib/orders/ooa-waive-rules'

interface PostRentalChargeRow {
  id: string
  chargeType: string
  amountCents: number
  periodStart: string
  periodEnd: string
  status: string
  attemptedAt: string | null
  succeededAt: string | null
  failureCode: string | null
  failureMessage: string | null
  stripePaymentIntentId: string | null
  attemptCount: number
  // An invoice account's rental: the invoice it was billed on, once bundled.
  invoiceId?: string | null
  invoiceNumber?: string | null
}

interface PostRentalView {
  status: 'active' | 'grandfathered' | 'stopped' | 'disabled' | 'exempt' | 'never_eligible'
  reason?: string
  // The account whose "Charge post rental" switch decides this order.
  payerId?: string
  payerName?: string
  installedAt: string | null
  stoppedAt: string | null
  override: boolean
  nextCharge: {
    dueDate: string
    chargeType: 'six_month' | 'nine_month' | 'monthly'
    amountCents: number
  } | null
  history: PostRentalChargeRow[]
}

interface OrderItem {
  id: string
  itemType: string
  itemCategory: string
  description: string
  quantity: number
  unitPrice: number | string
  totalPrice: number | string
}

interface Order {
  id: string
  orderNumber: string
  status: string
  paymentStatus: string
  propertyAddress: string
  propertyCity: string
  propertyState: string
  propertyZip: string
  propertyType: string
  propertyNotes: string | null
  scheduledDate: string | null
  isExpedited: boolean
  // Installation details
  isGatedCommunity: boolean
  gateCode: string | null
  hasMarkerPlaced: boolean
  streetNumbersVisible?: boolean | null
  signOrientation: string | null
  signOrientationOther: string | null
  installationLocation: string | null
  installationLocationImage: string | null
  placedForAgentName?: string | null
  subtotal: number | string
  fuelSurcharge: number | string
  expediteFee: number | string
  discount: number | string
  tax: number | string
  total: number | string
  createdAt: string
  promoCode?: {
    code: string
    isActive: boolean
    discountType: string
    discountValue: number | string
  } | null
  // Priced-state fields "Remove out-of-area fee" re-prices from.
  noPostSurcharge: number | string
  flatFeeApplied: boolean
  flatFeeBase: number | string | null
  serviceAreaFeeWaivedAt: string | null
  paymentIntentId: string | null
  refundId: string | null
  refundInitiatedAt: string | null
  refundedAt: string | null
  refundedAmount: number | string | null
  cancelledAt: string | null
  // Edit-time diff charge tracking (Round 19)
  editChargeStatus: 'no_change' | 'charged_diff' | 'charge_failed' | 'credit_pending' | 'no_payment_method' | 'invoice_billing_skip' | null
  editChargeLastError: string | null
  lastEditPaymentIntentId: string | null
  lastEditChargedAt: string | null
  pendingCreditCents: number
  // Install half of the out-of-area fee (the 'surcharge' line in the total).
  serviceAreaSurchargeCents: number
  // Split out-of-area fee — second half, collected on removal-scheduling:
  // charged to a card payer's card, or queued ('pending_invoice') for an
  // invoice payer's next invoice (Ryan, 2026-09-28).
  serviceAreaSecondChargeCents: number | null
  serviceAreaSecondChargeStatus: 'pending' | 'paid' | 'failed' | 'pending_invoice' | null
  serviceAreaSecondChargeError: string | null
  serviceAreaSecondChargePaymentIntentId: string | null
  serviceAreaSecondChargedAt: string | null
  // The invoice the pickup half was billed on — usually a later one than
  // the order's own `invoiceId`.
  serviceAreaSecondChargeInvoiceId: string | null
  invoiceId: string | null
  invoice?: { id: string; invoiceNumber: string; status: 'sent' | 'paid' | 'void' } | null
  ooaPickupInvoice?: {
    id: string
    invoiceNumber: string
    status: 'sent' | 'paid' | 'void'
    paidAt: string | null
  } | null
  user: {
    id: string
    fullName: string | null
    email: string
    phone: string | null
    stripeCustomerId: string | null
    invoiceBilling?: boolean
  }
  // Team admin who placed (and paid for) the order on an agent's behalf.
  placedBy?: {
    id: string
    fullName: string | null
    email: string
    invoiceBilling: boolean
    stripeCustomerId?: string | null
  } | null
  // Broker billing: the broker this agent's order is billed to (the payer).
  billedTo?: {
    id: string
    fullName: string | null
    email: string
    invoiceBilling: boolean
    stripeCustomerId?: string | null
  } | null
  postType: {
    name: string
    description: string | null
  }
  orderItems: OrderItem[]
}

interface PaymentMethod {
  id: string
  brand: string
  last4: string
  nickname?: string | null
  isDefault: boolean
}

const statusVariants: Record<string, 'info' | 'success' | 'warning' | 'error' | 'neutral'> = {
  pending: 'warning',
  confirmed: 'info',
  scheduled: 'info',
  in_progress: 'info',
  completed: 'success',
  cancelled: 'error',
}

const paymentStatusVariants: Record<string, 'info' | 'success' | 'warning' | 'error'> = {
  pending: 'warning',
  processing: 'info',
  succeeded: 'success',
  failed: 'error',
  refunded: 'neutral' as 'info',
}

export default function AdminOrderDetailPage() {
  const params = useParams()
  const router = useRouter()
  const orderId = params.id as string

  const [order, setOrder] = useState<Order | null>(null)
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethod[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [charging, setCharging] = useState(false)
  const [chargeError, setChargeError] = useState<string | null>(null)
  const [chargeSuccess, setChargeSuccess] = useState(false)
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState<string>('')
  const [refundModalOpen, setRefundModalOpen] = useState(false)
  const [refundReason, setRefundReason] = useState('')
  const [refunding, setRefunding] = useState(false)
  const [refundError, setRefundError] = useState<string | null>(null)
  const [refundBanner, setRefundBanner] = useState<string | null>(null)
  // Paid-order cancel/refund choice (Ryan, 2026-11-09): full, partial, or none.
  const [refundMode, setRefundMode] = useState<'full' | 'partial' | 'none'>('full')
  const [refundAmount, setRefundAmount] = useState('')
  const [postRental, setPostRental] = useState<PostRentalView | null>(null)
  const [retryingChargeId, setRetryingChargeId] = useState<string | null>(null)
  const [overrideSaving, setOverrideSaving] = useState(false)
  const [disableSaving, setDisableSaving] = useState(false)
  const [postRentalError, setPostRentalError] = useState<string | null>(null)
  const [postRentalBanner, setPostRentalBanner] = useState<string | null>(null)
  const [rescheduleModalOpen, setRescheduleModalOpen] = useState(false)
  const [rescheduleDate, setRescheduleDate] = useState('')
  const [rescheduling, setRescheduling] = useState(false)
  const [rescheduleError, setRescheduleError] = useState<string | null>(null)
  const [retryingOOACharge, setRetryingOOACharge] = useState(false)
  const [ooaChargeError, setOoaChargeError] = useState<string | null>(null)
  const [waivingOOA, setWaivingOOA] = useState(false)
  const [waiveOOAError, setWaiveOOAError] = useState<string | null>(null)
  const [waiveOOABanner, setWaiveOOABanner] = useState<string | null>(null)

  async function loadOrder() {
    const res = await fetch(`/api/admin/orders/${orderId}`)
    if (!res.ok) {
      throw new Error('Failed to fetch order')
    }
    const data = await res.json()
    setOrder(data.order)
    if (data.postRental) setPostRental(data.postRental as PostRentalView)

    // Cards for the account that PAYS for this order (billedTo ?? placedBy ??
    // user) — the charge route only accepts one of the payer's own cards.
    const cardOwner = data.order.billedTo ?? data.order.placedBy ?? data.order.user
    if (cardOwner?.stripeCustomerId) {
      const pmRes = await fetch(`/api/admin/customers/${cardOwner.id}/payment-methods`)
      if (pmRes.ok) {
        const pmData = await pmRes.json()
        setPaymentMethods(pmData.paymentMethods || [])
        const defaultPm = pmData.paymentMethods?.find((pm: PaymentMethod) => pm.isDefault)
        if (defaultPm) {
          setSelectedPaymentMethod(defaultPm.id)
        } else if (pmData.paymentMethods?.length > 0) {
          setSelectedPaymentMethod(pmData.paymentMethods[0].id)
        }
      }
    }
  }

  useEffect(() => {
    loadOrder()
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load order'))
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  async function handleChargeCard() {
    if (!selectedPaymentMethod || !order) return

    setCharging(true)
    setChargeError(null)
    setChargeSuccess(false)

    try {
      const res = await fetch(`/api/admin/orders/${orderId}/charge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment_method_id: selectedPaymentMethod }),
      })

      const data = await res.json()

      if (!res.ok) {
        throw new Error(data.error || 'Failed to charge card')
      }

      setChargeSuccess(true)
      setOrder((prev) => prev ? { ...prev, paymentStatus: 'succeeded' } : null)
    } catch (err) {
      setChargeError(err instanceof Error ? err.message : 'Failed to charge card')
    } finally {
      setCharging(false)
    }
  }

  function openRefundModal() {
    setRefundError(null)
    setRefundReason('')
    setRefundMode('full')
    setRefundAmount('')
    setRefundModalOpen(true)
  }

  async function updateOrderStatus(newStatus: string) {
    if (!order) return
    // Cancelling is never a bare status flip (the old flip left a paid order
    // unrefunded and hid the Refund button — Ryan, 2026-11-09). Route it to
    // the flow that handles the payment; the select is controlled by
    // order.status so it snaps back on its own.
    if (newStatus === 'cancelled') {
      if (order.paymentStatus === 'succeeded') {
        if (!order.refundId && !order.refundInitiatedAt) openRefundModal()
      } else {
        await handleCancelOrder()
      }
      return
    }
    try {
      const res = await fetch(`/api/admin/orders/${orderId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      })

      if (res.ok) {
        setOrder((prev) => prev ? { ...prev, status: newStatus } : null)
        // Completed puts the post up (and its riders and lockboxes out of
        // storage); reload so the page shows it.
        if (newStatus === 'completed') await loadOrder().catch(() => {})
      } else {
        const data = await res.json().catch(() => ({}))
        alert(data?.error || 'Could not update the status.')
      }
    } catch (err) {
      console.error('Error updating order status:', err)
    }
  }

  async function handleRefundOrder() {
    if (!order) return
    setRefundError(null)
    const totalDollars = Number(order.total)
    let amount: number | undefined
    if (refundMode === 'partial') {
      amount = Number(refundAmount)
      if (!Number.isFinite(amount) || amount <= 0) {
        setRefundError('Enter a refund amount above $0.')
        return
      }
      if (Math.round(amount * 100) >= Math.round(totalDollars * 100)) {
        setRefundError(`A partial refund has to be less than $${totalDollars.toFixed(2)}. Pick Full refund instead.`)
        return
      }
    }
    setRefunding(true)
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: refundReason.trim() || undefined,
          refund: refundMode,
          ...(amount !== undefined ? { amount } : {}),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to refund order')
      }
      setRefundModalOpen(false)
      setRefundReason('')
      setRefundBanner(
        refundMode === 'none'
          ? 'Order cancelled. No refund was issued — the payment was kept.'
          : `Refund of $${(typeof data.amountCents === 'number' ? data.amountCents / 100 : amount ?? totalDollars).toFixed(2)} initiated.${data.emailed ? ' A confirmation email went out.' : ''} Stripe takes 5–10 business days to return it to the card.`
      )
      await loadOrder()
    } catch (err) {
      setRefundError(err instanceof Error ? err.message : 'Failed to refund order')
    } finally {
      setRefunding(false)
    }
  }

  async function handleCancelOrder() {
    if (!order) return
    const confirmMsg = `Cancel order ${order.orderNumber}?\n\nThis will:\n• Cancel the Stripe payment attempt\n• Restore any inventory items linked to this order (unless its post is still up)\n• Mark the order as cancelled\n\nThis cannot be undone.`
    if (!confirm(confirmMsg)) return

    try {
      const res = await fetch(`/api/admin/orders/${orderId}/cancel`, { method: 'POST' })
      const data = await res.json()
      if (!res.ok) {
        alert(data.error || 'Failed to cancel order')
        return
      }
      setOrder(prev => prev ? { ...prev, status: 'cancelled', paymentStatus: data.order?.paymentStatus ?? 'failed' } : null)
      const msg = [
        'Order cancelled.',
        data.stripe_cancelled ? 'Stripe payment intent cancelled.' : null,
        data.inventory_restored > 0 ? `${data.inventory_restored} inventory item(s) restored to storage.` : null,
      ].filter(Boolean).join(' ')
      alert(msg)
    } catch (err) {
      console.error('Error cancelling order:', err)
      alert('Could not cancel order — see console for details.')
    }
  }

  // Narrow date-only update — separate from Edit Order (the full wizard)
  // so it still works on an already-invoiced order. Invoices bundle by
  // order-creation date, not install date, so this can't desync an invoice.
  async function handleReschedule() {
    if (!rescheduleDate || !order) return
    setRescheduling(true)
    setRescheduleError(null)
    try {
      const res = await fetch(`/api/orders/${orderId}/reschedule`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requested_date: rescheduleDate }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to update install date')
      }
      setRescheduleModalOpen(false)
      setOrder((prev) => prev ? { ...prev, scheduledDate: data.order.scheduledDate } : null)
    } catch (err) {
      setRescheduleError(err instanceof Error ? err.message : 'Failed to update install date')
    } finally {
      setRescheduling(false)
    }
  }

  async function handleRetryCharge(chargeId: string) {
    setRetryingChargeId(chargeId)
    setPostRentalError(null)
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/post-rental/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chargeId }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || 'Retry failed')
      setPostRentalBanner('Charge re-queued. The next cron run will retry the card.')
      await loadOrder()
    } catch (err) {
      setPostRentalError(err instanceof Error ? err.message : 'Retry failed')
    } finally {
      setRetryingChargeId(null)
    }
  }

  async function handleRetryOutOfAreaCharge() {
    setRetryingOOACharge(true)
    setOoaChargeError(null)
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/out-of-area/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || 'Retry failed')
      await loadOrder()
    } catch (err) {
      setOoaChargeError(err instanceof Error ? err.message : 'Retry failed')
    } finally {
      setRetryingOOACharge(false)
    }
  }

  async function handleWaiveOutOfAreaFee() {
    if (!order || waivingOOA) return
    const plan = planOOAWaive(order)
    if (!plan || (plan.installCents === 0 && plan.pickupCents === 0)) return
    const money = (c: number) => `$${(c / 100).toFixed(2)}`
    const lines: string[] = []
    if (plan.installCents > 0) {
      // Same re-pricing the server does, so the dialog quotes what it writes.
      const after = repriceWithoutFee(
        { ...order, promoCode: order.promoCode ?? null, orderItems: order.orderItems },
        plan.installCents
      )
      const problem = waiveRepriceProblem(after)
      if (problem) {
        setWaiveOOAError(problem)
        return
      }
      lines.push(
        `• Takes the ${money(plan.installCents)} install fee off this order. Total goes from ${money(dollarsToCents(order.total))} to ${money(after.total)}.`
      )
    }
    if (plan.pickupCents > 0) {
      lines.push(`• Cancels the ${money(plan.pickupCents)} pickup fee, so it’s never charged or invoiced.`)
    }
    lines.push(
      plan.installCents > 0 || !plan.installKept
        ? '• Editing the address later won’t add the fee back.'
        : '• Editing the address later won’t bring the pickup fee back.'
    )
    if (!confirm(`Remove the out-of-area fee from ${order.orderNumber}?\n\n${lines.join('\n')}`)) return

    setWaivingOOA(true)
    setWaiveOOAError(null)
    setWaiveOOABanner(null)
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/out-of-area/waive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || 'Could not remove the fee')
      const removed = (data.installCents ?? 0) + (data.pickupCents ?? 0)
      setWaiveOOABanner(`Out-of-area fee removed (${money(removed)}).`)
      await loadOrder()
    } catch (err) {
      setWaiveOOAError(err instanceof Error ? err.message : 'Could not remove the fee')
    } finally {
      setWaivingOOA(false)
    }
  }

  async function handleToggleOverride(nextEnabled: boolean) {
    if (overrideSaving) return
    setOverrideSaving(true)
    setPostRentalError(null)
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/post-rental/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || 'Toggle failed')
      setPostRentalBanner(
        nextEnabled
          ? 'Post-rental billing enabled for this order.'
          : 'Post-rental billing disabled for this order.'
      )
      await loadOrder()
    } catch (err) {
      setPostRentalError(err instanceof Error ? err.message : 'Toggle failed')
    } finally {
      setOverrideSaving(false)
    }
  }

  async function handleToggleDisable(nextDisabled: boolean) {
    if (disableSaving) return
    setDisableSaving(true)
    setPostRentalError(null)
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/post-rental/disable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disabled: nextDisabled }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || 'Toggle failed')
      setPostRentalBanner(
        nextDisabled
          ? 'Post-rental billing disabled for this order (customer-owned post).'
          : 'Post-rental billing re-enabled for this order.'
      )
      await loadOrder()
    } catch (err) {
      setPostRentalError(err instanceof Error ? err.message : 'Toggle failed')
    } finally {
      setDisableSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="p-6">
        <div className="flex items-center justify-center py-12">
          <Loader2 className="w-8 h-8 animate-spin text-pink-600" />
        </div>
      </div>
    )
  }

  if (error || !order) {
    return (
      <div className="p-6">
        <Card variant="bordered">
          <CardContent className="p-8 text-center">
            <AlertCircle className="w-12 h-12 text-red-400 mx-auto mb-4" />
            <p className="text-gray-600 mb-4">{error || 'Order not found'}</p>
            <Link href="/admin/orders">
              <Button>
                <ArrowLeft className="w-4 h-4 mr-2" />
                Back to Orders
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="p-6">
      {/* Refund success banner */}
      {refundBanner && (
        <div className="mb-4 flex items-start justify-between gap-3 bg-green-50 border border-green-200 rounded-lg px-4 py-3">
          <div className="flex items-start gap-2 text-sm text-green-800">
            <CheckCircle className="w-5 h-5 mt-0.5 flex-shrink-0" />
            <span>{refundBanner}</span>
          </div>
          <button
            onClick={() => setRefundBanner(null)}
            className="text-green-700 hover:text-green-900 text-sm font-medium"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-4">
          <Link
            href="/admin/orders"
            className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
          >
            <ArrowLeft className="w-5 h-5 text-gray-600" />
          </Link>
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold text-gray-900">
                Order {order.orderNumber}
              </h1>
              <Badge variant={statusVariants[order.status] || 'neutral'}>
                {order.status.replace('_', ' ')}
              </Badge>
              <Badge variant={paymentStatusVariants[order.paymentStatus] || 'warning'}>
                {order.paymentStatus}
              </Badge>
              {/* Partial refund — paymentStatus stays 'succeeded' */}
              {order.paymentStatus === 'succeeded' && Number(order.refundedAmount ?? 0) > 0 && (
                <Badge variant="neutral">
                  ${Number(order.refundedAmount).toFixed(2)} refunded
                </Badge>
              )}
              {order.isExpedited && (
                <Badge variant="warning">Expedited</Badge>
              )}
            </div>
            <p className="text-sm text-gray-500 mt-1">
              Created {new Date(order.createdAt).toLocaleString()}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {/* Edit Order — admin can fix items/notes/dates on the customer's
              behalf without emailing the agent. Matches the server-side
              gate in PATCH /api/orders/[id]/edit which blocks completed +
              cancelled orders. Opens the same wizard the customer would. */}
          {order.status !== 'completed' && order.status !== 'cancelled' && (
            <Link href={`/admin/orders/${orderId}/edit`}>
              <Button variant="outline" size="sm">
                <Pencil className="w-4 h-4 mr-1" />
                Edit Order
              </Button>
            </Link>
          )}

          {/* Change Install Date — date-only, works even on an already-
              invoiced order (unlike Edit Order, which blocks those). */}
          {order.status !== 'completed' && order.status !== 'cancelled' && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setRescheduleError(null)
                setRescheduleDate(order.scheduledDate ? order.scheduledDate.slice(0, 10) : '')
                setRescheduleModalOpen(true)
              }}
            >
              <CalendarClock className="w-4 h-4 mr-1" />
              Change Install Date
            </Button>
          )}

          {/* Cancel button — only for unpaid, non-cancelled orders */}
          {order.paymentStatus !== 'succeeded' && order.status !== 'cancelled' && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleCancelOrder}
              className="text-red-600 border-red-200 hover:bg-red-50 hover:border-red-300"
            >
              Cancel Order
            </Button>
          )}

          {/* Refund processing badge — refund initiated but not yet reconciled by webhook */}
          {order.refundInitiatedAt && !order.refundedAt && (
            <Badge variant="warning" className="flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" />
              Refund processing
            </Badge>
          )}

          {/* Paid, not-yet-refunded orders: "Cancel Order" opens the refund
              choice (full / partial / none). Also shown on a paid order that
              was cancelled without a refund, as "Refund Order", so it can
              still be refunded. */}
          {order.paymentStatus === 'succeeded' &&
            !order.refundId &&
            !order.refundInitiatedAt && (
              <Button
                variant="outline"
                size="sm"
                onClick={openRefundModal}
                className="text-red-600 border-red-200 hover:bg-red-50 hover:border-red-300"
              >
                <RotateCcw className="w-4 h-4 mr-2" />
                {order.status === 'cancelled' || order.status === 'completed' ? 'Refund Order' : 'Cancel Order'}
              </Button>
            )}

          {/* Status dropdown */}
          <select
            value={order.status}
            onChange={(e) => updateOrderStatus(e.target.value)}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm"
          >
            <option value="pending">Pending</option>
            <option value="confirmed">Confirmed</option>
            <option value="scheduled">Scheduled</option>
            <option value="in_progress">In Progress</option>
            <option value="completed">Completed</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Main Content */}
        <div className="lg:col-span-2 space-y-6">
          {/* Customer Info */}
          <Card variant="bordered">
            <CardContent className="p-6">
              <h2 className="font-semibold text-gray-900 mb-4">Customer Information</h2>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="flex items-start gap-3">
                  <User className="w-5 h-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="text-sm text-gray-500">Name</p>
                    <p className="font-medium text-gray-900">
                      {order.user.fullName || 'N/A'}
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Mail className="w-5 h-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="text-sm text-gray-500">Email</p>
                    <p className="font-medium text-gray-900">{order.user.email}</p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Phone className="w-5 h-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="text-sm text-gray-500">Phone</p>
                    <p className="font-medium text-gray-900">
                      {order.user.phone || 'N/A'}
                    </p>
                  </div>
                </div>
              </div>
              {order.billedTo && (
                <p className="mt-4 text-sm text-gray-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  Billed to{' '}
                  <Link href={`/admin/customers/${order.billedTo.id}`} className="font-semibold text-pink-600 hover:text-pink-700 underline">
                    {order.billedTo.fullName || order.billedTo.email}
                  </Link>{' '}
                  ({order.billedTo.invoiceBilling ? 'their invoice' : 'their card on file'}).
                </p>
              )}
            </CardContent>
          </Card>

          {/* Property Info */}
          <Card variant="bordered">
            <CardContent className="p-6">
              <h2 className="font-semibold text-gray-900 mb-4">Property Details</h2>
              {order.placedForAgentName && (
                <div className="mb-4 p-3 bg-pink-50 border border-pink-200 rounded-lg">
                  <p className="text-xs font-semibold text-pink-700 uppercase tracking-wide">Sold by agent</p>
                  <p className="font-semibold text-gray-900">{order.placedForAgentName}</p>
                </div>
              )}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="flex items-start gap-3">
                  <MapPin className="w-5 h-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="text-sm text-gray-500">Address</p>
                    <p className="font-medium text-gray-900">
                      {order.propertyAddress}
                    </p>
                    <p className="text-gray-600">
                      {order.propertyCity}, {order.propertyState} {order.propertyZip}
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Package className="w-5 h-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="text-sm text-gray-500">Property Type</p>
                    <p className="font-medium text-gray-900 capitalize">
                      {order.propertyType.replace('_', ' ')}
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Calendar className="w-5 h-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="text-sm text-gray-500">Requested Date</p>
                    <p className="font-medium text-gray-900">
                      {order.scheduledDate
                        ? new Date(order.scheduledDate).toLocaleDateString('en-US', { timeZone: 'UTC' })
                        : 'Next Available'}
                    </p>
                  </div>
                </div>
                {order.postType && (
                  <div className="flex items-start gap-3">
                    <Package className="w-5 h-5 text-gray-400 mt-0.5" />
                    <div>
                      <p className="text-sm text-gray-500">Post Type</p>
                      <p className="font-medium text-gray-900">{order.postType.name}</p>
                    </div>
                  </div>
                )}
              </div>
              {order.propertyNotes && (
                <div className="mt-4 pt-4 border-t border-gray-100">
                  <p className="text-sm text-gray-500 mb-1">Special Instructions</p>
                  <p className="text-gray-700">{order.propertyNotes}</p>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Installation Details */}
          <Card variant="bordered">
            <CardContent className="p-6">
              <h2 className="font-semibold text-gray-900 mb-4">Installation Details</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <p className="text-sm text-gray-500">Gated Community</p>
                  <p className="font-medium text-gray-900">
                    {order.isGatedCommunity ? 'Yes' : 'No'}
                    {order.isGatedCommunity && order.gateCode && (
                      <span className="ml-2 text-gray-600">
                        (Code: {order.gateCode})
                      </span>
                    )}
                  </p>
                </div>
                <div>
                  <p className="text-sm text-gray-500">Marker Placed</p>
                  <p className="font-medium text-gray-900">
                    {order.hasMarkerPlaced ? 'Yes' : 'No'}
                  </p>
                </div>
                <div>
                  <p className="text-sm text-gray-500">Street Numbers Visible</p>
                  <p className="font-medium text-gray-900">
                    {order.streetNumbersVisible === false ? (
                      <span className="text-amber-700">No — see location details</span>
                    ) : order.streetNumbersVisible ? 'Yes' : 'Not asked'}
                  </p>
                </div>
                <div>
                  <p className="text-sm text-gray-500">Sign Orientation</p>
                  <p className="font-medium text-gray-900 capitalize">
                    {order.signOrientation === 'other' && order.signOrientationOther
                      ? order.signOrientationOther
                      : order.signOrientation?.replace('_', ' ') || 'Not specified'}
                  </p>
                </div>
                {order.installationLocation && (
                  <div>
                    <p className="text-sm text-gray-500">Installation Location</p>
                    <p className="font-medium text-gray-900">
                      {order.installationLocation}
                    </p>
                  </div>
                )}
              </div>
              {order.installationLocationImage && (
                <div className="mt-4 pt-4 border-t border-gray-100">
                  <p className="text-sm text-gray-500 mb-2">Location Image</p>
                  <img
                    src={order.installationLocationImage}
                    alt="Installation location"
                    className="w-48 h-48 object-cover rounded-lg border border-gray-200"
                  />
                </div>
              )}
            </CardContent>
          </Card>

          {/* Order Items */}
          <Card variant="bordered">
            <CardContent className="p-6">
              <h2 className="font-semibold text-gray-900 mb-4">Order Items</h2>
              <div className="space-y-3">
                {order.orderItems.map((item) => (
                  <div key={item.id} className="flex justify-between items-start py-2 border-b border-gray-100 last:border-0">
                    <div>
                      <p className="font-medium text-gray-900">{item.description}</p>
                      <p className="text-sm text-gray-500 capitalize">
                        {item.itemType.replace(/_/g, ' ')} - {item.itemCategory?.replace('_', ' ')}
                      </p>
                    </div>
                    <p className="font-medium text-gray-900">
                      ${Number(item.totalPrice).toFixed(2)}
                    </p>
                  </div>
                ))}
              </div>

              <div className="mt-4 pt-4 border-t border-gray-200 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">Subtotal</span>
                  <span className="text-gray-900">${Number(order.subtotal).toFixed(2)}</span>
                </div>
                {Number(order.discount) > 0 && (
                  <div className="flex justify-between text-sm text-green-600">
                    <span>Discount{order.promoCode ? ` (${order.promoCode.code})` : ''}</span>
                    <span>-${Number(order.discount).toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">Fuel Surcharge</span>
                  <span className="text-gray-900">${Number(order.fuelSurcharge).toFixed(2)}</span>
                </div>
                {Number(order.expediteFee) > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-600">Expedite Fee</span>
                    <span className="text-gray-900">${Number(order.expediteFee).toFixed(2)}</span>
                  </div>
                )}
                {(Number(order.tax) > 0 || isTaxExemptPostType(order.postType?.name)) && (
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-600">
                      {Number(order.tax) === 0 && isTaxExemptPostType(order.postType?.name)
                        ? 'Sales Tax (Exempt — own post)'
                        : 'Sales Tax (6%)'}
                    </span>
                    <span className="text-gray-900">${Number(order.tax).toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-lg font-bold pt-2 border-t border-gray-200">
                  <span className="text-gray-900">Total</span>
                  <span className="text-pink-600">${Number(order.total).toFixed(2)}</span>
                </div>
              </div>

              {/* Remove out-of-area fee (Ryan, 2026-09-30) — for an address
                  that shouldn't have been charged. Takes off whatever hasn't
                  been collected or billed yet; lib/orders/ooa-waive-rules.ts
                  decides, and the route re-checks. */}
              {(() => {
                const plan = planOOAWaive(order)
                const canWaive = !!plan && (plan.installCents > 0 || plan.pickupCents > 0)
                const kept = plan?.installKept ?? null
                const waivedAt = order.serviceAreaFeeWaivedAt
                // The note outlives the fee: once it's all removed there's no plan left.
                if (!canWaive && !kept && !waiveOOABanner && !waivedAt) return null
                const money = (c: number) => `$${(c / 100).toFixed(2)}`
                return (
                  <div className="mt-4 pt-4 border-t border-gray-200">
                    <p className="text-sm font-medium text-gray-900">Out-of-area fee</p>
                    {waivedAt && !waiveOOABanner && (
                      <p className="mt-1 text-xs text-gray-600">
                        {kept
                          ? `Pickup fee cancelled by Pink Posts on ${new Date(waivedAt).toLocaleDateString()}.`
                          : `Removed by Pink Posts on ${new Date(waivedAt).toLocaleDateString()}. Address edits won’t add it back.`}
                      </p>
                    )}
                    {kept?.reason === 'card_paid' && (
                      <p className="mt-1 text-xs text-gray-600">
                        The {money(kept.cents)} install fee was charged to their card at checkout. Refund it in Stripe if you want to give it back.
                      </p>
                    )}
                    {kept?.reason === 'on_invoice' && (
                      <p className="mt-1 text-xs text-gray-600">
                        The {money(kept.cents)} install fee is on invoice {order.invoice?.invoiceNumber ?? 'already sent'}, so it can&apos;t be removed here.
                      </p>
                    )}
                    {kept?.reason === 'not_billable_here' && (
                      <p className="mt-1 text-xs text-gray-600">
                        The {money(kept.cents)} install fee can&apos;t be removed here while this order&apos;s payment is {order.paymentStatus}.
                      </p>
                    )}
                    {waiveOOABanner && (
                      <p className="mt-2 text-xs text-green-700 bg-green-50 border border-green-200 rounded p-2">
                        {waiveOOABanner}
                      </p>
                    )}
                    {waiveOOAError && (
                      <p className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
                        {waiveOOAError}
                      </p>
                    )}
                    {canWaive && plan && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="mt-2"
                        onClick={handleWaiveOutOfAreaFee}
                        disabled={waivingOOA}
                      >
                        {waivingOOA
                          ? 'Removing…'
                          : kept
                            ? `Cancel the ${money(plan.pickupCents)} pickup fee`
                            : 'Remove out-of-area fee'}
                      </Button>
                    )}
                  </div>
                )
              })()}
            </CardContent>
          </Card>

          {/* Post-Rental Billing card — admin visibility into the rental
              schedule for this order (status, next charge, history, retry,
              opt-in toggle). */}
          {postRental && (
            <PostRentalCard
              view={postRental}
              banner={postRentalBanner}
              error={postRentalError}
              retryingChargeId={retryingChargeId}
              overrideSaving={overrideSaving}
              disableSaving={disableSaving}
              onDismissBanner={() => setPostRentalBanner(null)}
              onDismissError={() => setPostRentalError(null)}
              onRetry={handleRetryCharge}
              onToggleOverride={handleToggleOverride}
              onToggleDisable={handleToggleDisable}
            />
          )}
        </div>

        {/* Sidebar - Payment */}
        <div className="space-y-6">
          <Card variant="bordered">
            <CardContent className="p-6">
              <h2 className="font-semibold text-gray-900 mb-4 flex items-center gap-2">
                <CreditCard className="w-5 h-5" />
                Payment
              </h2>

              <div className="space-y-4">
                <div>
                  <p className="text-sm text-gray-500">Status</p>
                  <Badge
                    variant={paymentStatusVariants[order.paymentStatus] || 'warning'}
                    className="mt-1"
                  >
                    {order.paymentStatus}
                  </Badge>
                </div>

                <div>
                  <p className="text-sm text-gray-500">Amount</p>
                  <p className="text-2xl font-bold text-gray-900">
                    ${Number(order.total).toFixed(2)}
                  </p>
                </div>

                {/* Last edit charge — surfaces the outcome of the most
                    recent order edit's diff charge so admin doesn't have to
                    open Stripe to reconcile. Only renders when the order
                    has been edited (editChargeStatus != null). */}
                {order.editChargeStatus && order.editChargeStatus !== 'no_change' && (
                  <div className="pt-4 border-t border-gray-100">
                    <p className="text-sm font-medium text-gray-900 mb-2">Last edit charge</p>
                    {order.editChargeStatus === 'charged_diff' && (
                      <div className="text-sm">
                        <Badge variant="success">Charged</Badge>
                        {order.lastEditPaymentIntentId && order.lastEditPaymentIntentId !== 'credit_offset' && (
                          <a
                            href={`https://dashboard.stripe.com/payments/${order.lastEditPaymentIntentId}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block mt-2 text-pink-600 hover:text-pink-700 underline text-xs font-mono"
                          >
                            {order.lastEditPaymentIntentId.slice(0, 18)}…
                          </a>
                        )}
                        {order.lastEditPaymentIntentId === 'credit_offset' && (
                          <p className="mt-2 text-xs text-gray-600">Fully covered by prior credit — no Stripe charge.</p>
                        )}
                        {order.lastEditChargedAt && (
                          <p className="mt-1 text-xs text-gray-500">
                            {new Date(order.lastEditChargedAt).toLocaleString()}
                          </p>
                        )}
                      </div>
                    )}
                    {order.editChargeStatus === 'charge_failed' && (
                      <div className="text-sm">
                        <Badge variant="error">Charge failed</Badge>
                        {order.editChargeLastError && (
                          <p className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
                            {order.editChargeLastError}
                          </p>
                        )}
                        <p className="mt-2 text-xs text-gray-600">
                          Collect manually via Stripe dashboard.
                        </p>
                      </div>
                    )}
                    {order.editChargeStatus === 'no_payment_method' && (
                      <div className="text-sm">
                        <Badge variant="warning">No card on file</Badge>
                        {order.editChargeLastError && (
                          <p className="mt-2 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">
                            {order.editChargeLastError}
                          </p>
                        )}
                      </div>
                    )}
                    {order.editChargeStatus === 'credit_pending' && (
                      <div className="text-sm">
                        <Badge variant="info">Credit owed</Badge>
                        <p className="mt-2 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded p-2">
                          Customer owed ${(order.pendingCreditCents / 100).toFixed(2)}. Issue refund manually via Stripe dashboard.
                        </p>
                      </div>
                    )}
                    {order.editChargeStatus === 'invoice_billing_skip' && (
                      <div className="text-sm">
                        <Badge variant="neutral">Invoice billing — diff folded into next invoice</Badge>
                      </div>
                    )}
                  </div>
                )}

                {/* Out-of-area pickup fee — the second half of a split
                    out-of-area fee, collected when removal gets scheduled
                    (Ryan, 2026-07-09/12). Card payers are charged then;
                    invoice payers get it as its own line on their next
                    invoice (Ryan, 2026-09-28). Only renders for orders that
                    actually carry a split fee. */}
                {order.serviceAreaSecondChargeStatus && (() => {
                  const ooaStatus = order.serviceAreaSecondChargeStatus
                  const ooaAmount = `$${((order.serviceAreaSecondChargeCents ?? 0) / 100).toFixed(2)}`
                  // lib/orders/out-of-area-charge.ts routes on the PAYER's
                  // current invoiceBilling flag (billedTo ?? placedBy ?? user),
                  // so that flag predicts where a still-pending half will go.
                  // Fall back to the order's own billing path when it's missing.
                  const payer = order.billedTo ?? order.placedBy ?? order.user
                  const payerInvoiceBilling =
                    typeof payer?.invoiceBilling === 'boolean' ? payer.invoiceBilling : null
                  const orderOnInvoicePath = !!order.invoiceId || order.paymentStatus === 'pending_invoice'
                  const billedByInvoice =
                    !!order.serviceAreaSecondChargeInvoiceId ||
                    ooaStatus === 'pending_invoice' ||
                    (ooaStatus === 'pending' && (payerInvoiceBilling ?? orderOnInvoicePath))
                  const pickupInvoice = order.ooaPickupInvoice ?? null
                  // A cancelled (or refunded) order owes no pickup fee: nothing
                  // charges it, retries refuse it and bundles skip it. Say so
                  // rather than "charges at removal" / "queued" / a retry
                  // button. Only a half already ON an invoice stays shown as
                  // such — that invoice's total includes it.
                  const shownStatus =
                    order.status === 'cancelled' && !order.serviceAreaSecondChargeInvoiceId &&
                    (ooaStatus === 'pending' || ooaStatus === 'pending_invoice' || ooaStatus === 'failed')
                      ? 'not_owed'
                      : ooaStatus
                  return (
                  <div className="pt-4 border-t border-gray-100">
                    <p className="text-sm font-medium text-gray-900 mb-2">Out-of-area pickup fee</p>
                    {shownStatus === 'not_owed' && (
                      <Badge variant="neutral">Not collected — order cancelled ({ooaAmount})</Badge>
                    )}
                    {shownStatus === 'pending' && (
                      <Badge variant="neutral">
                        {billedByInvoice
                          ? `Pending — ${ooaAmount} goes on their next invoice when removal is scheduled`
                          : `Pending — ${ooaAmount} charges when removal is scheduled`}
                      </Badge>
                    )}
                    {/* Queued for (or already on) an invoice. Nothing to do
                        here — the next bundle from /admin/invoices picks it
                        up as an "Out-of-area pickup" line. */}
                    {shownStatus === 'pending_invoice' && (
                      <div className="text-sm">
                        {pickupInvoice ? (
                          <>
                            <Badge variant="info">
                              On invoice {pickupInvoice.invoiceNumber} — {ooaAmount}
                            </Badge>
                            <Link
                              href={`/dashboard/invoices/${pickupInvoice.id}`}
                              target="_blank"
                              className="block mt-2 text-pink-600 hover:text-pink-700 underline text-xs"
                            >
                              View invoice {pickupInvoice.invoiceNumber}
                            </Link>
                          </>
                        ) : (
                          <>
                            <Badge variant="info">Queued — {ooaAmount} on this customer&apos;s next invoice</Badge>
                            <Link
                              href="/admin/invoices"
                              className="block mt-2 text-pink-600 hover:text-pink-700 underline text-xs"
                            >
                              Bundle &amp; send invoices →
                            </Link>
                          </>
                        )}
                      </div>
                    )}
                    {/* Paid through its invoice — the webhook / Mark Paid flip
                        it; there is no Stripe payment intent of its own. */}
                    {shownStatus === 'paid' && pickupInvoice && (
                      <div className="text-sm">
                        <Badge variant="success">Paid on invoice {pickupInvoice.invoiceNumber}</Badge>
                        <Link
                          href={`/dashboard/invoices/${pickupInvoice.id}`}
                          target="_blank"
                          className="block mt-2 text-pink-600 hover:text-pink-700 underline text-xs"
                        >
                          View invoice {pickupInvoice.invoiceNumber}
                        </Link>
                        {(order.serviceAreaSecondChargedAt ?? pickupInvoice.paidAt) && (
                          <p className="mt-1 text-xs text-gray-500">
                            {new Date((order.serviceAreaSecondChargedAt ?? pickupInvoice.paidAt) as string).toLocaleString()}
                          </p>
                        )}
                      </div>
                    )}
                    {shownStatus === 'paid' && !pickupInvoice && (
                      <div className="text-sm">
                        <Badge variant="success">Charged</Badge>
                        {order.serviceAreaSecondChargePaymentIntentId && (
                          <a
                            href={`https://dashboard.stripe.com/payments/${order.serviceAreaSecondChargePaymentIntentId}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block mt-2 text-pink-600 hover:text-pink-700 underline text-xs font-mono"
                          >
                            {order.serviceAreaSecondChargePaymentIntentId.slice(0, 18)}…
                          </a>
                        )}
                        {order.serviceAreaSecondChargedAt && (
                          <p className="mt-1 text-xs text-gray-500">
                            {new Date(order.serviceAreaSecondChargedAt).toLocaleString()}
                          </p>
                        )}
                      </div>
                    )}
                    {shownStatus === 'failed' && (
                      <div className="text-sm">
                        <Badge variant="error">Charge failed</Badge>
                        {order.serviceAreaSecondChargeError && (
                          <p className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
                            {order.serviceAreaSecondChargeError}
                          </p>
                        )}
                        {ooaChargeError && (
                          <p className="mt-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
                            {ooaChargeError}
                          </p>
                        )}
                        {/* Retry re-runs the same routing: a payer who is on
                            invoice billing NOW gets the half queued for their
                            next invoice instead of a card charge. */}
                        <Button
                          size="sm"
                          variant="secondary"
                          className="mt-2"
                          onClick={handleRetryOutOfAreaCharge}
                          disabled={retryingOOACharge}
                        >
                          {payerInvoiceBilling
                            ? (retryingOOACharge ? 'Adding…' : `Add ${ooaAmount} to invoice`)
                            : (retryingOOACharge ? 'Charging…' : `Charge ${ooaAmount}`)}
                        </Button>
                      </div>
                    )}
                  </div>
                  )
                })()}

                {/* Pending credit balance (non-zero) — separate from
                    editChargeStatus so it surfaces even when the most-recent
                    edit didn't itself produce a credit (e.g. legacy balance
                    from a prior negative-diff edit). As of 2026-06-29 positive
                    diffs no longer auto-net against this balance, so it only
                    decreases when admin manually issues the Stripe refund. */}
                {order.pendingCreditCents > 0 && order.editChargeStatus !== 'credit_pending' && (
                  <div className="pt-4 border-t border-gray-100">
                    <p className="text-sm font-medium text-gray-900 mb-2">Unresolved credit</p>
                    <p className="text-sm text-blue-700 bg-blue-50 border border-blue-200 rounded p-2">
                      Customer owed <strong>${(order.pendingCreditCents / 100).toFixed(2)}</strong> from a prior edit. Issue refund manually via Stripe.
                    </p>
                  </div>
                )}

                {/* Invoice-path order: it's collected by its invoice, so there
                    is no card to charge here. The charge route only refuses
                    when the ORDER's user is on invoice billing — a team-admin
                    order (payer = placedBy) or an account flipped back to card
                    would have charged a card for an order that is also on an
                    invoice (found 2026-09-28). */}
                {order.paymentStatus === 'pending_invoice' && (
                  <div className="pt-4 border-t border-gray-100 text-sm">
                    <p className="font-medium text-gray-900 mb-2">Billed by invoice</p>
                    {order.invoice ? (
                      <p className="text-gray-600">
                        On invoice{' '}
                        <Link
                          href={`/dashboard/invoices/${order.invoice.id}`}
                          target="_blank"
                          className="text-pink-600 hover:text-pink-700 underline"
                        >
                          {order.invoice.invoiceNumber}
                        </Link>
                        {' '}— collected when the customer pays that invoice.
                      </p>
                    ) : (
                      <p className="text-gray-600">
                        Waiting to be bundled onto this customer&apos;s next invoice.{' '}
                        <Link href="/admin/invoices" className="text-pink-600 hover:text-pink-700 underline">
                          Bundle &amp; send invoices →
                        </Link>
                      </p>
                    )}
                  </div>
                )}

                {/* Show charge card option if payment is not succeeded (and
                    the order isn't on the invoice path — see above) */}
                {order.paymentStatus !== 'succeeded' && order.paymentStatus !== 'pending_invoice' && (
                  <div className="pt-4 border-t border-gray-100">
                    <p className="text-sm font-medium text-gray-900 mb-3">
                      Charge Customer Card
                    </p>

                    {paymentMethods.length > 0 ? (
                      <>
                        <select
                          value={selectedPaymentMethod}
                          onChange={(e) => setSelectedPaymentMethod(e.target.value)}
                          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm mb-3"
                        >
                          {paymentMethods.map((pm) => (
                            <option key={pm.id} value={pm.id}>
                              {pm.nickname ? `${pm.nickname} · ` : ''}{pm.brand.toUpperCase()} •••• {pm.last4}
                              {pm.isDefault ? ' (Default)' : ''}
                            </option>
                          ))}
                        </select>

                        <Button
                          onClick={handleChargeCard}
                          disabled={charging || !selectedPaymentMethod}
                          className="w-full"
                        >
                          {charging ? (
                            <>
                              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                              Charging...
                            </>
                          ) : (
                            <>
                              <DollarSign className="w-4 h-4 mr-2" />
                              Charge ${Number(order.total).toFixed(2)}
                            </>
                          )}
                        </Button>
                      </>
                    ) : (
                      <p className="text-sm text-gray-500">
                        No payment methods on file for this customer.
                      </p>
                    )}

                    {chargeError && (
                      <div className="mt-3 flex items-center gap-2 text-sm text-red-600">
                        <AlertCircle className="w-4 h-4" />
                        {chargeError}
                      </div>
                    )}

                    {chargeSuccess && (
                      <div className="mt-3 flex items-center gap-2 text-sm text-green-600">
                        <CheckCircle className="w-4 h-4" />
                        Payment successful!
                      </div>
                    )}
                  </div>
                )}

                {order.paymentStatus === 'succeeded' && (
                  <div className="flex items-center gap-2 text-green-600">
                    <CheckCircle className="w-5 h-5" />
                    <span className="font-medium">Payment Complete</span>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Quick Actions */}
          <Card variant="bordered">
            <CardContent className="p-6">
              <h2 className="font-semibold text-gray-900 mb-4">Quick Actions</h2>
              <div className="space-y-2">
                <Link
                  href={`/admin/customers/${order.user.id}`}
                  className="block w-full"
                >
                  <Button variant="outline" className="w-full justify-start">
                    <User className="w-4 h-4 mr-2" />
                    View Customer Profile
                  </Button>
                </Link>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Refund confirmation modal */}
      <Modal
        isOpen={refundModalOpen}
        onClose={() => {
          if (refunding) return
          setRefundModalOpen(false)
          setRefundError(null)
        }}
        title={order.status === 'cancelled' || order.status === 'completed' ? 'Refund Order' : 'Cancel Order'}
      >
        <div className="space-y-4">
          <p className="text-sm text-gray-700">
            {order.status === 'cancelled'
              ? <>This order was cancelled but never refunded. How much should go back to the customer&rsquo;s card?</>
              : order.status === 'completed'
                ? <>How much should go back to the customer&rsquo;s card? Refunding also marks the order cancelled.</>
                : <>Cancel order {order.orderNumber}. The customer paid <span className="font-semibold">${Number(order.total).toFixed(2)}</span>. Do you want to refund it?</>}
          </p>

          <fieldset className="space-y-2" disabled={refunding}>
            <legend className="sr-only">Refund</legend>
            <label className="flex items-center gap-2 text-sm text-gray-800">
              <input
                type="radio"
                name="refund-mode"
                checked={refundMode === 'full'}
                onChange={() => setRefundMode('full')}
              />
              Full refund (${Number(order.total).toFixed(2)})
            </label>
            <label className="flex items-center gap-2 text-sm text-gray-800">
              <input
                type="radio"
                name="refund-mode"
                checked={refundMode === 'partial'}
                onChange={() => setRefundMode('partial')}
              />
              Partial refund
              {refundMode === 'partial' && (
                <span className="flex items-center gap-1">
                  <span className="text-gray-500">$</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0.01"
                    step="0.01"
                    max={Number(order.total).toFixed(2)}
                    value={refundAmount}
                    onChange={(e) => setRefundAmount(e.target.value)}
                    placeholder="0.00"
                    aria-label="Refund amount"
                    className="w-28 border border-gray-200 rounded-lg px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-pink-500"
                    autoFocus
                  />
                </span>
              )}
            </label>
            {order.status !== 'cancelled' && order.status !== 'completed' && (
              <label className="flex items-center gap-2 text-sm text-gray-800">
                <input
                  type="radio"
                  name="refund-mode"
                  checked={refundMode === 'none'}
                  onChange={() => setRefundMode('none')}
                />
                No refund, keep the payment
              </label>
            )}
          </fieldset>

          {refundMode !== 'none' && (
            <p className="text-xs text-gray-500">
              Refunds take 5&ndash;10 business days to reach the card. The order is marked cancelled.
            </p>
          )}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Reason{' '}
              <span className="text-gray-400 font-normal">
                {refundMode === 'none' ? '(optional, internal note)' : "(optional, shown in the customer's refund email)"}
              </span>
            </label>
            <textarea
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value.slice(0, 500))}
              rows={3}
              maxLength={500}
              placeholder="e.g. Duplicate order, customer request"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-pink-500 focus:border-transparent"
              disabled={refunding}
            />
            <p className="text-xs text-gray-400 mt-1 text-right">{refundReason.length}/500</p>
          </div>

          {refundError && (
            <div className="flex items-start gap-2 text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>{refundError}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              variant="outline"
              onClick={() => {
                setRefundModalOpen(false)
                setRefundError(null)
              }}
              disabled={refunding}
            >
              Back
            </Button>
            <Button
              onClick={handleRefundOrder}
              disabled={
                refunding ||
                (refundMode === 'partial' && !(Number(refundAmount) > 0))
              }
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {refunding ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  {refundMode === 'none' ? 'Cancelling...' : 'Refunding...'}
                </>
              ) : refundMode === 'none' ? (
                <>Cancel without refund</>
              ) : (
                <>
                  <RotateCcw className="w-4 h-4 mr-2" />
                  Refund $
                  {(refundMode === 'partial'
                    ? Number(refundAmount) > 0
                      ? Number(refundAmount)
                      : 0
                    : Number(order.total)
                  ).toFixed(2)}
                </>
              )}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Change Install Date modal */}
      <Modal
        isOpen={rescheduleModalOpen}
        onClose={() => {
          if (rescheduling) return
          setRescheduleModalOpen(false)
          setRescheduleError(null)
        }}
        title="Change Install Date"
      >
        <div className="space-y-4">
          <p className="text-sm text-gray-700">
            Pick a new install date for order {order.orderNumber}. This only updates the schedule —
            items and pricing don&rsquo;t change, and it works even if this order is already invoiced.
          </p>
          <DateInput
            label="New date"
            value={rescheduleDate}
            onChange={(val) => {
              const reason = val ? closedDayReason(val) : null
              if (reason) {
                setRescheduleError(reason)
                return
              }
              setRescheduleError(null)
              setRescheduleDate(val)
            }}
            min={toDateStr(getNextAvailableDate())}
            disabledDate={isClosedDay}
            clearable={false}
            disabled={rescheduling}
            placeholder="Select install date"
            helperText="We're closed Saturdays, Sundays, and holidays."
          />
          {rescheduleError && (
            <div className="flex items-start gap-2 text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>{rescheduleError}</span>
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              variant="outline"
              onClick={() => {
                setRescheduleModalOpen(false)
                setRescheduleError(null)
              }}
              disabled={rescheduling}
            >
              Cancel
            </Button>
            <Button onClick={handleReschedule} disabled={rescheduling || !rescheduleDate}>
              {rescheduling ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Saving...
                </>
              ) : (
                <>
                  <CalendarClock className="w-4 h-4 mr-2" />
                  Save New Date
                </>
              )}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

// ============================================
// PostRentalCard — admin visibility for the post-rental schedule on this
// order. Status badge + next-charge preview + history table + retry button
// (failed rows only) + per-order opt-in toggle. Pure presentational; all
// state and handlers live in the parent.
// ============================================

const statusBadgeVariant: Record<
  PostRentalView['status'],
  'success' | 'info' | 'neutral' | 'warning' | 'error'
> = {
  active: 'success',
  grandfathered: 'neutral',
  stopped: 'info',
  disabled: 'warning',
  exempt: 'info',
  never_eligible: 'neutral',
}

const statusLabel: Record<PostRentalView['status'], string> = {
  active: 'Active',
  grandfathered: 'Grandfathered',
  stopped: 'Stopped (pickup)',
  disabled: 'Disabled (own post)',
  exempt: 'Exempt',
  never_eligible: 'Not eligible',
}

const chargeTypeLabel: Record<string, string> = {
  six_month: '6-month anchor',
  nine_month: '9-month anchor',
  monthly: 'Monthly',
}

const chargeStatusVariant: Record<string, 'success' | 'info' | 'warning' | 'error' | 'neutral'> = {
  scheduled: 'info',
  attempting: 'warning',
  succeeded: 'success',
  failed: 'error',
  skipped: 'neutral',
  pending_invoice: 'info',
}

// Plain words for a charge row. An invoice account's rental is never charged
// to a card: it is queued for, then billed on, their next invoice.
function chargeStatusLabel(row: PostRentalChargeRow): string {
  if (row.status === 'pending_invoice') {
    return row.invoiceNumber ? `On invoice ${row.invoiceNumber}` : 'Queued for next invoice'
  }
  if (row.status === 'succeeded' && row.invoiceNumber) return `Paid on invoice ${row.invoiceNumber}`
  return row.status
}

function formatPRDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

function formatPRDateTime(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function formatPRMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

function PostRentalCard(props: {
  view: PostRentalView
  banner: string | null
  error: string | null
  retryingChargeId: string | null
  overrideSaving: boolean
  disableSaving: boolean
  onDismissBanner: () => void
  onDismissError: () => void
  onRetry: (chargeId: string) => void
  onToggleOverride: (nextEnabled: boolean) => void
  onToggleDisable: (nextDisabled: boolean) => void
}) {
  const {
    view,
    banner,
    error,
    retryingChargeId,
    overrideSaving,
    disableSaving,
    onDismissBanner,
    onDismissError,
    onRetry,
    onToggleOverride,
    onToggleDisable,
  } = props

  return (
    <Card variant="bordered">
      <CardContent className="p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-gray-900 flex items-center gap-2">
            <Clock className="w-5 h-5 text-gray-400" />
            Post-Rental Billing
          </h2>
          <Badge variant={statusBadgeVariant[view.status]}>{statusLabel[view.status]}</Badge>
        </div>

        {banner && (
          <div className="mb-4 flex items-start justify-between gap-3 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
            <div className="flex items-start gap-2 text-sm text-green-800">
              <CheckCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>{banner}</span>
            </div>
            <button onClick={onDismissBanner} className="text-green-700 text-xs font-medium">
              Dismiss
            </button>
          </div>
        )}
        {error && (
          <div className="mb-4 flex items-start justify-between gap-3 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            <div className="flex items-start gap-2 text-sm text-red-700">
              <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>{error}</span>
            </div>
            <button onClick={onDismissError} className="text-red-700 text-xs font-medium">
              Dismiss
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4 text-sm">
          <div>
            <p className="text-gray-500">Clock started</p>
            <p className="font-medium text-gray-900">{formatPRDate(view.installedAt)}</p>
          </div>
          {view.stoppedAt && (
            <div>
              <p className="text-gray-500">Stopped at</p>
              <p className="font-medium text-gray-900">{formatPRDate(view.stoppedAt)}</p>
            </div>
          )}
          {view.reason && (
            <div className="md:col-span-2">
              <p className="text-gray-500">Reason</p>
              <p className="text-gray-700">{view.reason}</p>
              {/* Straight to the account whose switch decides it — on an
                  order a brokerage placed for an agent, that's the
                  brokerage, not the customer linked at the top. */}
              {view.status === 'exempt' && view.payerId && (
                <Link href={`/admin/customers/${view.payerId}`} className="text-pink-600 hover:underline text-xs">
                  {view.payerName ? `Open ${view.payerName}’s customer page →` : 'Open their customer page →'}
                </Link>
              )}
            </div>
          )}
        </div>

        {view.status === 'active' && (
          <div className="mb-4 p-3 bg-pink-50 border border-pink-200 rounded-lg">
            {view.nextCharge ? (
              <p className="text-sm text-gray-800">
                <span className="font-semibold">Next charge:</span>{' '}
                {formatPRMoney(view.nextCharge.amountCents)} on{' '}
                {formatPRDate(view.nextCharge.dueDate)}{' '}
                <span className="text-gray-500">
                  ({chargeTypeLabel[view.nextCharge.chargeType] || view.nextCharge.chargeType})
                </span>
              </p>
            ) : (
              <p className="text-sm text-gray-600">No upcoming charges scheduled.</p>
            )}
          </div>
        )}

        {view.status !== 'exempt' && (
          <div className="mb-4 flex items-center justify-between p-3 bg-gray-50 border border-gray-200 rounded-lg">
            <div className="text-sm">
              <p className="font-medium text-gray-900">
                Disable post-rental billing (customer-owned post)
              </p>
              <p className="text-gray-500 text-xs mt-0.5">
                Turn on when the agent supplied their own post — PPI charges no
                recurring rental for this order. Overrides the opt-in below.
              </p>
            </div>
            <label className="inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={view.status === 'disabled'}
                disabled={disableSaving}
                onChange={(e) => onToggleDisable(e.target.checked)}
                className="sr-only peer"
              />
              <div
                className={`relative w-11 h-6 bg-gray-300 rounded-full peer peer-checked:bg-pink-600 transition-colors ${disableSaving ? 'opacity-50' : ''}`}
              >
                <div
                  className={`absolute top-0.5 left-0.5 h-5 w-5 bg-white rounded-full transition-transform ${view.status === 'disabled' ? 'translate-x-5' : ''}`}
                />
              </div>
            </label>
          </div>
        )}

        {(view.status === 'grandfathered' || view.override) && (
          <div className="mb-4 flex items-center justify-between p-3 bg-gray-50 border border-gray-200 rounded-lg">
            <div className="text-sm">
              <p className="font-medium text-gray-900">
                Enable post-rental billing for this order
              </p>
              <p className="text-gray-500 text-xs mt-0.5">
                Per-order opt-in for grandfathered orders. Use for relationship customers
                negotiated onto the new schedule.
              </p>
            </div>
            <label className="inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={view.override}
                disabled={overrideSaving}
                onChange={(e) => onToggleOverride(e.target.checked)}
                className="sr-only peer"
              />
              <div
                className={`relative w-11 h-6 bg-gray-300 rounded-full peer peer-checked:bg-pink-600 transition-colors ${overrideSaving ? 'opacity-50' : ''}`}
              >
                <div
                  className={`absolute top-0.5 left-0.5 h-5 w-5 bg-white rounded-full transition-transform ${view.override ? 'translate-x-5' : ''}`}
                />
              </div>
            </label>
          </div>
        )}

        <div>
          <p className="text-sm font-medium text-gray-900 mb-2">Charge history</p>
          {view.history.length === 0 ? (
            <p className="text-sm text-gray-500 italic">No charges yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-gray-500 border-b border-gray-200">
                    <th className="py-2 pr-3 font-medium">Period</th>
                    <th className="py-2 pr-3 font-medium">Type</th>
                    <th className="py-2 pr-3 font-medium">Amount</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 pr-3 font-medium">Attempted</th>
                    <th className="py-2 pr-3 font-medium">Succeeded</th>
                    <th className="py-2 pr-3 font-medium">Stripe</th>
                    <th className="py-2 font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {view.history.map((row) => (
                    <tr key={row.id} className="border-b border-gray-100 last:border-0">
                      <td className="py-2 pr-3 text-gray-700 whitespace-nowrap">
                        {formatPRDate(row.periodStart)} – {formatPRDate(row.periodEnd)}
                      </td>
                      <td className="py-2 pr-3 text-gray-600">
                        {chargeTypeLabel[row.chargeType] || row.chargeType}
                      </td>
                      <td className="py-2 pr-3 text-gray-900 font-medium">
                        {formatPRMoney(row.amountCents)}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge variant={chargeStatusVariant[row.status] || 'neutral'}>
                          {chargeStatusLabel(row)}
                        </Badge>
                        {row.status === 'failed' && row.failureMessage && (
                          <p className="text-red-600 text-xs mt-1">
                            {row.failureCode ? `[${row.failureCode}] ` : ''}
                            {row.failureMessage}
                          </p>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-gray-600 whitespace-nowrap">
                        {formatPRDateTime(row.attemptedAt)}
                        {row.attemptCount > 1 && (
                          <span className="text-gray-400"> ({row.attemptCount}x)</span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-gray-600 whitespace-nowrap">
                        {formatPRDateTime(row.succeededAt)}
                      </td>
                      <td className="py-2 pr-3">
                        {row.invoiceId ? (
                          <Link
                            href={`/dashboard/invoices/${row.invoiceId}`}
                            target="_blank"
                            className="text-pink-600 hover:underline"
                          >
                            {row.invoiceNumber ?? 'Invoice'}
                          </Link>
                        ) : row.stripePaymentIntentId ? (
                          <a
                            href={`https://dashboard.stripe.com/payments/${row.stripePaymentIntentId}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-pink-600 hover:underline inline-flex items-center gap-1"
                          >
                            <span className="font-mono">
                              {row.stripePaymentIntentId.slice(0, 12)}…
                            </span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>
                      <td className="py-2">
                        {row.status === 'failed' ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={retryingChargeId === row.id}
                            onClick={() => onRetry(row.id)}
                          >
                            {retryingChargeId === row.id ? (
                              <>
                                <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                                Retrying
                              </>
                            ) : (
                              <>
                                <RotateCcw className="w-3 h-3 mr-1" />
                                Retry
                              </>
                            )}
                          </Button>
                        ) : (
                          <span className="text-gray-300">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
