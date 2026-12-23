/**
 * The authority pack contains everything both calls may rely on, built by software for ONE tenant and ONE turn.
 * Reuses the reference path's tenant pinning, secret redaction and sentence evidence map (E1..En) unchanged, and adds the configured
 * catalog as typed rows (S1..Sk). The models never choose a tenant, a source or a catalog: they only cite references from this pack.
 */
import { createHash } from 'node:crypto';
import { pinCorpus, renderCorpus } from '../knowledge-reference/corpus';
import { groundedNumbers, normalizeText } from '../knowledge-reference/text-checks';
import type { AuthorityPack, CatalogService, ConfiguredRow, GroundedInput } from './types';

/** Same admission bound as the production Reference adapter (REFERENCE_ADMISSION.maxCorpusBytes): the whole corpus is in context, so the
 * audit can verify absence against that snapshot. */
export const PACK_LIMITS = Object.freeze({ maxCorpusBytes: 48_000, maxServices: 40 });

const CURRENCY = /(?:\d[\d\s.,]*\s?(?:sek|kr|kronor|eur|€|usd|\$|nok|dkk|gbp|£|chf|aed|irr|تومان|ریال|درهم|ريال|يورو|یورو)(?![\p{L}]))|(?:(?:€|\$|£)\s?\d)/iu;

/** Normalized catalog projection (the same field fallbacks as configuredServiceFacts in src/ai/configured-service-evidence.ts). */
export function configuredRows(services: readonly CatalogService[]): ConfiguredRow[] {
  const rows: ConfiguredRow[] = [];
  for (const s of services) {
    if (!s || typeof s.name !== 'string' || !s.name.trim() || s.active === false) continue;
    const identity = { serviceName: s.name.trim(), ...(typeof s.id === 'string' && s.id ? { serviceId: s.id } : {}) };
    if (Number.isFinite(s.price) && s.price! >= 0 && typeof s.currency === 'string' && /^[A-Za-z]{3}$/u.test(s.currency))
      rows.push({ ref: `S${rows.length + 1}`, ...identity, attribute: 'price', value: s.price!, unit: s.currency.toUpperCase() });
    const durations = [s.durationMinutes, s.duration_minutes, s.duration].filter(v => v != null);
    // Conflicting duration fields on one row are not authoritative (the production mixed authority refuses them too).
    if (durations.length && new Set(durations).size === 1 && Number.isFinite(durations[0]) && durations[0]! > 0)
      rows.push({ ref: `S${rows.length + 1}`, ...identity, attribute: 'duration', value: durations[0]!, unit: 'min' });
  }
  return rows.map(r => Object.freeze(r));
}

export type PackRefusal = 'TENANT_MISMATCH' | 'SOURCES_REFUSED' | 'CORPUS_TOO_LARGE' | 'CATALOG_TOO_LARGE' | 'INPUT_INVALID';

export function buildPack(input: GroundedInput, catalogOnly = false): { pack?: AuthorityPack; refusal?: PackRefusal } {
  if (!Number.isSafeInteger(input.businessId) || input.businessId <= 0 || !input.question.trim()) return { refusal: 'INPUT_INVALID' };
  if (input.catalog.businessId !== input.businessId || input.cancellationPolicy && input.cancellationPolicy.businessId !== input.businessId) return { refusal: 'TENANT_MISMATCH' };
  if (input.sources.some(s => s.businessId !== input.businessId)) return { refusal: 'TENANT_MISMATCH' };
  const bytes = input.sources.reduce((n, s) => n + Buffer.byteLength(s.content, 'utf8') + Buffer.byteLength(s.title, 'utf8'), 0);
  if (bytes > PACK_LIMITS.maxCorpusBytes) return { refusal: 'CORPUS_TOO_LARGE' };
  const active = input.catalog.services.filter(s => s && s.active !== false);
  if (active.length > PACK_LIMITS.maxServices) return { refusal: 'CATALOG_TOO_LARGE' };
  if (catalogOnly && (input.sources.length || !configuredRows(active).length && !input.cancellationPolicy)) return { refusal: 'INPUT_INVALID' };
  const pinned = pinCorpus(input.businessId, input.sources, input.protectedTerms ?? [], catalogOnly);
  if (!pinned.corpus) return { refusal: 'SOURCES_REFUSED' };
  const configured = configuredRows(active);
  const catalogRevision = 'c_' + createHash('sha256').update(JSON.stringify([input.businessId, configured])).digest('hex').slice(0, 24);
  const priceLike = new Set(pinned.corpus.evidence.passages.filter(p => CURRENCY.test(normalizeText(p.text))).map(p => p.ref));
  const customerTurns = [input.question, ...input.history.filter(turn => turn.role === 'user').map(turn => turn.content)];
  const customerNumbers = new Set(customerTurns.flatMap(turn => [...groundedNumbers(turn, input.language, true, true)]));
  return { pack: Object.freeze({
    businessId: input.businessId, language: input.language, question: input.question, history: input.history,
    corpus: pinned.corpus, configured, configuredByRef: new Map(configured.map(r => [r.ref, r])), catalogRevision,
    policyByRef: new Map(input.cancellationPolicy?.statements.map((statement, i) => [`P${i + 1}`, statement])),
    priceLikePassages: priceLike, serviceNames: [...new Set(active.map(s => s.name.trim()).filter(Boolean))],
    customerNumbers, ...(input.serviceHint ? { serviceHint: input.serviceHint } : {}),
    ...(input.activeBookingService ? { activeBookingService: input.activeBookingService } : {}),
  }) };
}

export const renderConfigured = (rows: readonly ConfiguredRow[]): string => rows.length
  ? rows.map(r => `[${r.ref}] ${r.serviceName}: ${r.attribute} ${r.value} ${r.unit === 'min' ? 'minutes' : r.unit}`).join('\n')
  : '(no configured services)';
export const renderSources = (pack: AuthorityPack): string => renderCorpus(pack.corpus);
