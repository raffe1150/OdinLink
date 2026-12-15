import { runOptionalDiagnostic } from '../ai/business-information-timing';
import { approvedWaitingText, waitingLanguage, waitingText, waitingTopic, type WaitingStage } from './smart-waiting-presentation';
import type { KnowledgeTask, DeliveryOutcome } from './knowledge-lifecycle';
import type { NativeKnowledgeProgressAuthority } from './knowledge-progress-authority';

export type WaitingControls=Readonly<{enabled:boolean;delayMs:number}>;
export function smartWaitingControls(env:NodeJS.ProcessEnv=process.env):WaitingControls {
  const raw=env.ODINLINK_SMART_WAITING_DELAY_MS;
  const delay=raw===undefined?5000:Number(raw);
  // Invalid optional configuration disables waiting; never breaks Knowledge.
  const valid=Number.isSafeInteger(delay)&&delay>=1000&&delay<=10000 && (raw===undefined||/^\d+$/u.test(raw));
  return Object.freeze({enabled:valid&&env.ODINLINK_SMART_WAITING==='true',delayMs:valid?delay:5000});
}
/** Phase 7A.1: an owner-scoped acknowledgement anchored to the ORIGINAL accepted customer turn (not a stage or a worker restart). */
export const ACCEPTED_TURN_WAITING_MS=15_000;
export type WaitingAnchor=Readonly<{anchorAt:number;targetMs:number;requireCheckpoint?:boolean;enabled:()=>boolean}>;
export type WaitingHandle={checkpoint?(ok:boolean):void;progress(stage:WaitingStage|null,labels?:readonly string[]):void;stop():void};
export type WaitingSchedule=(run:()=>void,delayMs:number)=>()=>void;
const schedule:WaitingSchedule=(run,ms)=>{const timer=setTimeout(run,ms);timer.unref();return ()=>clearTimeout(timer);};
const idle:WaitingHandle={progress:()=>{},stop:()=>{}};
/** Small bounded side task, not a queue. All claim/dedup authority stays durable.
 * No promise from this module is awaited by execution or final publication. */
export class SmartWaitingCoordinator {
  private active=new Set<()=>void>();private pending=new Set<Promise<void>>();private stopped=false;
  private variants=new Map<string,number>();
  constructor(private readonly options:{controls:()=>WaitingControls;authority:NativeKnowledgeProgressAuthority;
    send:(target:NonNullable<Awaited<ReturnType<NativeKnowledgeProgressAuthority['dispatchTarget']>>>,text:string,signal:AbortSignal)=>Promise<DeliveryOutcome>;
    schedule?:WaitingSchedule;diagnostic?:(event:{stage:string;turnId:string;channel:string;outcome?:string;durationMs?:number})=>unknown}){}
  private controls(){try{const c=this.options.controls();return Number.isSafeInteger(c.delayMs)&&c.delayMs>=1000&&c.delayMs<=10000?c:{enabled:false,delayMs:5000};}catch{return {enabled:false,delayMs:5000};}}
  private event(task:KnowledgeTask,stage:string,outcome?:string){runOptionalDiagnostic(()=>this.options.diagnostic?.({stage,turnId:task.turnId,channel:task.scope.channel,durationMs:Math.max(0,Date.now()-task.acceptedAt),...(outcome?{outcome}:{})}));}
  /** Without an anchor: the existing globally configured behaviour (delay from the first reported stage). With an anchor: the
   * acknowledgement is due at anchorAt + targetMs (a recovered worker past that time attempts at once), gated by the anchor's own
   * enabled() instead of the global flag. Durable claim, authority and dedup rules are identical for both. */
  begin(task:KnowledgeTask,parent:AbortSignal,anchor?:WaitingAnchor):WaitingHandle {
    const enabled=()=>{if(!anchor)return this.controls().enabled;try{return anchor.enabled()===true;}catch{return false;}};
    const anchored=!!anchor&&Number.isSafeInteger(anchor.anchorAt)&&Number.isSafeInteger(anchor.targetMs)&&anchor.targetMs>=1000&&anchor.targetMs<=30_000;
    if(anchor&&!anchored)return idle;
    if(this.stopped||!enabled()||parent.aborted||!task.lease||task.state!=='RUNNING'||!waitingLanguage(task.input.language))return idle;
    const abort=new AbortController();const token={taskId:task.id,owner:task.lease.owner,fence:task.fence};
    let cancel:(()=>void)|undefined;let attempted=false;let stage:WaitingStage|null=null;let labels:readonly string[]=[];
    let checkpointReady = !anchor?.requireCheckpoint, due = false, enteredTransport = false;
    this.event(task,'waiting_selected');
    const stop=()=>{if(abort.signal.aborted)return;
      if(!enteredTransport)this.event(task,'waiting_cancelled');
      cancel?.();cancel=undefined;abort.abort();parent.removeEventListener('abort',stop);this.active.delete(stop);};
    parent.addEventListener('abort',stop,{once:true});this.active.add(stop);
    const work=async()=>{
      if(!stage||attempted||abort.signal.aborted||!enabled())return;
      if(this.pending.size>=2||task.expiresAt-Date.now()<4000){
        this.event(task,'waiting_dispatch_refused',this.pending.size>=2?'capacity':'headroom');
        return;
      }
      const phase=stage;attempted=true;this.event(task,'waiting_attempt');
      let claim:Awaited<ReturnType<NativeKnowledgeProgressAuthority['claim']>>=null;
      let deliveredOutcome:DeliveryOutcome|undefined;
      try {
        // Retry/recovery must reuse the original approved wording exactly.
        const stored=await this.options.authority.existingText(task.scope,task.id);
        const key=`${task.scope.businessId}:${task.scope.channel}:${task.input.language}`;
        let variant=task.sequence%3;if(this.variants.get(key)===variant)variant=(variant+1)%3;
        let text=stored;
        if(text===null){text=waitingText(task.input.language,phase,waitingTopic(labels),variant);this.variants.delete(key);this.variants.set(key,variant);
          if(this.variants.size>128)this.variants.delete(this.variants.keys().next().value!);}
        if(!text||!approvedWaitingText(task.input.language,text,phase)||stage!==phase||abort.signal.aborted||!enabled()){
          this.event(task,'waiting_dispatch_refused'); return;
        }
        const active = () => stage===phase && !abort.signal.aborted && enabled() && task.expiresAt-Date.now()>=4000;
        claim=await this.options.authority.claim(task.scope,token,text,abort.signal,anchor ? 5000 : 3000,
          anchor ? { active, observe: name => this.event(task,name) } : undefined);
        if(!claim)return;
        this.event(task,'waiting_claimed');
        const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(Math.max(1,claim.until-Date.now()))]);
        const target=await this.options.authority.dispatchTarget(task.scope,claim,signal,!!anchor);
        if(!target||stage!==phase||signal.aborted||!enabled()||Date.now()>=claim.until){
          this.event(task,'waiting_dispatch_refused');
          deliveredOutcome={kind:'DEFINITIVELY_UNSENT',retryable:false};
        } else {
          enteredTransport=true;
          deliveredOutcome=await this.options.send(target,claim.text,signal);
          this.event(task,'waiting_transport_result',deliveredOutcome.kind);
        }
        const settled=await this.options.authority.settle(task.scope,claim,deliveredOutcome);
        this.event(task,'waiting_settlement_result',settled?'confirmed':'unconfirmed');
        if(!settled)this.event(task,'waiting_settlement_unconfirmed');
      } catch {
        // Optional waiting failure cannot alter a model, verifier or final send.
        this.event(task,'waiting_failed');
        if(claim){
          const outcome:DeliveryOutcome=deliveredOutcome ?? (enteredTransport ? {kind:'AMBIGUOUS'} : {kind:'DEFINITIVELY_UNSENT',retryable:false});
          if(!deliveredOutcome)this.event(task,enteredTransport?'waiting_transport_result':'waiting_dispatch_refused',outcome.kind);
          let settled=false;
          try { settled=await this.options.authority.settle(task.scope,claim,outcome); } catch { /* no transport retry */ }
          this.event(task,'waiting_settlement_result',settled?'confirmed':'unconfirmed');
          if(!settled)this.event(task,'waiting_settlement_unconfirmed');
        }
      }
    };
    const start = () => {
      if (!due || !stage || attempted || abort.signal.aborted) return;
      if (!checkpointReady) { this.event(task,'waiting_checkpoint_pending'); return; }
      due=false;
      let pending:Promise<void>;
      pending=work().finally(()=>this.pending.delete(pending));
      this.pending.add(pending);
    };
    return {
      checkpoint: ok => {
        if (!ok) { this.event(task,'waiting_checkpoint_refused'); stop(); return; }
        if (abort.signal.aborted) return;
        checkpointReady=true;
        start();
      },
      progress:(next,context=[])=>{
        if(abort.signal.aborted)return;
        stage=next; labels=context.slice(0,8);
        if (anchor && !next) { stop(); return; }
        if(!next || attempted || cancel || due)return;
        this.event(task,'waiting_timer_armed');
        cancel=(this.options.schedule||schedule)(()=>{
          cancel=undefined;
          if(abort.signal.aborted || !stage)return;
          this.event(task,'waiting_due');
          due=true;
          start();
        },anchor?Math.max(0,Math.min(anchor.targetMs,anchor.anchorAt+anchor.targetMs-Date.now())):this.controls().delayMs);
      },stop};
  }
  stop(){this.stopped=true;for(const stop of [...this.active])stop();}
  async drain(){await Promise.allSettled([...this.pending]);}
}
