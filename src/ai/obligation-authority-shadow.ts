import type { KnowledgeTask } from '../p2/knowledge-lifecycle';
import { isExplicitBusinessActionRequest, businessInformationTopics } from './business-information';
import { hasConversationReference } from './conversation-intent-continuity';
import { configuredServiceEvidence } from './configured-service-evidence';
import { matchConfiguredServiceRequest } from './direct-service-planning';
import { documentKnowledgeTopicsEligible } from './knowledge-planning';
import { isDocumentaryLatenessPolicyQuestion } from './cancellation-answer-recovery';
import { runOptionalDiagnostic } from './business-information-timing';

type ConfiguredObligation = Readonly<{
  authority: 'configured' | 'contextual_candidate'; subject: string; attribute: 'price' | 'duration';
  scope: 'tenant_catalog'; conditions: readonly []; qualifiers: readonly ('currency' | 'minutes')[];
  record: { businessId: number; sourceId: string; serviceKey: string; revision: string };
}>;
export type ShadowObligation = Readonly<{ id: number; span: string } & (ConfiguredObligation |
  { authority: 'documentary_candidate'; scope: 'unverified' } |
  { authority: 'unresolved'; reason: 'ambiguous' | 'missing_attribute' | 'unknown' })>;

const ownerScope = /^[1-9]\d{0,9}:(?:whatsapp|telegram|instagram|messenger):[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
type ShadowTask = Pick<KnowledgeTask, 'scope' | 'input'>;
const languages = new Set(['sv', 'en', 'de', 'es', 'fa', 'ar']);
const maxInput = 240;
const maxCatalog = 32;

export function inspectAuthorityShadow(task: ShadowTask, row: { businessId: number; services: unknown }, appointmentLookup: (text: string) => boolean) {
  const { question, interpretation, history } = task.input;
  const { businessId } = task.scope;
  const unresolved = (obligations: readonly ShadowObligation[] = []) => ({ coverage: 'unresolved' as const, obligations });
  if (businessId !== row.businessId || !Array.isArray(row.services) || row.services.length > maxCatalog ||
      !question.trim() || question.length > maxInput ||
      row.services.some(s => s && [s.businessId, s.business_id].some(owner => owner != null && String(owner) !== String(businessId)))) return unresolved();
  const trustworthyInterpretationShape = !!interpretation?.trim() && interpretation.length <= maxInput;
  if (isExplicitBusinessActionRequest(question) || appointmentLookup(question) ||
      trustworthyInterpretationShape && (isExplicitBusinessActionRequest(interpretation!) || appointmentLookup(interpretation!)))
    return { coverage: 'operational' as const, obligations: [] };

  // Only test bounded explicit question spans. These are probes, not a
  // semantic inventory. Never substitute the interpretation for the original.
  const spans = question.trim().split(/(?<=[?؟])\s+/u);
  if (spans.length > 4) return unresolved();
  const obligations: ShadowObligation[] = [];
  const recognized = (text: string) => matchConfiguredServiceRequest(
    /[?؟]$/u.test(text) ? text : `${text}?`, businessId, row.services, true);
  for (const span of spans) {
    let match = recognized(span);
    const contextual = !match && spans.length === 1 && history.length > 0 &&
      hasConversationReference(span) && trustworthyInterpretationShape;
    if (contextual) match = recognized(interpretation!.trim());
    if (match?.outcome === 'matched') {
      // Only project the already matched record. No additional read or claim
      // about the record's freshness after this worker's business-row snapshot.
      const evidence = configuredServiceEvidence(businessId, [match.service]);
      if (evidence) {
        for (const attribute of match.attributes) obligations.push({
          id: obligations.length, span, authority: contextual ? 'contextual_candidate' : 'configured',
          subject: match.service.name, attribute, scope: 'tenant_catalog', conditions: [],
          qualifiers: [attribute === 'price' ? 'currency' : 'minutes'],
          record: { businessId, sourceId: evidence.sourceId, serviceKey: String(match.service.id ?? match.service.name), revision: evidence.version },
        });
        continue;
      }
    }
    const documentary = !match && !contextual && (isDocumentaryLatenessPolicyQuestion(span) ||
      businessInformationTopics(span).some(topic => topic === 'parking' || topic === 'policies') &&
      documentKnowledgeTopicsEligible(span));
    obligations.push(documentary ? { id: obligations.length, span, authority: 'documentary_candidate', scope: 'unverified' }
      : { id: obligations.length, span, authority: 'unresolved', reason: match?.outcome === 'ambiguous' ? 'ambiguous'
        : match?.outcome === 'missing_attribute' ? 'missing_attribute' : 'unknown' });
  }
  // Exact full-span grammar can establish only the named service request. A
  // repeated identity or documentary/contextual probe cannot certify coverage.
  const exact = obligations.filter((o): o is ShadowObligation & ConfiguredObligation => o.authority === 'configured');
  if (exact.length !== obligations.length) return unresolved(obligations);
  const keys = exact.map(o => JSON.stringify([o.subject, o.attribute, o.scope, o.qualifiers]));
  return new Set(keys).size === keys.length ? { coverage: 'exact_service_syntax' as const, obligations } : unresolved(obligations);
}

export function authorityShadowDiagnostic(task: ShadowTask, row: { businessId: number; services: unknown },
  wholeTurnVeto: boolean, appointmentLookup: (text: string) => boolean) {
  const { coverage, obligations } = inspectAuthorityShadow(task, row, appointmentLookup);
  const configured = obligations.filter(o => o.authority === 'configured');
  const documentaryCandidates = obligations.filter(o => o.authority === 'documentary_candidate').length;
  return {
    version: 1, channel: task.scope.channel, language: languages.has(task.input.language) ? task.input.language : 'other',
    wholeTurnVeto, coverage,
    comparison: coverage === 'exact_service_syntax' ? wholeTurnVeto ? 'agreement' : 'disagreement'
      : wholeTurnVeto && documentaryCandidates ? 'possible_scope_disagreement' : 'unresolved',
    price: configured.filter(o => o.attribute === 'price').length,
    currency: configured.filter(o => o.qualifiers.includes('currency')).length,
    duration: configured.filter(o => o.attribute === 'duration').length,
    documentaryCandidates, contextualCandidates: obligations.filter(o => o.authority === 'contextual_candidate').length,
    ambiguous: obligations.filter(o => o.authority === 'unresolved' && o.reason === 'ambiguous').length,
    unresolved: obligations.filter(o => o.authority === 'unresolved').length,
  } as const;
}

export type AuthorityShadowDiagnostic = ReturnType<typeof authorityShadowDiagnostic>;

export function observeAuthorityShadow(task: ShadowTask, businessId: number, services: unknown, wholeTurnVeto: boolean,
  scope: string | undefined, appointmentLookup: (text: string) => boolean, emit: (event: AuthorityShadowDiagnostic) => unknown): void {
  if (!scope || !ownerScope.test(scope) ||
      scope !== `${task.scope.businessId}:${task.scope.channel}:${task.scope.conversationId}`) return;
  setImmediate(() => runOptionalDiagnostic(() =>
    emit(authorityShadowDiagnostic(task, { businessId, services }, wholeTurnVeto, appointmentLookup))));
}
