import assert from 'node:assert/strict';
import test from 'node:test';
import { bindConfiguredSemantic, sealConfiguredSemantic, validateConfiguredSemantic } from './configured-service-semantics';
import { bindRequirementQuotes, bindRequirementRanges, questionSegments } from './mixed-requirement-partition';

const question = 'Which gate should I use? What does Online Visit cost and how long does it take?';
const quotes = [
  { kind: 'documentary', quote: 'Which gate should I use?' },
  { kind: 'price', quote: 'What does Online Visit cost' },
  { kind: 'duration', quote: 'and how long does it take?' },
];
const attributes = ['price', 'duration'] as const;

test('offsets partition the original request in order, preserving every word', () => {
  const valid = bindRequirementQuotes(question, quotes, attributes);
  assert.deepEqual(valid?.map(row => question.slice(row.start, row.end)), quotes.map(row => row.quote));
  assert.equal(bindRequirementQuotes(question, quotes.slice(1), attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[1], quotes[0], quotes[2]], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [...quotes, quotes[2]], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[0], { ...quotes[1], quote: 'What does Online Visit' }, quotes[2]], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[0], quotes[1], { ...quotes[2], kind: 'documentary' }], attributes), undefined);
  assert.equal(bindRequirementQuotes(question, [quotes[0], quotes[1], { ...quotes[2], quote: 'how long does it take?' }], attributes), undefined);
});

test('one current alias is sealed to one event, and a competing service stays ambiguous', () => {
  const service = { id: 'consultation', name: 'Video Consultation', aliases: ['Online Visit'], active: true,
    price: 312.5, currency: 'EUR', durationMinutes: 45 };
  const proposal = { serviceMention: 'Online Visit', otherNeeds: true, attributes,
    requirements: bindRequirementQuotes(question, quotes, attributes) };
  const input = { question, language: 'en', history: [] };
  const identity = { businessId: 77, channel: 'telegram', account: 'synthetic', conversationId: 'offline', eventId: 'one' };
  const bound = bindConfiguredSemantic(input, proposal, 77, [service]);
  assert.ok(bound.ok);
  const sealed = sealConfiguredSemantic('offline secret', identity, input, bound.contract);
  assert.deepEqual(validateConfiguredSemantic('offline secret', identity, input, sealed, [service]), {
    ok: true, request: { serviceId: service.id, serviceName: service.name, otherNeeds: true, attributes, requirements: proposal.requirements },
  });
  assert.deepEqual(validateConfiguredSemantic('offline secret', { ...identity, eventId: 'two' }, input, sealed, [service]),
    { ok: false, reason: 'SEAL' });
  assert.deepEqual(validateConfiguredSemantic('offline secret', identity, input, { ...sealed, requirements: [...sealed.requirements!].reverse() }, [service]),
    { ok: false, reason: 'SEAL' });
  assert.deepEqual(validateConfiguredSemantic('offline secret', identity, input, sealed, [{ ...service, price: 315 }]),
    { ok: false, reason: 'STALE_CATALOG' });
  assert.deepEqual(bindConfiguredSemantic(input, proposal, 77, [service, { ...service, id: 'other', name: 'Another Consultation' }]),
    { ok: false, reason: 'AMBIGUOUS_SERVICE' });
});

const range = (kind:string, firstSegment:number, lastSegment:number) => ({kind,firstSegment,lastSegment});
const incident = 'hi,How much does a Video Consultation cost, how long does it take, and which entrance should I use when I arrive?';
const price = range('price',0,7), duration = range('duration',8,12), gate = range('documentary',13,21);
const indexed = [price,duration,gate];

test('indexed-v1 incident spans match the original sealed offset convention',()=>{
  const spans = bindRequirementRanges(incident,indexed,attributes);
  assert.deepEqual(spans,[{kind:'price',start:0,end:43},{kind:'duration',start:44,end:66},{kind:'documentary',start:67,end:113}]);
  assert.ok(Object.isFrozen(spans) && spans?.every(Object.isFrozen));
  const service = {id:'video',name:'Video Consultation',active:true,price:300,currency:'SEK',durationMinutes:60};
  const input = {question:incident,language:'en',history:[]};
  const bound = bindConfiguredSemantic(input,{serviceMention:service.name,attributes,otherNeeds:true,requirements:spans},77,[service]);
  assert.ok(bound.ok);
  const identity = {businessId:77,channel:'telegram',account:'synthetic',conversationId:'offline',eventId:'one'};
  const sealed = sealConfiguredSemantic('offline secret',identity,input,bound.contract);
  assert.ok(validateConfiguredSemantic('offline secret',identity,input,sealed,[service]).ok);
  for (const other of [{...identity,businessId:78},{...identity,channel:'whatsapp'},{...identity,eventId:'two'}])
    assert.equal(validateConfiguredSemantic('offline secret',other,input,sealed,[service]).ok,false);
  assert.equal(validateConfiguredSemantic('offline secret',identity,{...input,question:incident.replace('when','unless')},sealed,[service]).ok,false);
});

for (const [language,first,second,third] of [
  ['en','Hi! Which gate if I do not arrive by 8:00?','How long does Video Consultation take','and what does it cost in SEK?'],
  ['sv','Hej! Vilken ingång om jag inte kommer före 8?','Hur lång är Video Consultation','och vad kostar den?'],
  ['de','Hallo! Welcher Eingang, wenn ich nicht vor 8 komme?','Wie lange dauert Video Consultation','und was kostet sie?'],
  ['es','¡Hola! ¿Qué entrada si no llego antes de las 8?','¿Cuánto dura Video Consultation','y cuánto cuesta?'],
  ['fa','سلام، اگر قبل از ۸ نرسم، از کدام ورودی بروم؟','Video Consultation چقدر طول می‌کشد','و قیمت آن چقدر است؟'],
  ['ar','مرحبًا، أي مدخل إذا لم أصل قبل ٨؟','كم تستغرق Video Consultation','وكم سعرها؟'],
]) test('indexed-v1 reversed authorities and conditional negation '+language,()=>{
  const parts=[first.replaceAll(' ','\u00a0'),second.replaceAll(' ','\u2003'),third];
  const q=parts.join('\t  ');
  const a=first.split(' ').length, b=a+second.split(' ').length, c=b+third.split(' ').length;
  const rows=[range('documentary',0,a-1),range('duration',a,b-1),range('price',b,c-1)];
  const spans=bindRequirementRanges(q,rows,attributes);
  assert.deepEqual(spans?.map(s=>q.slice(s.start,s.end)),parts);
  assert.equal(bindRequirementRanges(q,[{...rows[0],lastSegment:a-2},...rows.slice(1)],attributes),undefined);
  assert.equal(bindRequirementRanges(q,rows.slice(1),attributes),undefined);
});

test('indexed-v1 preserves graphemes, decimals, repeated words, alternatives and distinct documentary needs',()=>{
  const q='👋🏽 Hello! Fee 12,50 EUR? Gate A or gate B? Gate B unless closed?';
  const tokens=questionSegments(q);
  assert.ok(Object.isFrozen(tokens) && tokens.every(Object.isFrozen));
  assert.deepEqual(tokens.map(s=>s.text),['👋🏽','Hello!','Fee','12,50','EUR?','Gate','A','or','gate','B?','Gate','B','unless','closed?']);
  assert.ok(tokens.every(s=>q.slice(s.start,s.end)===s.text));
  const rows=[range('price',0,4),range('documentary',5,9),range('documentary',10,13)];
  assert.deepEqual(bindRequirementRanges(q,rows,['price'])?.map(s=>q.slice(s.start,s.end)),
    ['👋🏽 Hello! Fee 12,50 EUR?','Gate A or gate B?','Gate B unless closed?']);
  assert.equal(bindRequirementRanges(q,[...rows.slice(0,2),range('documentary',10,11)],['price']),undefined);
  assert.deepEqual(questionSegments('می‌خواهم،سلام؟你好!e\u0301').map(t=>t.text),['می‌خواهم،','سلام؟','你好!','e\u0301']);
});

test('indexed-v1 rejects unsafe, forged, duplicate, reordered, overlapping or uncovered ranges',()=>{
  for (const bad of [NaN,Infinity,-1,1.5,Number.MAX_SAFE_INTEGER+1,'0',null,false,{},[]]) {
    assert.equal(bindRequirementRanges(incident,[{...price,firstSegment:bad},duration,gate],attributes),undefined);
    assert.equal(bindRequirementRanges(incident,[price,duration,{...gate,lastSegment:bad}],attributes),undefined);
  }
  for (const wire of [undefined,null,{},[],[price],quotes,[price,price,gate],[duration,price,gate],[price,gate],
    [price,{...duration,firstSegment:7},gate],[price,{...duration,firstSegment:9},gate],[price,range('duration',12,8),gate],
    [price,duration,{...gate,lastSegment:22}],[price,duration,{...gate,lastSegment:20}],Array(9).fill(price),
    [{...price,start:0,end:43},duration,gate],[{...price,quote:'hi'},duration,gate],[price,duration,{...gate,kind:'price'}],
    [{...price,kind:'booking'},duration,gate],[price,{...duration,kind:'documentary'},gate]])
    assert.equal(bindRequirementRanges(incident,wire,attributes),undefined);
  assert.equal(bindRequirementRanges('?! cost?',[range('documentary',0,0),range('price',1,1)],['price']),undefined);
  assert.equal(bindRequirementRanges('a'.repeat(146)+' gate?',[range('price',0,0),range('documentary',1,1)],['price']),undefined);
});

test('full indexed coverage does not resolve an ambiguous antecedent',()=>{
  const q='How much does it cost and which entrance should I use?';
  const requirements=bindRequirementRanges(q,[range('price',0,4),range('documentary',5,10)],['price']);
  assert.ok(requirements);
  const services=['Video Consultation','Studio Visit'].map((name,i)=>({name,id:'row'+i,active:true,price:300,currency:'SEK'}));
  const input={question:q,language:'en',history:[{role:'user',content:'Video Consultation or Studio Visit?'}]};
  const proposal={serviceMention:services[0].name,attributes:['price'] as const,otherNeeds:true,requirements};
  assert.deepEqual(bindConfiguredSemantic(input,proposal,77,services),{ok:false,reason:'AMBIGUOUS_SERVICE'});
});
