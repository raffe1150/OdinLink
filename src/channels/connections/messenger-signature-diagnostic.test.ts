import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { runOptionalDiagnostic } from '../../ai/business-information-timing';
import * as security from './meta-webhook-security';

const source = readFileSync(new URL('../../../server.ts', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
const middlewareFunctions = ['messengerIngressDiagnostic', 'verifyMetaWebhookSignature'].map(name => {
  const declaration = parsed.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  assert.ok(declaration, `Missing production function ${name}`);
  return declaration.getText(parsed);
});
// Exercise the production verifier without importing server.ts and initializing any integrations.
const verifierCode = ts.transpileModule(middlewareFunctions.join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText + '\nverifyMetaWebhookSignature;';

const messengerPaths = ['/webhook/messenger', '/webhook/facebook', '/webhook'] as const;
const env = {
  META_APP_SECRET: 'synthetic-meta-key',
  WHATSAPP_APP_SECRET: 'synthetic-whatsapp-key',
  INSTAGRAM_APP_SECRET: 'synthetic-instagram-key',
  INSTAGRAM_MANUAL_APP_SECRET: 'synthetic-instagram-manual-key',
};
const page = { object: 'page', entry: [{ id: 'synthetic-page-id', messaging: [{
  sender: { id: 'synthetic-customer-id' },
  message: { text: 'synthetic-private-message' },
}] }] };
const rawPage = Buffer.from(JSON.stringify(page));
const malformed = 'synthetic-private-malformed-header';
const sign = (rawBody: Buffer, secret: string) => `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
const valid = sign(rawPage, env.META_APP_SECRET);
const mismatch = sign(rawPage, env.WHATSAPP_APP_SECRET);

type RequestCase = {
  path?: string;
  body?: { object: string };
  rawBody?: Buffer | null;
  signature?: string;
  secrets?: Record<string, string>;
  sink?: (tag: string) => unknown;
};
function invoke({
  path = '/webhook/messenger', body = page, rawBody = rawPage,
  signature, secrets = env, sink,
}: RequestCase) {
  const logs: Array<[string, string]> = [];
  const statuses: number[] = [];
  let nextCalls = 0;
  const verify = runInNewContext(verifierCode, {
    ...security, Buffer, runOptionalDiagnostic,
    process: { env: secrets },
    trialModeOn: () => false,
    console: {
      info(tag: string, value: string) {
        logs.push([tag, value]);
        return sink?.(tag);
      },
    },
  });
  const request = {
    path, body, rawBody: rawBody ?? undefined,
    originalUrl: `${path}?access_token=synthetic-private-token`,
    header(name: string) {
      assert.equal(name, 'x-hub-signature-256');
      return signature;
    },
  };
  verify(request, { sendStatus: (status: number) => statuses.push(status) }, () => { nextCalls++; });
  return { statuses, nextCalls, logs };
}

test('acceptance and HTTP status matrix for the production signature middleware', () => {
  for (const path of messengerPaths) {
    assert.ok(source.includes(`app.post("${path}", verifyMetaWebhookSignature,`), path);
    for (const signature of [valid, valid.toUpperCase()]) {
      const result = invoke({ path, signature });
      assert.deepEqual(result.statuses, [], path);
      assert.equal(result.nextCalls, 1, path);
      assert.deepEqual(result.logs, []);
    }
    const rejections: Array<[string, RequestCase, number, string]> = [
      ['raw body missing', { rawBody: null, signature: valid }, 401, 'signature_invalid'],
      ['malformed signature', { signature: malformed }, 401, 'signature_invalid'],
      ['well-formed mismatch', { signature: mismatch }, 401, 'signature_invalid'],
      ['both missing raw body and malformed', { rawBody: null, signature: malformed }, 401, 'signature_invalid'],
      ['missing signature', {}, 401, 'signature_missing'],
      ['unavailable secret', { signature: valid, secrets: { ...env, META_APP_SECRET: ' ' } }, 503, 'secret_unavailable'],
    ];
    for (const [label, fixture, status, reason] of rejections) {
      const result = invoke({ path, ...fixture });
      assert.deepEqual(result.statuses, [status], `${path} ${label}`);
      assert.equal(result.nextCalls, 0, label);
      assert.deepEqual(result.logs[0], ['[MessengerIngress]', JSON.stringify({ reason })], label);
      if (reason !== 'signature_invalid') assert.equal(result.logs.length, 1, label);
    }
  }

  const otherChannels = [
    { path: '/webhook', object: 'whatsapp_business_account', accepted: [env.WHATSAPP_APP_SECRET, env.META_APP_SECRET] },
    { path: '/webhook', object: 'instagram', accepted: [env.INSTAGRAM_APP_SECRET, env.INSTAGRAM_MANUAL_APP_SECRET] },
    { path: '/webhook/instagram', object: 'instagram', accepted: [env.INSTAGRAM_APP_SECRET, env.INSTAGRAM_MANUAL_APP_SECRET] },
  ];
  for (const { path, object, accepted } of otherChannels) {
    assert.ok(source.includes(`app.post("${path}", verifyMetaWebhookSignature,`), path);
    const body = { object };
    const rawBody = Buffer.from(JSON.stringify(body));
    for (const secret of accepted) {
      assert.deepEqual(invoke({ path, body, rawBody, signature: sign(rawBody, secret) }),
        { statuses: [], nextCalls: 1, logs: [] });
    }
    for (const signature of [sign(rawBody, 'wrong-key'), malformed, undefined]) {
      assert.deepEqual(invoke({ path, body, rawBody, signature }),
        { statuses: [401], nextCalls: 0, logs: [] });
    }
  }
});

test('Messenger failure diagnostic reports only fixed labels and independent failure indicators', () => {
  const fixtures = [
    { input: { rawBody: null, signature: valid }, rawBodyPresent: false, signatureFormatValid: true, hmacMismatch: false, outcomes: ['RAW_BODY_MISSING'] },
    { input: { signature: malformed }, rawBodyPresent: true, signatureFormatValid: false, hmacMismatch: false, outcomes: ['SIGNATURE_MALFORMED'] },
    { input: { signature: mismatch }, rawBodyPresent: true, signatureFormatValid: true, hmacMismatch: true, outcomes: ['HMAC_MISMATCH'] },
    { input: { rawBody: null, signature: malformed }, rawBodyPresent: false, signatureFormatValid: false, hmacMismatch: false, outcomes: ['RAW_BODY_MISSING', 'SIGNATURE_MALFORMED'] },
  ];
  for (const path of messengerPaths) {
    for (const { input, ...expected } of fixtures) {
      const result = invoke({ path, ...input });
      assert.deepEqual(result.logs, [
        ['[MessengerIngress]', '{"reason":"signature_invalid"}'],
        ['[MessengerSignatureFailure]', JSON.stringify({ route: path, ...expected })],
      ]);
    }
  }
});

test('Messenger signature rejection survives throwing and rejecting diagnostic sinks', async () => {
  const sinks = [
    () => { throw new Error('test logging failure'); },
    async () => { throw new Error('test asynchronous logging failure'); },
  ];
  for (const sink of sinks) {
    const result = invoke({ signature: mismatch, sink });
    assert.deepEqual(result.statuses, [401]);
    assert.equal(result.nextCalls, 0);
    assert.deepEqual(result.logs.map(([tag]) => tag), ['[MessengerIngress]', '[MessengerSignatureFailure]']);
  }
  await new Promise<void>(resolve => setImmediate(resolve));
});
