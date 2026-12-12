import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import { Script } from 'node:vm';
import express from 'express';
import ts from 'typescript';
import { runOptionalDiagnostic } from '../ai/business-information-timing';

const source = ts.createSourceFile('server.ts',
  readFileSync(new URL('../../server.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const start = source.statements.find(
  (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'startServer',
);
assert.ok(start?.body);

// Run the actual route registrations and the global parser in source order without starting the app.
const setup = start.body.statements.map(node => node.getText(source)).filter(text =>
  /^(?:const legacyTranscriptionCompatibility|let nextLegacyTranscriptionDiagnosticAt|app\.post\("\/api\/transcribe"|app\.use\(express\.json\(|app\.use\(\(req,res,next\)=>trialHttpAllowed)/u.test(text),
);
assert.ok(setup.some(text => text.startsWith('app.use(express.json(')));
assert.ok(setup.some(text => text.startsWith('app.post("/api/transcribe"')));
const register = new Script(ts.transpileModule(setup.join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText);

function harness(compatibility?: string, trialAllows = true, providerError?: string) {
  const app = express();
  app.set('env', 'test');
  const logs: unknown[][] = [];
  const calls = { keyLookups: 0, constructors: 0, gemini: 0, openai: 0 };
  let now = 120_000;
  register.runInNewContext({
    app, express, Buffer, runOptionalDiagnostic,
    process: { env: {
      ODINLINK_LEGACY_TRANSCRIPTION_COMPATIBILITY: compatibility,
      AI_PROVIDER: 'openai',
    } },
    Date: { now: () => now },
    console: Object.fromEntries(['info', 'warn', 'error', 'log'].map(level =>
      [level, (...args: unknown[]) => logs.push(args)])),
    trialHttpAllowed: () => trialAllows,
    getApiKeys: () => { calls.keyLookups++; return []; },
    currentKeyIndex: 0,
    GoogleGenAI: class {
      constructor() { calls.constructors++; }
      models = { generateContent: async (request: { model: string }) => {
        calls.gemini++;
        assert.equal(request.model, 'gemini-2.5-flash');
        if (providerError) throw new Error(providerError);
        return { text: 'Mocked transcript' };
      } };
    },
    generateWithConfiguredProvider: async () => { calls.openai++; throw new Error('Unexpected shared dispatch'); },
    transcribeWithConfiguredProvider: async () => { calls.openai++; throw new Error('Unexpected transcription dispatch'); },
  });
  app.post('/api/chat', (req, res) => res.json({ message: req.body.message }));

  return {
    logs,
    calls,
    advanceMinute: () => { now += 60_000; },
    request(path: string, body: string, contentLength = Buffer.byteLength(body)) {
      // Feed an HTTP stream to Express entirely in memory. No socket is bound or connected.
      const socket = new Socket();
      const req = new IncomingMessage(socket);
      req.method = 'POST';
      req.url = path;
      req.headers = { 'content-type': 'application/json', 'content-length': String(contentLength) };
      const res = new ServerResponse(req);
      return new Promise<{ status: number; body: string; cacheControl: unknown; bodyParsed: boolean }>(resolve => {
        res.end = ((data?: string | Uint8Array) => {
          resolve({
            status: res.statusCode,
            body: data?.toString() ?? '',
            cacheControl: res.getHeader('cache-control'),
            bodyParsed: Object.hasOwn(req, 'rawBody'),
          });
          return res;
        }) as typeof res.end;
        app(req, res);
        req.push(body);
        req.push(null);
      });
    },
  };
}

const route = '/api/transcribe';
const retirement = { error: 'legacy_transcription_retired' };
const fixture = JSON.stringify({ audioData: 'c3ludGhldGlj', mimeType: 'audio/ogg', apiKey: 'fixture-client-key' });
const oversizedLength = 51 * 1024 * 1024;

test('default retirement rejects valid, malformed and oversized requests before parsing or provider dispatch', async () => {
  const h = harness();
  for (const [body, length] of [[fixture, undefined], ['{', undefined], [fixture, oversizedLength]] as const) {
    const response = await h.request(route, body, length);
    assert.equal(response.status, 410);
    assert.deepEqual(JSON.parse(response.body), retirement);
    assert.equal(response.cacheControl, 'no-store');
    assert.equal(response.bodyParsed, false);
  }
  assert.deepEqual(h.calls, { keyLookups: 0, constructors: 0, gemini: 0, openai: 0 });
});

test('retired route logs only a fixed event at most once per minute', async () => {
  const h = harness('TRUE');
  const path = '/API/TRANSCRIBE/?apiKey=fixture-query-key';
  assert.equal((await h.request(path, fixture)).status, 410);
  assert.equal((await h.request(route, fixture)).status, 410);
  const event = ['[LegacyTranscriptionRetired]', { status: 410 }];
  assert.deepEqual(JSON.parse(JSON.stringify(h.logs)), [event]);
  h.advanceMinute();
  assert.equal((await h.request(route, fixture)).status, 410);
  assert.deepEqual(JSON.parse(JSON.stringify(h.logs)), [event, event]);
  assert.equal(h.calls.gemini, 0);
});

test('explicit compatibility keeps the legacy JSON response and parser behavior', async () => {
  const h = harness('true');
  const response = await h.request(route, fixture);
  assert.equal(response.status, 200);
  assert.equal(response.bodyParsed, true);
  assert.deepEqual(JSON.parse(response.body), { text: 'Mocked transcript' });
  assert.equal((await h.request(route, '{')).status, 400);
  assert.equal((await h.request(route, fixture, oversizedLength)).status, 413);
  assert.deepEqual(h.calls, { keyLookups: 1, constructors: 1, gemini: 1, openai: 0 });
  assert.deepEqual(h.logs, []);
});

test('compatibility preserves the error response while excluding raw provider errors from diagnostics', async () => {
  const providerError = 'Synthetic provider error containing fixture-client-key';
  const h = harness('true', true, providerError);
  const response = await h.request(route, fixture);
  assert.equal(response.status, 500);
  assert.deepEqual(JSON.parse(response.body), { error: providerError });
  assert.deepEqual(h.logs, [['[LegacyTranscription] Request failed']]);
});

test('compatibility keeps the legacy quota retry count and capacity response', async () => {
  const h = harness('true', true, '429 synthetic quota error');
  const response = await h.request(route, fixture);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    text: 'Just nu är det hög belastning på linjen. Vänligen vänta några sekunder och pröva att skicka ditt meddelande igen! 😊',
  });
  assert.deepEqual(h.calls, { keyLookups: 1, constructors: 1, gemini: 4, openai: 0 });
  assert.doesNotMatch(JSON.stringify(h.logs), /synthetic quota error/u);
});

test('compatibility remains blocked by controlled trial admission', async () => {
  const active = harness('true', false);
  assert.equal((await active.request(route, fixture)).status, 403);
  assert.deepEqual(active.calls, { keyLookups: 0, constructors: 0, gemini: 0, openai: 0 });
  assert.equal((await harness(undefined, false).request(route, fixture)).status, 410);
});

test('retirement leaves the independent website chat request path alone', async () => {
  const h = harness();
  const response = await h.request('/api/chat', '{"message":"fixture message"}');
  assert.equal(response.status, 200);
  assert.equal(response.bodyParsed, true);
  assert.deepEqual(JSON.parse(response.body), { message: 'fixture message' });
  assert.deepEqual(h.logs, []);
});
