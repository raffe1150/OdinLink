import assert from 'node:assert/strict';
import test from 'node:test';
import { renderCancellationReasonQuestion } from './cancellation-policy';

const subject = { start: '2026-12-28T13:15:00.000Z', service: 'Golden video' };
const LANGUAGES = ['en', 'sv', 'de', 'es', 'fa', 'ar'];

test('the reason question names the appointment that was found, politely, in every language', () => {
  assert.equal(renderCancellationReasonQuestion(subject, 'sv'), 'Jag hittade din tid för Golden video måndag 28 december kl. 14:15. Får jag fråga varför du vill avboka?');
  for (const language of LANGUAGES) {
    const text = renderCancellationReasonQuestion(subject, language);
    assert.match(text, /Golden video.*(?:14:15|۱۴:۱۵|١٤:١٥).*[?؟]$/u, language);
    assert.doesNotMatch(text, /cancelled|avbokad|storniert\b|cancelada|لغو شد|تم الإلغاء/iu, 'it never says that anything was cancelled');
  }
  assert.match(renderCancellationReasonQuestion(subject, 'en', 'America/New_York'), /08:15/u, 'the time is shown in the business timezone');
});

test('without a verified appointment only the question is asked', () => {
  for (const language of LANGUAGES) for (const missing of [null, { start: 'invalid', service: 'Golden video' }]) {
    const text = renderCancellationReasonQuestion(missing, language);
    assert.match(text, /[?؟]$/u); assert.doesNotMatch(text, /Golden video|Invalid|\d/u);
  }
  assert.doesNotMatch(renderCancellationReasonQuestion({ ...subject, service: '' }, 'sv'), /för\s+måndag|undefined/u);
});
