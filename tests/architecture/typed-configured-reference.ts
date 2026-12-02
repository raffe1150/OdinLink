/** Offline prototype only. No imports from a production entry point point here. */
import { createHash } from 'node:crypto';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';
import { matchConfiguredServiceRequest } from '../../src/ai/direct-service-planning';
import { configuredServiceEvidence } from '../../src/ai/configured-service-evidence';
import { hasConversationReference } from '../../src/ai/conversation-intent-continuity';
import { hasServiceName } from '../../src/ai/source-aware-service-proposal';
import { isExplicitBusinessActionRequest } from '../../src/ai/business-information';
import { runReferenceAnswer } from '../../src/experimental/knowledge-reference/pipeline';
import type { Language, ReferenceProvider, SourceRecord } from '../../src/experimental/knowledge-reference/types';
import type { KnowledgeInput, KnowledgeScope } from '../../src/p2/knowledge-lifecycle';
import { REFERENCE_ADMISSION } from '../../src/p2/reference-knowledge-executor';

export type Snapshot = Readonly<{
  scope: KnowledgeScope; services: readonly Service[]; documents: readonly KnowledgeSource[];
}>;
type Service = Readonly<{
  id: string; name: string; active?: boolean; businessId?: number; business_id?: number;
  price?: number; currency?: string; durationMinutes?: number; duration_minutes?: number; duration?: number;
  aliases?: readonly string[]; serviceAliases?: readonly string[]; service_aliases?: readonly string[];
}>;
export type ConfiguredEvidence = Readonly<{
  businessId: number; serviceId: string; serviceName: string; scope: 'current_tenant_catalog';
  presence: { price: boolean; currency: boolean; duration: boolean };
  catalogRevision: string; revision: string;
} & ({ attribute: 'price'; value: number; currency: string } |
  { attribute: 'duration'; value: number; unit: 'minutes' })>;
export type Obligation = Readonly<{
  subject: string; attribute: string; scope: string; qualifiers: readonly string[];
  authority: 'configured' | 'documentary';
}>;
export type Turn = Readonly<KnowledgeInput & { scope: KnowledgeScope; language: Language }>;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
const owns = (row: Service, tenant: number) => [row.businessId, row.business_id].every(owner => owner == null || owner === tenant);
const has = (row: Service, ...keys: string[]) => keys.some(key => Object.prototype.hasOwnProperty.call(row, key));
const aliases = (row: Service) => [...(row.aliases ?? []), ...(row.serviceAliases ?? []), ...(row.service_aliases ?? [])];
const token = (text: unknown): text is string => typeof text === 'string' && /^[\p{L}\p{M}\p{N} _-]{1,128}$/u.test(text) && !!text.trim();
const serviceShape = (row: Service) => !!row && typeof row === 'object' &&
  typeof row.name === 'string' && [row.aliases, row.serviceAliases, row.service_aliases]
    .every(list => list === undefined || Array.isArray(list) && list.every(alias => typeof alias === 'string'));
const documentIdsUnique = (snapshot: Snapshot) =>
  new Set(snapshot.documents.map(source => source.id)).size === snapshot.documents.length;

function catalogRevision(snapshot: Snapshot) {
  return digest(snapshot.services.map(row => [
    row.id, row.name, row.active ?? null, row.businessId ?? null, row.business_id ?? null,
    aliases(row).map(normalize).sort(), has(row, 'price'), row.price ?? null, has(row, 'currency'), row.currency ?? null,
    has(row, 'durationMinutes', 'duration_minutes', 'duration'), row.durationMinutes ?? null, row.duration_minutes ?? null, row.duration ?? null,
  ]).map(row => JSON.stringify(row)).sort());
}

function snapshotRevision(turn: Turn, snapshot: Snapshot) {
  const { businessId, channel, providerAccount, conversationId } = turn.scope;
  const scope = snapshot.scope;
  if (scope.businessId !== businessId || scope.channel !== channel || scope.providerAccount !== providerAccount ||
      scope.conversationId !== conversationId || !Array.isArray(snapshot.documents) || !Array.isArray(snapshot.services) ||
      snapshot.documents.some(s => !s || typeof s.id !== 'string') || !documentIdsUnique(snapshot) ||
      snapshot.documents.some(s => s.businessId !== businessId || s.status !== 'ready' || s.id.startsWith('offline-configured:')) ||
      snapshot.services.some(row => !serviceShape(row) || !owns(row, businessId))) return null;
  return digest([catalogRevision(snapshot), snapshot.documents.map(s => JSON.stringify([s.id, knowledgeSourceRevision(s)])).sort()]);
}

function contextualSpan(turn: Turn, row: Service): boolean {
  const previous = turn.history.filter(h => h.role === 'user').at(-1)?.content;
  if (!previous || !hasServiceName(previous, row.name) || !turn.interpretation) return false;
  const interpretation = normalize(turn.interpretation);
  const name = normalize(row.name);
  const index = interpretation.indexOf(name);
  if (index < 0 || interpretation.indexOf(name, index + name.length) !== -1) return false;
  const left = interpretation.slice(0, index);
  const right = interpretation.slice(index + name.length);
  const original = normalize(turn.question);
  if (!original.startsWith(left) || !original.endsWith(right)) return false;
  const referent = original.slice(left.length, original.length - right.length);
  return /^[\p{L}\p{M}]+$/u.test(referent) && hasConversationReference(referent);
}

export function configuredEvidence(turn: Turn, snapshot: Snapshot): readonly ConfiguredEvidence[] {
  const { businessId } = turn.scope;
  if (!snapshotRevision(turn, snapshot) || isExplicitBusinessActionRequest(turn.question)) return [];
  const spans = turn.question.trim().split(/(?<=[?؟])\s+/u);
  const bindings = new Map<string, ConfiguredEvidence>();
  for (const span of spans) {
    let match = matchConfiguredServiceRequest(span, businessId, snapshot.services, true);
    if (!match && spans.length === 1 && turn.interpretation) {
      const proposed = matchConfiguredServiceRequest(turn.interpretation, businessId, snapshot.services, true);
      const previous = turn.history.filter(h => h.role === 'user').at(-1)?.content ?? '';
      if (proposed?.outcome === 'matched' && contextualSpan(turn, proposed.service) &&
          snapshot.services.filter(s => s.active !== false && hasServiceName(previous, s.name)).length === 1) match = proposed;
    }
    if (match?.outcome !== 'matched') continue;
    const row: Service = match.service;
    const durationValues = [row.durationMinutes, row.duration_minutes, row.duration].filter(value => value != null);
    if (!token(row.id) || !token(row.name) || (row.active !== undefined && row.active !== true) ||
        (match.attributes.includes('duration') && new Set(durationValues).size > 1) ||
        snapshot.services.filter(item => item.id === row.id).length !== 1 ||
        snapshot.services.some(item => item !== row && item.active !== false &&
          [item.name, ...aliases(item)].some(label => normalize(label) === normalize(row.name)))) continue;
    // Reuse the current allowlisted projection but carry only the fields
    // requested, never descriptions or any of the raw catalog envelope.
    const projection = configuredServiceEvidence(businessId, [row]);
    if (!projection) continue;
    const value = JSON.parse(projection.text).services[0];
    const shared = { businessId, serviceId: row.id, serviceName: row.name, scope: 'current_tenant_catalog' as const,
      presence: { price: has(row, 'price'), currency: has(row, 'currency'), duration: has(row, 'durationMinutes', 'duration_minutes', 'duration') },
      catalogRevision: catalogRevision(snapshot) };
    for (const attribute of match.attributes) {
      const fact = attribute === 'price' ? { attribute, value: Number(value.price), currency: String(value.currency) }
        : { attribute, value: Number(value.durationMinutes), unit: 'minutes' as const };
      const binding = { ...shared, ...fact };
      bindings.set(JSON.stringify([row.id, attribute]), { ...binding, revision: digest(binding) });
    }
  }
  return [...bindings.values()];
}

export const meaning = (item: Obligation) =>
  JSON.stringify([item.subject, item.attribute, item.scope, [...item.qualifiers].sort(), item.authority]);

const exactSet = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length && new Set(actual).size === actual.length && new Set(expected).size === expected.length &&
  actual.every(key => expected.includes(key));

export function virtualSource(evidence: ConfiguredEvidence): SourceRecord {
  const { serviceName, scope, attribute, value, presence } = evidence;
  const unit = evidence.attribute === 'price' ? { currency: evidence.currency } : { unit: evidence.unit };
  // The verifier sees the scoped fact and field presence. The tenant, stable
  // record ID and revision stay bound to the reference on the software side.
  return { id: 'offline-configured:' + digest([evidence.businessId, evidence.serviceId, attribute]), businessId: evidence.businessId,
    title: 'Current tenant configured service evidence', type: 'configured_service', status: 'ready',
    updatedAt: '', revision: evidence.revision, content: JSON.stringify({ serviceName, scope, attribute, value, ...unit, presence }) };
}

export async function evaluateMixedReference(turn: Turn, expected: readonly Obligation[],
  read: () => Promise<Snapshot>, provider: ReferenceProvider) {
  const initial = await read().catch(() => undefined);
  if (!initial) return { outcome: 'refused' as const };
  const head = snapshotRevision(turn, initial);
  if (!head || isExplicitBusinessActionRequest(turn.question)) return { outcome: 'refused' as const };
  const configured = configuredEvidence(turn, initial);
  const documents = initial.documents.map(s => ({ ...s, revision: knowledgeSourceRevision(s) }));
  const virtual = configured.map(virtualSource);
  const sources = [...documents, ...virtual];
  const bySource = new Map(virtual.map((s, i) => [s.id, configured[i]]));
  let withdrawn = false;
  const current = async () => {
    if (!withdrawn) {
      try { withdrawn = snapshotRevision(turn, await read()) !== head; }
      catch { withdrawn = true; }
    }
    return !withdrawn;
  };
  const result = await runReferenceAnswer({ ...turn, businessId: turn.scope.businessId, sources }, {
    captureEvidence: true, timeouts: { answerMs: REFERENCE_ADMISSION.answerMs, verifierMs: REFERENCE_ADMISSION.verifierMs },
    provider: async request => {
      if (!await current()) throw Error('offline_snapshot_stale');
      const reply = await provider(request);
      if (!await current()) throw Error('offline_snapshot_stale');
      return reply;
    },
    revalidate: async (businessId, sourceIds) => businessId === turn.scope.businessId && await current()
      ? new Map(sources.filter(s => sourceIds.includes(s.id)).map(s => [s.id, s.revision!])) : new Map(),
  });
  if (withdrawn || !await current()) return { outcome: 'stale' as const };
  if (result.publication === 'fallback') return { outcome: 'unverified' as const, result };
  const { answerWire, answer, verifier, manifest } = result.evidence ?? {};
  const semantics = expected.map(meaning);
  if (!answerWire || !answer || !verifier || !manifest ||
      !exactSet(answerWire.obligations.map(o => o.description), semantics) ||
      !exactSet(verifier.obligations.map(o => o.description), semantics) ||
      new Set(answerWire.obligations.map(o => o.id)).size !== semantics.length ||
      new Set(verifier.obligations.map(o => o.id)).size !== semantics.length)
    return { outcome: 'unaligned' as const };
  const covered = new Set<string>();
  for (const id of result.publishedUnitIds) {
    const unit = answer.units.find(u => u.id === id);
    const key = manifest.entries.find(e => e.unitId === id)?.key;
    if (!unit || !key || unit.kind === 'limitation') return { outcome: 'unverified' as const, result };
    const asserted = unit.addresses.map(id => answerWire.obligations.find(o => o.id === id)?.description ?? '');
    const independentlyCovered = verifier.obligations.filter(o => o.coveredByUnits.includes(key)).map(o => o.description);
    if (!asserted.length || !exactSet(asserted, independentlyCovered)) return { outcome: 'unaligned' as const };
    for (const identity of asserted) {
      const obligation = expected.find(o => meaning(o) === identity)!;
      const matches = obligation.authority === 'configured' ? unit.citations.length > 0 && unit.citations.every(citation => {
        const record = bySource.get(citation.sourceId);
        return record?.serviceId === obligation.subject && record.attribute === obligation.attribute && record.scope === obligation.scope;
      }) : unit.citations.length > 0 && unit.citations.every(citation => !bySource.has(citation.sourceId));
      if (!matches) return { outcome: 'wrong_authority' as const };
      const verdict = verifier.obligations.find(o => o.description === identity)!;
      if (verdict.status !== 'complete' || !verdict.availableInSources || verdict.sourcesConflict || verdict.missingInformation.length)
        return { outcome: 'unaligned' as const };
      covered.add(identity);
    }
  }
  if (!result.publishedUnitIds.length || !covered.size) return { outcome: 'unverified' as const, result };
  const complete = result.publication === 'complete_draft' || result.publication === 'complete_units';
  if (complete !== exactSet([...covered], semantics)) return { outcome: 'unaligned' as const };
  // No permission to publish: these are simulated finalization/delivery gates.
  let finalized = false;
  const authorize = async (stage: 'finalize' | 'delivery') => {
    const valid = await current();
    if (stage === 'finalize') finalized = valid;
    return valid && finalized;
  };
  return { outcome: complete ? 'complete' as const : 'partial' as const, result, authorize };
}
