import { APIError } from 'openai';
import { withoutTemporalBookingAttribute } from './booking-operation-reference';

export type AiFailureCategory =
  | 'TIMEOUT'
  | 'RATE_LIMIT'
  | 'PROVIDER_UNAVAILABLE'
  | 'NETWORK'
  | 'AUTHENTICATION'
  | 'SAFETY_BLOCK'
  | 'MALFORMED_RESPONSE'
  | 'INVALID_REQUEST'
  | 'NOT_FOUND'
  | 'BILLING'
  // Managed-spend and managed-delivery outcomes (truthful, content-free; never shown to customers).
  | 'MANAGED_SPEND_REFUSED'
  | 'BUDGET_REFUSED'
  | 'RESERVATION_UNCERTAIN'
  | 'INVALID_PERMIT'
  | 'PROVIDER_FAILURE'
  | 'RECEIPT_INVALID'
  | 'SETTLEMENT_UNCERTAIN'
  | 'UNSAFE_OUTPUT'
  | 'MANAGED_STAGE_UNAVAILABLE'
  | 'DELIVERY_REFUSED'
  | 'AMBIGUOUS_DELIVERY'
  | 'INTAKE_FINALIZATION_FAILED'
  | 'UNKNOWN';

export class AiReliabilityError extends Error {
  constructor(
    public readonly category: AiFailureCategory,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'AiReliabilityError';
  }
}

export function classifyAiFailure(error: unknown): AiFailureCategory {
  if (error instanceof AiReliabilityError) return error.category;
  // OpenAI SDK HTTP status takes precedence over incidental words in its message.
  // Existing retryable categories and retry policy remain unchanged.
  if (error instanceof APIError) {
    if (error.status === 400 || error.status === 422) return 'INVALID_REQUEST';
    if (error.status === 401 || error.status === 403) return 'AUTHENTICATION';
    if (error.status === 404) return 'NOT_FOUND';
    if (error.status === 402) return 'BILLING';
    if (error.status === 429) return 'RATE_LIMIT';
  }
  // The owner-canary managed-spend guard: a deliberate financial refusal, not an unknown AI failure.
  if (error instanceof Error && error.message === 'owner_canary_unmanaged_ai') return 'MANAGED_SPEND_REFUSED';
  const status = Number((error as any)?.status || (error as any)?.code || (error as any)?.response?.status);
  const message = String((error as any)?.message || error || '').toLowerCase();
  if (message.includes('timeout') || message.includes('timed out') || message.includes('abort')) return 'TIMEOUT';
  if (status === 429 || message.includes('429') || message.includes('quota') || message.includes('resource_exhausted')) return 'RATE_LIMIT';
  if (status === 502 || status === 503 || status === 504 || message.includes('unavailable') || message.includes('high demand')) return 'PROVIDER_UNAVAILABLE';
  if (status === 401 || status === 403 || message.includes('api key') || message.includes('unauthorized')) return 'AUTHENTICATION';
  if (message.includes('safety') || message.includes('blocked') || message.includes('prohibited')) return 'SAFETY_BLOCK';
  if (message.includes('network') || message.includes('fetch failed') || message.includes('econnreset') || message.includes('enotfound')) return 'NETWORK';
  return 'UNKNOWN';
}

export function isRetryableAiFailure(category: AiFailureCategory): boolean {
  // A Promise.race timeout cannot prove that the original provider call was
  // cancelled. Do not start a second request while the first may still be live.
  return category === 'RATE_LIMIT' || category === 'PROVIDER_UNAVAILABLE' || category === 'NETWORK';
}

export function normalizeAiResponseText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export async function runAiProviderRequest<T>(options: {
  invoke: (attempt: number, signal?: AbortSignal) => Promise<T>;
  timeoutMs: number;
  cancelOnTimeout?: boolean;
  signal?: AbortSignal;
  deadlineAt?: number;
  retryDelayMs?: number;
  beforeRetry?: (category: AiFailureCategory) => void | Promise<void>;
  onAttemptComplete?: (event: {
    attempt: number;
    durationMs: number;
    ok: boolean;
    category?: AiFailureCategory;
  }) => void;
}): Promise<T> {
  const timeoutMs = Math.max(1, options.timeoutMs);
  for (let attempt = 1; attempt <= 2; attempt++) {
    options.signal?.throwIfAborted();
    if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
      throw new AiReliabilityError('TIMEOUT', 'AI provider request timed out');
    const startedAt = Date.now();
    const controller = options.cancelOnTimeout || options.signal ? new AbortController() : undefined;
    const signal = options.signal && controller ? AbortSignal.any([options.signal, controller.signal]) : controller?.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new AiReliabilityError('TIMEOUT', 'AI provider request timed out');
          // Settle the deadline first: an abort must not turn TIMEOUT into a
          // retryable network failure, or allow a late result to become success.
          reject(error);
          controller?.abort(error);
        }, Math.min(timeoutMs, options.deadlineAt === undefined ? timeoutMs : Math.max(0, options.deadlineAt - Date.now())));
      });
      const cancelled = new Promise<never>((_, reject) => {
        if (!options.signal) return;
        abort = () => reject(options.signal!.reason);
        options.signal.addEventListener('abort', abort, { once: true });
      });
      const result = await Promise.race([options.invoke(attempt, signal), timeout, cancelled]);
      // Absolute ownership is authoritative even if an event-loop stall delayed the timer.
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
        const error = new AiReliabilityError('TIMEOUT', 'AI provider request timed out');
        controller?.abort(error); throw error;
      }
      options.onAttemptComplete?.({ attempt, durationMs: Date.now() - startedAt, ok: true });
      return result;
    } catch (error) {
      const category = classifyAiFailure(error);
      options.onAttemptComplete?.({ attempt, durationMs: Date.now() - startedAt, ok: false, category });
      if (options.signal?.aborted || attempt === 2 || !isRetryableAiFailure(category)) {
        throw error instanceof AiReliabilityError
          ? error
          : new AiReliabilityError(category, `AI provider request failed (${category})`, error);
      }
      await options.beforeRetry?.(category);
      const retryDelayMs = Math.max(0, options.retryDelayMs || 0);
      if (retryDelayMs) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) options.signal?.removeEventListener('abort', abort);
    }
  }
  throw new AiReliabilityError('UNKNOWN', 'AI provider request failed');
}

export function containsUnverifiedBookingSuccessClaim(text: string): boolean {
  const value = String(text || '').normalize('NFKC');
  const lower = value.toLowerCase();
  const explicitNonSuccess =
    /\b(?:not|isn'?t|wasn'?t|could not|couldn'?t|unable to)\b.{0,35}\b(?:booked|confirmed|reserved|created|secured|verify|verified)\b/i.test(lower) ||
    /\b(?:inte|ej|kunde inte)\b.{0,35}\b(?:bokad|bekräftad|reserverad|verifiera|verifierad)\b/i.test(lower) ||
    /(?:تأیید نشده|رزرو نشده|ثبت نشد|نتوانستم.{0,25}(?:تأیید|ثبت|رزرو))/u.test(value) ||
    /(?:لم يتم.{0,25}(?:الحجز|التأكيد)|تعذر.{0,25}(?:الحجز|التأكيد|التحقق))/u.test(value);
  if (explicitNonSuccess) return false;
  // A temporal reference to an existing appointment is not a claim that this
  // turn booked it. Remove only the attributive state word, retaining the noun
  // so an independent assertion ("your appointment is confirmed") still vetoes.
  const operationProbe = withoutTemporalBookingAttribute(lower);
  return (
    /\b(?:appointment|booking|slot|time)\b.{0,40}\b(?:booked|confirmed|reserved|created|secured)\b/i.test(operationProbe) ||
    /\b(?:booked|confirmed|reserved|created|secured)\b.{0,40}\b(?:appointment|booking|slot|time)\b/i.test(operationProbe) ||
    /\b(?:din\s+)?(?:tid|bokning)\b.{0,35}\b(?:bokad|bekräftad|reserverad)\b/i.test(lower) ||
    /\b(?:termin|buchung)\b.{0,35}\b(?:gebucht|bestätigt|reserviert)\b/i.test(lower) ||
    /\b(?:cita|reserva)\b.{0,35}\b(?:reservada|confirmada|creada)\b/i.test(lower) ||
    /(?:وقت|نوبت|رزرو).{0,30}(?:رزرو شد|ثبت شد|تأیید شد|قطعی شد)/u.test(value) ||
    /(?:تم\s+(?:حجز|تأكيد)|موعدك.{0,25}(?:محجوز|مؤكد))/u.test(operationProbe)
  );
}

export type BookingOperationResult =
  | {
      ok: true;
      bookingId: string | number;
      businessId: string | number;
      serviceName: string;
      startTime: string;
      customerName?: string;
      customerPhone?: string;
      sourceChannel: string;
    }
  | {
      ok: false;
      code:
        | 'VALIDATION_FAILED'
        | 'MISSING_CUSTOMER_DETAILS'
        | 'SLOT_UNAVAILABLE'
        | 'PROVIDER_FAILED'
        | 'PROVIDER_VERIFICATION_FAILED'
        | 'DATABASE_FAILED'
        | 'DATABASE_VERIFICATION_FAILED'
        | 'IDEMPOTENCY_FAILED'
        | 'TIMEOUT'
        | 'UNKNOWN';
    };

export function createBookingOperationResult(input: {
  calendarCreated: boolean;
  calendarVerified: boolean;
  databaseInserted: boolean;
  databaseVerified: boolean;
  settlementRecorded: boolean;
  bookingId?: string | number | null;
  businessId?: string | number | null;
  serviceName?: string | null;
  startTime?: string | null;
  customerName?: string;
  customerPhone?: string;
  sourceChannel?: string | null;
}): BookingOperationResult {
  if (!input.calendarCreated) return { ok: false, code: 'PROVIDER_FAILED' };
  if (!input.calendarVerified) return { ok: false, code: 'PROVIDER_VERIFICATION_FAILED' };
  if (!input.databaseInserted) return { ok: false, code: 'DATABASE_FAILED' };
  if (!input.databaseVerified) return { ok: false, code: 'DATABASE_VERIFICATION_FAILED' };
  if (!input.settlementRecorded) return { ok: false, code: 'IDEMPOTENCY_FAILED' };
  if (
    input.bookingId === null || input.bookingId === undefined ||
    input.businessId === null || input.businessId === undefined ||
    !input.serviceName || !input.startTime || !input.sourceChannel
  ) {
    return { ok: false, code: 'VALIDATION_FAILED' };
  }
  return {
    ok: true,
    bookingId: input.bookingId,
    businessId: input.businessId,
    serviceName: input.serviceName,
    startTime: input.startTime,
    customerName: input.customerName,
    customerPhone: input.customerPhone,
    sourceChannel: input.sourceChannel,
  };
}
