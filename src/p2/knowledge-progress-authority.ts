import { knowledgeOperation } from './knowledge-operation';
import { boundedInteger, requireId, snapshot, type DeliveryOutcome, type KnowledgeScope, type KnowledgeTask, type TaskToken } from './knowledge-lifecycle';
import type { ResolvedChannelConnection } from '../channels/connections/contracts';
import type { ProviderRejection } from './knowledge-preflight-diagnostic';
import { NativeKnowledgeBindings, databaseNativeConnections, type NativeConnectionResolver } from './native-knowledge-binding';
import { messengerReplyWindowOpen, nativeProviderEligible } from './native-knowledge-transport';
import { knowledgeTurnCurrent } from './knowledge-authority';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import type { KnowledgeDatabase } from './supabase-knowledge-lifecycle-repository';

type ProgressClaim = Readonly<{ taskId:string; deliveryId:string; owner:string; taskFence:number; deliveryFence:number;
  until:number; text:string; checkpoint:string }>;
/** Phase 7C post-claim budget inside the 5 s progress lease (audit allocation): authorization must finish while a transport
 * reserve and a safety margin remain. Eligibility (provider HTTP) must leave room for the final consolidated snapshot. */
export const PROGRESS_DISPATCH_BUDGET = Object.freeze({ transportReserveMs: 2000, safetyMarginMs: 500, snapshotReserveMs: 750, receiptFreshMs: 1000 });
/** Content-free refusal vocabulary of the post-claim authorization. */
export type ProgressDispatchRefusal = 'disabled' | 'aborted' | 'lease_expired' | 'transport_budget_insufficient' | 'eligibility_timeout' |
  'channel_ineligible' | 'credential_changed' | 'binding_changed' | 'turn_not_current' | 'task_not_owned' | 'checkpoint_changed' |
  'delivery_not_owned' | 'messenger_window_closed' | 'receipt_stale' | 'read_failed';
export type ProgressDispatchTarget = Readonly<{ channel:KnowledgeScope['channel']; providerAccount:string; recipient:string; connection:ResolvedChannelConnection }>;
export type ProgressAuthorization =
  | Readonly<{ ok:true; target:ProgressDispatchTarget; transportBy:number; elapsedMs:number; ageMs:number; remainingMs:number; operations:number }>
  | Readonly<{ ok:false; reason:ProgressDispatchRefusal; elapsedMs:number; ageMs?:number; remainingMs:number; operations:number }>;
/** The claim-time binding and credential, kept in process memory only (never on the claim object, a log or the database). */
const claimed = new WeakMap<ProgressClaim, Readonly<{ mac:string; connection:ResolvedChannelConnection }>>();
const sameConnection = (a:ResolvedChannelConnection, b:ResolvedChannelConnection) => a.id===b.id && a.businessId===b.businessId &&
  a.provider===b.provider && a.providerAccountId===b.providerAccountId && a.providerConnectionId===b.providerConnectionId &&
  a.credential.accessToken===b.credential.accessToken && a.tokenExpiresAt===b.tokenExpiresAt;
/** Progress only: no model, Booking executor, final authority or transport send.
 * Runtime opts in independently. Missing enabled callback disables this boundary.
 * Never expose this service-side adapter/its receipt through inbound payloads.
 */
export class NativeKnowledgeProgressAuthority {
  private readonly bindings:NativeKnowledgeBindings;
  private readonly repository:SupabaseOrderedKnowledgeRepository;
  constructor(private readonly options:{db:KnowledgeDatabase;secret:string;enabled?:()=>boolean;
    connections?:NativeConnectionResolver;fetcher?:typeof fetch}) {
    this.bindings=new NativeKnowledgeBindings(options.db,options.secret,options.connections||databaseNativeConnections(options.db));
    // Separate reader/settlement adapter: it cannot grant factual authority.
    this.repository=new SupabaseOrderedKnowledgeRepository(options.db,s=>this.bindings.canonicalKey(s),async()=>false);
  }
  private enabled(){return this.options.enabled?.()===true;}
  private async receipt(scope:KnowledgeScope,token:TaskToken,signal:AbortSignal){
    const owned=(t:Awaited<ReturnType<SupabaseOrderedKnowledgeRepository['get']>>)=>Boolean(t && t.state==='RUNNING' && !t.result &&
      t.checkpoint && t.lease && t.lease.owner===token.owner && t.fence===token.fence && t.lease.fence===token.fence &&
      t.lease.until>Date.now() && t.expiresAt>Date.now());
    if(!this.enabled()||signal.aborted)return null;
    const before=await this.repository.get(scope,token.taskId);if(!owned(before))return null;
    const binding=await this.bindings.resolve(scope);if(!binding)return null;
    const provider={canonicalConversationKey:()=>this.bindings.canonicalKey(scope),eligible:async()=>false};
    if(!await knowledgeTurnCurrent(this.options.db,before!,provider) ||
      !await nativeProviderEligible(this.bindings,before!,this.options.fetcher||fetch,signal,binding.connection))return null;
    const after=await this.repository.get(scope,token.taskId);const current=await this.bindings.resolve(scope);
    if(!owned(after)||!current||current.binding.mac!==binding.binding.mac||current.connection.id!==binding.connection.id||
      current.connection.credential.accessToken!==binding.connection.credential.accessToken||after!.checkpoint!==before!.checkpoint||
      !await knowledgeTurnCurrent(this.options.db,after!,provider)||signal.aborted||!this.enabled())return null;
    return {purpose:'knowledge-progress-v1',businessId:scope.businessId,conversationId:scope.conversationId,channel:scope.channel,
      account:scope.providerAccount,key:current.key,taskId:after!.id,turnId:after!.turnId,sequence:after!.sequence,
      owner:token.owner,fence:token.fence,checkpoint:after!.checkpoint!,bindingMac:current.binding.mac,checkedAt:new Date().toISOString(),
      // Stripped before the RPC: process memory only.
      connection:current.connection};
  }
  async claim(scope:KnowledgeScope,token:TaskToken,text:string,signal:AbortSignal,leaseMs=3000,
    owner?: { active: () => boolean; observe: (stage: string) => void }):Promise<ProgressClaim|null>{
    if(!this.enabled()||signal.aborted)return null;
    scope=snapshot(scope);token=snapshot(token);requireId(token.owner);boundedInteger(token.fence,1,Number.MAX_SAFE_INTEGER);boundedInteger(leaseMs,1,5000);
    if(typeof text!=='string'||!text.trim()||text.length>240)throw new Error('knowledge_progress_bounds');
    // Only collect eligibility again after a local timeout BEFORE the RPC and a
    // fresh, scoped negative outbox read. No claim/transport promise is retried.
    let authority: Awaited<ReturnType<NativeKnowledgeProgressAuthority['receipt']>> = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted || !this.enabled() || (owner && !owner.active())) return null;
      const limit = owner ? 5000 : 1000;
      const until = Date.now() + limit;
      const timeout = AbortSignal.timeout(limit);
      const bounded = AbortSignal.any([signal, timeout]);
      try {
        authority = await knowledgeOperation(s => this.receipt(scope, token, s), {signal: bounded, timeoutMs: limit});
      } catch (error) {
        if (!timeout.aborted && Date.now() < until) { owner?.observe('waiting_authority_refused'); throw error; }
      }
      if (signal.aborted || !this.enabled() || (owner && !owner.active())) return null;
      const expired = timeout.aborted || Date.now() >= until;
      if (authority && !expired) break;
      owner?.observe(expired ? 'waiting_authority_timeout' : 'waiting_authority_refused');
      if (!owner || attempt || !expired) return null;
      const absent = await knowledgeOperation(async () => {
        const {data,error} = await this.options.db.from('odin_outbox').select('id').eq('business_id',scope.businessId)
          .eq('conversation_id',scope.conversationId).eq('channel',scope.channel).eq('knowledge_task_id',token.taskId)
          .eq('knowledge_kind','progress').maybeSingle();
        return !error && data === null;
      }, {signal, timeoutMs: 1000});
      if (!absent || !owner.active()) return null;
      owner.observe('waiting_preclaim_retry');
      authority = null;
    }
    // checkedAt is minted after all reads. PostgreSQL still enforces the original one-second freshness bound.
    if (!authority || signal.aborted || (owner && !owner.active())) return null;
    const {connection:claimConnection,...receipt}=authority;
    const {data,error}=await this.options.db.rpc('odin_claim_knowledge_progress_v1',{p_business:scope.businessId,p_conversation:scope.conversationId,
      p_task:token.taskId,p_channel:scope.channel,p_account:scope.providerAccount,p_key:authority.key,p_owner:token.owner,
      p_task_fence:token.fence,p_text:text,p_receipt:receipt,p_lease_ms:leaseMs});
    if(error)throw new Error('knowledge_progress_claim_failed');
    if(!data){owner?.observe('waiting_claim_refused');return null;}
    if(data.knowledge_kind!=='progress'||data.knowledge_state!=='SENDING'||data.business_id!==scope.businessId||data.conversation_id!==scope.conversationId||
      data.channel!==scope.channel||data.knowledge_task_id!==token.taskId||data.knowledge_owner!==token.owner||
      data.artifact?.progress_execution_v1?.fence!==token.fence||data.artifact?.progress_execution_v1?.owner!==token.owner||
      data.artifact?.progress_execution_v1?.checkpoint!==authority.checkpoint||data.artifact?.text!==text)throw new Error('knowledge_progress_scope_mismatch');
    const until=Date.parse(data.knowledge_lease_until);if(!Number.isFinite(until))throw new Error('knowledge_progress_lease_invalid');
    const result:ProgressClaim=snapshot({taskId:token.taskId,deliveryId:data.id,owner:token.owner,taskFence:token.fence,
      deliveryFence:Number(data.knowledge_fence),until,text:data.artifact.text,checkpoint:authority.checkpoint});
    claimed.set(result,Object.freeze({mac:authority.bindingMac,connection:claimConnection}));
    return result;
  }
  async existingText(scope:KnowledgeScope,taskId:string):Promise<string|null>{
    if(!this.enabled())return null;
    const {data,error}=await this.options.db.from('odin_outbox').select('artifact').eq('business_id',scope.businessId)
      .eq('conversation_id',scope.conversationId).eq('channel',scope.channel).eq('knowledge_task_id',taskId).eq('knowledge_kind','progress').maybeSingle();
    if(error)throw new Error('knowledge_progress_read_failed');
    return typeof data?.artifact?.text==='string'?data.artifact.text:null;
  }
  /** Fresh check immediately before guarded progress transport. Not a remote send
   * guarantee: a request already transmitted cannot be recalled on finalization.
   */
  async dispatchTarget(scope:KnowledgeScope,claim:ProgressClaim,signal:AbortSignal,owner=false){
    if(!this.enabled()||signal.aborted||claim.until<=Date.now())return null;
    scope=snapshot(scope);claim=snapshot(claim);
    const before=await this.bindings.resolve(scope);if(!before)return null;
    const receipt=await this.receipt(scope,{taskId:claim.taskId,owner:claim.owner,fence:claim.taskFence},
      AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.min(owner ? 5000 : 1000,claim.until-Date.now())))]));
    if(!receipt||receipt.checkpoint!==claim.checkpoint)return null;
    const {data,error}=await this.options.db.from('odin_outbox').select('knowledge_state,knowledge_owner,knowledge_fence,knowledge_lease_until,artifact')
      .eq('business_id',scope.businessId).eq('conversation_id',scope.conversationId).eq('channel',scope.channel)
      .eq('knowledge_task_id',claim.taskId).eq('knowledge_kind','progress').eq('id',claim.deliveryId).maybeSingle();
    if(error)throw new Error('knowledge_progress_read_failed');
    if(!data||data.knowledge_state!=='SENDING'||data.knowledge_owner!==claim.owner||Number(data.knowledge_fence)!==claim.deliveryFence||
      Date.parse(data.knowledge_lease_until)<=Date.now()||data.artifact?.text!==claim.text||signal.aborted||!this.enabled())return null;
    const binding=await this.bindings.resolve(scope);
    const task=await this.repository.get(scope,claim.taskId);
    if (scope.channel === 'messenger' && (!task || !messengerReplyWindowOpen(await this.bindings.eventTime(task)))) return null;
    const receiptAge = Date.now() - Date.parse(receipt.checkedAt);
    if (owner && !(receiptAge >= 0 && receiptAge <= 1000)) return null;
    return binding&&binding.binding.mac===receipt.bindingMac && binding.connection.id===before.connection.id &&
      binding.connection.credential.accessToken===before.connection.credential.accessToken && task?.state==='RUNNING' && !task.result &&
      task.fence===claim.taskFence && task.lease?.owner===claim.owner && task.lease.until>Date.now() && task.expiresAt>Date.now() &&
      task.checkpoint===claim.checkpoint && claim.until>Date.now() && !signal.aborted && this.enabled() ?
      snapshot({channel:scope.channel,providerAccount:scope.providerAccount,recipient:binding.binding.recipient,connection:binding.connection}):null;
  }
  /** Phase 7C post-claim authorization for acceptance-anchored waiting. Bounded provider eligibility for the claim-time credential
   * first, then ONE consolidated observation issued in parallel: the single-statement dispatch witness (signed binding, canonical key,
   * current sequence/account/channel, connected credential), the scoped task row (turn, sequence, RUNNING, no result, worker owner
   * and fence, lease, expiry, checkpoint), the progress delivery row (SENDING, owner, fence, lease, text) and, for Messenger, the
   * event time. Freshness is measured from BEFORE those reads were issued; nothing is refreshed after them. Every check of the
   * previous path is kept; none is replaced by a weaker application check. */
  async authorizeDispatch(scope:KnowledgeScope,claim:ProgressClaim,task:KnowledgeTask,signal:AbortSignal):Promise<ProgressAuthorization>{
    const started=Date.now();let operations=0;
    const budget=PROGRESS_DISPATCH_BUDGET;
    const authorizeBy=claim.until-budget.transportReserveMs-budget.safetyMarginMs;
    const refuse=(reason:ProgressDispatchRefusal,ageMs?:number):ProgressAuthorization=>Object.freeze({ok:false,reason,
      elapsedMs:Date.now()-started,...(ageMs===undefined?{}:{ageMs}),remainingMs:claim.until-Date.now(),operations});
    if(!this.enabled())return refuse('disabled');
    if(signal.aborted)return refuse('aborted');
    if(Date.now()>=claim.until)return refuse('lease_expired');
    scope=snapshot(scope);
    const remembered=claimed.get(claim);
    if(!remembered||task.id!==claim.taskId||task.scope.businessId!==scope.businessId||task.scope.conversationId!==scope.conversationId||
      task.scope.channel!==scope.channel||task.scope.providerAccount!==scope.providerAccount)return refuse('task_not_owned');
    if(authorizeBy-budget.snapshotReserveMs<=Date.now())return refuse('transport_budget_insufficient');
    // 1. Provider eligibility for exactly the claim-time credential, bounded so the final snapshot still fits.
    let rejection:ProviderRejection|undefined;
    const eligibilityTimeout=AbortSignal.timeout(Math.max(1,authorizeBy-budget.snapshotReserveMs-Date.now()));
    let eligible=false;
    try {
      operations++;
      eligible=await nativeProviderEligible(this.bindings,task,this.options.fetcher||fetch,AbortSignal.any([signal,eligibilityTimeout]),
        remembered.connection,reason=>{rejection=reason;});
    } catch { eligible=false; }
    if(signal.aborted)return refuse('aborted');
    if(!eligible)return refuse(eligibilityTimeout.aborted?'eligibility_timeout':rejection==='CONNECTION_CHANGED'?'credential_changed':
      rejection==='BINDING_OR_CONNECTION'?'binding_changed':'channel_ineligible');
    if(!this.enabled())return refuse('disabled');
    if(authorizeBy<=Date.now())return refuse('transport_budget_insufficient');
    // 2. One consolidated authoritative observation.
    const snapshotAt=Date.now();
    const bound=Math.max(1,authorizeBy-snapshotAt);
    const read=<T>(work:(s:AbortSignal)=>PromiseLike<T>)=>{operations++;return knowledgeOperation(work,{signal,timeoutMs:bound});};
    let observed:[Awaited<ReturnType<NativeKnowledgeBindings['dispatchRead']>>,any,any,number|null|undefined];
    try {
      observed=await Promise.all([
        read(()=>this.bindings.dispatchRead(task)),
        read(async s=>{const {data,error}=await this.query(this.options.db.from('odin_tasks')
          .select('id,knowledge_turn_id,knowledge_sequence,knowledge_state,knowledge_result,knowledge_owner,knowledge_fence,knowledge_lease_until,knowledge_expires_at,knowledge_checkpoint')
          .eq('business_id',scope.businessId).eq('conversation_id',scope.conversationId).eq('knowledge_channel',scope.channel)
          .eq('knowledge_account',scope.providerAccount).eq('id',claim.taskId).eq('task_type','knowledge_async_v1').maybeSingle(),s);
          if(error)throw new Error('knowledge_progress_read_failed');return data;}),
        read(async s=>{const {data,error}=await this.query(this.options.db.from('odin_outbox')
          .select('id,knowledge_task_id,knowledge_kind,knowledge_state,knowledge_owner,knowledge_fence,knowledge_lease_until,artifact')
          .eq('business_id',scope.businessId).eq('conversation_id',scope.conversationId).eq('channel',scope.channel)
          .eq('knowledge_task_id',claim.taskId).eq('knowledge_kind','progress').eq('id',claim.deliveryId).maybeSingle(),s);
          if(error)throw new Error('knowledge_progress_read_failed');return data;}),
        scope.channel==='messenger'?read(()=>this.bindings.eventTime(task)):Promise.resolve(undefined),
      ]);
    } catch { return signal.aborted?refuse('aborted'):Date.now()>=authorizeBy?refuse('transport_budget_insufficient'):refuse('read_failed'); }
    const [dispatch,row,delivery,eventAt]=observed;
    const now=Date.now(), ageMs=now-snapshotAt;
    if(signal.aborted)return refuse('aborted',ageMs);
    if(!this.enabled())return refuse('disabled',ageMs);
    if(dispatch.kind==='binding')return refuse('binding_changed',ageMs);
    if(dispatch.kind==='turn')return refuse('turn_not_current',ageMs);
    if(dispatch.kind==='connection')return refuse('credential_changed',ageMs);
    // Explicit narrowing: the repository tsconfig is not strict.
    const current=(dispatch as Extract<typeof dispatch,{kind:'ok'}>).value;
    if(current.binding.mac!==remembered.mac)return refuse('binding_changed',ageMs);
    if(!sameConnection(current.connection,remembered.connection))return refuse('credential_changed',ageMs);
    if(!row||row.id!==claim.taskId||row.knowledge_turn_id!==task.turnId||Number(row.knowledge_sequence)!==task.sequence)return refuse('turn_not_current',ageMs);
    const at=(v:unknown)=>typeof v==='string'?Date.parse(v):NaN;
    if(row.knowledge_state!=='RUNNING'||row.knowledge_result!==null&&row.knowledge_result!==undefined||row.knowledge_owner!==claim.owner||
      Number(row.knowledge_fence)!==claim.taskFence||!(at(row.knowledge_lease_until)>now)||!(at(row.knowledge_expires_at)>now))return refuse('task_not_owned',ageMs);
    if(row.knowledge_checkpoint!==claim.checkpoint)return refuse('checkpoint_changed',ageMs);
    if(!delivery||delivery.id!==claim.deliveryId||delivery.knowledge_task_id!==claim.taskId||delivery.knowledge_kind!=='progress'||
      delivery.knowledge_state!=='SENDING'||delivery.knowledge_owner!==claim.owner||Number(delivery.knowledge_fence)!==claim.deliveryFence||
      !(at(delivery.knowledge_lease_until)>now)||delivery.artifact?.text!==claim.text)return refuse('delivery_not_owned',ageMs);
    if(scope.channel==='messenger'&&(typeof eventAt!=='number'||!messengerReplyWindowOpen(eventAt)))return refuse('messenger_window_closed',ageMs);
    if(!(ageMs>=0&&ageMs<=budget.receiptFreshMs))return refuse('receipt_stale',ageMs);
    if(now>=claim.until)return refuse('lease_expired',ageMs);
    if(claim.until-now<budget.transportReserveMs+budget.safetyMarginMs)return refuse('transport_budget_insufficient',ageMs);
    return Object.freeze({ok:true,target:snapshot({channel:scope.channel,providerAccount:scope.providerAccount,recipient:current.binding.recipient,
      connection:current.connection}),transportBy:claim.until-budget.safetyMarginMs,elapsedMs:now-started,ageMs,remainingMs:claim.until-now,operations});
  }
  private query(query:any,signal:AbortSignal){return typeof query.abortSignal==='function'?query.abortSignal(signal):query;}
  /** Settle only this progress identity. No factual authority/claim, no retry.
   * Existing RPC preserves genuine in-flight outcomes after finalization.
   */
  async settle(scope:KnowledgeScope,claim:ProgressClaim,outcome:DeliveryOutcome):Promise<boolean>{
    const {data,error}=await this.options.db.from('odin_outbox').select('knowledge_task_id,knowledge_kind')
      .eq('business_id',scope.businessId).eq('conversation_id',scope.conversationId).eq('channel',scope.channel).eq('id',claim.deliveryId).maybeSingle();
    if(error)throw new Error('knowledge_progress_read_failed');
    if(data?.knowledge_task_id!==claim.taskId||data?.knowledge_kind!=='progress')return false;
    return this.repository.settleDelivery(scope,{deliveryId:claim.deliveryId,owner:claim.owner,fence:claim.deliveryFence},outcome);
  }
}
