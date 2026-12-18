/** Bridge independently audited grounded-draft evidence to the existing durable mixed envelope.
 * No network, persistence, money or delivery. The host still checks freshness and scope. */
import type { AuthorityPack, AuditWire, Sentence } from '../experimental/grounded-draft/types';
import { hasServiceName } from '../ai/source-aware-service-proposal';
import { groundedNumbers } from '../experimental/knowledge-reference/text-checks';
import { configuredCorrectionText } from '../experimental/grounded-draft/localization';
import { configuredValueStated } from '../experimental/grounded-draft/gate';
import type { Decision } from '../experimental/grounded-draft/decide';
import { configuredInputRevision, configuredResultProtocol, inventoryRevision, obligationIdentity, pinKey, readStoredKnowledgeResult, type ConfiguredResult, type ConfiguredCoverage } from './configured-result-envelope';
import { captureVerified, type KnowledgeTask } from './knowledge-lifecycle';
import type { MixedAuthority } from './mixed-reference-authority';
import type { RequirementInventory } from './mixed-requirement-inventory';

function configuredRow(pack: AuthorityPack, plan: MixedAuthority, pin: MixedAuthority['facts'][number]) {
  const rows = pack.configured.filter(row => row.serviceName === plan.serviceName.trim() &&
    row.attribute === pin.attribute && row.value === pin.value && row.unit === (pin.attribute === 'price' ? pin.currency : 'min'));
  return rows.length === 1 ? rows[0] : undefined;
}

/** Replace a number-bearing correction only when the exact authenticated request span
 * contains the extra numbers and the original cites and states a single bound catalog fact.
 * Customer numbers select a rewrite, never supply content to the rewritten sentence. */
export function mixedConfiguredCorrection(task: KnowledgeTask, plan: MixedAuthority, inventory: RequirementInventory,
  pack: AuthorityPack, sentence: Sentence, uncited: readonly number[]): string | null {
  if (pack.businessId !== task.scope.businessId || sentence.refs.length !== 1) return null;
  const row = pack.configuredByRef.get(sentence.refs[0]);
  if (!row || !hasServiceName(sentence.text, row.serviceName) || !configuredValueStated(sentence.text, pack, row, true)) return null;
  const obligation = inventory.meaning.requirements.find(requirement => requirement.kind === row.attribute &&
    plan.facts.some(pin => pin.businessId === task.scope.businessId && pin.serviceId === requirement.serviceId &&
      pin.attribute === requirement.kind && configuredRow(pack, plan, pin) === row));
  if (!obligation) return null;
  const premiseNumbers = groundedNumbers(obligation.text, pack.language);
  return uncited.every(number => premiseNumbers.has(number)) ? configuredCorrectionText(row, pack.language) : null;
}

export function groundedMixedPublication(task: KnowledgeTask, plan: MixedAuthority, inventory: RequirementInventory,
  documents: readonly {id:string;revision:string}[], pack: AuthorityPack, audit: AuditWire, decision: Decision): ConfiguredResult | null {
  const requirements = inventory.meaning.requirements;
  if (!decision.text || decision.outcome === 'fallback' || requirements.length !== audit.needs.length ||
      requirements.length !== decision.needs.length || !requirements.every((_,i) => audit.needs.some(n=>n.id===`A${i+1}`))) return null;
  const rows: ConfiguredCoverage[] = [];
  let region = 0;
  const configured: (typeof plan.facts)[number][] = [];
  for (const [i, requirement] of requirements.entries()) {
    const id = `A${i+1}`;
    const need = audit.needs.find(n=>n.id===id)!;
    const resolution = decision.needs.find(n=>n.id===id)?.resolution;
    if (!resolution) return null;
    const sentences = decision.published.filter(s=>need.coveredBy.includes(s.index));
    const refs = [...new Set(sentences.flatMap(s=>s.refs))];
    const verified = resolution === 'published' && need.availability === 'available';
    let identity: string, pins: string[] = [];
    if (requirement.kind !== 'documentary') {
      const idx = plan.facts.findIndex(f=>f.attribute===requirement.kind && f.serviceId===requirement.serviceId);
      if (idx<0) return null;
      const pin = plan.facts[idx]; identity = plan.configuredIdentities[idx];
      const row = configuredRow(pack, plan, pin);
      if (!row || refs.some(r=>r!==row.ref)) return null;
      if (verified) {
        const factSentences=sentences.filter(s=>s.refs.includes(row.ref));
        if (!refs.includes(row.ref) || !need.material.includes(row.ref) || !factSentences.every(s=>configuredValueStated(s.text,pack,row,true))) return null;
        configured.push(pin); pins = [pinKey(pin.serviceId+':'+pin.attribute,'configured')];
      } else if (refs.length) return null;
    } else {
      if (plan.regions[region] !== requirement.text || requirement.text.length>145) return null;
      identity = obligationIdentity({subject:requirement.text,attribute:'description',scope:`documentary:${region++}`,qualifiers:[],authority:'documentary'});
      // An audited documentary sentence must not smuggle a configured claim or a calculation into a documentary pin.
      if (refs.some(r=>!r.startsWith('E'))) return null;
      const sourceIds = refs.map(r=>pack.corpus.evidence.byRef.get(r)?.sourceId);
      if (sourceIds.some(id=>!documents.some(d=>d.id===id))) return null;
      if (verified) {
        if (!refs.length || !refs.every(r=>need.material.includes(r))) return null;
        pins = [...new Set(sourceIds)].map(id=>pinKey(id!,'documentary'));
      }
    }
    rows.push(verified ? {identity,state:'verified',pins,reason:'none'} : {identity,state:'unresolved',pins:[],reason:resolution==='withheld_conflict'?'conflict':need.availability==='absent'?'missing_authority':'unverified'});
  }
  // Every non-social published sentence must be attached to exactly one independently audited host need.
  if (decision.published.some(s=>!s.social && audit.needs.filter(n=>n.coveredBy.includes(s.index)).length!==1)) return null;
  if (!rows.some(r=>r.state==='verified')) return null;
  const result: ConfiguredResult = {protocol:configuredResultProtocol, text:decision.text, independentlyVerified:true,
    completeRequiredFacts:rows.every(r=>r.state==='verified'), binding:{scope:task.scope,turnId:task.turnId,sequence:task.sequence,eventId:task.eventId,inputRevision:configuredInputRevision(task.input)},
    configured, sources:documents, inventory:{revision:inventoryRevision(documents),catalogRevision:plan.catalogRevision,generation:plan.generation}, coverage:rows};
  try { readStoredKnowledgeResult(result); return result; } catch { return null; }
}

/** Catalog-only contextual requests retain the existing catalog-pin authority at finalization and send.
 * Only complete, independently audited configured facts for the sealed service/attributes may leave this bridge. */
export function groundedCatalogPublication(task: Pick<KnowledgeTask,'scope'>,
  bound: Readonly<{serviceName:string;attributes:readonly ('price'|'duration')[]}>,
  pin: Readonly<{sourceId:string;version:string}>, pack: AuthorityPack, audit: AuditWire, decision: Decision) {
  if (pack.businessId!==task.scope.businessId || pack.corpus.sources.length || pin.sourceId!==`configured-services:${task.scope.businessId}` ||
      !/^[a-f0-9]{64}$/u.test(pin.version) || decision.outcome!=='complete' || !decision.text ||
      bound.attributes.length!==audit.needs.length || bound.attributes.length!==decision.needs.length) return null;
  const used = new Set<string>();
  for (const [i,attribute] of bound.attributes.entries()) {
    const matching=pack.configured.filter(r=>r.serviceName===bound.serviceName.trim() && r.attribute===attribute);
    if (matching.length!==1) return null;
    const row=matching[0], id=`A${i+1}`, need=audit.needs.find(n=>n.id===id);
    if (!need || need.availability!=='available' || need.verdict!=='complete' || decision.needs.find(n=>n.id===id)?.resolution!=='published' ||
        !need.material.includes(row.ref) || need.material.some(r=>r!==row.ref)) return null;
    const sentences=decision.published.filter(s=>need.coveredBy.includes(s.index));
    if (!sentences.length || !sentences.every(s=>s.refs.length===1 && s.refs[0]===row.ref &&
        hasServiceName(s.text,bound.serviceName) && configuredValueStated(s.text,pack,row,true))) return null;
    used.add(row.ref);
  }
  if (used.size!==bound.attributes.length || decision.published.some(s=>!s.social &&
      (s.refs.length!==1 || !used.has(s.refs[0]) || audit.needs.filter(n=>n.coveredBy.includes(s.index)).length!==1))) return null;
  return captureVerified({protocol:'evidence-first-v2',independentlyVerified:true,completeRequiredFacts:true,text:decision.text,
    sources:[{id:pin.sourceId,revision:pin.version}]});
}
