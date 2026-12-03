# Configured-service semantic carriage v1 — durable input allowlist migration

**Status: NOT APPLIED. Requires separate authorization.** Rehearsed on disposable PostgreSQL 17.11, using a production-shaped fixture
whose three pinned functions reproduce the independently verified production fingerprints exactly
(`src/p2/configured-semantic-carriage.postgres.test.ts`).

## Purpose

The durable Knowledge input allowlist rejects any key other than `question`, `language` and `history`. The sealed configured-service
semantic contract (`src/ai/configured-service-semantics.ts`) is therefore refused at durable attachment until this migration is
applied. The application switch `ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE` must stay **off** until then. With it off, no attachment carries
the field, so behaviour is unchanged.

## Files

| File | SHA-256 |
|---|---|
| `export-readonly.sql` | `b5e0e83527a6f41f67e70b80bee81f0cced33bd9dbe9faa2f280da451f8c5940` |
| `forward.sql` | `b4533d46119d00f8ccf2b0dc661a2cf59f68c6376f195c3e283f7e43e4f40b0f` |
| `rollback.sql` | `b8a19fa28774559613582cdd7c708c6e07fcb6a2268f9b50b235896f7b330a15` |

## Exact targets and pinned fingerprints

**Conventions:**
- `def` is `md5(pg_get_functiondef(oid))`; `body` is `md5(prosrc)`.
- The body digest does not depend on `pg_get_functiondef` formatting, so it is an independent check of the stored source.
- Signatures are resolved with `to_regprocedure` on fully qualified built-in types, so there is no dependence on the caller's
  `search_path`.
- Every script pins `search_path = pg_catalog, public` for its transaction, so `pg_get_functiondef` renders deterministically.

| Function | def before | body before | def after | body after |
|---|---|---|---|---|
| `public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)` | `52ff2660e2fb09a1e39e097472150ff7` | `7feed52592bd96403321cb9e4917a08c` | `a99357ded4194a2475ecb5adea783084` | `f8b5d9f4bf88dd008ff2601d2b723a4e` |
| `public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)` | `0679a18d9e5d2f7d9c44789e3b5715d1` | `a11237305a351eb4218910b2258f0656` | `055e7052e718004696687aac49b7bbb7` | `fe6a1b28c0c8c73882d986fc7a8a29c9` |
| `public.odin_accept_knowledge_turn_v1(bigint,uuid,text,text,text,jsonb,integer,integer,integer)` — legacy, **never rewritten** | `6267fc4f56bb9e1c949235087b0d60bd` | `83a3d778608f8ca5a8547160e3af6ecf` | unchanged | unchanged |

**Required metadata, all three functions:**
- owner `postgres`;
- `SECURITY DEFINER` false;
- `proconfig = {search_path=pg_catalog, public}`;
- ACL `{postgres=X/postgres,service_role=X/postgres}`;
- `EXECUTE` false for `anon` and `authenticated`, true for `service_role`.

## What `forward.sql` does (one transaction)

It changes the single allowlist expression in each target. Before:

```sql
(p_input-array['question','language','history'])<>'{}'::jsonb
```

After:

```sql
(p_input-array['question','language','history','semantic'])<>'{}'::jsonb
  or (p_input ? 'semantic' and (jsonb_typeof(p_input->'semantic') is distinct from 'object'
      or octet_length((p_input->'semantic')::text)>2048 or (p_input->'semantic'->>'v') is distinct from '1'))
```

**Pre-checks.** All of these run, for both targets, before any rewrite. Each failure raises the named exception and rolls back the
whole transaction.

| Check | Exception |
|---|---|
| Both targets exist | `semantic_carriage_target_missing` |
| No function in any non-system schema already contains the extended expression | `semantic_carriage_already_installed` |
| The original expression occurs in **exactly** the two target OIDs and no other function in any non-system schema | `semantic_carriage_inventory_mismatch` |
| Legacy v1 has its exact def and body, zero occurrences and the required metadata | `semantic_carriage_legacy_missing` / `semantic_carriage_legacy_fingerprint` |
| Owner, SECURITY DEFINER, search_path, ACL and EXECUTE privileges are exact | `semantic_carriage_security_metadata` |
| def and body equal the verified "before" pins | `semantic_carriage_fingerprint` |
| Exactly one occurrence, in both the definition and the body | `semantic_carriage_unexpected_occurrences` |
| The predicted replaced definition equals the "def after" pin | `semantic_carriage_expected_definition` |

**Install.** `CREATE OR REPLACE` from `pg_get_functiondef`, then for each target, def, body and metadata must equal the "after" pins
(`semantic_carriage_post_install_mismatch`).

**Final checks.**
- Final inventory: the extended expression is in exactly the two targets, and the original is nowhere
  (`semantic_carriage_post_install_inventory`).
- Legacy v1 recheck (`semantic_carriage_legacy_changed`).

**Unchanged:** every other byte of both bodies, including identity, fences, the 40,000-byte payload bound, history bounds and
model-attempt ceilings. Also unchanged: every other function, every stored row, the `ai_money` functions and all financial controls.

## What `rollback.sql` does (one transaction)

1. **Active-input refusal (unchanged).** It refuses with `semantic_carriage_rollback_active_inputs` while any task in
   `ACCEPTED`/`RUNNING`/`VERIFIED` or any inbox intake in `ROUTING`/`PREPARED` carries `semantic`.
2. **Exact-target pre-checks, mirroring forward:**
   - targets present: `…_rollback_target_missing`;
   - the extended expression is only in the two targets and the original is nowhere: `…_rollback_inventory_mismatch`;
   - legacy pinned: `semantic_carriage_legacy_fingerprint`;
   - metadata: `…_rollback_security_metadata`;
   - def and body equal the "after" pins: `…_rollback_fingerprint`;
   - exactly one extended occurrence: `…_rollback_unexpected_occurrences`;
   - the predicted restored definition equals "def before": `…_rollback_expected_definition`.
3. **Restore, then verify** the exact original def, body and metadata (`…_rollback_restore_mismatch`), the final inventory
   (`…_rollback_post_inventory`) and the legacy recheck.

## `export-readonly.sql`

Runs in a `begin transaction read only … rollback` block and returns one JSON object:
- `verdict`: `READY_FOR_FORWARD` (exact pre-migration state), `INSTALLED` (exact post-migration state) or `MISMATCH`;
- `serverVersion`;
- per-function details: presence, def and body digests, original and extended occurrence counts, `metadataOk`, `matchesBefore`,
  `matchesAfter`;
- `extraMatchingFunctions`: any other function in a non-system schema containing either expression. If any are listed, the verdict is
  `MISMATCH`.

## Rehearsal evidence (disposable PostgreSQL 17.11, local only)

**Fixture.** The production shape is the knowledge chain, plus durable-publication-v2, plus the `ai_money` chain up to
sol-routing-stage-v1, plus publication-v2-tenant-general-v1. In it, all 12 pinned digests match production exactly, as do the occurrence
counts and all security metadata:
- before and after;
- definition and body;
- both targets and the legacy function.

The predicted post-replacement digests also equal the verified production expectations. The first test asserts all of this, so fixture
drift cannot pass silently. The base fixture *without* tenant-general does **not** match production: its v2 bodies are `41194f86…` and
`c3e32469…`. The rehearsal therefore always uses the production shape.

**Scenarios covered (6 tests, all passing):**
- **Exact production state:** forward applies; the export moves to `INSTALLED`; a second forward is refused.
- **Payloads:**
  - legacy payloads attach before, after and after rollback;
  - a valid contract is stored verbatim;
  - the database refuses `v=2`, oversized, non-object, array and null values;
  - stored rows are byte-identical across forward and rollback.
- **Rollback:**
  - refused for an active task, then for a prepared intake;
  - then restores the exact original definitions, bodies, owner, ACL and search_path;
  - a second full cycle also works.
- **Extra matching function** in `public` and in another schema: refused, nothing changed.
- **Drift, each refused with nothing changed:**
  - missing target (renamed);
  - wrong body fingerprint;
  - `authenticated` granted EXECUTE;
  - `service_role` EXECUTE revoked;
  - owner changed;
  - search_path changed;
  - SECURITY DEFINER set;
  - legacy v1 changed.
- **Two allowlist occurrences**, with the pins substituted so only the occurrence guard can refuse: refused.
- **Transactional failure:**
  - a post-install mismatch on the second target rolls back the already-rewritten first target;
  - likewise for rollback's restore;
  - rollback refuses a drifted installed body and an extra function carrying the extended expression.

**Not rehearsed:** the production server's PostgreSQL major version is not recorded here. The verified production definition digests
equal the PG 17.11 rendering, which is consistent but not proof of an identical version. The export reports `serverVersion` for the
record.

## Compatibility analysis

1. **Older tasks.** Payloads without `semantic` are accepted and executed exactly as before (rehearsed).
2. **Older application revisions** never send `semantic`. A stored `semantic` is dropped by `52ea182`'s `captureInput`, which
   reconstructs allowlisted fields only, so such a task runs on the baseline path.
3. **No replay.** The contract is HMAC-sealed (key derived from `P2_CONVERSATION_KEY_SECRET`) over:
   - tenant, channel, account, conversation and inbound event;
   - the exact question, language and history digest;
   - the contract fields and the catalog revision.

   The worker refuses a forged, replayed or stale contract with `SEMANTIC_CONTRACT`.
4. **Database bounds are structural only:** an object, at most 2,048 bytes, `v` equal to 1. The application enforces the exact shape
   again, and checks seal and catalog.
5. **Ordering with other packages.** The durable-publication-v2 rollback and the publication-v2-tenant-general packages pin
   `md5(prosrc)` of these two functions. After this migration they refuse with `…_fingerprint_or_acl`, which is the correct fail-closed
   behaviour. **Roll this migration back first** before running either of them.
6. **`configuredInputRevision`** excludes `semantic`. The payload is immutable per task and the seal covers the same input.

## Manual release sequence (each step needs separate authorization)

1. Deploy the candidate with all flags **off**. The routing-v2 request is byte-identical and no field is attached.
2. Run `export-readonly.sql` against production with a read-only role. Require `verdict = "READY_FOR_FORWARD"`,
   `extraMatchingFunctions = []` and `matchesBefore = true` for all three functions. Record `serverVersion`. **Stop on anything else.**
3. Confirm the file hashes above before execution. Run `forward.sql` as `postgres` in a single session, on its own (not combined with any
   other script).
4. Re-run the export and require `verdict = "INSTALLED"`. If forward raised any exception, nothing changed; re-run the export and
   investigate.
5. Run the genuine Sol routing-v3 quality validation (paid; separately authorized).
6. Enable `ODINLINK_SEMANTIC_ROUTING_CONTRACT=routing-v3` and `ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE=true` for the pilot tenant only.
   Monitor `[ConfiguredSemantic]` bind and validate outcomes and `execution_preflight_rejected` reasons.
7. **Rollback:**
   1. turn both flags off;
   2. wait for the 75 s task window to drain;
   3. run `rollback.sql`;
   4. re-run the export and require `verdict = "READY_FOR_FORWARD"`.
