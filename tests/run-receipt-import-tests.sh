#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# A fresh cluster on a private Unix socket only; never load the app's DATABASE_URL.
root=$(mktemp -d /tmp/brando-import.XXXXXX)
trap 'pg_ctl -D "$root/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$root"' EXIT
initdb -D "$root/data" --no-locale -E UTF8 -A trust >/dev/null
pg_ctl -D "$root/data" -l "$root/postgres.log" -o "-c listen_addresses='' -k $root" -w start >/dev/null
export BRANDO_IMPORT_TEST_SOCKET="$root"
npm test -- --runTestsByPath tests/receipt-draft.test.js tests/receipt-import.test.js tests/receipt-import-ui.test.js tests/package_print.test.js
