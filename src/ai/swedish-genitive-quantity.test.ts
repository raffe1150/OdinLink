/** A quantity in its everyday genitive or adjective form is the same quantity: "15 minuters försening", "15-minute delay", "15-minütige
 * Verspätung". It is recognised, and every wrong value, unit or direction is still refused. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assessNumericalConstraint } from './numerical-constraints';
const source = 'Vid en försening på mer än 15 minuter kan studion behöva göra en ny bedömning av om besöket kan genomföras enligt plan.';
const assess = (claim: string, quote = source) => assessNumericalConstraint(claim, claim, [{ quote, source: 'document' }]);
test('the documented late-arrival limit is recognised in natural wording', () => {
  for (const claim of ['Vid mer än 15 minuters försening kan personalen behöva bedöma om besöket kan genomföras.', 'Vid mer än femton minuters försening kan en ny bedömning behövas.',
    'A delay of more than 15 minutes may need a new assessment.', 'A more than 15-minute delay may need a new assessment.', 'Bei mehr als 15 Minuten Verspätung kann eine Prüfung nötig sein.',
    'Bei mehr als 15-minütiger Verspätung kann eine Prüfung nötig sein.', 'Con más de 15 minutos de retraso puede ser necesaria una nueva evaluación.',
    'در صورت بیش از ۱۵ دقیقه تأخیر ممکن است ارزیابی دوباره لازم باشد.', 'عند التأخر أكثر من 15 دقيقة قد يلزم تقييم جديد.'])
    assert.deepEqual([assess(claim).safe, assess(claim).reason], [true, 'CONSTRAINT_MATCH'], claim);
});
test('a changed value, unit or direction is refused in the same forms', () => {
  for (const claim of ['Vid mer än 20 minuters försening kan en ny bedömning behövas.', 'Vid mindre än 15 minuters försening kan en ny bedömning behövas.', 'Vid minst 15 minuters försening kan en ny bedömning behövas.',
    'Vid mer än 15 timmars försening kan en ny bedömning behövas.', 'Vid mer än 15 dagars försening kan en ny bedömning behövas.', 'Vid 15 minuters försening kan en ny bedömning behövas.',
    'A more than 20-minute delay may need a new assessment.', 'A less than 15-minute delay may need a new assessment.', 'A more than 15-hour delay may need a new assessment.',
    'Bei mehr als 20-minütiger Verspätung kann eine Prüfung nötig sein.', 'Bei mehr als 15-stündiger Verspätung kann eine Prüfung nötig sein.', 'Bei weniger als 15-minütiger Verspätung kann eine Prüfung nötig sein.'])
    assert.equal(assess(claim).safe, false, claim);
});
