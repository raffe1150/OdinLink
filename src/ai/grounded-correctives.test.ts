/** Brain V2 Phase 2 corrective hardening (release audit F-2, F-4, F-7). DETERMINISTIC and offline: no provider, network or database.
 * Premise proposals are SCRIPTED stand-ins for the router's output. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDurationApplicabilityFrame, conclusionCorrespondence, configuredDurationFact, premiseDerivable, validateCustomerPremise,
  type PremiseProposal } from './grounded-reasoning';
import { configuredServiceEvidence } from './configured-service-evidence';

const catalog = (minutes = 20) => [{ id: '0b8f2c0e-6f0e-4a55-9d4e-1c2b3a4d5e6f', name: 'Beard Trim', price: 250, currency: 'SEK', durationMinutes: minutes, active: true }];
const p = (quote: string, amount: number, extra: Partial<PremiseProposal> = {}): PremiseProposal =>
  ({ quote, role: 'available_time', amount, unit: 'minute', comparison: 'fits_within', certainty: 'stated', ...extra });
const reason = (q: string, proposal: unknown) => { const r = validateCustomerPremise(q, proposal, 'Beard Trim'); return r.ok ? r.premise.interpretation : (r as any).reason; };

/** Per language: a valid literal anchor, the confirmed weakness (clause anchor beside the real number), a bare unit word, a unit
 * manipulation, competing durations, a time of day beside one duration, and a word quantity with a known unit word. */
const SIX = {
  en: { q: 'I only have 30 minutes. Is a Beard Trim enough?', a: '30 minutes', clause: 'I only have', unitWord: 'minutes',
    two: 'I have 30 minutes but I need 10 minutes to park. Is a Beard Trim enough?', tod: 'I arrive at 3 pm and have 30 minutes. Beard Trim ok?', words: ['I have half an hour. Beard Trim ok?', 'half an hour'] },
  sv: { q: 'Jag har bara 30 minuter. Hinner jag en Beard Trim?', a: '30 minuter', clause: 'Jag har bara', unitWord: 'minuter',
    two: 'Jag har 30 minuter men behöver 10 minuter för parkering. Hinner jag en Beard Trim?', tod: 'Jag kommer kl 15 och har 30 minuter. Beard Trim?', words: ['Jag har trettio minuter. Hinner jag en Beard Trim?', 'trettio minuter'] },
  de: { q: 'Ich habe nur 30 Minuten. Reicht das für einen Beard Trim?', a: '30 Minuten', clause: 'Ich habe nur', unitWord: 'Minuten',
    two: 'Ich habe 30 Minuten, brauche aber 10 Minuten zum Parken. Reicht ein Beard Trim?', tod: 'Ich komme um 15 Uhr und habe 30 Minuten. Beard Trim?', words: ['Ich habe eine halbe Stunde. Reicht ein Beard Trim?', 'eine halbe Stunde'] },
  es: { q: 'Solo tengo 30 minutos. ¿Me da para un Beard Trim?', a: '30 minutos', clause: 'Solo tengo', unitWord: 'minutos',
    two: 'Tengo 30 minutos pero necesito 10 minutos para aparcar. ¿Me da para un Beard Trim?', tod: 'Llego a las 15 y tengo 30 minutos. ¿Beard Trim?', words: ['Tengo media hora. ¿Me da para un Beard Trim?', 'media hora'] },
  fa: { q: 'من فقط ۳۰ دقیقه وقت دارم. برای Beard Trim کافی است؟', a: '۳۰ دقیقه', clause: 'من فقط', unitWord: 'دقیقه',
    two: 'من ۳۰ دقیقه وقت دارم ولی ۱۰ دقیقه برای پارک لازم دارم. Beard Trim می‌رسد؟', tod: 'ساعت ۳ می‌رسم و ۳۰ دقیقه وقت دارم. Beard Trim؟', words: ['من نیم ساعت وقت دارم. Beard Trim می‌رسد؟', 'نیم ساعت'] },
  ar: { q: 'لدي ٣٠ دقيقة فقط. هل يكفي ذلك لـ Beard Trim؟', a: '٣٠ دقيقة', clause: 'لدي', unitWord: 'دقيقة',
    two: 'لدي ٣٠ دقيقة لكن أحتاج ١٠ دقائق للوقوف. هل يكفي لـ Beard Trim؟', tod: 'أصل الساعة ٣ ولدي ٣٠ دقيقة. Beard Trim؟', words: ['لدي نصف ساعة. هل يكفي لـ Beard Trim؟', 'نصف ساعة'] },
} as const;

test('six languages: the anchor must itself establish the quantity and unit; clause, unit-only, manipulated and competing anchors fail closed', () => {
  for (const [language, c] of Object.entries(SIX)) {
    assert.equal(reason(c.q, p(c.a, 30)), 'literal', `${language}: valid literal anchor`);
    assert.equal(reason(c.q, p(c.a, 0.5, { unit: 'hour' })), 'VALUE_MISMATCH', `${language}: the amount must be the number as written, in its written unit`);
    assert.equal(reason(c.q, p(c.clause, 30)), 'ANCHOR_NOT_QUANTITY', `${language}: audit F-2 clause anchor`);
    assert.equal(reason(c.q, p(c.unitWord, 30)), 'ANCHOR_NOT_QUANTITY', `${language}: unit word without its number`);
    assert.equal(reason(c.q, p(c.a, 45)), 'VALUE_MISMATCH', `${language}: manipulated amount`);
    assert.equal(reason(c.q, p(c.a, 30, { unit: 'hour' })), 'MALFORMED', `${language}: 30 h is out of range`);
    assert.equal(reason(c.q, p(c.a, 1, { unit: 'hour' })), 'VALUE_MISMATCH', `${language}: unit manipulation`);
    assert.equal(reason(c.two, p(c.a, 30)), 'MULTIPLE_QUANTITIES_IN_QUESTION', `${language}: competing durations`);
    assert.equal(reason(c.tod, p(c.a, 30)), 'literal', `${language}: a time of day does not compete with the one duration`);
    const [wq, wa] = c.words;
    assert.ok(['literal', 'semantic'].includes(reason(wq, p(wa, 30))), `${language}: number words with a known unit word`);
  }
});

test('derivability is the admission predicate: only available time, fits-within, stated', () => {
  assert.equal(premiseDerivable(p('30 minutes', 30)), true);
  for (const extra of [{ role: 'arrival_delay' }, { role: 'desired_time' }, { role: 'service_duration_claim' }, { role: 'other' },
    { certainty: 'hedged' }, { certainty: 'ambiguous' }, { comparison: 'none' }] as Partial<PremiseProposal>[])
    assert.equal(premiseDerivable(p('30 minutes', 30, extra)), false, JSON.stringify(extra));
  assert.equal(premiseDerivable({ ...p('30 minutes', 30), extra: 1 }), false);
  assert.equal(premiseDerivable(null), false);
});

test('tenant authority at the duration lookup: foreign, mixed or unbound catalogs never yield a fact', () => {
  const own = configuredServiceEvidence(3, catalog())!, foreign = configuredServiceEvidence(4, catalog(5))!;
  assert.equal(configuredDurationFact([own], 'Beard Trim', 3).ok, true);
  assert.equal((configuredDurationFact([foreign], 'Beard Trim', 3) as any).reason, 'FACT_CONFLICT', 'another tenant catalog only');
  assert.equal((configuredDurationFact([own, foreign], 'Beard Trim', 3) as any).reason, 'FACT_CONFLICT', 'mixed inventory');
  assert.equal((configuredDurationFact([{ ...own, businessId: 4 }], 'Beard Trim', 3) as any).reason, 'FACT_CONFLICT', 'relabelled owner');
  assert.equal((configuredDurationFact([{ ...own, sourceId: 'configured-services:4' }], 'Beard Trim', 3) as any).reason, 'FACT_CONFLICT');
  for (const bad of [0, -3, Number.NaN, 3.5]) assert.equal(configuredDurationFact([own], 'Beard Trim', bad).ok, false, String(bad));
  const frame = buildDurationApplicabilityFrame({ question: SIX.en.q, obligationId: 'o1', serviceName: 'Beard Trim', premise: p('30 minutes', 30),
    evidence: [own], businessId: 4 });
  assert.deepEqual([frame.conclusions.length, frame.unknowns[0].reason], [0, 'FACT_CONFLICT'], 'frame for tenant 4 over tenant 3 evidence');
});

test('correspondence: equivalent units and digit scripts are accepted only when value, unit and role agree', () => {
  const own = configuredServiceEvidence(3, catalog(20))!;
  const frame = (q: string, proposal: PremiseProposal) => buildDurationApplicabilityFrame({ question: q, obligationId: 'o1', serviceName: 'Beard Trim',
    premise: proposal, evidence: [own], businessId: 3 });
  const hour = frame('Jag har 1 timme. Hinner jag en Beard Trim?', p('1 timme', 1, { unit: 'hour' }));
  const q = (role: string, amount: number, unit: string, surface: string) => ({ role, amount, unit, surface });
  assert.equal(conclusionCorrespondence('Ja, Beard Trim tar 20 minuter och ryms inom din 1 timme.', [q('service_duration', 20, 'minute', '20 minuter'),
    q('available_time', 1, 'hour', '1 timme')], hour, 'c1'), null, 'hours kept as the customer wrote them');
  assert.equal(conclusionCorrespondence('Ja, Beard Trim tar 20 minuter och ryms inom dina 60 minuter, med 40 minuter över.', [q('service_duration', 20, 'minute', '20 minuter'),
    q('available_time', 60, 'minute', '60 minuter'), q('difference', 40, 'minute', '40 minuter')], hour, 'c1'), null, 'normalized minutes and the margin');
  assert.equal(conclusionCorrespondence('Ja, Beard Trim tar 20 minuter och ryms inom din 1 timme.', [q('service_duration', 20, 'minute', '20 minuter'),
    q('available_time', 60, 'minute', '1 timme')], hour, 'c1'), 'SURFACE_VALUE_MISMATCH', 'declared 60 min vs surface "1 timme" is fine; unit must match surface');
  const fa = frame('من فقط ۳۰ دقیقه وقت دارم. برای Beard Trim کافی است؟', p('۳۰ دقیقه', 30));
  assert.equal(conclusionCorrespondence('بله، Beard Trim ۲۰ دقیقه طول می‌کشد و در ۳۰ دقیقه شما جا می‌شود.', [q('service_duration', 20, 'minute', '۲۰ دقیقه'),
    q('available_time', 30, 'minute', '۳۰ دقیقه')], fa, 'c1'), null, 'Persian digits');
  assert.equal(conclusionCorrespondence('بله، Beard Trim ۳۰ دقیقه طول می‌کشد و در ۲۰ دقیقه شما جا می‌شود.', [q('service_duration', 30, 'minute', '۳۰ دقیقه'),
    q('available_time', 20, 'minute', '۲۰ دقیقه')], fa, 'c1'), 'ROLE_VALUE_MISMATCH', 'swapped values declared under their written roles');
  assert.equal(conclusionCorrespondence('بله، Beard Trim ۲۰ دقیقه طول می‌کشد و در ۳۰ دقیقه شما و ۵ دقیقه جا می‌شود.', [q('service_duration', 20, 'minute', '۲۰ دقیقه'),
    q('available_time', 30, 'minute', '۳۰ دقیقه')], fa, 'c1'), 'UNDECLARED_QUANTITY');
  // Semantic premise: the customer's own words may be reused as the available-time surface.
  const words = frame('I have half an hour. Is a Beard Trim enough?', p('half an hour', 30));
  assert.equal(words.premises[0].interpretation, 'semantic');
  assert.equal(conclusionCorrespondence('Yes, the Beard Trim takes 20 minutes, so it fits within your half an hour.', [q('service_duration', 20, 'minute', '20 minutes'),
    q('available_time', 30, 'minute', 'half an hour')], words, 'c1'), null);
  assert.equal(conclusionCorrespondence('Yes, the Beard Trim takes twenty minutes, so it fits within your half an hour.', [q('service_duration', 20, 'minute', 'twenty minutes'),
    q('available_time', 30, 'minute', 'half an hour')], words, 'c1'), null, 'service duration in number words the shared grammar reads');
  assert.equal(conclusionCorrespondence('Yes, the Beard Trim takes a little while, so it fits within your half an hour.', [q('service_duration', 20, 'minute', 'a little while'),
    q('available_time', 30, 'minute', 'half an hour')], words, 'c1'), 'SURFACE_VALUE_MISMATCH', 'a service duration must be established, never vague words');
});
