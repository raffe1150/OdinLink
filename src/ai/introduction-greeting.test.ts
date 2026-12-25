/** The introduction of a first reply already greets. A greeting that opens the reply behind it is dropped, and nothing else. */
import assert from 'node:assert/strict';
import test from 'node:test';
Object.assign(process.env, { NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null' });
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../server');
test('one greeting is left in every language', () => {
  for (const [reply, expected] of [
    ['سلام، برای Golden video ساعت‌های 11:15 و 11:30 آزاد است؛ کدام را می‌خواهید؟', 'برای Golden video ساعت‌های 11:15 و 11:30 آزاد است؛ کدام را می‌خواهید؟'],
    ['سلام 😊 کدام ساعت؟', 'کدام ساعت؟'], ['Hej! Vilken tid passar?', 'Vilken tid passar?'], ['Hi, for Golden video 11:15 is free.', 'For Golden video 11:15 is free.'],
    ['Hallo! Welche Zeit passt Ihnen?', 'Welche Zeit passt Ihnen?'], ['¡Hola! ¿Qué hora prefieres?', '¿Qué hora prefieres?'], ['مرحباً! أي وقت يناسبك؟', 'أي وقت يناسبك؟'],
  ]) assert.equal(b.withoutOpeningGreeting(reply), expected);
});
test('everything that is not only a greeting stays as written', () => {
  for (const reply of ['Hi', 'Hej!', 'سلام 😊', 'High quality, as promised.', 'Hello Sara, your time is free.', 'Hejdå, vi ses!', 'Great! Which time?', 'برای Golden video، ساعت 11:15 آزاد است.', '11:15, 11:30 or 11:45?', ''])
    assert.equal(b.withoutOpeningGreeting(reply), reply);
});
