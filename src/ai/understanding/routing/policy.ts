import { BOOKING_INTENTS, INFORMATION_INTENTS, MUTATION_INTENTS, type RoutingIntent, type RoutingUnderstanding } from './contract';

/** Channel-independent context. Only booking-state facts; no message content. */
export type RoutingContext = Readonly<{
  activeBooking: null | Readonly<{ phase: string; awaitingConfirmation: boolean }>;
  /** The booking waits only because the customer asked something in between (they did not stop it themselves). */
  resumable?: boolean;
  /** Authoritative state check: these exact words choose one of the times this conversation was offered. */
  choosesOfferedTime?: (words: string) => boolean;
  /** The whole message is a plain "yes" (host-detected): no time, condition, other wish or refusal in it. */
  plainYes?: boolean;
  /** The booking engine's own rules already read this exact message as consent to the selected time ("yes, book it"). */
  confirmsWaitingTime?: boolean;
  /** The time is agreed and the booking waits only for the customer's name or phone number. */
  awaitsContact?: boolean;
}>;
/** Existing deterministic signals, reported for comparison and fallback. */
export type LegacySignals = Readonly<{ knowledgeAdmitted: boolean; explicitAction: boolean }>;
export type ClassifierOutcome =
  | Readonly<{ kind: 'ok'; value: RoutingUnderstanding }>
  | Readonly<{ kind: 'unavailable'; reason: 'disabled' | 'not_eligible' | 'not_accounted' | 'budget_refused' | 'timeout' | 'provider_error' | 'invalid' }>;

export type RouteLane = 'knowledge' | 'booking' | 'mixed' | 'general' | 'clarify' | 'legacy';
export type RouteDecision = Readonly<{
  lane: RouteLane;
  /** knowledge: admit to evidence lane; deny: never admit this turn to knowledge; null: legacy predicates decide. */
  knowledge: 'admit' | 'deny' | null;
  preserveBookingState: boolean;
  order: readonly ('knowledge' | 'booking')[];
  reason: string;
  clarificationCandidates?: readonly string[];
  /** Mixed lane only: semantic split of the customer's own words (information span -> knowledge; booking span -> Booking Engine). */
  parts?: Readonly<{ informationSpan: string; bookingSpan: string; informationQuestion: string }>;
  /** Booking and mixed lanes: Sol's structured booking intent for the booking text (service words verbatim or null). */
  booking?: Readonly<{ intent: RoutingIntent; serviceMention: string | null; affirmative: boolean;
    serviceSelection?: import('../../service-selection').ServiceSelectionProposal }>;
  /** Continuation decisions only: the listed service this turn names, for a booking that is waiting for one. Never intent or consent. */
  serviceAnswer?: Readonly<{ serviceMention: string; serviceSelection: import('../../service-selection').ServiceSelectionProposal }>;
  /** The customer goes on with the booking in progress. It lets a booking that waited for an answered question proceed; never consent. */
  continuesBooking?: true;
  /** With continuesBooking: the customer clearly accepts going on with the waiting booking, in any wording, and asks for or names nothing
   * else. A time kept earlier may be shown again for confirmation; it is never consent to book. */
  acceptsGoingOn?: true;
  /** The booking engine asked to confirm one selected time and the customer clearly says yes, in any wording, and says nothing else. The
   * engine still applies its own checks to the words, the owned slot and the calendar. Never set while the booking waits for something else. */
  consentsToPending?: true;
  /** The booking waits for contact details and the customer only said yes: the words are no name or number, and the details are asked again. */
  acknowledgesOnly?: true;
  /** The customer's own words for why they cancel, given together with the cancellation request. A note for the business and a reason not to
   * ask again; it never cancels anything: the appointment is still found, shown and confirmed. */
  cancellationReason?: string;
  /** Confirmation decisions only: the customer accepts what is pending and asks for nothing else. It may keep the pending slot; it never
   * confirms or books anything (the booking state machine still decides that from the customer's own words). */
  affirmsPending?: true;
  /** The customer turned the pending question down and asked for nothing else. Never a mutation. */
  declinesPending?: true;
  /** Knowledge lane only: Sol's standalone restatement (references resolved from history) when it differs from the message. An aid for
   * the Reference Engine; the customer's original words always travel with it and prevail. */
  interpretation?: string;
  /** Knowledge lane, routing-v3 only: Sol's configured-attribute proposal (untrusted; bound deterministically before any use). */
  information?: Readonly<{ serviceMention: string; attributes: readonly ('price' | 'duration')[]; otherNeeds: boolean;
    /** routing-v4 only: Sol's customer-premise proposal (untrusted; validated against the customer's words before it is sealed). */
    premise?: import('../../grounded-premise').PremiseProposal; requirements?: readonly import('../../mixed-requirement-partition').RequirementSpan[];
    /** Closed-set service selection v1 (offered inventory only): untrusted, validated against the inventory before any use. */
    serviceSelection?: import('../../service-selection').ServiceSelectionProposal }>;
  /** Clarify lane from service selection only: catalog names (authoritative tenant data, never model text) to ask about. */
  serviceClarification?: readonly string[];
}>;

/** Necessary, never sufficient: structural and contextual checks must also pass. */
export const ROUTING_MIN_CONFIDENCE = 0.8;

const legacy = (reason: string): RouteDecision => Object.freeze({ lane: 'legacy', knowledge: null, preserveBookingState: true, order: Object.freeze([]), reason });
const decision = (lane: RouteLane, knowledge: RouteDecision['knowledge'], preserve: boolean, order: RouteDecision['order'], reason: string): RouteDecision =>
  Object.freeze({ lane, knowledge, preserveBookingState: preserve, order: Object.freeze([...order]), reason });

/**
 * Pure routing policy. Fail-closed rules:
 * - provider failure / low confidence / invalid output -> existing legacy behavior (no new route);
 * - contradictory or unsupported action intent -> clarify (never a mutation route, never knowledge);
 * - information never becomes a booking route; a booking route only hands the turn to the
 *   Booking Engine, which keeps all existing validations and confirmations.
 */
export function decideRoute(outcome: ClassifierOutcome, context: RoutingContext, _legacy: LegacySignals): RouteDecision {
  if (outcome.kind !== 'ok') return legacy(`unavailable:${outcome.reason}`);
  const u = outcome.value, active = context.activeBooking;
  // A plain "yes" while the booking waits only because a question was answered goes on with it, also when the classifier finds it unclear or
  // merely social. The booking shows its current step again; nothing is chosen, confirmed or booked by this.
  if (active && context.resumable && context.plainYes && (u.confidence < ROUTING_MIN_CONFIDENCE || ['clarification', 'general_conversation'].includes(u.primaryIntent)))
    return Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'plain_yes_resumes_booking'), continuesBooking: true as const, acceptsGoingOn: true as const });
  if (u.confidence < ROUTING_MIN_CONFIDENCE) return legacy('low_confidence');
  const intents = new Set<RoutingIntent>([u.primaryIntent, ...u.secondaryIntents]);
  const hasInfo = [...intents].some(i => INFORMATION_INTENTS.has(i));
  const hasBooking = [...intents].some(i => BOOKING_INTENTS.has(i));

  if (u.primaryIntent === 'clarification') {
    const clarify = decision('clarify', 'deny', true, [], 'model_clarification');
    return u.clarificationCandidates ? Object.freeze({ ...clarify, clarificationCandidates: u.clarificationCandidates }) : clarify;
  }
  // A separately evidenced lookup stays read-only even when the classifier
  // also suggests a new booking. This turn can never start that booking.
  if (intents.has('booking_lookup') && !intents.has('reschedule') && !intents.has('cancellation') &&
      u.confirmation === 'none' && u.evidence.some(entry => entry.intent === 'booking_lookup')) {
    return Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'existing_appointment_lookup'),
      booking: { intent: 'booking_lookup' as const, serviceMention: null, affirmative: false } });
  }
  if (u.primaryIntent === 'mixed') {
    // Checking available times for the requested booking is a calendar step.
    const booking = u.bookingRequest;
    if (intents.size === 3 && intents.has('new_booking') && intents.has('availability') &&
        u.asksInformation && u.requestsMutation && u.confirmation === 'none' && booking?.affirmative) {
      return Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'booking_with_availability'),
        booking: { ...booking, intent: 'availability' as const } });
    }
    if (!hasInfo || !hasBooking || !u.asksInformation) return decision('clarify', 'deny', true, [], 'mixed_incomplete');
    if (!u.mixedParts) return decision('clarify', 'deny', true, [], 'mixed_without_parts');
    // Semantic parts are routing aids for a fresh, affirmative, unconditional booking START only. A non-affirmative (negated, conditional,
    // hypothetical) booking part, or any other booking operation, keeps the full message on the existing path (consent stays whole).
    const b = u.bookingRequest;
    // A clear choice of one offered time next to a question: the question is answered now and the choice is kept for the next turn.
    if (b?.affirmative && b.intent === 'booking_continuation' && active && u.continuesActiveBooking && context.choosesOfferedTime?.(u.mixedParts.bookingSpan))
      return Object.freeze({ ...decision('mixed', null, true, ['knowledge', 'booking'], 'mixed_information_with_offered_time'), parts: u.mixedParts, booking: b });
    if (!b || !b.affirmative || !['new_booking', 'availability'].includes(b.intent)) return legacy('mixed_requires_full_message');
    return Object.freeze({ ...decision('mixed', null, true, ['knowledge', 'booking'], 'mixed_information_then_booking'), parts: u.mixedParts,
      ...(u.bookingRequest ? { booking: u.bookingRequest } : {}) });
  }
  if (INFORMATION_INTENTS.has(u.primaryIntent)) {
    // An informational reading that also requests a mutation is contradictory.
    // Withholding consent ("don't book yet, how long is it?") requests nothing: the question is answered and the booking keeps waiting.
    const withheld = u.confirmation === 'rejected';
    const conflict = u.requestsMutation ? 'mutation_requested' : u.confirmation === 'affirmed' ? 'confirmation_affirmed'
      : [...intents].some(i => MUTATION_INTENTS.has(i) && !(withheld && i === 'confirmation')) ? 'action_intent' : null;
    if (conflict) return decision('clarify', 'deny', true, [], `information_with_action_conflict:${conflict}`);
    if (!u.asksInformation) return legacy('information_without_question');
    // The caller compares it with the exact question text and carries it only when it differs.
    return Object.freeze({ ...decision('knowledge', 'admit', true, ['knowledge'], active ? 'information_interruption_preserving_booking' : 'information'),
      ...(u.resolvedQuestion ? { interpretation: u.resolvedQuestion } : {}), ...(u.informationRequest ? { information: u.informationRequest } : {}) });
  }
  const consents = u.confirmation === 'affirmed' && active?.awaitingConfirmation === true && !context.resumable && !u.asksInformation && !hasInfo &&
    !u.bookingRequest?.serviceMention && [...intents].every(i => ['confirmation', 'booking_continuation', 'new_booking'].includes(i))
    ? { consentsToPending: true as const } : {};
  const acknowledges = u.confirmation === 'affirmed' && !!active && context.awaitsContact === true && !u.asksInformation && intents.size === 1
    ? { acknowledgesOnly: true as const } : {};
  if (u.primaryIntent === 'confirmation') {
    // "Yes, please" after an answered question accepts going on with the waiting booking; there is no slot to confirm yet.
    if (u.confirmation === 'affirmed' && active && !(active.awaitingConfirmation && context.confirmsWaitingTime) && context.resumable && intents.size === 1)
      return Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'acceptance_resumes_booking'), continuesBooking: true as const, acceptsGoingOn: true as const, ...acknowledges });
    if (acknowledges.acknowledgesOnly)
      return Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'acknowledgement_while_contact_is_missing'), continuesBooking: true as const, ...acknowledges });
    if (u.confirmation === 'none' || !active?.awaitingConfirmation) return decision('clarify', 'deny', true, [], 'confirmation_without_pending_confirmation');
    if (hasInfo) return decision('clarify', 'deny', true, [], 'confirmation_with_information_conflict');
    const confirmed = decision('booking', 'deny', true, ['booking'], 'confirmation_to_booking_engine');
    if (intents.size !== 1) return confirmed;
    return u.confirmation === 'affirmed' ? Object.freeze({ ...confirmed, affirmsPending: true as const, ...consents })
      : u.requestsMutation ? confirmed : Object.freeze({ ...confirmed, declinesPending: true as const });
  }
  if (u.primaryIntent === 'booking_continuation') {
    if (!active || !u.continuesActiveBooking) return decision('clarify', 'deny', true, [], 'continuation_without_active_booking');
    const named = u.bookingRequest, accepts = context.resumable && named?.affirmative && !named.serviceMention && !u.asksInformation && !hasInfo && u.confirmation !== 'rejected';
    const continued = Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'booking_continuation'), continuesBooking: true as const,
      ...(accepts ? { acceptsGoingOn: true as const } : {}), ...consents });
    return named?.serviceMention && named.serviceSelection ? Object.freeze({ ...continued,
      serviceAnswer: Object.freeze({ serviceMention: named.serviceMention, serviceSelection: named.serviceSelection }) }) : continued;
  }
  if (BOOKING_INTENTS.has(u.primaryIntent)) {
    // A booking-labelled question that requests nothing is a policy question mislabelled: contradictory.
    if (MUTATION_INTENTS.has(u.primaryIntent) && !u.requestsMutation) return decision('clarify', 'deny', true, [], 'action_label_without_request');
    if (hasInfo) {
      // Booking-goal continuity (Phase 6C): an explicit, affirmative, fresh new-booking request that names no service, with no
      // booking in progress, is a booking goal whose information half is service guidance. The Booking Engine's own service-choice
      // step retains that goal (awaiting_service: no service, date or slot selected; nothing reserved or confirmed) and presents the
      // configured catalog; a neutral clarification would discard the goal. Every other combination stays a clarification.
      const b = u.bookingRequest;
      if (!active && u.primaryIntent === 'new_booking' && u.requestsMutation && u.confirmation === 'none' && !u.continuesActiveBooking &&
          b?.intent === 'new_booking' && b.affirmative && !b.serviceMention)
        return Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'booking_goal_with_service_guidance'), booking: b });
      return decision('clarify', 'deny', true, [], 'booking_with_information_conflict');
    }
    const reasons = u.primaryIntent === 'cancellation' ? u.evidence.filter(entry => entry.intent === 'general_conversation') : [];
    return Object.freeze({ ...decision('booking', 'deny', true, ['booking'], 'booking_engine'), ...(u.bookingRequest ? { booking: u.bookingRequest } : {}), ...consents,
      ...(reasons.length === 1 ? { cancellationReason: reasons[0].quote } : {}) });
  }
  if (u.primaryIntent === 'general_conversation') {
    if (u.requestsMutation) return decision('clarify', 'deny', true, [], 'general_with_action_conflict');
    return decision('general', 'deny', true, [], 'general_conversation');
  }
  return legacy('unhandled');
}
