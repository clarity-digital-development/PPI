import { Sidebar } from '@/components/dashboard'
import DashboardGates from '@/components/dashboard/DashboardGates'
import { getCurrentUser } from '@/lib/auth-utils'
import { CURRENT_NOTICE, shouldShowPolicyNotice } from '@/lib/policy-notices'

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // WHY: decide gate visibility server-side to avoid a flash for exempt users
  const user = await getCurrentUser()
  const showNotice = user ? shouldShowPolicyNotice(user) : false
  // Accounts missing a name or phone (mostly ones that came over from the
  // October 2026 move) are asked for them, after the policy notice, never on
  // top of it.
  const needsContact =
    !!user && user.role !== 'admin' && (!user.fullName?.trim() || !user.phone?.trim())
  // First-time dashboard spotlight tutorial (Ryan, Slack 2026-12-14). Runs once
  // per non-admin account, after policy/contact gates clear.
  const showTour = !!user && user.role !== 'admin' && !user.dashboardTourSeenAt

  return (
    <div className="min-h-screen bg-gray-50">
      <Sidebar />
      <main className="lg:pl-64">
        {children}
      </main>
      {user && (showNotice || needsContact || showTour) && (
        <DashboardGates
          userId={user.id}
          showNotice={showNotice}
          notice={CURRENT_NOTICE}
          needsContact={needsContact}
          fullName={user.fullName ?? ''}
          phone={user.phone ?? ''}
          showTour={showTour}
          isTeamAdmin={user.role === 'team_admin'}
        />
      )}
    </div>
  )
}
