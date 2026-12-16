'use client'

import { useState } from 'react'
import type { PolicyNotice } from '@/lib/policy-notices'
import PolicyNoticeModal from './PolicyNoticeModal'
import ContactInfoGate from './ContactInfoGate'
import DashboardTour from './DashboardTour'

interface Props {
  userId: string
  showNotice: boolean
  notice: PolicyNotice
  needsContact: boolean
  fullName: string
  phone: string
  showTour: boolean
  isTeamAdmin: boolean
}

/**
 * Sequences dashboard onboarding overlays so they never stack on top of each
 * other: PolicyNotice -> ContactInfo -> first-time DashboardTour.
 */
export default function DashboardGates({
  userId,
  showNotice: initialShowNotice,
  notice,
  needsContact: initialNeedsContact,
  fullName,
  phone,
  showTour: initialShowTour,
  isTeamAdmin,
}: Props) {
  const [noticePending, setNoticePending] = useState(initialShowNotice)
  const [contactPending, setContactPending] = useState(initialNeedsContact)
  const [tourPending, setTourPending] = useState(initialShowTour)

  if (noticePending) {
    return <PolicyNoticeModal notice={notice} onAccepted={() => setNoticePending(false)} />
  }
  if (contactPending) {
    return (
      <ContactInfoGate
        fullName={fullName}
        phone={phone}
        onDismissed={() => setContactPending(false)}
      />
    )
  }
  if (tourPending) {
    return <DashboardTour userId={userId} isTeamAdmin={isTeamAdmin} onFinished={() => setTourPending(false)} />
  }
  return null
}
