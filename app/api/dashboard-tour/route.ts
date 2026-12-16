import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getCurrentUser } from '@/lib/auth-utils'

/**
 * POST /api/dashboard-tour
 *
 * Marks the first-time dashboard spotlight tutorial as seen for the signed-in
 * user so it never shows again on future logins or other devices (Ryan, Slack
 * 2026-12-14). Idempotent — leaves an existing timestamp untouched.
 */
export async function POST() {
  try {
    const user = await getCurrentUser()
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    await prisma.user.updateMany({
      where: { id: user.id, dashboardTourSeenAt: null },
      data: { dashboardTourSeenAt: new Date() },
    })

    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error('[dashboard-tour POST] error', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
