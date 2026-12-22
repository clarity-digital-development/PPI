'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DayPicker } from 'react-day-picker'
import 'react-day-picker/dist/style.css'
import { Calendar as CalendarIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

// Avoid React 18 SSR useLayoutEffect warnings in Next.js client components.
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

// Estimated calendar popover dimensions before the portal mounts (covers 6-week months + footer).
const POPOVER_HEIGHT_PX = 408
const POPOVER_WIDTH_PX = 336

interface PopoverPos {
  left: number
  top: number
}

interface DateInputProps {
  label?: string
  value: string                       // YYYY-MM-DD
  onChange: (v: string) => void       // emits YYYY-MM-DD
  min?: string                        // YYYY-MM-DD
  max?: string                        // YYYY-MM-DD
  /** Return true for individual YYYY-MM-DD dates that should be greyed out and unselectable. */
  disabledDate?: (dateStr: string) => boolean
  /** Whether to show a "Clear" button in the popover footer (default true for filter inputs). */
  clearable?: boolean
  helperText?: string
  placeholder?: string
  className?: string
  disabled?: boolean
}

/**
 * Branded date input — read-only text field that opens a react-day-picker
 * popover styled to match the Pink Posts pink palette. Replaces the native
 * `<input type="date">` so the popup matches the rest of the UI AND can
 * visually grey out individual closed days (weekends, holidays) instead of
 * only rejecting them after selection.
 *
 * Value contract is the same as the native input: ISO-ish YYYY-MM-DD string.
 */
export function DateInput({
  label,
  value,
  onChange,
  min,
  max,
  disabledDate,
  clearable = true,
  helperText,
  placeholder = 'Select date',
  className,
  disabled = false,
}: DateInputProps) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<PopoverPos | null>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  // Parse / format helpers — kept simple to avoid TZ drift. The string is
  // always local-calendar YYYY-MM-DD; we treat it as such on both sides.
  const parsed = value ? parseLocalYMD(value) : undefined
  const minDate = min ? parseLocalYMD(min) : undefined

  const isDayDisabled = (d: Date): boolean => {
    const ymd = formatLocalYMD(d)
    if (min && ymd < min) return true
    if (max && ymd > max) return true
    if (disabledDate && disabledDate(ymd)) return true
    return false
  }

  const hasDisabledRules = !!(min || max || disabledDate)
  const parsedIsSelectable = !!(parsed && (!hasDisabledRules || !isDayDisabled(parsed)))
  const targetMonth = (parsedIsSelectable ? parsed : (minDate ?? parsed)) ?? new Date()
  const [month, setMonth] = useState<Date>(targetMonth)

  // Keep the visible calendar month in sync when opening or when async rules
  // (e.g. Atlanta pre-launch quote resolving to Feb 2027) update `min`/`value`.
  useEffect(() => {
    if (!open) return
    const next = (parsedIsSelectable ? parsed : (minDate ?? parsed)) ?? new Date()
    setMonth((prev) =>
      prev.getFullYear() === next.getFullYear() && prev.getMonth() === next.getMonth()
        ? prev
        : next
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, value, min])

  const computePos = () => {
    const trigger = triggerRef.current
    if (!trigger) return
    const r = trigger.getBoundingClientRect()
    const estH = popoverRef.current?.offsetHeight || POPOVER_HEIGHT_PX
    const estW = popoverRef.current?.offsetWidth || POPOVER_WIDTH_PX
    const pad = 8
    const spaceBelow = window.innerHeight - r.bottom - pad
    const spaceAbove = r.top - pad

    let top: number
    if (spaceBelow >= estH) {
      top = r.bottom + pad
    } else if (spaceAbove >= estH) {
      top = r.top - estH - pad
    } else {
      // Neither side fits the full popover (e.g. centered modal on mobile):
      // prefer the roomier side, clamped strictly within the viewport.
      const preferred = spaceBelow >= spaceAbove ? r.bottom + pad : r.top - estH - pad
      top = Math.max(pad, Math.min(preferred, window.innerHeight - estH - pad))
    }

    const maxLeft = Math.max(pad, window.innerWidth - estW - pad)
    const left = Math.max(pad, Math.min(r.left, maxLeft))
    setPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }))
  }

  useIsomorphicLayoutEffect(() => {
    if (open) computePos()
    else setPos(null)
  }, [open])

  // Re-measure with the real rendered dimensions once the portal mounts or month changes
  // (5-row vs 6-row months differ by 44px).
  useIsomorphicLayoutEffect(() => {
    if (open && pos && popoverRef.current) {
      computePos()
    }
  }, [open, !!pos, month])

  // Close on outside click / Esc — must check both trigger and portaled popover.
  useEffect(() => {
    if (!open) return
    function onClickOutside(e: MouseEvent) {
      const target = e.target as Node
      const inTrigger = wrapperRef.current?.contains(target)
      const inPopover = popoverRef.current?.contains(target)
      if (!inTrigger && !inPopover) setOpen(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onClickOutside)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onClickOutside)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // Follow the trigger on scroll/resize so the portaled popover stays anchored
  // inside scrolling modals and pages; close if the trigger scrolls out of view.
  useEffect(() => {
    if (!open) return
    const clippedByAncestor = (el: HTMLElement, r: DOMRect) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const s = getComputedStyle(p)
        if (s.overflowX === 'visible' && s.overflowY === 'visible') continue
        const pr = p.getBoundingClientRect()
        if (r.bottom <= pr.top || r.top >= pr.bottom || r.right <= pr.left || r.left >= pr.right) return true
      }
      return false
    }
    const follow = (e?: Event) => {
      if (e && e.type === 'scroll' && e.target instanceof Node && popoverRef.current?.contains(e.target)) return
      const t = triggerRef.current
      const r = t?.getBoundingClientRect()
      if (!t || !r || r.bottom < 0 || r.top > window.innerHeight || clippedByAncestor(t, r)) {
        setOpen(false)
        return
      }
      computePos()
    }
    window.addEventListener('scroll', follow, true)
    window.addEventListener('resize', follow)
    const vv = window.visualViewport
    vv?.addEventListener('resize', follow)
    vv?.addEventListener('scroll', follow)
    return () => {
      window.removeEventListener('scroll', follow, true)
      window.removeEventListener('resize', follow)
      vv?.removeEventListener('resize', follow)
      vv?.removeEventListener('scroll', follow)
    }
  }, [open])

  const todayDate = new Date()
  const todayAllowed = !hasDisabledRules || !isDayDisabled(todayDate)
  const showFooter = clearable || todayAllowed

  const display = parsed
    ? parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : ''

  return (
    <div className={cn('w-full', className)} ref={wrapperRef}>
      {label && (
        <label className="block text-sm font-medium text-gray-700 mb-1.5">{label}</label>
      )}
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-expanded={open}
          onClick={() => !disabled && setOpen((o) => !o)}
          className={cn(
            'block w-full rounded-md border border-gray-300 bg-white px-4 py-2.5 text-left',
            'text-gray-900 placeholder:text-gray-400',
            'focus:outline-none focus:ring-2 focus:ring-pink-500 focus:border-transparent',
            'disabled:bg-gray-50 disabled:text-gray-400 disabled:cursor-not-allowed',
            'transition-all duration-200',
            !display && 'text-gray-400',
          )}
        >
          <span className="block pr-8 truncate">{display || placeholder}</span>
          <CalendarIcon className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
        </button>

        {open && pos && typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={popoverRef}
              // Portaled to body so modal overflow-hidden / overflow-y-auto never clips; z-[60] sits above z-50 modals.
              className="fixed z-[60] max-h-[calc(100vh-16px)] max-w-[calc(100vw-16px)] overflow-auto bg-white border border-gray-200 rounded-lg shadow-xl p-3"
              style={{
                left: pos.left,
                top: pos.top,
              }}
            >
              <DayPicker
                mode="single"
                month={month}
                onMonthChange={setMonth}
                selected={parsedIsSelectable ? parsed : undefined}
                onSelect={(d) => {
                  if (!d) {
                    setOpen(false)
                    return
                  }
                  if (!hasDisabledRules || !isDayDisabled(d)) {
                    onChange(formatLocalYMD(d))
                    setOpen(false)
                  }
                }}
                disabled={hasDisabledRules ? isDayDisabled : undefined}
                // Pink theming — style the inner 42x42 .rdp-day_button (not <td>) so
                // border-collapse doesn't fuse grey cells and hover never turns selected text white-on-white.
                styles={{
                  root: {
                    '--rdp-accent-color': '#E84A7A',
                    '--rdp-accent-background-color': '#FFE4EC',
                    '--rdp-disabled-opacity': '0.55',
                  } as React.CSSProperties,
                }}
                classNames={{
                  day_button: 'rdp-day_button enabled:hover:bg-pink-50 !rounded-md',
                  today: 'font-bold text-pink-600',
                  disabled:
                    '[&_.rdp-day_button]:!bg-gray-100 [&_.rdp-day_button]:!text-gray-400 [&_.rdp-day_button]:!font-normal [&_.rdp-day_button]:line-through [&_.rdp-day_button]:!cursor-not-allowed [&_.rdp-day_button]:hover:!bg-gray-100',
                  selected:
                    '[&_.rdp-day_button]:!bg-pink-500 [&_.rdp-day_button]:!text-white [&_.rdp-day_button]:hover:!bg-pink-600 [&_.rdp-day_button]:!font-semibold',
                  chevron: 'rdp-chevron fill-pink-500',
                  caption_label: 'rdp-caption_label font-semibold text-gray-900',
                }}
              />
              {showFooter && (
                <div className="mt-2 pt-2 border-t border-gray-100 flex justify-between text-xs">
                  {clearable ? (
                    <button
                      type="button"
                      onClick={() => { onChange(''); setOpen(false) }}
                      className="text-gray-500 hover:text-pink-600 font-medium"
                    >
                      Clear
                    </button>
                  ) : <span />}
                  {todayAllowed && (
                    <button
                      type="button"
                      onClick={() => { onChange(formatLocalYMD(new Date())); setOpen(false) }}
                      className="text-pink-600 hover:text-pink-700 font-medium"
                    >
                      Today
                    </button>
                  )}
                </div>
              )}
            </div>,
            document.body,
          )}
      </div>
      {helperText && (
        <p className="mt-1.5 text-xs text-gray-500">{helperText}</p>
      )}
    </div>
  )
}

// Local-calendar YYYY-MM-DD without TZ drift (vs. .toISOString which UTC-shifts).
function formatLocalYMD(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function parseLocalYMD(s: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return undefined
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}
