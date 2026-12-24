import { CORRECTNESS_FIRST, correctnessOwners } from './correctness-first';
import { configuredResultProtocol, envelopeDigest, readStoredKnowledgeResult } from './configured-result-envelope';
import { knowledgeCycleTimeoutMs, knowledgeDatabaseRead, knowledgeOperation, knowledgeOperationSignal, KnowledgeProviderUnavailable } from './knowledge-operation';
import { durableTiming, emitDurableTiming, timeDurableWork } from './durable-knowledge-trace';
import { preflightRejected } from './knowledge-preflight-diagnostic';
import { ACCEPTED_TURN_WAITING_MS, SmartWaitingCoordinator, smartWaitingControls, type WaitingControls, type WaitingSchedule, type WaitingHandle } from './smart-waiting';
import { NativeKnowledgeProgressAuthority } from './knowledge-progress-authority';
import { randomUUID } from 'node:crypto';
import { snapshot, type KnowledgeInput, type KnowledgeScope, type KnowledgeTask } from './knowledge-lifecycle';
import { type NativeKnowledgeOrder, type OrderedAdmission } from './native-knowledge-order';
import { NativeKnowledgeBindings, type NativeConnectionResolver } from './native-knowledge-binding';
import { messengerReplyWindowOpen, nativeProviderEligible, sendNativeKnowledge } from './native-knowledge-transport';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import { createDatabaseKnowledgeAuthority, createKnowledgeAuthority, knowledgeBusinessPromptCurrent, knowledgeCancellationCurrent, knowledgeGenerationCurrent, knowledgeTurnCurrent } from './knowledge-authority';
import { AUTHORITY_GENERATION_PIN_ID } from './reference-snapshot';
import { KnowledgeRunner, type KnowledgeExecutor, type GuardedKnowledgeTransport, type TrustedDeliveryTarget } from './knowledge-runner';
import { KnowledgeWorkerCycle, type KnowledgeCycleReport } from './knowledge-worker-cycle';
import { durablePublicationAdmissible } from './durable-publication-scope';
import { authorizeMetaOwner, type MetaRolloutConfiguration } from '../ai/meta-owner-canary';
import { runOptionalDiagnostic } from '../ai/business-information-timing';
import type { KnowledgeDatabase } from './supabase-knowledge-lifecycle-repository';
import type { KnowledgeService } from '../../knowledge';

export type NativeAsyncControls = Readonly<{admission:boolean;processing:boolean;delivery:boolean;executionMs:number;publicationV2?:boolean;fiveAttempts?:boolean;admissionTenants?:ReadonlySet<number>;
  /** Channels durable admission may capture. The environment default excludes Instagram, whose durable eligibility is unresolved, so
   * tenant-wide enablement never hands unprotected Instagram traffic away from its foreground path. Absent in a hand-built controls
   * object = every channel (explicit harness configuration). */
  admissionChannels?:ReadonlySet<KnowledgeScope['channel']>;
  /** Tenant-scoped extended window (default absent). Only the listed businesses are admitted with it. */
  extended?:Readonly<{executionMs:number;tenants:ReadonlySet<number>}>;
  /** The configured extended window value itself (ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_EXECUTION_MS), independent of the tenant list, so a
   * dynamically authorized AI Brain V2 tenant can be admitted with it without a per-tenant edit. Absent = not configured. */
  extendedExecutionMs?:number;correctnessOwners?:ReadonlySet<string>}>;
export function nativeAsyncControls(env:NodeJS.ProcessEnv=process.env):NativeAsyncControls {
  const ms=env.ODINLINK_ASYNC_KNOWLEDGE_EXECUTION_MS;
  if(ms!==undefined && !['20000','30000','35000','40000'].includes(ms))throw new Error('knowledge_invalid_execution_limit');
  const extendedMs=env.ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_EXECUTION_MS;
  if(extendedMs!==undefined && extendedMs!=='75000')throw new Error('knowledge_invalid_execution_limit');
  const admissionTenants = env.ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_TENANTS?.split(',').map(value => value.trim());
  if (admissionTenants?.some(value => !/^[1-9]\d{0,9}$/u.test(value))) throw new Error('knowledge_invalid_admission_tenants');
  const channelText = env.ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_CHANNELS?.trim();
  const admissionChannels = channelText ? channelText.split(',').map(value => value.trim()) : ['telegram'];
  if (admissionChannels.some(value => !['telegram', 'whatsapp', 'messenger', 'instagram'].includes(value))) throw new Error('knowledge_invalid_admission_channels');
  const tenants=new Set((env.ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_TENANTS||'').split(',').map(s=>s.trim()).filter(s=>/^[1-9]\d{0,9}$/u.test(s)).map(Number));
  const owners = correctnessOwners(env);
  return Object.freeze({...(owners.size ? { correctnessOwners: owners } : {}), admission:env.ODINLINK_ASYNC_KNOWLEDGE_ADMISSION==='true',processing:env.ODINLINK_ASYNC_KNOWLEDGE_PROCESSING==='true',
    delivery:env.ODINLINK_ASYNC_KNOWLEDGE_DELIVERY==='true',executionMs:ms?Number(ms):20000,
    ...(admissionTenants ? {admissionTenants:new Set(admissionTenants.map(Number))} : {}),
    admissionChannels:Object.freeze(new Set(admissionChannels as KnowledgeScope['channel'][])),
    ...(env.ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2==='true' ? {publicationV2:true,
      fiveAttempts:env.ODINLINK_ASYNC_KNOWLEDGE_FIVE_ATTEMPTS==='true'} : {}),
    ...(extendedMs&&tenants.size?{extended:Object.freeze({executionMs:Number(extendedMs),tenants:Object.freeze(tenants)})}:{}),
    ...(extendedMs?{extendedExecutionMs:Number(extendedMs)}:{})});
}
/** Window admitted for one business: the extended window only for an allowlisted tenant, otherwise the global one. */
export function nativeExecutionMsFor(controls:NativeAsyncControls,businessId:number):number {
  return controls.extended?.tenants.has(businessId)?controls.extended.executionMs:controls.executionMs;
}
/** As nativeExecutionMsFor, plus a dynamically authorized AI Brain V2 tenant (beginIntake of a publication-v2 intake only). Pure. */
function intakeExecutionMs(controls:NativeAsyncControls,businessId:number,brainV2:boolean):number {
  if(controls.extended?.tenants.has(businessId))return controls.extended.executionMs;
  return brainV2&&controls.extendedExecutionMs?controls.extendedExecutionMs:controls.executionMs;
}
/** Longest window for new admissions. Recovery must also accommodate older policies. */
export function nativeMaxExecutionMs(controls:NativeAsyncControls):number {
  return Math.max(controls.correctnessOwners ? CORRECTNESS_FIRST.windowMs : 0,controls.executionMs,controls.extended?.executionMs??0,controls.extendedExecutionMs??0);
}
type BoundDispatch = NonNullable<Awaited<ReturnType<NativeKnowledgeBindings['resolve']>>>;
/** The exact credential, connection and signed recipient binding a send was authorized under. */
function sameDispatchAuthority(a:BoundDispatch,b:BoundDispatch):boolean {
  return a.binding.mac===b.binding.mac && a.binding.recipient===b.binding.recipient && a.binding.connectionId===b.binding.connectionId &&
    a.connection.id===b.connection.id && a.connection.businessId===b.connection.businessId && a.connection.provider===b.connection.provider &&
    a.connection.providerAccountId===b.connection.providerAccountId && a.connection.providerConnectionId===b.connection.providerConnectionId &&
    a.connection.credential.accessToken===b.connection.credential.accessToken && a.connection.tokenExpiresAt===b.connection.tokenExpiresAt &&
    a.connection.status===b.connection.status && a.connection.reconnectRequired===b.connection.reconnectRequired &&
    JSON.stringify(a.connection.grantedScopes)===JSON.stringify(b.connection.grantedScopes);
}
export type NativeKnowledgeIngress = Readonly<{businessId:number;channel:KnowledgeScope['channel'];account:string;recipient:string;eventId:string;order:NativeKnowledgeOrder|null}>;
export type NativeKnowledgeAdmission = Readonly<{scope:KnowledgeScope;eventId:string;order:NativeKnowledgeOrder|null;result:OrderedAdmission;intakeOwner?:string}>;
export class NativeIntakeRoutingPending extends Error {
  constructor(readonly expiresAt: number | undefined) { super('knowledge_intake_still_routing'); }
}

export class NativeKnowledgeRuntime {
  readonly bindings:NativeKnowledgeBindings;
  readonly repository:SupabaseOrderedKnowledgeRepository;
  readonly runner:KnowledgeRunner;
  readonly transport:GuardedKnowledgeTransport;
  private readonly cycle:KnowledgeWorkerCycle;
  private readonly waiting:SmartWaitingCoordinator;
  private stopped=false;private timer:ReturnType<typeof setTimeout>|undefined;private pending:Promise<KnowledgeCycleReport>|undefined;
  lastReport:KnowledgeCycleReport|null=null;lastFailure:unknown=null;
  constructor(private readonly options:{db:KnowledgeDatabase;secret:string;controls:()=>NativeAsyncControls;
    execute:(task:KnowledgeTask,context:Parameters<KnowledgeExecutor>[1],current:()=>Promise<boolean>)=>ReturnType<KnowledgeExecutor>;
    connections?:NativeConnectionResolver;sources?:Pick<KnowledgeService,'list'>;fetcher?:typeof fetch;
    /** AI Brain V2 multi-tenant: live server-side authorization of one tenant (money authority + canonical cutover), evaluated per
     * admission (no restart). Lets an authorized tenant past ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_TENANTS and, for a durable
     * publication-v2 intake, into the configured extended window. Missing, throwing or non-true → the env lists alone decide. */
    brainV2Tenant?:(businessId:number)=>boolean;
    metaOwnerRollout?:()=>MetaRolloutConfiguration;
    waiting?:()=>WaitingControls;waitingSchedule?:WaitingSchedule;
    /** Phase 7A canary: true selects the single-statement currency witness for this task. Absent, false or throwing → the
     * existing resolve() + knowledgeTurnCurrent() path. Default OFF (owner conversation only, server-wired). */
    singleReadOwnership?:(task:KnowledgeTask)=>boolean;
    /** Phase 7A.1 canary: an acceptance-anchored waiting acknowledgement for this task, independent of ODINLINK_SMART_WAITING.
     * waitingConfigured reports whether ANY such selection can be true (lets the progress authority serve it). Default OFF. */
    waitingSelected?:(task:KnowledgeTask)=>boolean;
    waitingConfigured?:()=>boolean;
    diagnostic?:(event:Readonly<{stage:string;turnId?:string;channel?:string;fence?:number;attempt?:number;outcome?:string;settled?:boolean;durationMs?:number;customerDelivery?:'UNCONFIRMED';reason?:string;elapsedMs?:number;ageMs?:number;remainingMs?:number;operations?:number}>)=>unknown}) {
    const db=options.db;const fetcher=options.fetcher||fetch;
    this.bindings=new NativeKnowledgeBindings(db,options.secret,options.connections);
    const metaOwnerAllowed = (s: KnowledgeScope, recipient: string) =>
      !options.metaOwnerRollout || s.channel === 'telegram' ||
      (s.channel === 'whatsapp' || s.channel === 'messenger') &&
      authorizeMetaOwner(options.metaOwnerRollout(), {businessId:s.businessId,channel:s.channel,account:s.providerAccount,
        conversationId:s.conversationId,recipient}).kind === 'owner';
    const ownerCurrent = async (task: KnowledgeTask) => {
      const s = task.scope;
      if (!options.metaOwnerRollout || s.channel === 'telegram') return true;
      if (s.channel === 'instagram' || !task.publicationV2) return false;
      const bound = await this.bindings.resolve(s);
      return !!bound && metaOwnerAllowed(s,bound.binding.recipient);
    };
    const provider={canonicalConversationKey:async(task:KnowledgeTask)=>this.bindings.canonicalKey(task.scope),
      eligible:async(task:KnowledgeTask)=>await ownerCurrent(task) && nativeProviderEligible(this.bindings,task,fetcher,knowledgeOperationSignal(),
        undefined,undefined,{allowLimitedWhatsAppReply:true,reportUnavailable:true})};
    const authority=options.sources?createKnowledgeAuthority(db,options.sources,provider):createDatabaseKnowledgeAuthority(db,provider);
    this.repository=new SupabaseOrderedKnowledgeRepository(db,s=>this.bindings.canonicalKey(s),authority,true);
    const waitingAllowed=()=>options.controls().processing&&options.controls().delivery&&!this.stopped;
    const waitingControls=()=>{const c=(options.waiting||smartWaitingControls)();return {...c,enabled:c.enabled&&waitingAllowed()};};
    const ownerWaitingConfigured=()=>{try{return options.waitingConfigured?.()===true;}catch{return false;}};
    const ownerWaiting=(task:KnowledgeTask)=>{try{return options.waitingSelected?.(task)===true;}catch{return false;}};
    const progress=new NativeKnowledgeProgressAuthority({db,secret:options.secret,enabled:()=>waitingControls().enabled||waitingAllowed()&&ownerWaitingConfigured(),
      connections:options.connections,fetcher});
    this.waiting=new SmartWaitingCoordinator({controls:waitingControls,authority:progress,schedule:options.waitingSchedule,
      send:(target,text,signal)=>sendNativeKnowledge(target.connection,target.recipient,text,signal,fetcher),diagnostic:event=>this.event(event)});
    // Selection is fixed once per execution; any failure to decide keeps the existing path.
    const singleRead=(task:KnowledgeTask)=>{try{return options.singleReadOwnership?.(task)===true;}catch{return false;}};
    this.runner=new KnowledgeRunner(this.repository,async(task,context)=>{
      if (!await ownerCurrent(task)) return null;
      const eligible = await timeDurableWork('execution_preflight', () => nativeProviderEligible(this.bindings, task, fetcher, context.signal, undefined,
        reason => preflightRejected(task.turnId, task.scope.channel, 'provider', reason),
        {diagnoseTelegram:true,allowLimitedWhatsAppReply:true}));
      durableTiming('execution_preflight_result', { eligible });
      if (!eligible) return null;
      let waiting:WaitingHandle={progress:()=>{},stop:()=>{}};
      try{waiting=ownerWaiting(task)
        ? this.waiting.begin(task,context.signal,{anchorAt:task.acceptedAt,requireCheckpoint:true,targetMs:ACCEPTED_TURN_WAITING_MS,enabled:()=>waitingAllowed()&&ownerWaitingConfigured()&&ownerWaiting(task)})
        : this.waiting.begin(task,context.signal);}catch{this.event({stage:'waiting_setup_failed',turnId:task.turnId,channel:task.scope.channel});}
      try{return await options.execute(task,{...context,
        checkpoint: async stage => {
          try { await context.checkpoint(stage); }
          catch (error) { waiting.checkpoint?.(false); throw error; }
          waiting.checkpoint?.(true);
        },
        progress:(stage,labels)=>waiting.progress(stage,labels)},
        singleRead(task)
          // Phase 7A canary: one statement observes the signed binding, the conversation key, channel, account and sequence
          // watermark and the live credential together: the same final gate every native send already passes (resolveDispatch).
          // It replaces resolve() + knowledgeTurnCurrent() (five sequential reads, three of the same row, in separate snapshots)
          // and is never weaker: several connected connections, an invalid binding or a superseded sequence read as not current.
          ? async()=>Boolean(await this.bindings.resolveDispatch(task))
          : async()=>Boolean(await this.bindings.resolve(task.scope)) && await knowledgeTurnCurrent(db,task,provider));}
      finally{try{waiting.stop();}catch{this.event({stage:'waiting_cancel_failed',turnId:task.turnId,channel:task.scope.channel});}}
    },
      `knowledge-${randomUUID()}`,2,event=>this.event(event));
    const targetScope=(target:TrustedDeliveryTarget):KnowledgeScope|null=>Number.isSafeInteger(target.businessId) && target.conversationId && target.taskId ?
      {businessId:target.businessId!,channel:target.channel,providerAccount:target.providerAccount,conversationId:target.conversationId}:null;
    const matches=(task:KnowledgeTask,target:TrustedDeliveryTarget)=>target.businessId===task.scope.businessId && target.conversationId===task.scope.conversationId &&
      target.taskId===task.id && target.channel===task.scope.channel && target.providerAccount===task.scope.providerAccount;
    this.transport={authorize:authority,authorizesDispatch:true,reportsDispatch:true,
      resolve:async task=>{const r=await this.bindings.resolve(task.scope);return r?{recipient:r.binding.recipient,channel:task.scope.channel,providerAccount:task.scope.providerAccount,
        businessId:task.scope.businessId,conversationId:task.scope.conversationId,taskId:task.id}:null;},
      eligible:async(task,target)=>matches(task,target) && (await this.bindings.resolve(task.scope))?.binding.recipient===target.recipient,
      send:async(target,text,signal,token,beginDispatch=()=>true)=>{
        const noSend={kind:'DEFINITIVELY_UNSENT' as const,retryable:false};const scope=targetScope(target);
        if(!scope || signal.aborted || !options.controls().delivery || this.stopped)return noSend;
        const task=await this.repository.get(scope,target.taskId!);if(!task || !matches(task,target) || task.result?.text!==text)return noSend;
        const before=await this.bindings.resolve(scope);
        if(!before || before.binding.recipient!==target.recipient)return noSend;
        const retryable = task.publicationV2 === true && !!task.result?.sources.length;
        // Nothing has been dispatched yet: a denial or an authority exception is definitively unsent.
        try {
          if (!await authority(task,'send')) return {...noSend,retryable};
        } catch (error) {
          const unavailable = error instanceof KnowledgeProviderUnavailable;
          this.event({stage:'native_authority_unavailable',turnId:task.turnId,channel:task.scope.channel,
            reason:unavailable ? `provider_${error.reason}` : (error as Error)?.message === 'knowledge_operation_stopped' ? 'operation_timeout' : 'storage'});
          // An unanswered provider check says nothing against the stored text, so
          // even a source-free final keeps its bounded retries.
          return {...noSend,retryable:retryable || unavailable};
        }
        // Meta customer-service window: the signed inbound event time, read once and re-applied at the final boundary below.
        const metaEventAt = scope.channel !== 'telegram' ? await this.bindings.eventTime(task) : null;
        const after=await this.bindings.resolve(scope);
        if(!after || !sameDispatchAuthority(before,after) || after.binding.recipient!==target.recipient ||
          !await knowledgeTurnCurrent(db,task,provider) || signal.aborted ||
          Date.now()>=task.expiresAt || !options.controls().delivery || this.stopped)return noSend;
        if(task.result.protocol===configuredResultProtocol) {
          if(!token || !task.resultDigest || !await this.repository.consumeConfiguredDispatch(scope,token,task.id,task.resultDigest)
            || signal.aborted || this.stopped || !options.controls().delivery)return noSend;
        }
        const latest=await this.bindings.resolveDispatch(task);
        if(!latest || !sameDispatchAuthority(before,latest) || latest.binding.recipient!==target.recipient)return noSend;
        const generationPin = task.result.sources.find(source => source.id === AUTHORITY_GENERATION_PIN_ID);
        if (generationPin && !await knowledgeGenerationCurrent(db, scope.businessId, generationPin.revision).catch(() => false))
          return { ...noSend, retryable };
        if (!await knowledgeCancellationCurrent(db, scope.businessId, task.result.sources).catch(() => false))
          return { ...noSend, retryable };
        if (!await knowledgeBusinessPromptCurrent(db, scope.businessId, task.result.sources).catch(() => false))
          return { ...noSend, retryable };
        const canDispatch = () => !signal.aborted && !this.stopped && options.controls().delivery && Date.now()<task.expiresAt &&
          (latest.connection.tokenExpiresAt === null || Date.parse(latest.connection.tokenExpiresAt)>Date.now()) &&
          (scope.channel === 'telegram' || messengerReplyWindowOpen(metaEventAt)) && metaOwnerAllowed(scope,target.recipient);
        const timing = { turnId: task.turnId, acceptedAt: task.acceptedAt, channel: task.scope.channel };
        const started = Date.now();
        const outcome=await sendNativeKnowledge(latest.connection,target.recipient,text,signal,fetcher,()=>{
          if (!canDispatch()) return false;
          this.event({stage:'native_send_attempt',turnId:task.turnId,channel:task.scope.channel});
          emitDurableTiming(timing, 'channel_dispatch');
          return canDispatch() && beginDispatch();
        });
        emitDurableTiming(timing, 'channel_return', { outcome: outcome.kind, durationMs: Date.now() - started });
        this.event({stage:`native_${outcome.kind.toLowerCase()}`,turnId:task.turnId,channel:task.scope.channel});
        return outcome;
      }};
    // The host must still drain 120 s rows after rollback. Each task retains its own shorter absolute deadline.
    this.cycle=new KnowledgeWorkerCycle(this.repository,this.runner,this.transport,`delivery-${randomUUID()}`,
      {processing:()=>options.controls().processing,delivery:()=>options.controls().delivery},event=>this.event(event),
      ()=>knowledgeCycleTimeoutMs(CORRECTNESS_FIRST.windowMs));
  }
  private event(event:Readonly<{stage:string;turnId?:string;channel?:string;fence?:number;attempt?:number;outcome?:string;settled?:boolean;durationMs?:number;customerDelivery?:'UNCONFIRMED';
    reason?:string;elapsedMs?:number;ageMs?:number;remainingMs?:number;operations?:number}>){runOptionalDiagnostic(()=>this.options.diagnostic?.(Object.freeze(event)));}
  /** Witnessed during admission, after exact recipient verification. No extra binding round-trip before routing. */
  private readonly historyBindings = new WeakMap<NativeKnowledgeAdmission, { recipient: string; key: string }>();
  async accept(ingress:NativeKnowledgeIngress):Promise<NativeKnowledgeAdmission|null>{
    if(!this.admissionEnabledFor(ingress.businessId,ingress.channel))return null;
    ingress=snapshot(ingress);
    const {scope,key}=await this.bindings.ensureWithKey(ingress.businessId,ingress.channel,ingress.account,ingress.recipient);
    if (this.stopped) return null;
    const result=await this.repository.acceptOrdered(scope,ingress.eventId,ingress.order,undefined,{executionMs:nativeExecutionMsFor(this.options.controls(),scope.businessId)});
    this.event({stage:`native_${result.disposition.toLowerCase()}`,turnId:result.acceptance?.identity.turnId,channel:ingress.channel});
    const admission = snapshot({scope,eventId:ingress.eventId,order:ingress.order,result});
    this.historyBindings.set(admission, { recipient: ingress.recipient, key });
    return admission;
  }
  admissionEnabledFor(businessId: number, channel?: KnowledgeScope['channel']): boolean {
    const controls = this.options.controls();
    if (channel !== undefined && controls.admissionChannels && !controls.admissionChannels.has(channel)) return false;
    return !this.stopped && controls.admission && (!controls.admissionTenants || controls.admissionTenants.has(businessId) || this.brainV2Tenant(businessId));
  }
  get admissionEnabled():boolean { return !this.stopped && this.options.controls().admission; }
  async currentConfiguredServices(admission: NativeKnowledgeAdmission): Promise<unknown[] | null> {
    const identity = admission.result.acceptance?.identity;
    if (this.stopped || !admission.intakeOwner || !this.historyBindings.has(admission) || !identity) return null;
    const businessId = admission.scope.businessId;
    const { data, error } = await knowledgeOperation(async signal => {
      const lookup = this.options.db.from('businesses').select('id,services').eq('id', businessId).maybeSingle();
      return typeof lookup.abortSignal === 'function' ? lookup.abortSignal(signal) : lookup;
    }, { deadlineAt: identity.expiresAt });
    return !error && Number(data?.id) === businessId && Array.isArray(data?.services) ? data.services : null;
  }
  private brainV2Tenant(businessId:number):boolean {
    try { return Number.isSafeInteger(businessId) && businessId>0 && this.options.brainV2Tenant?.(businessId)===true; } catch { return false; }
  }
  async beginIntake(ingress:NativeKnowledgeIngress, context:string, expectedConversationId?:string,
    allowTelegramRecovery = false) {
    if(!this.admissionEnabledFor(ingress.businessId,ingress.channel))return null;
    const started = Date.now();
    const {scope,key}=await this.bindings.ensureWithKey(ingress.businessId,ingress.channel,ingress.account,ingress.recipient);
    if (this.stopped || expectedConversationId !== undefined && scope.conversationId !== expectedConversationId) return null;
    const owner=randomUUID();
    const controls=this.options.controls();
    // Publication-v2 admission: the global switch plus the shared scope decision (durable-publication-scope.ts: the pre-migration database
    // rule, or — once publication-v2-tenant-general-v1 is attested — the live durable money authority). The extended window for a
    // dynamically authorized Brain V2 tenant is tied to the same publication-v2 intake (the audited Reference deadline contract).
    const maxModels=controls.publicationV2 && durablePublicationAdmissible(scope.businessId) ? controls.fiveAttempts ? 5 : 4 : undefined;
    if (expectedConversationId !== undefined && maxModels === undefined) return null;
    // Only the authenticated, signed durable scope can select the new window. Never change the tenant-wide extension.
    const selected = maxModels !== undefined &&
      controls.correctnessOwners?.has([scope.businessId, scope.channel, scope.conversationId].join(':')) === true;
    const accepted=await this.repository.intake(scope,ingress.eventId,ingress.order,'begin',owner,context.slice(0,4000),undefined,
      selected ? CORRECTNESS_FIRST.windowMs : intakeExecutionMs(controls,scope.businessId,maxModels!==undefined&&this.brainV2Tenant(scope.businessId)),maxModels);
    const admissionFor = (row: typeof accepted): NativeKnowledgeAdmission => {
      const admission = snapshot({scope,eventId:ingress.eventId,order:ingress.order,result:row.result,intakeOwner:row.owner});
      this.historyBindings.set(admission, { recipient: ingress.recipient, key });
      return admission;
    };
    const run=accepted.result.acceptance?.inserted===true && accepted.state==='ROUTING' && accepted.owner===owner;
    const identity = accepted.result.acceptance?.identity;
    if (identity) emitDurableTiming({ turnId: identity.turnId, acceptedAt: identity.acceptedAt, channel: scope.channel },
      'intake_begin', { durationMs: Date.now() - started, ingressAt: ingress.order?.atMs, expiresAt: identity.expiresAt, routing: run });
    if (run || accepted.state === 'TERMINAL' || accepted.state === 'ATTACHED')
      return {admission: admissionFor(accepted), run, recovering: false};

    const recovered=await this.repository.intake(scope,ingress.eventId,ingress.order,'reconcile',owner);
    if (recovered.state === 'ATTACHED' || recovered.state === 'TERMINAL')
      return {admission: admissionFor(recovered), run: false, recovering: false};
    // Keep the original deadline, sequence and owner. Native ingress must win
    // the same insert-only foreground claim as the first delivery before it
    // may use this admission. A duplicate alone grants no execution authority.
    if (allowTelegramRecovery && scope.channel === 'telegram' && ingress.order && context.trim() &&
        recovered.state === 'ROUTING' && recovered.result.mayAttach && recovered.owner &&
        identity && recovered.result.acceptance?.identity.turnId === identity.turnId &&
        recovered.routingContext === context && Date.now() < identity.expiresAt &&
        !this.stopped && this.admissionEnabledFor(scope.businessId, scope.channel)) {
      return {admission: admissionFor(recovered), run: true, recovering: true};
    }
    throw new NativeIntakeRoutingPending(identity?.expiresAt);
  }
  async finishIntake(admission:NativeKnowledgeAdmission, command:'finish'|'legacy'|'reconcile'='finish'):Promise<Readonly<{state:string;reason:string|null}>> {
    if(!admission.intakeOwner)throw new Error('knowledge_intake_owner_missing');
    const result=await this.repository.intake(admission.scope,admission.eventId,admission.order,command,admission.intakeOwner);
    if(!['ATTACHED','TERMINAL'].includes(result.state))throw new Error('knowledge_intake_unfinished');
    return snapshot({state:result.state,reason:result.reason??null});
  }
  /** The existing owner reconcile: a superseded or expired ROUTING intake becomes TERMINAL with its SQL reason (SUPERSEDED,
   * ROUTING_INTERRUPTED); a current ROUTING intake is left unchanged. Never finishes, prepares or attaches. */
  async intakeStatus(admission:NativeKnowledgeAdmission):Promise<Readonly<{state:'ROUTING'|'PREPARED'|'ATTACHED'|'TERMINAL';reason:string|null;owner:string|null}>>{
    if(!admission.intakeOwner)throw new Error('knowledge_intake_owner_missing');
    const result=await this.repository.intake(admission.scope,admission.eventId,admission.order,'reconcile',admission.intakeOwner);
    return snapshot({state:result.state,reason:result.reason??null,owner:result.owner??null});
  }
  async attach(admission:NativeKnowledgeAdmission,input:KnowledgeInput):Promise<OrderedAdmission|null>{
    if(this.stopped || !this.options.controls().admission || !admission.result.mayAttach)return null;
    const started = Date.now();
    let result:OrderedAdmission;
    if(admission.intakeOwner) {
      await this.repository.intake(admission.scope,admission.eventId,admission.order,'prepare',admission.intakeOwner,'',input);
      result=(await this.repository.intake(admission.scope,admission.eventId,admission.order,'reconcile',admission.intakeOwner)).result;
    } else result=await this.repository.acceptOrdered(admission.scope,admission.eventId,admission.order,input);
    this.event({stage:result.mayAttach?'native_attached':'native_attachment_rejected',turnId:result.acceptance?.identity.turnId,channel:admission.scope.channel});
    const identity = result.acceptance?.identity;
    if (identity) emitDurableTiming({ turnId: identity.turnId, acceptedAt: identity.acceptedAt, channel: admission.scope.channel },
      'attachment', { durationMs: Date.now() - started, attached: identity.taskId !== null,
        carriedRequirementCount: result.acceptance?.task ? result.acceptance.task.input.semantic?.requirements?.length ?? 0 : undefined });
    return result;
  }
  async history(admission:NativeKnowledgeAdmission,foreground:readonly any[],
    routing?: Readonly<{ recipient: string; limit: number }>):Promise<KnowledgeInput['history']>{
    const binding = routing ? this.historyBindings.get(admission) : undefined;
    if (routing && (!binding || binding.recipient !== routing.recipient)) return snapshot([]);
    const keep=(values:readonly any[])=>snapshot(values.filter(h=>['user','assistant'].includes(h.role)&&typeof h.content==='string'&&h.content.trim())
      .slice(-(routing?.limit ?? 4)).map(h=>({role:h.role as 'user'|'assistant',content:h.content.slice(0,1200)})));
    const sequence=admission.result.acceptance?.identity.sequence;
    if(!sequence || sequence<2)return keep(foreground);
    const s=admission.scope;const {data:tasks,error}=await knowledgeDatabaseRead(this.options.db.from('odin_tasks').select('id,payload,knowledge_result,knowledge_result_digest,knowledge_turn_id')
      .eq('business_id',s.businessId).eq('conversation_id',s.conversationId).eq('knowledge_channel',s.channel).eq('knowledge_account',s.providerAccount)
      .eq('knowledge_sequence',sequence-1).eq('knowledge_state','FINALIZED').limit(1));
    if(error)throw new Error('knowledge_history_read_failed');const previous=tasks?.[0];
    if(!previous)return keep(foreground);
    let outbox = this.options.db.from('odin_outbox').select('artifact,provider_message_id').eq('business_id',s.businessId).eq('conversation_id',s.conversationId)
      .eq('knowledge_task_id',previous.id).eq('knowledge_kind','final').eq('knowledge_state','SENT');
    if (binding) outbox = outbox.eq('channel', s.channel).eq('recipient_key', binding.key).not('provider_message_id', 'is', null);
    const {data:out,error:outError}=await knowledgeDatabaseRead(outbox.limit(1));
    if(outError)throw new Error('knowledge_history_read_failed');
    const raw=previous.knowledge_result;
    const dropPriorAnswer=()=>keep(foreground.filter(item=>item.role!=='assistant' || item.content!==raw?.text));
    let decoded;
    try {
      decoded=readStoredKnowledgeResult(raw);
      if(envelopeDigest(decoded)!==previous.knowledge_result_digest)return dropPriorAnswer();
    } catch { return dropPriorAnswer(); }
    const answer=decoded.text;const question=previous.payload?.question;
    if(typeof question!=='string'||out?.[0]?.artifact?.text!==answer)return dropPriorAnswer();
    if(decoded.protocol===configuredResultProtocol) {
      const { data, error: authorityError }=await knowledgeDatabaseRead(this.options.db.rpc('odin_configured_result_current_v1',{
        p_business:s.businessId,p_conversation:s.conversationId,p_task:previous.id,p_channel:s.channel,
        p_account:s.providerAccount,p_digest:previous.knowledge_result_digest,p_history:true,
      }));
      if(authorityError || data!==true)return dropPriorAnswer();
    }
    const generationPin = decoded.sources.find(source => source.id === AUTHORITY_GENERATION_PIN_ID);
    if (generationPin && !await knowledgeGenerationCurrent(this.options.db, s.businessId, generationPin.revision).catch(() => false))
      return dropPriorAnswer();
    if (!await knowledgeCancellationCurrent(this.options.db, s.businessId, decoded.sources).catch(() => false))
      return dropPriorAnswer();
    if (!await knowledgeBusinessPromptCurrent(this.options.db, s.businessId, decoded.sources).catch(() => false))
      return dropPriorAnswer();
    if (routing) {
      // Remove only copies of this exact exchange. The preceding durable sequence belongs last.
      return keep([...foreground.filter((entry, index) =>
        !(entry.role === 'user' && entry.content === question && foreground[index + 1]?.role === 'assistant' && foreground[index + 1].content === answer) &&
        !(entry.role === 'assistant' && entry.content === answer && foreground[index - 1]?.role === 'user' && foreground[index - 1].content === question)),
      {role:'user',content:question},{role:'assistant',content:answer}]);
    }
    if(foreground.slice(-2).some(h=>h.role==='assistant'&&h.content===answer))return keep(foreground);
    return keep([...foreground,{role:'user',content:question},{role:'assistant',content:answer}]);
  }
  /** Time of the latest provider-acknowledged (SENT) durable reply in exactly this admitted conversation scope (tenant, channel,
   * provider account and HMAC-bound conversation), or null when none exists. Unsent, failed, superseded, expired and uncertain
   * deliveries never count. Read-only; throws on storage failure so callers can fail closed. */
  async latestAcknowledgedReplyAt(admission:NativeKnowledgeAdmission):Promise<string|null>{
    const s=admission.scope;
    // Account and recipient isolation rest on the signed canonical identity, not on business/channel filters: canonicalKey is non-empty
    // only when the conversation's HMAC binding belongs to exactly this business, channel and provider account, and every durable reply
    // carries that key (which also encodes the recipient) as recipient_key.
    const key=await this.bindings.canonicalKey(s);
    if(!key)return null;
    const {data,error}=await knowledgeDatabaseRead(this.options.db.from('odin_outbox').select('updated_at').eq('business_id',s.businessId)
      .eq('conversation_id',s.conversationId).eq('channel',s.channel).eq('recipient_key',key).eq('knowledge_state','SENT')
      .order('updated_at',{ascending:false}).limit(1));
    if(error)throw new Error('knowledge_history_read_failed');
    const at=data?.[0]?.updated_at;
    return typeof at==='string' && at ? at : null;
  }
  async tick():Promise<KnowledgeCycleReport>{
    if(this.stopped)return {ran:false,deliveries:[]};
    if(this.pending)return {ran:false,deliveries:[]};
    const pending=knowledgeOperation(async()=>{
      if(this.options.controls().processing)await this.repository.recoverIntakes();
      return this.cycle.tick();
    },{timeoutMs:knowledgeCycleTimeoutMs(CORRECTNESS_FIRST.windowMs)});this.pending=pending;
    try{this.lastReport=await pending;return this.lastReport;}catch(error){if(!this.stopped)this.lastFailure=error;throw error;}finally{if(this.pending===pending)this.pending=undefined;}
  }
  start(intervalMs=1000):void{
    if(this.stopped || this.timer || !this.options.controls().processing && !this.options.controls().delivery)return;
    if(!Number.isSafeInteger(intervalMs)||intervalMs<250||intervalMs>10000)throw new Error('knowledge_invalid_poll_interval');
    const schedule=()=>{if(this.stopped)return;this.timer=setTimeout(async()=>{
      try{await this.tick();}catch{if(!this.stopped)this.event({stage:'host_cycle_failed'});}finally{schedule();}
    },intervalMs);this.timer.unref();};schedule();
  }
  async stop(graceMs=5000):Promise<boolean>{
    this.stopped=true;if(this.timer)clearTimeout(this.timer);this.waiting.stop();this.cycle.stop();
    const pending=Promise.allSettled([this.pending,this.waiting.drain()]).then(()=>this.runner.drainProviderWork());
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([pending.then(()=>true,()=>true),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),graceMs);})]);}
    finally{if(timer)clearTimeout(timer);}
  }
}
