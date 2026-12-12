import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { Script } from 'node:vm';
import { Responses } from 'openai/resources/responses';
import ts from 'typescript';
import { getOpenAiApiKey } from './openai';
import { getConfiguredAiProvider } from './provider';

const parsed = ts.createSourceFile('server.ts',
  fs.readFileSync(new URL('../../../server.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);

function serverFunction(name: string) {
  const declaration = parsed.statements.find(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  assert.ok(declaration?.body, `Missing server function: ${name}`);
  return declaration;
}

const routePath = '/api/ai/generate-system-prompt';
const route = serverFunction('startServer').body!.statements.find(node =>
  ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) &&
  ts.isPropertyAccessExpression(node.expression.expression) &&
  node.expression.expression.expression.getText(parsed) === 'app' &&
  node.expression.expression.name.text === 'post' &&
  ts.isStringLiteral(node.expression.arguments[0]) &&
  node.expression.arguments[0].text === routePath,
);
assert.ok(route, 'Missing the Prompt Builder route registration');

// Use the real route with the existing generation boundary, without starting the server.
const register = new Script(ts.transpileModule(
  `${serverFunction('getApiKeys').getText(parsed)}\n${route.getText(parsed)}`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText);

const testEnvironment = [
  'NODE_ENV', 'DOTENV_CONFIG_PATH', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY',
  'AI_PROVIDER', 'ODINLINK_AI_DEFAULT_MODEL', 'OPENAI_MODEL', 'STRUCTURED_UNDERSTANDING_ENABLED',
  'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GEMINI_API_KEYS', 'GOOGLE_API_KEY',
] as const;
const originalEnvironment = testEnvironment.map(key => [key, process.env[key]] as const);
const fetch = globalThis.fetch;
const existsSync = fs.existsSync;
let boundary: typeof import('../../../server')['priority1hUnifiedEngineTestBoundary'];

before(async () => {
  for (const key of testEnvironment) delete process.env[key];
  process.env.NODE_ENV = 'test';
  process.env.DOTENV_CONFIG_PATH = '/dev/null';
  fs.existsSync = path => String(path).endsWith('agent-config.json') ? false : existsSync(path);
  globalThis.fetch = async () => { throw new Error('Unmocked network request'); };
  ({ priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../server'));
});
after(() => {
  globalThis.fetch = fetch;
  fs.existsSync = existsSync;
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type Reply = { status: (code: number) => Reply; json: (body: unknown) => void };

for (const scenario of [
  { title: 'OpenAI works without either Gemini input', provider: 'openai', openai: 'synthetic-openai', expectedModel: 'gpt-6.1-sol', status: 200 },
  { title: 'OpenAI missing its key fails before generation even with a Gemini key', provider: 'openai', gemini: 'synthetic-gemini', status: 500 },
  { title: 'Gemini still accepts the existing singular key', provider: 'gemini', gemini: 'synthetic-gemini', expectedModel: 'gemini-2.5-flash', status: 200 },
  { title: 'Gemini still accepts the existing key pool', provider: 'gemini', geminiPool: 'synthetic-gemini', expectedModel: 'gemini-2.5-flash', status: 200 },
  { title: 'Gemini without either key still fails before generation', provider: 'gemini', status: 500 },
] as const) {
  test(scenario.title, async t => {
    const env = {
      AI_PROVIDER: scenario.provider,
      ODINLINK_AI_DEFAULT_MODEL: scenario.provider === 'openai' ? 'gpt-6.1-sol' : undefined,
      OPENAI_API_KEY: 'openai' in scenario ? scenario.openai : undefined,
      GEMINI_API_KEY: 'gemini' in scenario ? scenario.gemini : undefined,
      GEMINI_API_KEYS: 'geminiPool' in scenario ? scenario.geminiPool : undefined,
    };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    boundary.reset();
    t.after(() => boundary.reset());

    const prompt = 'Synthetic system prompt';
    const openai = t.mock.method(Responses.prototype, 'create', async (_request: { model: string }) => ({ output_text: prompt, output: [] } as any));
    const gemini = t.mock.fn(async (_params: { model: string }) => ({ text: prompt }));
    boundary.configure({ geminiGenerate: gemini });
    const generate = t.mock.fn(boundary.promptAuditGenerate);
    const requireAuth = () => {};
    let handler: ((req: { body: unknown }, res: Reply) => Promise<void>) | undefined;

    register.runInNewContext({
      process, fs, requireAuth, getConfiguredAiProvider, getOpenAiApiKey,
      generateContentWithFallback: generate,
      logOperatorApiFailure: () => assert.fail('Unexpected Prompt Builder error'),
      app: {
        post(path: string, middleware: typeof requireAuth, routeHandler: typeof handler) {
          assert.equal(path, routePath);
          assert.equal(middleware, requireAuth);
          handler = routeHandler;
        },
      },
    });

    assert.ok(handler);
    let status = 200;
    let payload: unknown;
    const reply: Reply = {
      status(code) { status = code; return reply; },
      json(body) { payload = JSON.parse(JSON.stringify(body)); },
    };
    await handler({ body: { businessName: 'Fixture Studio', businessType: 'Studio', tone: 'Warm' } }, reply);

    assert.equal(status, scenario.status);
    const succeeds = scenario.status === 200;
    assert.equal(generate.mock.callCount(), succeeds ? 1 : 0);
    assert.equal(openai.mock.callCount(), succeeds && scenario.provider === 'openai' ? 1 : 0);
    assert.equal(gemini.mock.callCount(), succeeds && scenario.provider === 'gemini' ? 1 : 0);
    if ('expectedModel' in scenario) {
      const [call] = scenario.provider === 'openai' ? openai.mock.calls : gemini.mock.calls;
      assert.equal(call.arguments[0]?.model, scenario.expectedModel);
      assert.deepEqual(payload, { success: true, prompt });
    } else {
      const provider = scenario.provider === 'openai' ? 'OpenAI' : 'Gemini';
      assert.deepEqual(payload, { success: false, message: `${provider} API key is not configured.` });
    }
  });
}

test('Telegram inbound does not construct its own Gemini client', () => {
  assert.doesNotMatch(serverFunction('processTelegramUpdateClaimedInternal').getText(parsed),
    /\bnew\s+GoogleGenAI\b/u);
});
