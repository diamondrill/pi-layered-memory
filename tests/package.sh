#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
npm pack --silent --offline --pack-destination "$tmp"
npm install --prefix "$tmp" --offline --ignore-scripts --legacy-peer-deps --omit=dev --no-fund --no-audit "$tmp"/*.tgz
test ! -e "$tmp/node_modules/@earendil-works"
MEMORY_TEST_PACKAGE="$tmp/node_modules/@diamondrill/pi-memory" node --experimental-strip-types --test tests/entry.test.ts tests/instances.test.ts
