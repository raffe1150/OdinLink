import { configuredResultBound, configuredResultBytes, configuredResultProtocol, envelopeDigest, readStoredKnowledgeResult } from './configured-result-envelope';
import { knowledgeDatabaseRead, KnowledgeProviderUnavailable } from './knowledge-operation';
import {
  finalizationRefusals, boundedInteger, captureInput, captureVerified, safeUnavailableKnowledge, resultDigest, requireId, requireProviderId, snapshot, validateScope,
  type Acceptance, type Checkpoint, type FinalizationRefusal, type KnowledgeFinalizationOutcome, type DeliveryOutcome, type DeliveryToken, type KnowledgeAuthority,
  type KnowledgeDelivery, type KnowledgeInput, type KnowledgeLifecycleRepository, type KnowledgeScope,
  type KnowledgeTask, type TaskToken,
} from './knowledge-lifecycle';

/** Service-side client only. No credentials, application clients or automatic activation. */
export type KnowledgeDatabase = { from(table: string): any; rpc(name: string, args: Record<string, unknown>): any };
const date = (v: unknown): number => {
  const n = Date.parse(String(v));
  if (!Number.isFinite(n)) throw new Error('knowledge_invalid_database_time');
  return n;
};
const uuid = (v: string) => {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(v)) throw new Error('knowledge_invalid_uuid');
};

/** All mutations use the installed atomic RPC, never a read/update emulation.
 * canonicalKey must come from authenticated provider context, not task input.
 * authority is a server composition dependency, not a parameter to finalize/send.
 */
export class SupabaseKnowledgeLifecycleRepository implements KnowledgeLifecycleRepository {
  protected readonly lifecycleV2:boolean=false;
  constructor(protected readonly db: KnowledgeDatabase,
    protected readonly canonicalKey: (scope: KnowledgeScope) => Promise<string>,
    private readonly authority: KnowledgeAuthority,
    private readonly authorityReaders = false) {}
  /** claimDelivery requires this authority's receipt before any lease. */
  get claimAuthority(): KnowledgeAuthority { return this.authority; }

  protected async result(operation: PromiseLike<any>): Promise<any> {
    const { data, error } = await knowledgeDatabaseRead(operation);
    // Do not surface database exception text: it may include stored input.
    if (error) throw new Error('knowledge_repository_operation_failed');
    return data;
  }
  protected async scope(s: KnowledgeScope): Promise<boolean> {
    return (await this.scopedConversationKey(s)) !== null;
  }
  private async scopedConversationKey(s: KnowledgeScope): Promise<string | null> {
    s = snapshot(s);
    validateScope(s); uuid(s.conversationId);
    const row = await this.result(this.db.from('odin_conversations').select('conversation_key,knowledge_channel,knowledge_account')
      .eq('business_id', s.businessId).eq('id', s.conversationId).maybeSingle());
    return row && row.conversation_key === await this.canonicalKey(s) &&
      (row.knowledge_channel === null || row.knowledge_channel === s.channel && row.knowledge_account === s.providerAccount) ? row.conversation_key : null;
  }
  protected async task(s: KnowledgeScope, row: any): Promise<KnowledgeTask | null> {
    if (!row) return null;
    if (row.business_id !== s.businessId || row.conversation_id !== s.conversationId ||
      row.knowledge_channel !== s.channel || row.knowledge_account !== s.providerAccount || row.task_type !== 'knowledge_async_v1')
      throw new Error('knowledge_database_scope_mismatch');
    const inbox = await this.result(this.db.from('odin_inbox').select('provider_event_id')
      .eq('business_id', s.businessId).eq('conversation_id', s.conversationId).eq('channel', s.channel)
      .eq('provider_scope', s.providerAccount).eq('id', row.knowledge_inbox_id).maybeSingle());
    if (!inbox) throw new Error('knowledge_database_ingress_missing');
    const binding = { scope: s, turnId: row.knowledge_turn_id, eventId: inbox.provider_event_id, sequence: Number(row.knowledge_sequence), input: captureInput(row.payload) };
    let stored: KnowledgeTask['result'] = null;
    if (row.knowledge_result) {
      try {
        stored = readStoredKnowledgeResult(row.knowledge_result);
        if (envelopeDigest(stored) !== row.knowledge_result_digest ||
          (stored.protocol === configuredResultProtocol && !configuredResultBound(stored, binding))) return null;
      } catch {
        return null;
      }
    }
    return snapshot({ id: row.id, turnId: row.knowledge_turn_id, eventId: inbox.provider_event_id, scope: s,
      sequence: Number(row.knowledge_sequence), acceptedAt: date(row.knowledge_accepted_at), expiresAt: date(row.knowledge_expires_at),
      input: binding.input, state: row.knowledge_state, revision: Number(row.task_revision), fence: Number(row.knowledge_fence),
      lease: row.knowledge_owner && row.knowledge_lease_until ? { owner: row.knowledge_owner, fence: Number(row.knowledge_fence), until: date(row.knowledge_lease_until) } : null,
      runAttempts: row.knowledge_run_attempts, maxRunAttempts: row.knowledge_max_runs,
      modelAttempts: row.knowledge_model_attempts, maxModelAttempts: row.knowledge_max_models,
      ...(row.knowledge_publication_v2 === true ? { publicationV2: true, finalOnly: Number(row.knowledge_fence) > row.knowledge_run_attempts } : {}),
      ...(row.finalizationOutcomeVersion === 1 ? { finalizationOutcomeV1: true } : {}),
      checkpoint: row.knowledge_checkpoint, result: stored,
      resultDigest: row.knowledge_result_digest });
  }
  private delivery(row: any): KnowledgeDelivery | null {
    return row ? snapshot({ id: row.id, taskId: row.knowledge_task_id, kind: row.knowledge_kind,
      key: row.delivery_key, text: row.artifact.text, state: row.knowledge_state, fence: Number(row.knowledge_fence),
      lease: row.knowledge_owner && row.knowledge_lease_until ? { owner: row.knowledge_owner, fence: Number(row.knowledge_fence), until: date(row.knowledge_lease_until) } : null,
      attempts: row.attempt_count, maxAttempts: row.knowledge_max_attempts,
      providerMessageId: row.provider_message_id, customerDelivery: 'UNCONFIRMED' }) : null;
  }
  private async transition(s: KnowledgeScope, taskId: string, command: string, args: Record<string, unknown> = {}): Promise<any> {
    s = snapshot(s);
    uuid(taskId);
    if (!(this.lifecycleV2 && ['settle_delivery','reject_delivery','defer_delivery'].includes(command)) && !await this.scope(s)) {
      // Scope rejection grants no execution authority. Terminalize an unleased
      // native row so invalid bindings cannot occupy every discovery slot.
      if(this.lifecycleV2 && command==='claim')await this.result(this.db.rpc('odin_transition_knowledge_v2',{
        p_business:s.businessId,p_conversation:s.conversationId,p_task:taskId,p_channel:s.channel,p_account:s.providerAccount,
        p_command:'reject_task',p_args:{},
      }));
      return null;
    }
    return this.result(this.transitionRequest(s, taskId, command, args));
  }
  private transitionRequest(s: KnowledgeScope, taskId: string, command: string, args: Record<string, unknown>) {
    return this.db.rpc(this.lifecycleV2?'odin_transition_knowledge_v2':'odin_transition_knowledge_v1', { p_business: s.businessId, p_conversation: s.conversationId,
      p_task: taskId, p_channel: s.channel, p_account: s.providerAccount, p_command: command,
      p_args: this.lifecycleV2 && ['claim','recover','finalize','finalize_outcome_v1','claim_delivery','withdraw_result','native_dispatch'].includes(command)
        ? { ...args, resultReaderVersion: 1 } : args });
  }
  private token(t: TaskToken | DeliveryToken) { requireId(t.owner); boundedInteger(t.fence, 1, Number.MAX_SAFE_INTEGER); return { owner: t.owner, fence: t.fence }; }
  private async receipt(s: KnowledgeScope, id: string, phase: 'finalize' | 'send', withdrawResult = false, boundScope = false) {
    const conversationKey = boundScope ? await this.scopedConversationKey(s) : null;
    if (boundScope && conversationKey === null) return null;
    const task = boundScope ? await this.readScopedTask(s, id) : await this.get(s, id);
    if (!task) return null;
    let candidate = task;
    if (withdrawResult) {
      if (!task.publicationV2 || !task.result?.sources.length) return null;
      const result = safeUnavailableKnowledge(task.input.language);
      candidate = { ...task, result, resultDigest: resultDigest(result) };
    }
    const approved = async () => {
      try { return await this.authority(candidate, phase); }
      catch (error) {
        if (error instanceof KnowledgeProviderUnavailable) throw error;
        // One storage interruption is no evidence against a verified answer:
        // evaluate the complete authority afresh once before refusing it.
        return this.authority(candidate, phase);
      }
    };
    try {
      if (!await approved()) return null;
    } catch (error) {
      // Not a refusal. The caller releases its lease and the durable row is
      // retried; the verified answer must not be replaced or terminated.
      if (error instanceof KnowledgeProviderUnavailable) throw error;
      if (!task.publicationV2 || !candidate.result?.sources.length) throw error;
      return null;
    }
    return { allowed: true, businessId: s.businessId, conversationId: s.conversationId, channel: s.channel,
      account: s.providerAccount, taskId: id, turnId: task.turnId, sequence: task.sequence,
      resultDigest: task.resultDigest, phase, checkedAt: new Date().toISOString(),
      ...(conversationKey !== null ? { conversationKey } : {}),
      ...(withdrawResult ? { withdrawResult: true } : {}) };
  }
  async withdrawFinal(s: KnowledgeScope, taskId: string, deliveryId: string) {
    if (!this.lifecycleV2) return null;
    uuid(deliveryId);
    const authority = await this.receipt(s, taskId, 'send', true);
    return authority ? this.task(s, await this.transition(s, taskId, 'withdraw_result', { deliveryId, authority })) : null;
  }
  async accept(s: KnowledgeScope, eventId: string, input?: KnowledgeInput,
    limits: { executionMs?: number; maxRunAttempts?: number; maxModelAttempts?: number } = {}): Promise<Acceptance> {
    s = snapshot(s);
    requireProviderId(eventId);
    input = input ? captureInput(input) : undefined; limits = snapshot(limits);
    if (!await this.scope(s)) throw new Error('knowledge_conversation_scope_mismatch');
    const data = await this.result(this.db.rpc('odin_accept_knowledge_turn_v1', {
      p_business: s.businessId, p_conversation: s.conversationId, p_channel: s.channel, p_account: s.providerAccount,
      p_event: eventId, p_input: input ?? null,
      p_execution_ms: boundedInteger(limits.executionMs ?? 40000, 1000, 120000),
      p_max_runs: boundedInteger(limits.maxRunAttempts ?? 3, 1, 5), p_max_models: boundedInteger(limits.maxModelAttempts ?? 4, 1, 8),
    }));
    const i = data.inbox;
    return snapshot({ identity: { turnId: i.knowledge_turn_id, eventId: i.provider_event_id, sequence: Number(i.knowledge_sequence),
      acceptedAt: date(i.knowledge_accepted_at), expiresAt: date(i.knowledge_expires_at), taskId: data.task?.id ?? null },
      task: await this.task(s, data.task), inserted: data.inserted });
  }
  async get(s: KnowledgeScope, id: string): Promise<KnowledgeTask | null> {
    s = snapshot(s);
    uuid(id); if (!await this.scope(s)) return null;
    return this.readScopedTask(s, id);
  }
  private async readScopedTask(s: KnowledgeScope, id: string) {
    uuid(id);
    return this.task(s, await this.result(this.db.from('odin_tasks').select('*').eq('business_id', s.businessId)
      .eq('conversation_id', s.conversationId).eq('knowledge_channel', s.channel).eq('knowledge_account', s.providerAccount)
      .eq('id', id).eq('task_type', 'knowledge_async_v1').not('knowledge_turn_id', 'is', null).maybeSingle()));
  }
  async claim(s: KnowledgeScope, id: string, owner: string, leaseMs: number) {
    s = snapshot(s);
    requireId(owner); boundedInteger(leaseMs, 1, 30000);
    return this.task(s, await this.transition(s, id, 'claim', { owner, leaseMs, finalizationOutcomeVersion: 1 }));
  }
  async renew(s: KnowledgeScope, t: TaskToken, leaseMs: number) { boundedInteger(leaseMs, 1, 30000); return Boolean(await this.transition(s, t.taskId, 'renew', { ...this.token(t), leaseMs })); }
  async ownsLease(s: KnowledgeScope, t: TaskToken): Promise<boolean> {
    validateScope(s); uuid(t.taskId); requireId(t.owner);
    // This checks only the live lease. Callers separately check current
    // conversation authority and freshness before using the evidence.
    const row = await this.result(this.db.from('odin_tasks').select('knowledge_lease_until,knowledge_expires_at')
      .eq('business_id', s.businessId).eq('conversation_id', s.conversationId).eq('knowledge_channel', s.channel)
      .eq('knowledge_account', s.providerAccount).eq('id', t.taskId).eq('task_type', 'knowledge_async_v1')
      .eq('knowledge_state', 'RUNNING').eq('knowledge_owner', t.owner).eq('knowledge_fence', t.fence).maybeSingle());
    const now = Date.now();
    return Boolean(row?.knowledge_lease_until && date(row.knowledge_lease_until) > now && date(row.knowledge_expires_at) > now);
  }
  async reserveModelAttempt(s: KnowledgeScope, t: TaskToken) { return Boolean(await this.transition(s, t.taskId, 'model_attempt', this.token(t))); }
  async checkpoint(s: KnowledgeScope, t: TaskToken, checkpoint: Checkpoint) { return Boolean(await this.transition(s, t.taskId, 'checkpoint', { ...this.token(t), checkpoint })); }
  async verified(s: KnowledgeScope, t: TaskToken, result: Parameters<KnowledgeLifecycleRepository['verified']>[2]) {
    if (result.protocol === configuredResultProtocol) {
      if (!this.authorityReaders || !this.lifecycleV2) return false;
      const parsed = readStoredKnowledgeResult(result);
      if (parsed.protocol !== configuredResultProtocol || !Array.isArray(parsed.configured)) throw Error('knowledge_unverified_result');
      return Boolean(await this.transition(s,t.taskId,'verified',{
        ...this.token(t), result: parsed, configuredResultBytes: configuredResultBytes(parsed), resultReaderVersion: 1,
      }));
    }
    return Boolean(await this.transition(s, t.taskId, 'verified', { ...this.token(t), result: captureVerified(result) }));
  }
  async fail(s: KnowledgeScope, t: TaskToken) { return Boolean(await this.transition(s, t.taskId, 'fail', this.token(t))); }
  async interrupt(s:KnowledgeScope,t:TaskToken) {
    return this.lifecycleV2?Boolean(await this.transition(s,t.taskId,'interrupt',this.token(t))):false;
  }
  async deferDelivery(s:KnowledgeScope,taskId:string,deliveryId:string) {
    return this.lifecycleV2?Boolean(await this.transition(s,taskId,'defer_delivery',{deliveryId})):false;
  }
  async rejectDelivery(s:KnowledgeScope,taskId:string,deliveryId:string) {
    return this.lifecycleV2?Boolean(await this.transition(s,taskId,'reject_delivery',{deliveryId})):false;
  }
  private async prepareFinalizationReceipt(s: KnowledgeScope, taskId: string, token: ReturnType<typeof this.token>, boundScope = false) {
    let authority = await this.receipt(s, taskId, 'finalize', false, boundScope);
    if (!authority && this.lifecycleV2) {
      const withdrawal = await this.receipt(s, taskId, 'finalize', true);
      if (withdrawal && await this.transition(s, taskId, 'withdraw_result', { ...token, authority: withdrawal }))
        authority = await this.receipt(s, taskId, 'finalize', false, boundScope);
    }
    return authority;
  }
  async finalize(s: KnowledgeScope, t: TaskToken) {
    s = snapshot(s);
    t = snapshot(t);
    const token = this.token(t);
    const authority = await this.prepareFinalizationReceipt(s, t.taskId, token);
    return authority ? this.delivery(await this.transition(s, t.taskId, 'finalize', { ...token, authority })) : null;
  }
  async finalizeWithOutcome(s: KnowledgeScope, t: TaskToken): Promise<KnowledgeFinalizationOutcome> {
    s = snapshot(s);
    t = snapshot(t);
    const args = this.token(t);
    // Receipt creation follows the final live authority check. The RPC
    // rechecks the captured canonical key under its conversation row lock.
    const authority = await this.prepareFinalizationReceipt(s, t.taskId, args, true);
    if (!authority) return { kind: 'REFUSED', reason: 'LIVE_AUTHORITY_UNAVAILABLE' };
    try {
      const { data: result, error } = await knowledgeDatabaseRead(
        this.transitionRequest(s, t.taskId, 'finalize_outcome_v1', { ...args, authority }));
      if (error && ['55P03', '40001', '40P01'].includes(error.code))
        return { kind: 'INFRASTRUCTURE_ROLLED_BACK' };
      if (error || result?.finalizationOutcomeVersion !== 1)
        return this.reconcileFinalization(s, t, authority);
      if (result.kind === 'ALREADY_COMMITTED') return { kind: 'ALREADY_COMMITTED' };
      if (result.kind === 'REFUSED' && finalizationRefusals.includes(result.reason as FinalizationRefusal))
        return { kind: 'REFUSED', reason: result.reason };
      const delivery = result.kind === 'COMMITTED' ? this.delivery(result.delivery) : null;
      if (delivery?.taskId === t.taskId && delivery.kind === 'final') return { kind: 'COMMITTED', delivery };
    } catch { /* The database may have committed even if the response was lost. */ }
    return this.reconcileFinalization(s, t, authority);
  }
  private async reconcileFinalization(s: KnowledgeScope, t: TaskToken, authority: { resultDigest: string | null; conversationKey?: string }): Promise<KnowledgeFinalizationOutcome> {
    try {
      const task = await this.get(s, t.taskId);
      if (task?.state === 'FINALIZED' && task.result && task.resultDigest === authority.resultDigest) {
        const row = await this.result(this.db.from('odin_outbox').select('delivery_key,recipient_key,artifact')
          .eq('business_id', s.businessId).eq('conversation_id', s.conversationId).eq('channel', s.channel)
          .eq('knowledge_task_id', t.taskId).eq('knowledge_kind', 'final').maybeSingle());
        if (row?.delivery_key === `knowledge:v1:${task.turnId}:final` &&
          row.recipient_key === authority.conversationKey && row.artifact?.requiresLiveAuthorization === true && row.artifact.text === task.result.text)
          return { kind: 'ALREADY_COMMITTED' };
      }
    } catch { /* A failed reconciliation read cannot prove whether the commit happened. */ }
    return { kind: 'INFRASTRUCTURE_AMBIGUOUS' };
  }
  async enqueueProgress(s: KnowledgeScope, id: string, text: string) {
    s = snapshot(s);
    if (!text.trim() || text.length > 240) throw new Error('knowledge_progress_bounds');
    return this.delivery(await this.transition(s, id, 'progress', { text }));
  }
  private async deliveryTask(s: KnowledgeScope, id: string, factual=false): Promise<string | null> {
    s = snapshot(s);
    uuid(id); validateScope(s); if (!factual && !await this.scope(s)) return null;
    const row = await this.result(this.db.from('odin_outbox').select('knowledge_task_id').eq('business_id', s.businessId)
      .eq('conversation_id', s.conversationId).eq('channel', s.channel).eq('id', id).maybeSingle());
    return row?.knowledge_task_id ?? null;
  }
  async claimDelivery(s: KnowledgeScope, id: string, owner: string, leaseMs: number) {
    s = snapshot(s);
    requireId(owner); boundedInteger(leaseMs, 1, 30000);
    const taskId = await this.deliveryTask(s, id); if (!taskId) return null;
    const authority = await this.receipt(s, taskId, 'send');
    return authority ? this.delivery(await this.transition(s, taskId, 'claim_delivery', { owner, leaseMs, deliveryId: id, authority })) : null;
  }
  async consumeConfiguredDispatch(s: KnowledgeScope, t: DeliveryToken, taskId: string, digest: string) {
    uuid(t.deliveryId);
    return this.lifecycleV2 && Boolean(await this.transition(s, taskId, 'native_dispatch', {
      ...this.token(t), deliveryId: t.deliveryId, resultDigest: digest,
    }));
  }
  async settleDelivery(s: KnowledgeScope, t: DeliveryToken, outcome: DeliveryOutcome) {
    s = snapshot(s);
    if (outcome.kind === 'API_ACCEPTED') requireProviderId(outcome.providerMessageId);
    t = snapshot(t); outcome = snapshot(outcome);
    const taskId = await this.deliveryTask(s, t.deliveryId,this.lifecycleV2);
    return taskId ? Boolean(await this.transition(s, taskId, 'settle_delivery', { ...this.token(t), deliveryId: t.deliveryId,
      outcome: outcome.kind, ...(outcome.kind === 'API_ACCEPTED' ? { providerMessageId: outcome.providerMessageId } :
        outcome.kind === 'DEFINITIVELY_UNSENT' ? { retryable: outcome.retryable, ...(this.lifecycleV2 && outcome.retryAfterMs!==undefined?{retryAfterMs:boundedInteger(outcome.retryAfterMs,0,60000)}:{}) } : {}) })) : false;
  }
  /** Bounded privileged discovery. Returned metadata is not execution authority;
   * every subsequent claim still checks canonical scope and the database fence. */
  async discoverWork(limit = 16): Promise<readonly { scope: KnowledgeScope; taskId: string }[]> {
    boundedInteger(limit, 1, 100);
    if(this.lifecycleV2)return snapshot(await this.result(this.db.rpc('odin_discover_knowledge_v2',{p_kind:this.authorityReaders?'authority_work':'work',p_limit:limit})));
    const rows = await this.result(this.db.from('odin_tasks')
      .select('id,business_id,conversation_id,knowledge_channel,knowledge_account')
      .eq('task_type', 'knowledge_async_v1').not('knowledge_turn_id', 'is', null).in('knowledge_state', ['ACCEPTED', 'RUNNING', 'VERIFIED'])
      .order('knowledge_expires_at', { ascending: true }).limit(limit));
    return snapshot(rows.map((row: any) => ({ taskId: row.id, scope: { businessId: row.business_id,
      conversationId: row.conversation_id, channel: row.knowledge_channel, providerAccount: row.knowledge_account } })));
  }
  async discoverDeliveries(limit = 16): Promise<readonly { scope: KnowledgeScope; taskId: string; deliveryId: string }[]> {
    boundedInteger(limit, 1, 100);
    if(this.lifecycleV2)return snapshot(await this.result(this.db.rpc('odin_discover_knowledge_v2',{p_kind:this.authorityReaders?'authority_delivery':'delivery',p_limit:limit})));
    const rows = await this.result(this.db.from('odin_outbox').select('id,business_id,conversation_id,channel,knowledge_task_id')
      .eq('knowledge_kind', 'final').in('knowledge_state', ['PENDING', 'FAILED', 'SENDING']).order('created_at', { ascending: true }).limit(limit));
    const work: { scope: KnowledgeScope; taskId: string; deliveryId: string }[] = [];
    for (const row of rows) {
      if (!row.knowledge_task_id) continue;
      const task = await this.result(this.db.from('odin_tasks').select('knowledge_account').eq('business_id', row.business_id)
        .eq('conversation_id', row.conversation_id).eq('knowledge_channel', row.channel).eq('id', row.knowledge_task_id).eq('task_type', 'knowledge_async_v1').not('knowledge_turn_id', 'is', null).maybeSingle());
      if (task) work.push({ deliveryId: row.id, taskId: row.knowledge_task_id, scope: { businessId: row.business_id,
        conversationId: row.conversation_id, channel: row.channel, providerAccount: task.knowledge_account } });
    }
    return snapshot(work);
  }
  async recover(s: KnowledgeScope): Promise<readonly KnowledgeTask[]> {
    s = snapshot(s);
    if (!await this.scope(s)) return [];
    const rows = await this.result(this.db.from('odin_tasks').select('id').eq('business_id', s.businessId)
      .eq('conversation_id', s.conversationId).eq('knowledge_channel', s.channel).eq('knowledge_account', s.providerAccount)
      .eq('task_type', 'knowledge_async_v1').not('knowledge_turn_id', 'is', null).in('knowledge_state', ['ACCEPTED', 'RUNNING', 'VERIFIED'])
      .order('knowledge_accepted_at', { ascending: true }).limit(100));
    const tasks: KnowledgeTask[] = [];
    for (const row of rows) { const task = await this.task(s, await this.transition(s, row.id, 'recover')); if (task) tasks.push(task); }
    // Delivery recovery is independent: expired SENDING must become UNCERTAIN,
    // including when its task is already FINALIZED or superseded.
    const deliveries = await this.result(this.db.from('odin_outbox').select('knowledge_task_id')
      .eq('business_id', s.businessId).eq('conversation_id', s.conversationId).eq('channel', s.channel)
      .eq('knowledge_state', 'SENDING').order('knowledge_lease_until', { ascending: true }).limit(100));
    for (const id of new Set<string>(deliveries.map((d: any) => d.knowledge_task_id))) await this.transition(s, id, 'recover');
    return snapshot(tasks);
  }
}
