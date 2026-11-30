# publication-v2-tenant-general-v1

**Status:** reviewed package, NOT applied. Production apply needs separate owner authorization.

It removes the permanent `business_id = 3` restriction from durable publication v2. Durable publication v2 provides:
- the fixed safe-unavailable reply;
- final-only recovery;
- 4–5 model attempts;
- partial publication.

## Files

| File | Purpose |
|---|---|
| `preflight-readonly.sql` | Read-only report (`begin transaction read only … rollback`) |
| `publication-v2-tenant-general-v1.sql` | Forward migration: one transaction, guarded |
| `rollback-publication-v2-tenant-general-v1.sql` | SQL rollback. Refuses unsafe states. |
| `manifest.json` | Expected function and constraint identities, and the sha256 of the SQL files. Verified by `src/p2/publication-v2-tenant-general-migration.postgres.test.ts`. |

## What changes

**Constraints.** `odin_inbox_check` and `odin_tasks_check`:
- the `business_id = 3` term is dropped;
- `knowledge_turn_id is not null` and `knowledge_max_models in (4,5)` stay.

**`odin_native_intake_v2`.** In the publication-scope guard, `p_business is distinct from 3` is dropped. `command = 'begin'` and `p_max_models in (4,5)` stay.

**`odin_accept_knowledge_turn_v2`.** The model-attempt ceiling becomes 5 for every tenant (before: 5 for business 3, 4 otherwise). Callers outside publication v2 remain bounded to 4 by the application (`SupabaseOrderedKnowledgeRepository`, `odin_native_intake_v1`).

**Patching method.** Each body is changed by exact fragment replacement on `pg_get_functiondef`, then `CREATE OR REPLACE`. The fragment must occur exactly once. This keeps:
- owner;
- ACL (service_role only; no PUBLIC, anon or authenticated);
- `security invoker`;
- `search_path=pg_catalog, public`;
- signature and defaults.

**Unchanged:**
- every other function;
- every row: inbox and task row digests are asserted identical;
- `ai_money`: the `sol-routing-stage-v1` core body md5 is asserted identical before and after.

## Tenant authorization after the migration

The database no longer names a tenant. Who may be admitted is decided by the application (`src/p2/durable-publication-scope.ts`), and only after the attestation below.

A tenant is admitted only if all of these hold:
- the global switch `ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2=true`;
- the live durable money authority covers the tenant (`ai_money.entitlements`: active, within validity, refreshed without a restart);
- the existing channel lifecycle passes (connection `connected`, not `reconnect_required`, valid token). It is checked at durable binding and again at delivery.

Persisted tasks keep the contract stored in their row. No revocation, restart or flag change re-judges them.

## Procedure

Production apply needs separate owner authorization; nothing below is authorized by this package.

1. **Preflight.** Run `preflight-readonly.sql`. Proceed only if all of these hold:
   - `state = "ready_for_forward"`;
   - `ready = true`;
   - `moneyCoreIsSolRoutingV1 = true`;
   - `nonPilotPublicationRows = 0`.

   Save the full JSON output.
2. **Forward.** Run `publication-v2-tenant-general-v1.sql` in a single transaction. Any guard failure raises and changes nothing.
3. **Post-check.** Run the preflight again. It must show `state = "tenant_general_installed"` and an unchanged `moneyCoreMd5`.
4. **Attest.** Only now set `ODINLINK_DURABLE_PUBLICATION_SCOPE=tenant-general-v1` and restart.
   - The boot log `[BrainV2Wiring]` must show `durablePublicationScope:"tenant-general-v1"`.
   - Without the attestation, the application keeps the exact pre-migration rule, so the migration alone changes no behaviour.

## Rollback

**A. SQL rollback.** Safe only while `sqlRollbackSafe = true`, that is while no tenant other than 3 has a publication-v2 row or 5 model attempts.
1. Remove the attestation and restart. New admissions then follow the pre-migration rule.
2. Run `rollback-publication-v2-tenant-general-v1.sql`. It:
   - takes a share lock on both tables so no admission can race the check;
   - refuses (`…rollback_unsafe_non_pilot_history`) if unsafe history exists;
   - restores the exact pre-migration bodies (md5 asserted) and constraints;
   - asserts unchanged rows and money body.

**B. Flag rollback with forward recovery.** Used once non-pilot publication-v2 rows exist. The database stays tenant-general, because it is forward-only for that history.
1. Unset `ODINLINK_DURABLE_PUBLICATION_SCOPE` and restart. New non-pilot publication-v2 admission stops immediately; the pilot rule applies.
2. Existing non-pilot publication-v2 tasks finish under their stored contract (safe-unavailable, final-only recovery). Nothing is deleted or rewritten.
3. To resume later, set the attestation again. No SQL is needed.

**Never:** delete, rewrite or re-flag historical publication-v2 rows to make the SQL rollback pass.

## Evidence (local, disposable PostgreSQL only)

- **`src/p2/publication-v2-tenant-general-migration.postgres.test.ts`:**
  - manifest and package integrity;
  - precondition refusals (ACL, constraint, re-application, rollback on the wrong state);
  - row, ACL and money preservation;
  - pilot unchanged;
  - non-pilot publication v2 on four channels (5 attempts, partial, safe-unavailable, delivery, duplicate);
  - final-only worker recovery;
  - unsafe SQL rollback refused as a no-op;
  - flag rollback;
  - safe SQL rollback restoring exact identities;
  - forward again.
- **`src/p2/brain-v2-multi-tenant-e2e.postgres.test.ts`:** the full mocked-provider path, for 2 authorized tenants and 1 unauthorized tenant, on all four channels.

Both passed on PostgreSQL 16 in the cloud workspace. They must be re-run on PostgreSQL 17 on the owner's Mac (Homebrew). This is mocked integration evidence, not production validation.
