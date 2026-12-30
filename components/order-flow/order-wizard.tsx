'use client'

import { useState, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Check, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui'
import { PropertyStep } from './steps/property-step'
import { PostStep } from './steps/post-step'
import { SignStep } from './steps/sign-step'
import { RiderStep } from './steps/rider-step'
import { SecondPostStep } from './steps/second-post-step'
import { LockboxStep } from './steps/lockbox-step'
import { BrochureBoxStep } from './steps/brochure-box-step'
import { SchedulingStep } from './steps/scheduling-step'
import { ReviewStep } from './steps/review-step'
import type { OrderFormData } from './types'
import { signChoiceProblem } from './sign-choice'
import { isClosedDay, getNextAvailableDate, toDateStr } from '@/lib/scheduling'

const steps = [
  { id: 'property', title: 'Property Info', component: PropertyStep },
  { id: 'post', title: 'Post Selection', component: PostStep },
  { id: 'sign', title: 'Sign', component: SignStep },
  { id: 'rider', title: 'Riders', component: RiderStep }, // step header stays "Riders" for compact stepper
  { id: 'second-post', title: 'Second Post', component: SecondPostStep },
  { id: 'lockbox', title: 'Lockbox', component: LockboxStep },
  { id: 'brochure', title: 'Brochure Box', component: BrochureBoxStep },
  { id: 'scheduling', title: 'Scheduling', component: SchedulingStep },
  { id: 'review', title: 'Review & Pay', component: ReviewStep },
]

const defaultFormData: OrderFormData = {
  // Property
  property_type: undefined,
  property_address: '',
  property_city: '',
  property_state: 'KY',
  property_zip: '',
  installation_location: '',
  installation_notes: '',
  // Additional Property Questions
  is_gated_community: false,
  gate_code: '',
  has_marker_placed: false,
  street_numbers_visible: undefined,
  sign_orientation: 'installer_decides',
  sign_orientation_other: '',
  // Post
  post_type: 'Signature Pink Post',
  wood_panel_sign_build: false,
  wood_panel_materials: false,
  // Sign — nothing pre-selected (Ryan, 2026-09-15): agents were blowing
  // through the old 'at_property' default without saying where the sign was.
  sign_option: undefined,
  stored_sign_id: undefined,
  sign_description: '',
  sign_location: undefined,
  sign_pickup_address: '',
  // Riders
  riders: [],
  rider_pickup_location: undefined,
  // Wire Frame Signs
  wire_frame_quantity: 0,
  wire_frame_notes: undefined,
  // Solar Lighting
  solar_lighting_quantity: 0,
  // Second Post
  second_post_enabled: false,
  second_post_install_location: '',
  second_post_sign_option: 'none',
  second_post_stored_sign_id: undefined,
  second_post_sign_location: undefined,
  second_post_pickup_address: '',
  second_post_riders: [],
  second_post_rider_pickup_location: undefined,
  second_post_wire_frame_quantity: 0,
  second_post_solar_lighting_quantity: 0,
  // Lockbox
  lockbox_option: 'none',
  lockbox_type: undefined,
  lockbox_code: '',
  // Brochure box
  brochure_option: 'none',
  // Scheduling
  schedule_type: 'next_available',
  requested_date: undefined,
  // Payment
  payment_method_id: undefined,
  save_payment_method: false,
  // Team admin: agent attribution
  placed_for_agent_name: '',
}

export interface OrderWizardProps {
  inventory?: {
    signs: Array<{ id: string; description: string; size: string | null }>
    riders: Array<{ id: string; rider_type: string; quantity: number }>
    lockboxes: Array<{ id: string; lockbox_type: string; lockbox_type_name?: string; lockbox_code: string | null }>
    brochureBoxes: { quantity: number } | null
  }
  paymentMethods?: Array<{
    id: string
    card_brand: string | null
    card_last4: string | null
    nickname?: string | null
    is_default: boolean
  }>
  // When set, the order is placed on behalf of this user (admin / team_admin use).
  // Threaded through to the order POST so the order is owned by the agent
  // but charged to the actor (admin/team_admin).
  onBehalfOf?: string
  // TeamMember.id (NOT a User id) the order is being placed for in the
  // team_admin gate path. Persisted as `agentId` on the cart row so that on
  // edit, /api/inventory?member_id=<this> returns the agent's scoped
  // inventory instead of the team_admin's full pool. Separate from
  // onBehalfOf because TeamMembers aren't always Users.
  placedForMemberId?: string
  // The current user's role — used to enable team-admin specific UX
  // (cart by default, agent-name input on review step).
  currentUserRole?: string | null
  // Edit mode: reuse the full wizard to edit an existing order page-by-page.
  // When 'edit', `initialFormData` seeds every field from the existing order,
  // all steps are unlocked for free navigation, and the review step saves via
  // PATCH instead of creating a new order.
  mode?: 'create' | 'edit'
  orderId?: string
  // Edit mode passes a full OrderFormData; create mode may pass a partial
  // preset (e.g. a team_admin's selected agent name). Merged over defaults.
  initialFormData?: Partial<OrderFormData>
  editMeta?: {
    orderNumber: string
    originalTotal: number
    flatFeeBase?: number
    flatFeeFuel?: number
    /** The out-of-area fee this order is locked at (dollars). The edit route
     *  keeps it unless the address changes; the review step must show it. */
    lockedServiceAreaFee?: number
    /** Address as saved — an edit re-prices the fee only if this changes. */
    originalAddress?: { street: string; city: string; state: string; zip: string }
    /** Server's rule (lib/orders/service-area-lock.ts): an address edit keeps
     *  the locked fee instead of re-pricing it. */
    keepsLockedFee?: boolean
    /** Server's rule (keepsUnsplitServiceAreaFee): an invoice-account order
     *  placed before those split carries — and re-prices to — the WHOLE fee. */
    keepsUnsplitFee?: boolean
    /** Server's rule (keepsLegacyOwnPostTax): a pre-2026-12-30 taxed "My Own Post"
     *  order stays taxed on edit so note/date changes don't trigger phantom credits. */
    keepsLegacyOwnPostTax?: boolean
  }
  // Per-broker owned-lockbox install fee override ($0 for free-install teams).
  lockboxInstallFee?: number
  // Sign-pickup fee for the payer: 0 when their team has the waiver.
  pickupFee?: number
  // CR4: flat-fee account — review step shows the flat $66.07 breakdown.
  flatFee?: boolean
  // Payer is invoice-billing — words the out-of-area agreement for the
  // invoice (pickup half added to their next invoice instead of charged).
  invoiceBilling?: boolean
  // Broker billing: orders billed to this broker (see StepProps.billedTo).
  billedTo?: { name: string; invoice_billing: boolean } | null
  // When true, ReviewStep shows internal service-area breadcrumb info next
  // to the out-of-area fee (center name + drive minutes). Customer view
  // hides this to avoid confusion — e.g. "Bardstown ~51 min" on a
  // Harrodsburg install made customers think the install routed through
  // Bardstown. Admin edit shell passes true; customer + create paths leave
  // it undefined.
  adminView?: boolean
  // When set, the review step saves changes back to this cart row (replace,
  // not append) and runs the inventory-hold diff against the row's existing
  // holds. Threaded through to ReviewStep via StepProps.
  editingCartItemId?: string
}

export function OrderWizard({ inventory, paymentMethods, onBehalfOf, placedForMemberId, currentUserRole, mode = 'create', orderId, initialFormData, editMeta, lockboxInstallFee, pickupFee, flatFee, invoiceBilling, billedTo, adminView, editingCartItemId }: OrderWizardProps) {
  const isEdit = mode === 'edit'
  const [currentStep, setCurrentStep] = useState(0)
  // In edit mode (or cart-edit re-entry) every step has effectively been
  // "visited" so the user can jump straight to any page. Without this, cart
  // edit dumps the user on step 1 and forces them to Continue through each
  // step just to fix a single field.
  const [highestStep, setHighestStep] = useState(isEdit || editingCartItemId ? steps.length - 1 : 0)
  // Merge any provided initial data over the defaults. Edit mode passes a full
  // OrderFormData (merge is a no-op over it); create mode may pass a partial
  // preset (e.g. a team_admin's selected agent name).
  const [formData, setFormData] = useState<OrderFormData>(
    initialFormData ? { ...defaultFormData, ...initialFormData } : defaultFormData
  )
  // Captured once from the order/cart row this wizard opened on. Steps remount
  // on every navigation, so they can't hold their own "what did this start as"
  // state — see the StepProps docs for both of these.
  const [placedAsOpenHouse] = useState(() => initialFormData?.post_type === 'open_house')
  const originalRequestedDate = isEdit ? initialFormData?.requested_date : undefined
  const [isSubmitting, setIsSubmitting] = useState(false)

  const updateFormData = useCallback((updates: Partial<OrderFormData>) => {
    setFormData((prev) => ({ ...prev, ...updates }))
  }, [])

  // Scroll the window to the top whenever the step changes so customers don't
  // land halfway down the next step (e.g. mid-way through the Post options).
  const scrollToTop = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
  }, [])

  const goToNextStep = useCallback(() => {
    if (currentStep < steps.length - 1) {
      const nextStep = currentStep + 1
      setCurrentStep(nextStep)
      setHighestStep((prev) => Math.max(prev, nextStep))
      scrollToTop()
    }
  }, [currentStep, scrollToTop])

  const goToPreviousStep = useCallback(() => {
    if (currentStep > 0) {
      setCurrentStep((prev) => prev - 1)
      scrollToTop()
    }
  }, [currentStep, scrollToTop])

  const goToStep = useCallback((stepIndex: number) => {
    // Allow going to any step that has been visited (up to highestStep)
    if (stepIndex <= highestStep) {
      setCurrentStep(stepIndex)
      scrollToTop()
    }
  }, [highestStep, scrollToTop])

  const canProceed = useCallback(() => {
    const step = steps[currentStep]
    switch (step.id) {
      case 'property':
        const gateCodeValid = !formData.is_gated_community || formData.gate_code
        const orientationValid = formData.sign_orientation !== 'other' || formData.sign_orientation_other
        // Deliberately un-defaulted (Ryan 2026-08-31): the agent must pick
        // yes or no; a pre-answered button gets blown through.
        const streetNumbersAnswered = formData.street_numbers_visible !== undefined
        return (
          formData.property_type &&
          formData.property_address &&
          formData.property_city &&
          formData.property_zip &&
          formData.sign_orientation &&
          streetNumbersAnswered &&
          gateCodeValid &&
          orientationValid
        )
      case 'post':
        return true // Post is now optional
      case 'sign':
        // If "from inventory" is selected, customer must pick which specific sign
        if (formData.sign_option === 'stored' && !formData.stored_sign_id) return false
        // Nothing pre-selected, and the at-property tile needs its dropdown
        // (and, for a pickup, the address) answered too.
        return signChoiceProblem({ ...formData, second_post_enabled: false }) === null
      case 'second-post':
        if (!formData.second_post_enabled) return true
        // 'stored' with no sign picked used to pass and emit a storage sign
        // line with no customer_sign_id.
        if (formData.second_post_sign_option === 'stored' && !formData.second_post_stored_sign_id) return false
        if (
          formData.second_post_riders.some(r => r.source === 'at_property') &&
          !formData.second_post_rider_pickup_location?.trim()
        ) {
          return false
        }
        return signChoiceProblem(formData) === null
      case 'rider':
        // Any "Pickup/At property" rider needs a pickup location before leaving
        // the step — stops agents from typing into a custom-field rider (Acres /
        // Car Garage) and tapping Continue before the "I meant to rent" pop-up
        // gets seen (Ryan, Slack 2026-12-10).
        if (
          formData.riders.some(r => r.source === 'at_property') &&
          !formData.rider_pickup_location?.trim()
        ) {
          return false
        }
        return true
      case 'brochure':
        return true // Optional steps
      case 'lockbox':
        // The step itself stays optional ("No lockbox needed" proceeds), but
        // once a lockbox IS on the order we always need a way into it. Agents
        // were skipping the old optional code box and Pink Posts had to chase
        // them down for it (Ryan, 2026-07-24) — there's no case where some
        // code isn't needed, so it gates Continue for every lockbox choice.
        if (formData.lockbox_option === 'none') return true
        // Inventory route: a specific lockbox has to be picked, not just the
        // bubble opened.
        if (
          (formData.lockbox_option === 'sentrilock' || formData.lockbox_option === 'mechanical_own') &&
          !formData.customer_lockbox_id
        ) {
          return false
        }
        return !!formData.lockbox_code?.trim()
      case 'scheduling':
        // Only "specific_date" needs a date chosen. next_available and
        // expedited (same-day) proceed without one — previously expedited had
        // no requested_date so this returned false and disabled Continue.
        if (formData.schedule_type !== 'specific_date') return true
        if (!formData.requested_date) return false
        if (
          formData.requested_date !== originalRequestedDate &&
          (isClosedDay(formData.requested_date) || formData.requested_date < toDateStr(getNextAvailableDate()))
        ) {
          return false
        }
        return true
      case 'review':
        return true
      default:
        return true
    }
  }, [currentStep, formData, originalRequestedDate])

  const CurrentStepComponent = steps[currentStep].component

  return (
    <div className="max-w-4xl mx-auto">
      {/* Progress Steps - Mobile: simplified, Desktop: full */}
      <div className="mb-8">
        {/* Mobile Progress Bar */}
        <div className="md:hidden">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-medium text-gray-900">
              Step {currentStep + 1} of {steps.length}
            </span>
            <span className="text-sm text-pink-600 font-medium">
              {steps[currentStep].title}
            </span>
          </div>
          <div className="h-2 bg-gray-200 rounded-full overflow-hidden">
            <div
              className="h-full bg-pink-500 transition-all duration-300"
              style={{ width: `${((highestStep + 1) / steps.length) * 100}%` }}
            />
          </div>
          {/* Mobile step dots for quick navigation */}
          <div className="flex justify-center gap-1.5 mt-2">
            {steps.map((_, index) => (
              <button
                key={index}
                type="button"
                onClick={() => goToStep(index)}
                disabled={index > highestStep}
                className={`w-2.5 h-2.5 rounded-full transition-all ${
                  index === currentStep
                    ? 'bg-pink-500 scale-125'
                    : index <= highestStep
                    ? 'bg-pink-300 hover:bg-pink-400 cursor-pointer'
                    : 'bg-gray-200 cursor-not-allowed'
                }`}
              />
            ))}
          </div>
        </div>

        {/* Desktop Step Indicator */}
        <div className="hidden md:flex items-center justify-between">
          {steps.map((step, index) => (
            <div
              key={step.id}
              className={`flex items-center ${index < steps.length - 1 ? 'flex-1' : ''}`}
            >
              <div className="relative flex items-center justify-center">
                <button
                  type="button"
                  onClick={() => goToStep(index)}
                  disabled={index > highestStep}
                  className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-medium transition-all ${
                    index === currentStep
                      ? 'bg-pink-500 text-white ring-4 ring-pink-200'
                      : index <= highestStep
                      ? 'bg-pink-500 text-white hover:bg-pink-600 cursor-pointer'
                      : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                  }`}
                >
                  {index < currentStep && index <= highestStep ? (
                    <Check className="w-5 h-5" />
                  ) : (
                    index + 1
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => goToStep(index)}
                  disabled={index > highestStep}
                  className={`absolute -bottom-6 whitespace-nowrap text-xs transition-colors ${
                    index === currentStep
                      ? 'text-gray-900 font-semibold'
                      : index <= highestStep
                      ? 'text-gray-900 hover:text-pink-600 cursor-pointer'
                      : 'text-gray-400 cursor-not-allowed'
                  }`}
                >
                  {step.title}
                </button>
              </div>
              {index < steps.length - 1 && (
                <div
                  className={`flex-1 h-0.5 mx-2 ${
                    index < highestStep ? 'bg-pink-500' : 'bg-gray-200'
                  }`}
                />
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Step Content */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-4 sm:p-6 md:p-8 mt-4 md:mt-12">
        <AnimatePresence mode="wait">
          <motion.div
            key={currentStep}
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            transition={{ duration: 0.3 }}
          >
            <CurrentStepComponent
              formData={formData}
              updateFormData={updateFormData}
              inventory={inventory}
              paymentMethods={paymentMethods}
              isSubmitting={isSubmitting}
              setIsSubmitting={setIsSubmitting}
              onBehalfOf={onBehalfOf}
              placedForMemberId={placedForMemberId}
              currentUserRole={currentUserRole}
              mode={mode}
              orderId={orderId}
              originalRequestedDate={originalRequestedDate}
              placedAsOpenHouse={placedAsOpenHouse}
              editMeta={editMeta}
              lockboxInstallFee={lockboxInstallFee}
              pickupFee={pickupFee}
              flatFee={flatFee}
              invoiceBilling={invoiceBilling}
              billedTo={billedTo}
              adminView={adminView}
              editingCartItemId={editingCartItemId}
            />
          </motion.div>
        </AnimatePresence>

        {/* Navigation */}
        <div className="flex justify-between mt-8 pt-6 border-t border-gray-100">
          <Button
            variant="outline"
            onClick={goToPreviousStep}
            disabled={currentStep === 0}
            className="gap-2"
          >
            <ChevronLeft className="w-4 h-4" />
            Back
          </Button>

          {currentStep < steps.length - 1 ? (
            <Button
              onClick={goToNextStep}
              disabled={!canProceed()}
              className="gap-2"
            >
              Continue
              <ChevronRight className="w-4 h-4" />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
