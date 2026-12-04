// Brain V2 Phase 2 corrective rehearsal on a LOCAL DISPOSABLE PostgreSQL only (helper-owned initdb cluster in the OS temp directory, TCP
// disabled, unix socket only, no URL or credential accepted). Production shape = deployed knowledge chain + durable-publication-v2 + ai_money
// chain to sol-routing-stage-v1 + publication-v2-tenant-general-v1 + the configured-semantic-carriage forward (live in production). The first
// test proves the fixture reproduces the verified production post-carriage fingerprints and that the target is the disposable cluster.
// Covered: routing-v4 premise contract persistence through the production repository (SupabaseOrderedKnowledgeRepository, lifecycle v2,
// authority readers), database and application bounds, claim -> grounded execution -> verified -> finalize -> delivery -> settle, flag-off
// processing of an existing premise task, tenant / authority-revision isolation, and the rollback hazard of the dec8331 binary with the exact
// read-only drain queries. SCRIPTED model stand-ins; no provider, network, production or staging database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import { captureVerified, safeUnavailableKnowledge, type KnowledgeInput, type KnowledgeScope, type TaskToken } from './knowledge-lifecycle';
import { configuredResultProtocol } from './configured-result-envelope';
import { configureDurablePublicationScope, DURABLE_PUBLICATION_SCOPE_ATTESTATION } from './durable-publication-scope';
import { bindConfiguredSemantic, sealConfiguredSemantic } from '../ai/configured-service-semantics';
import { CONFIGURED_SEMANTIC_MAX_BYTES, configuredSemanticShapeValid } from '../ai/configured-semantic-shape';
// The dec8331 production binary (clean baseline checkout), used only to prove the rollback hazard and the drain boundary.
import { SupabaseOrderedKnowledgeRepository as BaselineRepository } from '../../../brain-v2-phase1/src/p2/supabase-ordered-knowledge-repository';
Object.assign(process.env, { NODE_ENV: 'test', AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'synthetic-only', P2_CONVERSATION_KEY_SECRET: 'synthetic-rehearsal-secret',
  ODINLINK_EVIDENCE_FIRST_KNOWLEDGE: 'true', ODINLINK_KNOWLEDGE_VERIFIER_PROTOCOL: 'source-exhaustive-v2', ODINLINK_KNOWLEDGE_EXTRACTION_PROTOCOL: 'v2',
  ODINLINK_GROUNDED_NATURAL_RESPONSES: 'false', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'off' });
const { executeDurableKnowledgeTask, priority1hUnifiedEngineTestBoundary: b } = await import('../../server');

const SECRET = process.env.P2_CONVERSATION_KEY_SECRET!;
const CUT = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const SERVICES = [{ id: CUT, name: 'Classic Cut', price: 350, currency: 'SEK', durationMinutes: 15, active: true },
  { id: '6fa459ea-ee8a-4ca4-894e-db77e160355e', name: 'Color Treatment', price: 900, currency: 'SEK', durationMinutes: 90, active: true }];
const Q = 'I only have 30 minutes. Is a Classic Cut enough time?';
const SAY = 'Yes, the Classic Cut takes 15 minutes, so it fits within your 30 minutes.', FACT = 'The Classic Cut takes 15 minutes.';
const PREMISE = { quote: '30 minutes', role: 'available_time', amount: 30, unit: 'minute', comparison: 'fits_within', certainty: 'stated' } as const;
const INTAKE = `public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)`;
const ACCEPT = `public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)`;
/** Verified production post-carriage fingerprints (md5(pg_get_functiondef) / md5(prosrc)), as pinned by configured-semantic-carriage. */
const PROD_AFTER = { [INTAKE]: ['a99357ded4194a2475ecb5adea783084', 'f8b5d9f4bf88dd008ff2601d2b723a4e'],
  [ACCEPT]: ['055e7052e718004696687aac49b7bbb7', 'fe6a1b28c0c8c73882d986fc7a8a29c9'] } as const;

/** Exact read-only drain queries (also published in the rollback procedure). Each must return 0 before the binary is rolled back. */
export const DRAIN = {
  activeTasks: `select count(*) from public.odin_tasks where task_type='knowledge_async_v1' and payload->'semantic' ? 'premise'
    and knowledge_state in ('ACCEPTED','RUNNING','VERIFIED')`,
  activeIntakes: `select count(*) from public.odin_inbox where knowledge_intake_input->'semantic' ? 'premise'
    and knowledge_intake_state in ('ROUTING','PREPARED')`,
  openDeliveries: `select count(*) from public.odin_outbox o join public.odin_tasks t on t.id=o.knowledge_task_id and t.business_id=o.business_id
    where t.payload->'semantic' ? 'premise' and o.knowledge_state in ('PENDING','SENDING','FAILED','UNCERTAIN')`,
} as const;
const drain = (pg: DisposableNativeKnowledgeDatabase) => Object.fromEntries(Object.entries(DRAIN).map(([k, q]) => [k, Number(pg.sql(q))]));

function productionShape() {
  const pg = new DisposableNativeKnowledgeDatabase();
  try {
    pg.sql('insert into public.businesses values (3),(101),(202),(303) on conflict do nothing;');
    pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
    pg.sql(`alter table public.businesses add column if not exists telegram_bot_token text;
      create table if not exists public.channel_connections(business_id bigint,provider text,provider_account_id text,status text,reconnect_required boolean,token_expires_at timestamptz);`);
    for (const f of ['supabase/migrations/20261029070636_durable_ai_monetary_owner.sql', 'supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql',
      'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql', 'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql',
      'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql',
      'docs/designs/publication-v2-tenant-general-migration-package/publication-v2-tenant-general-v1.sql',
      'docs/designs/configured-semantic-carriage-package/forward.sql']) pg.sql(readFileSync(f, 'utf8'));
    return pg;
  } catch (e) { pg.close(); throw e; }
}

function harness(pg: DisposableNativeKnowledgeDatabase) {
  const key = (s: KnowledgeScope) => 'canonical-' + s.conversationId;
  const repo = new SupabaseOrderedKnowledgeRepository(pg.db, async s => key(s), async () => true, true);
  let serial = 0;
  const conversation = (businessId = 3): KnowledgeScope => {
    const scope = { businessId, channel: 'telegram' as const, providerAccount: '123456', conversationId: randomUUID() };
    pg.sql(`insert into public.odin_conversations(id,business_id,conversation_key) values('${scope.conversationId}',${businessId},'${key(scope)}');`);
    return scope;
  };
  /** Routing-v4 binding + seal exactly as the admission path does it, then the production ordered intake (begin -> prepare -> reconcile). */
  async function admit(o: { premise?: boolean; businessId?: number; question?: string } = {}) {
    const scope = conversation(o.businessId), eventId = randomUUID(), owner = randomUUID();
    const input: KnowledgeInput = { question: o.question ?? Q, language: 'en', history: [] };
    const bound = bindConfiguredSemantic(input, { serviceMention: 'Classic Cut', attributes: ['duration'], otherNeeds: false,
      ...(o.premise === false ? {} : { premise: PREMISE }) }, scope.businessId, SERVICES, { premises: o.premise !== false });
    assert.ok(bound.ok, JSON.stringify(bound));
    const semantic = sealConfiguredSemantic(SECRET, { businessId: scope.businessId, channel: scope.channel, account: scope.providerAccount,
      conversationId: scope.conversationId, eventId }, input, (bound as any).contract);
    const order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: ++serial };
    assert.equal((await repo.intake(scope, eventId, order, 'begin', owner, input.question, undefined, 75_000, 4)).state, 'ROUTING');
    await repo.intake(scope, eventId, order, 'prepare', owner, '', { ...input, semantic });
    const finish = await repo.intake(scope, eventId, order, 'reconcile', owner);
    assert.equal(finish.state, 'ATTACHED');
    return { scope, semantic, taskId: finish.result.acceptance!.task!.id as string };
  }
  const rawPrepare = async (candidate: unknown) => {
    const scope = conversation(), event = randomUUID(), owner = randomUUID();
    const order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: ++serial };
    await repo.intake(scope, event, order, 'begin', owner, Q, undefined, 75_000, 4);
    return pg.db.rpc('odin_native_intake_v1', { p_business: 3, p_conversation: scope.conversationId, p_channel: 'telegram', p_account: '123456',
      p_event: event, p_key: key(scope), p_order: order, p_command: 'prepare', p_owner: owner, p_context: '',
      p_input: { question: Q, language: 'en', history: [], semantic: candidate }, p_execution_ms: 75_000 });
  };
  /** The runner's sequence (knowledge-runner.ts): claim -> execute (real lease/model-attempt/checkpoint transitions) -> verified -> finalize. */
  async function run(scope: KnowledgeScope, taskId: string, t: any, o: { grounded?: boolean; services?: typeof SERVICES; businessId?: number } = {}) {
    const saved = process_env('ODINLINK_KNOWLEDGE_GROUNDED_REASONING', o.grounded === false ? 'false' : 'true'); t.after(saved);
    const logs: string[] = [], stages: string[] = [], wires: any[] = [];
    for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, () => {});
    t.mock.method(console, 'info', (label: string, payload: string) => { logs.push(`${label} ${payload}`); });
    scriptModels(stages, wires, o.services ?? SERVICES);
    const owner = randomUUID();
    const claimed = await repo.claim(scope, taskId, owner, 30_000);
    assert.ok(claimed, 'claimed');
    assert.equal(claimed.state, 'RUNNING');
    const token: TaskToken = { taskId, owner, fence: claimed.fence };
    const result = await executeDurableKnowledgeTask(claimed, { signal: new AbortController().signal, expiresAt: claimed.expiresAt,
      deadlineAt: claimed.expiresAt, ownsLease: () => repo.ownsLease(scope, token),
      reserveModelAttempt: async () => { if (!await repo.reserveModelAttempt(scope, token)) throw new Error('knowledge_attempt_not_reserved'); },
      checkpoint: async (stage: any) => { await repo.checkpoint(scope, token, stage); }, progress: () => {} } as never,
      { id: o.businessId ?? scope.businessId, businessId: o.businessId ?? scope.businessId, businessName: 'Synthetic salon', language: 'en',
        services: o.services ?? SERVICES }, async () => true);
    // As the runner does: a publication-v2 task with no executor result publishes the safe fallback (never a silent loss).
    const published: any = result ?? (claimed.publicationV2 ? safeUnavailableKnowledge(claimed.input.language) : null);
    if (!published) { assert.ok(await repo.fail(scope, token)); return { result: null as any, published, stages, wires, logs, delivery: null }; }
    assert.ok(await repo.verified(scope, token, published.protocol === configuredResultProtocol ? published : captureVerified(published)));
    const delivery = await repo.finalize(scope, token);
    return { result: result as any, published, stages, wires, logs, delivery };
  }
  return { repo, admit, rawPrepare, run, conversation, key };
}
function process_env(name: string, value: string) {
  const saved = process.env[name]; process.env[name] = value;
  return () => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; };
}
function scriptModels(stages: string[], wires: any[], services: typeof SERVICES) {
  b.reset();
  const forbidden = async () => assert.fail('No Booking or calendar effect');
  b.configure({ knowledgeSearch: async () => [], semanticKnowledgeSearch: async () => [], validateKnowledgeMatches: async (_id: any, m: any) => m,
    knowledgeServiceCatalog: async () => services,
    geminiGenerate: async (p: any) => {
      const instruction: string = p.config.systemInstruction, data = JSON.parse(p.contents[0].parts[0].text);
      if (instruction.includes('UNIT EXTRACTION')) {
        stages.push('extraction'); wires.push(data);
        const entry = JSON.stringify(JSON.parse(data.evidence.find((e: any) => e.id === 'configured-services').text).services.find((s: any) => s.name === 'Classic Cut'));
        const unit = (text: string, conclusionIds: string[]) => ({ facetIds: [data.facets[0].id], subject: 'Classic Cut', predicate: 'configured duration',
          value: '15 minutes', modality: 'descriptive', negation: false, scope: 'configured service only', qualifiers: [], language: 'en', text,
          evidenceRefs: [{ evidenceId: 'configured-services', exactQuote: entry }], conclusionIds,
          ...(data.groundedReasoning ? { quantities: conclusionIds.length ? [{ role: 'service_duration', amount: 15, unit: 'minute', surface: '15 minutes' },
            { role: 'available_time', amount: 30, unit: 'minute', surface: '30 minutes' }] : [] } : {}) });
        return { text: JSON.stringify({ oversized: false, units: data.groundedReasoning ? [unit(SAY, ['c1']), unit(FACT, [])] : [unit(FACT, [])] }) };
      }
      if (instruction.includes('BATCH ENTAILMENT')) {
        stages.push('verification'); wires.push(data);
        const ids = data.units.map((u: any) => u.id);
        return { text: JSON.stringify({ decisions: data.units.map((u: any) => ({ unitId: u.id, relation: 'ENTAILED', facetIds: u.facetIds, meaningPreserved: true,
            modalityPreserved: true, qualifiersPreserved: true, relevant: true, languageCorrect: true, negativeAbsence: false, explicitAbsenceEvidence: false })),
          coverage: data.facets.map((f: any) => ({ facetId: f.id, requestAligned: true, materialFactsComplete: true, incompletenessReason: 'NONE', materialUnitIds: ids,
            obligations: f.obligations.map((ob: any) => ({ obligationId: ob.id, status: 'COVERED', unitIds: ids })) })),
          sourceCoverage: { protocol: 'source-exhaustive-v2', requestAligned: true, availableMaterialFactsComplete: true, conditionsPreserved: true, conflictsAbsent: true,
            evidenceIdsReviewed: data.evidence.map((e: any) => e.id), acceptedUnitIdsReviewed: ids,
            obligations: data.facets.flatMap((f: any) => f.obligations.map((ob: any) => ({ facetId: f.id, obligationId: ob.id, state: 'COMPLETE' }))) },
          ...(data.groundedReasoning ? { groundedChecks: [{ conclusionId: 'c1', unitId: data.units.find((u: any) => u.conclusionIds?.includes('c1'))?.id ?? 'u1',
            premiseReadingCorrect: true, comparisonMatchesQuestion: true, conclusionFaithful: true, limitationsRespected: true }] } : {}) }) };
      }
      assert.fail(`Unexpected model stage: ${instruction.slice(0, 80)}`);
    },
    calendarAdapter: { getCalendarId: () => 'unused', getEvents: forbidden, insertAppointment: forbidden, cancelAppointment: forbidden,
      updateAppointment: forbidden, checkSlots: forbidden } as never,
  });
}
const payload = (pg: DisposableNativeKnowledgeDatabase, id: string) => JSON.parse(pg.sql(`select payload from public.odin_tasks where id='${id}'`));
const state = (pg: DisposableNativeKnowledgeDatabase, id: string) => pg.sql(`select knowledge_state from public.odin_tasks where id='${id}'`);

test('target guard: disposable local cluster (socket inside the OS temp dir, no TCP), production post-carriage fingerprints reproduced', t => {
  const pg = productionShape(); t.after(() => { pg.close(); b.reset(); });
  const info = JSON.parse(pg.sql(`select jsonb_build_object('addr', inet_server_addr(), 'socketDir', current_setting('unix_socket_directories'),
    'listen', current_setting('listen_addresses'), 'port', current_setting('port'), 'db', current_database(), 'version', current_setting('server_version'))`));
  assert.equal(info.addr, null, 'unix socket connection: no network address');
  assert.equal(info.listen, '', 'TCP disabled');
  assert.ok(realpathSync(info.socketDir).startsWith(realpathSync(tmpdir())), info.socketDir);
  assert.match(info.version, /^17\./u);
  for (const [sig, [def, body]] of Object.entries(PROD_AFTER)) {
    assert.equal(pg.sql(`set search_path = pg_catalog, public; select md5(pg_get_functiondef('${sig}'::regprocedure))||'/'||md5(prosrc) from pg_proc where oid='${sig}'::regprocedure`),
      `${def}/${body}`, sig);
  }
});

test('premise contract: persisted verbatim through the production intake with no migration; bounds agree between application and database', async t => {
  const pg = productionShape(); t.after(() => { pg.close(); b.reset(); });
  const { repo, admit, rawPrepare } = harness(pg);
  const functionsBefore = pg.sql(`select md5(string_agg(md5(pg_get_functiondef(oid)), ',' order by oid)) from pg_proc where pronamespace='public'::regnamespace`);
  const { scope, semantic, taskId } = await admit();
  assert.deepEqual(payload(pg, taskId).semantic, JSON.parse(JSON.stringify(semantic)), 'stored verbatim, premise included');
  assert.deepEqual((await repo.get(scope, taskId))?.input.semantic, semantic, 'read back identically by the production repository');
  // A non-premise contract keeps its exact pre-Phase-2 shape (no premise key).
  const plain = await admit({ premise: false });
  assert.equal('premise' in payload(pg, plain.taskId).semantic, false);

  // Worst case the application admits: maximal anchor (128) and quote (120) of escaped control-free 3-byte characters.
  const worst = { ...semantic, anchor: 'ک'.repeat(128), premise: { ...PREMISE, quote: 'ک'.repeat(110) + ' 30 دقیقه' } };
  assert.ok(configuredSemanticShapeValid(worst));
  const dbBytes = Number(pg.sql(`select octet_length(${`'${JSON.stringify(worst).replaceAll("'", "''")}'`}::jsonb::text)`));
  assert.ok(dbBytes <= CONFIGURED_SEMANTIC_MAX_BYTES, `worst admitted contract is ${dbBytes} database bytes`);
  assert.equal((await rawPrepare(worst)).error, null, 'database accepts every application-admitted contract');

  // Database refusals (direct RPC, bypassing the application): oversized, wrong version, not an object.
  const oversized = { ...semantic, premise: { ...PREMISE, quote: 'x'.repeat(2100) } };
  for (const bad of [oversized, { ...semantic, v: 2 }, [semantic], 'contract']) {
    const { error } = await rawPrepare(bad);
    assert.match(String((error as any)?.message ?? error), /intake_input/u, JSON.stringify(bad).slice(0, 60));
  }
  // Application refusals before any database call: malformed / incompatible premises never reach the intake RPC.
  for (const premise of [{ ...PREMISE, role: 'deadline' }, { ...PREMISE, amount: '30' }, { ...PREMISE, unit: 'second' }, { ...PREMISE, amount: 2000 },
    { ...PREMISE, quote: 'x'.repeat(121) }, { ...PREMISE, extra: true }, null]) {
    assert.equal(configuredSemanticShapeValid({ ...semantic, premise }), false, JSON.stringify(premise));
    const s2 = harness(pg).conversation(), ev = randomUUID(), owner = randomUUID(), order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: 900 };
    await repo.intake(s2, ev, order, 'begin', owner, Q, undefined, 75_000, 4);
    await assert.rejects(repo.intake(s2, ev, order, 'prepare', owner, '', { question: Q, language: 'en', history: [], semantic: { ...semantic, premise } as never }),
      /knowledge_invalid_input/u);
  }
  // The database layer itself checks only object / version / size inside `semantic` (documented: key shape is enforced by the application).
  assert.equal((await rawPrepare({ v: 1, unexpected: true })).error, null);
  assert.equal(pg.sql(`select md5(string_agg(md5(pg_get_functiondef(oid)), ',' order by oid)) from pg_proc where pronamespace='public'::regnamespace`),
    functionsBefore, 'no schema or function change was needed or made');
});

test('grounded task: claimed from the database, executed, verified, finalized and delivered; drain queries track it to zero', async t => {
  const pg = productionShape(); t.after(() => { pg.close(); b.reset(); });
  const { repo, admit, run } = harness(pg);
  const { scope, taskId } = await admit();
  assert.deepEqual(drain(pg), { activeTasks: 1, activeIntakes: 0, openDeliveries: 0 });
  const r = await run(scope, taskId, t);
  assert.deepEqual(r.stages, ['extraction', 'verification']);
  assert.ok(String(r.result.text).startsWith(SAY), r.result.text);
  assert.equal(r.wires[0].groundedReasoning.conclusions[0].relation, 'WITHIN');
  assert.ok(r.delivery, 'finalized with a delivery');
  assert.equal(state(pg, taskId), 'FINALIZED');
  assert.ok(String(JSON.parse(pg.sql(`select knowledge_result from public.odin_tasks where id='${taskId}'`)).text).startsWith(SAY), 'published result persisted');
  assert.ok(Number(pg.sql(`select knowledge_model_attempts from public.odin_tasks where id='${taskId}'`)) >= 1, 'model attempts reserved durably');
  assert.deepEqual(drain(pg), { activeTasks: 0, activeIntakes: 0, openDeliveries: 1 }, 'finalized but undelivered: still not drained');
  const owner = randomUUID();
  const claim = await repo.claimDelivery(scope, r.delivery!.id, owner, 30_000);
  assert.ok(claim, 'delivery claimed');
  assert.equal(claim.text, r.result.text);
  assert.ok(await repo.settleDelivery(scope, { deliveryId: claim.id, owner, fence: claim.fence } as never, { kind: 'API_ACCEPTED', providerMessageId: 'msg-1' }));
  assert.deepEqual(drain(pg), { activeTasks: 0, activeIntakes: 0, openDeliveries: 0 }, 'drained');
});

test('flag off with existing premise tasks: the stored contract runs the unchanged pre-Phase-2 path (lexical gate, no frame)', async t => {
  const pg = productionShape(); t.after(() => { pg.close(); b.reset(); });
  const { admit, run } = harness(pg);
  const { scope, taskId } = await admit();
  const r = await run(scope, taskId, t, { grounded: false });
  // No grounded frame anywhere; the sealed contract still validates. This English phrasing is not admitted by the pre-Phase-2 lexical gate,
  // so it ends exactly as dec8331 does: the safe fallback before any model call (the Swedish factual flag-off case is covered by the durable
  // suite). Nothing is lost or stuck: the task finalizes normally with its fallback.
  assert.ok(r.logs.some(l => l.startsWith('[ConfiguredSemantic]') && l.includes('"outcome":"bound"')));
  assert.ok(r.wires.every(w => !('groundedReasoning' in w) && !('evidenceContract' in w)));
  assert.deepEqual(r.stages, []);
  assert.equal(r.result, null);
  assert.equal(r.published.text, safeUnavailableKnowledge('en').text);
  assert.ok(r.logs.some(l => l.includes('"fallbackReason":"CONTEXT_INVALID"')));
  assert.equal(state(pg, taskId), 'FINALIZED');
});

test('tenant and authority-revision isolation on stored premise tasks', async t => {
  const pg = productionShape(); t.after(() => { pg.close(); b.reset(); configureDurablePublicationScope(); });
  configureDurablePublicationScope({ attestation: DURABLE_PUBLICATION_SCOPE_ATTESTATION, entitled: id => id === 3 || id === 101 });
  const { repo, admit, run } = harness(pg);
  const a = await admit();
  // Cross-tenant: another tenant's scope with the same task id sees nothing and cannot claim it.
  const foreign = { ...a.scope, businessId: 101 };
  assert.equal(await repo.get(foreign, a.taskId), null);
  assert.equal(await repo.claim(foreign, a.taskId, randomUUID(), 30_000), null);
  assert.equal(state(pg, a.taskId), 'ACCEPTED');
  // Executor bound to another tenant's configuration refuses before any model call.
  const cross = await run(a.scope, a.taskId, t, { businessId: 101 });
  assert.equal(cross.result, null); assert.deepEqual(cross.stages, []);
  assert.ok(cross.logs.some(l => l.includes('"reason":"BUSINESS_SCOPE"')), JSON.stringify(cross.logs.slice(-3)));
  // Catalog authority revision changed after admission (duration edited): the sealed revision no longer binds; refused before any model call.
  const b2 = await admit();
  const revised = SERVICES.map(s => s.id === CUT ? { ...s, durationMinutes: 20 } : s);
  const stale = await run(b2.scope, b2.taskId, t, { services: revised });
  assert.equal(stale.result, null); assert.deepEqual(stale.stages, []);
  assert.ok(stale.logs.some(l => l.includes('"reason":"SEMANTIC_CONTRACT"')), JSON.stringify(stale.logs.slice(-3)));
  // Stored contracts are immutable after acceptance (database guard), so a stored premise cannot be swapped in place.
  const c = await admit({ businessId: 101 });
  assert.throws(() => pg.sql(`update public.odin_tasks set payload = jsonb_set(payload, '{semantic}', '${JSON.stringify(a.semantic)}'::jsonb) where id='${c.taskId}'`),
    /knowledge_immutable_acceptance/u);
  // A tenant-3 contract replayed into a tenant-101 turn is stored (shape-valid) but refused at execution by the seal before any model call.
  const s4 = harness(pg).conversation(101), ev = randomUUID(), own = randomUUID(), order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: 970 };
  await repo.intake(s4, ev, order, 'begin', own, Q, undefined, 75_000, 4);
  await repo.intake(s4, ev, order, 'prepare', own, '', { question: Q, language: 'en', history: [], semantic: a.semantic as never });
  const replay = await repo.intake(s4, ev, order, 'reconcile', own);
  const copied = await run(s4, replay.result.acceptance!.task!.id, t);
  assert.equal(copied.result, null); assert.deepEqual(copied.stages, []);
  assert.ok(copied.logs.some(l => l.includes('"reason":"SEMANTIC_CONTRACT"')), JSON.stringify(copied.logs.slice(-3)));
  assert.equal(copied.published.text, safeUnavailableKnowledge('en').text, 'safe fallback, never the other tenant\'s conclusion');
});

test('rollback hazard: the dec8331 binary cannot read premise tasks or their deliveries; drain queries are the exact gate', async t => {
  const pg = productionShape(); t.after(() => { pg.close(); b.reset(); });
  const { repo, admit, run, key } = harness(pg);
  const baseline = new BaselineRepository(pg.db as never, async (s: KnowledgeScope) => key(s), async () => true, true);
  const legacy = await admit({ premise: false });
  const active = await admit(), stuck = await admit();
  assert.deepEqual(drain(pg), { activeTasks: 2, activeIntakes: 0, openDeliveries: 0 });
  // Old binary: non-premise tasks are unaffected; every read of a premise task fails (get, recover, claim and delivery read through it).
  assert.ok(await baseline.get(legacy.scope, legacy.taskId));
  await assert.rejects(baseline.get(active.scope, active.taskId), /knowledge_invalid_input/u);
  await assert.rejects(baseline.recover(active.scope), /knowledge_invalid_input/u);
  assert.equal(state(pg, active.taskId), 'ACCEPTED', 'recover attempt left the task as it was');
  // Finalized but undelivered: the old binary's delivery claim reads the task first, so open deliveries must also block rollback.
  const done = await run(active.scope, active.taskId, t);
  assert.ok(done.delivery);
  assert.deepEqual(drain(pg), { activeTasks: 1, activeIntakes: 0, openDeliveries: 1 });
  await assert.rejects(baseline.claimDelivery(active.scope, done.delivery!.id, randomUUID(), 30_000), /knowledge_invalid_input/u);
  const owner = randomUUID();
  const claim = await repo.claimDelivery(active.scope, done.delivery!.id, owner, 30_000);
  assert.ok(claim, 'the new binary still delivers it');
  assert.ok(await repo.settleDelivery(active.scope, { deliveryId: claim.id, owner, fence: claim.fence } as never, { kind: 'API_ACCEPTED', providerMessageId: 'msg-2' }));
  // The old claim is worse than a read failure: the database transition commits (lease taken, run attempt spent) before the old binary fails
  // to decode the row, so the task sits RUNNING under a dead owner until the lease expires and the attempt budget drains. Hence: never roll
  // the binary back while a premise task is non-terminal.
  const deadOwner = randomUUID();
  await assert.rejects(baseline.claim(stuck.scope, stuck.taskId, deadOwner, 30_000), /knowledge_invalid_input/u);
  assert.deepEqual(JSON.parse(pg.sql(`select jsonb_build_array(knowledge_state, knowledge_owner, knowledge_run_attempts) from public.odin_tasks where id='${stuck.taskId}'`)),
    ['RUNNING', deadOwner, 1]);
  assert.equal(await repo.claim(stuck.scope, stuck.taskId, randomUUID(), 30_000), null, 'blocked until the dead lease expires');
  assert.deepEqual(drain(pg), { activeTasks: 1, activeIntakes: 0, openDeliveries: 0 }, 'the gate still reports it');
  // Drained conversation: the old recovery path reads nothing; terminal premise rows stay (never deleted) and remain unreadable by it.
  assert.deepEqual(await baseline.recover(active.scope), []);
  await assert.rejects(baseline.get(active.scope, active.taskId), /knowledge_invalid_input/u);
  // An in-flight intake (prepared, not yet attached) is counted by the drain gate.
  const s3 = harness(pg).conversation(), ev = randomUUID(), own = randomUUID(), order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: 950 };
  await repo.intake(s3, ev, order, 'begin', own, Q, undefined, 75_000, 4);
  await repo.intake(s3, ev, order, 'prepare', own, '', { question: Q, language: 'en', history: [], semantic: active.semantic as never });
  assert.equal(drain(pg).activeIntakes, 1, 'prepared premise intake blocks rollback');
});
