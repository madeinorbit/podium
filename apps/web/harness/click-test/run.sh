#!/usr/bin/env bash
# The chat scroll click test (POD-9025) on an agents VM: a throwaway development
# instance (server + daemon from source, serving the built web app) whose
# `claude` is the long-session agent next to this file, driven by click-test.ts.
#
#   remote-lane <vm> <issue> run bash apps/web/harness/click-test/run.sh [click-test options]
#
# The daemon needs podium-host: a source checkout builds it with cargo
# (~/.cargo/bin on the agents VMs). CLICK_TEST_NO_BUILD=1 reuses apps/web/dist and apps/mobile/dist.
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
# Claude's folder trust, as Podium's own Claude home setup writes it: without it
# the daemon holds prompts behind the trust question.
printf '{"hasCompletedOnboarding":true,"projects":{"%s":{"hasTrustDialogAccepted":true},"%s":{"hasTrustDialogAccepted":true}}}\n' \
  "$repo" "$root/work" >"$root/agent-home/.claude.json"
git -C "$root/work" -c user.name=click -c user.email=click@example.invalid commit -q --allow-empty -m root

export PODIUM_DEVELOPMENT=1
export PODIUM_STATE_DIR="$root/state" PODIUM_AGENT_HOME="$root/agent-home"
export PODIUM_PORT=18797 PODIUM_HOOK_PORT=45797 PODIUM_AGENT_RELAY_PORT=45798
export PODIUM_NO_RELAY=1
export PODIUM_WEB_DIR="$repo/apps/web/dist"
export PATH="$root/bin:$HOME/.cargo/bin:$PATH"
export CLICK_TEST_TURNS="${CLICK_TEST_TURNS:-1200}"
unset PODIUM_AGENT_RELAY PODIUM_SESSION_RELAY PODIUM_ISSUE_RELAY PODIUM_SESSION_ID PODIUM_HOME

pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  sleep 1
  for port in 18797 45797 45798; do fuser -k "$port/tcp" 2>/dev/null || true; done
  # The daemon's terminal host outlives the daemon by design: stop this kit's
  # fake agent and the podium-host it runs under, or both stay behind.
  for pid in $(pgrep -f -- "$here/long-session-claude.cjs" || true); do
    host="$(ps -o ppid= -p "$pid" | tr -d ' ')"
    kill "$pid" 2>/dev/null || true
    case "$(ps -o args= -p "$host" 2>/dev/null)" in *podium-host*) kill "$host" 2>/dev/null || true ;; esac
  done
  cp "$root"/*.log "$root/agent-home/click-agent.log" "$repo/.artifacts/chat-scroll-click-test/" 2>/dev/null || true
  rm -rf "$root"
}
trap cleanup EXIT
mkdir -p "$repo/.artifacts/chat-scroll-click-test"

cd "$repo"
if [ "${CLICK_TEST_NO_BUILD:-}" != 1 ] || [ ! -f apps/web/dist/index.html ]; then
  (cd apps/web && bun run build) >"$root/build.log" 2>&1 || { tail -40 "$root/build.log"; exit 2; }
fi
# Phone web: the apps/mobile export, served at /mobile.
export PODIUM_MOBILE_WEB_DIR="$repo/apps/mobile/dist"
if [ "${CLICK_TEST_NO_BUILD:-}" != 1 ] || [ ! -f apps/mobile/dist/index.html ]; then
  (cd apps/mobile && bun run build) >"$root/build-mobile.log" 2>&1 || { tail -40 "$root/build-mobile.log"; exit 2; }
fi
bun --conditions=@podium/source scripts/host.ts >"$root/host.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 300); do
  curl -fsS "http://localhost:18797/health" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://localhost:18797/health" >/dev/null || { tail -50 "$root/host.log"; exit 2; }
# The browsers need the VM's cached system libraries, never the lane toolchain's
# (a newer libasound stops them); see scripts/chat-scroll-check.ts.
browser_libs="$HOME/.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu"
webkit_launcher="$HOME/.cache/podium-webkit-deps/run-webkit.sh"
[ -x "$webkit_launcher" ] && export PODIUM_WEBKIT_EXECUTABLE="${PODIUM_WEBKIT_EXECUTABLE:-$webkit_launcher}"
if [ -d "$browser_libs" ]; then browser_env=(env LD_LIBRARY_PATH="$browser_libs"); else browser_env=(env -u LD_LIBRARY_PATH); fi
"${browser_env[@]}" bun "$here/click-test.ts" --origin http://localhost:18797 --cwd "$root/work" --agent-home "$root/agent-home" ${CLICK_TEST_PROJECTS:+--project "$CLICK_TEST_PROJECTS"} --out .artifacts/chat-scroll-click-test "$@"
