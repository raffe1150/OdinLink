import test from 'node:test';
import assert from 'node:assert/strict';
import { cancellationPolicySnapshot, FREE_CANCELLATION_STATEMENT } from './configured-cancellation-evidence';
import { buildPack } from '../experimental/grounded-draft/pack';
import { runGroundedDraft } from '../experimental/grounded-draft/pipeline';
import { disclosesLimitation, disclosure } from '../experimental/grounded-draft/localization';
import type { AuditWire, GroundedInput } from '../experimental/grounded-draft/types';

const row = { id: 3, allow_cancellation: true, cancellation_deadline_minutes: 1440, cancellation_fee_enabled: false,
  cancellation_fee_amount: 0, cancellation_fee_currency: 'SEK' };

test('chat cancellation on and late fee off: free at any time, and the inactive deadline is never stated', () => {
  const s = cancellationPolicySnapshot(3, row)!;
  assert.ok(s.statements.includes(FREE_CANCELLATION_STATEMENT));
  assert.doesNotMatch(s.statements.join(' '), /1440|24/u);
});
for (const [name, patch] of Object.entries({
  'fee on': { cancellation_fee_enabled: true, cancellation_fee_amount: 250 }, 'chat cancellation off': { allow_cancellation: false },
  'fee setting missing': { cancellation_fee_enabled: null }, 'chat setting missing': { allow_cancellation: null },
})) test(`the free rule is never stated: ${name}`, () => {
  const s = cancellationPolicySnapshot(3, { ...row, ...patch })!;
  assert.equal(s.statements.includes(FREE_CANCELLATION_STATEMENT), false);
  assert.notEqual(s.revision, cancellationPolicySnapshot(3, row)!.revision);
});
test('fee on: deadline and amount are both stated', () => {
  const text = cancellationPolicySnapshot(3, { ...row, cancellation_fee_enabled: true, cancellation_fee_amount: 250 })!.statements.join(' ');
  assert.match(text, /250 SEK/u); assert.match(text, /1440 minutes/u);
});

const cases = [
  ['en', 'Do I pay if I cancel?', 'You can cancel here at any time before your appointment, and there is no fee.', "The late fee is off, but I can't confirm whether any other fees apply.", 'cancellation fees', 'The late cancellation fee is disabled.'],
  ['sv', 'Kostar det att avboka?', 'Du kan avboka här när som helst före din tid, och det kostar ingenting.', 'Avgiften är avstängd, men jag kan tyvärr inte bekräfta om andra avgifter gäller.', 'avbokningsavgifter', 'Avgiften för sen avbokning är avstängd.'],
  ['de', 'Kostet eine Stornierung etwas?', 'Sie können hier jederzeit vor Ihrem Termin kostenlos stornieren.', 'Die Gebühr ist deaktiviert, aber ich kann nicht bestätigen, ob andere Gebühren gelten.', 'Stornierungsgebühren', 'Die Gebühr für eine späte Stornierung ist deaktiviert.'],
  ['es', '¿Cuesta algo cancelar?', 'Puedes cancelar aquí en cualquier momento antes de tu cita y no tiene ningún coste.', 'El cargo está desactivado, pero no puedo confirmar si se aplican otros cargos.', 'cargos por cancelación', 'El cargo por cancelación tardía está desactivado.'],
  ['fa', 'لغو نوبت هزینه دارد؟', 'می‌توانید هر زمانی قبل از نوبت همین‌جا لغو کنید و هزینه‌ای ندارد.', 'هزینه لغو غیرفعال است، اما نمی‌توانم تأیید کنم که هزینه دیگری وجود دارد یا نه.', 'هزینه لغو', 'هزینه لغو دیرهنگام غیرفعال است.'],
  ['ar', 'هل يوجد رسوم على الإلغاء؟', 'يمكنك الإلغاء هنا في أي وقت قبل موعدك ولا توجد رسوم.', 'الرسوم معطلة، لكن لا يمكنني تأكيد ما إذا كانت هناك رسوم أخرى.', 'رسوم الإلغاء', 'رسوم الإلغاء المتأخر معطلة.'],
] as const;
for (const [language, question, free, hedged, label, plain] of cases) {
  const input: GroundedInput = { businessId: 3, question, language, history: [], sources: [], cancellationPolicy: cancellationPolicySnapshot(3, row)!,
    catalog: { businessId: 3, services: [{ name: 'Golden video', active: true, price: 300, currency: 'SEK', durationMinutes: 30 }] } };
  const pack = buildPack(input, true).pack!;
  const ref = [...pack.policyByRef].find(([, s]) => s === FREE_CANCELLATION_STATEMENT)![0];
  const run = (reply: string, availability: 'available' | 'partial') => {
    const audit: AuditWire = { needs: [{ id: 'A1', label, material: [ref], availability, coveredBy: [1], verdict: 'complete', missing: [], dependsOn: [] }],
      sentenceVerdicts: 'O', calculationVerdicts: '', problems: [], misleadingAsWhole: false, reviewedSentences: 1, reviewedNeeds: 1 };
    return runGroundedDraft(input, { catalogOnly: true, repair: false, provider: async r => ({ status: 'completed', text: JSON.stringify(
      r.role === 'compose' ? { reply: `${reply} ⟦N1|${ref}⟧`, needs: [{ id: 'N1', status: 'answered' }], calculations: [] } : audit) }),
      revalidate: async () => new Map(), currentSourceIds: async () => [], catalogRevision: async () => pack.catalogRevision });
  };
  test(`${language}: the free rule is answered plainly with nothing added`, async () => assert.equal((await run(free, 'available')).text, free));
  test(`${language}: a limitation already said is not said twice`, async () => assert.equal((await run(hedged, 'partial')).text, hedged));
  test(`${language}: a missing limitation still gets the fixed notice`, async () =>
    assert.equal((await run(plain, 'partial')).text, `${plain}\n\n${disclosure('absent', [label], language, [])}`));
  test(`${language}: plain facts are not taken for limitations, the fixed notices are`, () => {
    for (const s of [free, plain]) assert.equal(disclosesLimitation(s, language), false, s);
    for (const kind of ['absent', 'unverified'] as const) assert.equal(disclosesLimitation(disclosure(kind, [label], language, []), language), true, kind);
  });
}
