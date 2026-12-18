#!/usr/bin/env bash
# The SELF-HOSTED side of the hosted-move rig: a Podium server on SQLite and the machines of its
# workspace, each in a container of its own on one Docker test host. See README.md.
#
#   tools/hosted-move-rig/rig.sh prepare      build podium-host, the web client and the machine image
#   tools/hosted-move-rig/rig.sh up           start the server machine and both other machines
#   tools/hosted-move-rig/rig.sh stop <name>  stop one machine (source, laptop, buildbox)
#   tools/hosted-move-rig/rig.sh start <name> start it again
#   tools/hosted-move-rig/rig.sh down         stop every machine (state kept)
#   tools/hosted-move-rig/rig.sh fresh        remove every machine and its state
#   tools/hosted-move-rig/rig.sh status       what runs, and the server's health
#
# Environment: RIG_DIR (default ~/move-rig/source); RIG_HOSTED_CA, the hosted side's certificate
# authority file (the machines trust it for the move); RIG_PASSWORD, the first administrator's
# password (made once and kept in RIG_DIR when not given). Run from the checkout root.
set -euo pipefail
cd "$(dirname "$0")/../.."
CHECKOUT=$(pwd)
RIG_DIR=${RIG_DIR:-$HOME/move-rig/source}
NET=move-rig
IMAGE=podium-move-rig-machine:local
BUN=$(command -v bun)
PORT=18787
MACHINES=(source laptop buildbox)
mkdir -p "$RIG_DIR"
die() { echo "rig: $*" >&2; exit 1; }
log() { printf '{"at":"%s","rig":"%s"}\n' "$(date -u +%FT%T.%3NZ)" "$*"; }

password() {
  if [ -n "${RIG_PASSWORD:-}" ]; then printf '%s' "$RIG_PASSWORD"; return; fi
  [ -f "$RIG_DIR/owner.password" ] || (umask 077; head -c 18 /dev/urandom | base64 | tr -d '/+=' > "$RIG_DIR/owner.password")
  cat "$RIG_DIR/owner.password"
}

ca_mount() {
  local ca=${RIG_HOSTED_CA:-$RIG_DIR/hosted-ca.crt}
  [ -f "$ca" ] || { echo "rig: no hosted certificate authority at $ca; machines will not trust the hosted address" >&2; return; }
  printf -- '-v %s:/rig/hosted-ca.crt:ro -e NODE_EXTRA_CA_CERTS=/rig/hosted-ca.crt' "$ca"
}

machine_run() {
  local name=$1 role=$2; shift 2
  docker rm -f "$name" >/dev/null 2>&1 || true
  mkdir -p "$RIG_DIR/$name/state" "$RIG_DIR/$name/agent-home" "$RIG_DIR/$name/work"
  # shellcheck disable=SC2046
  docker run -d -q --name "$name" --hostname "$name" --network "$NET" \
    --user "$(id -u):$(id -g)" \
    -v "$CHECKOUT:/workspace:ro" -v "$BUN:/usr/local/bin/bun:ro" \
    -v "$RIG_DIR/podium-host:/opt/podium-host:ro" \
    -v "$RIG_DIR/$name/state:/state" -v "$RIG_DIR/$name/agent-home:/agent-home" \
    -v "$RIG_DIR/$name/work:/work" \
    $(ca_mount) \
    -e PODIUM_STATE_DIR=/state -e PODIUM_AGENT_HOME=/agent-home -e HOME=/agent-home \
    -e PODIUM_HOOK_PORT=45777 -e PODIUM_AGENT_RELAY_PORT=45778 \
    -e PODIUM_NO_SCOPE=1 -e PODIUM_NO_RELAY=1 -e PODIUM_HOME=/workspace \
    -e PODIUM_HOST_BIN=/opt/podium-host -e PODIUM_DEVELOPMENT=1 -e PODIUM_UPDATE_FEED_POLLING=off \
    -e PODIUM_TEST_DELIVERY_DIR=/agent-home/records -e PODIUM_TEST_DELIVERY_HOOK_PORT=45777 \
    -e PODIUM_TEST_DELIVERY_HOME=/agent-home \
    "$@" \
    "$IMAGE" bun --conditions=@podium/source /workspace/tools/hosted-move-rig/machine-entry.ts "$role" >/dev/null
  log "started $name ($role)"
}

health() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null || true; }

wait_health() {
  for _ in $(seq "${1:-180}"); do [ "$(health)" = 200 ] && return 0; sleep 1; done
  docker logs --tail 80 source >&2 || true
  die "the server did not answer /health"
}

# A pairing code from the server, asked on the server's own machine (the same-machine rule).
pair_code() {
  docker exec source curl -s -X POST -H 'content-type: application/json' -d '{}' \
    "http://127.0.0.1:$PORT/trpc/machines.pairingCode" \
    | bun -e 'const t=await Bun.stdin.text(); const j=JSON.parse(t); const c=j?.result?.data?.code ?? j?.result?.data?.json?.code; if(!c){console.error(t); process.exit(1)}; console.log(c)'
}

case "${1:-}" in
  prepare)
    PATH="$HOME/.cargo/bin:$PATH" bun --conditions=@podium/source -e '
      const { resolveHostBin } = await import("@podium/pty/host-bin")
      const bin = resolveHostBin({ fresh: true })
      if (!bin) process.exit(1)
      await Bun.write(process.argv[1], Bun.file(bin))' "$RIG_DIR/podium-host" \
      || die "could not build or find podium-host"
    chmod 0755 "$RIG_DIR/podium-host"
    [ -f apps/web/dist/index.html ] && [ "${RIG_BUILD_WEB:-0}" != 1 ] || bun run --cwd apps/web build >"$RIG_DIR/build-web.log" 2>&1 \
      || { tail -30 "$RIG_DIR/build-web.log"; die "the web client did not build"; }
    docker build -q -t "$IMAGE" -f tools/hosted-move-rig/machine.Dockerfile tools/hosted-move-rig >/dev/null
    docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
    log "prepared"
    ;;
  up)
    if ! docker inspect source >/dev/null 2>&1; then
      machine_run source source -p "0.0.0.0:$PORT:$PORT" -e PODIUM_HOST=0.0.0.0 -e PODIUM_PORT=$PORT \
        -e PODIUM_WEB_DIR=/workspace/apps/web/dist -e PODIUM_PASSWORD="$(password)"
    else
      docker start source >/dev/null
    fi
    wait_health
    for name in laptop buildbox; do
      if docker inspect "$name" >/dev/null 2>&1; then docker start "$name" >/dev/null; continue; fi
      code=$(pair_code) || die "no pairing code"
      machine_run "$name" daemon -e RIG_SERVER_URL="ws://source:$PORT" -e RIG_PAIR_CODE="$code"
    done
    log "up"
    ;;
  stop) docker stop -t 10 "${2:?name}" >/dev/null; log "stopped $2" ;;
  kill) docker kill "${2:?name}" >/dev/null; log "killed $2" ;;
  start) docker start "${2:?name}" >/dev/null; log "started $2" ;;
  down) for name in "${MACHINES[@]}"; do docker stop -t 10 "$name" >/dev/null 2>&1 || true; done; log "down" ;;
  fresh)
    for name in "${MACHINES[@]}"; do docker rm -f "$name" >/dev/null 2>&1 || true; done
    for name in "${MACHINES[@]}"; do rm -rf "${RIG_DIR:?}/$name"; done
    log "fresh"
    ;;
  status)
    docker ps -a --filter "network=$NET" --format '{{.Names}} {{.Status}}'
    echo "health: $(health)"
    ;;
  *) sed -n '2,16p' "$0"; exit 2 ;;
esac
