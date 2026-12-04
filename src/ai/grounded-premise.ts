/**
 * grounded-reasoning-v1 customer-premise wire shape (dependency-free). Shared by the routing contract (routing-v4 proposal), the sealed
 * configured semantic contract and src/ai/grounded-reasoning.ts. Structure only: anchoring and value checks live in grounded-reasoning.ts.
 */
export const DURATION_UNITS = ['minute', 'hour'] as const;
export type DurationUnit = typeof DURATION_UNITS[number];
const UNIT_MINUTES: Record<DurationUnit, number> = { minute: 1, hour: 60 };
/** Longest premise considered (one day). Larger values are not a service-fit question and fail closed. */
export const MAX_PREMISE_MINUTES = 1440;
export const PREMISE_QUOTE_MAX = 120;

/** Semantic role of a customer quantity. Only `available_time` participates in a duration-fit conclusion in this phase. */
export const PREMISE_ROLES = ['available_time', 'desired_time', 'arrival_delay', 'service_duration_claim', 'other'] as const;
export type PremiseRole = typeof PREMISE_ROLES[number];
/** The comparison the customer asks for. `none`: the quantity is context, not the subject of the question. */
export const PREMISE_COMPARISONS = ['fits_within', 'none'] as const;
export type PremiseComparison = typeof PREMISE_COMPARISONS[number];
/** stated: a definite quantity. hedged ("maybe 20 minutes"): not a basis for a definite conclusion. ambiguous: several candidate quantities. */
export const PREMISE_CERTAINTIES = ['stated', 'hedged', 'ambiguous'] as const;
export type PremiseCertainty = typeof PREMISE_CERTAINTIES[number];

/** The model's (untrusted) premise proposal, as carried by routing-v4 and sealed in the configured semantic contract. */
export type PremiseProposal = Readonly<{
  quote: string; role: PremiseRole; amount: number; unit: DurationUnit; comparison: PremiseComparison; certainty: PremiseCertainty;
}>;

export function durationMinutes(amount: unknown, unit: unknown): number | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || !(DURATION_UNITS as readonly unknown[]).includes(unit)) return null;
  const minutes = amount * UNIT_MINUTES[unit as DurationUnit];
  return Number.isInteger(minutes) && minutes > 0 && minutes <= MAX_PREMISE_MINUTES ? minutes : null;
}

/** Structural decode of an untrusted premise proposal. Anything outside the closed contract is absent, never repaired. */
export function decodePremiseProposal(raw: unknown): PremiseProposal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).sort().join() !== 'amount,certainty,comparison,quote,role,unit') return null;
  if (typeof r.quote !== 'string' || !r.quote.trim() || r.quote.length > PREMISE_QUOTE_MAX || r.quote !== r.quote.trim() ||
    !(PREMISE_ROLES as readonly unknown[]).includes(r.role) || !(PREMISE_COMPARISONS as readonly unknown[]).includes(r.comparison) ||
    !(PREMISE_CERTAINTIES as readonly unknown[]).includes(r.certainty) || durationMinutes(r.amount, r.unit) === null) return null;
  return Object.freeze({ quote: r.quote, role: r.role as PremiseRole, amount: r.amount as number, unit: r.unit as DurationUnit,
    comparison: r.comparison as PremiseComparison, certainty: r.certainty as PremiseCertainty });
}


/** Roles of the quantities a grounded conclusion sentence may state (role-bound numerical correspondence). */
export const QUANTITY_ROLES = ['service_duration', 'available_time', 'difference'] as const;
export type QuantityRole = typeof QUANTITY_ROLES[number];
export const QUANTITY_SURFACE_MAX = 60;
