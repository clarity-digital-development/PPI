'use client'

import { useEffect, useState } from 'react'
import { Zap, Calendar, Clock, AlertTriangle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { DateInput } from '@/components/ui/DateInput'
import type { StepProps } from '../types'
import { PRICING } from '../types'
// One source of truth for closed days and the 4pm cutoff — this step used
// to carry its own copy of these rules, which silently drifted from the
// server's (Ryan 2026-08-31: Saturdays are now closed too).
import {
  getEasternTime,
  getNextAvailableDate,
  getEarliestInstallDate,
  formatSchedulingDate,
  toDateStr,
  canExpediteNow,
  closedDayReason,
  isClosedDay,
} from '@/lib/scheduling'

export function SchedulingStep({ formData, updateFormData, mode, originalRequestedDate, orderId }: StepProps) {
  const isEdit = mode === 'edit'
  const { hours, date: easternNowDate } = getEasternTime()
  const isAfter4pm = hours >= 16
  const todayClosed = closedDayReason(toDateStr(easternNowDate)) !== null
  const [dateError, setDateError] = useState<string | null>(null)
  const [launchCenter, setLaunchCenter] = useState<{
    availableFrom: string | null
    centerName: string | null
  }>({ availableFrom: null, centerName: null })

  // Check whether the property's service area has a future launch date (e.g.
  // Atlanta launching 2027-02-01). Uses the existing quote endpoint (30s cache)
  // so client and server enforce the exact same date floor.
  useEffect(() => {
    const zip = formData.property_zip?.trim().slice(0, 5)
    if (!zip || !/^\d{5}$/.test(zip)) {
      setLaunchCenter({ availableFrom: null, centerName: null })
      return
    }
    let cancelled = false
    const qs = new URLSearchParams({ zip })
    if (orderId) qs.set('orderId', orderId)
    fetch(`/api/service-area/quote?${qs.toString()}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return
        setLaunchCenter({
          availableFrom: typeof data?.availableFrom === 'string' ? data.availableFrom : null,
          centerName: typeof data?.centerName === 'string' ? data.centerName : null,
        })
      })
      .catch(() => {
        if (!cancelled) setLaunchCenter({ availableFrom: null, centerName: null })
      })
    return () => {
      cancelled = true
    }
  }, [formData.property_zip, orderId])

  // EDITING MUST NEVER MOVE THE INSTALL DATE ON ITS OWN. An admin adding a
  // note to an order booked for today would walk through this step and find
  // the date had jumped to the next available day, because the 4pm cutoff had
  // since passed it (Ryan, 2026-09-09: "226 north birch wood"). The date the
  // order arrived with stays selectable for the whole edit; only a date the
  // admin actually picks gets the cutoff and closed-day rules. The baseline
  // comes from the wizard, which reads it off the order — this step remounts
  // on every navigation and could not hold it itself.
  const originalDate = originalRequestedDate

  const nextAvailable = getNextAvailableDate()
  const { minDateStr, isPreLaunch, launchDateStr } = getEarliestInstallDate(launchCenter.availableFrom)
  const launchLabel = launchDateStr ? formatSchedulingDate(launchDateStr) : null
  const areaLabel = launchCenter.centerName ? `${launchCenter.centerName} service` : 'Service in this area'

  // Floor for the picker. Drops back to the order's existing date when the
  // cutoff has already moved past it — otherwise the browser greys out the
  // very day the order is booked for. handleDateChange below still enforces
  // the real rule, since this widens the range rather than whitelisting a day.
  const pickerMinStr = originalDate && originalDate < minDateStr ? originalDate : minDateStr
  const keptPastDate = !!originalDate && originalDate < minDateStr && formData.requested_date === originalDate
  // Surface an inline error if a stale cart row arrived with a now-closed or past-cutoff date.
  const staleDateReason = (() => {
    if (
      formData.schedule_type !== 'specific_date' ||
      !formData.requested_date ||
      formData.requested_date === originalDate
    ) {
      return null
    }
    const closed = closedDayReason(formData.requested_date)
    if (closed) return closed
    if (formData.requested_date < minDateStr) {
      return isPreLaunch && launchLabel
        ? `${areaLabel} launches ${launchLabel}. Please pick a date on or after ${launchLabel}.`
        : `The earliest date we can install is ${minDateStr}. Please pick that date or later.`
    }
    return null
  })()
  const visibleDateError = dateError || staleDateReason

  // Same day only available before 4pm EST on an open day, and never before a
  // pre-launch center opens.
  const canExpedite = canExpediteNow() && !isPreLaunch

  // If this property is in a pre-launch area (e.g. Atlanta before Feb 1),
  // switch into Specific Date pre-booking starting on launch day so the order
  // always carries a valid scheduledDate >= launchDateStr.
  useEffect(() => {
    if (!isPreLaunch || isEdit) return
    if (
      formData.schedule_type !== 'specific_date' ||
      !formData.requested_date ||
      formData.requested_date < minDateStr
    ) {
      updateFormData({ schedule_type: 'specific_date', requested_date: minDateStr })
    }
  }, [isPreLaunch, isEdit, formData.schedule_type, formData.requested_date, minDateStr, updateFormData])

  // If user had expedited selected but it's now after 4pm, reset. Skipped
  // while editing: flipping an already-placed same-day order to "next
  // available" behind the admin's back reschedules it silently.
  useEffect(() => {
    if (!isEdit && !isPreLaunch && formData.schedule_type === 'expedited' && !canExpedite) {
      updateFormData({ schedule_type: 'next_available', requested_date: undefined })
    }
  }, [isEdit, isPreLaunch, formData.schedule_type, canExpedite, updateFormData])

  // Reject closed days with a visible message instead of silently bumping
  // the date (the old behavior moved Sunday picks to Monday without saying so).
  // The order's OWN existing date is the only exemption — every other pick has
  // to clear the same closed-day and 4pm-cutoff rules the server applies, so
  // the picker can never offer a date that the save then rejects with a 400.
  const handleDateChange = (dateStr: string) => {
    if (dateStr && dateStr !== originalDate) {
      const reason = closedDayReason(dateStr)
      if (reason) {
        setDateError(reason)
        return
      }
      if (dateStr < minDateStr) {
        setDateError(
          isPreLaunch && launchLabel
            ? `${areaLabel} launches ${launchLabel}. Please pick a date on or after ${launchLabel}.`
            : `The earliest date we can install is ${minDateStr}. Pick that or later, or leave the original date.`
        )
        return
      }
    }
    setDateError(null)
    updateFormData({ requested_date: dateStr })
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-gray-900 mb-2">Schedule Installation</h2>
        <p className="text-gray-600">When do you need this installed?</p>
      </div>

      {isPreLaunch && launchLabel && (
        <div className="p-4 bg-pink-50 border border-pink-200 rounded-lg text-sm text-pink-900 flex gap-3">
          <Calendar className="w-5 h-5 flex-shrink-0 text-pink-600 mt-0.5" />
          <div>
            <p className="font-semibold">{areaLabel} launches {launchLabel}</p>
            <p className="mt-0.5 text-pink-800">
              You can pre-book your installation now for any open weekday starting {launchLabel}.
            </p>
          </div>
        </div>
      )}

      <div className="space-y-3">
        {/* Next Available */}
        <button
          type="button"
          onClick={() => {
            if (!isPreLaunch) {
              updateFormData({
                schedule_type: 'next_available',
                requested_date: undefined
              })
            }
          }}
          disabled={isPreLaunch}
          className={cn(
            'w-full flex items-start gap-4 p-4 rounded-xl border-2 transition-all text-left',
            isPreLaunch
              ? 'border-gray-200 bg-gray-50 opacity-60 cursor-not-allowed'
              : formData.schedule_type === 'next_available'
              ? 'border-pink-500 bg-pink-50'
              : 'border-gray-200 hover:border-gray-300'
          )}
        >
          <div className={cn(
            'flex-shrink-0 w-10 h-10 rounded-lg flex items-center justify-center',
            isPreLaunch
              ? 'bg-gray-100'
              : formData.schedule_type === 'next_available' ? 'bg-pink-500' : 'bg-gray-100'
          )}>
            <Clock className={cn(
              'w-5 h-5',
              isPreLaunch
                ? 'text-gray-400'
                : formData.schedule_type === 'next_available' ? 'text-white' : 'text-gray-400'
            )} />
          </div>
          <div className="flex-1">
            <h3 className={cn('font-semibold', isPreLaunch ? 'text-gray-400' : 'text-gray-900')}>
              Next available day
            </h3>
            <p className={cn('text-sm', isPreLaunch ? 'text-gray-400' : 'text-gray-600')}>
              {isPreLaunch && launchLabel
                ? `Available starting ${launchLabel} — choose Specific date below to pre-book.`
                : isAfter4pm
                ? `Since it's after 4pm EST, the earliest install date is ${nextAvailable.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}. (We're closed Saturdays, Sundays, and holidays.)`
                : `Orders placed before 4pm EST are installed the next business day (${nextAvailable.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}).`
              }
            </p>
            {!isPreLaunch && (
              <p className="text-sm text-green-600 font-medium mt-1">
                No additional fee
              </p>
            )}
          </div>
        </button>

        {/* Specific Date */}
        <button
          type="button"
          // Keep whatever date is already chosen. Re-tapping the tile — which
          // an admin reviewing an edit does without thinking — used to
          // overwrite the booked date with the next available one.
          onClick={() => updateFormData({
            schedule_type: 'specific_date',
            requested_date:
              formData.requested_date && (!isPreLaunch || formData.requested_date >= minDateStr)
                ? formData.requested_date
                : minDateStr
          })}
          className={cn(
            'w-full flex items-start gap-4 p-4 rounded-xl border-2 transition-all text-left',
            formData.schedule_type === 'specific_date'
              ? 'border-pink-500 bg-pink-50'
              : 'border-gray-200 hover:border-gray-300'
          )}
        >
          <div className={cn(
            'flex-shrink-0 w-10 h-10 rounded-lg flex items-center justify-center',
            formData.schedule_type === 'specific_date' ? 'bg-pink-500' : 'bg-gray-100'
          )}>
            <Calendar className={cn(
              'w-5 h-5',
              formData.schedule_type === 'specific_date' ? 'text-white' : 'text-gray-400'
            )} />
          </div>
          <div className="flex-1">
            <h3 className="font-semibold text-gray-900">
              {isPreLaunch ? 'Pre-book a specific date' : 'Specific date'}
            </h3>
            <p className="text-sm text-gray-600">
              {isPreLaunch && launchLabel
                ? `Schedule your installation for any open weekday starting ${launchLabel}`
                : 'Schedule installation for a particular day'}
            </p>
            <p className="text-sm text-green-600 font-medium mt-1">
              No additional fee
            </p>
          </div>
        </button>

        {formData.schedule_type === 'specific_date' && (
          <div className="ml-14 p-4 bg-gray-50 rounded-lg">
            <DateInput
              label="Select Date"
              min={pickerMinStr}
              value={formData.requested_date || ''}
              onChange={handleDateChange}
              disabledDate={(d) => d !== originalDate && (isClosedDay(d) || d < minDateStr)}
              clearable={false}
              placeholder="Select install date"
            />
            {visibleDateError && (
              <p className="text-xs text-red-600 mt-2">{visibleDateError}</p>
            )}
            {keptPastDate && (
              <p className="text-xs text-gray-600 mt-2">
                This order is already booked for its original date and we&apos;ve kept it. Leave it
                alone to save your other changes — or pick a new date if you want it moved.
              </p>
            )}
            <p className="text-xs text-gray-500 mt-2">
              We&apos;re closed Saturdays, Sundays, and holidays.
            </p>
          </div>
        )}

        {/* Expedited */}
        <button
          type="button"
          onClick={() => {
            if (canExpedite) {
              updateFormData({
                schedule_type: 'expedited',
                requested_date: undefined
              })
            }
          }}
          disabled={!canExpedite}
          className={cn(
            'w-full flex items-start gap-4 p-4 rounded-xl border-2 transition-all text-left',
            !canExpedite
              ? 'border-gray-200 bg-gray-50 opacity-60 cursor-not-allowed'
              : formData.schedule_type === 'expedited'
              ? 'border-pink-500 bg-pink-50'
              : 'border-gray-200 hover:border-gray-300'
          )}
        >
          <div className={cn(
            'flex-shrink-0 w-10 h-10 rounded-lg flex items-center justify-center',
            !canExpedite
              ? 'bg-gray-100'
              : formData.schedule_type === 'expedited' ? 'bg-pink-500' : 'bg-gray-100'
          )}>
            <Zap className={cn(
              'w-5 h-5',
              !canExpedite
                ? 'text-gray-400'
                : formData.schedule_type === 'expedited' ? 'text-white' : 'text-gray-400'
            )} />
          </div>
          <div className="flex-1">
            <h3 className={cn("font-semibold", canExpedite ? "text-gray-900" : "text-gray-400")}>
              Same day (expedited)
            </h3>
            <p className={cn("text-sm", canExpedite ? "text-gray-600" : "text-gray-400")}>
              {canExpedite
                ? 'Rush installation today, subject to availability'
                : isPreLaunch && launchLabel
                  ? `Available starting ${launchLabel}`
                  : todayClosed
                    ? "Same day service isn't available on days we're closed"
                    : 'Same day service is only available for orders placed before 4pm EST'
              }
            </p>
            {canExpedite && (
              <p className="text-sm font-medium text-pink-600 mt-1">
                + ${PRICING.expedite_fee.toFixed(2)} expedite fee
              </p>
            )}
          </div>
        </button>
      </div>

      {formData.schedule_type === 'expedited' && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-800">
          <strong>Note:</strong> Please contact{' '}
          <a href="tel:8593958188" className="font-semibold underline">859-395-8188</a>{' '}
          to notify us of the rush installation. We&apos;ll confirm if same-day service is possible.
          If it&apos;s not possible, the expedite fee will be refunded.
        </div>
      )}

      {/* Scheduling disclaimer */}
      <div className="p-4 bg-blue-50 border border-blue-200 rounded-lg text-sm text-blue-800 flex gap-3">
        <AlertTriangle className="w-5 h-5 flex-shrink-0 text-blue-600 mt-0.5" />
        <div className="space-y-1">
          <p>Next day install orders must be placed before 4pm EST. Orders placed after 4pm EST will be installed the following business day unless rush request is processed.</p>
          <p>We are closed Saturdays, Sundays, and holidays.</p>
        </div>
      </div>
    </div>
  )
}
