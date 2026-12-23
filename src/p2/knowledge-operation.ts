import { correctnessComputeMs, correctnessPolicy } from './correctness-first';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { KnowledgeTask } from './knowledge-lifecycle';
import { timeDurableWork } from './durable-knowledge-trace';

export const KNOWLEDGE_OPERATION_LIMITS = Object.freeze({ databaseMs:3000, eligibilityMs:5000, sendMs:5000, cycleMs:60000, deliveryMs:15000 });
const scope=new AsyncLocalStorage<{signal:AbortSignal;deadlineAt:number}>();
export function knowledgeOperationSignal():AbortSignal|undefined { return scope.getStore()?.signal; }
export function knowledgeOperationDeadline():number|undefined { return scope.getStore()?.deadlineAt; }
/** Host tick bound that can contain one whole task lifecycle of the longest configured window (execution, lifecycle
 * reserve, verified transition, finalize and send) plus intake recovery and discovery. Never below the original 60s. */
export function knowledgeCycleTimeoutMs(maxExecutionMs:number):number {
  if(!Number.isSafeInteger(maxExecutionMs)||maxExecutionMs<1000||maxExecutionMs>120000)throw new Error('knowledge_invalid_execution_limit');
  return Math.max(KNOWLEDGE_OPERATION_LIMITS.cycleMs,maxExecutionMs+2*KNOWLEDGE_OPERATION_LIMITS.databaseMs+1000);
}
export function knowledgeExecutionDeadline(task:Pick<KnowledgeTask,'acceptedAt'|'expiresAt'|'publicationV2'>):number {
  // Phase 7D: both 120 s policies derive the compute end from persisted acceptedAt only (v1 87 s, pool 93 s).
  const policy = correctnessPolicy(task);
  if (policy) return task.acceptedAt + correctnessComputeMs(policy);
  // Candidate allowance for final source checks, eligibility, send and
  // settlement, each separately bounded below. This is a scheduling reserve,
  // not a production latency percentile or a guarantee of successful delivery.
  return task.expiresAt-Math.min(15000,Math.max(1500,Math.floor((task.expiresAt-task.acceptedAt)*0.375)));
}
/** The provider could not be asked. This is not a denial: it grants no send
 * authority, and it says nothing against an already verified answer. Carries no
 * URL, token or provider text. */
export class KnowledgeProviderUnavailable extends Error {
  constructor(readonly reason: 'network' | 'timeout' | 'rate_limit' | 'provider_status') { super('knowledge_provider_unavailable'); }
}
export async function knowledgeOperation<T>(work:(signal:AbortSignal)=>PromiseLike<T>,options:{
  signal?:AbortSignal;deadlineAt?:number;timeoutMs?:number;independent?:boolean;factualResult?:boolean;
}={}):Promise<T> {
  const parent=options.independent?undefined:scope.getStore();
  const controller=new AbortController();
  const signal=AbortSignal.any([controller.signal,...(parent?[parent.signal]:[]),...(options.signal?[options.signal]:[])]);
  const deadlineAt=Math.min(parent?.deadlineAt??Infinity,options.deadlineAt??Infinity,Date.now()+(options.timeoutMs??KNOWLEDGE_OPERATION_LIMITS.databaseMs));
  let timer:ReturnType<typeof setTimeout>|undefined;let aborted:(()=>void)|undefined;
  try {
    if(signal.aborted || Date.now()>=deadlineAt)throw new Error('knowledge_operation_stopped');
    return await scope.run({signal,deadlineAt},async()=>{
      const stopped=new Promise<never>((_,reject)=>{
        aborted=()=>reject(new Error('knowledge_operation_stopped'));signal.addEventListener('abort',aborted,{once:true});
        timer=setTimeout(()=>controller.abort(),Math.max(1,deadlineAt-Date.now()));
      });
      const value=await Promise.race([Promise.resolve().then(()=>{
        if(signal.aborted || Date.now()>=deadlineAt)throw new Error('knowledge_operation_stopped');
        return work(signal);
      }),stopped]);
      // A response already received may record a fact after its send deadline;
      // it never authorizes another operation. Timed-out races still reject.
      if(!options.factualResult && (signal.aborted || Date.now()>=deadlineAt))throw new Error('knowledge_operation_stopped');
      return value;
    });
  } finally {
    if(timer)clearTimeout(timer);if(aborted)signal.removeEventListener('abort',aborted);controller.abort();
  }
}
export function knowledgeDatabaseRead<T=any>(query:any):Promise<T> {
  return timeDurableWork('database_operation', () =>
    knowledgeOperation<T>(signal=>typeof query.abortSignal==='function'?query.abortSignal(signal):query));
}
