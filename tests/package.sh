#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export npm_config_cache="$tmp/cache"
# Pack the installed production dependency alongside the extension, even on a cold runner.
npm pack --silent --offline --ignore-scripts --pack-destination "$tmp" . ./node_modules/jsonc-parser
npm install --prefix "$tmp" --offline --ignore-scripts --legacy-peer-deps --omit=dev --no-fund --no-audit "$tmp"/*.tgz
test ! -e "$tmp/node_modules/@earendil-works"
MEMORY_TEST_PACKAGE="$tmp/node_modules/@diamondrill/pi-layered-memory" node --experimental-strip-types --test tests/entry.test.ts tests/instances.test.ts
