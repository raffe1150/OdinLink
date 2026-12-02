# Catalog writer cutover

No server-wide settings pause or route gate was available in the preflight.
A UI pause would leave the old endpoint and backend table API writable. The
database catalog guard installs closed in the same transaction as the original
authority migration. Existing writes hold table locks that the migration must
wait for. Requests that read earlier and reach their write after the migration
must pass the installed guard. A no-op catalog update and an unrelated settings
write remain available.

Catalog-changing writes through the new server retain the existing
settings.manage authorization and service identity reconciliation. The
service-only RPC takes the same expected catalog generation and writes the
allowlisted settings fields in one database transaction. An invoker trigger
distinguishes the definer RPC from old service-role table writes. The RPC
returns only success or conflict. Ordinary role access to the private gate is
read-only through a constrained helper. PostgreSQL owners retain administrative
control. Direct application attempts fail with PT503 while closed and PT409
for old writers after reopening. The new Express endpoint returns a recoverable
HTTP 503. An unpatched Express binary maps the rejection to its generic 500.
The baseline-based cutover bridge contains only the two HTTP mappings and
keeps the existing canonical-spend and settings behavior. Stage it on every
settings route instance before installing the migration if those instances
can continue serving requests during the upgrade. This allows blocked saves
to receive a recoverable 503 while closed and a reload 409 if an old writer
remains after reopening. Even an unpatched writer's database write fails
atomically after installation.

A catalog-changing transaction holds a shared lock on the gate row. Closing
takes an exclusive row lock and drains earlier permits before returning. The
operator changes only that row and commits. Bookings, calendar operations,
documentary Knowledge, and ordinary profile settings acquire no gate lock.
Database locks never span provider or calendar requests.

## Manual sequence after separate approval

1. Verify the combined manifest and updated SQL checksum. Run the previously
   approved schema and ACL preflight against the same production project.
   Confirm Render Auto Deploy is disabled. Compare stable IDs and alias
   aggregates against the preflight and inventory every backend catalog writer.
   Confirm no protected IDs or aliases can be lost before the database guard
   is installed. If such rows now exist, drain catalog-writing traffic before
   proceeding.
2. Roll out the exact baseline-based cutover bridge separately. Verify all
   old settings HTTP instances use it and leave their existing writer logic
   in place. If full bridge coverage cannot be established, do not start the
   migration while an unpatched instance can serve settings requests.
3. Apply the exact migration manually. If it times out, verify transaction
   rollback and investigate the lock. A successful migration leaves the gate
   closed.
4. Deploy the fixed server and readers manually. Keep typed emission disabled.
   A failed or partial deployment leaves catalog changes closed. Verify the
   applied schema and versioned RPC, candidate backend health and writer drain,
   and scoped Knowledge and Booking behavior before opening.
5. As the authorized database operator, open the gate using a short
   transaction that modifies only the singleton row in
   `odin_authority.service_catalog_gate`. Verify a guarded save through the
   current server and that old table writes remain refused. Do not copy raw
   customer settings payloads into diagnostics.
6. For recovery, close the gate and wait for its transaction to commit. Keep
   the additive migration and canonical-spend-compatible binaries. The
   baseline-based bridge can serve legacy noncatalog traffic with the gate
   closed when typed rows have never been emitted. Reopen only under the
   fixed writer. Preserve all reservation states and outbox identities.

## Maintenance boundary

The migration revokes only the ordinary service role's TRUNCATE privilege on
Knowledge sources and asserts that inherited grants do not restore it.
Document CRUD and processing retain their normal privileges. No normal
application writer relies on source truncation. A PostgreSQL owner can still
truncate, disable triggers, alter privileged functions, or use replication
paths that bypass ordinary triggers. A rolled-back local owner rehearsal
demonstrates the remaining generation bypass. Before typed emission, require
an enforced maintenance process that rejects those operations or explicitly
advances and fences the affected tenant epochs. Existing source CASCADE,
foreign-key ownership checks, and deferred generation advancement continue to
apply to ordinary DML. No privileged maintenance bypass is authorized for the
reader-first release.
