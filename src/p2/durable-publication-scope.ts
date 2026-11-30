/**
 * Durable publication v2 — WHO may be ADMITTED to it (one shared, server-side decision). Default: the pre-migration database contract.
 *
 * Publication v2 is the durable contract under which a failed or unverifiable answer becomes the fixed safe-unavailable reply and recovery
 * is final-only (knowledge-runner.ts). Once a task row carries `knowledge_publication_v2 = true`, the DATABASE is authoritative for it
 * (CHECK: turn id + 4..5 model attempts; the transition functions enforce the contract); persisted tasks are therefore never re-judged
 * here, so revocation, restart or a flag rollback can never change the contract of a task that already exists.
 *
 * Admission (a NEW intake) is decided here:
 *  - Without the database attestation (ODINLINK_DURABLE_PUBLICATION_SCOPE unset): exactly the deployed pre-migration database rule —
 *    `PRE_MIGRATION_PUBLICATION_V2_TENANT` only (odin_inbox_check / odin_tasks_check / odin_native_intake_v2). This constant mirrors a
 *    database fact; it is inert once the reviewed migration is attested and is to be deleted with the attestation in a later release.
 *  - With ODINLINK_DURABLE_PUBLICATION_SCOPE=tenant-general-v1 (set ONLY after publication-v2-tenant-general-v1 is applied and its
 *    post-install preflight reads `tenant_general_installed`): every tenant the live durable money authority covers
 *    (ai_money.entitlements: active, within validity; re-read without restart). No tenant list, no per-tenant configuration.
 * The global switch (ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2) still gates everything (native-knowledge-runtime.ts).
 */
export const DURABLE_PUBLICATION_SCOPE_ATTESTATION = 'tenant-general-v1' as const;
/** Pre-migration database contract only (see above). Never consulted once the tenant-general migration is attested. */
export const PRE_MIGRATION_PUBLICATION_V2_TENANT = 3;

type Scope = Readonly<{ tenantGeneral: boolean; entitled: (businessId: number) => boolean }>;
const PRE_MIGRATION: Scope = Object.freeze({ tenantGeneral: false, entitled: () => false });
let scope: Scope = PRE_MIGRATION;

/** Boot configuration. `attestation` is the raw env value; anything but the exact attestation keeps the pre-migration rule. */
export function configureDurablePublicationScope(i?: Readonly<{ attestation: string | undefined; entitled: (businessId: number) => boolean }>): void {
  scope = i && i.attestation === DURABLE_PUBLICATION_SCOPE_ATTESTATION ? Object.freeze({ tenantGeneral: true, entitled: i.entitled }) : PRE_MIGRATION;
}
export function durablePublicationTenantGeneral(): boolean { return scope.tenantGeneral; }
/** May a NEW durable intake of this tenant be admitted to publication v2 (subject to the global switch)? Fail closed. */
export function durablePublicationAdmissible(businessId: number): boolean {
  if (!Number.isSafeInteger(businessId) || businessId <= 0) return false;
  if (!scope.tenantGeneral) return businessId === PRE_MIGRATION_PUBLICATION_V2_TENANT;
  try { return scope.entitled(businessId) === true; } catch { return false; }
}
