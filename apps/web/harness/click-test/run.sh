#!/usr/bin/env bash
# The chat scroll click test (POD-9025) on an agents VM: a throwaway development
# instance (server + daemon from source, Vite web) whose `claude` is the
# long-session agent next to this file, driven by click-test.ts.
#
#   remote-lane vega3 <issue> run bash apps/web/harness/click-test/run.sh [click-test options]
#
# Synthetic content only; the instance's state lives in a temp dir removed at exit.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
root="$(mktemp -d /tmp/podium-click-XXXXXX)"
mkdir -p "$root/bin" "$root/state" "$root/agent-home" "$root/work"
printf '#!/bin/sh\nexec %s %s "$@"\n' "$(command -v bun)" "$here/long-session-claude.cjs" >"$root/bin/claude"
chmod +x "$root/bin/claude"
git -C "$root/work" init -q -b main
git -C "$root/work" -c user.name=click -c user.email=click@example.invalid commit -q --allow-empty -m root

export PODIUM_DEVELOPMENT=1
export PODIUM_STATE_DIR="$root/state" PODIUM_AGENT_HOME="$root/agent-home"
export PODIUM_PORT=18797 PODIUM_HOOK_PORT=45797 PODIUM_AGENT_RELAY_PORT=45798 PODIUM_WEB_PORT=55596
export PODIUM_NO_RELAY=1
export PATH="$root/bin:$PATH"
export CLICK_TEST_TURNS="${CLICK_TEST_TURNS:-1200}"
unset PODIUM_AGENT_RELAY PODIUM_SESSION_RELAY PODIUM_ISSUE_RELAY PODIUM_SESSION_ID PODIUM_HOME

pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  sleep 1
  for port in 18797 55596 45797 45798; do fuser -k "$port/tcp" 2>/dev/null || true; done
  cp "$root"/*.log "$repo/.artifacts/chat-scroll-click-test/" 2>/dev/null || true
  rm -rf "$root"
}
trap cleanup EXIT
mkdir -p "$repo/.artifacts/chat-scroll-click-test"

cd "$repo"
bun --conditions=@podium/source scripts/host.ts >"$root/host.log" 2>&1 &
pids+=($!)
(cd apps/web && exec bun x vite --port 55596 --strictPort) >"$root/web.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 120); do
  curl -fsS "http://localhost:18797/health" >/dev/null 2>&1 && curl -fsS "http://localhost:55596/" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://localhost:18797/health" >/dev/null || { tail -50 "$root/host.log"; exit 2; }
bun "$here/click-test.ts" --origin http://localhost:55596 --cwd "$root/work" --out .artifacts/chat-scroll-click-test "$@"
