#!/bin/sh
# Use a fresh cluster on a private Unix socket. Production credentials are never read.
set -eu
suite=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(CDPATH= cd -- "$suite/../../.." && pwd)
cluster=$(mktemp -d /private/tmp/odin-pg-XXXXXX)
mkdir -m 700 "$cluster/socket"
cleanup() {
  pg_ctl -D "$cluster/data" -m fast -w stop >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
initdb -D "$cluster/data" --no-locale --encoding=UTF8 --auth-local=trust --auth-host=reject >"$cluster/init.log"
pg_ctl -D "$cluster/data" -l "$cluster/server.log" -o "-c listen_addresses='' -k $cluster/socket -p 54983 -c unix_socket_permissions=0700" -w start
env -i PATH="$PATH" psql -X -w -h "$cluster/socket" -p 54983 -d postgres -v ON_ERROR_STOP=1 -f "$suite/authority-local.sql"
printf 'Disposable PostgreSQL logs in %s\n' "$cluster"
cd "$repo"
env -i PATH="$PATH" ODIN_AUTHORITY_TEST_SOCKET="$cluster/socket" node --import tsx --test "$suite/authority-postgres.test.ts"
