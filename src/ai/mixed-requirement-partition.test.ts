import assert from 'node:assert/strict';
import test from 'node:test';
import { bindConfiguredSemantic, sealConfiguredSemantic, validateConfiguredSemantic } from './configured-service-semantics';
import { bindRequirementQuotes } from './mixed-requirement-partition';

const question = 'Which gate should I use? What does Online Visit cost and how long does it take?';
const quotes = [
  { kind: 'documentary', quote: 'Which gate should I use?' },
  { kind: 'price', quote: 'What does Online Visit cost' },
  { kind: 'duration', quote: 'and how long does it take?' },
];
const attributes = ['price', 'duration'] as const;

test('offsets partition the original request in order, preserving every word', () => {
  const valid = bindRequirementQuotes(question, quotes, attributes);
  assert.deepEqual(valid?.map(row => question.slice(row.start, row.end)), quotes.map(row => row.quote));
  assert.equal(bindRequirementQuotes(question, quotes.slice(1), attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[1], quotes[0], quotes[2]], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [...quotes, quotes[2]], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[0], { ...quotes[1], quote: 'What does Online Visit' }, quotes[2]], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[0], quotes[1], { ...quotes[2], kind: 'documentary' }], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[0], quotes[1], { ...quotes[2], quote: 'how long does it take?' }], attributes), undefined);
});

test('one current alias is sealed to one event, and a competing service stays ambiguous', () => {
  const service = { id: 'consultation', name: 'Video Consultation', aliases: ['Online Visit'], active: true,
    price: 312.5, currency: 'EUR', durationMinutes: 45 };
  const proposal = { serviceMention: 'Online Visit', otherNeeds: true, attributes,
    requirements: bindRequirementQuotes(question, quotes, attributes) };
  const input = { question, language: 'en', history: [] };
  const identity = { businessId: 77, channel: 'telegram', account: 'synthetic', conversationId: 'offline', eventId: 'one' };
  const bound = bindConfiguredSemantic(input, proposal, 77, [service]);
  assert.ok(bound.ok);
  const sealed = sealConfiguredSemantic('offline secret', identity, input, bound.contract);
  assert.deepEqual(validateConfiguredSemantic('offline secret', identity, input, sealed, [service]), {
    ok: true, request: { serviceId: service.id, serviceName: service.name, otherNeeds: true, attributes, requirements: proposal.requirements },
  });
  assert.deepEqual(validateConfiguredSemantic('offline secret', { ...identity, eventId: 'two' }, input, sealed, [service]),
    { ok: false, reason: 'SEAL' });
  assert.deepEqual(validateConfiguredSemantic('offline secret', identity, input, { ...sealed, requirements: [...sealed.requirements!].reverse() }, [service]),
    { ok: false, reason: 'SEAL' });
  assert.deepEqual(validateConfiguredSemantic('offline secret', identity, input, sealed, [{ ...service, price: 315 }]),
    { ok: false, reason: 'STALE_CATALOG' });
  assert.deepEqual(bindConfiguredSemantic(input, proposal, 77, [service, { ...service, id: 'other', name: 'Another Consultation' }]),
    { ok: false, reason: 'AMBIGUOUS_SERVICE' });
});
