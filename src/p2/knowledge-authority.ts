import { configuredResultBound, configuredResultProtocol, envelopeDigest, inventoryRevision } from './configured-result-envelope';
import { knowledgeDatabaseRead, knowledgeOperation } from './knowledge-operation';
import { knowledgeSourceRevision, SupabaseKnowledgeStorage, type KnowledgeService } from '../../knowledge';
import { cancellationPolicySnapshot, cancellationPolicySourceId } from '../ai/configured-cancellation-evidence';
import { configuredServiceEvidence } from '../ai/configured-service-evidence';
import { AUTHORITY_GENERATION_PIN_ID, BUSINESS_PROMPT_PIN_ID, businessPromptRevision, CORPUS_PIN_ID, SNAPSHOT_PIN_ID, isReservedPin, snapshotRevision } from './reference-snapshot';
import { safeUnavailableKnowledge, type KnowledgeAuthority, type KnowledgeTask } from './knowledge-lifecycle';
import type { KnowledgeDatabase } from './supabase-knowledge-lifecycle-repository';

/** Trusted backend dependency, never passed in a webhook or stored task input.
 * The implementation must use current authenticated provider ownership and real
 * channel eligibility, not a boolean copied out of a task/artifact. */
export interface KnowledgeProviderAuthority {
  canonicalConversationKey(task: KnowledgeTask): Promise<string | null>;
  eligible(task: KnowledgeTask): Promise<boolean>;
}
export async function knowledgeTurnCurrent(db: KnowledgeDatabase, task: KnowledgeTask,
  provider: KnowledgeProviderAuthority): Promise<boolean> {
  const scope = task.scope;
  const { data, error } = await knowledgeDatabaseRead(db.from('odin_conversations')
    .select('conversation_key,knowledge_channel,knowledge_account,knowledge_sequence')
    .eq('business_id', scope.businessId).eq('id', scope.conversationId).maybeSingle());
  if (error) throw new Error('knowledge_authority_read_failed');
  const key = await provider.canonicalConversationKey(task);
  return Boolean(data && key && key === data.conversation_key && data.knowledge_channel === scope.channel &&
    data.knowledge_account === scope.providerAccount && Number(data.knowledge_sequence) === task.sequence);
}

export async function knowledgeGenerationCurrent(db: KnowledgeDatabase, businessId: number, revision: string): Promise<boolean> {
  if (!/^[1-9][0-9]{0,15}$/u.test(revision)) return false;
  const { data, error } = await knowledgeDatabaseRead(db.rpc('odin_mixed_authority_generation_v1', { p_business: businessId }));
  return !error && String(data) === revision;
}

export async function readKnowledgeBusinessPrompt(db: KnowledgeDatabase, businessId: number, signal?: AbortSignal) {
  const query = db.from('businesses').select('id,custom_system_prompt').eq('id', businessId);
  const { data, error } = await knowledgeDatabaseRead((signal ? query.abortSignal(signal) : query).maybeSingle());
  if (error || !data || Number(data.id) !== businessId) return null;
  const prompt = String(data.custom_system_prompt ?? '');
  return { prompt, revision: businessPromptRevision(prompt) };
}

export async function knowledgeBusinessPromptCurrent(db: KnowledgeDatabase, businessId: number,
  sources: readonly {id: string; revision: string}[]): Promise<boolean> {
  const pin = sources.find(source => source.id === BUSINESS_PROMPT_PIN_ID);
  return !pin || (await readKnowledgeBusinessPrompt(db, businessId))?.revision === pin.revision;
}

export async function readKnowledgeCancellationPolicy(db: KnowledgeDatabase, businessId: number, signal?: AbortSignal) {
  const query = db.from('businesses')
    .select('id,allow_cancellation,cancellation_deadline_minutes,cancellation_fee_enabled,cancellation_fee_amount,cancellation_fee_currency')
    .eq('id', businessId);
  const { data, error } = await knowledgeDatabaseRead((signal ? query.abortSignal(signal) : query).maybeSingle());
  return error ? null : cancellationPolicySnapshot(businessId, data);
}

export async function knowledgeCancellationCurrent(db: KnowledgeDatabase, businessId: number,
  sources: readonly {id: string; revision: string}[]): Promise<boolean> {
  const pin = sources.find(source => source.id === cancellationPolicySourceId(businessId));
  return !pin || (await readKnowledgeCancellationPolicy(db, businessId))?.revision === pin.revision;
}

export function createKnowledgeAuthority(db: KnowledgeDatabase, sources: Pick<KnowledgeService, 'list'>,
  provider: KnowledgeProviderAuthority): KnowledgeAuthority {
  return async (task, phase) => {
    if (!task.result) return false;
    try {
      if (task.resultDigest !== envelopeDigest(task.result)) return false;
    } catch { return false; }
    const typed = task.result.protocol === configuredResultProtocol ? task.result : null;
    if (typed && !configuredResultBound(typed, task)) return false;
    // Stored verification flags alone grant nothing: live scope, watermark,
    // source-wide revisions/readiness and provider ownership must all match.
    const scope = task.scope;
    const read = () => knowledgeTurnCurrent(db, task, provider);
    if (!await read()) return false;
    if (!await provider.eligible(task)) return false;
    if (task.result.protocol === 'safe-unavailable-v1' && task.result.text !== safeUnavailableKnowledge(task.input.language).text) return false;
    const snapshotPin = task.result.sources.find(s => s.id === SNAPSHOT_PIN_ID);
    const corpusPin = task.result.sources.find(s => s.id === CORPUS_PIN_ID);
    const generationPin = task.result.sources.find(s => s.id === AUTHORITY_GENERATION_PIN_ID);
    if (generationPin && (typed || !corpusPin || !/^[1-9][0-9]{0,15}$/u.test(generationPin.revision))) return false;
    const promptPin = task.result.sources.find(s => s.id === BUSINESS_PROMPT_PIN_ID);
    if (promptPin && (!generationPin || !/^[a-f0-9]{64}$/u.test(promptPin.revision))) return false;
    const catalogId = `configured-services:${scope.businessId}`;
    const catalogPin = task.result.sources.find(s => s.id === catalogId);
    const policyId = cancellationPolicySourceId(scope.businessId);
    const policyPin = task.result.sources.find(s => s.id === policyId);
    if (policyPin && (!generationPin || !/^[a-f0-9]{64}$/u.test(policyPin.revision))) return false;
    const cited = task.result.sources.filter(s => !isReservedPin(s.id) && s.id !== catalogId && s.id !== policyId);
    if (snapshotPin && corpusPin || cited.some(s => s.id.includes(':'))) return false;
    // The virtual catalog pin belongs only to Evidence First. Reference
    // snapshot pins and typed configured results keep their own contracts.
    if (catalogPin && (typed || snapshotPin || corpusPin || !/^[a-f0-9]{64}$/u.test(catalogPin.revision))) return false;
    // Independent reads of current state, all after provider I/O and all before the
    // final turn check below. Reading them together only shortens the wait.
    const [live, catalogRead, generationCurrent, promptCurrent, policyCurrent] = await Promise.all([
      typed || snapshotPin || corpusPin || cited.length ? knowledgeOperation(()=>sources.list(scope.businessId)) : [],
      catalogPin ? knowledgeDatabaseRead(db.from('businesses').select('id,services').eq('id', scope.businessId).maybeSingle()) : null,
      !generationPin || knowledgeGenerationCurrent(db, scope.businessId, generationPin.revision),
      !promptPin || knowledgeBusinessPromptCurrent(db, scope.businessId, task.result.sources),
      !policyPin || knowledgeCancellationCurrent(db, scope.businessId, task.result.sources),
    ]);
    // Complete-snapshot results (Reference Knowledge verified absence / partial) carry the reserved pin SNAPSHOT_PIN_ID whose revision
    // is the digest of the exact source membership. Exact comparison, no timestamps: the tenant's live membership must be exactly the
    // pinned ready set (nothing added, removed, modified, newly ready, or still being extracted). Results without the pin: unchanged.
    if (typed) {
      const currentSources = live.filter(source => source.businessId === scope.businessId && source.status !== 'deleted');
      if (currentSources.some(source => source.status !== 'ready') ||
          inventoryRevision(currentSources.map(source => ({ id: source.id, revision: knowledgeSourceRevision(source) }))) !== typed.inventory.revision) return false;
      const { data, error } = await knowledgeDatabaseRead(db.rpc('odin_configured_result_current_v1', {
        p_business: scope.businessId, p_conversation: scope.conversationId, p_task: task.id, p_channel: scope.channel,
        p_account: scope.providerAccount, p_digest: task.resultDigest, p_history: false,
      }));
      if (error || data !== true) return false;
    }
    if (corpusPin) {
      // Complete answers: cited sources stay exact (loop below) AND the whole ready corpus must be the one the answer was derived from.
      const tenant = live.filter(s => s.businessId === scope.businessId);
      if (tenant.some(s => ['pending', 'processing', 'failed', 'error'].includes(s.status))) return false;
      const ready = tenant.filter(s => s.status === 'ready');
      if (snapshotRevision(ready.map(s => ({ id: s.id, revision: knowledgeSourceRevision(s) }))) !== corpusPin.revision) return false;
    }
    if (snapshotPin) {
      if (snapshotPin.revision !== snapshotRevision(cited)) return false;
      const tenant = live.filter(s => s.businessId === scope.businessId);
      if (tenant.some(s => ['pending', 'processing', 'failed', 'error'].includes(s.status))) return false;
      const ready = tenant.filter(s => s.status === 'ready');
      if (ready.length !== cited.length || snapshotRevision(ready.map(s => ({ id: s.id, revision: knowledgeSourceRevision(s) }))) !== snapshotPin.revision) return false;
    }
    for (const source of cited) {
      const matches = live.filter(s => s.id === source.id && s.businessId === scope.businessId && s.status === 'ready');
      if (matches.length !== 1 || knowledgeSourceRevision(matches[0]) !== source.revision) return false;
    }
    if (catalogPin) {
      const { data, error } = catalogRead!;
      if (error || !data || Number(data.id) !== scope.businessId) return false;
      const current = configuredServiceEvidence(scope.businessId, data.services);
      if (current?.sourceId !== catalogPin.id || current.version !== catalogPin.revision) return false;
    }
    if (!generationCurrent || !promptCurrent || !policyCurrent) return false;
    // Source checks follow provider I/O; do not reuse a preflight source snapshot.
    // Recheck after async evidence/provider reads. SQL then atomically rechecks
    // current watermark, lease, expiry and digest-bound receipt freshness.
    return await read();
  };
}

/** Production composition: source reads go directly to the tenant-scoped
 * Supabase repository, with no in-memory fallback on database errors. */
export function createDatabaseKnowledgeAuthority(db: KnowledgeDatabase, provider: KnowledgeProviderAuthority): KnowledgeAuthority {
  return createKnowledgeAuthority(db, new SupabaseKnowledgeStorage(db), provider);
}
