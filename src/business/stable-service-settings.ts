export type EditableService = { name: string; durationMinutes: number; price: number | null; currency: string; active: boolean };

export class ServiceSettingsError extends Error {}

type AliasKey = 'aliases' | 'serviceAliases' | 'service_aliases';
const aliasKeys: readonly AliasKey[] = ['aliases', 'serviceAliases', 'service_aliases'];
export type StoredService = Partial<EditableService> & {
  id?: string | number; serviceId?: string | number; service_id?: string | number; name: string; businessId?: number; business_id?: number; bookable?: boolean;
} &
  Partial<Record<AliasKey, readonly string[]>>;
export type Selector = Readonly<{ id: string } | { legacyName: string }>;
type SubmittedService = Readonly<{ id?: unknown; legacyName?: unknown; businessId?: unknown; business_id?: unknown }>;
export type StableService = Readonly<EditableService & { id: string } &
  Pick<StoredService, 'serviceId' | 'service_id' | 'businessId' | 'business_id' | 'bookable'> &
  Partial<Record<AliasKey, readonly string[]>>>;

const label = (name: string) => name.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9:_-]{1,128}$/u.test(id);
const reject = (reason: string): never => { throw new ServiceSettingsError(reason); };

function storedId(row: StoredService): string | undefined {
  const values = [row.id, row.serviceId, row.service_id]
    .filter(value => value != null && (typeof value !== 'string' || value.trim() !== ''))
    .map(value => typeof value === 'string' ? value.trim()
      : Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : value);
  if (!values.every(validId) || new Set(values).size > 1) return reject('invalid_stored_service_id');
  return values[0];
}

/** Dashboard read mapping. The existing update serializer passes
 * service entries through, so ordinary edits can retain the original binding. */
export function bindDashboardService(row: StoredService, normalized: EditableService): EditableService & Selector {
  const id = storedId(row);
  return id === undefined ? { ...normalized, legacyName: row.name } : { ...normalized, id };
}

/** Reconciliation step after the existing editable-field normalizer.
 * A caller must persist with the generation of the authoritative loaded catalog.
 */
export function reconcileServiceSettings(tenant: number, stored: readonly StoredService[],
  submitted: readonly SubmittedService[], normalized: readonly EditableService[], removed: readonly Selector[],
  allocateId: () => string): readonly StableService[] {
  if (!Number.isSafeInteger(tenant) || tenant < 1 || submitted.length !== normalized.length) reject('invalid_service_request');
  const byId = new Map<string, StoredService>(), byName = new Map<string, StoredService>();
  for (const row of stored) {
    if ([row.businessId, row.business_id].some(owner => owner != null && owner !== tenant)) reject('foreign_stored_service');
    const name = label(row.name);
    if (!name || byName.has(name)) reject('ambiguous_stored_service_name');
    byName.set(name, row);
    const id = storedId(row);
    if (id !== undefined) {
      if (byId.has(id)) reject('invalid_stored_service_id');
      byId.set(id, row);
    }
    for (const key of aliasKeys) {
      const aliases = row[key];
      if (aliases !== undefined && (!Array.isArray(aliases) || aliases.some(alias => typeof alias !== 'string')))
        reject('invalid_stored_aliases');
    }
  }

  const consumed = new Set<StoredService>();
  for (const key of removed) {
    const row = 'id' in key ? byId.get(key.id) : byName.get(label(key.legacyName));
    if (!row || (!('id' in key) && storedId(row) !== undefined) || consumed.has(row)) return reject('invalid_service_removal');
    consumed.add(row);
  }
  const names = new Set<string>();
  const allocated = new Set(byId.keys());
  const result = normalized.map((edit, index): StableService => {
    const raw = submitted[index];
    if ([raw.businessId, raw.business_id].some(owner => owner != null && owner !== tenant) ||
        (raw.id != null && raw.legacyName != null)) reject('invalid_service_owner_or_selector');
    const name = label(edit.name);
    if (!name || names.has(name)) reject('duplicate_service_name');
    names.add(name);
    const named = byName.get(name);
    let current = named;
    if (raw.id != null) {
      if (!validId(raw.id)) return reject('invalid_submitted_service_id');
      current = byId.get(raw.id) ?? reject('unknown_submitted_service_id');
    } else if (raw.legacyName != null) {
      if (typeof raw.legacyName !== 'string') return reject('invalid_legacy_name');
      current = byName.get(label(raw.legacyName)) ?? reject('unknown_legacy_name');
      if (storedId(current) !== undefined) reject('legacy_selector_requires_idless_service');
    }
    if (named && current !== named) reject('service_rename_collides');
    if (current && consumed.has(current)) reject('service_reused_or_removed');
    if (current) consumed.add(current);

    const existingId = current ? storedId(current) : undefined;
    const id = existingId ?? allocateId();
    if (!validId(id) || (!existingId && allocated.has(id))) reject('duplicate_allocated_service_id');
    allocated.add(id);
    const aliases: Partial<Record<AliasKey, readonly string[]>> = {};
    for (const key of aliasKeys) {
      const value = current?.[key];
      if (value) aliases[key] = [...value];
    }
    const preserved = current && Object.fromEntries(
      (['serviceId', 'service_id', 'businessId', 'business_id', 'bookable'] as const)
        .filter(key => current[key] !== undefined).map(key => [key, current[key]]));
    return { ...edit, id, ...preserved, ...aliases };
  });
  if (consumed.size !== stored.length) reject('unacknowledged_service_removal');
  return result;
}

export function readServiceRemovals(raw: unknown): readonly Selector[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return reject('invalid_service_removals');
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Object.keys(item).length !== 1) return reject('invalid_service_removal');
    if (validId(item.id)) return { id: item.id };
    if (typeof item.legacyName === 'string' && label(item.legacyName)) return { legacyName: item.legacyName };
    return reject('invalid_service_removal');
  });
}
