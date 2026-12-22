#!/usr/bin/env bash
# Serves both pages, runs one of the two drivers, stops the servers. Run from the repository root on a test VM.
#   bash apps/web/harness/older-messages-shots.sh <outdir> [shots|arrival]
#   shots: pictures of the note; arrival: late messages must leave the reader's place.
set -euo pipefail
out=$1
driver=${2:-shots}
mkdir -p "$out"
(cd apps/web && exec node_modules/.bin/vite --config vite.harness.config.ts --host 127.0.0.1) >"$out/web.log" 2>&1 </dev/null &
web=$!
(cd apps/mobile && exec ../web/node_modules/.bin/vite --config vite.older-messages-harness.config.ts --host 127.0.0.1) >"$out/phone.log" 2>&1 </dev/null &
phone=$!
stop() { kill "$web" "$phone" 2>/dev/null || true; wait "$web" "$phone" 2>/dev/null || true; }
trap stop EXIT
for url in http://127.0.0.1:55599/harness/older-messages.html http://127.0.0.1:8091/older-messages-harness.html; do
  for _ in $(seq 90); do curl -sf -o /dev/null "$url" && break; sleep 1; done
done
cd apps/web
LD_LIBRARY_PATH= timeout 300 bun "harness/older-messages-$driver.mjs" "$out" http://127.0.0.1:55599 http://127.0.0.1:8091
