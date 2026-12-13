import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Responses } from 'openai/resources/responses/responses';
import { Transcriptions } from 'openai/resources/audio/transcriptions';
import { incidentConfig, incidentFlags, incidentSession } from '../../tests/helpers/p0-incident-knowledge';
import { configureCanonicalMessageSpend } from './knowledge-model-policy';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './understanding/routing/runtime';

incidentFlags();
process.env.ODINLINK_KNOWLEDGE_GROUNDED_REASONING = 'true';
process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT = 'routing-v4';
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');

const recipient = '46700000001';
const session = incidentSession(boundary, 'telegram', recipient);
const audio = { file_id: 'synthetic-private-audio', duration: 5, file_size: 4 };
const config = { ...incidentConfig, language: 'en' };
const english = 'I received your voice message. Could you please type your question so I can help you?';
const replies = {
  en: /Could you please type your question/u,
  sv: /Kan du skriva din fråga/u,
  fa: /لطفاً سؤالتان را بنویسید/u,
  ar: /هل يمكنك كتابة سؤالك/u,
  de: /Können Sie mir Ihre Frage bitte schreiben/u,
  es: /¿Puedes escribir tu pregunta/u,
};
let nextUpdate = 100;
function update(message: object) {
  return { update_id: ++nextUpdate, message: { chat: { id: Number(recipient) }, date: Math.floor(Date.now() / 1000), ...message } };
}

function harness(t: TestContext, options: {
  canary?: boolean;
  admission?: boolean;
  authority?: 'missing' | 'stale';
  acknowledgement?: 'lost' | 'invalid';
  ownerText?: boolean;
} = {}) {
  const events = new Set<string>();
  const diagnostics: unknown[] = [];
  const sends: Array<{ chatId: string; text: string }> = [];
  const telegram: string[] = [];
  const ai: string[] = [];
  let reads = 0;
  let finishes = 0;
  t.mock.method(console, 'info', (tag: unknown, fields: unknown) => {
    if (tag === '[TelegramOwnerVoiceRecovery]') diagnostics.push(fields);
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.telegram.org');
    if (url.pathname === `/file/bot${config.telegramToken}/voice/test.ogg`) {
      telegram.push('download');
      return new Response('OggS');
    }
    const prefix = `/bot${config.telegramToken}/`;
    assert.ok(url.pathname.startsWith(prefix), 'delivery uses the authorized bot');
    const method = url.pathname.slice(prefix.length);
    telegram.push(method);
    if (method === 'getFile') return Response.json({ ok: true, result: { file_path: 'voice/test.ogg' } });
    if (method === 'sendChatAction') return Response.json({ ok: true, result: true });
    assert.equal(method, 'sendMessage');
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    if (replies.en.test(body.text)) {
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal && !init.signal.aborted);
    }
    sends.push({ chatId: String(body.chat_id), text: body.text });
    if (options.acknowledgement === 'lost') throw new TypeError('synthetic connection reset');
    if (options.acknowledgement === 'invalid') return Response.json({ ok: true });
    return Response.json({ ok: true, result: { message_id: 1, chat: { id: body.chat_id } } });
  });
  t.mock.method(Responses.prototype, 'create', async () => {
    ai.push('openai');
    throw new Error('unexpected OpenAI generation');
  });
  t.mock.method(Transcriptions.prototype, 'create', async () => {
    ai.push('transcription');
    return { text: 'Hello, please reply in text.' };
  });

  const admissionEnabled = options.admission ?? options.canary !== false;
  const nativeKnowledgeRuntime = {
    admissionEnabled,
    admissionEnabledFor: () => admissionEnabled,
    async beginIntake(ingress: { businessId: number; channel: string; account: string; eventId: string; order: unknown }) {
      if (events.has(ingress.eventId)) return { run: false };
      events.add(ingress.eventId);
      const acceptedAt = Date.now();
      return { run: true, admission: {
        scope: { businessId: ingress.businessId, channel: ingress.channel, providerAccount: ingress.account, conversationId: 'offline-conversation' },
        order: ingress.order, eventId: ingress.eventId, intakeOwner: 'offline-owner',
        result: { disposition: 'ACCEPTED', mayAttach: true, acceptance: { inserted: true, task: null, identity: {
          turnId: 'offline-turn', eventId: ingress.eventId, sequence: Number(ingress.eventId), acceptedAt, expiresAt: acceptedAt + 75_000, taskId: null,
        } } },
      } };
    },
    intakeStatus: async () => {
      reads++;
      return options.authority === 'stale' && reads >= 2
        ? { state: 'TERMINAL', reason: 'SUPERSEDED', owner: 'offline-owner' }
        : { state: 'ROUTING', owner: 'offline-owner' };
    },
    bindings: {
      resolve: async () => options.authority === 'missing' ? null : {
        binding: { recipient, mac: 'offline-mac' },
        connection: { id: config.channelConnectionId, provider: 'telegram', providerAccountId: '123456', credential: { accessToken: config.telegramToken } },
      },
    },
    history: async (_admission: unknown, history: unknown) => history,
    finishIntake: async () => {
      finishes++;
      return { state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' };
    },
  };
  const configure = () => {
    boundary.reset();
    boundary.configure({
      nativeKnowledgeRuntime: nativeKnowledgeRuntime as never,
      semanticRoutingRuntime: new SemanticRoutingRuntime({
        config: readSemanticRoutingConfig({
          ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
          ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77',
          ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:telegram:${options.canary === false ? '111111' : recipient}`,
        }),
        classifier: { classify: async ({ message }) => {
          ai.push('classification');
          assert.ok(options.ownerText, 'unexpected classifier');
          return { output: {
            primaryIntent: 'general_conversation', secondaryIntents: [], confidence: 0.99, requestsMutation: false,
            asksInformation: false, confirmation: 'none', continuesActiveBooking: false, language: 'en', resolvedQuestion: message,
            referencesResolved: false, languageSwitch: false, informationRequest: null,
            mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
            bookingRequest: { serviceMention: '', affirmative: false },
            evidence: [{ quote: message, intent: 'general_conversation' }],
          } };
        } },
      }),
      incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
      aiGenerate: async () => { ai.push('generation'); return { text: 'Hello! How can I help?', functionCalls: [] }; },
      geminiGenerate: async () => { ai.push('gemini'); throw new Error('unexpected Gemini generation'); },
      ...(options.ownerText ? { conversationGenerator: {
        owner: () => ({ providerProjectId: 'proj_offline' }),
        generate: async () => { ai.push('managed-generation'); return { reply: 'Hello! How can I help?' }; },
      } as never } : {}),
      semanticLanguageResolver: async () => ({ language: 'en', confidence: 1 }),
      postProcess: async () => {},
    });
  };
  configure();
  t.after(() => boundary.reset());
  return { sends, telegram, ai, diagnostics, configure, finishes: () => finishes, reads: () => reads };
}

for (const [language, phrase] of Object.entries(replies)) {
  test(`owner voice uses trusted ${language} and no audio or model transport`, async t => {
    const h = harness(t);
    boundary.seedFlowLanguage(session, language);
    await boundary.telegramInbound(update({ voice: audio, caption: 'private untrusted caption', from: { language_code: 'ja' } }), config);
    assert.deepEqual(h.telegram, ['sendMessage']);
    assert.deepEqual(h.ai, []);
    assert.deepEqual(h.sends.map(send => send.chatId), [recipient]);
    assert.match(h.sends[0].text, phrase);
    assert.ok(h.finishes() > 0);
  });
}

test('owner audio sends the exact English fallback once across local and durable duplicate delivery', async t => {
  const h = harness(t);
  const event = update({ audio });
  await boundary.telegramInbound(event, config);
  await boundary.telegramInbound(event, config);
  h.configure(); // The scripted durable inbox still knows the event after local state is cleared.
  await boundary.telegramInbound(event, config);
  assert.deepEqual(h.sends, [{ chatId: recipient, text: english }]);
  assert.deepEqual(h.telegram, ['sendMessage']);
  assert.deepEqual(h.ai, []);
  assert.deepEqual(h.diagnostics, [
    { reason: 'managed_transcription_unavailable', stage: 'voice_processing_blocked' },
    { reason: 'managed_transcription_unavailable', stage: 'dispatch', delivery: 'provider_accepted', authorization: 'authorized' },
    { reason: 'managed_transcription_unavailable', stage: 'intake_finalized', delivery: 'provider_accepted' },
  ]);
});

for (const authority of ['missing', 'stale'] as const) {
  test(`${authority} delivery authority prevents an owner recovery send`, async t => {
    const h = harness(t, { authority });
    await boundary.telegramInbound(update({ voice: audio }), config);
    assert.deepEqual(h.telegram, []);
    assert.deepEqual(h.ai, []);
    assert.equal(h.reads(), authority === 'missing' ? 1 : 2);
    assert.equal(h.finishes(), 0);
    assert.deepEqual(h.diagnostics.at(-1), {
      reason: 'managed_transcription_unavailable', stage: authority === 'missing' ? 'authorization' : 'dispatch',
      delivery: 'not_sent', authorization: 'refused',
    });
  });
}

test('owner voice without native intake ownership fails closed', async t => {
  const h = harness(t, { admission: false });
  await boundary.telegramInbound(update({ voice: audio }), config);
  assert.deepEqual(h.telegram, []);
  assert.deepEqual(h.ai, []);
  assert.equal(h.reads(), 0);
  assert.equal(h.finishes(), 0);
});

for (const acknowledgement of ['lost', 'invalid'] as const) {
  test(`${acknowledgement} acknowledgement stays ambiguous without replay`, async t => {
    const h = harness(t, { acknowledgement });
    const event = update({ voice: audio });
    await boundary.telegramInbound(event, config);
    h.configure();
    await boundary.telegramInbound(event, config);
    assert.deepEqual(h.telegram, ['sendMessage']);
    assert.deepEqual(h.ai, []);
    assert.equal(h.finishes(), 0);
    assert.deepEqual(h.diagnostics.at(-1), {
      reason: 'managed_transcription_unavailable', stage: 'dispatch', delivery: 'ambiguous', authorization: 'authorized',
    });
  });
}

test('unrelated owner media is still ignored', async t => {
  const h = harness(t);
  await boundary.telegramInbound(update({ photo: [{ file_id: 'synthetic-photo' }] }), config);
  assert.deepEqual(h.telegram, []);
  assert.deepEqual(h.ai, []);
  assert.deepEqual(h.diagnostics, []);
});

test('owner text continues through managed conversation generation and delivery', async t => {
  configureCanonicalMessageSpend(77);
  t.after(() => configureCanonicalMessageSpend(null));
  const h = harness(t, { ownerText: true });
  await boundary.telegramInbound(update({ text: 'Hello there!' }), config);
  assert.deepEqual(h.ai, ['classification', 'managed-generation']);
  assert.deepEqual(h.sends, [{ chatId: recipient, text: 'Hello! How can I help?' }]);
  assert.deepEqual(h.diagnostics, []);
});

test('non-canary voice still downloads and invokes the configured transcription adapter', async t => {
  const h = harness(t, { canary: false });
  await boundary.telegramInbound(update({ voice: audio }), config);
  assert.deepEqual(h.telegram.slice(0, 2), ['getFile', 'download']);
  assert.equal(h.ai[0], 'transcription');
  assert.deepEqual(h.diagnostics, []);
});
