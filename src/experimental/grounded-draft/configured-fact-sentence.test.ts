import test from 'node:test';
import assert from 'node:assert/strict';
import { configuredFactText } from './localization';
import { configuredValueStated } from './gate';
import type { AuthorityPack, ConfiguredRow, Language } from './types';

const row = (attribute: 'price' | 'duration', value: number) =>
  ({ ref: 'S1', serviceId: 's', serviceName: 'Video Consultation', attribute, value, unit: attribute === 'price' ? 'SEK' : 'min' }) as unknown as ConfiguredRow;
const plain = (text: string) => text.replace(/[\u2066-\u2069]/gu, '');
const expected: Record<Language, readonly [duration: string, few: string, price: string]> = {
  en: ['Video Consultation takes 60 minutes.', 'Video Consultation takes 5 minutes.', 'Video Consultation costs 850 SEK.'],
  sv: ['Video Consultation tar 60 minuter.', 'Video Consultation tar 5 minuter.', 'Video Consultation kostar 850 SEK.'],
  de: ['Video Consultation dauert 60 Minuten.', 'Video Consultation dauert 5 Minuten.', 'Video Consultation kostet 850 SEK.'],
  es: ['Video Consultation dura 60 minutos.', 'Video Consultation dura 5 minutos.', 'Video Consultation cuesta 850 SEK.'],
  fa: ['Video Consultation ۶۰ دقیقه طول می‌کشد.', 'Video Consultation ۵ دقیقه طول می‌کشد.', 'هزینهٔ Video Consultation ۸۵۰ SEK است.'],
  ar: ['مدة Video Consultation هي ٦٠ دقيقة.', 'مدة Video Consultation هي ٥ دقائق.', 'سعر Video Consultation هو ٨٥٠ SEK.'],
};
for (const language of Object.keys(expected) as Language[]) test(`${language}: configured facts are full sentences that still state the exact value`, () => {
  const facts = [row('duration', 60), row('duration', 5), row('price', 850)];
  assert.deepEqual(facts.map(fact => plain(configuredFactText(fact, language))), expected[language]);
  const pack = { language, serviceNames: ['Video Consultation'], configured: facts } as unknown as AuthorityPack;
  for (const fact of facts) {
    const text = configuredFactText(fact, language);
    assert.ok(configuredValueStated(text, pack, fact, true), text);
    assert.ok(!configuredValueStated(text, pack, { ...fact, value: fact.value + 15 } as ConfiguredRow, true), text);
  }
});
