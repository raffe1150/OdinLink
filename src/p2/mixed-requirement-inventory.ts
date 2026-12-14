/** Inert host-only foundation. No provider, persistence or publication entry point.
 * Never serialize the inventory to a model or log it. IDs denote proposed needs only. */
import { createHash, createHmac } from 'node:crypto';
import type { KnowledgeSource } from '../../knowledge';
import { validateConfiguredSemantic } from '../ai/configured-service-semantics';
import { captureInput, requireId, requireProviderId, snapshot, validateScope, type KnowledgeTask } from './knowledge-lifecycle';
import { inventoryRevision } from './configured-result-envelope';
import { prepareMixedAuthority, type MixedAuthorityReader } from './mixed-reference-authority';
import { admit } from './reference-knowledge-executor';

export const INVENTORY_PROTOCOL = 'mixed-inventory-v1' as const;
type HostInput = Readonly<{
  protocol: typeof INVENTORY_PROTOCOL;
  task: KnowledgeTask; // trusted durable claim, never a provider-supplied scope or turn
  catalog: unknown;
}>;
export type InventoryInput = HostInput & Readonly<{
  generationBefore: number;
  generationAfter: number;
  documents: readonly KnowledgeSource[];
  limits: Parameters<typeof admit>[2];
  reader: MixedAuthorityReader;
  indexedInventory?: boolean;
}>;

// Fixed positional arrays only. UTF-8 JSON retains delimiters, whitespace and Unicode distinctions.
type Field = string | number | null | readonly Field[];
const revision = (fields: readonly Field[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
function mac(secret: string, purpose: 'requirement' | 'execution', fields: readonly Field[]) {
  const key = createHmac('sha256', secret).update('odinlink/' + INVENTORY_PROTOCOL + '/' + purpose).digest();
  return createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');
}

function authenticate(secret: string, host: HostInput) {
  const { task, catalog } = host;
  if (host.protocol !== INVENTORY_PROTOCOL || !secret || task.publicationV2 !== true ||
      !Number.isSafeInteger(task.sequence) || task.sequence < 1) return null;
  validateScope(task.scope);
  requireId(task.turnId);
  requireProviderId(task.eventId);
  const { businessId, channel, providerAccount, conversationId } = task.scope;
  const input = captureInput(task.input);
  const semantic = input.semantic;
  if (!semantic?.otherNeeds || !semantic.requirements) return null;
  const checked = validateConfiguredSemantic(secret, { businessId, channel, account:providerAccount,
    conversationId, eventId:task.eventId }, input, semantic, catalog);
  if (!checked.ok || !checked.request.requirements) return null;
  const questionRevision = revision(['question-v1', input.question]);
  const history = input.history.map(({role,content}) => ({role,content}));
  const premise = semantic.premise;
  const contextRevision = revision(['context-v1', input.language, history.map(h => [h.role,h.content]),
    semantic.serviceId, semantic.anchorSource, semantic.anchor, premise ?
      [premise.quote,premise.role,premise.amount,premise.unit,premise.comparison,premise.certainty] : null]);
  const scope = [businessId, channel, providerAccount, conversationId, task.turnId, task.sequence, task.eventId];
  const requirements = checked.request.requirements.map(({ kind, start, end }) => {
    const serviceId = kind === 'documentary' ? null : semantic.serviceId;
    const id = mac(secret, 'requirement', [scope, questionRevision, contextRevision, start, end, kind, serviceId]);
    return { id, kind, start, end, text:input.question.slice(start,end), serviceId } as const;
  });
  if (new Set(requirements.map(r => r.id)).size !== requirements.length) return null;
  const meaning = snapshot({ question:input.question, questionRevision, contextRevision, language:input.language,
    history:Object.freeze(history), anchor:semantic.anchor, anchorSource:semantic.anchorSource, ...(premise ? { premise } : {}), requirements:Object.freeze(requirements) } as const);
  return { meaning, request:checked.request, sealedCatalogRevision:semantic.catalogRevision };
}

/** Repeated wording may have distinct coordinates. Existing execution gates can still refuse it. */
export function semanticRequirements(secret: string, host: HostInput) {
  try { return authenticate(secret,host)?.meaning ?? null; } catch { return null; }
}

const issued = new WeakSet<object>();

/** Supply the complete tenant reads bracketed by the host's monotonic generation.
 * Reuse the current admission and mixed vetoes. This does not grant a spend or publication permit. */
export function buildRequirementInventory(secret: string, host: InventoryInput) {
  try {
    const { task, catalog, documents, generationBefore:generation, generationAfter, limits, reader } = host;
    if (!Number.isSafeInteger(generation) || generation < 1 || generation !== generationAfter ||
        ![limits.remainingMs, limits.maximumRequestNanoUsd, limits.maximumTurnNanoUsd].every(n => Number.isSafeInteger(n) && n > 0) ||
        documents.some(d => d.status !== 'ready' && d.status !== 'deleted')) return null;
    const authenticated = authenticate(secret,host);
    if (!authenticated) return null;
    const { meaning, request, sealedCatalogRevision } = authenticated;
    const plan = prepareMixedAuthority(task,catalog,generation,{
      ...reader, requirePartition:true, configuredRequest:() => request,
    }, host.indexedInventory === true);
    if (!plan?.configuredRequirements) return null;
    const { records } = admit(task,documents,limits);
    if (!records?.length) return null;
    const pins = records.map(record => {
      requireId(record.id);
      if (!record.revision || !/^[a-f0-9]{64}$/u.test(record.revision) ||
          plan.sources.some(source => source.id === record.id)) throw Error('inventory_invalid_pin');
      return { id:record.id, revision:record.revision } as const;
    }).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (new Set(pins.map(p => p.id)).size !== pins.length) return null;
    const documentaryRevision = inventoryRevision(pins);
    const configured = plan.facts.map((pin,i) => ({ sourceId:plan.sources[i].id, pin } as const));
    const executionId = mac(secret,'execution',[meaning.requirements.map(r => r.id),
      sealedCatalogRevision,plan.catalogRevision,documentaryRevision,generation,
      configured.map(({sourceId,pin}) => [sourceId,pin.serviceId,pin.attribute,pin.revision])]);
    const inventory = snapshot({ protocol:INVENTORY_PROTOCOL, executionId, meaning,
      evidence:{ generation, sealedCatalogRevision, catalogRevision:plan.catalogRevision,
        configured:Object.freeze(configured), documents:Object.freeze(pins), documentaryRevision } } as const);
    issued.add(inventory);
    return inventory;
  } catch { return null; }
}

export type RequirementInventory = NonNullable<ReturnType<typeof buildRequirementInventory>>;

/** Compare one complete ordered reference vector at a time, including explicitly unresolved needs.
 * The host supplies the original execution ID and freshly rebuilt inventory, never values claimed by a model.
 * Matching proves correspondence only. Keep live source, ownership and publication checks. */
export function referencesMatchInventory(current: RequirementInventory, executionId: string,
  references: unknown): boolean {
  if (!issued.has(current) || executionId !== current.executionId || !Array.isArray(references)) return false;
  const rows = current.meaning.requirements;
  return references.length === rows.length &&
    rows.every((row,i) => Object.hasOwn(references,i) && row.id === references[i]);
}
