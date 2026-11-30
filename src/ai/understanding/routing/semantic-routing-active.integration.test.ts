/** AI Brain V2 multi-tenant ACTIVE routing through the REAL native channel adapters (Telegram, WhatsApp, Instagram, Messenger).
 * SCRIPTED classifier and a scripted durable intake: integration mechanics only (authorization, canonical spend identity, fail-closed),
 * no model accuracy, no provider, no network, no database. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentConfig, incidentChannels, incidentInbound, interceptedIncidentSend } from '../../../../tests/helpers/p0-incident-knowledge';
Object.assign(process.env, { NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null', AI_PROVIDER: 'gemini',
  ODINLINK_EVIDENCE_FIRST_KNOWLEDGE: 'true', ODINLINK_KNOWLEDGE_TIMING_POLICY: 'accuracy-first-v1', ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS: '77',
  ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'false', ODINLINK_ASYNC_KNOWLEDGE_PROCESSING: 'false', ODINLINK_ASYNC_KNOWLEDGE_DELIVERY: 'false', ODINLINK_SMART_WAITING: 'false' });
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../../../server');
const { SemanticRoutingRuntime, readSemanticRoutingConfig } = await import('./runtime');
const policy = await import('../../knowledge-model-policy');

const RECIPIENT = '46700000001';
const KNOWLEDGE = 'Is it mandatory to be there 10 minutes before my appointment?';
const CUTOVER = Date.parse('2026-11-01T00:00:00Z');
const ACTIVE_ENV = { ODINLINK_SEMANTIC_ROUTING_MODE: 'active', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'ai-money-entitlements', ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: '60' };
const proposal = (m: string) => ({ primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.95, requestsMutation: false, asksInformation: true,
  confirmation: 'none', continuesActiveBooking: false, language: 'en', resolvedQuestion: m, referencesResolved: false, languageSwitch: false,
  evidence: [{ quote: [...m].slice(0, 120).join(''), intent: 'business_information' }], mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
  bookingRequest: { serviceMention: '', affirmative: false } });
const owner = (businessIds: number[]) => ({ id: 'synthetic-owner', approvalReference: 'SYNTHETIC', accounting: 'atomic-durable' as const,
  ratesVersion: policy.KNOWLEDGE_SOL_RATES.version, providerProjectId: 'proj_synthetic', businessIds, maximumRequestNanoUsd: 300000000, maximumTurnNanoUsd: 900000000,
  reserve: async () => null, settle: async () => {}, retainUnknown: async () => {}, naturalTransition: async () => null });

async function run(t: any, channel: typeof incidentChannels[number], o: { acceptedAt: number; intake: boolean }) {
  b.reset();
  const identities: any[] = [], ingresses: any[] = []; let classify = 0, actions = 0;
  t.mock.method(console, 'info', () => {}); t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (input: any, options: any) => { interceptedIncidentSend(input, options);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 }, message_id: 'm', messages: [{ id: 'wamid.x' }] }), { status: 200 }); });
  const runtime = { admissionEnabled: o.intake, admissionEnabledFor: () => o.intake,
    beginIntake: async (ingress: any) => { ingresses.push(ingress);
      const scope = { businessId: ingress.businessId, channel: ingress.channel, providerAccount: ingress.account, conversationId: '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5' };
      return { run: true, admission: { scope, eventId: ingress.eventId, order: null, intakeOwner: 'o',
        result: { disposition: 'ACCEPTED', mayAttach: true, acceptance: { inserted: true, task: null,
          identity: { turnId: 'turn-1', eventId: ingress.eventId, sequence: 1, acceptedAt: o.acceptedAt, expiresAt: o.acceptedAt + 75000, taskId: null } } } } }; },
    finishIntake: async () => {}, accept: async () => null, history: async (_a: any, h: any) => h, attach: async () => ({ attached: true }) };
  const forbidden = async () => { actions++; throw Error('no mutation'); };
  b.configure({ nativeKnowledgeRuntime: runtime as any,
    semanticRoutingRuntime: new SemanticRoutingRuntime({ config: readSemanticRoutingConfig(ACTIVE_ENV),
      // The production predicate (server.ts hostedSemanticRouting): live money authority + canonical cutover.
      tenantAuthorized: id => policy.knowledgeRoutingMoneyAuthority(id) !== undefined && policy.canonicalMessageSpendPossible(id),
      classifier: { classify: async (input: any, identity: any) => { classify++; identities.push(identity); return { output: proposal(input.message) }; } } }) as any,
    semanticLanguageResolver: async () => ({ language: 'en', confidence: 1 }), postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), knowledgeSearch: async () => [], semanticKnowledgeSearch: async () => [],
    geminiGenerate: async () => ({ text: 'GENERATED' }),
    calendarAdapter: { getCalendarId: () => 's', getEvents: async () => [], checkSlots: async () => [], insertAppointment: forbidden, cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden } as any);
  try { await incidentInbound(b, channel, KNOWLEDGE, RECIPIENT); } finally { b.reset(); }
  return { classify, identities, ingresses, actions };
}

function authorize(businessIds: number[]) {
  policy.configureRoutingTurnAllowance(100000000);
  policy.configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: CUTOVER });
  policy.configureKnowledgeBudgetOwner(businessIds.length ? owner(businessIds) as any : undefined);
}
test.after(() => { policy.configureKnowledgeBudgetOwner(); policy.configureRoutingTurnAllowance(0); policy.configureCanonicalMessageSpend(null); });

for (const channel of incidentChannels) {
  test(`${channel}: ACTIVE + authorized tenant + durable acceptance after cutover → one accounted classification under the canonical message key`, async (t: any) => {
    authorize([77, 88]);
    const r = await run(t, channel, { acceptedAt: CUTOVER + 5000, intake: true });
    assert.equal(r.classify, 1); assert.equal(r.actions, 0);
    const i = r.ingresses[0];
    assert.equal(r.identities[0].requestKey, policy.inboundMessageSpendKey({ businessId: 77, channel, account: i.account, eventId: i.eventId }));
    assert.equal(r.identities[0].businessId, 77, 'authenticated tenant, never a model-supplied one');
  });
  test(`${channel}: ACTIVE fails closed — unauthorized tenant, pre-cutover message, or no durable acceptance → no classification (legacy routing)`, async (t: any) => {
    authorize([88]);                                                     // 77 not entitled
    assert.equal((await run(t, channel, { acceptedAt: CUTOVER + 5000, intake: true })).classify, 0, 'unauthorized tenant');
    authorize([77]);
    assert.equal((await run(t, channel, { acceptedAt: CUTOVER - 1, intake: true })).classify, 0, 'accepted before the cutover keeps baseline keys');
    assert.equal((await run(t, channel, { acceptedAt: CUTOVER + 5000, intake: false })).classify, 0, 'no durable acceptance time');
    authorize([]);                                                       // owner missing (financial authority unavailable)
    assert.equal((await run(t, channel, { acceptedAt: CUTOVER + 5000, intake: true })).classify, 0, 'missing financial authority');
  });
}
