#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
pair="$PWD/tests/cli-pair.mjs"
pi_bin=${PI_TEST_CLI:-"$PWD/node_modules/.bin/pi"}
legacy=${PI_TEST_LEGACY:-"$HOME/.pi/agent/npm/node_modules/pi-memory"}
test -x "$pi_bin"
test -f "$legacy/package.json"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
npm pack --offline --silent --pack-destination "$tmp"
cd "$tmp"
mkdir home agent agent/extensions old prod
printf '%s\n' 'LEGACY-TEST' >old/MEMORY.md
printf '%s\n' 'import {writeFileSync} from "node:fs"
export default function(pi){
 pi.on("session_start",()=>writeFileSync(process.env.PI_CODING_AGENT_DIR+"/seen",pi.getAllTools().map(x=>x.name).filter(k=>k.startsWith("memory_")||k==="session_read").sort().join(",")))
}' >agent/extensions/probe.ts
npm install --prefix "$tmp/prod" --no-fund --no-audit --offline --ignore-scripts --legacy-peer-deps --omit=dev "$tmp"/*.tgz
test ! -e prod/node_modules/@earendil-works
next="$tmp/prod/node_modules/@diamondrill/pi-layered-memory"
test -f "$next/prompts/extract.md"
test ! -d "$next/tests"
cli(){
 env -i HOME="$tmp/home" PATH="$PATH" PI_CODING_AGENT_DIR="$tmp/agent" PI_MEMORY_DIR="$tmp/old" PI_MEMORY_EXIT_SUMMARY=0 PI_MEMORY_QMD_UPDATE=off PI_OFFLINE=1 "$pi_bin" "$@"
}
probe(){
 rm -f agent/seen
 cli --no-session --mode rpc </dev/null >startup.log 2>&1
 test -e agent/seen
 printf 'registered: %s\n' "$(<agent/seen)"
 test "$(<agent/seen)" = "$1"
}
old=memory_forget,memory_read,memory_restore,memory_search,memory_status,memory_write
cli install "$legacy"
probe "$old"
cli remove "$legacy"
probe ''
cli install "$next"
probe memory_note,memory_read,memory_search,session_read
node "$pair" "$pi_bin" "$tmp"
cli remove "$next"
probe ''
cli install "$legacy"
probe "$old"
grep -qx 'LEGACY-TEST' old/MEMORY.md
cli remove "$legacy"
probe ''
