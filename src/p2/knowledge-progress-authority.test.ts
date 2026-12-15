import { messengerPageToken } from '../../tests/fixtures/messenger-page-token';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NativeKnowledgeProgressAuthority, PROGRESS_DISPATCH_BUDGET } from './knowledge-progress-authority';
import { SmartWaitingCoordinator, ACCEPTED_TURN_WAITING_MS, type WaitingEvent } from './smart-waiting';
import type { DeliveryOutcome } from './knowledge-lifecycle';
import { NativeKnowledgeBindings } from './native-knowledge-binding';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import type { ResolvedChannelConnection } from '../channels/connections/contracts';
import type { KnowledgeDatabase } from './supabase-knowledge-lifecycle-repository';
const secret='synthetic-progress-integrity-key-at-least-32-bytes';
const literal=(v:any)=>v===null?'NULL':"'"+(typeof v==='object'?JSON.stringify(v):String(v)).replaceAll("'","''")+"'"+(typeof v==='object'?'::jsonb':'');
const signal=()=>new AbortController().signal;

test('trusted progress authority: real signed bindings, new PostgreSQL claim RPC and intercepted channel eligibility',async t=>{
  const pg=new DisposableNativeKnowledgeDatabase();t.after(()=>pg.close());
  pg.sql("SET odin.approved_knowledge_progress_safety_v1='yes';\n"+readFileSync('docs/designs/knowledge-progress-safety-v1/progress-safety-v1.sql.draft','utf8'));
  let newRpcCalls=0,posts=0,revoked=false,enabled=true;
  const db:KnowledgeDatabase={from:pg.db.from,rpc:async(name,args)=>{
    if(name!=='odin_claim_knowledge_progress_v1')return pg.db.rpc(name,args);
    newRpcCalls++;
    try{return {data:JSON.parse(pg.sql('SET ROLE service_role; SELECT public.odin_claim_knowledge_progress_v1('+Object.entries(args).map(([k,v])=>k+'=>'+literal(v)).join(',')+');')||'null'),error:null};}
    catch(error){return {data:null,error};}
  }};
  const accounts={whatsapp:'10001',telegram:'123456',instagram:'30001',messenger:'40001'};
  const connections=new Map<string,ResolvedChannelConnection>();
  for(const channel of Object.keys(accounts) as (keyof typeof accounts)[])connections.set(channel,{id:'connection-'+channel,businessId:77,provider:channel,providerAccountId:accounts[channel],
    providerConnectionId:channel==='whatsapp'?'20001':null,tokenExpiresAt:null,grantedScopes:channel==='whatsapp'?['whatsapp_business_messaging']:channel==='instagram'?['instagram_business_manage_messages']:channel==='messenger'?['pages_messaging']:[],
    status:'connected',connectedAt:null,lastVerifiedAt:null,reconnectRequired:false,displayName:null,source:'self_service',credential:{accessToken:channel==='telegram'?'123456:synthetic':'synthetic'},metadata:{}});
  const resolver=async(business:number,channel:keyof typeof accounts)=>business===77?connections.get(channel)||null:null;
  const fetcher:typeof fetch=async(input,options)=>{
    assert.notEqual(options?.method,'POST','Authority must never send a customer message');posts+=Number(options?.method==='POST');
    const u=new URL(String(input));const channel=u.hostname==='api.telegram.org'?'telegram':u.hostname==='graph.instagram.com'?'instagram':u.pathname.includes('10001')||u.pathname.includes('20001')||u.pathname.endsWith('debug_token') && new Headers(options?.headers).get('authorization') !== 'Bearer 789|synthetic-messenger-app'?'whatsapp':'messenger';
    const response=(v:any,status=200)=>new Response(JSON.stringify(v),{status});
    if(revoked)return response({error:{code:190}},403);
    if(u.pathname.endsWith('getMe'))return response({ok:true,result:{id:123456,is_bot:true}});
    if(u.pathname.endsWith('getChat'))return response({ok:true,result:{id:Number(u.searchParams.get('chat_id')),type:'private'}});
    if(u.pathname.endsWith('getChatMember'))return response({ok:true,result:{user:{id:123456},status:'member'}});
    if(channel==='messenger' && u.pathname.endsWith('/debug_token'))
      return response({data:messengerPageToken(accounts.messenger,'789')});
    if(u.pathname.endsWith('debug_token'))return response({data:{app_id:'789',is_valid:true,user_id:'60001',scopes:['whatsapp_business_messaging','whatsapp_business_management'],granular_scopes:[{scope:'whatsapp_business_messaging'},{scope:'whatsapp_business_management'}],expires_at:0,data_access_expires_at:0}});
    if(u.pathname==='/v25.0/20001')return response({id:'20001',owner_business_info:{id:'50001'}});
    if(u.pathname.endsWith('/assigned_users'))return response({data:[{id:'60001',tasks:['MANAGE']}]});
    if(u.pathname.endsWith('phone_numbers'))return response({data:[{id:'10001'}]});
    if(channel==='whatsapp')return response({id:'10001',health_status:{can_send_message:'AVAILABLE'}});
    if(u.pathname.endsWith('/me'))return response(channel==='instagram'?{user_id:accounts.instagram}:{error:{code:100}}, channel==='instagram'?200:400);
    return response({data:[{id:'thread-synthetic',participants:{data:[{id:accounts[channel]},{id:u.searchParams.get('user_id')}]},can_reply:true}]});
  };
  for (const [key, value] of Object.entries({META_WHATSAPP_APP_ID:'789', META_APP_ID:'789', META_APP_SECRET:'synthetic-messenger-app'})) {
    const old = process.env[key]; process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const bindings=new NativeKnowledgeBindings(db,secret,resolver);
  // Synthetic final authority only for this SQL fixture; production final
  // source/evidence authority is unchanged and tested in its own regressions.
  const repo=new SupabaseOrderedKnowledgeRepository(db,s=>bindings.canonicalKey(s),async()=>true);
  const authority=new NativeKnowledgeProgressAuthority({db,secret,enabled:()=>enabled,connections:resolver,fetcher});
  let serial=0;
  const fixture=async(channel:keyof typeof accounts,checkpoint=true)=>{
    const recipient=String(46000000000+ ++serial);const scope=await bindings.ensure(77,channel,accounts[channel],recipient);
    const accepted=await repo.acceptOrdered(scope,'event-'+serial,{atMs:Math.floor((Date.now()-5000)/1000)*1000,sequence:channel==='telegram'?serial:null},
      {question:'Parking?',language:'en',history:[]},{executionMs:40000});
    const task=await repo.claim(scope,accepted.acceptance!.task!.id,'worker-a',15000);assert.ok(task);
    const token={taskId:task.id,owner:'worker-a',fence:task.fence};if(checkpoint)assert.equal(await repo.checkpoint(scope,token,'planning'),true);
    return {scope,token,recipient,task};
  };
  for(const channel of Object.keys(accounts) as (keyof typeof accounts)[])await t.test(channel+': trusted scope, recipient, active ownership and finalization',async()=>{
    const f=await fixture(channel);const claim=await authority.claim(f.scope,f.token,'Checking relevant information.',signal());assert.ok(claim);
    assert.equal((await authority.dispatchTarget(f.scope,claim,signal()))?.recipient,f.recipient);
    revoked=true;assert.equal(await authority.dispatchTarget(f.scope,claim,signal()),null);revoked=false;
    assert.equal(await repo.verified(f.scope,f.token,{protocol:'evidence-first-v2',independentlyVerified:true,completeRequiredFacts:true,text:'Verified fixture only.',sources:[{id:'doc',revision:'r1'}]}),true);
    assert.ok(await repo.finalize(f.scope,f.token));assert.equal(await authority.dispatchTarget(f.scope,claim,signal()),null);
    assert.equal(await authority.claim(f.scope,f.token,'No late waiting.',signal()),null);
    assert.equal(await authority.settle(f.scope,claim,{kind:'API_ACCEPTED',providerMessageId:'synthetic-inflight'}),true);
  });
  await t.test('7B slow collection still mints a fresh receipt, timeout retries only before the sole claim',async()=>{
    for (const delay of [2100, 5200]) {
      const f=await fixture('telegram'), before=newRpcCalls, events:string[]=[];
      let first=true;
      const slow=new NativeKnowledgeProgressAuthority({db,secret,enabled:()=>true,connections:resolver,
        fetcher:async(input,options)=>{
          if (first) { first=false; await new Promise(resolve=>setTimeout(resolve,delay)); }
          return fetcher(input,options);
        }});
      const claim=await slow.claim(f.scope,f.token,'Checking information.',signal(),5000,
        {active:()=>true,observe:e=>events.push(e)});
      assert.ok(claim,events.join(','));
      assert.deepEqual(events,delay>5000?['waiting_authority_timeout','waiting_preclaim_retry']:[]);
      assert.equal(newRpcCalls,before+1);
      assert.equal((await slow.dispatchTarget(f.scope,claim,signal()))?.recipient,f.recipient);
      assert.equal(await slow.settle(f.scope,claim,{kind:'AMBIGUOUS'}),true);
      assert.equal(await authority.claim(f.scope,f.token,claim.text,signal()),null);
    }
  });
  await t.test('wrong fence, missing checkpoint and revoked connection cannot mint a progress receipt',async()=>{
    const missing=await fixture('telegram',false);const beforeMissing=newRpcCalls;
    assert.equal(await authority.claim(missing.scope,missing.token,'Check',signal()),null);assert.equal(newRpcCalls,beforeMissing);
    const f=await fixture('telegram');let before=newRpcCalls;
    assert.equal(await authority.claim(f.scope,{...f.token,fence:f.token.fence+1},'Check',signal()),null);
    revoked=true;assert.equal(await authority.claim(f.scope,f.token,'Check',signal()),null);revoked=false;
    assert.equal(newRpcCalls,before);
    const c=connections.get('telegram')!;connections.set('telegram',{...c,status:'disconnected'} as any);
    assert.equal(await authority.claim(f.scope,f.token,'Check',signal()),null);connections.set('telegram',c);
  });
  await t.test('cross-tenant scope and tampered signed binding fail closed',async()=>{
    const f=await fixture('telegram');assert.equal(await authority.claim({...f.scope,businessId:88},f.token,'Check',signal()),null);
    pg.sql("UPDATE public.odin_conversations SET aggregate_meta=jsonb_set(aggregate_meta,'{knowledge_native_recipient_v1,recipient}','\"99999999999\"') WHERE id="+literal(f.scope.conversationId)+';');
    assert.equal(await authority.claim(f.scope,f.token,'Check',signal()),null);
  });
  await t.test('default-disabled boundary does no repository/provider work',async()=>{
    const no=()=>assert.fail('Disabled progress cannot perform IO');const off=new NativeKnowledgeProgressAuthority({db:{from:no,rpc:no},secret,fetcher:no});
    assert.equal(await off.claim({businessId:77,channel:'telegram',providerAccount:'123456',conversationId:'not-read'}, {taskId:'not-read',owner:'worker',fence:1},'Check',signal()),null);
    enabled=false;const f={scope:{businessId:77,channel:'telegram' as const,providerAccount:'123456',conversationId:'not-read'},token:{taskId:'not-read',owner:'worker',fence:1}};
    assert.equal(await authority.claim(f.scope,f.token,'Check',signal()),null);enabled=true;
  });
  // ---------------- Phase 7C: consolidated post-claim authorization under production-shaped distributed latency ----------------
  /** Per-operation latency on every database statement and RPC (the observed production shape: ~120-150 ms per round trip, with
   * optional outliers) and on every provider HTTP read. Counts statements so the before/after work is measured, not asserted. */
  const latency=(dbMs:()=>number,httpMs=180)=>{
    let ops=0;
    const wrap=(q:any):any=>{const p:any=new Proxy(q,{get(target,key){
      if(key==='then')return (res:any,rej:any)=>{ops++;return new Promise(r=>setTimeout(r,dbMs())).then(()=>target.then(res,rej));};
      const v=target[key];return typeof v==='function'?(...a:any[])=>{const r=v.apply(target,a);return r===target?p:r;}:v;}});return p;};
    const slowDb:KnowledgeDatabase={from:(table:string)=>wrap(db.from(table)),rpc:async(name:string,args:any)=>{ops++;
      await new Promise(r=>setTimeout(r,dbMs()));return db.rpc(name,args);}} as any;
    const slowFetch:typeof fetch=async(input,options)=>{await new Promise(r=>setTimeout(r,httpMs));return fetcher(input,options);};
    return {db:slowDb,fetcher:slowFetch,get ops(){return ops;},reset(){ops=0;}};
  };
  const shaped=(dbMs:()=>number,httpMs=180)=>{const l=latency(dbMs,httpMs);
    return {l,authority:new NativeKnowledgeProgressAuthority({db:l.db,secret,enabled:()=>enabled,connections:resolver,fetcher:l.fetcher})};};
  const timings:Record<string,unknown>[]=[];
  for (const perStatement of [130,180,250])
  await t.test('7C before/after at '+perStatement+' ms per statement: previous post-claim path vs consolidated path',async()=>{
    const {l,authority:slow}=shaped(()=>perStatement);
    const f=await fixture('telegram');
    l.reset();let started=Date.now();
    const claim=await slow.claim(f.scope,f.token,'Checking information.',signal(),5000,{active:()=>true,observe:()=>{}});assert.ok(claim);
    const claimOps=l.ops,claimMs=Date.now()-started;
    l.reset();started=Date.now();
    const old=await slow.dispatchTarget(f.scope,claim,signal(),true);
    const oldOps=l.ops,oldMs=Date.now()-started;
    // The previous path's outcome depends on the latency shape; it is recorded, not asserted (it passed here at low latency).
    const oldOutcome=old?'authorized':'refused';
    // Same production shape, a fresh claim (the previous claim was not transported and stays unsent).
    assert.equal(await slow.settle(f.scope,claim,{kind:'DEFINITIVELY_UNSENT',retryable:false}),true);
    const g=await fixture('telegram');
    const second=await slow.claim(g.scope,g.token,'Checking information.',signal(),5000,{active:()=>true,observe:()=>{}});assert.ok(second);
    l.reset();started=Date.now();
    const next=await slow.authorizeDispatch(g.scope,second,g.task,signal());
    const newOps=l.ops,newMs=Date.now()-started;
    assert.ok(next.ok,JSON.stringify(next));
    assert.equal((next as any).target.recipient,g.recipient);
    assert.ok(next.ageMs!<=PROGRESS_DISPATCH_BUDGET.receiptFreshMs);
    assert.ok(next.remainingMs>=PROGRESS_DISPATCH_BUDGET.transportReserveMs+PROGRESS_DISPATCH_BUDGET.safetyMarginMs,JSON.stringify(next));
    assert.ok(newOps<oldOps/3,`statements ${oldOps} -> ${newOps}`);
    timings.push({case:perStatement+'ms/statement',claimOps,claimMs,oldOps,oldMs,oldOutcome,newOps,newMs,newAgeMs:next.ageMs,newRemainingMs:next.remainingMs});
    assert.equal(await slow.settle(g.scope,second,{kind:'DEFINITIVELY_UNSENT',retryable:false}),true);
  });
  for (const channel of Object.keys(accounts) as (keyof typeof accounts)[])
  await t.test('7C '+channel+': consolidated authorization with jittered 120-150 ms statements binds the exact recipient',async()=>{
    const {l,authority:slow}=shaped(()=>120+Math.floor(Math.random()*31));
    const f=await fixture(channel);
    const claim=await slow.claim(f.scope,f.token,'Checking information.',signal(),5000,{active:()=>true,observe:()=>{}});assert.ok(claim);
    l.reset();const started=Date.now();
    const r=await slow.authorizeDispatch(f.scope,claim,f.task,signal());
    assert.ok(r.ok,JSON.stringify(r));assert.equal((r as any).target.recipient,f.recipient);
    assert.equal((r as any).target.connection.id,'connection-'+channel);
    timings.push({case:channel+' jitter',ops:l.ops,ms:Date.now()-started,ageMs:r.ageMs,remainingMs:r.remainingMs});
    assert.equal(await slow.settle(f.scope,claim,{kind:'DEFINITIVELY_UNSENT',retryable:false}),true);
  });
  await t.test('7C refusals are precise and content-free: rotation, supersession, checkpoint, binding, finalization, outliers, lease',async()=>{
    const refuse=async(prepare:(f:Awaited<ReturnType<typeof fixture>>)=>void|Promise<void>,expected:string,dbMs:()=>number=()=>130,httpMs=180)=>{
      const {authority:slow}=shaped(dbMs,httpMs);
      const f=await fixture('telegram');
      const claim=await slow.claim(f.scope,f.token,'Checking information.',signal(),5000,{active:()=>true,observe:()=>{}});assert.ok(claim,expected);
      await prepare(f);
      const r=await slow.authorizeDispatch(f.scope,claim,f.task,signal());
      assert.equal(r.ok,false,expected);assert.equal((r as any).reason,expected,JSON.stringify(r));
      assert.ok(!JSON.stringify(r).includes(f.recipient)&&!JSON.stringify(r).includes('synthetic'),'no recipient or credential in a refusal');
      assert.equal(await slow.settle(f.scope,claim,{kind:'DEFINITIVELY_UNSENT',retryable:false}),true);
      timings.push({case:'refusal '+expected,elapsedMs:r.elapsedMs,ageMs:r.ageMs??null,remainingMs:r.remainingMs,ops:r.operations});
    };
    const c=connections.get('telegram')!;
    await refuse(()=>{connections.set('telegram',{...c,credential:{accessToken:'123456:rotated'}});},'credential_changed');
    connections.set('telegram',c);
    // A newer customer message accepted after the claim supersedes the turn.
    await refuse(async f=>{const next=await repo.acceptOrdered(f.scope,'event-newer-'+ ++serial,{atMs:Math.floor(Date.now()/1000)*1000,sequence:serial+100000},
      {question:'And on Sunday?',language:'en',history:[]},{executionMs:40000});assert.ok(next.acceptance);},'turn_not_current');
    await refuse(async f=>{assert.equal(await repo.checkpoint(f.scope,f.token,'extraction'),true);},'checkpoint_changed');
    await refuse(f=>{pg.sql("UPDATE public.odin_conversations SET aggregate_meta=jsonb_set(aggregate_meta,'{knowledge_native_recipient_v1,recipient}','\"99999999999\"') WHERE id="+literal(f.scope.conversationId)+';');},'binding_changed');
    await refuse(async f=>{assert.equal(await repo.verified(f.scope,f.token,{protocol:'evidence-first-v2',independentlyVerified:true,completeRequiredFacts:true,
      text:'Verified fixture only.',sources:[{id:'doc',revision:'r1'}]}),true);},'task_not_owned');
    // A single slow statement inside the consolidated observation: the snapshot is older than the 1 s receipt bound.
    // (Armed after the claim; the first two statements are eligibility's own reads, the rest form the consolidated observation.)
    let n=0,armed=false;await refuse(()=>{n=0;armed=true;},'receipt_stale',()=>armed&&++n>2?1150:120);
    // Slow provider eligibility is cut off so the final observation and the transport reserve still fit.
    await refuse(()=>{},'eligibility_timeout',()=>120,900);
    // Lease consumed by unrelated delay after the claim: no transport budget, then expiry.
    await refuse(()=>new Promise(r=>setTimeout(r,2700)),'transport_budget_insufficient',()=>20);
    await refuse(()=>new Promise(r=>setTimeout(r,5100)),'lease_expired',()=>20);
    // Disabled after the claim: no further repository or provider work.
    await refuse(()=>{enabled=false;},'disabled',()=>20).finally(()=>{enabled=true;});
  });
  await t.test('7C coordinator: successful progress then the verified final answer; ambiguous transport settles once without retry',async()=>{
    for (const outcome of ['API_ACCEPTED','AMBIGUOUS','THROWN'] as const) {
      const {authority:slow}=shaped(()=>130);
      const f=await fixture('telegram');
      const events:WaitingEvent[]=[];let sends=0;let fire:(()=>void)|undefined;
      const coordinator=new SmartWaitingCoordinator({controls:()=>({enabled:false,delayMs:5000}),authority:slow,
        schedule:run=>{fire=run;return()=>{fire=undefined;};},diagnostic:e=>{events.push(e);},
        send:async(target,text,s):Promise<DeliveryOutcome>=>{sends++;assert.equal(target.recipient,f.recipient);assert.ok(!s.aborted);
          assert.ok(text.length>0);
          if(outcome==='THROWN')throw new Error('socket reset after write');
          return outcome==='AMBIGUOUS'?{kind:'AMBIGUOUS'}:{kind:'API_ACCEPTED',providerMessageId:'synthetic-progress'};}});
      const task={...f.task,acceptedAt:Date.now()-16_000,input:{...f.task.input,language:'sv'}};
      const h=coordinator.begin(task,new AbortController().signal,{anchorAt:task.acceptedAt,targetMs:ACCEPTED_TURN_WAITING_MS,enabled:()=>true});
      h.progress('extraction');assert.ok(fire);fire!();await coordinator.drain();
      assert.equal(sends,1,'exactly one transport attempt, never retried');
      const stages=events.map(e=>e.stage);
      for(const s of ['waiting_claimed','waiting_claim_returned','waiting_reauthorization_started','waiting_reauthorization_completed','waiting_transport_started'])
        assert.ok(stages.includes(s),s+' in '+stages.join(','));
      for(const e of events)assert.equal(JSON.stringify(e).includes('\n'),false);
      const done=events.find(e=>e.stage==='waiting_reauthorization_completed')!;
      assert.equal(done.outcome,'authorized');assert.ok(done.ageMs!<=1000&&done.remainingMs!>=2500,JSON.stringify(done));
      const row=JSON.parse(pg.sql("SELECT to_jsonb(o) FROM public.odin_outbox o WHERE knowledge_task_id="+literal(f.task.id)+" AND knowledge_kind='progress';"));
      assert.equal(row.knowledge_state,outcome==='API_ACCEPTED'?'SENT':'UNCERTAIN',JSON.stringify({state:row.knowledge_state,outcome}));
      assert.equal(await slow.claim(f.scope,f.token,'Checking information.',signal(),5000,{active:()=>true,observe:()=>{}}),null,'no second waiting message');
      // The final answer is independent of the waiting outcome.
      assert.equal(await repo.verified(f.scope,f.token,{protocol:'evidence-first-v2',independentlyVerified:true,completeRequiredFacts:true,
        text:'Verified fixture only.',sources:[{id:'doc',revision:'r1'}]}),true);
      assert.ok(await repo.finalize(f.scope,f.token));
      timings.push({case:'coordinator '+outcome,authorizeMs:done.elapsedMs,ageMs:done.ageMs,remainingMs:done.remainingMs,ops:done.operations});
      h.stop();
    }
  });
  console.info('7C timing evidence',JSON.stringify(timings));
  assert.equal(posts,0);assert.ok(newRpcCalls>=4);assert.ok(pg.calls.every(name=>!name.includes('booking')));
});
