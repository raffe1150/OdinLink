import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { knowledgeSourceRevision } from '../../../knowledge';
import { captureVerified, resultDigest, safeUnavailableKnowledge, scopeKey } from '../../../src/p2/knowledge-lifecycle';
import { configuredEvidence, type Snapshot, type Turn } from '../typed-configured-reference';
import { coverageRow, envelopeDigest, inventoryRevision, pricePin, protocol, readResult,
  type ConfiguredResult } from '../configured-result-envelope';
import { currentSettingsNormalizer } from './settings-normalizer.test-helper';
import { reconcileServiceSettings, type StableService } from './stable-service-settings';

const path = process.env.ODIN_AUTHORITY_TEST_SOCKET;
assert.ok(path && isAbsolute(path) && /^(?:\/private)?\/tmp\/odin-pg-[\w-]+\/socket$/u.test(path),
  'Use a private Unix socket from the disposable harness cluster');
assert.equal((statSync(path).mode & 0o077), 0);
const args = ['-XAtq', '-w', '-h', path, '-p', '54983', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'];
const env = { PATH: process.env.PATH,
  PGOPTIONS: '-c statement_timeout=7000 -c lock_timeout=4000 -c idle_in_transaction_session_timeout=8000' };
const run = (sql: string) => execFileSync('psql', [...args, '-c', sql], { env, encoding: 'utf8' }).trim();
assert.equal(run("SELECT split_part(current_setting('unix_socket_directories'), ',', 1)"), path);
assert.equal(run("SELECT current_setting('listen_addresses')"), '');
assert.equal(run("SELECT current_setting('data_directory')"), join(dirname(path), 'data'));
const normalize = currentSettingsNormalizer();

const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const json = (value: unknown) => literal(JSON.stringify(value)) + '::jsonb';
const api = (name: string, ...args: string[]) => `SELECT authority_local.${name}(${args.join(',')});`;
const int = (value: number | null) => value === null ? 'NULL' : String(value);
type Document = Snapshot['documents'][number];
type Capture = {
  catalogGeneration: number; documentGeneration: number; epoch: number;
  catalog: StableService[]; documents: Omit<Document, 'createdAt'>[];
};
const capture = (scope: number): Capture => JSON.parse(run(api('capture', int(scope))));
const write = (id: string, from: number | null, to: number | null, change: Partial<Document> = {}, operational = {}, expected: number | null = null) =>
  api('write_source', literal(id), int(from), int(to), literal(change.type ?? 'document'), literal(change.status ?? 'ready'),
    literal(change.title ?? 'Parking'), literal(change.content ?? 'Parking is in the north garage.'), json(change.metadata ?? {}), json(operational), int(expected));
const catalog = (scope: number, version: number, rows: readonly unknown[]) =>
  api('save_catalog', int(scope), int(version), json(rows));
const query = (command: string) => run(command);
const known = { id: 'consultation', name: 'Video Consultation', aliases: ['Online Visit'], durationMinutes: 45,
  price: 700, currency: 'SEK', active: true };
const fallback = safeUnavailableKnowledge('en');
const action = (scope: number, id: string, name: string, worker = 'new-worker', supported = true,
  result: unknown = null, digest: string | null = null, epoch: number | null = null, frame: string | null = null, sourceFrames: Record<string, string> | null = null) =>
  api('advance', int(scope), literal(id), literal(name), literal(worker), String(supported),
    json(result), digest === null ? 'NULL' : literal(digest), int(epoch), frame === null ? 'NULL' : literal(frame), json(sourceFrames));

let count = 100;
function fixture() {
  const scope = ++count, other = 200 + scope, eventId = 'event', id = `task-${scope}`, docId = `doc-${scope}`;
  const binding: Turn['scope'] = { businessId: scope, channel: 'telegram', providerAccount: 'account', conversationId: 'conversation' };
  const turn: Turn = { scope: binding, language: 'en', history: [], question: 'How much does Video Consultation cost? Where can I park?' };
  assert.equal(query(`INSERT INTO authority_local.tenant(id) VALUES (${scope}),(${other});`), '');
  assert.equal(query(catalog(scope, 1, [known])), 't');
  assert.equal(query(write(docId, null, scope)), 't');
  const register = (taskId = id, seq = 1, event = eventId, tenant = scope) => api('register_turn', int(tenant),
    literal(taskId), literal(binding.channel), literal(binding.providerAccount), literal(binding.conversationId), literal(event), int(seq));
  assert.equal(query(register()), 't');
  return { scope, other, turn, id, docId, eventId, register };
}
type Fixture = ReturnType<typeof fixture>;

const sourceFrames = new Map<string, Record<string, string>>();
function typed(f: Fixture, prior?: Capture, partial = false): ConfiguredResult {
  const c: Capture = JSON.parse(query(api('begin_evidence', int(f.scope), literal(f.id))));
  if (prior) assert.deepEqual(c, prior);
  const documents = c.documents.map(source => ({ ...source, createdAt: '2026-01-01' }));
  sourceFrames.set(f.id, Object.fromEntries(documents.map(s => [s.id,
    JSON.stringify(s.type === 'document' ? [s.id, s.businessId, s.type, s.status, s.title, s.content, s.metadata.segments]
      : [s.id, s.businessId, s.type, s.status, s.title, s.content, s.updatedAt, s.metadata])])));

  const evidence = configuredEvidence(f.turn, { scope: f.turn.scope, documents, services: c.catalog }).find(p => p.attribute === 'price');
  assert.ok(evidence, 'typed fixture needs one resolved service');
  const sources = documents.map(source => ({ id: source.id, revision: knowledgeSourceRevision(source) }));
  const result: ConfiguredResult = { protocol, text: partial ? 'Parking is in the north garage.' : 'It costs 700 SEK. Parking is in the north garage.',
    independentlyVerified: true, completeRequiredFacts: !partial, sources, configured: partial ? null : pricePin(evidence),
    binding: { scope: f.turn.scope, turnId: f.id, eventId: f.eventId, sequence: 1 },
    inventory: { revision: inventoryRevision(sources), catalogRevision: evidence.catalogRevision, generation: c.epoch },
    coverage: [
      coverageRow({ subject: known.id, attribute: 'price', scope: 'current_tenant_catalog', authority: 'configured', qualifiers: ['currency'] },
        partial ? [] : [known.id], partial ? 'unverified' : 'none'),
      coverageRow({ subject: 'visitor parking', attribute: 'location', scope: 'site visit', authority: 'documentary', qualifiers: [] },
        sources.map(pin => pin.id)),
    ] };
  assert.deepEqual(readResult(result), result);
  return result;
}
function frame(result: ConfiguredResult) {
  const { scope, turnId, sequence, eventId } = result.binding;
  const pin = result.configured;
  return JSON.stringify([protocol, scopeKey(scope), turnId, sequence, eventId, result.independentlyVerified,
    result.completeRequiredFacts, result.text, pin && [pin.businessId, pin.serviceId, pin.scope,
      pin.attribute, pin.value, pin.currency, pin.revision, pin.catalogRevision],
    result.sources.map(s => [s.id, s.revision]), [result.inventory.revision, result.inventory.catalogRevision, result.inventory.generation],
    result.coverage.map(c => [c.identity, c.state, c.reason, c.pins])]);
}
function accept(f: Fixture, result: ConfiguredResult, supported = true) {
  const canonical = frame(result);
  assert.equal(createHash('sha256').update(canonical).digest('hex'), envelopeDigest(result));
  return action(f.scope, f.id, 'accept', 'new-worker', supported, result, envelopeDigest(result), result.inventory.generation, canonical, sourceFrames.get(f.id));
}
const finalize = (f: Fixture, modern = true) => action(f.scope, f.id, 'finalize', 'new-worker', modern);
const claim = (f: Fixture, worker = 'new-worker') => action(f.scope, f.id, 'claim', worker);
const withdraw = (f: Fixture) => action(f.scope, f.id, 'withdraw', 'new-worker', true, fallback, resultDigest(fallback));
const delivery = (f: Fixture) => JSON.parse(query(`SELECT row_to_json(d) FROM authority_local.delivery d WHERE turn_id=${literal(f.id)};`));
const settlement = (f: Fixture, worker: string, state: string, receipt?: string) =>
  api('settle', int(f.scope), literal('final:' + f.id), literal(worker), literal(state), receipt ? literal(receipt) : 'NULL');

let sessionNo = 0;
class Session {
  readonly name = 'odin-authority-' + ++sessionNo;
  private readonly child = spawn('psql', args, { env: { ...env, PGAPPNAME: this.name }, stdio: 'pipe' });
  private readonly lines = createInterface({ input: this.child.stdout })[Symbol.asyncIterator]();
  private stderr = '';
  constructor() {
    this.child.stderr.on('data', chunk => { this.stderr += chunk; });
  }
  async exec(sql: string) {
    this.child.stdin.write(sql + '\n\\echo :done:\n');
    const lines: string[] = [];
    while (true) {
      const row = await this.lines.next();
      if (row.done) throw Error(this.stderr || 'session closed');
      if (row.value === ':done:') return lines.join('\n');
      lines.push(row.value);
    }
  }
  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}
async function blocked(waiter: Session) {
  const started = performance.now();
  for (let i = 0; i < 100; i++) {
    if (query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=${literal(waiter.name)}
      AND cardinality(pg_blocking_pids(pid))>0);`) === 't') return performance.now() - started;
    await pause(10);
  }
  assert.fail('expected a real database lock wait');
}
async function race(firstSql: string, secondSql: string, whileBlocked?: () => void) {
  const owner = new Session(), waiter = new Session();
  try {
    assert.equal(await owner.exec('BEGIN; ' + firstSql), 't');
    const waiting = waiter.exec(secondSql);
    const waitObservedMs = await blocked(waiter);
    whileBlocked?.();
    await owner.exec('COMMIT;');
    return { outcome: await waiting, waitObservedMs: Math.round(waitObservedMs) };
  } finally { owner.close(); waiter.close(); }
}

test('concurrent dashboard saves preserve identity and reject a stale replacement', async t => {
  const f = fixture();
  const before = capture(f.scope);
  const rename = [{ ...known, name: 'Video Review', price: 710, currency: 'USD', durationMinutes: 60, active: false }];
  const first = reconcileServiceSettings(f.scope, before.catalog, rename, normalize({ services: rename }));
  const edit = [{ ...known, price: 725 }];
  const second = reconcileServiceSettings(f.scope, before.catalog, edit, normalize({ services: edit }));
  const outcome = await race(catalog(f.scope, before.catalogGeneration, first), catalog(f.scope, before.catalogGeneration, second));
  assert.equal(outcome.outcome, 'f');
  t.diagnostic('Second settings writer blocked, then stale CAS was rejected. Lock wait observed in ' + outcome.waitObservedMs + ' ms.');
  const saved = capture(f.scope);
  assert.deepEqual(saved.catalog, first);
  assert.equal(saved.catalog[0].id, known.id);
  assert.deepEqual(saved.catalog[0].aliases, known.aliases);
  assert.deepEqual([saved.catalogGeneration, saved.documentGeneration, saved.epoch],
    [before.catalogGeneration + 1, before.documentGeneration, before.epoch + 1]);
});

test('catalog projection advances for every authority field and skips unrelated operational fields', () => {
  const f = fixture();
  let before = capture(f.scope);
  for (const rows of [[{ ...known, price: 755 }], [{ ...known, currency: 'EUR' }],
    [{ ...known, durationMinutes: 50 }], [{ ...known, active: false }], [{ ...known, id: 'replacement' }],
    [{ ...known, aliases: ['Different Alias'] }], [known, { ...known, id: 'rival', name: 'Rival', aliases: [known.name] }], []]) {
    assert.equal(query(catalog(f.scope, before.catalogGeneration, rows)), 't');
    const current = capture(f.scope);
    assert.deepEqual([current.catalogGeneration, current.documentGeneration, current.epoch],
      [before.catalogGeneration + 1, before.documentGeneration, before.epoch + 1]);
    before = current;
  }
  assert.equal(query(catalog(f.scope, before.catalogGeneration, [known])), 't');
  before = capture(f.scope);
  assert.equal(query(catalog(f.scope, before.catalogGeneration, [{ ...known, dashboardColor: 'blue' }])), 't');
  query(`UPDATE authority_local.tenant SET operational='{"integration":"enabled"}' WHERE id=${f.scope};`);
  assert.equal(capture(f.scope).epoch, before.epoch);
});

test('document insert, edit, processing, deletion, ownership move and operational metadata use the intended generations', async t => {
  const f = fixture();
  const initial = capture(f.scope);
  assert.equal(query(write(f.docId, f.other, f.other)), 'f');
  assert.equal(query(write(f.docId, null, f.other)), 'f');
  assert.equal(query(write(f.docId, f.scope, f.scope, { metadata: { byteCount: 123 } }, { lease: 'processing-worker' })), 't');
  assert.equal(capture(f.scope).epoch, initial.epoch);
  assert.equal(typedRevisionForDocument(capture(f.scope)), typedRevisionForDocument(initial));
  const newId = f.docId + '-secondary';
  const concurrent = await race(write(f.docId, f.scope, f.scope, { content: 'Use the south garage.' }),
    write(newId, null, f.scope, { status: 'pending', content: '' }));
  assert.equal(concurrent.outcome, 't');
  t.diagnostic('Concurrent document writer lock wait observed in ' + concurrent.waitObservedMs + ' ms.');
  assert.equal(capture(f.scope).documentGeneration, initial.documentGeneration + 2);
  assert.equal(query(write(newId, f.scope, f.scope, { status: 'processing', content: '' })), 't');
  assert.equal(query(write(newId, f.scope, f.scope, { metadata: { segments: [{ start: 0, end: 15 }] } })), 't');
  const old = capture(f.scope), other = capture(f.other);
  assert.equal(query(write(newId, f.scope, f.other)), 't');
  assert.equal(capture(f.scope).documentGeneration, old.documentGeneration + 1);
  assert.equal(capture(f.other).documentGeneration, other.documentGeneration + 1);
  assert.equal(query(write(newId, f.other, f.other, { status: 'deleted', content: '' })), 't');
  assert.equal(capture(f.other).documents.length, 0);
  assert.equal(query(write(newId, f.other, null)), 't');
  assert.equal(capture(f.other).documentGeneration, other.documentGeneration + 3);
});

test('evidence capture blocks behind a writer and returns coherent rows and generations', async t => {
  const f = fixture();
  const before = capture(f.scope);
  const edit = [{ ...known, price: 725 }];
  const outcome = await race(catalog(f.scope, before.catalogGeneration, edit), api('capture', int(f.scope)), () => {
    assert.equal(capture(f.other).epoch, 1, 'another tenant is available while first tenant holds a lock');
  });
  const result = JSON.parse(outcome.outcome);
  assert.equal(result.epoch, before.epoch + 1);
  assert.equal(result.catalog[0].price, 725);
  assert.deepEqual(result.documents, before.documents);
  t.diagnostic('Capture waited on the writer and returned the committed generation, not a split snapshot.');
});

test('split freshness read can commit stale data; atomic result acceptance refuses it', async t => {
  const f = fixture();
  const prior = capture(f.scope), result = typed(f, prior);
  const separateCheck = capture(f.scope).epoch === result.inventory.generation;
  assert.equal(separateCheck, true);
  const change = catalog(f.scope, prior.catalogGeneration, [{ ...known, price: 799 }]);
  const outcome = await race(change, accept(f, result));
  assert.equal(outcome.outcome, 'f');
  // Counterexample under a deliberately unfenced fixture-only transition.
  assert.equal(query(`UPDATE authority_local.turn SET result=${json(result)}, status='verified'
    WHERE id=${literal(f.id)} AND ${separateCheck} RETURNING status;`), 'verified');
  assert.equal(capture(f.scope).epoch, prior.epoch + 1);
  assert.equal(query(finalize(f)), 'f', 'unsealed local counterexample cannot reach the outbox');
  t.diagnostic('Atomic acceptance waited on the catalog writer and refused its stale pin after commit.');
});

test('atomic finalization and claim serialize against document and catalog writers', async t => {
  const f = fixture();
  const result = typed(f);
  assert.equal(query(accept(f, result)), 't');
  const staleFinal = await race(write(f.docId, f.scope, f.scope, { content: 'New parking restrictions.' }), finalize(f));
  assert.equal(staleFinal.outcome, 'f');
  assert.equal(query(withdraw(f)), 't');
  assert.equal(query(finalize(f)), 't');
  assert.equal(delivery(f).text, fallback.text);
  const g = fixture(), fresh = typed(g);
  assert.equal(query(accept(g, fresh)), 't');
  assert.equal(query(finalize(g)), 't');
  const originalId = delivery(g).id;
  const before = capture(g.scope);
  const staleClaim = await race(catalog(g.scope, before.catalogGeneration, [{ ...known, price: 811 }]), claim(g));
  assert.equal(staleClaim.outcome, 'f');
  assert.equal(delivery(g).attempts, 0);
  assert.equal(query(withdraw(g)), 't');
  assert.equal(query(withdraw(g)), 'f');
  assert.equal(delivery(g).id, originalId);
  assert.equal(delivery(g).text, fallback.text);
  const withdrawn = JSON.parse(query(`SELECT withdrawn FROM authority_local.turn WHERE id=${literal(g.id)};`));
  assert.deepEqual(withdrawn, { result: fresh, digest: envelopeDigest(fresh) });
  t.diagnostic(`Observed lock waits for finalization and claim in ${staleFinal.waitObservedMs} and ${staleClaim.waitObservedMs} ms.`);
});

const typedRevisionForDocument = (c: Capture) => knowledgeSourceRevision({ ...c.documents[0], createdAt: '2026-01-01' });

test('catalog plus documentary edit-and-restore never revives a finalized artifact', () => {
  const f = fixture(), before = capture(f.scope), result = typed(f, before);
  assert.equal(query(accept(f, result)), 't');
  assert.equal(query(finalize(f)), 't');
  assert.equal(query(catalog(f.scope, before.catalogGeneration, [{ ...known, price: 899 }])), 't');
  assert.equal(query(catalog(f.scope, before.catalogGeneration + 1, [known])), 't');
  assert.equal(query(write(f.docId, f.scope, f.scope, { content: 'Temporary parking rules.' })), 't');
  assert.equal(query(write(f.docId, f.scope, f.scope)), 't');
  const after = capture(f.scope);
  assert.deepEqual(after.catalog, before.catalog);
  const sourceProjection = (c: Capture) => c.documents.map(({ updatedAt, ...record }) => record);
  assert.deepEqual(sourceProjection(after), sourceProjection(before));
  assert.equal(typedRevisionForDocument(after), typedRevisionForDocument(before));
  assert.equal(after.epoch, before.epoch + 4);
  assert.equal(query(claim(f)), 'f');
  assert.equal(query(withdraw(f)), 't');
});

test('only one concurrent delivery claim and native authorization succeed, with replay protection', async () => {
  const f = fixture();
  assert.equal(query(accept(f, typed(f))), 't');
  assert.equal(query(finalize(f)), 't');
  const competing = await race(claim(f, 'first'), claim(f, 'second'));
  assert.equal(competing.outcome, 'f');
  assert.equal(query(action(f.scope, f.id, 'native', 'second')), 'f');
  assert.equal(query(action(f.other, f.id, 'native', 'first')), 'f');
  assert.equal(query(action(f.scope, f.id, 'native', 'first')), 't');
  assert.equal(query(action(f.scope, f.id, 'native', 'first')), 'f');
  assert.equal(query(f.register('duplicate-event-task', 2, f.eventId)), 'f');
  assert.equal(query(settlement(f, 'first', 'sent', 'receipt')), 't');
  assert.equal(query(settlement(f, 'first', 'sent', 'replay')), 'f');
  assert.equal(query(settlement(f, 'first', 'sent', 'receipt')), 't');
  assert.equal(delivery(f).attempts, 1);
  assert.equal(delivery(f).receipt, 'receipt');
});

test('native preflight rejects stale data, and late receipts remain factual after newer authority', () => {
  const beforeDispatch = fixture();
  assert.equal(query(accept(beforeDispatch, typed(beforeDispatch))), 't');
  assert.equal(query(finalize(beforeDispatch)), 't');
  assert.equal(query(claim(beforeDispatch)), 't');
  assert.equal(query(write(beforeDispatch.docId, beforeDispatch.scope, beforeDispatch.scope, { status: 'failed' })), 't');
  assert.equal(query(action(beforeDispatch.scope, beforeDispatch.id, 'native')), 'f');
  assert.equal(query(settlement(beforeDispatch, 'new-worker', 'unsent')), 't');
  assert.equal(query(withdraw(beforeDispatch)), 'f', 'claimed identity is terminal in this strict local policy');
  assert.equal(query(claim(beforeDispatch)), 'f');

  const afterDispatch = fixture();
  assert.equal(query(accept(afterDispatch, typed(afterDispatch))), 't');
  assert.equal(query(finalize(afterDispatch)), 't');
  assert.equal(query(claim(afterDispatch)), 't');
  assert.equal(query(action(afterDispatch.scope, afterDispatch.id, 'native')), 't');
  assert.equal(query(write(afterDispatch.docId, afterDispatch.scope, afterDispatch.scope, { content: 'Change after authorization.' })), 't');
  assert.equal(query(settlement(afterDispatch, 'new-worker', 'uncertain')), 't');
  assert.equal(query(claim(afterDispatch)), 'f');
  assert.equal(query(withdraw(afterDispatch)), 'f');
  assert.equal(query(settlement(afterDispatch, 'other-worker', 'sent', 'late-receipt')), 'f');
  assert.equal(query(settlement(afterDispatch, 'new-worker', 'sent', 'late-receipt')), 't');
  assert.equal(delivery(afterDispatch).attempts, 1);
  assert.equal(delivery(afterDispatch).receipt, 'late-receipt');
});

test('a finalized or claimed older event cannot authorize native dispatch after a newer sequence', () => {
  const f = fixture();
  assert.equal(query(accept(f, typed(f))), 't');
  assert.equal(query(finalize(f)), 't');
  assert.equal(query(claim(f)), 't');
  assert.equal(query(f.register('newer-turn', 2, 'newer-event')), 't');
  assert.equal(query(action(f.scope, f.id, 'native')), 'f');
  assert.equal(query(settlement(f, 'new-worker', 'unsent')), 't');
});

test('existing digests round-trip, typed complete and partial pass, and incompatible workers fail closed', () => {
  for (const [result, supported] of [[fallback, false], [fallback, true], [{
    protocol: 'evidence-first-v2', independentlyVerified: true, completeRequiredFacts: true, text: 'مرحبا · Hej · 700',
    sources: [{ id: 'legacy-document', revision: 'legacy-revision' }],
  }, true], [{
    protocol: 'evidence-first-partial-v1', independentlyVerified: true, completeRequiredFacts: false, text: 'Vad är öppet? العربية',
    sources: [{ id: 'legacy-document', revision: 'legacy-revision' }],
  }, false]] as const) {
    const f = fixture();
    const digest = resultDigest(captureVerified(result));
    assert.equal(query(api('legacy_digest', json(result))), digest);
    assert.equal(query(action(f.scope, f.id, 'accept', 'worker', supported, result, digest)), 't');
    assert.equal(query(finalize(f, supported)), 't');
    assert.equal(delivery(f).text, result.text);
  }
  for (const partial of [false, true]) {
    const f = fixture(), base = typed(f, undefined, partial);
    const result = { ...base, text: base.text + ' مرحبا · Hej' };
    assert.throws(() => captureVerified(result as never));
    assert.equal(query(accept(f, result, false)), 'f');
    assert.equal(query(action(f.scope, f.id, 'accept', 'new-worker', true, { ...result, protocol: 'configured-evidence-v2' },
      envelopeDigest(result), result.inventory.generation, frame(result))), 'f');
    assert.equal(query(action(f.scope, f.id, 'accept', 'new-worker', true, { ...result, text: 'Tampered' },
      envelopeDigest(result), result.inventory.generation, frame(result))), 'f');
    assert.equal(query(action(f.scope, f.id, 'accept', 'new-worker', true, result,
      '0'.repeat(64), result.inventory.generation, frame(result))), 'f');
    assert.equal(query(accept(f, result)), 't');
    assert.equal(query(finalize(f, false)), 'f');
    const stored = JSON.parse(query(`SELECT result FROM authority_local.turn WHERE id=${literal(f.id)};`));
    assert.deepEqual(readResult(stored), result);
    assert.equal(query(finalize(f)), 't');
    assert.equal(query(action(f.scope, f.id, 'claim', 'old-worker', false)), 'f');
    assert.equal(query(claim(f)), 't');
    assert.equal(query(action(f.scope, f.id, 'native', 'new-worker', false)), 'f');
    assert.equal(query(action(f.scope, f.id, 'native')), 't');
  }
});

test('source CAS rejects concurrently overwritten documentary work and rollback leaves revisions intact', async () => {
  const f = fixture();
  const prior = capture(f.scope);
  const sameSourceRace = await race(write(f.docId, f.scope, f.scope, { content: 'First editor.' }, {}, prior.documentGeneration),
    write(f.docId, f.scope, f.scope, { content: 'Second editor.' }, {}, prior.documentGeneration));
  assert.equal(sameSourceRace.outcome, 'f');
  const current = capture(f.scope);
  assert.equal(current.documents[0].content, 'First editor.');
  const session = new Session();
  try {
    assert.equal(await session.exec('BEGIN; ' + write(f.docId, f.scope, f.scope, { content: 'Never committed.' })), 't');
    await session.exec('ROLLBACK;');
  } finally { session.close(); }
  assert.deepEqual(capture(f.scope), current);
});

test('opposite ownership moves acquire anchor locks in the same order', async () => {
  const f = fixture();
  const fromOther = f.docId + '-outside';
  assert.equal(query(write(fromOther, null, f.other)), 't');
  const raceResult = await race(write(f.docId, f.scope, f.other), write(fromOther, f.other, f.scope));
  assert.equal(raceResult.outcome, 't');
  assert.deepEqual(capture(f.scope).documents.map(s => s.id), [fromOther]);
  assert.deepEqual(capture(f.other).documents.map(s => s.id), [f.docId]);
  assert.equal(query("SELECT coalesce(sum(deadlocks),0) FROM pg_stat_database WHERE datname=current_database();"), '0');
});

test('typed acceptance verifies exact document frames and full inventory, including uncited text sources', () => {
  const f = fixture();
  assert.equal(query(write(f.docId + '-text', null, f.scope, { type: 'text', title: 'Conditions',
    content: 'Parking stalls are first-come, first-served.', metadata: { origin: 'owner' } })), 't');
  const full = typed(f);
  const result = { ...full, sources: [full.sources[0]], coverage: [full.coverage[0],
    { ...full.coverage[1], pins: [full.coverage[1].pins[0]] }] };
  const inventories = { ...sourceFrames.get(f.id) };
  assert.equal(query(action(f.scope, f.id, 'accept', 'new-worker', true,
    result, envelopeDigest(result), result.inventory.generation, frame(result), {})), 'f');
  assert.equal(query(action(f.scope, f.id, 'accept', 'new-worker', true,
    result, envelopeDigest(result), result.inventory.generation, frame(result), { ...inventories, foreign: '[]' })), 'f');
  const wrongRevision = { ...result, sources: [{ ...result.sources[0], revision: '0'.repeat(64) }] };
  assert.equal(query(action(f.scope, f.id, 'accept', 'new-worker', true,
    wrongRevision, envelopeDigest(wrongRevision), wrongRevision.inventory.generation, frame(wrongRevision), inventories)), 'f');
  const missingInventory = { ...result, inventory: { ...result.inventory, revision: inventoryRevision(result.sources) } };
  assert.equal(query(action(f.scope, f.id, 'accept', 'new-worker', true,
    missingInventory, envelopeDigest(missingInventory), missingInventory.inventory.generation, frame(missingInventory), inventories)), 'f');
  const wrongCurrency = { ...result, configured: { ...result.configured!, currency: 'USD' } };
  assert.equal(query(accept(f, wrongCurrency)), 'f');
  assert.equal(query(accept(f, result)), 't');
  assert.equal(query(finalize(f)), 't');
  const prior = capture(f.scope);
  const textSource = prior.documents[1];
  assert.equal(query(write(textSource.id, f.scope, f.scope, { ...textSource, content: 'Reservations are now required.' })), 't');
  assert.equal(query(claim(f)), 'f', 'uncited source changes invalidate the inventory');
});

test('evidence capture is tenant-bound, single-use, and cannot be relabelled after a catalog change', () => {
  const f = fixture();
  assert.equal(query(api('begin_evidence', int(f.other), literal(f.id))), '');
  const current = capture(f.scope);
  const scoped = typed(f, current);
  assert.equal(query(api('begin_evidence', int(f.scope), literal(f.id))), '');
  assert.equal(query(catalog(f.scope, current.catalogGeneration,
    [known, { ...known, id: 'rival', name: 'Rival', aliases: [known.name] }])), 't');
  const later = { ...scoped, inventory: { ...scoped.inventory, generation: capture(f.scope).epoch } };
  assert.equal(query(accept(f, later)), 'f');
});

test('the scratch schema cannot be used by an unprivileged PostgreSQL role', () => {
  const name = 'odin_authority_local_unprivileged';
  query(`CREATE ROLE ${name} NOLOGIN;`);
  for (const [kind, object, permission] of [
    ['schema', 'authority_local', 'USAGE'],
    ['table', 'authority_local.tenant', 'UPDATE'],
    ['function', 'authority_local.capture(bigint)', 'EXECUTE'],
  ]) assert.equal(query(`SELECT has_${kind}_privilege(${literal(name)},${literal(object)},${literal(permission)});`), 'f');
});

test('expiry refuses authority without creating a second dispatch or discarding a factual receipt', () => {
  const f = fixture();
  assert.equal(query(accept(f, typed(f))), 't');
  assert.equal(query(finalize(f)), 't');
  assert.equal(query(claim(f)), 't');
  assert.equal(query(action(f.scope, f.id, 'native')), 't');
  query(`UPDATE authority_local.turn SET expires_at=clock_timestamp() WHERE id=${literal(f.id)};`);
  assert.equal(query(claim(f)), 'f');
  assert.equal(query(action(f.scope, f.id, 'native')), 'f');
  assert.equal(query(settlement(f, 'new-worker', 'uncertain')), 't');
  assert.equal(query(settlement(f, 'new-worker', 'sent', 'after-expiry')), 't');
  assert.equal(delivery(f).attempts, 1);
});
