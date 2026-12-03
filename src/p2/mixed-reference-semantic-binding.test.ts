import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareMixedAuthority, type MixedAuthorityReader } from './mixed-reference-authority';
import { bindConfiguredSemantic, sealConfiguredSemantic, validateConfiguredSemantic, type InformationProposal } from '../ai/configured-service-semantics';
import type { KnowledgeTask } from './knowledge-lifecycle';

const KEY = 'mixed-unit-secret';
const catalog = [
  { id: '5a879086-2628-4294-85a3-d91a9d978da3', name: 'Reklam', active: true, price: 1200, currency: 'SEK', durationMinutes: 60 },
  { id: '9d7c7c98-5c82-4f86-b918-805cb7d92d2c', name: 'Golden video', active: true, price: 1500, currency: 'SEK', durationMinutes: 60 },
];
function task(question: string, proposal: InformationProposal | null, language = 'en'): KnowledgeTask {
  const scope = { businessId: 3, channel: 'telegram' as const, providerAccount: 'acct', conversationId: '0f8fad5b-d9cb-469f-a165-70867728950e' };
  const input: any = { question, language, history: [] };
  const b = proposal ? bindConfiguredSemantic(input, proposal, 3, catalog) : null;
  if (b?.ok) input.semantic = sealConfiguredSemantic(KEY, { businessId: 3, channel: scope.channel, account: scope.providerAccount,
    conversationId: scope.conversationId, eventId: 'event' }, input, b.contract);
  return { id: 'task', turnId: 'turn', eventId: 'event', state: 'RUNNING', publicationV2: true, revision: 1, sequence: 1, fence: 1, scope, input,
    acceptedAt: 0, expiresAt: 75_000, lease: null, runAttempts: 1, modelAttempts: 0, maxRunAttempts: 3, maxModelAttempts: 4,
    checkpoint: null, result: null, resultDigest: null } as KnowledgeTask;
}
// The host's reader: the contract is honoured only after seal + live-catalog validation (exactly as server.ts wires it).
const reader: MixedAuthorityReader = { generation: async () => 2, services: async () => catalog, excluded: () => false, configuredPolicy: () => false,
  configuredRequest: (t, raw) => {
    if (!t.input.semantic) return null;
    const v = validateConfiguredSemantic(KEY, { businessId: t.scope.businessId, channel: t.scope.channel, account: t.scope.providerAccount,
      conversationId: t.scope.conversationId, eventId: t.eventId }, t.input, t.input.semantic, raw);
    return v.ok ? (v as Extract<typeof v, { ok: true }>).request : null;
  } };
const plan = (t: KnowledgeTask) => prepareMixedAuthority(t, catalog, 2, reader);
const price: InformationProposal = { serviceMention: 'Reklam', attributes: ['price'], otherNeeds: true };

test('incident phrasing + documentary clause: bound price fact and the documentary region, both obligations kept', () => {
  const q = 'Could you tell me the price of your Reklam service? Where can I park?';
  assert.equal(plan(task(q, null)), null, 'baseline: the template grammar does not recognise this phrasing');
  const p = plan(task(q, price))!;
  assert.ok(p);
  assert.deepEqual(p.facts.map(f => [f.serviceId, f.attribute, f.value]), [['5a879086-2628-4294-85a3-d91a9d978da3', 'price', 1200]]);
  assert.deepEqual(p.regions, ['Where can I park?']);
  assert.equal(p.configuredIdentities.length, 1);
});

test('unpunctuated conjunction is split, never swallowed whole by the semantic binding', () => {
  for (const q of ['Could you tell me the price of your Reklam service and where can I park?',
    'Could you tell me the price of your Reklam service, and where can I park?']) {
    const p = plan(task(q, price))!;
    assert.ok(p, q);
    // The cut is the clause boundary; the documentary clause is kept whole as its own obligation.
    assert.equal(p.regions.length, 1, q);
    assert.match(p.regions[0], /^(?:and )?where can I park\?$/u, q);
    assert.deepEqual(p.facts.map(f => f.attribute), ['price']);
  }
});

test('multi-attribute semantic request yields one pin per attribute; a conjunction inside the configured clause fails closed', () => {
  assert.equal(plan(task('Could you tell me the price and the length of your Reklam service? Where can I park?',
    { serviceMention: 'Reklam', attributes: ['price', 'duration'], otherNeeds: true })), null);
  const p = plan(task('Could you tell me the price as well as the length of your Reklam service? Where can I park?',
    { serviceMention: 'Reklam', attributes: ['price', 'duration'], otherNeeds: true }))!;
  assert.ok(p);
  assert.deepEqual(p.facts.map(f => f.attribute), ['price', 'duration']);
  assert.deepEqual(p.facts.map(f => f.value), [1200, 60]);
});

test('identity is never transferred: other service in the clause, two services, forged or stale contract', () => {
  // Contract for Reklam cannot bind a clause naming Golden video.
  const t1 = task('Could you tell me the price of your Reklam service? Where can I park?', price);
  const moved = { ...t1, input: { ...t1.input, question: 'Could you tell me the price of your Golden video service? Where can I park?' } } as KnowledgeTask;
  assert.equal(plan(moved), null);
  // Two services in the configured clause: no binding.
  assert.equal(plan(task('Could you tell me the price of Reklam or Golden video? Where can I park?', price)), null);
  // Forged seal → reader refuses → baseline behaviour.
  const forged = { ...t1, input: { ...t1.input, semantic: { ...t1.input.semantic!, seal: '0'.repeat(64) } } } as KnowledgeTask;
  assert.equal(plan(forged), null);
  // Catalog changed since binding → stale → refused.
  const changed = catalog.map(s => s.name === 'Reklam' ? { ...s, price: 1300 } : s);
  assert.equal(prepareMixedAuthority(t1, changed, 2, reader), null);
  // Replay onto another event of the same conversation.
  assert.equal(plan({ ...t1, eventId: 'other-event' } as KnowledgeTask), null);
});

test('a configured-only question is not a mixed plan, and an unrelated documentary question is unaffected', () => {
  assert.equal(plan(task('Could you tell me the price of your Reklam service?', { ...price, otherNeeds: false })), null);
  assert.equal(plan(task('Where can I park? Can I bring a friend?', null)), null);
});
