import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getCurrentUser } from '@/lib/auth-utils'
import { keepsLockedServiceAreaFee, keepsUnsplitServiceAreaFee } from '@/lib/orders/service-area-lock'
import { keepsLegacyOwnPostTax } from '@/lib/orders/pricing'
import { payerIdOf } from '@/lib/orders/effective-payer'
import { isSettableOrderStatus, orderStatusErrorResponse, setOrderStatus } from '@/lib/orders/set-order-status'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getCurrentUser()

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id } = await params

    // Admins can read any order; everyone else is scoped to orders they own
    // or orders they placed on behalf of someone (team_admin acting for an agent).
    const where =
      user.role === 'admin'
        ? { id }
        : {
            id,
            OR: [{ userId: user.id }, { placedByUserId: user.id }],
          }

    const order = await prisma.order.findFirst({
      where,
      include: {
        orderItems: true,
        postType: true,
        // Wider select so the edit-page hydration can populate the new
        // promo_discount_type + promo_discount_value fields on OrderFormData.
        // Without this, the review-step's live-recompute path can't fire in
        // edit mode and the displayed discount stays frozen at the order's
        // original-placement value while the server recomputes against the
        // new subtotal — silent display vs. saved-total drift.
        promoCode: { select: { code: true, id: true, isActive: true, discountType: true, discountValue: true } },
      },
    })

    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    }

    // The WALLET's team perks, for the edit screens. They used to read
    // /api/teams, which answers for whoever is logged in — so an admin editing
    // a broker's order saw the admin's (empty) perks and previewed prices the
    // server wouldn't charge. The edit route resolves the same payer.
    const payer = await prisma.user.findUnique({
      where: { id: payerIdOf(order) },
      select: {
        freeLockboxInstall: true,
        // Picks the out-of-area consent wording on the edit screen (pickup
        // half added to the invoice vs charged to the card). Whether the fee
        // splits at all is keepsUnsplitServiceAreaFee below, from the order.
        invoiceBilling: true,
        // For the shared keep-the-locked-fee rule below.
        isServiceAreaExempt: true,
        team: { select: { freeLockboxInstall: true, pickupFeeWaived: true } },
      },
    })

    const orderResponse = {
      ...order,
      payerPerks: {
        freeLockboxInstall: !!(payer?.freeLockboxInstall || payer?.team?.freeLockboxInstall),
        pickupFeeWaived: !!payer?.team?.pickupFeeWaived,
        invoiceBilling: !!payer?.invoiceBilling,
      },
      // Whether an address edit keeps this order's locked out-of-area fee rather
      // than re-pricing it — the SAME rule the edit route applies, so the edit
      // screen previews what gets saved. See lib/orders/service-area-lock.ts.
      keepsLockedServiceAreaFee: keepsLockedServiceAreaFee(order, payer),
      // Whether a re-priced fee stays ONE unsplit amount — an invoice-account
      // order placed before those split too. Same rule as the edit route.
      keepsUnsplitServiceAreaFee: keepsUnsplitServiceAreaFee(order),
      // Whether a pre-2026-12-30 taxed "My Own Post" order stays taxed on edit
      // — same rule as PATCH /api/orders/[id]/edit so ReviewStep previews exact math.
      keepsLegacyOwnPostTax: keepsLegacyOwnPostTax(order),
      paid_at: order.paidAt ? order.paidAt.toISOString() : null,
      scheduled_date: order.scheduledDate ? order.scheduledDate.toISOString() : null,
      refund_id: order.refundId ?? null,
      refund_initiated_at: order.refundInitiatedAt ? order.refundInitiatedAt.toISOString() : null,
      refunded_at: order.refundedAt ? order.refundedAt.toISOString() : null,
      refunded_amount: order.refundedAmount !== null && order.refundedAmount !== undefined ? Number(order.refundedAmount) : null,
      cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    }

    return NextResponse.json({ order: orderResponse })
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

    // Only admins can update order status
    if (user.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const { id } = await params
    const body = await request.json()
    const { status } = body

    if (!status) {
      return NextResponse.json({ error: 'Status is required' }, { status: 400 })
    }

    // Cancelling goes through the order page's Cancel Order / Refund Order
    // flows, never a bare status flip — see app/api/admin/orders/[id] PUT.
    if (status === 'cancelled') {
      return NextResponse.json(
        { error: 'Use Cancel Order or Refund Order on the order page to cancel an order.', code: 'USE_CANCEL_FLOW' },
        { status: 400 }
      )
    }

    if (!isSettableOrderStatus(status)) {
      return NextResponse.json({ error: 'Invalid status' }, { status: 400 })
    }

    const order = await setOrderStatus(id, status, { chargeOnCompletion: true })

    return NextResponse.json({ order })
  } catch (error) {
    const known = orderStatusErrorResponse(error)
    if (known) return NextResponse.json(known.body, { status: known.status })
    console.error('Error updating order:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
