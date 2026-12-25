/** A cancel or move request the router misread as general conversation: nothing is changed, so the reply may not say that it was.
 * Real adapters, SCRIPTED classifier and reply writer, no provider. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentConfig, incidentInbound, incidentSession, interceptedIncidentSend } from '../../tests/helpers/p0-incident-knowledge';
Object.assign(process.env, { NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null', AI_PROVIDER: 'openai', ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'false',
  ODINLINK_ASYNC_KNOWLEDGE_PROCESSING: 'false', ODINLINK_ASYNC_KNOWLEDGE_DELIVERY: 'false', ODINLINK_SMART_WAITING: 'false' });
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../server');
const { SemanticRoutingRuntime, readSemanticRoutingConfig } = await import('./understanding/routing/runtime');
const { containsAppointmentChangeClaim } = await import('./web-response-integrity');
const R = '46700000001';
const cases: Record<string, { ask: string; claims: string[]; fine: string[] }> = {
  en: { ask: 'I want to cancel my appointment', claims: ['Your appointment has been cancelled.', 'Done, I have cancelled it for you.', 'Your appointment is now moved to Friday.'],
    fine: ['Of course, I can help you cancel your appointment.', 'Your appointment has not been cancelled yet.', 'Would you like your appointment moved?', 'See you tomorrow!'] },
  sv: { ask: 'Jag vill avboka min tid', claims: ['Din tid är nu avbokad.', 'Klart, jag har avbokat den.', 'Din tid är flyttad till fredag.'],
    fine: ['Jag hjälper dig gärna att avboka din tid.', 'Din tid är inte avbokad.', 'Vill du ha din tid flyttad?'] },
  de: { ask: 'Ich möchte meinen Termin stornieren', claims: ['Ihr Termin wurde storniert.', 'Erledigt, ich habe ihn storniert.', 'Ihr Termin ist verschoben.'],
    fine: ['Gerne helfe ich Ihnen beim Stornieren.', 'Ihr Termin wurde nicht storniert.', 'Möchten Sie, dass Ihr Termin verschoben wird?'] },
  es: { ask: 'Quiero cancelar mi cita', claims: ['Tu cita ha sido cancelada.', 'Listo, la he cancelado.', 'Tu cita fue reprogramada.'],
    fine: ['Claro, te ayudo a cancelar tu cita.', 'Tu cita no ha sido cancelada.', '¿Quieres cambiar tu cita?'] },
  fa: { ask: 'می‌خواهم نوبتم را لغو کنم', claims: ['نوبت شما لغو شد.', 'انجام شد، لغوش کردم.', 'نوبت شما تغییر کرد.'],
    fine: ['حتماً، کمکتان می‌کنم نوبت را لغو کنید.', 'نوبت شما لغو نشده است.', 'می‌خواهید نوبتتان را لغو کنید؟'] },
  ar: { ask: 'أريد إلغاء موعدي', claims: ['تم إلغاء موعدك.', 'لقد ألغيته لك.', 'تم تغيير موعدك.'],
    fine: ['بالتأكيد، أساعدك في إلغاء موعدك.', 'لم يتم إلغاء موعدك.', 'هل تريد إلغاء موعدك؟'] },
};
for (const [language, c] of Object.entries(cases)) test(`${language}: only a statement that the appointment was changed counts`, () => {
  for (const text of c.claims) assert.equal(containsAppointmentChangeClaim(text), true, text);
  for (const text of c.fine) assert.equal(containsAppointmentChangeClaim(text), false, text);
});
for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const [language, c] of Object.entries(cases)) {
  test(`${channel}/${language}: a misread cancel request never gets a false "it is cancelled"`, async t => {
    const original = { ...incidentConfig }; let actions = 0;
    const forbidden = async () => { actions++; throw Error('no mutation'); };
    try {
      for (const [reply, delivered] of [...c.claims.map(x => [x, false] as const), [c.fine[0], true] as const]) {
        b.reset(); const sent: string[] = [];
        t.mock.method(globalThis, 'fetch', async (i: any, o: any) => { sent.push(String(interceptedIncidentSend(i, o)));
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 }, message_id: 'm', messages: [{ id: 'wamid.x' }] }), { status: 200 }); });
        Object.assign(incidentConfig, { language, services: [{ id: 'golden', name: 'Golden video', durationMinutes: 60 }] });
        const routing = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77',
          ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:${channel}:${R}` }), classifier: { classify: async (input: any) => ({ output: {
          primaryIntent: 'general_conversation', secondaryIntents: [], confidence: 0.95, requestsMutation: false, asksInformation: false, confirmation: 'none',
          continuesActiveBooking: false, language, resolvedQuestion: input.message, referencesResolved: false, languageSwitch: false,
          bookingRequest: { serviceMention: '', affirmative: false }, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
          evidence: [{ quote: input.message, intent: 'general_conversation' }] } }) } });
        b.configure({ semanticRoutingRuntime: routing as any, semanticLanguageResolver: async () => ({ language, confidence: 1 }), postProcess: async () => {},
          incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), knowledgeSearch: async () => [], semanticKnowledgeSearch: async () => [],
          aiGenerate: async () => ({ text: reply }), recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden,
          calendarAdapter: { getCalendarId: () => 's', getEvents: async () => [], checkSlots: async () => [], insertAppointment: forbidden, cancelAppointment: forbidden,
            updateAppointment: forbidden } } as any);
        await incidentInbound(b, channel, c.ask, R);
        assert.ok(sent.length > 0, 'the customer gets a reply');
        assert.equal(sent.join(' ').includes(reply), delivered, sent.join(' / ')); assert.ok(!containsAppointmentChangeClaim(sent.join(' ')), sent.join(' / '));
        assert.equal(b.cancellationState(incidentSession(b, channel, R)), null); assert.equal(actions, 0);
      }
    } finally { Object.assign(incidentConfig, original); b.reset(); }
  });
}
