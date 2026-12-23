import { messengerPageToken } from '../../tests/fixtures/messenger-page-token';
import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeProviderEligible } from './native-knowledge-transport';
import { preflightRejected, providerRejections, entryRejections } from './knowledge-preflight-diagnostic';
import type { NativeKnowledgeBindings } from './native-knowledge-binding';
import type { KnowledgeTask } from './knowledge-lifecycle';
const turnId='42a2c40b-3d5b-4abf-9ccb-151d031a937f';
function fixture(channel='whatsapp') {
  const binding:any={channel,account:'123',recipient:'456'};
  const connection:any={id:'connection',businessId:3,provider:channel,status:'connected',reconnectRequired:false,tokenExpiresAt:null,providerAccountId:'123',providerConnectionId:channel==='telegram'?null:'789',
    credential:{accessToken:'DO_NOT_LOG_TOKEN'},grantedScopes:['whatsapp_business_messaging','pages_messaging','instagram_business_manage_messages']};
  const data:any={app_id:'999',is_valid:true,user_id:'4567',scopes:['whatsapp_business_messaging','whatsapp_business_management'],expires_at:0,data_access_expires_at:0};
  const responses:any={debug_token:{data:channel==='messenger'?messengerPageToken('123','999'):data},waba:{id:'789',owner_business_info:{id:'5678'}},assigned_users:{data:[{id:'4567',tasks:['MANAGE']}]},phone_numbers:{data:[{id:'123'}]},phone:{id:'123',health_status:{can_send_message:'AVAILABLE'}},
    me:channel==='telegram'?{ok:true,result:{id:123,is_bot:true}}:{id:'123',user_id:'123'},
    getChat:{ok:true,result:{id:456,type:'private'}},getChatMember:{ok:true,result:{user:{id:123},status:'member'}},
    conversations:{data:[{id:'thread-synthetic',participants:{data:[{id:'123'},{id:'456'}]},can_reply:true}]}};
  let time:number|null=Date.now();let resolved:any={binding,connection};let calls=0;let expected:any;let afterRead:(path:string)=>void=()=>{};
  const bindings={resolve:async()=>resolved?structuredClone(resolved):null,eventTime:async()=>time} as unknown as NativeKnowledgeBindings;
  const task={turnId,scope:{channel},input:{question:'DO_NOT_LOG_CUSTOMER_TEXT'}} as unknown as KnowledgeTask;
  const fetcher:typeof fetch=async (url,init)=>{calls++;assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');const parsed=new URL(String(url)),path=parsed.pathname;if(path.endsWith('/789'))assert.equal(parsed.searchParams.get('fields'),'id,owner_business_info');if(path.endsWith('/assigned_users')){assert.equal(parsed.searchParams.get('business'),responses.waba.owner_business_info.id);assert.equal(parsed.searchParams.get('fields'),'id,tasks');assert.equal(parsed.searchParams.get('limit'),'100');}const key=path.endsWith('/getMe')?'me':Object.keys(responses).find(k=>path.endsWith('/'+k))||(path.endsWith('/789')?'waba':'phone');const response=new Response(JSON.stringify(responses[key]));afterRead(path);return response;};
  return {binding,connection,data,responses,bindings,task,fetcher,clear:()=>{resolved=null;},time:(n:number|null)=>{time=n;},expected:(e:any)=>{expected=e;},calls:()=>calls,afterRead:(fn:(path:string)=>void)=>{afterRead=fn;},
    run:(observer?:(r:any)=>unknown, allowLimitedWhatsAppReply = false)=>
      nativeProviderEligible(bindings,task,fetcher,new AbortController().signal,expected,observer,{allowLimitedWhatsAppReply})};
}
function messengerAppConfig(t: import('node:test').TestContext, appId: string) {
  for (const [key,value] of Object.entries({META_APP_ID:appId,META_APP_SECRET:'synthetic-messenger-app'})) {
    const old=process.env[key]; process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
}
const mutations:Record<string,(f:ReturnType<typeof fixture>)=>void>={
  BINDING_OR_CONNECTION:f=>f.clear(),CONNECTION_CHANGED:f=>f.expected({...f.connection,id:'changed'}),EVENT_TIME:f=>f.time(null),
  TELEGRAM_CONNECTION_MODE:f=>{f.connection.providerConnectionId='business';},TELEGRAM_BOT_IDENTITY:f=>{f.responses.me={};},
  TELEGRAM_PRIVATE_CHAT:f=>{f.responses.getChat.result.type='group';},TELEGRAM_MEMBERSHIP:f=>{f.responses.getChatMember.result.status='left';},
  RESPONSE_WINDOW:f=>f.time(Date.now()-86400100),WHATSAPP_CONNECTION_OR_SCOPE:f=>{f.connection.grantedScopes=[];},
  WHATSAPP_APP_CONFIGURATION:()=>{process.env.META_WHATSAPP_APP_ID='';},WHATSAPP_TOKEN_APP:f=>{f.data.app_id='different';},
  WHATSAPP_TOKEN_VALIDITY:f=>{f.data.is_valid=false;},WHATSAPP_TOKEN_SCOPE:f=>{f.data.scopes=[];},WHATSAPP_TOKEN_EXPIRY:f=>{f.data.expires_at=1;},
  WHATSAPP_GRANULAR_SCOPE:f=>{f.data.granular_scopes=[{scope:'whatsapp_business_messaging',target_ids:[]}];},
  WHATSAPP_WABA_IDENTITY:f=>{f.responses.waba.id='999';},WHATSAPP_WABA_ASSIGNMENT:f=>{f.responses.assigned_users.data=[];},
  WHATSAPP_PHONE_MEMBERSHIP:f=>{f.responses.phone_numbers.data=[];},WHATSAPP_PHONE_HEALTH_OR_WINDOW:f=>{f.responses.phone.health_status={};},
  META_SAVED_SCOPE:f=>{f.connection.grantedScopes=[];},META_IDENTITY:f=>{f.responses.debug_token={};},META_CONVERSATION_OR_WINDOW:f=>{f.responses.conversations.data=[];},
};
for(const reason of providerRejections)test(`provider rejection ${reason}: false, single bounded reason, observer cannot affect requests`,async t=>{
  const old=process.env.META_WHATSAPP_APP_ID;process.env.META_WHATSAPP_APP_ID='999';t.after(()=>{if(old===undefined)delete process.env.META_WHATSAPP_APP_ID;else process.env.META_WHATSAPP_APP_ID=old;});
  const channel=reason.startsWith('TELEGRAM')?'telegram':reason.startsWith('META_')?'messenger':'whatsapp';
  if(channel==='messenger') messengerAppConfig(t,'999');
  const f=fixture(channel);mutations[reason](f);const events:string[]=[];
  assert.equal(await f.run(r=>events.push(r)),false);assert.deepEqual(events,[reason]);const calls=f.calls();
  assert.equal(await f.run(()=>{throw Error('optional observer');}),false);assert.equal(f.calls(),calls*2);
  assert.equal(await f.run(()=>Promise.reject(Error('optional async observer'))),false);
});
for(const channel of ['whatsapp','telegram','instagram','messenger'])test(`${channel}: success has no rejection and identical provider request count`,async t=>{
  const old=process.env.META_WHATSAPP_APP_ID;process.env.META_WHATSAPP_APP_ID='999';t.after(()=>{if(old===undefined)delete process.env.META_WHATSAPP_APP_ID;else process.env.META_WHATSAPP_APP_ID=old;});
  if(channel==='messenger') messengerAppConfig(t,'999');
  const f=fixture(channel);assert.equal(await f.run(()=>assert.fail('No rejection')),true);assert.equal(f.calls(),channel==='instagram'||channel==='messenger'?2:channel==='whatsapp'?5:3);
});
test('provider exceptions preserve original identity rather than becoming false or telemetry',async t=>{
  whatsappAppConfig(t,'999');
  const f=fixture();const error=Error('DO_NOT_LOG_PROVIDER_ERROR');
  const fetcher:typeof fetch=async()=>{throw error;};
  await assert.rejects(nativeProviderEligible(f.bindings,f.task,fetcher,new AbortController().signal,undefined,()=>{throw Error('telemetry');}),e=>e===error);
});
test('event serialization and sync/async observers are optional; schema excludes sensitive data and bounds revision',async t=>{
  const old=process.env.RENDER_GIT_COMMIT;process.env.RENDER_GIT_COMMIT='DO_NOT_LOG_SECRET';t.after(()=>{if(old===undefined)delete process.env.RENDER_GIT_COMMIT;else process.env.RENDER_GIT_COMMIT=old;});
  const events:any[]=[];for(const reason of entryRejections)preflightRejected(turnId,'whatsapp','execution_entry',reason,e=>events.push(e));
  assert.equal(events.length,6);assert.deepEqual(events.map(e=>e.reason),[...entryRejections]);assert.ok(events.every(e=>e.revision==='unknown'&&e.instance===events[0].instance&&e.turnId===turnId));
  assert.deepEqual(Object.keys(events[0]).sort(),['stage','gate','reason','turnId','channel','instance','revision'].sort());
  preflightRejected(turnId,'whatsapp','execution_entry','CANCELLED',()=>{throw Error('observer');});
  preflightRejected(turnId,'whatsapp','execution_entry','CANCELLED',()=>Promise.reject(Error('observer')));
  const stringify=JSON.stringify;try{JSON.stringify=()=>{throw Error('serialization');};preflightRejected(turnId,'whatsapp','execution_entry','CANCELLED');}finally{JSON.stringify=stringify;}
  preflightRejected('DO_NOT_LOG_TEXT','whatsapp','execution_entry','CANCELLED',()=>assert.fail('invalid identity'));
});
test('concurrent turns retain distinct correlations, same opaque process identity and sanitized revision',async t=>{
  const old=process.env.RENDER_GIT_COMMIT;process.env.RENDER_GIT_COMMIT='99b57d3';t.after(()=>{if(old===undefined)delete process.env.RENDER_GIT_COMMIT;else process.env.RENDER_GIT_COMMIT=old;});
  const other='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';const events:any[]=[];
  await Promise.all([turnId,other].map(async id=>{await Promise.resolve();preflightRejected(id,'whatsapp','provider','EVENT_TIME',e=>events.push(e));}));
  assert.deepEqual(new Set(events.map(e=>e.turnId)),new Set([turnId,other]));assert.equal(events[0].instance,events[1].instance);assert.ok(events.every(e=>e.revision==='99b57d3'));
});
function whatsappAppConfig(t:import('node:test').TestContext,expected:string|undefined,shared='1803759420803693') {
  const old={META_APP_ID:process.env.META_APP_ID,META_WHATSAPP_APP_ID:process.env.META_WHATSAPP_APP_ID};
  process.env.META_APP_ID=shared;if(expected===undefined)delete process.env.META_WHATSAPP_APP_ID;else process.env.META_WHATSAPP_APP_ID=expected;
  t.after(()=>{for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
}
test('verified WhatsApp app accepted independently of shared Meta OAuth app, with live WABA checks and without logging IDs',async t=>{
  whatsappAppConfig(t,'26871846599183572');const f=fixture();f.data.app_id='26871846599183572';
  const messages:any[]=[];t.mock.method(console,'info',(...args)=>messages.push(args));
  assert.equal(await f.run(reason=>preflightRejected(turnId,'whatsapp','provider',reason)),true);
  assert.equal(f.calls(),5);assert.equal(messages.length,0);assert.equal(process.env.META_APP_ID,'1803759420803693');
});
for(const config of [undefined,'',' ','garbage','0','0123','26871846599183572 ','1'.repeat(33)])test(`WhatsApp config ${config===undefined?'missing':JSON.stringify(config)} fails closed before Meta; no shared-app fallback`,async t=>{
  whatsappAppConfig(t,config,'999');const f=fixture();const reasons:any[]=[];
  assert.equal(await f.run(r=>reasons.push(r)),false);assert.deepEqual(reasons,['WHATSAPP_APP_CONFIGURATION']);assert.equal(f.calls(),0);
});
for(const identity of ['1803759420803693','unknown',26871846599183572,null,undefined])test(`unexpected/malformed WhatsApp app type ${typeof identity} rejected without identity logging`,async t=>{
  whatsappAppConfig(t,'26871846599183572');const f=fixture();f.data.app_id=identity;
  const events:any[]=[];assert.equal(await f.run(reason=>preflightRejected(turnId,'whatsapp','provider',reason,e=>events.push(e))),false);
  assert.equal(events.length,1);assert.equal(events[0].reason,'WHATSAPP_TOKEN_APP');assert.equal(f.calls(),1);
  const log=JSON.stringify(events);for(const forbidden of ['26871846599183572','1803759420803693','DO_NOT_LOG_TOKEN','DO_NOT_LOG_CUSTOMER_TEXT','https://'])assert.ok(!log.includes(forbidden));
});
for(const [status,body] of [[400,{error:{code:190}}],[401,{}],[403,{}],[429,{}],[500,{}],[200,{error:{code:190}}],[200,{}],[200,'malformed']] as const)test(`WhatsApp unavailable/malformed introspection remains rejected (${status})`,async t=>{
  whatsappAppConfig(t,'26871846599183572');const f=fixture();const reasons:any[]=[];let calls=0;
  const fetcher:typeof fetch=async()=>{calls++;return new Response(typeof body==='string'?body:JSON.stringify(body),{status});};
  assert.equal(await nativeProviderEligible(f.bindings,f.task,fetcher,new AbortController().signal,undefined,r=>reasons.push(r)),false);
  assert.deepEqual(reasons,['WHATSAPP_TOKEN_APP']);assert.equal(calls,status===500?2:1,'only a server error is asked once more');
});
for(const channel of ['instagram','messenger','telegram'])test(`${channel} does not require or consume WhatsApp-specific app configuration`,async t=>{
  whatsappAppConfig(t,undefined,'1803759420803693');const f=fixture(channel);
  if(channel==='messenger') {
    messengerAppConfig(t,'1803759420803693');
    f.responses.debug_token.data.app_id='1803759420803693';
  }
  assert.equal(await f.run(()=>assert.fail('Other channel behavior unchanged')),true);assert.equal(process.env.META_APP_ID,'1803759420803693');
});

const granular=(targets?:unknown,scope='whatsapp_business_messaging')=>({scope,...(targets===undefined?{}:{target_ids:targets})});
for(const [name,value]of [['omitted targets',[granular(),granular(undefined,'whatsapp_business_management')]],['absent granular field',undefined],['explicit matching targets',[granular(['789']),granular(['789'],'whatsapp_business_management')]]] as const)test(`WhatsApp ${name}: live assignment and phone evidence required on each call`,async t=>{
  whatsappAppConfig(t,'999');const f=fixture();f.data.granular_scopes=value;
  assert.equal(await f.run(),true);assert.equal(f.calls(),5);
  f.responses.assigned_users.data=[];assert.equal(await f.run(),false,'previous success grants no cached authority');assert.equal(f.calls(),8);
});
const malformedGrants=[null,{},[null],[[]],[{}],[{scope:9}],[granular(null)],[granular('789')],[granular([789])],[granular(['789','bad-id'])],[granular([])],[granular(['999'])],[granular(['999'],'whatsapp_business_management')]];
for(const [index,value]of malformedGrants.entries())test(`WhatsApp explicit exclusion/malformed granular shape ${index} fails before asset reads`,async t=>{
  whatsappAppConfig(t,'999');const f=fixture();f.data.granular_scopes=value;const reasons:string[]=[];
  assert.equal(await f.run(r=>reasons.push(r)),false);assert.deepEqual(reasons,['WHATSAPP_GRANULAR_SCOPE']);assert.equal(f.calls(),1);
});
const authorizationFailures:Record<string,(f:ReturnType<typeof fixture>)=>void>={
  'missing principal':f=>delete f.data.user_id,
  'numeric principal':f=>{f.data.user_id=4567;},
  'missing management scope':f=>{f.data.scopes=['whatsapp_business_messaging'];},
  'malformed scope':f=>{f.data.scopes.push(9);},
  'wrong WABA identity':f=>{f.responses.waba.id='999';},
  'missing owner':f=>delete f.responses.waba.owner_business_info,
  'malformed owner':f=>{f.responses.waba.owner_business_info.id=5678;},
  'unavailable WABA':f=>{f.responses.waba={error:{code:10}};},
  'missing assignment':f=>{f.responses.assigned_users.data=[];},
  'wrong principal':f=>{f.responses.assigned_users.data[0].id='999';},
  'missing tasks':f=>delete f.responses.assigned_users.data[0].tasks,
  'non-management task':f=>{f.responses.assigned_users.data[0].tasks=['DEVELOP'];},
  'malformed tasks':f=>{f.responses.assigned_users.data[0].tasks=['MANAGE',9];},
  'duplicate assignment':f=>{f.responses.assigned_users.data.push(f.responses.assigned_users.data[0]);},
  'paginated assignment':f=>{f.responses.assigned_users.paging={next:'NEVER_FOLLOW'};},
  'unavailable assignment':f=>{f.responses.assigned_users={error:{code:10}};},
  'wrong phone':f=>{f.responses.phone_numbers.data=[{id:'999'}];},
  'duplicate phone':f=>{f.responses.phone_numbers.data.push({id:'123'});},
  'malformed phone':f=>{f.responses.phone_numbers.data=[null];},
  'paginated phone':f=>{f.responses.phone_numbers.paging={next:'NEVER_FOLLOW'};},
  'nonfinite expiry':f=>{f.data.expires_at=Infinity;},
  'negative expiry':f=>{f.data.data_access_expires_at=-1;},
};
for(const [name,mutate]of Object.entries(authorizationFailures))test(`WhatsApp omitted targets fail closed with ${name}`,async t=>{
  whatsappAppConfig(t,'999');const f=fixture();f.data.granular_scopes=[granular()];mutate(f);const events:any[]=[];
  assert.equal(await f.run(reason=>preflightRejected(turnId,'whatsapp','provider',reason,e=>events.push(e))),false);assert.equal(events.length,1);
  assert.ok(!/DO_NOT_LOG|https:|4567|5678|789/.test(JSON.stringify(events)));
});
for(const key of ['businessId','provider','id','providerAccountId','providerConnectionId','token','status','reconnectRequired','tokenExpiresAt','grantedScopes','recipient','missing'])test(`WhatsApp rejects connection change during reads: ${key}`,async t=>{
  whatsappAppConfig(t,'999');const f=fixture();f.data.granular_scopes=[granular()];
  f.afterRead(path=>{if(!path.endsWith('/123'))return;
    if(key==='missing')f.clear();else if(key==='recipient')f.binding.recipient='999';else if(key==='token')f.connection.credential.accessToken='CHANGED_SECRET';
    else f.connection[key]=key==='businessId'?4:key==='reconnectRequired'?true:key==='grantedScopes'?[]:'changed';
  });
  const reasons:string[]=[];assert.equal(await f.run(r=>reasons.push(r)),false);assert.deepEqual(reasons,['CONNECTION_CHANGED']);
});
test('WhatsApp expected connection WABA change rejects before provider calls',async t=>{
  whatsappAppConfig(t,'999');const f=fixture();f.expected({...f.connection,providerConnectionId:'999'});
  assert.equal(await f.run(),false);assert.equal(f.calls(),0);
});
test('WhatsApp cancellation and window/expiry passage during reads cannot yield eligibility',async t=>{
  whatsappAppConfig(t,'999');const start=Date.now();
  for(const mode of ['cancel','window','expiry']){
    const f=fixture(),abort=new AbortController();f.data.expires_at=Math.floor(start/1000)+30;
    f.afterRead(path=>{if(path.endsWith('/123')){if(mode==='cancel')abort.abort();else t.mock.method(Date,'now',()=>start+(mode==='window'?86400000:31000));}});
    assert.equal(await nativeProviderEligible(f.bindings,f.task,f.fetcher,abort.signal),false);t.mock.restoreAll();
  }
});

// Production Graph v25 shape with synthetic account identifiers.
function limitedWhatsAppHealth() {
  const phone = { entity_type: 'PHONE_NUMBER', id: '123', can_send_message: 'LIMITED', can_receive_call_sip: 'BLOCKED',
    additional_info: ['Your display name has not been approved yet. Your message limit will increase after the display name is approved.'],
    errors: [{ error_code: 138024, error_description: 'WhatsApp Business calling cannot use SIP because it is not enabled',
      possible_solution: 'Configure SIP using {PHONE_NUMBER_ID}/settings API' }] };
  const waba = { entity_type: 'WABA', id: '789', can_send_message: 'AVAILABLE' };
  const business = { entity_type: 'BUSINESS', id: '5678', can_send_message: 'LIMITED',
    errors: [{ error_code: 141010, error_description: 'The Business has not passed business verification.',
      possible_solution: 'Visit business settings and start or resolve the business verification request.' }] };
  const app = { entity_type: 'APP', id: '999', can_send_message: 'AVAILABLE', can_receive_call_sip: 'BLOCKED',
    errors: [{ error_code: 138025, error_description: 'This app cannot use SIP for WhatsApp Business calling because it has not configured a SIP server for this business phone number',
      possible_solution: 'Configure SIP server using {PHONE_NUMBER_ID}/settings API' }] };
  const health: { can_send_message: string; entities: unknown[] } = {
    can_send_message: 'LIMITED', entities: [phone, waba, business, app],
  };
  return { health, phone, waba, business, app };
}

test('WhatsApp LIMITED is allowed only for a durable answer and requires a verified inbound event', async t => {
  whatsappAppConfig(t, '999');
  const f = fixture();
  f.responses.phone.health_status = limitedWhatsAppHealth().health;
  assert.equal(await f.run(undefined, true), true);
  assert.equal(f.calls(), 5);
  assert.equal(await f.run(), false, 'progress and callers without answer authority keep the existing policy');
  f.time(null);
  const reasons: string[] = [];
  assert.equal(await f.run(reason => reasons.push(reason), true), false);
  assert.deepEqual(reasons, ['EVENT_TIME']);
});

for (const remaining of ['phone', 'business'] as const) {
  test(`WhatsApp LIMITED accepts the sole known ${remaining} limitation with SIP available`, async t => {
    whatsappAppConfig(t, '999');
    const f = fixture();
    const { health, phone, business, app } = limitedWhatsAppHealth();
    const resolved = remaining === 'phone' ? business : phone;
    resolved.can_send_message = 'AVAILABLE';
    for (const entity of [phone, app]) {
      entity.can_receive_call_sip = 'AVAILABLE';
      entity.errors = [];
    }
    if (remaining === 'phone') business.errors = [];
    else phone.additional_info = [];
    health.entities.reverse();
    f.responses.phone.health_status = health;
    assert.equal(await f.run(undefined, true), true);
  });
}

const unsafeWhatsAppHealth: Record<string, (shape: ReturnType<typeof limitedWhatsAppHealth>) => void> = {
  'blocked aggregate': ({health}) => { health.can_send_message = 'BLOCKED'; },
  'blocked phone messaging even with known SIP warning': ({phone}) => { phone.can_send_message = 'BLOCKED'; },
  'payment restriction on limited aggregate': ({waba}) => { Object.assign(waba, { can_send_message: 'BLOCKED', errors: [{error_code: 141006}] }); },
  'payment error even with WABA AVAILABLE': ({waba}) => { Object.assign(waba, { errors: [{error_code: 141006}] }); },
  'unknown display name notice': ({phone}) => { phone.additional_info = ['Unrecognized messaging limitation.']; },
  'mixed display name notices': ({phone}) => { phone.additional_info.push('Another limitation.'); },
  'unknown business code': ({business}) => { business.errors[0].error_code = 141014; },
  'mixed allowed and payment codes': ({business}) => { business.errors.push({...business.errors[0], error_code: 141006}); },
  'unknown reason alongside the app SIP error': ({app}) => { app.errors.push({...app.errors[0], error_code: 999999}); },
  'missing entity': ({health}) => { health.entities.pop(); },
  'duplicate entity': ({health, app}) => { health.entities[0] = {...app}; },
  'unexpected entity': ({health}) => { health.entities.push({entity_type: 'MESSAGE_TEMPLATE'}); },
  'malformed entities': ({health}) => { health.entities[0] = null; },
  'malformed SIP error': ({app}) => { Object.assign(app, { errors: { error_code: 138025 } }); },
  'malformed verification code': ({business}) => { Object.assign(business, { errors: [{error_code: '141010'}] }); },
  'missing display-name evidence': ({phone}) => { phone.additional_info = []; },
  'missing verification evidence': ({business}) => { business.errors = []; },
  'unexplained aggregate': ({phone, business}) => {
    phone.can_send_message = business.can_send_message = 'AVAILABLE';
    phone.additional_info = [];
    business.errors = [];
  },
  'wrong phone ID': ({phone}) => { phone.id = '900'; },
  'wrong WABA ID': ({waba}) => { waba.id = '900'; },
  'wrong owner business ID': ({business}) => { business.id = '900'; },
  'wrong app ID': ({app}) => { app.id = '900'; },
  'limited WABA messaging': ({waba}) => { waba.can_send_message = 'LIMITED'; },
  'limited app messaging': ({app}) => { app.can_send_message = 'LIMITED'; },
  'SIP code without blocked SIP capability': ({phone}) => { phone.can_receive_call_sip = 'AVAILABLE'; },
  'SIP code under the wrong entity': ({phone}) => { phone.errors[0].error_code = 138025; },
  'SIP code without SIP capability': ({app}) => { Reflect.deleteProperty(app, 'can_receive_call_sip'); },
};
for (const [name, mutate] of Object.entries(unsafeWhatsAppHealth)) {
  test(`WhatsApp LIMITED rejects ${name}`, async t => {
    whatsappAppConfig(t, '999');
    const f = fixture();
    const shape = limitedWhatsAppHealth();
    mutate(shape);
    f.responses.phone.health_status = shape.health;
    const reasons: string[] = [];
    assert.equal(await f.run(reason => reasons.push(reason), true), false);
    assert.deepEqual(reasons, ['WHATSAPP_PHONE_HEALTH_OR_WINDOW']);
  });
}

for (const change of ['tenant', 'credential', 'service window'] as const) {
  test(`WhatsApp known LIMITED cannot bypass a ${change} change during health preflight`, async t => {
    whatsappAppConfig(t, '999');
    const f = fixture();
    const started = Date.now();
    f.responses.phone.health_status = limitedWhatsAppHealth().health;
    f.time(started - 86400000 + 10000);
    f.afterRead(path => {
      if (!path.endsWith('/123')) return;
      if (change === 'tenant') f.connection.businessId = 4;
      if (change === 'credential') f.connection.credential.accessToken = 'changed';
      if (change === 'service window') t.mock.method(Date, 'now', () => started + 10000);
    });
    const reasons: string[] = [];
    assert.equal(await f.run(reason => reasons.push(reason), true), false);
    assert.deepEqual(reasons, [change === 'service window' ? 'WHATSAPP_PHONE_HEALTH_OR_WINDOW' : 'CONNECTION_CHANGED']);
  });
}

test('Messenger audit reproduction uses only app-authenticated introspection and the exact Page-scoped conversation', async t => {
  messengerAppConfig(t, '999');
  const f = fixture('messenger');
  const reads: { url: URL; auth: string | null }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    reads.push({url, auth:new Headers(init?.headers).get('authorization')});
    if (url.pathname.endsWith('/me') || url.pathname === '/v25.0/123') {
      return Response.json({error:{code:100}}, {status:400});
    }
    return f.fetcher(input, init);
  };
  assert.equal(await nativeProviderEligible(f.bindings, f.task, fetcher), true);
  assert.deepEqual(reads.map(r => [r.url.pathname,r.auth]), [
    ['/v25.0/debug_token','Bearer 999|synthetic-messenger-app'],
    ['/v25.0/123/conversations','Bearer DO_NOT_LOG_TOKEN'],
  ]);
  assert.equal(reads[0].url.searchParams.get('input_token'), f.connection.credential.accessToken);
  assert.equal(reads[0].url.searchParams.has('access_token'), false);
  assert.equal(reads[1].url.searchParams.get('user_id'), f.binding.recipient);
  assert.equal(reads[1].url.searchParams.get('platform'), 'messenger');
});

const messengerDenials: Record<string,(f:ReturnType<typeof fixture>)=>void> = {
  'invalid token':f=>{f.responses.debug_token.data.is_valid=false;},
  'expired token':f=>{f.responses.debug_token.data.expires_at=1;},
  'expired data access':f=>{f.responses.debug_token.data.data_access_expires_at=1;},
  'missing expiry':f=>{delete f.responses.debug_token.data.data_access_expires_at;},
  'wrong token type':f=>{f.responses.debug_token.data.type='USER';},
  'wrong issuing app':f=>{f.responses.debug_token.data.app_id='987';},
  'wrong Page profile':f=>{f.responses.debug_token.data.profile_id='987';},
  'missing profile':f=>{delete f.responses.debug_token.data.profile_id;},
  'missing effective permission':f=>{f.responses.debug_token.data.scopes=[];},
  'explicit target exclusion':f=>{f.responses.debug_token.data.granular_scopes=[{scope:'pages_messaging',target_ids:['987']}];},
  'contradictory grants':f=>{f.responses.debug_token.data.granular_scopes=[{scope:'pages_messaging',target_ids:['123']},{scope:'pages_messaging',target_ids:[]}];},
  'malformed grants':f=>{f.responses.debug_token.data.granular_scopes=[{scope:'pages_messaging',target_ids:'123'}];},
  'contradictory token error':f=>{f.responses.debug_token.data.error={code:190};},
  'missing app credential':()=>{delete process.env.META_APP_SECRET;},
  'wrong conversation Page':f=>{f.responses.conversations.data[0].participants.data[0].id='999';},
  'wrong conversation sender':f=>{f.responses.conversations.data[0].participants.data[1].id='999';},
  'extra conversation participant':f=>{f.responses.conversations.data[0].participants.data.push({id:'999'});},
  'missing conversation':f=>{f.responses.conversations.data=[];},
  'missing conversation identity':f=>{delete f.responses.conversations.data[0].id;},
  'ambiguous conversation':f=>{f.responses.conversations.data.push({...f.responses.conversations.data[0],id:'thread-other',can_reply:false});},
  'paged conversation result':f=>{f.responses.conversations.paging={next:'synthetic-next'};},
  'non-replyable conversation':f=>{f.responses.conversations.data[0].can_reply=false;},
  'missing verified inbound event':f=>f.time(null),
  'expired service window':f=>f.time(Date.now()-86_400_000),
  'credential changed during provider reads':f=>f.afterRead(path=>{
    if(path.endsWith('/conversations')) f.connection.credential.accessToken='synthetic-replacement';
  }),
  'binding changed during provider reads':f=>f.afterRead(path=>{
    if(path.endsWith('/conversations')) f.binding.mac='synthetic-binding-replacement';
  }),
};

for (const [name, change] of Object.entries(messengerDenials)) test(`Messenger fails closed with ${name}`, async t => {
  messengerAppConfig(t, '999');
  const f = fixture('messenger');
  change(f);
  assert.equal(await f.run(), false);
});

test('Messenger introspection timeout, malformed JSON and transport errors fail closed without leaking provider errors', async t => {
  messengerAppConfig(t, '999');
  const f = fixture('messenger');
  let calls = 0;
  const stoppedFetch: typeof fetch = () => {
    calls++;
    return new Promise<Response>(() => {});
  };
  assert.equal(await nativeProviderEligible(f.bindings,f.task,stoppedFetch,AbortSignal.timeout(20)),false);
  const brokenJson: typeof fetch = async () => {calls++;return new Response('{');};
  const brokenNetwork: typeof fetch = async () => {calls++;throw Error('DO_NOT_LOG_TOKEN');};
  const graphRejection: typeof fetch = async () => {calls++;return Response.json({error:{code:100}},{status:400});};
  for (const fetcher of [brokenJson,brokenNetwork,graphRejection]) {
    assert.equal(await nativeProviderEligible(f.bindings,f.task,fetcher),false);
  }
  assert.equal(calls,5,'only the interrupted connection is asked once more');
});
