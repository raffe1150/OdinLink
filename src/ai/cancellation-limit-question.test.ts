import assert from 'node:assert/strict';
import test from 'node:test';
import { isBusinessInformationQuestion } from './business-information';
import { readOnlyCancellationProposalRequest } from './cancellation-answer-recovery';
import { isCancellationLimitQuestion } from './information-request-contract';

const LIMIT_QUESTIONS: Record<string, string[]> = {
  fa: ['تا کی می‌توانم نوبتم را لغو کنم؟', 'تا کی میتونم وقتم رو کنسل کنم؟', 'تا چه زمانی می‌توانم نوبتم را لغو کنم؟', 'تا کی میشه نوبت رو لغو کرد؟', 'تا چه ساعتی می‌شود نوبت را لغو کرد؟', 'تا کی وقت دارم نوبتم را لغو کنم؟', 'حداکثر تا کی می‌تونم لغو کنم؟'],
  ar: ['متى يمكنني إلغاء الموعد؟', 'حتى متى يمكنني إلغاء موعدي؟', 'إلى متى يمكنني إلغاء الحجز؟', 'حتى متى أستطيع إلغاء موعدي؟', 'كم ساعة قبل الموعد يمكنني الإلغاء؟'],
  de: ['Bis wann kann ich meinen Termin stornieren?', 'Bis wann darf ich absagen?', 'Wann kann ich absagen?'],
  en: ['Until when can I cancel my appointment?', 'How late may I cancel?'], sv: ['Till när kan jag avboka?', 'När kan jag avboka min tid?'], es: ['¿Hasta cuándo puedo cancelar mi cita?', '¿Hasta qué hora se puede cancelar?'],
};
// Punctuation is optional in a chat: the wording itself must carry the question.
for (const [language, questions] of Object.entries(LIMIT_QUESTIONS)) for (const question of questions) test(`${language}: asking until when one may cancel is a read-only question: ${question}`, () => {
  for (const text of [question, question.replace(/[¿?؟]/gu, '')]) {
    assert.equal(isBusinessInformationQuestion(text), true, text);
    assert.equal(readOnlyCancellationProposalRequest(text), true, text);
  }
});

const REQUESTS = ['نوبتم را لغو کن', 'می‌خواهم نوبتم را لغو کنم', 'لطفاً نوبت فردا را لغو کنید، تا کی می‌توانم؟', 'میشه نوبتم رو لغو کنی', 'می‌توانی نوبتم را لغو کنی', 'تا کی می‌توانی نوبتم را لغو کنی', 'تا کی می‌توانم نوبتم را لغو کنم؟ لغوش کن', 'تا کی می‌توانم لغو کنم؟ لغوش کنید',
  'تا کی می‌توانم نوبت بگیرم؟', 'چه زمانی می‌توانم نوبت رزرو کنم؟', 'أريد إلغاء موعدي', 'ألغ موعدي', 'متى يمكنني إلغاء الموعد؟ ألغه', 'متى يمكنني حجز موعد؟', 'هل تم إلغاء موعدي؟', 'Bis wann kann ich absagen? Sagen Sie ihn bitte ab.', 'Bitte stornieren Sie meinen Termin.', 'Wann kann ich einen Termin buchen?'];
for (const text of REQUESTS) test(`a request to act, a status question or a booking question is not a cancellation-rule question: ${text}`, () => assert.equal(isCancellationLimitQuestion(text), false));
for (const text of ['نوبتم را لغو کن', 'می‌خواهم نوبتم را لغو کنم', 'لطفاً نوبت فردا را لغو کنید، تا کی می‌توانم؟', 'أريد إلغاء موعدي، متى يمكنني؟', 'ألغ موعدي', 'Bitte stornieren Sie meinen Termin.'])
  test(`an explicit cancellation request keeps its appointment operation: ${text}`, () => assert.equal(readOnlyCancellationProposalRequest(text), false));
