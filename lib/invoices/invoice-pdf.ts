/**
 * Customer-facing invoice PDF.
 *
 * Used both client-side (download button on /dashboard/invoices/[id]) and
 * server-side (Resend email attachment). The shape of `InvoiceDetail` matches
 * the response of /api/invoices/[id] exactly so the same object can flow
 * straight from the API into either renderer.
 *
 * Brand palette is duplicated as raw RGB triplets because jspdf doesn't read
 * CSS variables — same approach as [lib/orders/order-history-pdf.ts].
 */
import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'

const PINK = { r: 232, g: 74, b: 122 } // #E84A7A — primary brand
const SOFT_PINK = { r: 255, g: 240, b: 243 } // #FFF0F3 — header band + zebra
const INK = { r: 51, g: 51, b: 51 } // #333 — body text
const MUTED = { r: 119, g: 119, b: 119 } // #777 — labels

export interface InvoiceItem {
  description: string
  quantity: number
  unit_price: number
  total_price: number
}

export interface InvoiceOrder {
  id: string
  order_number: string
  created_at: string
  property_address: string
  property_city: string
  property_state: string
  property_zip: string
  subtotal: number
  tax?: number
  total: number
  // CR4: flat-fee orders bill a single line ($60 base; fuel + tax show in the
  // invoice Total) instead of the real à-la-carte items.
  flat_fee_applied: boolean
  // The flat RATE a flat-fee order was placed at (Order.flatFeeBase; null on
  // orders that predate the column, whose subtotal IS the rate). A flat order
  // renders as the rate plus, separately, the out-of-area fee riding on top
  // (Ryan, 2026-09-27) — fee = subtotal − rate. Deliberately NOT read from
  // serviceAreaSurchargeCents: an address edit on an invoiced order rewrites
  // that column but leaves subtotal frozen, which re-rendered an invoice the
  // customer already had with different (even negative) lines. subtotal and
  // this are both fixed once invoiced, so a sent invoice always reads the same.
  flat_fee_base: number | null
  placed_for_agent_name: string | null
  items: InvoiceItem[]
}

export interface InvoiceServiceRequest {
  id: string
  type: string
  description: string | null
  completed_at: string | null
  created_at: string
  property_address: string | null
  property_city: string | null
  property_state: string | null
  property_zip: string | null
  amount: number
}

// The pickup half of an order's out-of-area fee, billed on the invoice for the
// month the sign came down (Ryan, 2026-09-28). Its order usually sits on an
// EARLIER invoice, so it is its own line, not part of an InvoiceOrder.
export interface InvoicePickup {
  order_id: string
  order_number: string
  property_address: string
  property_city: string
  property_state: string
  property_zip: string
  placed_for_agent_name: string | null
  removal_date: string | null
  amount: number
}

// One period of post rental for an invoice account (Ryan, 2026-09-28) — never
// charged to their card, billed here instead. Its order sits on an earlier
// invoice, so like a pickup it is its own line.
export interface InvoiceRental {
  charge_id: string
  order_id: string
  order_number: string
  property_address: string
  property_city: string
  property_state: string
  property_zip: string
  placed_for_agent_name: string | null
  period_start: string
  period_end: string
  amount: number
}

export interface InvoiceDetail {
  id: string
  invoice_number: string
  status: 'sent' | 'paid' | 'void'
  range_start: string
  range_end: string
  subtotal: number
  // Split of `subtotal` — orders are the taxable base (each order's tax was
  // computed at order time and rolls up via `tax_total`); service trips bill at
  // a flat amount with no tax field (standalone labor sans post rental isn't
  // sales-taxable in KY per Ryan 2026-06-28). Showing the split makes the math
  // legible to brokers (otherwise the displayed Sales Tax line looks too low
  // versus subtotal × 6%). Out-of-area pickups are the same kind of line —
  // untaxed, no fuel — and sit in the subtotal too, so the broker discount
  // covers them exactly as it covers the install half inside the order. Post
  // rental lines are the same again (no tax on a card rental charge either).
  // Always: orders_subtotal + service_requests_subtotal + pickups_subtotal
  // + rentals_subtotal === subtotal.
  orders_subtotal: number
  service_requests_subtotal: number
  pickups_subtotal: number
  rentals_subtotal: number
  // Post-invoice edit adjustments swept onto THIS invoice (snapshot taken at
  // bundle time; the per-order source column is zeroed by the sweep). Amounts
  // can be negative — an order edited cheaper after its invoice went out.
  adjustments?: Array<{ order_id: string; order_number: string; property: string; amount_cents: number }>
  total: number
  // Aggregated across the bundled orders so the totals box can explain the
  // gap between Subtotal and Total (fuel + tax + fees), instead of an
  // unexplained jump. Service-request amounts sit inside subtotal already.
  fuel_total: number
  tax_total: number
  expedite_total: number
  no_post_total: number
  discount_total: number
  // Broker discount — a flat percentage off this invoice's subtotal, snapshot
  // at bundle time. Distinct from discount_total, which is the sum of promo
  // codes applied to the individual orders.
  broker_discount_percent: number | null
  broker_discount_amount: number | null
  sent_at: string | null
  paid_at: string | null
  customer: {
    id: string
    name: string
    email: string
    company: string | null
  }
  orders: InvoiceOrder[]
  service_requests: InvoiceServiceRequest[]
  pickups: InvoicePickup[]
  rentals: InvoiceRental[]
  // 50/50 split invoice (Ryan, 2026-11-09): each party's share and whether
  // it's paid. Absent/empty for ordinary invoices.
  split_shares?: Array<{ half: string; payer_name: string; amount: number; status: 'pending' | 'paid' | 'refunded'; paid_at: string | null }>
}

function fmtCurrency(n: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n)
}

/** "15" not "15.00", but "12.5" survives — the rate is a Decimal(5,2). */
function fmtPercent(n: number): string {
  return String(Number(n.toFixed(2)))
}

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(iso))
}

/** "Apr 7" — the Date column already carries the year; the Item column is 100pt. */
function fmtMonthDay(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(iso))
}

function formatAddress(addr: string | null, city: string | null, state: string | null, zip: string | null): string {
  const parts = [addr, [city, state].filter(Boolean).join(', '), zip].filter(Boolean)
  return parts.join(' ').trim() || '—'
}

function srTypeLabel(t: string): string {
  switch (t) {
    case 'service': return 'Service trip'
    case 'removal': return 'Removal'
    case 'repair': return 'Repair'
    case 'replacement': return 'Replacement'
    default: return t
  }
}

/**
 * Build the jsPDF document in memory. Caller decides whether to .save() it
 * (browser download) or .output('arraybuffer') it (Resend attachment).
 */
export function buildInvoicePdfDoc(invoice: InvoiceDetail): jsPDF {
  const doc = new jsPDF({ unit: 'pt', format: 'letter' })
  const pageWidth = doc.internal.pageSize.getWidth()
  const pageHeight = doc.internal.pageSize.getHeight()
  const margin = 40

  // --- Header band ---
  doc.setFillColor(SOFT_PINK.r, SOFT_PINK.g, SOFT_PINK.b)
  doc.rect(0, 0, pageWidth, 90, 'F')
  doc.setTextColor(PINK.r, PINK.g, PINK.b)
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(20)
  doc.text('Pink Posts Installations', margin, 38)
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(11)
  doc.setTextColor(INK.r, INK.g, INK.b)
  doc.text('Invoice', margin, 58)
  doc.setFontSize(10)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  doc.text(invoice.invoice_number, margin, 74)

  // --- Right-side totals ---
  doc.setFontSize(9)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  doc.text('TOTAL DUE', pageWidth - margin, 38, { align: 'right' })
  doc.setFontSize(22)
  doc.setTextColor(PINK.r, PINK.g, PINK.b)
  doc.setFont('helvetica', 'bold')
  doc.text(fmtCurrency(invoice.total), pageWidth - margin, 60, { align: 'right' })
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(9)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  // Read defensively: the dashboard page hands this function the raw
  // /api/invoices/[id] response, which a stale tab may have fetched before
  // out-of-area pickups existed.
  const pickups = invoice.pickups ?? []
  const pickupsSubtotal = invoice.pickups_subtotal ?? 0
  const rentals = invoice.rentals ?? []
  const rentalsSubtotal = invoice.rentals_subtotal ?? 0
  const orderCount = invoice.orders.length
  const srCount = invoice.service_requests.length
  const pickupCount = pickups.length
  const rentalCount = rentals.length
  // Inlined rather than imported from ./ooa-pickups / ./post-rental-lines:
  // those modules pull in Prisma, and this file also ships to the browser.
  const countLine = [
    orderCount ? `${orderCount} order${orderCount === 1 ? '' : 's'}` : null,
    srCount ? `${srCount} service trip${srCount === 1 ? '' : 's'}` : null,
    pickupCount ? `${pickupCount} out-of-area pickup${pickupCount === 1 ? '' : 's'}` : null,
    rentalCount ? `${rentalCount} post rental charge${rentalCount === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(' + ')
  if (countLine) {
    doc.text(countLine, pageWidth - margin, 76, { align: 'right' })
  }

  // --- Bill-to / period / status block ---
  const metaTop = 115
  doc.setFontSize(9)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  doc.text('BILLED TO', margin, metaTop)
  doc.setTextColor(INK.r, INK.g, INK.b)
  doc.setFontSize(11)
  doc.text(invoice.customer.name, margin, metaTop + 14)
  let billRowY = metaTop + 28
  if (invoice.customer.company) {
    doc.setFontSize(10)
    doc.text(invoice.customer.company, margin, billRowY)
    billRowY += 14
  }
  doc.setFontSize(9)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  doc.text(invoice.customer.email, margin, billRowY)

  // Period column
  doc.setFontSize(9)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  doc.text('BILLING PERIOD', margin + 220, metaTop)
  doc.setFontSize(11)
  doc.setTextColor(INK.r, INK.g, INK.b)
  // ASCII-only — jspdf's standard helvetica is Latin-1 and renders the
  // Unicode arrow as "!", so " to " is the safest reliable separator.
  doc.text(`${invoice.range_start.slice(0, 10)}  to  ${invoice.range_end.slice(0, 10)}`, margin + 220, metaTop + 14)
  if (invoice.sent_at) {
    doc.setFontSize(9)
    doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
    doc.text(`Issued ${fmtDate(invoice.sent_at)}`, margin + 220, metaTop + 28)
  }

  // Status pill (right side)
  doc.setFontSize(9)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  doc.text('STATUS', pageWidth - margin, metaTop, { align: 'right' })
  const statusLabel = invoice.status === 'paid' ? 'PAID' : invoice.status === 'void' ? 'VOIDED' : 'OUTSTANDING'
  const statusColor =
    invoice.status === 'paid' ? { r: 34, g: 197, b: 94 } :
    invoice.status === 'void' ? MUTED :
    PINK
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(13)
  doc.setTextColor(statusColor.r, statusColor.g, statusColor.b)
  doc.text(statusLabel, pageWidth - margin, metaTop + 14, { align: 'right' })
  if (invoice.paid_at) {
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(9)
    doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
    doc.text(`Paid ${fmtDate(invoice.paid_at)}`, pageWidth - margin, metaTop + 28, { align: 'right' })
  }

  // --- PAID watermark (diagonal across the body when paid) ---
  if (invoice.status === 'paid') {
    doc.saveGraphicsState()
    // 8% gray-ish via low-alpha green pink mix; jspdf has setGState
    // @ts-ignore - jspdf types lag on GState
    doc.setGState(new (doc as any).GState({ opacity: 0.08 }))
    doc.setTextColor(34, 197, 94)
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(120)
    doc.text('PAID', pageWidth / 2, pageHeight / 2 + 30, { align: 'center', angle: 25 })
    doc.restoreGraphicsState()
    doc.setFont('helvetica', 'normal')
  }

  // --- Build the table rows ---
  // One row per line item — order rows repeat the order # / date / address /
  // agent on each item row (autoTable doesn't merge cells; the visual
  // repetition is fine and makes per-item unit prices first-class). SRs and
  // out-of-area pickups are a single line each.
  type Row = [string, string, string, string, string, string, string, string]
  const rows: Row[] = []

  for (const o of invoice.orders) {
    const addr = formatAddress(o.property_address, o.property_city, o.property_state, o.property_zip)
    const agent = o.placed_for_agent_name || '—'
    if (o.flat_fee_applied) {
      // CR4: the flat rate as one line; the fuel + 6% tax are reflected in the
      // invoice Total below. The out-of-area fee is its own line, not folded
      // into the rate — the two still sum to the order subtotal, so line items
      // keep reconciling to the invoice Subtotal.
      const rate = o.flat_fee_base ?? o.subtotal
      const fee = Math.max(0, Math.round((o.subtotal - rate) * 100) / 100)
      rows.push([o.order_number, fmtDate(o.created_at), addr, agent, 'Flat Installation Fee', '1', fmtCurrency(rate), fmtCurrency(rate)])
      if (fee > 0) {
        rows.push(['', '', '', '', 'Out of Area Service Fee', '1', fmtCurrency(fee), fmtCurrency(fee)])
      }
    } else if (o.items.length === 0) {
      rows.push([o.order_number, fmtDate(o.created_at), addr, agent, '(order)', '', '', fmtCurrency(o.total)])
    } else {
      o.items.forEach((it, idx) => {
        rows.push([
          idx === 0 ? o.order_number : '',
          idx === 0 ? fmtDate(o.created_at) : '',
          idx === 0 ? addr : '',
          idx === 0 ? agent : '',
          it.description,
          String(it.quantity),
          fmtCurrency(it.unit_price),
          fmtCurrency(it.total_price),
        ])
      })
    }
  }

  for (const sr of invoice.service_requests) {
    const addr = formatAddress(sr.property_address, sr.property_city, sr.property_state, sr.property_zip)
    const itemLabel = sr.description ? `${srTypeLabel(sr.type)}: ${sr.description}` : srTypeLabel(sr.type)
    rows.push([
      `SR ${sr.id.slice(-6).toUpperCase()}`,
      fmtDate(sr.completed_at || sr.created_at),
      addr,
      '—',
      itemLabel,
      '1',
      fmtCurrency(sr.amount),
      fmtCurrency(sr.amount),
    ])
  }

  // The pickup half of an out-of-area fee (Ryan, 2026-09-28). Dated by the
  // removal, since that's what triggered the charge; its order usually sits
  // on an earlier invoice. Item text kept short — the column is 100pt.
  for (const p of pickups) {
    rows.push([
      p.order_number,
      fmtDate(p.removal_date),
      formatAddress(p.property_address, p.property_city, p.property_state, p.property_zip),
      p.placed_for_agent_name || '—',
      'Out-of-area pickup',
      '1',
      fmtCurrency(p.amount),
      fmtCurrency(p.amount),
    ])
  }

  // Post rental for an invoice account (Ryan, 2026-09-28): one line per
  // period, dated by the period start, with the period in the item text.
  for (const r of rentals) {
    rows.push([
      r.order_number,
      fmtDate(r.period_start),
      formatAddress(r.property_address, r.property_city, r.property_state, r.property_zip),
      r.placed_for_agent_name || '—',
      `Post rental ${fmtMonthDay(r.period_start)} – ${fmtMonthDay(r.period_end)}`,
      '1',
      fmtCurrency(r.amount),
      fmtCurrency(r.amount),
    ])
  }

  autoTable(doc, {
    startY: metaTop + 70,
    head: [['Order / SR #', 'Date', 'Address', 'Agent', 'Item', 'Qty', 'Unit', 'Total']],
    body: rows,
    margin: { left: margin, right: margin },
    styles: {
      font: 'helvetica',
      fontSize: 8.5,
      cellPadding: 5,
      textColor: [INK.r, INK.g, INK.b],
      lineColor: [230, 230, 230],
      lineWidth: 0.5,
      overflow: 'linebreak',
    },
    headStyles: {
      fillColor: [PINK.r, PINK.g, PINK.b],
      textColor: 255,
      fontStyle: 'bold',
      halign: 'left',
      fontSize: 9,
    },
    alternateRowStyles: {
      fillColor: [SOFT_PINK.r, SOFT_PINK.g, SOFT_PINK.b],
    },
    // Column widths sum to 532pt = letter (612pt) - 2 * 40pt margin. Keep
    // the sum at or below 532 so autoTable doesn't truncate.
    columnStyles: {
      0: { cellWidth: 60 },
      1: { cellWidth: 50 },
      2: { cellWidth: 135 },
      3: { cellWidth: 55 },
      4: { cellWidth: 100 },
      5: { cellWidth: 28, halign: 'center' },
      6: { cellWidth: 50, halign: 'right' },
      7: { cellWidth: 54, halign: 'right' },
    },
    didDrawPage: (data) => {
      // Footer: generated-at stamp + page number.
      doc.setFont('helvetica', 'normal')
      doc.setFontSize(8)
      doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
      doc.text('Questions? contact@pinkposts.com', pageWidth / 2, pageHeight - 20, { align: 'center' })
      doc.text(
        `Page ${data.pageNumber}`,
        pageWidth - margin,
        pageHeight - 20,
        { align: 'right' },
      )
    },
  })

  // --- Totals box after the table ---
  // jspdf-autotable hangs the final Y position off the doc as lastAutoTable.
  const finalY = (doc as any).lastAutoTable?.finalY ?? metaTop + 70
  let tY = finalY + 24

  // Subtotal + breakdown rows. Listing fuel/tax/fees here explains the gap
  // between Subtotal and Total (previously the jump had no line items).
  // Collected first and drawn after the page-break check, so the reserve
  // below is sized to the rows this invoice actually has.
  const detailLines: Array<{ label: string; value: number; negative: boolean }> = []
  const detailRow = (label: string, value: number, negative = false) => {
    detailLines.push({ label, value, negative })
  }

  // Subtotal split — render per-kind rows when service trips or out-of-area
  // pickups exist so the broker can see WHY the Sales Tax line below isn't
  // 6% × Subtotal (neither is taxable). Each row is independently > 0-gated
  // so an SR-only or pickup-only invoice doesn't render a confusing "Orders
  // subtotal $0.00" line, and an order-only invoice falls through to the
  // single Subtotal line below — preserving the exact prior layout for
  // invoices without either. The rows must sum to Subtotal, which is why the
  // pickup row can't be left out of the split (Ryan, 2026-09-28). Note: don't
  // append "(taxable)" to the Orders row — when a discount/expedite/no-post-
  // surcharge is present, 6% × orders_subtotal ≠ tax_total (the real taxable
  // base nets discounts and adds fees). The "(non-taxable)" parentheticals
  // carry the explanation; leaving the orders row neutral keeps it honest
  // across all invoice shapes.
  if (invoice.service_requests_subtotal > 0 || pickupsSubtotal > 0 || rentalsSubtotal > 0) {
    if (invoice.orders_subtotal > 0) detailRow('Orders subtotal', invoice.orders_subtotal)
    if (invoice.service_requests_subtotal > 0) detailRow('Service trips (non-taxable)', invoice.service_requests_subtotal)
    if (pickupsSubtotal > 0) detailRow('Out-of-area pickups (non-taxable)', pickupsSubtotal)
    if (rentalsSubtotal > 0) detailRow('Post rental (non-taxable)', rentalsSubtotal)
  } else {
    detailRow('Subtotal', invoice.subtotal)
  }
  // One row per adjustment so the broker sees exactly which order changed and
  // by how much. Negative amounts render with the credit (green) treatment.
  for (const adj of invoice.adjustments ?? []) {
    detailRow(
      `Adjustment — Order ${adj.order_number} (edited after invoicing)`,
      Math.abs(adj.amount_cents) / 100,
      adj.amount_cents < 0
    )
  }
  // Straight off the subtotal, before the fees and tax, so the invoice reads
  // the way Ryan described it: one line at the bottom, no per-item breakdown.
  if (invoice.broker_discount_amount && invoice.broker_discount_amount > 0) {
    detailRow(
      `Broker discount${invoice.broker_discount_percent ? ` (${fmtPercent(invoice.broker_discount_percent)}%)` : ''}`,
      invoice.broker_discount_amount,
      true
    )
  }
  if (invoice.discount_total > 0) detailRow('Discount', invoice.discount_total, true)
  if (invoice.no_post_total > 0) detailRow('Service Trip Fee (no post)', invoice.no_post_total)
  if (invoice.expedite_total > 0) detailRow('Expedite Fee', invoice.expedite_total)
  if (invoice.fuel_total > 0) detailRow('Fuel Surcharge', invoice.fuel_total)
  if (invoice.tax_total > 0) detailRow('Sales Tax', invoice.tax_total)

  // Reserve room for the breakdown rows + total (+ pay link) so the box never
  // splits awkwardly across the page break or runs into the footer. The flat
  // 200pt reserve this used to be only fit ~8 rows; with every fee row, the
  // three-way subtotal split and any adjustment rows an invoice can need
  // more. Never less than 200 so invoices that already fit keep their layout.
  // 16/row, +18 divider→Total baseline, +36 pay link, +36 footer clearance.
  // A 50/50 split adds its heading + one line per share, and its own
  // (shorter) pay line.
  const splitShares = invoice.split_shares ?? []
  const splitH = splitShares.length > 0 ? 24 + 16 * splitShares.length : 0
  const payH = invoice.status === 'sent' ? (splitShares.length > 0 ? 30 : 36) : 0
  const totalsReserve = Math.max(200, detailLines.length * 16 + 18 + splitH + payH + 36)
  if (tY > pageHeight - totalsReserve) {
    doc.addPage()
    tY = 80
  }

  const labelX = pageWidth - margin - 90
  const amtX = pageWidth - margin
  let rowY = tY
  for (const line of detailLines) {
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(10)
    doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
    doc.text(line.label, labelX, rowY, { align: 'right' })
    doc.setTextColor(INK.r, INK.g, INK.b)
    doc.text((line.negative ? '-' : '') + fmtCurrency(line.value), amtX, rowY, { align: 'right' })
    rowY += 16
  }

  // Divider, then the bold Total.
  const lineY = rowY - 4
  doc.setDrawColor(220, 220, 220)
  doc.line(pageWidth - margin - 160, lineY, pageWidth - margin, lineY)
  const totalY = lineY + 22
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(13)
  doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
  doc.text('Total', labelX, totalY, { align: 'right' })
  doc.setTextColor(PINK.r, PINK.g, PINK.b)
  doc.text(fmtCurrency(invoice.total), amtX, totalY, { align: 'right' })
  doc.setFont('helvetica', 'normal')
  tY = totalY

  // 50/50 split: list each party's share and its status under the total.
  const shares = splitShares
  if (shares.length > 0) {
    tY += 24
    doc.setFontSize(10)
    doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
    doc.text('Split 50/50', labelX, tY, { align: 'right' })
    for (const sh of shares) {
      tY += 16
      doc.setTextColor(MUTED.r, MUTED.g, MUTED.b)
      doc.text(
        `${sh.payer_name} — ${sh.status === 'paid' ? `paid${sh.paid_at ? ` ${fmtDate(sh.paid_at)}` : ''}` : sh.status === 'refunded' ? 'refunded' : 'outstanding'}`,
        labelX,
        tY,
        { align: 'right' },
      )
      doc.text(fmtCurrency(sh.amount), amtX, tY, { align: 'right' })
    }
  }

  // Pay-online link (only if outstanding). A split invoice is paid from each
  // party's own emailed link, never one full-amount page.
  if (invoice.status === 'sent' && shares.length > 0) {
    tY += 30
    doc.setFontSize(10)
    doc.setTextColor(PINK.r, PINK.g, PINK.b)
    doc.text('Each party pays their share from the link in their own invoice email.', pageWidth / 2, tY, { align: 'center' })
  } else if (invoice.status === 'sent') {
    tY += 36
    doc.setFontSize(10)
    doc.setTextColor(PINK.r, PINK.g, PINK.b)
    doc.text(
      `Pay this invoice online at pinkposts.com/dashboard/invoices/${invoice.id}`,
      pageWidth / 2,
      tY,
      { align: 'center' },
    )
  }

  return doc
}

/**
 * Browser-side: trigger a download and return the filename used.
 */
export function exportInvoicePdf(invoice: InvoiceDetail): string {
  const doc = buildInvoicePdfDoc(invoice)
  const filename = `invoice-${invoice.invoice_number}.pdf`
  doc.save(filename)
  return filename
}

/**
 * Server-side: return the raw bytes so the caller can attach to email.
 * jspdf works in Node — no DOM needed for headless ops.
 */
export function buildInvoicePdfBytes(invoice: InvoiceDetail): Uint8Array {
  const doc = buildInvoicePdfDoc(invoice)
  return new Uint8Array(doc.output('arraybuffer'))
}
