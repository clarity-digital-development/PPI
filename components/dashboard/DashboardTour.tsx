'use client'

import { useCallback, useEffect, useId, useLayoutEffect, useState } from 'react'
import { ArrowRight, Sparkles, X } from 'lucide-react'

const LOCAL_SEEN_KEY = 'ppi_dashboard_tour_seen'

interface TourStep {
  id: string
  target?: 'orders' | 'service-requests' | 'inventory'
  title: string
  body: string
}

interface Props {
  userId: string
  isTeamAdmin?: boolean
  onFinished?: () => void
}

interface HighlightRect {
  top: number
  left: number
  width: number
  height: number
}

function findVisibleTarget(target: string): HTMLElement | null {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${target}"]`))
  for (const el of nodes) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth) {
      return el
    }
  }
  return null
}

function setMobileSidebar(open: boolean) {
  window.dispatchEvent(new CustomEvent('ppi-tour-sidebar', { detail: { open } }))
}

/**
 * First-time login spotlight tutorial (Ryan, Slack 2026-12-14).
 * Four quick steps: Welcome -> Orders -> Removals & Service Requests -> Inventory.
 * Runs once per account, after PolicyNoticeGate and ContactInfoGate clear.
 */
export default function DashboardTour({ userId, isTeamAdmin = false, onFinished }: Props) {
  const localSeenKey = `${LOCAL_SEEN_KEY}_${userId}`
  const titleId = useId()
  const [stepIndex, setStepIndex] = useState(0)
  const [visible, setVisible] = useState(true)
  const [rect, setRect] = useState<HighlightRect | null>(null)
  const [viewport, setViewport] = useState({ width: 1280, height: 800 })

  const steps: TourStep[] = [
    {
      id: 'welcome',
      title: 'Welcome to Pink Posts!',
      body: "Here's a quick tutorial of where to find everything.",
    },
    {
      id: 'orders',
      target: 'orders',
      title: 'Orders',
      body: 'Click here to place new sign installation orders.',
    },
    {
      id: 'service-requests',
      target: 'service-requests',
      title: 'Removals & Service Requests',
      body: 'Click here for removals and service requests.',
    },
    {
      id: 'inventory',
      target: 'inventory',
      title: isTeamAdmin ? 'Team Inventory' : 'Your Inventory',
      body: 'Click here to view your inventory.',
    },
  ]

  // If this browser already dismissed the tour (e.g. fast client navigation
  // before the layout refetched), stay hidden.
  useEffect(() => {
    try {
      if (window.localStorage.getItem(localSeenKey) === '1') {
        setVisible(false)
      }
    } catch {
      // Ignore storage access errors.
    }
  }, [localSeenKey])

  const finishTour = useCallback(() => {
    setVisible(false)
    if (typeof window !== 'undefined') {
      if (window.innerWidth < 1024) {
        setMobileSidebar(false)
      }
      try {
        window.localStorage.setItem(localSeenKey, '1')
      } catch {
        // Ignore storage access errors.
      }
      // keepalive lets the save finish even if the user immediately navigates.
      fetch('/api/dashboard-tour', { method: 'POST', keepalive: true }).catch(() => {
        // Non-blocking — localStorage still prevents a repeat in this browser.
      })
    }
    onFinished?.()
  }, [localSeenKey, onFinished])

  const currentStep = steps[stepIndex]
  const isLastStep = stepIndex === steps.length - 1

  const measureTarget = useCallback(() => {
    if (typeof window === 'undefined') return
    setViewport({ width: window.innerWidth, height: window.innerHeight })

    if (!currentStep?.target) {
      setRect(null)
      return
    }

    const el = findVisibleTarget(currentStep.target)
    if (!el) {
      setRect(null)
      return
    }
    el.scrollIntoView({ block: 'nearest', behavior: 'instant' as ScrollBehavior })
    const r = el.getBoundingClientRect()
    const pad = 4
    setRect({
      top: Math.max(0, r.top - pad),
      left: Math.max(0, r.left - pad),
      width: r.width + pad * 2,
      height: r.height + pad * 2,
    })
  }, [currentStep?.target])

  // Open the mobile sidebar drawer when stepping onto sidebar links on small
  // viewports, and re-measure once the slide-in transition finishes.
  useLayoutEffect(() => {
    if (!visible) return
    const isMobile = window.innerWidth < 1024
    let timer: ReturnType<typeof setTimeout> | null = null

    if (currentStep.target && isMobile) {
      setMobileSidebar(true)
      timer = setTimeout(measureTarget, 320)
    } else if (!currentStep.target && isMobile) {
      setMobileSidebar(false)
      measureTarget()
    } else {
      measureTarget()
    }

    window.addEventListener('resize', measureTarget)
    window.addEventListener('scroll', measureTarget, true)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('resize', measureTarget)
      window.removeEventListener('scroll', measureTarget, true)
    }
  }, [visible, currentStep.target, measureTarget])

  // Escape dismisses the tour cleanly.
  useEffect(() => {
    if (!visible) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        finishTour()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [visible, finishTour])

  if (!visible) return null

  const handleNext = () => {
    if (isLastStep) {
      finishTour()
    } else {
      setStepIndex((i) => i + 1)
    }
  }

  // Compute tooltip card placement next to the highlighted sidebar item on
  // desktop, or cleanly anchored below/bottom on mobile so it never clips.
  const cardWidth = Math.min(320, viewport.width - 32)
  const isDesktopLayout = viewport.width >= 1024
  let cardStyle: React.CSSProperties | undefined
  if (rect) {
    if (isDesktopLayout) {
      const left = Math.min(rect.left + rect.width + 16, viewport.width - cardWidth - 16)
      const top = Math.max(16, Math.min(rect.top - 8, viewport.height - 220))
      cardStyle = { position: 'fixed', top, left, width: cardWidth }
    } else {
      // Mobile: place below the highlighted sidebar link when room allows,
      // otherwise pin near the bottom of the screen.
      const roomBelow = viewport.height - (rect.top + rect.height)
      const top = roomBelow >= 200 ? rect.top + rect.height + 12 : Math.max(16, viewport.height - 210)
      cardStyle = { position: 'fixed', top, left: 16, width: cardWidth }
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70]"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      {/* Backdrop: either full dim (welcome step) or spotlight cutout over the target nav item */}
      {rect ? (
        <>
          <div className="fixed inset-0 bg-transparent" aria-hidden="true" />
          <div
            aria-hidden="true"
            className="fixed rounded-xl ring-2 ring-pink-500 bg-white/10 pointer-events-none transition-all duration-200"
            style={{
              top: rect.top,
              left: rect.left,
              width: rect.width,
              height: rect.height,
              boxShadow: '0 0 0 9999px rgba(17, 24, 39, 0.58)',
            }}
          />
        </>
      ) : (
        <div className="fixed inset-0 bg-gray-900/60" aria-hidden="true" />
      )}

      {/* Tooltip / Welcome Card */}
      <div
        style={cardStyle}
        className={
          rect
            ? 'z-[71] bg-white rounded-xl shadow-2xl border border-pink-100 p-5 animate-scale-in'
            : 'fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[71] w-[calc(100%-2rem)] max-w-sm bg-white rounded-xl shadow-2xl border border-pink-100 p-6 animate-scale-in'
        }
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            {stepIndex === 0 && (
              <span className="w-7 h-7 rounded-full bg-pink-100 text-pink-600 flex items-center justify-center flex-shrink-0">
                <Sparkles className="w-4 h-4" />
              </span>
            )}
            <h2 id={titleId} className="text-base font-semibold text-gray-900">
              {currentStep.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={finishTour}
            aria-label="Close tutorial"
            className="p-1 -mr-1 -mt-1 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="mt-2 text-sm text-gray-600 leading-relaxed">
          {currentStep.body}
        </p>

        <div className="mt-5 flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-gray-400">
            {stepIndex + 1} of {steps.length}
          </span>
          <div className="flex items-center gap-2">
            {!isLastStep && (
              <button
                type="button"
                onClick={finishTour}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-gray-500 hover:text-gray-700 hover:bg-gray-100 transition-colors"
              >
                Skip
              </button>
            )}
            <button
              type="button"
              onClick={handleNext}
              autoFocus
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-pink-500 text-white text-sm font-medium hover:bg-pink-600 shadow-sm transition-colors"
            >
              {isLastStep ? 'Done' : 'Next'}
              {!isLastStep && <ArrowRight className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
