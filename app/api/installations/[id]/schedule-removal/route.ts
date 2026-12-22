import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getCurrentUser } from '@/lib/auth-utils'
import { chargeSecondOutOfAreaFee } from '@/lib/orders/out-of-area-charge'
import { closedDayReason } from '@/lib/scheduling'

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    const user = await getCurrentUser()

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await request.json()
    const { removal_date } = body

    const removalDateStr = typeof removal_date === 'string' ? removal_date.trim() : ''
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(removalDateStr)
      ? new Date(removalDateStr + 'T12:00:00Z')
      : null
    if (!parsedDate || isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== removalDateStr) {
      return NextResponse.json(
        { error: 'A valid removal date (YYYY-MM-DD) is required' },
        { status: 400 }
      )
    }

    const closedReason = closedDayReason(removalDateStr)
    if (closedReason) {
      return NextResponse.json({ error: closedReason }, { status: 400 })
    }

    // Get the installation
    const installation = await prisma.installation.findFirst({
      where: { id, userId: user.id },
    })

    if (!installation) {
      return NextResponse.json({ error: 'Installation not found' }, { status: 404 })
    }

    if (installation.status !== 'active') {
      return NextResponse.json(
        { error: 'Can only schedule removal for active installations' },
        { status: 400 }
      )
    }

    const updated = await prisma.installation.update({
      where: { id },
      data: {
        status: 'removal_scheduled',
        removalDate: new Date(removalDateStr + 'T12:00:00Z'),
      },
      select: { id: true, orderId: true, status: true, removalDate: true },
    })
    // Stop the rental clock at scheduling time per Ryan's policy ("stops when
    // pickup is scheduled"). Defense-in-depth in cron eligibility also covers
    // this; stamping here avoids any cron lag.
    if (updated.orderId) {
      await prisma.order.update({
        where: { id: updated.orderId },
        data: { postRentalStoppedAt: new Date() },
      })
      // Collect the second half of a split out-of-area fee, if this order has
      // one pending: charged to the card, or queued for the next invoice for
      // an invoice-billing payer. Never blocks removal — a failed charge just
      // flags the order for admin (see lib/orders/out-of-area-charge.ts).
      await chargeSecondOutOfAreaFee(updated.orderId)
    }

    return NextResponse.json({ installation: updated })
  } catch (error) {
    console.error('Error scheduling removal:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
