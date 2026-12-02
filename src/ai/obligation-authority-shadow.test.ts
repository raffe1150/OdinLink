import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as next } from 'node:timers/promises';
import { directServiceQuestions } from '../../tests/fixtures/direct-service-questions';
import { incidentConfig } from '../../tests/helpers/p0-incident-knowledge';
import type { KnowledgeTask } from '../p2/knowledge-lifecycle';
import { authorityShadowDiagnostic, inspectAuthorityShadow, type AuthorityShadowDiagnostic } from './obligation-authority-shadow';

const service = { businessId: 77, id: 'assessment', name: 'Initial Assessment', price: 700, currency: 'SEK', durationMinutes: 45 };
const config = { ...incidentConfig, services: [service] };
const conversationId = 'c0d52ba1-0586-45f1-bc1a-b4f3d71484fe';
const owner = `77:telegram:${conversationId}`;
const task = (question: string, over: Partial<KnowledgeTask['input']> = {}) => ({
  scope: { businessId: 77, channel: 'telegram' as const, providerAccount: 'provider-account', conversationId },
  input: { question, language: 'en', history: [], ...over },
});
const noAppointment = () => false;
const diag = (question: string, services: unknown = [service], interpretation?: string) =>
  authorityShadowDiagnostic(task(question, { interpretation, history: [{ role: 'user', content: service.name }] }),
    { businessId: 77, services }, true, noAppointment);

test('named service syntax and its price currency and duration stay bound to the tenant snapshot', () => {
  for (const [language, questions] of Object.entries(directServiceQuestions)) {
    const [price, duration, combined] = questions(service.name);
    for (const [question, amounts] of [[price, [1, 1, 0]], [duration, [0, 0, 1]], [combined, [1, 1, 1]]] as const) {
      const event = authorityShadowDiagnostic(task(question, { language }), { businessId: 77, services: [service] }, true, noAppointment);
      assert.equal(event.coverage, 'exact_service_syntax', question);
      assert.equal(event.comparison, 'agreement');
      assert.deepEqual([event.price, event.currency, event.duration], amounts);
    }
  }
  const input = task(directServiceQuestions.en(service.name)[0]);
  const first = inspectAuthorityShadow(input, { businessId: 77, services: [service] }, noAppointment).obligations[0];
  const second = inspectAuthorityShadow(input, { businessId: 77, services: [{ ...service, price: 701 }] }, noAppointment).obligations[0];
  assert.ok(first.authority === 'configured' && second.authority === 'configured');
  assert.equal(first.record.serviceKey, second.record.serviceKey);
  assert.notEqual(first.record.revision, second.record.revision, 'a previous configured binding cannot identify the new snapshot');
  assert.equal(first.span, input.input.question);
});

test('missing, inactive, ambiguous and foreign catalog records do not supply configured authority', () => {
  const price = directServiceQuestions.en(service.name)[0];
  for (const services of [[], [{ ...service, active: false }], [{ ...service, currency: undefined }],
    [{ ...service, businessId: 78 }], [{ ...service, business_id: 78 }]]) {
    assert.equal(diag(price, services).price, 0);
    assert.equal(diag(price, services).coverage, 'unresolved');
  }
  const ambiguous = diag(price, [service, { ...service, id: 'other', price: 900 }]);
  assert.equal(ambiguous.ambiguous, 1);
  assert.equal(ambiguous.coverage, 'unresolved');
});

test('shadow can annotate candidates while preserving unresolved semantic coverage', () => {
  const query = 'What is the configured price of Initial Assessment? Where can I park? What happens if I arrive 20 minutes late?';
  const event = diag(query);
  assert.equal(event.coverage, 'unresolved');
  assert.equal(event.price, 1);
  assert.equal(event.documentaryCandidates, 2);
  assert.equal(event.comparison, 'possible_scope_disagreement');
  const contextual = diag('How long does it last?', [service], 'How long does Initial Assessment last?');
  assert.equal(contextual.contextualCandidates, 1);
  assert.equal(contextual.coverage, 'unresolved');
  const duplicate = diag('How long does Initial Assessment last? How long does Initial Assessment last?');
  assert.equal(duplicate.coverage, 'unresolved');
  const differentSameCount = diag('Where can I park? Can I bring a friend?', [service],
    'What is the configured price of Initial Assessment? How long does Initial Assessment last?');
  assert.equal(differentSameCount.contextualCandidates, 0);
  assert.equal(differentSameCount.price, 0);
  assert.equal(differentSameCount.coverage, 'unresolved');
  assert.equal(diag('How much does Initial Assessment cost if I come on Saturday?').coverage, 'unresolved');
});

test('whole-turn veto probes keep their exact decision and shadow is tightly scoped and content-free', async () => {
  const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
  const questions = [
    ['How many hours can I leave my bag at reception?', true],
    ['Who pays the shipping costs when you return a lost item?', true],
    ['How long do you retain records for cancelled appointments?', true],
    ['Which services are listed in the preparation guide?', true],
    ['What services do you offer, and where can I park?', true],
    ['What happens if I arrive 20 minutes late?', false],
    ['How long do you normally keep lost property at the studio?', false],
    ['How long does Initial Assessment last?', true],
  ] as const;
  const events: AuthorityShadowDiagnostic[] = [];
  for (const [question, expected] of questions) {
    const input = task(question) as KnowledgeTask;
    assert.equal(boundary.referenceConfiguredPolicyDecisionForTest(input, config, undefined, e => events.push(e)), expected);
    assert.equal(boundary.referenceConfiguredPolicyDecisionForTest(input, config, owner, e => events.push(e)), expected);
  }
  const input = task(questions[0][0]) as KnowledgeTask;
  for (const scope of [owner + ',' + owner, '*', '78:telegram:' + conversationId, '77:whatsapp:' + conversationId, '77:telegram:123']) {
    assert.equal(boundary.referenceConfiguredPolicyDecisionForTest(input, config, scope, e => events.push(e)), true);
  }
  assert.equal(boundary.referenceConfiguredPolicyDecisionForTest(input, config, owner, () => { throw Error('private observer exception'); }), true);
  assert.equal(boundary.referenceConfiguredPolicyDecisionForTest(input, config, owner, async () => { throw Error('private async exception'); }), true);
  assert.equal(events.length, 0, 'observer is detached from the decision');
  await next();
  assert.equal(events.length, questions.length);
  assert.equal(events[4].comparison, 'unresolved', 'an unsegmented mixed question is not a complete inventory');
  assert.ok(events.slice(0, 7).every(e => e.coverage === 'unresolved'));
  assert.doesNotMatch(JSON.stringify(events), /Initial Assessment|provider-account|SEK|shipping|private|sourceId|revision/);
  const hostileLanguage = { ...input, input: { ...input.input, language: 'customer text en' } };
  assert.equal(authorityShadowDiagnostic(hostileLanguage, { businessId: 77, services: [service] }, true, noAppointment).language, 'other');
});

test('genuine transactions and live appointment lookup carry no informational authority', async () => {
  const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
  const events: AuthorityShadowDiagnostic[] = [];
  for (const question of ['Book an appointment for Friday.', 'Please reschedule my appointment to Friday.',
    'Cancel my appointment.', 'When is my appointment?']) {
    const input = task(question) as KnowledgeTask;
    const baseline = boundary.referenceConfiguredPolicyDecisionForTest(input, config, undefined, () => assert.fail('default off'));
    assert.equal(boundary.referenceConfiguredPolicyDecisionForTest(input, config, owner, e => events.push(e)), baseline);
  }
  await next();
  assert.equal(events.length, 4);
  assert.ok(events.every(e => e.coverage === 'operational' && e.price === 0 && e.documentaryCandidates === 0));
});
