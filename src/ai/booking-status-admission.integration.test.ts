import test from 'node:test';
import assert from 'node:assert/strict';
import {incidentFlags,incidentConfig,incidentChannels,incidentInbound,incidentSession,interceptedIncidentSend} from '../../tests/helpers/p0-incident-knowledge';
import {isBusinessInformationQuestion} from './business-information';
import {normalizeConversationText} from './booking-intelligence';
import {nativeKnowledgeTiming} from './knowledge-timing-policy';

// Real native handlers, in-memory completion evidence and intercepted delivery.
// No provider, database, embedding or calendar write is permitted.
incidentFlags();
Object.assign(process.env,{AI_PROVIDER:'gemini',ODINLINK_KNOWLEDGE_TIMING_POLICY:'accuracy-first-v1',
  ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS:'3',ODINLINK_KNOWLEDGE_MODEL_PROFILE:'off',ODINLINK_KNOWLEDGE_SOL_TENANT_IDS:''});
const {priority1hUnifiedEngineTestBoundary:b}=await import('../../server');
const questions={
  sv:{book:'Boka en Video Consultation i morgon.',move:'Flytta min bokning till i morgon.',cancel:'Avboka min bokning eftersom jag blir sen.',lookup:'Har jag en bokning?',status:'Kan du bekräfta min bokning?',header:'Ja, bokningen är verifierad.'},
  en:{book:'Please book a Video Consultation tomorrow.',move:'Please reschedule my appointment to tomorrow.',cancel:'Please cancel my appointment because I will be late.',lookup:'Do I have an appointment?',status:'Can you please confirm my booking?',header:'Yes, the booking is verified.'},
  de:{book:'Bitte buchen Sie eine Video Consultation für morgen.',move:'Bitte verschieben Sie meinen Termin auf morgen.',cancel:'Bitte stornieren Sie meinen Termin, weil ich zu spät komme.',lookup:'Habe ich einen Termin?',status:'Können Sie bitte meine Buchung bestätigen?',header:'Ja, die Buchung ist bestätigt.'},
  es:{book:'Quiero reservar Video Consultation mañana.',move:'Quiero cambiar mi cita para mañana.',cancel:'Por favor cancelar mi cita porque llegaré tarde.',lookup:'¿Puedes comprobar mi cita?',status:'¿Puedes confirmar mi reserva?',header:'Sí, la reserva está verificada.'},
  fa:{book:'لطفاً برای فردا Video Consultation رزرو کنید.',move:'لطفاً نوبتم را تغییر دهید.',cancel:'لطفاً نوبت من را لغو کنید چون دیر می‌رسم.',lookup:'آیا وقت دارم؟',status:'بله، رزرو من را تأیید کن.',header:'بله، رزرو تأیید شده است.'},
  ar:{book:'أريد حجز Video Consultation غداً.',move:'أريد تغيير موعدي إلى الغد.',cancel:'أريد إلغاء موعدي لأنني سأتأخر.',lookup:'هل لدي حجز قادم؟',status:'هل يمكنك تأكيد الحجز من فضلك؟',header:'نعم، الحجز مؤكد.'},
};
type Operation='book'|'move'|'cancel'|'lookup'|'status'|'unverified_status';
for(const [language,copy] of Object.entries(questions))for(const channel of incidentChannels)
for(const operation of ['book','move','cancel','lookup','status','unverified_status'] as Operation[])
test(`booking authority excludes Knowledge ${language}/${channel}/${operation}`,async t=>{
  b.reset();const saved={...incidentConfig};const replies:string[]=[],policies:any[]=[];
  let knowledgeReads=0,mutations=0;
  const forbidden=async()=>{mutations++;throw Error('No mutation authority');};
  for(const method of ['log','info','warn','error'] as const)t.mock.method(console,method,(label,data)=>{
    if(label==='[KnowledgeTimingPolicy]')policies.push(data);
  });
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    assert.equal(nativeKnowledgeTiming(),undefined,'A booking/status delivery must not require a Knowledge manifest');
    replies.push(interceptedIncidentSend(input,options));
    return new Response(JSON.stringify({ok:true,result:{message_id:1},message_id:'synthetic',messages:[{id:'synthetic'}]}));
  });
  try{
    Object.assign(incidentConfig,{id:3,businessId:3,language});
    b.configure({semanticLanguageResolver:async()=>{
      assert.equal(nativeKnowledgeTiming(),undefined,'Policy admission must exclude appointment operations');
      return{language,confidence:1};
    },postProcess:async()=>{},incrementUsage:async()=>({allowed:true,count:1,limit:100}),
    knowledgeSearch:async()=>{knowledgeReads++;return[];},semanticKnowledgeSearch:async()=>{knowledgeReads++;return[];},
    geminiGenerate:async p=>{
      assert.doesNotMatch(p.config.systemInstruction||'',/UNIT EXTRACTION|BATCH ENTAILMENT|retrieval query planner/u);
      return{text:'Please provide the appointment details.'};
    },calendarAdapter:{getCalendarId:()=> 'synthetic',getEvents:async()=>[],checkSlots:async()=>[],
      insertAppointment:forbidden,cancelAppointment:forbidden,updateAppointment:forbidden},
    recordAppointment:forbidden,cancelAppointmentRow:forbidden,updateAppointmentRow:forbidden});
    const session=incidentSession(b,channel,'46700000001');
    if(operation==='status'){
      b.seedRecentCompletedBooking(session,language,{ok:true,bookingId:'synthetic-booking',businessId:3,
        serviceName:'Consultation',startTime:'2026-10-31T18:30:00+01:00',customerName:'Synthetic',sourceChannel:channel});
      const classified=b.recentCompletionClassification(session,copy.status,incidentConfig);
      assert.equal(classified?.category,'current_booking_status');
      if(language==='ar')assert.equal(classified?.statusSemantics,true,'Arabic confirmation survives normalized kaf/yeh');
    }
    await incidentInbound(b,channel,operation==='unverified_status'?copy.status:copy[operation]);
    assert.equal(knowledgeReads,0,'Genuine appointment operations cannot be intercepted by Knowledge');
    assert.equal(policies.length,0);assert.equal(mutations,0);
    assert.equal(replies.length,1,'One native delivery');
    if(operation==='status'){
      assert.ok(replies[0].startsWith(copy.header+'\n\n'),replies[0]);
      assert.match(replies[0],/18:30/u);
      assert.equal(b.conversationState(session).pending,null);
    }else if(operation==='unverified_status'){
      assert.equal(replies[0].includes(copy.header),false,'No verified status without completion evidence');
      assert.doesNotMatch(replies[0],/18:30/u);
    }
  }finally{Object.assign(incidentConfig,saved);b.reset();}
});


test('Persian confirmation document is not completed booking status',()=>{
  b.reset();
  const saved={...incidentConfig};
  try {
    Object.assign(incidentConfig,{id:3,businessId:3,language:'fa'});
    const session=incidentSession(b,'telegram','46700000999');
    b.seedRecentCompletedBooking(session,'fa',{
      ok:true,
      bookingId:'synthetic-booking',
      businessId:3,
      serviceName:'Consultation',
      startTime:'2026-10-31T18:30:00+01:00',
      customerName:'Synthetic',
      sourceChannel:'telegram'
    });

    for(const question of [
      'تأییدیه رزرو رو از کجا بگیرم؟',
      'من می‌خوام اولین بار بیام استودیو. باید زودتر برسم؟ تأییدیه رزرو رو همراهم داشته باشم؟ آدرس دقیق رو از کجا می‌تونم بگیرم؟'
    ]){
      const result=b.recentCompletionClassification(session,question,incidentConfig);
      assert.equal(result?.statusSemantics,false,
        'Documentary question misidentified as booking status: '+question);
      assert.equal(result?.category,'business_support',
        'Documentary question misrouted: '+question);
    }

    const genuine=b.recentCompletionClassification(
      session,'رزرو من تأیید شده؟',incidentConfig
    );
    assert.equal(genuine?.statusSemantics,true,
      'Genuine booking-status question must remain recognized');
    assert.equal(genuine?.category,'current_booking_status');
  }finally{
    Object.assign(incidentConfig,saved);
    b.reset();
  }
});

const arabicPreparation = 'أنا أزور الاستوديو لأول مرة. هل يجب أن أصل قبل موعدي بعشر دقائق بالضبط، أم أن هذا مجرد توصية؟ وهل أحتاج إلى إحضار تأكيد الحجز؟';

test('booking confirmation documents and explicit status are distinct in supported languages', t => {
  const cases = {
    ar: {
      documents: [
        arabicPreparation,
        'هل أحتاج إلى إحضار تأكيد الحجز؟',
        'هل يلزم إبراز رسالة تأكيد الموعد؟',
        'هل يمكنك إِحْضَار تأكيد الحجز عند الزيارة؟',
        'هل عليّ تقديم تأكيد حجزي عند الوصول؟',
        'هل يجب إحضار تأكيد الحجز؟ وهل تنصحون أن أصل قبل موعدي بعشر دقائق؟',
      ],
      status: ['هل يمكنك تأكيد الحجز من فضلك؟', 'هل الحجز مؤكد؟'],
    },
    fa: { documents: ['آیا باید تأییدیه رزرو را همراه داشته باشم؟'], status: ['رزرو من تأیید شده؟'] },
    en: { documents: ['Do I need to bring my booking confirmation?'], status: ['Is my booking confirmed?'] },
    es: { documents: ['¿Necesito llevar el comprobante de mi reserva?'], status: ['¿Está confirmada mi reserva?'] },
    sv: { documents: ['Behöver jag ta med min bokningsbekräftelse?'], status: ['Är min bokning bekräftad?'] },
    de: { documents: ['Muss ich meine Buchungsbestätigung mitbringen?'], status: ['Ist meine Buchung bestätigt?'] },
  };
  b.reset();
  t.after(() => b.reset());
  for (const [language, {documents, status}] of Object.entries(cases)) {
    const config = {...incidentConfig, id:3, businessId:3, language};
    const session = `confirmation-document:${language}`;
    b.seedRecentCompletedBooking(session, language, {
      ok:true, bookingId:'synthetic-booking', businessId:3, serviceName:'Consultation',
      startTime:'2026-10-31T18:30:00+01:00', customerName:'Synthetic', sourceChannel:'whatsapp',
    });
    for (const question of documents) {
      if (language === 'ar') assert.equal(isBusinessInformationQuestion(question), true, question);
      const result = b.recentCompletionClassification(session, question, config);
      assert.equal(result?.requestedDetails.status, false, question);
      assert.equal(result?.category, 'business_support', question);
    }
    for (const question of status) {
      assert.equal(b.recentCompletionClassification(session, question, config)?.category, 'current_booking_status', question);
    }
    if (language === 'ar') {
      for (const question of ['هل لدي حجز قادم؟', 'متى موعدي؟']) {
        assert.equal(b.recentCompletionClassification(session, question, config)?.category, 'another_booking_lookup', question);
      }
      for (const question of [
        'هل أحتاج إلى إحضار تأكيد الحجز؟ وهل الحجز مؤكد؟',
        'هل يمكنك تأكيد الحجز من فضلك؟ وهل أحتاج إلى إحضار تأكيد الحجز؟',
        'هل أحتاج إلى إحضار تأكيد الحجز، وهل يمكنك تأكيد الحجز من فضلك؟',
      ]) {
        const result = b.recentCompletionClassification(session, question, config);
        assert.equal(result?.requestedDetails.status, true, question);
        assert.equal(result?.category, 'current_booking_status', question);
      }
    }
  }
});

test('exact Arabic WhatsApp preparation question reaches managed Knowledge intake', async t => {
  b.reset();
  const saved = {...incidentConfig};
  t.after(() => { Object.assign(incidentConfig, saved); b.reset(); });
  Object.assign(incidentConfig, {id:3, businessId:3, language:'ar'});
  const decisions: Record<string, unknown>[] = [];
  const manifests: Record<string, unknown>[] = [];
  const reads: number[] = [];
  const replies: string[] = [];
  const unexpected: string[] = [];
  const forbidden = async () => {
    unexpected.push('booking or calendar operation');
    assert.fail('Unexpected booking or calendar operation');
  };
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    replies.push(interceptedIncidentSend(input, options));
    return new Response(JSON.stringify({messages:[{id:'synthetic'}]}));
  });
  b.configure({
    offlineAi:true, structuredUnderstandingAdoptionRuntime:null,
    postProcess:async () => {}, incrementUsage:async () => ({allowed:true, count:1, limit:100}),
    semanticLanguageResolver:async () => ({language:'ar', confidence:1}),
    knowledgeSourceLanguages:async () => ['sv'],
    knowledgeSearch:async id => { reads.push(id); return []; },
    semanticKnowledgeSearchQueries:async () => [], completeKnowledgeCorpus:async () => null,
    knowledgeServiceCatalog:async () => incidentConfig.services,
    evidenceFirstDecisionDiagnostic:decision => decisions.push(decision),
    evidenceFirstDiagnostic:manifest => manifests.push(manifest),
    aiGenerate:async request => {
      if (!request.systemInstruction.includes('source-language search query')) {
        unexpected.push('AI generation outside source-language query planning');
        assert.fail('Unexpected AI stage');
      }
      assert.equal(nativeKnowledgeTiming()?.policy.version, 'accuracy-first-v1');
      return {text:JSON.stringify({query:'ankomsttid och bokningsbekräftelse'}),functionCalls:[]};
    },
    calendarAdapter:{getCalendarId:() => 'synthetic', getEvents:forbidden, checkSlots:forbidden,
      insertAppointment:forbidden, cancelAppointment:forbidden, updateAppointment:forbidden},
    recordAppointment:forbidden, cancelAppointmentRow:forbidden, updateAppointmentRow:forbidden,
  });
  await incidentInbound(b, 'whatsapp', arabicPreparation);
  assert.ok(decisions.some(decision => decision.stage === 'planning' && decision.reason === 'ACCEPTED' &&
    decision.businessId === 3 && decision.timingPolicyVersion === 'accuracy-first-v1'));
  assert.equal(manifests.length, 1);
  assert.equal(manifests[0].fallbackReason, 'NO_EVIDENCE');
  assert.ok(reads.length > 0);
  assert.deepEqual([...new Set(reads)], [3]);
  const support = b.businessInformationState(incidentSession(b, 'whatsapp', '46700000001'));
  assert.equal(support?.question, normalizeConversationText(arabicPreparation));
  assert.equal(support?.language, 'ar');
  assert.equal(replies.length, 1);
  assert.deepEqual(unexpected, []);
});
