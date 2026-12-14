import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';
import { configureCanonicalMessageSpend } from '../ai/knowledge-model-policy';
import { approvingVerifier, scriptedProvider } from '../experimental/knowledge-reference/eval/scripted';
import { pinCorpus } from '../experimental/knowledge-reference/corpus';
import type { ReferenceResult, AnswerOutput, Language, ProviderRequest } from '../experimental/knowledge-reference/types';
import { executeReferenceKnowledgeTask, type ReferenceTransport } from './reference-knowledge-executor';
import { numbersIn } from '../experimental/knowledge-reference/text-checks';
import { mixedReferenceResult, mixedReferenceSelected, prepareMixedAuthority, type MixedAuthorityReader } from './mixed-reference-authority';
import { configuredResultProtocol, envelopeDigest, readStoredKnowledgeResult } from './configured-result-envelope';
import type { KnowledgeTask } from './knowledge-lifecycle';

const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
const service = {id:'consultation',name:'Consultation',aliases:['Visit'],active:true,price:700,currency:'SEK',durationMinutes:30};
const documents: KnowledgeSource[] = [
  {id:'parking',title:'Parking',businessId:3,type:'text',status:'ready',metadata:{},createdAt:'',updatedAt:'',content:'Parking is in the north garage. The garage entrance is on Pine Street. An archived brochure priced Consultation at 600 SEK.'},
  {id:'access',title:'Access',businessId:3,type:'text',status:'ready',metadata:{},createdAt:'',updatedAt:'',content:'The entrance has a ramp. An adult companion may wait in reception. Staff must approve entry into the treatment room. Children under 12 must be supervised in reception. After 20 minutes the visit may need rebooking.'},
];
const translations = {
  en:['How much does Consultation cost? Where can I park?','Consultation costs 700 SEK.','You can park in the north garage.'],
  sv:['Vad kostar Consultation? Var kan jag parkera?','Consultation kostar 700 SEK.','Du kan parkera i det norra garaget.'],
  de:['Was kostet Consultation? Wo kann ich parken?','Consultation kostet 700 SEK.','Sie können in der nördlichen Garage parken.'],
  es:['¿Cuánto cuesta Consultation? ¿Dónde puedo aparcar?','Consultation cuesta 700 SEK.','Puede aparcar en el garaje norte.'],
  fa:['قیمت Consultation چقدر است؟ کجا می‌توانم پارک کنم؟','برای این خدمت، مبلغی که باید بپردازید برابر با ۷۰۰ SEK است.','می‌توانید در پارکینگ شمالی پارک کنید.'],
  ar:['ما سعر Consultation؟ أين يمكنني ركن السيارة؟','تبلغ تكلفة هذه الخدمة في العيادة ٧٠٠ SEK.','يمكنك ركن سيارتك في المرآب الشمالي.'],
} as const;
const task = (language: Language, channel: KnowledgeTask['scope']['channel'], question: string = translations[language][0]): KnowledgeTask => ({
  id:'task',turnId:'turn',eventId:'event',state:'RUNNING',publicationV2:true,revision:1,sequence:1,fence:1,
  scope:{businessId:3,channel,conversationId:uuid,providerAccount:'test'},input:{question,language,history:[]},
  acceptedAt:0,expiresAt:75_000,lease:null,runAttempts:1,modelAttempts:0,maxRunAttempts:3,maxModelAttempts:4,
  checkpoint:null,result:null,resultDigest:null,
});
const reader: MixedAuthorityReader = {generation:async()=>2,services:async()=>[service],excluded:()=>false,configuredPolicy:()=>false};
function fixture(t: KnowledgeTask, opts: {
  authority?: MixedAuthorityReader; verifierAtom?: string; extraDocument?: KnowledgeSource;
  texts?: string[]; passages?: string[]; atoms?: string[]; documentaryOnly?: boolean; catalog?: readonly (typeof service)[]; omit?: readonly number[]; hideFromVerifier?: boolean; substitution?: boolean; wrongAuthority?: boolean; generation?: () => number;
  interrupted?: boolean; partial?: boolean; missingCondition?: boolean; conflict?: boolean;
} = {}) {
  const plan = opts.documentaryOnly ? { sources:[], configuredIdentities:[], regions:[] } :
    prepareMixedAuthority(t,opts.catalog ?? [service],2,opts.authority ?? reader);
  assert.ok(plan,t.input.question);
  const alternate = {...documents[0],id:'alternate',title:'Competing parking policy',content:'Parking is in the south garage.'};
  const sourceDocuments = opts.conflict ? [...documents,alternate] : opts.extraDocument ? [...documents,opts.extraDocument] : documents;
  const records = [...sourceDocuments.map(s=>({...s,revision:knowledgeSourceRevision(s)})),...plan.sources];
  const corpus = pinCorpus(3,records).corpus!;
  const texts = opts.texts ?? translations[t.input.language as Language].slice(1);
  const atoms = opts.atoms ?? plan.regions.map((text,index) => JSON.stringify([index,text,'description',[]]));
  const descriptions = [...plan.configuredIdentities,...atoms];
  const units = descriptions.map((_,i) => {
    const source = plan.sources[i]?.id ?? sourceDocuments.find(d=>opts.passages?.[i] && d.content.includes(opts.passages[i]))?.id ?? (t.input.question.includes('park') || texts[i]?.includes('garage') ||
      translations[t.input.language as Language][0] === t.input.question ? 'parking' : 'access');
    const chosen = opts.wrongAuthority && i===0 ? 'parking' : source;
    return {id:'u'+i,text:texts[i],modality:'descriptive' as const,conditions:[],citations:[],
      evidence:[corpus.evidence.passages.find(p=>p.sourceId===chosen &&
        p.text.includes(opts.wrongAuthority && i===0 ? '600 SEK' : opts.passages?.[i] ?? (chosen==='access' ? 'ramp' : '')))!.ref],addresses:['a'+i]};
  });
  const obligations = descriptions.map((description,i)=>({id:'a'+i,description,
    status: opts.partial && i===units.length-1 ? 'not_in_sources' as const : 'answered' as const}));
  const omitted = new Set(opts.omit ?? (opts.partial ? [units.length-1] : []));
  const answer: AnswerOutput = {language:t.input.language as Language,draft:'',obligations:obligations.filter((_, i) => !opts.omit || !omitted.has(i)),
    units:units.filter((_, i) => !omitted.has(i))};
  const trace: string[] = [], sizes: number[] = [];
  const diagnostics: Readonly<Record<string,unknown>>[] = [];
  const provider = scriptedProvider({answer,verifier:approvingVerifier(s=>descriptions.map((description,i)=>({
    id:'v'+i, description:i === plan.sources.length && opts.verifierAtom ? opts.verifierAtom : opts.substitution && i===0 ? descriptions[0].replace('price','duration') : description,
    kind:'information' as const,availableInSources:!(opts.partial && i===units.length-1),
    sourcesConflict:!!opts.conflict && i===units.length-1,
    conflictingQuotes:opts.conflict && i===units.length-1 ? [
      {sourceId:'parking',quote:'Parking is in the north garage.'},{sourceId:'alternate',quote:alternate.content},
    ] : [],
    status: omitted.has(i) ? 'not_addressed' as const :
      opts.missingCondition && i===units.length-1 ? 'incomplete' as const : 'complete' as const,
    missingInformation:opts.missingCondition && i===units.length-1 ? ['Applicable condition was omitted.'] : [],
    coveredByUnits:s.filter(u=>u.id==='u'+i).map(u=>u.id),
  })).filter((_,i)=>!opts.hideFromVerifier || !omitted.has(i)))});
  const transport: ReferenceTransport = async (value,signal,_project,deadline) => {
    if (opts.interrupted) throw new DOMException('synthetic timeout','AbortError');
    const body = value as {input:ProviderRequest['input']; instructions:string; text:{format:{name:ProviderRequest['schemaName'];schema:ProviderRequest['schema']}};
      max_output_tokens:number};
    const role = body.text.format.name.includes('answer') ? 'answer' : 'verifier';
    sizes.push(Buffer.byteLength(JSON.stringify(value)));
    assert.equal(body.instructions.includes('Mixed-source authority contract'),!opts.documentaryOnly);
    assert.ok(body.input.includes(JSON.stringify(t.input.question)));
    assert.ok(body.input.includes(documents[0].content.slice(0,28)) && body.input.includes(documents[1].content.slice(0,22)));
    assert.equal(body.max_output_tokens,2048);
    assert.equal(deadline,20000);
    trace.push('dispatch:'+role);
    const response = await provider({role,signal,input:body.input,instructions:body.instructions,
      schemaName:body.text.format.name,schema:body.text.format.schema,maxOutputTokens:body.max_output_tokens});
    return {status:200,json:{id:'resp_'+sizes.length,status:'completed',model:'gpt-6.1-sol',output:[{content:[{type:'output_text',text:response.text}]}],
      usage:{input_tokens:300,output_tokens:100,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}}}};
  };
  const owner = {id:'owner',approvalReference:'approval',providerProjectId:'proj_fixture',businessIds:[3],
    maximumRequestNanoUsd:250_000_000,maximumTurnNanoUsd:600_000_000,
    reserve:async (q: {stage:string; reservationKey:string; maximumNanoUsd:number}) => {
      trace.push('reserve:'+q.stage);return {id:q.stage,reservationKey:q.reservationKey,maximumNanoUsd:q.maximumNanoUsd};
    },settle:async (id:string)=>{trace.push('settle:'+id);},retainUnknown:async()=>{trace.push('unknown');}};
  const run = (enabled = true, remaining = 60000) => executeReferenceKnowledgeTask(t,
    {signal:new AbortController().signal,expiresAt:75000,deadlineAt:remaining,reserveModelAttempt:async()=>{trace.push('attempt');},
      checkpoint:async()=>{}},async()=>true,{listSources:async()=>sourceDocuments,owner:()=>owner,transport,remainingMs:()=>remaining,now:()=>0,
        configuredPolicyAuthority:()=>!opts.documentaryOnly,diagnostic:event=>{diagnostics.push(event);},...(enabled ? {mixedAuthority:{...(opts.authority ?? reader),services:async()=>opts.catalog ?? [service],generation:async()=>opts.generation?.() ?? 2}} : {})});
  return {run,trace,sizes,plan,diagnostics};
}
const channels = ['telegram','whatsapp','instagram','messenger'] as const;
for (const language of Object.keys(translations) as Language[]) {
  for (const channel of channels) test(`scripted full corpus mixed authority ${language}/${channel}`,async()=>{
    const f = fixture(task(language,channel));
    assert.deepEqual(await f.run(false),{admitted:false,refusal:'CONFIGURED_POLICY_AUTHORITY'});
    assert.deepEqual(f.trace,[]);
    const r=await f.run();
    assert.ok(r.admitted && r.result?.protocol===configuredResultProtocol,JSON.stringify({r,trace:f.trace, stages:f.diagnostics.filter(d=>d.stage==='result')}));
    assert.equal(r.result.sources.length,2);
    assert.equal(r.result.coverage.length,2);
    assert.equal(r.result.completeRequiredFacts,true);
    assert.equal(envelopeDigest(readStoredKnowledgeResult(r.result)),envelopeDigest(r.result));
    assert.deepEqual(f.trace,['attempt','reserve:extraction','dispatch:answer','settle:extraction',
      'attempt','reserve:verification','dispatch:verifier','settle:verification']);
    assert.ok(Math.max(...f.sizes)<16_000);
  });
}

test('duration plus accessibility, two configured attributes and contextual language switching select the same record',async()=>{
  for (const question of ['How long does Consultation last? Is the studio wheelchair accessible?',
    'What are the price and duration of Consultation? Can I bring an adult companion?',
    'How much does Consultation cost? What happens if I arrive 20 minutes late?']) {
    assert.ok(prepareMixedAuthority(task('en','telegram',question),[service],2,reader),question);
  }
  assert.equal(prepareMixedAuthority(task('en','telegram','How much does Visit cost? Where can I park?'),[service],2,reader)?.facts[0].serviceId,service.id);
  const en = task('en','telegram','How long does it last? Is the studio wheelchair accessible?');
  const context = {...en,input:{...en.input,history:[{role:'user' as const,content:'Vad kostar Consultation?'}],
    interpretation:'How long does a different service last?'}};
  assert.equal(prepareMixedAuthority(context,[service],2,reader)?.facts[0].attribute,'duration');
  assert.equal(prepareMixedAuthority(en,[service],2,reader),null);
  for (const rows of [[{...service,active:false}],[{...service,id:undefined}],
    [{...service,currency:undefined}],[service,{...service,id:'competing'}],[{...service,businessId:99}]]) {
    assert.equal(prepareMixedAuthority(task('en','telegram'),rows,2,reader),null);
  }
  const booking = task('en','telegram','How much does Consultation cost? Where can I park? Cancel my appointment.');
  assert.equal(prepareMixedAuthority(booking,[service],2,reader),null);
});

test('owner gate excludes default, malformed, tenant, channel, and conversation mismatches',t=>{
  configureCanonicalMessageSpend(3);
  t.after(()=>configureCanonicalMessageSpend(null));
  const turn = {...task('en','telegram'),acceptedAt:Date.now()};
  const scope = '3:telegram:'+uuid;
  assert.equal(mixedReferenceSelected(turn,scope),true);
  for (const wrong of [undefined,scope+',',scope.replace('telegram','instagram'),scope.replace('3:','4:'),scope.replace('0f8f','1f8f')]) {
    assert.equal(mixedReferenceSelected(turn,wrong),false);
  }
});

test('equal-count substitutions, wrong authority, provider timeout and changed generations withhold the draft',async()=>{
  for (const opts of [{substitution:true},{wrongAuthority:true,texts:['Consultation costs 600 SEK.','You can park in the north garage.']},{interrupted:true}]) {
    const f=fixture(task('en','telegram'),opts);
    const r=await f.run();
    assert.ok(r.admitted && r.result===null,JSON.stringify({r, trace:f.trace}));
    if (opts.interrupted) assert.deepEqual(f.trace,['attempt','reserve:extraction','unknown']);
  }
  let reads=0;
  const changed=fixture(task('en','telegram'),{generation:()=>++reads===1?2:3});
  assert.equal((await changed.run()).admitted,false);
  assert.equal(changed.trace.length,0);
  const stale=fixture(task('en','telegram'),{generation:()=>++reads<8?2:3});
  const r=await stale.run();
  assert.ok(r.admitted && r.result===null);
  const short=fixture(task('en','telegram'));
  assert.deepEqual(await short.run(true,20_000),{admitted:false,refusal:'INSUFFICIENT_TIME'});
  assert.equal(short.trace.length,0);
});

test('verified partial preserves a verified configured fact and clearly discloses a withheld documentary obligation',async()=>{
  for (const opts of [{partial:true},{missingCondition:true},{conflict:true}]) {
    const f=fixture(task('en','telegram'),opts);
    const r=await f.run();
    assert.ok(r.admitted && r.result?.protocol===configuredResultProtocol,JSON.stringify({r,trace:f.trace, stages:f.diagnostics.filter(d=>d.stage==='result')}));
    assert.equal(r.result.completeRequiredFacts,false);
    assert.match(r.result.text,/700 SEK/);
    assert.doesNotMatch(r.result.text,/north garage/);
    assert.equal(r.result.coverage.filter(c=>c.state==='unresolved').length,1);
  }
});

test('mixed producer verifies duration, price, companion, accessibility and lateness against the full corpus',async()=>{
  for (const [question,texts,passages] of [
    ['How long does Consultation last? Is the studio wheelchair accessible?',
      ['Consultation lasts 30 minutes.','The entrance has a ramp.'],['30 minutes','ramp']],
    ['What are the price and duration of Consultation? Can I bring an adult companion?',
      ['Consultation costs 700 SEK.','Consultation lasts 30 minutes.','An adult companion may wait in reception.'],
      ['700 SEK','30 minutes','adult companion']],
    ['How much does Consultation cost? What happens if I arrive 20 minutes late?',
      ['Consultation costs 700 SEK.','After 20 minutes the visit may need rebooking.'],['700 SEK','20 minutes']],
    ['How much does Consultation cost? Where can I park? Is the studio wheelchair accessible?',
      ['Consultation costs 700 SEK.','You can park in the north garage.','The entrance has a ramp.'],['700 SEK','north garage','ramp']],
  ] as const) {
    const f=fixture(task('en','telegram',question),{texts:[...texts],passages:[...passages]});
    const r=await f.run();
    assert.ok(r.admitted && r.result?.protocol===configuredResultProtocol,JSON.stringify({r,trace:f.trace}));
    assert.equal(r.result.completeRequiredFacts,true);
    assert.ok(texts.every(text=>r.result?.text.includes(text)));
  }
});

test('local cost of mixed preparation and two scripted requests',async t=>{
  const turn=task('en','telegram');
  const f=fixture(turn);
  const memoryBefore=process.memoryUsage().rss;
  const cpuBefore=process.cpuUsage();
  const start=performance.now();
  for(let i=0;i<1000;i++) assert.ok(prepareMixedAuthority(turn,[service],2,reader));
  const cpu=process.cpuUsage(cpuBefore);
  const localMs=performance.now()-start;
  await f.run();
  t.diagnostic(JSON.stringify({iterations:1000,localMs,cpuMs:(cpu.user+cpu.system)/1000,rssBefore:memoryBefore,
    rssAfter:process.memoryUsage().rss,maxRssKiB:process.resourceUsage().maxRSS,estimatedAdditionalBytes:f.diagnostics.find(d=>d.phase==='mixed_sources')?.additionalBytes,extractionBytes:f.sizes[0],verificationBytes:f.sizes[1]}));
});

const reklam = {...service,id:'reklam',name:'Reklam',price:1200,durationMinutes:60};
const incidentQuestion = 'How much does Reklam cost? Where can I park and can I bring an adult companion?';
const parking = 'You can park in the north garage.';
const reception = 'An adult companion may wait in reception.';
const incidentTexts = ['Reklam costs 1200 SEK.',parking,reception];
const incidentPassages = ['1200 SEK','north garage','adult companion'];
const atom = (region:number, anchor:string, attribute:string, qualifiers:readonly string[] = []) => JSON.stringify([region,anchor,attribute,qualifiers]);
const incidentAtoms = [atom(0,'Where can I park','location'),atom(1,'can I bring an adult companion?','permission')];

test('exact Reklam request requires parking and adult-companion atoms before claiming complete',async()=>{
  for (const omit of [undefined,[0],[1],[2],[1,2]] as const) {
    const f=fixture(task('en','telegram',incidentQuestion),{catalog:[reklam],atoms:incidentAtoms,texts:incidentTexts,passages:incidentPassages,omit});
    const r=await f.run();
    assert.ok(r.admitted && r.result?.protocol===configuredResultProtocol,JSON.stringify({r,trace:f.trace}));
    assert.equal(r.result.coverage.length,3);
    assert.equal(r.result.completeRequiredFacts,omit===undefined);
    assert.equal(r.result.coverage.filter(c=>c.state==='unresolved').length,omit?.length ?? 0);
    for (const [i,text] of incidentTexts.entries()) assert.equal(r.result.text.includes(text),!omit?.some(missing=>missing===i));
    assert.deepEqual(f.trace,['attempt','reserve:extraction','dispatch:answer','settle:extraction',
      'attempt','reserve:verification','dispatch:verifier','settle:verification']);
  }
});

test('both stages agreeing on a concealment cannot satisfy the original request coverage',async()=>{
  const texts = incidentTexts.slice(0,2), passages = incidentPassages.slice(0,2);
  const variants = [
    {question:incidentQuestion,atoms:[atom(0,'Where can I park and can I bring an adult companion?','location')]},
    {question:incidentQuestion,atoms:[atom(0,'Where can I park','location')]},
    {question:incidentQuestion,atoms:[atom(1,'can I bring an adult companion?','permission')]},
    {question:'How much does Reklam cost where can I park can I bring an adult companion',
      atoms:[atom(0,'where can I park can I bring an adult companion','location')]},
  ];
  for (const {question,atoms} of variants) {
    const f=fixture(task('en','telegram',question),{catalog:[reklam],atoms,texts,passages});
    const r=await f.run();
    assert.ok(r.admitted && r.result===null,question);
  }
  const bothOmitted=fixture(task('en','telegram',incidentQuestion),{catalog:[reklam],atoms:incidentAtoms,
    texts:incidentTexts,passages:incidentPassages,omit:[1,2],hideFromVerifier:true});
  const r=await bothOmitted.run();
  assert.ok(r.admitted && r.result===null);
});

test('semantic anchors separate two documentary needs without punctuation or a conjunction',async()=>{
  const question='How much does Reklam cost where can I park can I bring an adult companion';
  const f=fixture(task('en','telegram',question),{catalog:[reklam],atoms:[
    atom(0,'where can I park','location'),atom(0,'can I bring an adult companion','permission')],
    texts:incidentTexts,passages:incidentPassages});
  const r=await f.run();
  assert.ok(r.admitted && r.result?.protocol===configuredResultProtocol);
  assert.equal(r.result.completeRequiredFacts,true);
  assert.equal(r.result.coverage.length,3);
});

test('unseen conditional holdout keeps the request condition and refuses an invented qualifier',async()=>{
  const question='How much does Reklam cost? If my adult companion only waits in reception, can they come with me?';
  const q='If my adult companion only waits in reception, can they come with me?';
  const texts=[incidentTexts[0],'An adult companion may wait in reception.'];
  for (const literal of ['only waits in reception','except on Monday']) {
    const f=fixture(task('en','messenger',question),{catalog:[reklam],atoms:[atom(0,q,'permission',[literal])],
      texts,passages:['1200 SEK','adult companion']});
    const r=await f.run();
    assert.ok(r.admitted);
    assert.equal(r.result?.completeRequiredFacts===true,literal==='only waits in reception');
  }
});

const advanced: Record<Language,{questions:string[]; claims:string[]}> = {
  en:{questions:['Is there a ramp for my wheelchair?','Where can I park?','Must a child under 12 be supervised?','Can my adult companion wait in reception?','What if I arrive 20 minutes late?'],
    claims:['The entrance has a ramp.','You can park in the north garage.','Children under 12 must be supervised in reception.','An adult companion may wait in reception.','After 20 minutes the visit may need rebooking.']},
  sv:{questions:['Finns det en ramp för min rullstol?','Var kan jag parkera?','Måste barn under 12 år ha tillsyn?','Får en vuxen följeslagare vänta i receptionen?','Vad händer om jag är 20 minuter sen?'],
    claims:['Det finns en ramp vid entrén.','Du kan parkera i det norra garaget.','Barn under 12 år måste ha tillsyn i receptionen.','En vuxen följeslagare får vänta i receptionen.','Efter 20 minuter kan besöket behöva bokas om.']},
  de:{questions:['Gibt es eine Rampe für meinen Rollstuhl?','Wo kann ich parken?','Müssen Kinder unter 12 Jahren beaufsichtigt werden?','Darf eine erwachsene Begleitperson am Empfang warten?','Was gilt, wenn ich 20 Minuten zu spät komme?'],
    claims:['Am Eingang gibt es eine Rampe.','Sie können in der nördlichen Garage parken.','Kinder unter 12 Jahren müssen am Empfang beaufsichtigt werden.','Eine erwachsene Begleitperson darf am Empfang warten.','Nach 20 Minuten muss der Besuch möglicherweise neu gebucht werden.']},
  es:{questions:['¿Hay una rampa para mi silla de ruedas?','¿Dónde puedo aparcar?','¿Hay que supervisar a los menores de 12 años?','¿Puede mi acompañante adulto esperar en recepción?','¿Qué pasa si llego 20 minutos tarde?'],
    claims:['La entrada tiene una rampa.','Puede aparcar en el garaje norte.','Los menores de 12 años deben estar supervisados en recepción.','Un acompañante adulto puede esperar en recepción.','Tras 20 minutos, puede ser necesario volver a reservar la visita.']},
  fa:{questions:['برای ویلچر من رمپ هست؟','کجا می‌توانم پارک کنم؟','آیا بچه‌های زیر ۱۲ سال باید تحت نظارت باشند؟','آیا همراه بزرگسال می‌تواند در پذیرش منتظر بماند؟','اگر ۲۰ دقیقه دیر برسم چه می‌شود؟'],
    claims:['ورودی ساختمان یک رمپ برای ویلچر دارد.','می‌توانید در پارکینگ شمالی پارک کنید.','بچه‌های زیر ۱۲ سال باید در پذیرش تحت نظارت باشند.','همراه بزرگسال می‌تواند در پذیرش منتظر بماند.','پس از ۲۰ دقیقه ممکن است لازم باشد برای مراجعه دوباره وقت بگیرید.']},
  ar:{questions:['هل يوجد منحدر لكرسيي المتحرك؟','أين يمكنني ركن السيارة؟','هل يجب الإشراف على الأطفال دون ١٢ عاما؟','هل يمكن لمن يرافقني من الكبار الانتظار في الاستقبال؟','ماذا يحدث إذا تأخرت ٢٠ دقيقة؟'],
    claims:['يوجد منحدر عند المدخل للكرسي المتحرك.','يمكنك ركن سيارتك في المرآب الشمالي.','يجب الإشراف على الأطفال دون ١٢ عاما في الاستقبال.','يمكن للمرافق البالغ الانتظار في الاستقبال.','قد يلزم الحجز مجددا للزيارة بعد مرور ٢٠ دقيقة.']},
};
const advancedAttributes=['availability','location','requirement','permission','consequence'];
const advancedPassages=['ramp','north garage','Children under 12','adult companion','20 minutes'];
for (const language of Object.keys(advanced) as Language[]) {
  test(`independently labeled advanced five-need mixed holdout ${language}`,async()=>{
    const [price] = translations[language][0].split(/(?<=[?؟])\s+/u);
    const v=advanced[language];
    const question=[price,...v.questions].join(' ');
    const atoms=v.questions.map((anchor,i)=>atom(i,anchor,advancedAttributes[i]));
    for (const omit of [undefined,[3],[5]] as const) {
      const f=fixture(task(language,'telegram',question),{atoms,omit,
        texts:[translations[language][1],...v.claims],passages:['700 SEK',...advancedPassages]});
      const r=await f.run();
      assert.ok(r.admitted && r.result?.protocol===configuredResultProtocol,JSON.stringify({r,trace:f.trace}));
      assert.equal(r.result.coverage.length,6);
      assert.equal(r.result.completeRequiredFacts,omit===undefined);
      assert.equal(r.result.coverage.filter(c=>c.state==='unresolved').length,omit?.length ?? 0);
    }
  });
}

test('reception and room access stay independent, including a contextual language switch',async()=>{
  const question='How long does it last? Can my adult companion wait in reception and can they enter the treatment room?';
  const base=task('en','whatsapp',question);
  const contextual={...base,input:{...base.input,history:[{role:'user' as const,content:'Berätta om Consultation.'}]}};
  const f=fixture(contextual,{atoms:[atom(0,'Can my adult companion wait in reception','permission'),atom(1,'can they enter the treatment room?','permission')],
    texts:['Consultation lasts 30 minutes.',reception,'Staff must approve entry into the treatment room.'],
    passages:['30 minutes','adult companion','approve entry']});
  const r=await f.run();
  assert.ok(r.admitted && r.result?.protocol===configuredResultProtocol);
  assert.equal(r.result.completeRequiredFacts,true);
  assert.equal(r.result.coverage.length,3);
  assert.match(r.result.text,/Staff must approve/);
});

test('the original Persian personalized question stays on the documentary Reference path',async()=>{
  const exact='من با ویلچر میام، یه بچه ۹ ساله و یه همراه بزرگسال هم دارم. احتمالاً ۲۰ دقیقه دیر می‌رسم. با ماشین هم میام. با توجه به شرایط من، پیشنهاد می‌کنی چطوری برای مراجعه برنامه‌ریزی کنم؟';
  const t=task('fa','telegram',exact);
  assert.equal(prepareMixedAuthority(t,[service],2,reader),null);
  assert.equal(t.input.question,exact);
  const f=fixture(t,{documentaryOnly:true,texts:advanced.fa.claims,passages:advancedPassages,atoms:advancedAttributes});
  const result=await f.run();
  assert.ok(result.admitted && result.result?.protocol==='evidence-first-v2');
  assert.equal(result.result.completeRequiredFacts,true);
  assert.ok(advanced.fa.claims.every(claim=>result.result?.text.includes(claim)));

});

test('overlapping duplicate locators and fabricated request text cannot supply completeness',async()=>{
  for (const atoms of [
    [atom(0,'Where can I park','location'),atom(0,'can I park','location'),incidentAtoms[1]],
    [atom(0,'Where can I park','location'),atom(1,'can I enter the treatment room?','permission')],
  ]) {
    const texts=atoms.length===3?[incidentTexts[0],parking,parking,reception]:incidentTexts;
    const passages=atoms.length===3?['1200 SEK','north garage','north garage','adult companion']:incidentPassages;
    const f=fixture(task('en','instagram',incidentQuestion),{catalog:[reklam],atoms,texts,passages});
    const result=await f.run();
    assert.ok(result.admitted && result.result===null);
  }
});

test('same-topic questions without punctuation require separate locators',async()=>{
  const question='How much does Reklam cost where can I park where is the parking entrance';
  const individual = [atom(0,'where can I park','location'),atom(0,'where is the parking entrance','location')];
  const grouped = [atom(0,'where can I park where is the parking entrance','location')];
  for (const atoms of [individual,grouped]) {
    const f=fixture(task('en','telegram',question),{catalog:[reklam],atoms,
      texts:['Reklam costs 1200 SEK.',parking,'The garage entrance is on Pine Street.'].slice(0,atoms.length+1),
      passages:['1200 SEK','north garage','Pine Street'].slice(0,atoms.length+1)});
    const result=await f.run();
    assert.ok(result.admitted);
    assert.equal(result.result?.completeRequiredFacts===true,atoms===individual);
  }
});

test('nested condition and exception stay bound to the independently verified permission',async()=>{
  const scope='If my adult companion waits in reception unless staff approve room access, may they join me?';
  const t=task('en','telegram','How much does Reklam cost? '+scope);
  const witness=atom(0,scope,'permission',['waits in reception','unless staff approve room access']);
  const f=fixture(t,{catalog:[reklam],atoms:[witness],
    texts:['Reklam costs 1200 SEK.','Staff must approve entry into the treatment room.'],
    passages:['1200 SEK','approve entry']});
  const result=await f.run();
  assert.ok(result.admitted && result.result?.protocol===configuredResultProtocol);
  assert.equal(result.result.completeRequiredFacts,true);
  const row=JSON.parse(result.result.coverage[1].identity);
  assert.deepEqual(row[3],['unless staff approve room access','waits in reception']);
});

const coverageQuestion = 'hi,How much does a Video Consultation cost, how long does it take, and which entrance should I use when I arrive?';
const incidentRegion = coverageQuestion.slice(67);
const catalog = [{ ...service, name:'Video Consultation', price:300, durationMinutes:60 }];
const attributes = ['price','duration'] as const;
const requirements = [{kind:'price',start:0,end:43},{kind:'duration',start:44,end:66},{kind:'documentary',start:67,end:113}] as const;
const original = task('en','telegram',coverageQuestion);
const incidentTask: KnowledgeTask = { ...original, input:{...original.input,semantic:{
  v:1,serviceId:service.id,anchor:catalog[0].name,anchorSource:'question',attributes,otherNeeds:true,
  catalogRevision:'synthetic',seal:'synthetic',requirements,
}} };
// Inject only the host binding for this post-verification test. No real credentials or tenant data.
const authority: MixedAuthorityReader = { ...reader, requirePartition:true, configuredRequest:()=>({
  serviceId:service.id,serviceName:catalog[0].name,attributes,otherNeeds:true,requirements,
}) };
const locator = (text:string, attribute='location') => JSON.stringify([0,text,attribute,[]]);
for (const [label, answer, review, rejection] of [
  ['complete',incidentRegion,incidentRegion,undefined],
  ['connector omitted twice',incidentRegion.slice(4),incidentRegion.slice(4),'ANSWERER_ANCHOR_MISMATCH'],
  ['answer punctuation lost',incidentRegion.slice(0,-1),incidentRegion,'ANSWERER_ANCHOR_MISMATCH'],
  ['verifier punctuation lost',incidentRegion,incidentRegion.slice(0,-1),'VERIFIER_ANCHOR_MISMATCH'],
  ['different attribute',incidentRegion,incidentRegion,'OBLIGATION_IDENTITY_MISMATCH'],
] as const) test('mixed review after complete draft — '+label,async()=>{
  const f=fixture(incidentTask,{catalog,authority,
    extraDocument:{...documents[1],id:'gate',content:'Use the gate marked Aurora 7.'},atoms:[locator(answer)],
    verifierAtom:locator(review,label==='different attribute'?'description':'location'),
    texts:['Video Consultation costs 300 SEK.','It lasts 60 minutes.','Use the gate marked Aurora 7.'],
    passages:['price','duration','Aurora 7']});
  const r=await f.run();
  const summary=f.diagnostics.find(d=>d.stage==='summary')!;
  assert.equal(summary.publication,'complete_draft');
  assert.equal(summary.candidate,'confirmed');
  assert.ok(r.admitted);
  assert.equal(r.result?.protocol ?? null,rejection ? null : configuredResultProtocol);
  assert.deepEqual(f.diagnostics.filter(d=>d.stage==='publication'),[
    {turnId:incidentTask.turnId,stage:'publication',...(rejection ?
      {outcome:'mixed_coverage_refused',coverageRejection:rejection} : {outcome:'mixed_verified',coverage:'complete'})},
  ]);
});

test('first mixed refusal is content-free even when the observer throws',()=>{
  const plan=prepareMixedAuthority(incidentTask,catalog,2,authority)!;
  const docs=documents.map(d=>({id:d.id,revision:knowledgeSourceRevision(d)}));
  const descriptions=[...plan.configuredIdentities,locator(incidentRegion)];
  const base={
    answerWire:{obligations:descriptions.map((description,i)=>({id:'a'+i,description}))},
    answer:{units:descriptions.map((_,i)=>({id:'u'+i,text:['300 SEK','60 minutes','Ramp'][i],addresses:['a'+i],
      citations:[{sourceId:plan.sources[i]?.id ?? docs[1].id,revision:plan.sources[i]?.revision ?? docs[1].revision}]}))},
    verifier:{obligations:descriptions.map((description,i)=>({id:'v'+i,description,coveredByUnits:['k'+i],
      status:'complete',availableInSources:true,sourcesConflict:false,missingInformation:[] as string[]}))},
    manifest:{entries:descriptions.map((_,i)=>({key:'k'+i,unitId:'u'+i}))},
  };
  const draft={publication:'complete_draft',publishedUnitIds:['u0','u1','u2'],limitationObligationIds:[],text:'300 SEK, 60 minutes, ramp.'};
  const cases: [string, (e:typeof base,d:typeof draft)=>void][]=[
    ['NUMERICAL_VALIDATION_FAILED',e=>{ e.answer.units[0].text='301 SEK'; }],
    ['CURRENCY_MISMATCH',e=>{ e.answer.units[0].text='300 USD'; }],
    ['CONFIGURED_CITATION_AUTHORITY',e=>{ e.answer.units[0].citations[0].sourceId=docs[0].id; }],
    ['DOCUMENTARY_CITATION_AUTHORITY',e=>{ e.answer.units[2].citations[0].sourceId=plan.sources[0].id; }],
    ['DOCUMENTARY_CITATION_REVISION',e=>{ e.answer.units[2].citations[0].revision='stale'; }],
    ['INFORMATION_MISSING',e=>{ e.verifier.obligations[2].missingInformation.push('condition'); }],
    ['VERIFIER_MATERIAL_UNCOVERED',e=>{ e.verifier.obligations.pop(); }],
    ['CANDIDATE_ENVELOPE_REJECTED',(_,d)=>{ d.text=''; }],
  ];
  for (const [expected,change] of cases) {
    const e=structuredClone(base),d=structuredClone(draft),seen:string[]=[];
    change(e,d);
    assert.equal(mixedReferenceResult(incidentTask,plan,docs,d as unknown as ReferenceResult,
      e as unknown as ReferenceResult['evidence'],(text,value,exact)=>{
        const numbers=numbersIn(text,['en']);
        return numbers.has(value) && (!exact || numbers.size===1);
      },
      reason=>{seen.push(reason); throw Error('diagnostic unavailable');}),null);
    assert.deepEqual(seen,[expected]);
  }
});

for (const [language,region,short] of [
  ['en','which entrance if I arrive after 8?','which entrance'],
  ['sv','vilken ingång om jag kommer efter 8?','vilken ingång'],
  ['de','welcher Eingang nach 8 Uhr?','welcher Eingang'],
  ['es','¿qué entrada si llego después de las 8?','¿qué entrada'],
  ['fa','اگر بعد از ۸ برسم از کدام ورودی بروم؟','از کدام ورودی بروم؟'],
  ['ar','أي مدخل إذا وصلت بعد ٨؟','أي مدخل'],
] as const) test('omitted arrival condition — '+language,()=>{
  const question=coverageQuestion.slice(0,67)+region;
  const plan=prepareMixedAuthority(incidentTask,catalog,2,authority)!;
  const reasons:string[]=[];
  const e={answerWire:{obligations:[{id:'a',description:locator(short)}]},answer:{},verifier:{obligations:[]},manifest:{}};
  assert.equal(mixedReferenceResult(task(language,'telegram',question),{...plan,regions:[region]},
    [],{publication:'complete_draft'} as ReferenceResult,e as unknown as ReferenceResult['evidence'],
    ()=>true,reason=>reasons.push(reason)),null);
  assert.deepEqual(reasons,['ANSWERER_ANCHOR_MISMATCH']);
});
