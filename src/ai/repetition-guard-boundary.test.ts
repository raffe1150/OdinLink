/**
 * The legacy adapter repetition guard (server.ts guardGeneralAiReplyRepetition) can never modify an attested Knowledge answer.
 * Structural proof over the real sources (no mocks): the guard is a server-local function applied only to the adapters' legacy/managed
 * GENERATION results; attested Knowledge replies are published by the Reference executor and delivered by the native Knowledge runtime
 * and transport (src/p2), which neither import nor reach it. Byte-exact native delivery of an attested reply is asserted end to end in
 * src/p2/receptionist-conduct-knowledge.test.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conductRepetitionOutcome } from './understanding/conversation/conduct';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const server = read('server.ts');

test('the guard is server-local and applied only right after a generation result (4 adapter paths + the test-only boundary)', () => {
  assert.ok(!/export[^\n]*guardGeneralAiReplyRepetition/u.test(server), 'never exported');
  const calls = [...server.matchAll(/guardGeneralAiReplyRepetition\(/gu)].map(m => m.index!).filter(i => !server.slice(i - 9, i).includes('function'));
  assert.equal(calls.length, 5);
  for (const at of calls) {
    const before = server.slice(Math.max(0, at - 2500), at);
    assert.ok(/chatResponse = await generateSecureConversationContent|finalizeGeneralAiReply\(/u.test(before), 'applied to a generation result');
    assert.ok(!/sendNativeKnowledge|executeReferenceKnowledgeTask|runReferenceAnswer/u.test(before), 'never on a Reference/Knowledge publication');
  }
});

test('the Knowledge publication and delivery modules never reference the guard, the session history or the conduct marker', () => {
  for (const path of ['src/p2/native-knowledge-runtime.ts', 'src/p2/native-knowledge-transport.ts', 'src/p2/reference-knowledge-executor.ts',
    'src/experimental/knowledge-reference/pipeline.ts']) {
    const source = read(path);
    assert.ok(!/guardGeneralAiReplyRepetition|ConversationRepetitionGuard|conductOwnedReplies|formatGreetingDuringActiveBooking|chatSessions/u.test(source), path);
  }
});

test('the conduct marker is set only by the managed general stage and is bound to the exact reply text', () => {
  const sets = [...server.matchAll(/conductOwnedReplies\.set\(/gu)].map(m => m.index!);
  assert.equal(sets.length, 1);
  const owner = server.lastIndexOf('async function ', sets[0]);
  assert.ok(server.slice(owner, owner + 60).startsWith('async function runManagedGeneralConversation('));
  assert.match(server, /owned\.text === candidateReply/u);
});

test('the shared conduct outcome never invents text: it returns the reply, or a subset of its own sentences', () => {
  const history = [{ role: 'assistant', text: 'Lovely to hear from you. What can I help you with today?' }, { role: 'user', text: 'Nothing much.' }];
  for (const reply of ['What can I help you with today?', 'That sounds nice. What can I help you with today?', 'Lovely to hear from you. What can I help you with today?']) {
    const { text } = conductRepetitionOutcome(reply, history, 'Nothing much.');
    assert.ok(text === reply || reply.includes(text), reply);
    assert.ok(text.trim().length > 0);
  }
});
