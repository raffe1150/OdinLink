import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeSourceRevision } from '../../knowledge';
import { pinCorpus } from '../../src/experimental/knowledge-reference/corpus';
import { approvingVerifier, scriptedProvider } from '../../src/experimental/knowledge-reference/eval/scripted';
import type { Language, ProviderRequest } from '../../src/experimental/knowledge-reference/types';
import { captureVerified, resultDigest, safeUnavailableKnowledge, scopeKey, type KnowledgeAuthority,
  type KnowledgeTask, type TaskToken, type VerifiedKnowledge } from '../../src/p2/knowledge-lifecycle';
import { configureCanonicalMessageSpend, inboundMessageSpendKey } from '../../src/ai/knowledge-model-policy';
import { KnowledgeRunner, deliverKnowledge } from '../../src/p2/knowledge-runner';
import { referenceMoneyKeys } from '../../src/p2/reference-knowledge-executor';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle, type FakeResultPolicy } from '../helpers/fake-knowledge-lifecycle';
import { directServiceQuestions, serviceFactText } from '../fixtures/direct-service-questions';
import { incidentChannels } from '../helpers/p0-incident-knowledge';
import { configuredEvidence, evaluateMixedReference, meaning, virtualSource,
  type Obligation, type Snapshot, type Turn } from './typed-configured-reference';
import { bindingFor, coverageRow, envelopeDigest, inventoryRevision, pricePin, protocol, readResult,
  type ConfiguredResult } from './configured-result-envelope';

const service = { id: 'consultation', name: 'Video Consultation', active: true, businessId: 77, price: 700, currency: 'SEK' };
const doc = (id: string, content: string) => ({
  id, content, createdAt: '2026-01-01', updatedAt: '2026-01-01', title: id, type: 'text' as const,
  status: 'ready' as const, businessId: 77, metadata: {},
});
const document = doc('parking', 'Visitor parking is in the north garage. Parking spaces cannot be reserved.');
const brochure = doc('brochure', 'A previous brochure listed Video Consultation at 900 EUR.');
const price: Obligation = { subject: service.id, authority: 'configured', attribute: 'price', scope: 'current_tenant_catalog', qualifiers: ['currency'] };
const parking: Obligation = { subject: 'visitor parking', authority: 'documentary', attribute: 'location and conditions', scope: 'site visit', qualifiers: ['no reservation'] };
const languages: Record<Language, readonly [string, string]> = {
  en: ['Where can I park?', document.content],
  sv: ['Var kan jag parkera?', 'Besöksparkeringen ligger i norra garaget och platserna kan inte reserveras.'],
  de: ['Wo kann ich parken?', 'Besucher parken in der Nordgarage. Plätze können nicht reserviert werden.'],
  es: ['¿Dónde puedo aparcar?', 'El aparcamiento para visitantes está en el garaje norte y no se pueden reservar plazas.'],
  fa: ['کجا می‌توانم پارک کنم؟', 'پارکینگ بازدیدکنندگان در گاراژ شمالی است و جای پارک رزرو نمی‌شود.'],
  ar: ['أين يمكنني ركن السيارة؟', 'موقف الزوار في المرآب الشمالي ولا يمكن حجز الأماكن.'],
};
const priceReply = (language: Language) => {
  if (language === 'fa') return 'هزینه فعلی این خدمت در فهرست خدمات برای Video Consultation برابر با ۷۰۰ کرون سوئد (SEK) است.';
  if (language === 'ar') return 'السعر الحالي لهذه الخدمة في قائمة الخدمات لدى الاستوديو، Video Consultation، هو ٧٠٠ كرونة سويدية (SEK).';
  return serviceFactText[language](service.name, 700, 'SEK', 45, 0);
};
const docPins = (snapshot: Snapshot) => snapshot.documents.map(source => ({ id: source.id, revision: knowledgeSourceRevision(source) }));
const selectedPrice = (turn: Turn, snapshot: Snapshot) => configuredEvidence(turn, snapshot).find(value => value.attribute === 'price');
const asLegacyContract = (value: ConfiguredResult | VerifiedKnowledge) => value as unknown as VerifiedKnowledge;
const historicalExposure = 'historical-unknown';
test.before(() => configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 }));
test.after(() => configureCanonicalMessageSpend(null));
type Phase = 'evidence_resolution' | 'extraction_completion' | 'verification_admission' | 'verification_completion' |
  'result_acceptance' | 'finalization' | 'delivery_claim' | 'native_dispatch';
type Mutation = (snapshot: Snapshot) => Snapshot;

class OfflineLifecycle {
  readonly turn: Turn;
  readonly initial: Snapshot;
  snapshot: Snapshot;
  generation = 1;
  now = Date.now();
  emitTyped = true;
  simulateAtomicCommit = true;
  fault?: (phase: Phase) => void;
  afterNativeRead?: () => void;
  uncertainNativeReceipt = false;
  atCommit?: (phase: Parameters<FakeResultPolicy['commitCurrent']>[1]) => void;
  readonly calls: ProviderRequest[] = [];
  readonly exposures = new Map<string, 'unknown' | 'settled'>([[historicalExposure, 'unknown']]);
  readonly sent: string[] = [];
  readonly db = new FakeKnowledgeDatabase();

  constructor(language: Language = 'en', channel: Turn['scope']['channel'] = 'telegram') {
    this.turn = { scope: { businessId: 77, channel, providerAccount: 'offline-account', conversationId: 'offline-conversation' },
      language, question: [directServiceQuestions[language](service.name)[0], languages[language][0]].join(' '), history: [] };
    this.snapshot = this.initial = { scope: this.turn.scope, services: [service], documents: [document, brochure] };
  }
  write(change: Mutation) {
    this.snapshot = change(this.snapshot);
    this.generation++;
  }
  private read(task: KnowledgeTask) {
    try {
      const result = readResult(task.result);
      if (envelopeDigest(result) !== task.resultDigest) return null;
      if (result.protocol === protocol && (scopeKey(result.binding.scope) !== scopeKey(task.scope) ||
          result.binding.turnId !== task.turnId || result.binding.eventId !== task.eventId ||
          result.binding.sequence !== task.sequence)) return null;
      return result;
    } catch { return null; }
  }
  private scopeCurrent(task: KnowledgeTask) {
    return scopeKey(task.scope) === scopeKey(this.snapshot.scope);
  }
  snapshotCurrent(result: ConfiguredResult, turn: Turn = this.turn) {
    const current = selectedPrice(turn, this.snapshot);
    const pins = docPins(this.snapshot);
    return !!current && current.catalogRevision === result.inventory.catalogRevision &&
      (!result.configured || current.revision === result.configured.revision &&
        current.serviceId === result.configured.serviceId && current.value === result.configured.value &&
        current.currency === result.configured.currency) &&
      inventoryRevision(pins) === result.inventory.revision &&
      result.sources.every(pin => pins.some(source => source.id === pin.id && source.revision === pin.revision));
  }
  private isCurrent(task: KnowledgeTask) {
    const result = this.read(task);
    return this.scopeCurrent(task) && !!result && (result.protocol !== protocol ||
      this.generation === result.inventory.generation &&
      this.snapshotCurrent(result, { ...task.input, language: task.input.language as Language, scope: task.scope }));
  }
  readonly oldAuthority: KnowledgeAuthority = async task => {
    try { return this.scopeCurrent(task) && task.result?.protocol !== protocol &&
      resultDigest(captureVerified(task.result!)) === task.resultDigest; }
    catch { return false; }
  };
  readonly authority: KnowledgeAuthority = async task => this.isCurrent(task);
  worker(reader: 'old' | 'new' = 'new', db = this.db) {
    if (reader === 'old') return new FakeKnowledgeLifecycle(db, () => this.now, this.oldAuthority);
    return new FakeKnowledgeLifecycle(db, () => this.now, this.authority, {
      capture: value => asLegacyContract(readResult(value)),
      digest: envelopeDigest,
      canWithdraw: task => this.scopeCurrent(task) && this.read(task)?.protocol === protocol && !this.isCurrent(task),
      commitCurrent: (task, phase) => {
        this.atCommit?.(phase);
        return !this.simulateAtomicCommit || this.isCurrent(task);
      },
    });
  }
  async start(repo = this.worker()) {
    const accepted = await repo.accept(this.turn.scope, 'offline-event', this.turn, { executionMs: 75_000 });
    repo.database.rows.tasks.get(accepted.task!.id)!.publicationV2 = true;
    const task = await repo.claim(this.turn.scope, accepted.task!.id, 'initial', 15_000);
    assert.ok(task);
    const token: TaskToken = { taskId: task.id, owner: 'initial', fence: task.fence };
    return { task, token, repo };
  }
  async extract(task: KnowledgeTask, token: TaskToken, repo: FakeKnowledgeLifecycle,
    options: { partial?: boolean; interrupted?: 'answer' | 'verifier'; replacement?: Obligation } = {}) {
    if (!this.emitTyped) return null;
    const initial = this.snapshot, generation = this.generation;
    this.fault?.('evidence_resolution');
    const current = () => generation === this.generation && scopeKey(initial.scope) === scopeKey(task.scope);
    if (!current()) return null;
    const evidence = selectedPrice(this.turn, initial);
    assert.ok(evidence);
    const virtual = virtualSource(evidence);
    const docs = docPins(initial);
    const corpus = pinCorpus(task.scope.businessId, [...initial.documents.map((source, i) => ({ ...source, ...docs[i] })), virtual]).corpus!;
    const items = [price, parking];
    const texts = [priceReply(this.turn.language), languages[this.turn.language][1]];
    const units = [virtual.id, document.id].map((id, i) => ({
      id: 'unit' + i, text: texts[i], modality: 'descriptive' as const, conditions: [],
      citations: [], evidence: corpus.evidence.passages.filter(p => p.sourceId === id).map(p => p.ref), addresses: ['answer' + i],
    }));
    const verify = approvingVerifier(sent => items.map((item, i) => ({
      id: 'verify' + i, description: meaning(i === 1 && options.replacement ? options.replacement : item),
      kind: 'information', availableInSources: true, sourcesConflict: false, conflictingQuotes: [],
      status: 'complete', coveredByUnits: sent.filter(unit => unit.id === 'unit' + i).map(unit => unit.id), missingInformation: [],
    })));
    const mock = scriptedProvider({ answer: { language: this.turn.language, draft: '', units,
      obligations: items.map((item, i) => ({ id: 'answer' + i, description: meaning(item), status: 'answered' })) },
    verifier: sent => {
      const result = verify(sent);
      if (!options.partial) return result;
      return { ...result, units: result.units.map(unit => unit.unitId === 'unit0'
        ? { ...unit, verdict: 'NOT_ENTAILED' as const, conditionsPreserved: false } : unit) };
    } }, this.calls);
    const result = await evaluateMixedReference(this.turn, items, async () => this.snapshot, async request => {
      if (request.role === 'verifier') this.fault?.('verification_admission');
      if (!current() || !await repo.reserveModelAttempt(task.scope, token)) throw Error('offline_fenced');
      const stage = request.role === 'answer' ? 'extraction' : 'verification';
      const { requestKey, reservationKey: key } = referenceMoneyKeys(task, stage);
      assert.equal(requestKey, inboundMessageSpendKey({ businessId: task.scope.businessId, channel: task.scope.channel,
        account: task.scope.providerAccount, eventId: task.eventId }));
      assert.ok(!this.exposures.has(key));
      this.exposures.set(key, 'unknown');
      const response = await mock(request);
      if (options.interrupted === request.role) throw Error('offline_receipt_unknown');
      this.exposures.set(key, 'settled');
      this.fault?.(stage === 'extraction' ? 'extraction_completion' : 'verification_completion');
      if (!current()) throw Error('offline_stale');
      return response;
    });
    if (!current() || !result.result || !['complete', 'partial'].includes(result.outcome)) return null;
    const sources = result.result.citedSources.filter(pin => pin.id !== virtual.id);
    const complete = result.outcome === 'complete';
    const envelope: ConfiguredResult = {
      protocol, independentlyVerified: true, completeRequiredFacts: complete, text: result.result.text,
      binding: bindingFor(task), configured: complete ? pricePin(evidence) : null, sources,
      inventory: { revision: inventoryRevision(docs), catalogRevision: evidence.catalogRevision, generation },
      coverage: [coverageRow(price, complete ? [service.id] : [], complete ? 'none' : 'unverified'),
        coverageRow(parking, sources.map(pin => pin.id))],
    };
    readResult(envelope);
    return envelope;
  }
  async acceptResult(repo: FakeKnowledgeLifecycle, token: TaskToken, value: ConfiguredResult) {
    this.fault?.('result_acceptance');
    return repo.verified(this.turn.scope, token, asLegacyContract(value));
  }
  async finalize(repo: FakeKnowledgeLifecycle, token: TaskToken) {
    this.fault?.('finalization');
    return repo.finalize(this.turn.scope, token);
  }
  async dispatch(repo: FakeKnowledgeLifecycle, taskId: string, deliveryId: string, reader: 'old' | 'new' = 'new') {
    this.fault?.('delivery_claim');
    return deliverKnowledge(repo, {
      authorize: reader === 'old' ? this.oldAuthority : this.authority,
      resolve: async task => ({ recipient: 'scripted-recipient', ...task.scope, taskId: task.id }),
      eligible: async (task, target) => this.scopeCurrent(task) && target.taskId === task.id &&
        target.businessId === task.scope.businessId && target.conversationId === task.scope.conversationId,
      send: async (_, content) => {
        this.fault?.('native_dispatch');
        const task = await repo.get(this.turn.scope, taskId);
        if (!task || !this.isCurrent(task) || task.result?.text !== content)
          return { kind: 'DEFINITIVELY_UNSENT', retryable: false };
        this.afterNativeRead?.();
        this.sent.push(content);
        if (this.uncertainNativeReceipt) return { kind: 'AMBIGUOUS' };
        return { kind: 'API_ACCEPTED', providerMessageId: 'scripted-receipt' };
      },
    }, this.turn.scope, taskId, deliveryId, 'native-worker');
  }
}

async function prepare(world: OfflineLifecycle) {
  const started = await world.start();
  const result = await world.extract(started.task, started.token, started.repo);
  assert.ok(result);
  return { ...started, result };
}
const changePrice: Mutation = current => ({ ...current, services: [{ ...service, price: 800 }] });
const unavailable = (language = 'en') => safeUnavailableKnowledge(language).text;
const assertNoNewExposure = (world: OfflineLifecycle, prior: Map<string, string>) => assert.deepEqual(world.exposures, prior);

for (const channel of incidentChannels) for (const language of Object.keys(languages) as Language[]) {
  test(`mixed-source results survive durable verification and guarded delivery in ${channel}/${language}`, async () => {
    const world = new OfflineLifecycle(language, channel);
    const { task, token, repo, result } = await prepare(world);
    assert.equal(result.completeRequiredFacts, true);
    assert.equal(result.configured?.value, 700);
    assert.equal(result.configured.currency, 'SEK');
    assert.match(result.text, /SEK/u);
    assert.doesNotMatch(result.text, /900 EUR/u);
    assert.ok(result.text.includes(languages[language][1]));
    for (const call of world.calls) {
      assert.ok(call.input.includes(JSON.stringify(world.turn.question)));
      for (const source of world.snapshot.documents) assert.ok(call.input.includes(source.content.split('. ')[0]));
    }
    assert.deepEqual(world.calls.map(call => call.role), ['answer', 'verifier']);
    assert.ok(await world.acceptResult(repo, token, result));
    const delivery = await world.finalize(repo, token);
    assert.ok(delivery);
    const prior = new Map(world.exposures);
    assert.equal((await world.dispatch(repo, task.id, delivery.id))?.outcome.kind, 'API_ACCEPTED');
    assert.equal((await repo.accept(world.turn.scope, task.eventId, world.turn)).inserted, false);
    assert.equal(await world.dispatch(repo, task.id, delivery.id), null);
    assert.deepEqual(world.sent, [result.text]);
    assertNoNewExposure(world, prior);
  });
}

test('documentary-only partial remains explicitly incomplete and excludes unverified configured text', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo } = await world.start();
  const result = await world.extract(task, token, repo, { partial: true });
  assert.ok(result);
  assert.equal(result.configured, null);
  assert.equal(result.completeRequiredFacts, false);
  assert.deepEqual(result.coverage.map(row => [row.state, row.reason]), [['unresolved', 'unverified'], ['verified', 'none']]);
  assert.doesNotMatch(result.text, /700|900|SEK|EUR/u);
  assert.ok(await world.acceptResult(repo, token, result));
  const delivery = await world.finalize(repo, token);
  assert.ok(delivery);
  await world.dispatch(repo, task.id, delivery.id);
  assert.deepEqual(world.sent, [result.text]);
});

test('legacy complete, partial and unavailable results retain their exact persisted digest across reader versions', async () => {
  const sources = docPins({ scope: new OfflineLifecycle().turn.scope, services: [], documents: [document] });
  const fixtures: VerifiedKnowledge[] = [
    { protocol: 'evidence-first-v2', independentlyVerified: true, completeRequiredFacts: true, text: document.content, sources },
    { protocol: 'evidence-first-partial-v1', independentlyVerified: true, completeRequiredFacts: false, text: document.content, sources },
    safeUnavailableKnowledge('en'),
  ];
  for (const fixture of fixtures) {
    for (const reader of ['old', 'new'] as const) {
      const world = new OfflineLifecycle();
      const { task, token, repo } = await world.start(world.worker('old'));
      assert.ok(await repo.verified(task.scope, token, fixture));
      assert.equal(envelopeDigest(fixture), resultDigest(fixture));
      const delivery = await world.finalize(repo, token);
      assert.ok(delivery);
      const restored = FakeKnowledgeDatabase.restore(world.db.dump());
      const replacement = world.worker(reader, restored);
      assert.equal((await replacement.get(task.scope, task.id))?.resultDigest, resultDigest(fixture));
      assert.equal((await world.dispatch(replacement, task.id, delivery.id, reader))?.outcome.kind, 'API_ACCEPTED');
      assert.deepEqual(world.sent, [fixture.text]);
    }
  }
});

test('unsupported, malformed or incomplete typed envelopes and cross-task rebinding fail closed', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo, result } = await prepare(world);
  assert.throws(() => captureVerified(asLegacyContract(result)));
  assert.throws(() => readResult({ ...result, protocol: 'configured-evidence-v2' }));
  assert.throws(() => readResult({ ...result, protocol: 'evidence-first-v2' }));
  for (const changed of [
    { ...result, configured: null },
    { ...result, coverage: [result.coverage[0], result.coverage[0]] },
    { ...result, coverage: [{ ...result.coverage[0], identity: meaning({ ...price, qualifiers: [] }) }, result.coverage[1]] },
    { ...result, coverage: [result.coverage[0], { ...result.coverage[1], pins: [] }] },
    { ...result, sources: [] },
    { ...result, inventory: { ...result.inventory, revision: 'missing' } },
    { ...result, configured: { ...result.configured, businessId: 99 } },
    { ...result, configured: { ...result.configured, currency: 'bad' } },
    { ...result, completeRequiredFacts: false },
  ]) assert.throws(() => readResult(changed));
  assert.notEqual(envelopeDigest(result), envelopeDigest({ ...result, text: 'Substituted customer reply' }));
  assert.notEqual(envelopeDigest(result), envelopeDigest({ ...result, coverage: [result.coverage[0],
    { ...result.coverage[1], identity: meaning({ ...parking, qualifiers: ['staff only'] }) }] }));
  assert.notEqual(envelopeDigest(result), envelopeDigest({ ...result, inventory: { ...result.inventory, generation: 2 } }));
  assert.equal(await world.acceptResult(repo, token, { ...result, binding: { ...result.binding, eventId: 'other-event' } }), false);
  assert.equal((await repo.get(task.scope, task.id))?.state, 'RUNNING');
});

test('equal-count independent obligation substitution cannot mint an artifact', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo } = await world.start();
  assert.equal(await world.extract(task, token, repo, { replacement: { ...parking, scope: 'staff parking' } }), null);
  assert.equal((await repo.get(task.scope, task.id))?.state, 'RUNNING');
});

test('mutations at all eight lifecycle boundaries prevent stale facts from entering mocked native dispatch', async () => {
  const cases: ReadonlyArray<readonly [Phase, number, boolean]> = [
    ['evidence_resolution', 0, false], ['extraction_completion', 1, false],
    ['verification_admission', 1, false], ['verification_completion', 2, false],
    ['result_acceptance', 2, false], ['finalization', 2, true],
    ['delivery_claim', 2, true], ['native_dispatch', 2, false],
  ];
  for (const [phase, calls, sendsUnavailable] of cases) {
    const world = new OfflineLifecycle();
    const { task, token, repo } = await world.start();
    world.fault = current => {
      if (phase === current) {
        world.write(changePrice);
        world.fault = undefined;
      }
    };
    const envelope = await world.extract(task, token, repo);
    if (envelope && await world.acceptResult(repo, token, envelope)) {
      const delivery = await world.finalize(repo, token);
      if (delivery) await world.dispatch(repo, task.id, delivery.id);
    }
    assert.equal(world.fault, undefined, phase);
    assert.deepEqual(world.sent, sendsUnavailable ? [unavailable()] : [], phase);
    assert.equal(world.calls.length, calls, phase);
    assert.equal(world.exposures.get(historicalExposure), 'unknown', phase);
  }
});

test('all configured authority changes and full documentary inventory changes invalidate finalized artifacts', async () => {
  const edits: Record<string, Mutation> = {
    price: changePrice,
    currency: s => ({ ...s, services: [{ ...service, currency: 'USD' }] }),
    deactivation: s => ({ ...s, services: [{ ...service, active: false }] }),
    deletion: s => ({ ...s, services: [] }),
    identity: s => ({ ...s, services: [{ ...service, id: 'replacement' }] }),
    aliasMembership: s => ({ ...s, services: [{ ...service, aliases: ['Online Visit'] }] }),
    newlyAmbiguousAlias: s => ({ ...s, services: [service, { ...service, id: 'other', name: 'Another Service', aliases: [service.name] }] }),
    newlyAmbiguousName: s => ({ ...s, services: [service, { ...service, id: 'other' }] }),
    citedRevision: s => ({ ...s, documents: [{ ...document, content: 'Park in the east garage.' }, brochure] }),
    uncitedRevision: s => ({ ...s, documents: [document, { ...brochure, content: 'Another parking restriction applies.' }] }),
    newDocument: s => ({ ...s, documents: [...s.documents, doc('new', 'The garage is closed on Mondays.')] }),
    foreignDocument: s => ({ ...s, documents: [{ ...document, businessId: 99 }, brochure] }),
    foreignService: s => ({ ...s, services: [{ ...service, businessId: 99 }] }),
    foreignScope: s => ({ ...s, scope: { ...s.scope, businessId: 99 } }),
  };
  for (const [label, edit] of Object.entries(edits)) {
    const world = new OfflineLifecycle();
    const { task, token, repo, result } = await prepare(world);
    assert.ok(await world.acceptResult(repo, token, result), label);
    const delivery = await world.finalize(repo, token);
    assert.ok(delivery, label);
    const prior = new Map(world.exposures);
    world.write(edit);
    assert.equal(world.snapshotCurrent(result), false, label);
    await world.dispatch(repo, task.id, delivery.id);
    await world.dispatch(repo, task.id, delivery.id);
    assert.deepEqual(world.sent, label === 'foreignScope' ? [] : [unavailable()], label);
    assertNoNewExposure(world, prior);
  }
});

test('restoring all original values after a committed edit does not resurrect verified data (ABA)', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo, result } = await prepare(world);
  assert.ok(await world.acceptResult(repo, token, result));
  const delivery = await world.finalize(repo, token);
  assert.ok(delivery);
  world.write(changePrice);
  world.write(() => world.initial);
  assert.equal(world.snapshotCurrent(result), true, 'projection alone cannot distinguish restored values');
  assert.equal(world.calls.length, 2);
  assert.equal((await world.dispatch(repo, task.id, delivery.id))?.outcome.kind, 'API_ACCEPTED');
  assert.deepEqual(world.sent, [unavailable()]);
  assert.deepEqual(world.db.rows.tasks.get(task.id)?.withdrawnResult, { result, digest: envelopeDigest(result) });
  assert.equal(world.db.rows.deliveries.get(delivery.id)?.text, unavailable());
});

for (const phase of ['finalize', 'send'] as const) {
  test(`an atomic simulation fence closes the ${phase} read-to-commit race; a snapshot check alone leaves a gap`, async () => {
    for (const atomic of [false, true]) {
      const world = new OfflineLifecycle();
      world.simulateAtomicCommit = atomic;
      const { task, token, repo, result } = await prepare(world);
      assert.ok(await world.acceptResult(repo, token, result));
      if (phase === 'finalize') {
        world.atCommit = boundary => {
          if (boundary === phase) world.write(changePrice);
        };
        const final = await world.finalize(repo, token);
        if (atomic) {
          assert.equal(final, null);
          assert.equal((await repo.get(task.scope, task.id))?.state, 'VERIFIED');
        } else {
          assert.ok(final);
          assert.equal(final.text, result.text, 'snapshot-only check wrote a stale final');
          await world.dispatch(repo, task.id, final.id);
          assert.deepEqual(world.sent, [unavailable()]);
        }
      } else {
        const final = await world.finalize(repo, token);
        assert.ok(final);
        world.atCommit = boundary => {
          if (boundary === phase) world.write(changePrice);
        };
        const outcome = await world.dispatch(repo, task.id, final.id);
        assert.equal(outcome?.outcome.kind, atomic ? undefined : 'DEFINITIVELY_UNSENT');
        assert.equal(world.db.rows.deliveries.get(final.id)?.attempts, atomic ? 0 : 1);
        assert.deepEqual(world.sent, []);
      }
    }
  });
}

test('the last native read cannot atomically fence the external provider side effect', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo, result } = await prepare(world);
  assert.ok(await world.acceptResult(repo, token, result));
  const delivery = await world.finalize(repo, token);
  assert.ok(delivery);
  world.afterNativeRead = () => world.write(changePrice);
  assert.equal((await world.dispatch(repo, task.id, delivery.id))?.outcome.kind, 'API_ACCEPTED');
  assert.deepEqual(world.sent, [result.text], 'intentional scripted counterexample for the external race');
  assert.equal(world.snapshotCurrent(result), false);
  assert.equal(await world.dispatch(repo, task.id, delivery.id), null);
  assert.equal(world.sent.length, 1);
});

for (const phase of ['answer', 'verifier'] as const) {
  test(`replacing a worker after uncertain ${phase} dispatch is final-only and retains the original exposure`, async () => {
    const world = new OfflineLifecycle();
    const { task, token, repo } = await world.start();
    assert.equal(await world.extract(task, token, repo, { interrupted: phase }), null);
    const stage = phase === 'answer' ? 'extraction' : 'verification';
    const spend = referenceMoneyKeys(task, stage);
    assert.equal(world.exposures.get(spend.reservationKey), 'unknown');
    const prior = new Map(world.exposures);
    world.now += 16_000;
    const restored = FakeKnowledgeDatabase.restore(world.db.dump());
    const replacementRepo = world.worker('new', restored);
    let additionalCalls = 0;
    const replacement = new KnowledgeRunner(replacementRepo, async () => { additionalCalls++; return null; }, 'replacement');
    const final = await replacement.run(task.scope, task.id);
    assert.ok(final);
    assert.equal(final.text, unavailable());
    assert.equal(additionalCalls, 0);
    assert.equal(await world.finalize(repo, token), null, 'expired worker fence cannot finalize');
    assertNoNewExposure(world, prior);
    assert.equal(world.exposures.get(historicalExposure), 'unknown');
    const replay = await replacementRepo.accept(task.scope, task.eventId, world.turn);
    assert.equal(replay.inserted, false);
    assert.deepEqual(referenceMoneyKeys(replay.task!, stage), spend);
  });
}

test('lease loss, deadline expiry and cross-tenant access cannot accept or deliver a typed result', async () => {
  for (const advance of [15_001, 75_001]) {
    const world = new OfflineLifecycle();
    const { task, token, repo, result } = await prepare(world);
    world.now += advance;
    assert.equal(await world.acceptResult(repo, token, result), false);
    assert.equal(await world.finalize(repo, token), null);
    const foreign = { ...task.scope, businessId: 99 };
    assert.equal(await repo.get(foreign, task.id), null);
    assert.notEqual(referenceMoneyKeys({ ...task, scope: foreign }, 'extraction').requestKey,
      referenceMoneyKeys(task, 'extraction').requestKey);
    assert.deepEqual(world.sent, []);
  }
  const world = new OfflineLifecycle();
  const { task, token, repo, result } = await prepare(world);
  assert.ok(await world.acceptResult(repo, token, result));
  const delivery = await world.finalize(repo, token);
  assert.ok(delivery);
  world.now += 75_001;
  assert.equal(await world.dispatch(repo, task.id, delivery.id), null);
  assert.deepEqual(world.sent, []);
});

test('mixed workers cannot reinterpret typed rows and disabling emission keeps guarded in-flight delivery available', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo, result } = await prepare(world);
  assert.ok(await world.acceptResult(repo, token, result));
  const old = world.worker('old');
  assert.equal(await world.finalize(old, token), null);
  const oldCopy = FakeKnowledgeDatabase.restore(world.db.dump());
  assert.equal(await world.finalize(world.worker('old', oldCopy), token), null);
  world.emitTyped = false;
  const prior = new Map(world.exposures);
  assert.equal(await world.extract(task, token, repo), null);
  const delivery = await world.finalize(repo, token);
  assert.ok(delivery);
  const restored = FakeKnowledgeDatabase.restore(world.db.dump());
  assert.equal(await world.dispatch(world.worker('old', restored), task.id, delivery.id, 'old'), null);
  assert.equal(restored.rows.deliveries.get(delivery.id)?.attempts, 0);
  const replacement = world.worker('new', restored);
  assert.equal((await world.dispatch(replacement, task.id, delivery.id))?.outcome.kind, 'API_ACCEPTED');
  assert.equal((await replacement.accept(task.scope, task.eventId, world.turn)).inserted, false);
  assert.equal(await world.dispatch(replacement, task.id, delivery.id), null);
  assertNoNewExposure(world, prior);
  assert.deepEqual(world.sent, [result.text]);
});

test('concurrent delivery claims and an ambiguous native receipt never produce a second send', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo, result } = await prepare(world);
  assert.ok(await world.acceptResult(repo, token, result));
  const delivery = await world.finalize(repo, token);
  assert.ok(delivery);
  const prior = new Map(world.exposures);
  world.uncertainNativeReceipt = true;
  const outcomes = await Promise.all([repo, world.worker()].map(worker => world.dispatch(worker, task.id, delivery.id)));
  assert.equal(outcomes.filter(item => item?.outcome.kind === 'AMBIGUOUS').length, 1);
  assert.equal(world.db.rows.deliveries.get(delivery.id)?.state, 'UNCERTAIN');
  world.write(changePrice);
  assert.equal(await world.dispatch(world.worker(), task.id, delivery.id), null);
  assert.deepEqual(world.sent, [result.text]);
  assertNoNewExposure(world, prior);
});

test('one commit-race fence also rejects stale result acceptance without recording a verified artifact', async () => {
  const world = new OfflineLifecycle();
  const { task, token, repo, result } = await prepare(world);
  world.atCommit = phase => {
    if (phase === 'accept_result') world.write(changePrice);
  };
  assert.equal(await world.acceptResult(repo, token, result), false);
  assert.equal((await repo.get(task.scope, task.id))?.result, null);
  assert.equal(await world.finalize(repo, token), null);
  assert.equal(world.calls.length, 2);
});
