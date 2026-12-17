/** Bridge independently audited grounded-draft evidence to the existing durable mixed envelope.
 * No network, persistence, money or delivery. The host still checks freshness and scope. */
import type { AuthorityPack, AuditWire } from '../experimental/grounded-draft/types';
import { numbersIn } from '../experimental/knowledge-reference/text-checks';
import type { Decision } from '../experimental/grounded-draft/decide';
import { configuredInputRevision, configuredResultProtocol, inventoryRevision, obligationIdentity, pinKey, readStoredKnowledgeResult, type ConfiguredResult, type ConfiguredCoverage } from './configured-result-envelope';
import type { KnowledgeTask } from './knowledge-lifecycle';
import type { MixedAuthority } from './mixed-reference-authority';
import type { RequirementInventory } from './mixed-requirement-inventory';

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
      const row = pack.configured.find(r=>r.serviceName===plan.serviceName.trim() && r.attribute===pin.attribute && r.value===pin.value && r.unit===(pin.attribute==='price'?pin.currency:'min'));
      if (!row || refs.some(r=>r!==row.ref)) return null;
      if (verified) {
        const factSentences=sentences.filter(s=>s.refs.includes(row.ref));
        if (!refs.includes(row.ref) || !need.material.includes(row.ref) || !factSentences.every(s=>{
          const amounts=numbersIn(s.text,[pack.language]);
          return amounts.has(pin.value) && (pin.attribute!=='price' || s.text.split(/[^A-Z]+/u).includes(pin.currency));
        })) return null;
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
