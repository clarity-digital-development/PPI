'use client'

import { useEffect, useState } from 'react'
import { useParams } from 'next/navigation'
import Link from 'next/link'
import { Header } from '@/components/dashboard'
import { Card, CardContent, Button } from '@/components/ui'
import { ArrowLeft, AlertCircle } from 'lucide-react'
import { OrderWizard } from '@/components/order-flow'
import type { OrderFormData } from '@/components/order-flow'
import type { OrderWizardProps } from '@/components/order-flow/order-wizard'
import { lockedFlatBase } from '@/lib/orders/pricing'
import {
  orderToFormData,
  augmentInventoryWithOrder,
  editFeeOverrides,
  type OrderLike,
  type WizardInventory,
} from '@/lib/orders/order-to-formdata'

export default function EditOrderPage() {
  const params = useParams()
  const orderId = params.id as string

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [formData, setFormData] = useState<OrderFormData | null>(null)
  const [inventory, setInventory] = useState<WizardInventory | undefined>()
  const [editMeta, setEditMeta] = useState<NonNullable<OrderWizardProps['editMeta']> | null>(null)
  // The PAYER's invoice billing — words the out-of-area agreement for the
  // invoice. Whether the fee is split or whole is editMeta.keepsUnsplitFee.
  const [invoiceBilling, setInvoiceBilling] = useState(false)
  // Owned-lockbox install and sign-pickup fees for this edit: what the order
  // was placed at, else the PAYER's perks (e.g. Semonin). See editFeeOverrides.
  const [fees, setFees] = useState<{ pickupFee?: number; lockboxInstallFee?: number }>({})
  // Pass into <OrderWizard> so ReviewStep clamps display to FLAT_FEE_BASE —
  // without this, flat-fee broker self-edits show a per-item recomputed total
  // and a phantom $50 OOA line. Server still clamps correctly on save either way.
  const [flatFee, setFlatFee] = useState(false)

  useEffect(() => {
    async function fetchData() {
      try {
        // Fetch order + teams first so we know which agent (if any) this order
        // was placed for — that decides whether to scope inventory by member_id.
        // Without this scope, a Semonin-style team_admin editing an order would
        // see their ENTIRE team pool (all 80+ agents' riders/signs) instead of
        // just the agent the order was placed for — same class of bug Ryan
        // flagged for cart-rows in place-order/page.tsx:259-263.
        const [orderRes, teamsRes] = await Promise.all([
          fetch(`/api/orders/${orderId}`),
          fetch('/api/teams'), // 403 for non-team accounts — handled below
        ])

        if (!orderRes.ok) {
          throw new Error(orderRes.status === 404 ? 'Order not found' : 'Failed to load order')
        }

        const orderData = await orderRes.json()
        const order = orderData.order as OrderLike & {
          id: string
          orderNumber: string
          status: string
          total: number | string
          subtotal: number | string
          placedForAgentName?: string | null
          flatFeeApplied?: boolean
          payerPerks?: { freeLockboxInstall?: boolean; pickupFeeWaived?: boolean; invoiceBilling?: boolean }
          flatFeeBase?: number | string | null
          serviceAreaSurchargeCents?: number | null
          propertyAddress?: string
          propertyCity?: string
          propertyState?: string
          propertyZip?: string
          keepsLockedServiceAreaFee?: boolean
          keepsUnsplitServiceAreaFee?: boolean
          keepsLegacyOwnPostTax?: boolean
        }

        // Set flatFee BEFORE setFormData so first paint already has the flat-fee
        // branch — avoids a flash of the per-item total.
        setFlatFee(!!order.flatFeeApplied)
        setFees(editFeeOverrides(order, order.payerPerks))
        setInvoiceBilling(!!order.payerPerks?.invoiceBilling)

        if (order.status === 'completed' || order.status === 'cancelled') {
          throw new Error('This order can no longer be edited')
        }

        // Resolve the agent (if any) to scope inventory by. The Order schema
        // only stores the agent's NAME (placedForAgentName, free text — no
        // placedForMemberId column), so we match by name on the team roster.
        // Falls back to unscoped if no match — including renames, removed
        // members, or solo customers without a team.
        let memberIdScope: string | null = null
        let teamsData: { members?: Array<{ id: string; name: string }> } | null = null
        if (teamsRes.ok) {
          teamsData = await teamsRes.json()
          const targetName = (order.placedForAgentName || '').trim().toLowerCase()
          if (targetName && Array.isArray(teamsData?.members)) {
            const match = teamsData.members.find((m) => m.name.trim().toLowerCase() === targetName)
            if (match) memberIdScope = match.id
          }
        }

        // unassigned=1 on the unscoped read, as the order page does: a
        // team_admin editing her OWN order must not be offered the items she
        // has handed to her agents as if they were hers. Honoured for
        // team_admins only, so it's a no-op for everyone else.
        // cart_row=order-edit matches no cart row, so nothing reserved in the
        // cart is offered here: the edit would take it out of storage and that
        // cart's checkout would then fail. The order's own items come back via
        // augmentInventoryWithOrder, so the edit loses nothing.
        const inventoryUrl = memberIdScope
          ? `/api/inventory?member_id=${encodeURIComponent(memberIdScope)}&cart_row=order-edit`
          : '/api/inventory?unassigned=1&cart_row=order-edit'
        const inventoryRes = await fetch(inventoryUrl)
        const rawInventory: WizardInventory | undefined = inventoryRes.ok
          ? await inventoryRes.json()
          : undefined

        // Merge the items already on THIS order back into the inventory lists
        // (they're out of storage, so the inventory API wouldn't return them)
        // so the wizard can show them as the current selection.
        setInventory(augmentInventoryWithOrder(rawInventory, order))
        setFormData(orderToFormData(order))
        setEditMeta({
          orderNumber: order.orderNumber,
          originalTotal: Number(order.total),
          // The locked flat RATE — stored on the order, since the subtotal
          // now also carries the out-of-area fee (see lockedFlatBase).
          flatFeeBase: order.flatFeeApplied ? lockedFlatBase(order) : undefined,
          flatFeeFuel: order.flatFeeApplied ? Number(order.fuelSurcharge) : undefined,
          // What the edit route will keep unless the address changes.
          lockedServiceAreaFee: (order.serviceAreaSurchargeCents ?? 0) / 100,
          originalAddress: {
            street: order.propertyAddress ?? '',
            city: order.propertyCity ?? '',
            state: order.propertyState ?? '',
            zip: order.propertyZip ?? '',
          },
          keepsLockedFee: !!order.keepsLockedServiceAreaFee,
          // Same rule the edit route applies to split vs whole.
          keepsUnsplitFee: !!order.keepsUnsplitServiceAreaFee,
          // Same rule the edit route applies to legacy taxed "My Own Post" orders.
          keepsLegacyOwnPostTax: !!order.keepsLegacyOwnPostTax,
        })
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load order')
      } finally {
        setLoading(false)
      }
    }

    fetchData()
  }, [orderId])

  if (loading) {
    return (
      <div>
        <Header title="Edit Order" />
        <div className="flex items-center justify-center py-12">
          <div className="w-8 h-8 border-4 border-pink-500 border-t-transparent rounded-full animate-spin" />
        </div>
      </div>
    )
  }

  if (error || !formData) {
    return (
      <div>
        <Header title="Edit Order" />
        <div className="p-6">
          <Card variant="bordered">
            <CardContent className="p-8 text-center">
              <AlertCircle className="w-12 h-12 text-gray-400 mx-auto mb-4" />
              <p className="text-gray-600 mb-4">{error || 'Order not found'}</p>
              <Link href="/dashboard/order-history">
                <Button>
                  <ArrowLeft className="w-4 h-4 mr-2" />
                  Back to Order History
                </Button>
              </Link>
            </CardContent>
          </Card>
        </div>
      </div>
    )
  }

  return (
    <div>
      <Header title={`Edit Order${editMeta ? ` ${editMeta.orderNumber}` : ''}`} />

      <div className="p-6">
        <Link
          href={`/dashboard/orders/${orderId}`}
          className="inline-flex items-center text-sm text-gray-600 hover:text-gray-900 mb-6"
        >
          <ArrowLeft className="w-4 h-4 mr-1" />
          Back to Order Details
        </Link>

        <div className="mb-6 p-4 bg-pink-50 border border-pink-200 rounded-xl">
          <p className="text-sm text-pink-900">
            Step through any page to make corrections — property, post, sign, riders,
            second post, lockbox, brochure box, or scheduling. Use the numbered steps
            above to jump straight to a section. Save your changes on the final step.
          </p>
          <p className="text-sm text-pink-900 mt-2">
            <strong>Heads up:</strong> if your edit changes the total, the difference is
            charged to your card on file when you save — you&apos;ll get a receipt by email
            with the new total. Invoice-billing accounts have the difference folded into
            the next invoice instead. Refunds (lower total) are processed manually by Pink
            Posts — we&apos;ll reach out.
          </p>
        </div>

        <OrderWizard
          mode="edit"
          orderId={orderId}
          initialFormData={formData}
          inventory={inventory}
          editMeta={editMeta ?? undefined}
          lockboxInstallFee={fees.lockboxInstallFee}
          pickupFee={fees.pickupFee}
          flatFee={flatFee}
          invoiceBilling={invoiceBilling}
        />
      </div>
    </div>
  )
}
