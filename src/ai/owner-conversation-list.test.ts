import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerConversationList, ownerConversationListed } from './owner-conversation-list';
import { serviceSelectionOwnerScoped } from './service-selection';
import { configureCanonicalMessageSpend } from './knowledge-model-policy';
import { mixedReferenceSelected } from '../p2/mixed-reference-authority';
import { CORRECTNESS_FIRST } from '../p2/correctness-first';
import { nativeAsyncControls, nativeMaxExecutionMs } from '../p2/native-knowledge-runtime';
import { referenceAdaptiveExtractionSelected, referenceEngineConfig, referenceSharedBudgetSelected, referenceWaitingSelected } from '../p2/reference-knowledge-executor';
import type { KnowledgeTask } from '../p2/knowledge-lifecycle';

const TG = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d', WA = 'dbc761bc-45a1-4f4f-9923-433dec37283d', MS = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const both = `3:telegram:${TG},3:whatsapp:${WA}`;
const at = (channel: string, conversationId: string, businessId = 3) => ({ businessId, channel, conversationId });
const listed = [at('telegram', TG), at('whatsapp', WA)];
// Another tenant, a swapped channel and an unlisted conversation: parts of two entries never combine.
const refused = [at('telegram', TG, 4), at('whatsapp', TG), at('telegram', WA), at('messenger', MS), at('telegram', TG.toUpperCase()), at('telegram', both.slice(11))];
const damaged = [undefined, '', ' ', '*', 'true', '3', '3:telegram', `${both},`, `,${both}`, `3:telegram:${TG},,3:whatsapp:${WA}`, `${both},3:telegram:${TG}`,
  `${both},*`, `${both},3:telegram:*`, `${both},3:*:${MS}`, `${both},3:web:${MS}`, `${both},03:messenger:${MS}`, `${both},3:Messenger:${MS}`,
  both.replace(',', ';'), both.replace(',', ' '), `${both},3:messenger:${MS}:x`,
  `${both},3:messenger:${MS},3:instagram:${MS},4:telegram:${MS}`];

test('one exact list: single values keep their meaning, two channels are both listed and one bad entry selects nobody', () => {
  assert.deepEqual([...ownerConversationList(`3:telegram:${TG}`)], [`3:telegram:${TG}`]);
  for (const scope of listed) assert.equal(ownerConversationListed(both, scope), true, scope.channel);
  for (const scope of refused) assert.equal(ownerConversationListed(both, scope), false, JSON.stringify(scope));
  for (const raw of damaged) for (const id of ['uuid', 'opaque'] as const) assert.equal(ownerConversationList(raw, id).size, 0, `${id} ${raw}`);
  assert.equal(ownerConversationList(`${both},3:messenger:short`).size, 0, 'durable settings need a UUID');
  assert.equal(ownerConversationList(`${both},3:messenger:${MS},3:instagram:${MS}`).size, 4);
});

test('every knowledge and booking gate selects Telegram and WhatsApp from one list, and nobody from a damaged one', t => {
  configureCanonicalMessageSpend(3);
  t.after(() => configureCanonicalMessageSpend(null));
  const engine = { ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: '3', ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: both };
  const acceptedAt = Date.now();
  const task = (scope: ReturnType<typeof at>, publicationV2 = true) => ({ scope: { ...scope, providerAccount: '1' }, publicationV2, acceptedAt, expiresAt: acceptedAt + 75_000 }) as unknown as KnowledgeTask;
  const gates: Record<string, (raw: string | undefined, scope: ReturnType<typeof at>, v2?: boolean) => boolean> = {
    mixed: (raw, scope, v2) => mixedReferenceSelected(task(scope, v2), raw),
    adaptive: (raw, scope, v2) => referenceAdaptiveExtractionSelected(task(scope, v2), referenceEngineConfig({ ...engine, ODINLINK_KNOWLEDGE_REFERENCE_ADAPTIVE_OWNER_CONVERSATION: raw })),
    shared: (raw, scope, v2) => referenceSharedBudgetSelected(task(scope, v2), referenceEngineConfig({ ...engine, ODINLINK_KNOWLEDGE_REFERENCE_SHARED_BUDGET_OWNER_CONVERSATION: raw })),
    waiting: (raw, scope, v2) => referenceWaitingSelected(task(scope, v2), referenceEngineConfig({ ...engine, ODINLINK_KNOWLEDGE_REFERENCE_WAITING_OWNER_CONVERSATION: raw })),
  };
  for (const [name, gate] of Object.entries(gates)) {
    for (const scope of listed) {
      assert.equal(gate(both, scope), true, `${name} ${scope.channel}`);
      assert.equal(gate(both, scope, false), false, `${name}: publication v2 is still required`);
    }
    for (const scope of refused) assert.equal(gate(both, scope), false, `${name} ${JSON.stringify(scope)}`);
    for (const raw of damaged) for (const scope of listed) assert.equal(gate(raw, scope), false, `${name} ${raw}`);
  }
  const selection = (raw: string | undefined, scope: ReturnType<typeof at>) => serviceSelectionOwnerScoped(scope, { ODINLINK_SEMANTIC_SERVICE_SELECTION_OWNER_CONVERSATION: raw });
  for (const scope of listed) { assert.equal(selection(both, scope), true); for (const raw of damaged) assert.equal(selection(raw, scope), false, String(raw)); }
  for (const scope of refused) assert.equal(selection(both, scope), false);
});

test('the correctness-first window admits both listed owners and is absent for a damaged list', () => {
  const env = (raw?: string) => ({ ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_EXECUTION_MS: '120000', ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_OWNER_CONVERSATION: raw }) as NodeJS.ProcessEnv;
  const controls = nativeAsyncControls(env(both));
  assert.deepEqual([...controls.correctnessOwners!], both.split(','));
  assert.equal(nativeMaxExecutionMs(controls), CORRECTNESS_FIRST.windowMs);
  for (const raw of damaged) assert.equal(nativeAsyncControls(env(raw)).correctnessOwners, undefined, String(raw));
});
