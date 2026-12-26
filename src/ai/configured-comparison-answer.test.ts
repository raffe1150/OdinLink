/** Live Spanish turn of 2026-12-26: both durations were found and verified, but "they take equally long" repeated no value, was refused, and
 * took the correct durations with it ("no puedo confirmar Comparación de duración"). Scripted model output, real pack, gate and decision. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPack } from '../experimental/grounded-draft/pack';
import { runGroundedDraft } from '../experimental/grounded-draft/pipeline';
import type { AuditNeed, AuditWire, GroundedInput, Language } from '../experimental/grounded-draft/types';

const texts: Record<Language, readonly [question: string, a: string, b: string, same: string]> = {
  en: ['Do Golden video and Reklam take equally long?', 'Golden video takes 60 minutes.', 'Reklam takes 60 minutes.', 'Golden video and Reklam take equally long.'],
  sv: ['Tar Golden video och Reklam lika lång tid?', 'Golden video tar 60 minuter.', 'Reklam tar 60 minuter.', 'Golden video och Reklam tar lika lång tid.'],
  de: ['Dauern Golden video und Reklam gleich lang?', 'Golden video dauert 60 Minuten.', 'Reklam dauert 60 Minuten.', 'Golden video und Reklam dauern gleich lang.'],
  es: ['¿Golden video y Reklam duran lo mismo?', 'Golden video dura 60 minutos.', 'Reklam dura 60 minutos.', 'Golden video y Reklam duran lo mismo.'],
  fa: ['آیا Golden video و Reklam به یک اندازه طول می‌کشند؟', 'Golden video ۶۰ دقیقه طول می‌کشد.', 'Reklam ۶۰ دقیقه طول می‌کشد.', 'Golden video و Reklam به یک اندازه طول می‌کشند.'],
  ar: ['هل مدة Golden video و Reklam متساوية؟', 'مدة Golden video هي ٦٠ دقيقة.', 'مدة Reklam هي ٦٠ دقيقة.', 'مدة Golden video و Reklam متساوية.'],
};
const plain = (text: string | null) => text?.replace(/[\u2066-\u2069]/gu, '').replace(/\s+/gu, ' ').trim() ?? null;
async function run(language: Language, reply: (S: (service: string, attribute?: string) => string) => string, needs: Partial<AuditNeed>[], sentenceVerdicts: string) {
  const input: GroundedInput = { businessId: 3, question: texts[language][0], language, history: [], sources: [],
    catalog: { businessId: 3, services: [{ name: 'Golden video', active: true, price: 1500, currency: 'SEK', durationMinutes: 60 }, { name: 'Reklam', active: true, price: 1200, currency: 'SEK', durationMinutes: 60 }] } };
  const pack = buildPack(input, true).pack!;
  const ref = (service: string, attribute = 'duration') => pack.configured.find(row => row.serviceName === service && row.attribute === attribute)!.ref;
  const audit: AuditWire = { needs: needs.map((need, i) => ({ id: `A${i + 1}`, label: language === 'es' ? 'duración' : 'x'.repeat(4), material: [ref('Golden video'), ref('Reklam')], availability: 'available',
    coveredBy: [1, 2, 3], verdict: 'complete', missing: [], dependsOn: [], ...need })), sentenceVerdicts, calculationVerdicts: '', misleadingAsWhole: false, reviewedSentences: sentenceVerdicts.length, reviewedNeeds: needs.length,
    problems: [...sentenceVerdicts].flatMap((v, i) => v === 'X' ? [{ sentence: i + 1, type: 'unsupported' as const, note: 'x' }] : []) };
  return runGroundedDraft(input, { catalogOnly: true, repair: false, provider: async r => ({ status: 'completed', text: JSON.stringify(
    r.role === 'compose' ? { reply: reply(ref), needs: [{ id: 'N1', status: 'answered' }, { id: 'N2', status: 'answered' }].slice(0, needs.length), calculations: [] } : audit) }),
    revalidate: async () => new Map(), currentSourceIds: async () => [], catalogRevision: async () => pack.catalogRevision });
}
for (const language of Object.keys(texts) as Language[]) {
  const [, a, b, same] = texts[language];
  const all = (S: (s: string) => string) => `${a} ⟦N1|${S('Golden video')}⟧ ${b} ⟦N1|${S('Reklam')}⟧ ${same} ⟦N1|${S('Golden video')},${S('Reklam')}⟧`;
  test(`${language}: the exact durations are published, the summary without a value is not`, async () => {
    const r = await run(language, all, [{}], 'OOO');
    assert.equal(r.outcome, 'complete'); assert.equal(plain(r.text), `${a} ${b}`);
  });
  test(`${language}: a summary written first is left out the same way`, async () => {
    const r = await run(language, S => `${same} ⟦N1|${S('Golden video')},${S('Reklam')}⟧ ${a} ⟦N1|${S('Golden video')}⟧ ${b} ⟦N1|${S('Reklam')}⟧`, [{}], 'OOO');
    assert.equal(r.outcome, 'complete'); assert.equal(plain(r.text), `${a} ${b}`);
  });
  test(`${language}: nothing is published when a value is missing, refused or wrong, or the summary is refused`, async () => {
    const missing = await run(language, S => `${a} ⟦N1|${S('Golden video')}⟧ ${same} ⟦N1|${S('Golden video')},${S('Reklam')}⟧`, [{ coveredBy: [1, 2] }], 'OO');
    assert.equal(missing.text, null, 'the second duration was never stated');
    const alone = await run(language, S => `${same} ⟦N1|${S('Golden video')},${S('Reklam')}⟧`, [{ coveredBy: [1] }], 'O');
    assert.equal(alone.text, null, 'the summary alone');
    assert.equal((await run(language, all, [{}], 'OXO')).text, null, 'the auditor refused a value');
    assert.equal((await run(language, all, [{ verdict: 'incomplete' }], 'OOX')).text, null, 'the auditor refused the summary');
    assert.equal((await run(language, S => all(S).replace(/60|۶۰|٦٠/u, m => m === '60' ? '45' : m === '۶۰' ? '۴۵' : '٤٥'), [{}], 'OOO')).text, null, 'a wrong value');
  });
  test(`${language}: values that belong to another question do not rescue the summary`, async () => {
    const r = await run(language, S => all(S).replace(/N1(?=\|[^⟧]*,)/u, 'N2'), [{ coveredBy: [1, 2] }, { coveredBy: [3] }], 'OOO');
    assert.equal(r.outcome, 'partial'); assert.ok(!plain(r.text)!.includes(same)); assert.ok(plain(r.text)!.startsWith(`${a} ${b}`));
  });
}
