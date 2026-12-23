#!/usr/bin/env bash
set -euo pipefail

if [[ "${PODIUM_DOCKER_TRANSFER:-}" != "1" ]]; then
  echo "SKIP server-transfer Docker acceptance: set PODIUM_DOCKER_TRANSFER=1 to opt in"
  exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "SKIP server-transfer Docker acceptance: docker CLI is unavailable"
  exit 0
fi

if ! docker info >/dev/null 2>&1; then
  echo "SKIP server-transfer Docker acceptance: Docker daemon is unavailable"
  exit 0
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
COMPOSE="$ROOT/tests/acceptance/server-transfer/compose.yml"
PROJECT_BASE="podium-transfer-${PPID}-$$"
# The image's Bun is the one the checkout pins, so it reads bun.lock (POD-9081).
PODIUM_BUN_VERSION="$(sed -n 's/^bun = "\(.*\)"$/\1/p' "$ROOT/mise.toml")"
if [[ -z "$PODIUM_BUN_VERSION" ]]; then
  echo "server-transfer Docker acceptance: no bun version in mise.toml" >&2
  exit 1
fi
export PODIUM_BUN_VERSION
# The podium-host crate's Rust, for the image's host build stage.
PODIUM_RUST_VERSION="$(sed -n 's/^channel = "\(.*\)"$/\1/p' "$ROOT/packages/pty/vendor/podium-host/rust-toolchain.toml")"
if [[ -z "$PODIUM_RUST_VERSION" ]]; then
  echo "server-transfer Docker acceptance: no Rust channel in the podium-host crate" >&2
  exit 1
fi
export PODIUM_RUST_VERSION
# PODIUM_TRANSFER_SCENARIOS="g1 g2" runs those scenarios only; the default is all of them.
SCENARIOS="${PODIUM_TRANSFER_SCENARIOS:-g1 g2 g3 g4a g4b g5 g6 g7 g8 g9 g10 g11 g12}"

cleanup_project=""
cleanup_scenario="g1"
cleanup() {
  if [[ -n "$cleanup_project" ]]; then
    PODIUM_TRANSFER_SCENARIO="$cleanup_scenario" docker compose -f "$COMPOSE" -p "$cleanup_project" down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

echo "== building disposable server-move fixture =="
PODIUM_TRANSFER_SCENARIO=g1 docker compose -f "$COMPOSE" -p "${PROJECT_BASE}-build" build

for scenario in $SCENARIOS; do
  crash_point=""
  fail_point=""
  if [[ "$scenario" == "g5" ]]; then crash_point="after-promote"; fi
  if [[ "$scenario" == "g12" ]]; then crash_point="step:probe"; fi
  if [[ "$scenario" == "g10" ]]; then fail_point="after-seal"; fi

  cleanup_project="${PROJECT_BASE}-${scenario}"
  cleanup_scenario="$scenario"
  echo "== server-move scenario: $scenario =="
  status=0
  PODIUM_TRANSFER_SCENARIO="$scenario" PODIUM_SERVER_MOVE_CRASH_POINT="$crash_point" PODIUM_SERVER_MOVE_FAIL_POINT="$fail_point" docker compose -f "$COMPOSE" -p "$cleanup_project" up --abort-on-container-exit --exit-code-from scenario || status=$?
  PODIUM_TRANSFER_SCENARIO="$scenario" docker compose -f "$COMPOSE" -p "$cleanup_project" logs --no-color source target control-proxy scenario
  if [[ "$status" -ne 0 ]]; then
    # The servers log to their state directory, not to stdout: keep both before teardown.
    logs="$(mktemp -d "${TMPDIR:-/tmp}/server-transfer-$scenario-XXXXXX")"
    for service in source target; do
      PODIUM_TRANSFER_SCENARIO="$scenario" docker compose -f "$COMPOSE" -p "$cleanup_project" cp "$service:/state/logs" "$logs/$service" >/dev/null 2>&1 || true
      if [[ -f "$logs/$service/server.log" ]]; then
        echo "== $scenario $service server.log (last 60 lines; all in $logs/$service) =="
        tail -n 60 "$logs/$service/server.log"
      fi
    done
    echo "FAIL server-move scenario $scenario (exit $status)" >&2
    exit "$status"
  fi
  PODIUM_TRANSFER_SCENARIO="$scenario" docker compose -f "$COMPOSE" -p "$cleanup_project" down --volumes --remove-orphans
  cleanup_project=""
done

echo "PASS server-move Docker acceptance: $SCENARIOS"
