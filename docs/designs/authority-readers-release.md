# Authority infrastructure and reader-first release

The candidate changes the actual dashboard, settings endpoint, and Knowledge
worker paths. It contains no configured-result producer. The existing
`verified` RPC and the TypeScript writer still accept only their existing
formats. The Reference whole-turn authority decision remains in force. The
prepared migration has been exercised solely in an isolated local cluster.

## Writer and lock inventory

| Writer | Generation effect and lock order |
|---|---|
| Settings `PUT /api/businesses/:id` | Loads the tenant catalog, reconciles explicit selectors, and conditionally updates the same business row using its generation. The row trigger projects authoritative fields and advances both the catalog generation and epoch in the same transaction. |
| Other business settings | Existing same-row updates remain valid. Integration credentials, working hours, and other fields outside this service catalog projection do not advance its generation. |
| Business create and delete | Existing owner and membership RPCs retain their authorization. Business IDs are immutable. The private anchor survives deletion as a tombstone so a later ID reuse cannot resurrect old authority. |
| Dashboard Knowledge text add/remove and server imports | Source insert, update, delete, and permitted owner changes advance affected tenants. Existing owner-scoped foreign keys still block an ordinary move of an indexed source. Text revisions include canonical timestamp and metadata. |
| Uploaded document creation, processing, activation, failure, retry and tombstone | Existing document RPCs keep their leases and source-first order. The source trigger is deferred so the writer finishes processor and chunk mutations before updating the private anchor. The document projection covers title, owner, status, content and provenance segments. |
| Storage acknowledgement, processing heartbeat, retrieval indexing, embeddings and owner approvals | Pure operational changes that do not alter the authoritative source projection leave the generation alone. Existing source writes within these flows still participate through the source trigger. |

For typed lifecycle operations the business row is protected with a key-share
lock before the existing conversation, task, and outbox locks. This places
business delete before cascade locks and is compatible with ordinary catalog
updates. The private anchor is shared-locked before the freshness comparison
and stays locked through the lifecycle commit. Neither source nor chunk rows
are locked by the lifecycle under that anchor. Generation writes do not acquire
lifecycle locks. An ownership move updates both anchors in ascending tenant
order. Maintenance transactions spanning multiple tenants must use a consistent
tenant order across statements. Local two-session tests exercise the normal
settings, ownership and lifecycle paths. They cannot establish the lock order
of remote-only triggers or arbitrary administrative scripts.

The private revision table has no client access or service-role DML grants.
Narrow trigger functions advance it with fixed search paths. Existing public
lifecycle functions retain their exact identities and ACLs. The new read
endpoint is service-role-only and checks tenant, conversation, task, account,
event, digest and watermark. The result codec verifies source and configured
pins and semantic coverage before those results can reach authority decisions.
Older discovery excludes typed results and typed transitions require a compatible
reader. A binary predating this release still contains an old raw history
reader, so all of those workers must be replaced before any typed emission.

## Settings compatibility

A uniquely named legacy idless row receives an ID on its first successful
settings save. Existing identifiers and aliases are retained in the tenant
catalog. Price, currency, duration, name and active state stay editable.
Old clients can edit existing rows by unchanged name and still receive a
server-side compare-and-swap between read and write. An old payload without a
generation cannot prove how long it has been open. The new dashboard includes
the generation, explicit removal selectors, and the original name for an idless
rename. A conflicting save returns HTTP 409. Do not mix the old settings
binary with the new writer during a settings rollout or rollback. The old
server serializer can still lose identity.

Existing booking lookup resolves the same ID across a rename. Name-only
historical appointments can still use name-based lookup. A legacy idless
pending offer may need re-selection when an ID is first assigned. Confirm
default-service label settings and cached dashboard versions before rollout.
No booking or calendar mutations are part of the migration.

## Migration preflight and rollout

1. Obtain a current authorized schema-only artifact and verify the four pinned
   function bodies and their invoker attributes and ACLs, the production
   service-role table grants, relevant triggers, FK cascades, and installed
   package order. The checked-in October business fixture and actual application
   migrations provide a production-shaped subset. A complete current production
   schema and Supabase-managed objects were not available offline.
2. On that reconstructed schema, inventory malformed or duplicate historical
   service IDs and names, tenant IDs, source writer permissions, and multi-tenant
   maintenance transaction ordering. Confirm whether any worker or import bypasses
   ordinary triggers. Take an approved backup and rehearse a dry run. The backfill
   initializes generations and adds columns without rewriting service IDs, legacy
   result blobs, or accounting records.
3. Deploy the migration before the new application. Coordinate the settings
   backend cutover to avoid old serializers persisting after the fixed writer.
   Confirm worker discovery, legacy outbox progress, app build, representative
   offline channels, and canonical spend. Keep typed emission disabled.
4. Replace all legacy readers, including history, and rehearse typed result
   recovery, stale withdrawal, and rollback using fixtures only. A future
   typed producer will require a separately approved verification/acceptance
   contract and bound evidence-resolution epoch. A bounded owner activation
   remains a separate decision.

Typed claims and the single native dispatch authorization compare current
authority transactionally. The permit commits before the provider call. If
authority changes after permit consumption, the provider can still accept the
request. The existing recipient and credential rechecks are retained. The
permit and existing settlement fence prevent a second dispatch after uncertainty
and allow a validated factual late receipt. Ordinary legacy publication remains
on its existing delivery path.

Rollback is forward-compatible. Keep typed emission disabled, preserve the
generation schema and guarded writer, and keep a canonical-spend-compatible
reader in service while any typed artifacts remain reachable. Drain or withdraw
under their original IDs. Do not remove the columns, weaken the underlying
transition packages, restore the old settings serializer, or change any
historical financial record to facilitate rollback.
