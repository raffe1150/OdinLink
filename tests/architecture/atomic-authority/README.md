# Stable service identity and atomic authority revisions

This directory is an offline prototype at production baseline
`0baf46ece6b3c26b24d1e2479e094d865bc7a299`. The migration creates scratch tables
and functions in a private schema. It belongs outside the Supabase migration
directory. The running application does not import these files.

## Reproduce locally

From the repository root, with the existing Node dependencies and PostgreSQL 17 tools installed:

```sh
node --import tsx --test tests/architecture/atomic-authority/service-settings.test.ts
sh tests/architecture/atomic-authority/run-postgres.sh
```

The PostgreSQL runner initializes a new data directory, disables TCP, uses a
mode-0700 socket directory, applies the scratch SQL by explicit socket, and shuts
down the database on exit. The suite validates the expected socket and data
directory before its first write. The remaining temp directory contains local
data and logs for debugging.

## Identity correction

The dashboard's `normalizeBusiness` services projection drops identity before
the form loads. The dashboard spreads editable row state and
`toBackendBusinessPayload` passes service objects through. The
`PUT /api/businesses/:id` closure `setServices` independently drops IDs and
aliases again when it validates and rebuilds the five editable fields. The
endpoint then replaces the tenant's full `businesses.services` column.

Bind the original ID on dashboard read, or carry the original label for an
idless row. Run the existing settings field normalizer, then reconcile the
submitted selectors against the catalog read for the authenticated tenant.
Preserve existing aliases, tenant ownership and bookability from that catalog.
Existing `id`, `serviceId`, and `service_id` spellings resolve to the same ID.
Conflicting spellings or duplicate persisted names or IDs require remediation.
Editing a stable row never allocates another ID. A genuinely new or uniquely
identified legacy row receives a server-generated ID on the first successful
catalog write. Old input with an unchanged label can still edit an existing row.
Renaming an idless row uses its explicit prior label. Intentional removal is
explicit, so omission or a fabricated rename cannot silently replace an
unrelated record. Save with the captured catalog generation and reject a stale
replacement. The future dashboard must refresh its records and generation after
a successful save and prompt reload on a conflict rather than resubmitting
unreviewed changes automatically.

Booking resolves saved stable IDs within the configured tenant. Existing
pending-offer logic can continue a same-ID rename under its duration and
ownership checks. An idless pending offer can require a safe re-selection on
adoption, since its old evidence does not establish the new ID. Preserve the
name-based lookup of historical bookings. Review default-service label settings,
pending offers, and cached clients that can write settings before enabling a
live identity rollout. The prototype does not rewrite appointments or calendar
events.

## Authority dependencies and lock ordering

| Store or writer | Proposed participation |
|---|---|
| Dashboard, current settings API, tenant setup and teardown | Catalog writes take the tenant anchor before compare-and-replace. Creation initializes the generation. Deletion invalidates the tenant scope. Production tenant deletion and recreation must not recycle a prior authority namespace. |
| Authorized imports, admin maintenance, bulk SQL | Use the same write protocol, acquiring every affected tenant anchor in ascending ID order before the first domain write. A production integration must enforce the writer boundary for actual service roles and inventory their grants. |
| Dashboard Knowledge text add and delete | Advance the documentary generation with the authoritative source write. |
| Uploaded Knowledge create, retry, processing, ready, failure, tombstone, and source deletion | Advance on source changes that affect evidence or corpus membership. Preserve actual processor lease checks and delete fencing. Internal lease, attempts, and cleanup updates do not advance authority by themselves. |
| Source content, ownership, import, and replacement | Content and status changes advance the owning tenant. An explicit ownership move advances both. Cross-tenant insert collisions and writes using the wrong expected owner are refused. |
| Chunk replacement, indexing, embeddings, storage cleanup, owner answer approvals | For this full-corpus path, these do not advance the generation by themselves. Any operation that also changes the authoritative source or makes a source enter or leave the admitted corpus does advance it. |
| Unrelated settings | Operational fields such as integration settings do not advance either authority generation. |

The local SQL keeps a catalog generation, a document generation, and a combined
epoch per tenant. The inherited envelope's scalar generation uses the combined
epoch. Projections identify the relevant fields. A whole-tenant invalidation
after an authoritative edit is conservative, but also covers competing labels
and new contradictory passages. A service-only revision cannot detect those
changes. A deterministic projection can match again after an edit and restore.

Under PostgreSQL Read Committed, writers acquire the tenant anchor `FOR UPDATE`
before touching domain rows. Capture and lifecycle comparisons use `FOR SHARE`
on the same anchor, then lock the turn and delivery in that order. A turn is
bound once to its evidence epoch before provider execution. Source processing
can use an expected documentary generation if its prepared write depends on
an earlier snapshot. Proof frames bind documentary source bytes and inventory
to the existing codec. The trusted worker still resolves the service and
verifies the semantic coverage. PostgreSQL checks the active tenant-owned price
record and the immutable capture epoch.

Receipt settlement takes only the existing delivery row and records a factual
outcome. It does not acquire or grant an authority token. Model calls, storage
requests, and native sends run outside these transactions. This ordering
serializes changes within a tenant while allowing other tenants to proceed.
Use bounded database operations and return a conflict on a stale settings CAS.
For an integration, keep writer transactions short and confirm no legacy RPC,
trigger, maintenance job, or business deletion path locks a domain row and
then acquires the tenant anchor. The local fixture's result validation and
outbox are simplified and do not replace the production lease/fence, trusted
binding, deadline, withdrawal, or canonical spending rules.

## Native delivery and rollout

Authorize against current evidence in the durable claim transaction. As close
to transport entry as practical, revalidate current scope, result, epoch, send
ownership and live credentials, and acquire one dispatch permit. Commit before
network I/O. A committed edit before that final permit prevents the native
attempt. An edit immediately after the permit or while the request is in
flight can coexist with provider acceptance. No database lock is held during
the request. Preserve pending-result withdrawal under the same delivery ID.
Retain uncertainty without resending and accept a matching factual late receipt.

Before any rollout, wire revision advancement into the real writers and real
lifecycle functions, audit roles and grants, and verify lock ordering and
backfill against a copy of the complete schema. Define the treatment of stale
typed history and approve the external freshness boundary. Deploy canonical
spend-compatible readers, delivery workers, and discovery gates before enabling
typed emission. Demonstrate mixed-binary rejection and rollback with typed rows
still in flight. To roll back, turn emission off, then drain or withdraw under
compatible readers. Keep their support while any typed artifacts remain
reachable. Retain the existing whole-turn veto until a separate canary is
explicitly approved.
