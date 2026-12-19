#!/usr/bin/env bash
# The SELF-HOSTED side of the hosted-move rig: a Podium server on SQLite and the machines of its
# workspace, each in a container of its own on one Docker test host. See README.md.
#
#   scripts/hosted-move-rig/rig.sh prepare      build podium-host, the web client and the machine image
#   scripts/hosted-move-rig/rig.sh up           start the server machine and both other machines
#   scripts/hosted-move-rig/rig.sh stop <name>  stop one machine (source, laptop, buildbox)
#   scripts/hosted-move-rig/rig.sh start <name> start it again
#   scripts/hosted-move-rig/rig.sh down         stop every machine (state kept)
#   scripts/hosted-move-rig/rig.sh fresh        remove every machine and its state
#   scripts/hosted-move-rig/rig.sh status       what runs, and the server's health
#   scripts/hosted-move-rig/rig.sh setup members|live   the live workspace (setup.ts)
#   scripts/hosted-move-rig/rig.sh seed         the history, written while the server is stopped (seed.ts)
#   scripts/hosted-move-rig/rig.sh seed records only the people's task records, into a seeded history
#   scripts/hosted-move-rig/rig.sh admin <cmd>  an administrator call (admin.ts)
#   scripts/hosted-move-rig/rig.sh snapshot|restore <name>   keep or bring back every machine's state
#   scripts/hosted-move-rig/rig.sh browser <script> [args]    move.ts / check.ts at the server's own screen
#
# Environment: RIG_DIR (default ~/move-rig/source); RIG_HOSTED_CA, the hosted side's certificate
# authority file (the machines trust it for the move); RIG_PASSWORD, the first administrator's
# password (made once and kept in RIG_DIR when not given). Run from the checkout root.
set -euo pipefail
cd "$(dirname "$0")/../.."
CHECKOUT=$(pwd)
# A lane checkout is a git worktree: its repository lives elsewhere and is mounted too.
GITDIR=$(git rev-parse --path-format=absolute --git-common-dir)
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
    -v "$CHECKOUT:$CHECKOUT:ro" -v "$HOME/.bun/install/cache:$HOME/.bun/install/cache:ro" \
    -v "$GITDIR:$GITDIR:ro" \
    -v "$BUN:/usr/local/bin/bun:ro" -e RIG_CHECKOUT="$CHECKOUT" \
    -v "$RIG_DIR/podium-host:/opt/podium-host:ro" \
    -v "$RIG_DIR/$name/state:/state" -v "$RIG_DIR/$name/agent-home:/agent-home" \
    -v "$RIG_DIR/$name/work:/work" \
    $(ca_mount) \
    -e PODIUM_STATE_DIR=/state -e PODIUM_AGENT_HOME=/agent-home -e HOME=/agent-home \
    -e PODIUM_HOOK_PORT=45777 -e PODIUM_AGENT_RELAY_PORT=45778 \
    -e PODIUM_NO_SCOPE=1 -e PODIUM_NO_RELAY=1 -e PODIUM_HOME="$CHECKOUT" \
    -e PODIUM_HOST_BIN=/opt/podium-host -e PODIUM_DEVELOPMENT=1 -e PODIUM_UPDATE_FEED_POLLING=off \
    -e PODIUM_TEST_DELIVERY_DIR=/agent-home/records -e PODIUM_TEST_DELIVERY_HOOK_PORT=45777 \
    -e PODIUM_TEST_DELIVERY_HOME=/agent-home -e PODIUM_TEST_DELIVERY_PROBE_MCP=1 \
    "$@" \
    "$IMAGE" bun --conditions=@podium/source "$CHECKOUT/scripts/hosted-move-rig/machine-entry.ts" "$role" >/dev/null
  log "started $name ($role)"
}

health() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null || true; }

wait_health() {
  for _ in $(seq "${1:-180}"); do [ "$(health)" = 200 ] && return 0; sleep 1; done
  docker logs --tail 80 source >&2 || true
  die "the server did not answer /health"
}

# The first administrator's calls, made inside the server's machine (admin.ts).
admin() {
  docker exec -e RIG_PASSWORD="$(password)" source \
    bun --conditions=@podium/source "$CHECKOUT/scripts/hosted-move-rig/admin.ts" "$@"
}
pair_code() { admin pair-code | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).code)'; }

case "${1:-}" in
  prepare)
    PATH="$HOME/.cargo/bin:$PATH" bun --conditions=@podium/source scripts/hosted-move-rig/host-bin.ts "$RIG_DIR/podium-host" \
      || die "could not build or find podium-host"
    # The web client of THIS commit (a checkout reused across commits keeps an older dist).
    head=$(git rev-parse HEAD)
    if [ "$(cat apps/web/dist/.rig-commit 2>/dev/null)" != "$head" ]; then
      bun run --cwd apps/web build >"$RIG_DIR/build-web.log" 2>&1 \
        || { tail -30 "$RIG_DIR/build-web.log"; die "the web client did not build"; }
      echo "$head" > apps/web/dist/.rig-commit
    fi
    docker build -q -t "$IMAGE" -f scripts/hosted-move-rig/machine.Dockerfile scripts/hosted-move-rig >/dev/null
    docker build -q -t "$IMAGE-browser" -f scripts/hosted-move-rig/browser.Dockerfile scripts/hosted-move-rig >/dev/null
    docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
    log "prepared"
    ;;
  up)
    # The source serves the web client of this checkout's commit: an older dist measures and
    # judges screens the commit does not have.
    [ "$(cat apps/web/dist/.rig-commit 2>/dev/null)" = "$(git rev-parse HEAD)" ] \
      || die "the web client was built for another commit: run prepare first"
    if ! docker inspect source >/dev/null 2>&1; then
      machine_run source source -p "0.0.0.0:$PORT:$PORT" -e PODIUM_HOST=0.0.0.0 -e PODIUM_PORT=$PORT \
        -e PODIUM_WEB_DIR="$CHECKOUT/apps/web/dist"
    else
      docker start source >/dev/null
    fi
    wait_health
    # First run: the setup a person completes on the first screen (password and public address),
    # which also enrolls the server's own machine.
    if [ ! -f "$RIG_DIR/source/.rig-setup" ]; then
      docker exec -e RIG_PASSWORD="$(password)" -e RIG_PUBLIC_URL="${RIG_PUBLIC_URL:-http://$(hostname -I | awk '{print $1}'):$PORT}" source \
        bun --conditions=@podium/source "$CHECKOUT/scripts/hosted-move-rig/admin.ts" setup || die "setup failed"
      touch "$RIG_DIR/source/.rig-setup"
    fi
    for name in laptop buildbox; do
      if docker inspect "$name" >/dev/null 2>&1; then docker start "$name" >/dev/null; continue; fi
      code=$(pair_code) || die "no pairing code"
      machine_run "$name" daemon -e RIG_SERVER_URL="ws://source:$PORT" -e RIG_PAIR_CODE="$code"
    done
    admin wait-machines 3 || die "the three machines did not come online"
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
  snapshot)
    # Keep the machines' state as it is now (after `seed`, before `setup live`), to start each run
    # of a series from the same workspace without writing the history again.
    name=${2:?snapshot name}
    for m in "${MACHINES[@]}"; do docker stop -t 20 "$m" >/dev/null 2>&1 || true; done
    rm -rf "${RIG_DIR:?}/snapshots/$name"; mkdir -p "$RIG_DIR/snapshots/$name"
    for m in "${MACHINES[@]}"; do cp -a "$RIG_DIR/$m" "$RIG_DIR/snapshots/$name/$m"; done
    log "snapshot $name ($(du -sh "$RIG_DIR/snapshots/$name" | cut -f1))"
    ;;
  restore)
    name=${2:?snapshot name}
    [ -d "$RIG_DIR/snapshots/$name" ] || die "no snapshot $name"
    for m in "${MACHINES[@]}"; do docker rm -f "$m" >/dev/null 2>&1 || true; rm -rf "${RIG_DIR:?}/$m"; done
    for m in "${MACHINES[@]}"; do cp -a "$RIG_DIR/snapshots/$name/$m" "$RIG_DIR/$m"; done
    log "restored $name"
    ;;
  browser)
    # A browser at the server's own screen: Chromium in the `source` machine's network namespace,
    # so the server sees a same-machine visitor on plain HTTP (it refuses sign-in over plain HTTP
    # from any other computer). Runs move.ts or check.ts; RIG_* variables pass through. Its own
    # requests (check.ts reads the hosted API) trust the hosted side's certificate authority.
    shift
    mkdir -p "$RIG_DIR/runs"
    envs=()
    for v in $(compgen -e | grep '^RIG_'); do envs+=(-e "$v"); done
    docker run --rm --network container:source --user "$(id -u):$(id -g)" \
      -v "$CHECKOUT:$CHECKOUT:ro" -v "$GITDIR:$GITDIR:ro" -v "$HOME/.bun/install/cache:$HOME/.bun/install/cache:ro" \
      -v "$BUN:/usr/local/bin/bun:ro" -v "$HOME/.cache/ms-playwright:$HOME/.cache/ms-playwright:ro" \
      -v "$RIG_DIR:$RIG_DIR" -e HOME=/tmp -e PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright" \
      -e RIG_PASSWORD="$(password)" "${envs[@]}" $(ca_mount) \
      -w "$CHECKOUT" "$IMAGE-browser" bun --conditions=@podium/source "$@"
    ;;
  admin) shift; admin "$@" ;;
  agents)
    # The scripted agents' processes on each machine, with their start times: the same processes
    # before and after a move are the sessions that kept running.
    for m in laptop buildbox; do
      docker exec "$m" sh -c 'ps -eo pid,lstart,args | grep "[f]ake-claude" | cut -c1-80' |
        sed "s/^/$m /"
    done
    ;;
  setup)
    # The live workspace (setup.ts): `setup members` before the history, `setup live` after it.
    docker exec -e RIG_PASSWORD="$(password)" source \
      bun --conditions=@podium/source "$CHECKOUT/scripts/hosted-move-rig/setup.ts" "${2:?members|live}"
    ;;
  seed)
    # The history (seed.ts), written while the server is stopped, by a one-off container with the
    # same mounts; the server's machine starts again after.
    docker stop -t 20 source >/dev/null 2>&1 || true
    docker run --rm --user "$(id -u):$(id -g)" -v "$RIG_DIR/source/state:/state" \
      -v "$CHECKOUT:$CHECKOUT:ro" -v "$GITDIR:$GITDIR:ro" -v "$HOME/.bun/install/cache:$HOME/.bun/install/cache:ro" \
      -v "$BUN:/usr/local/bin/bun:ro" -e RIG_SEED_MESSAGES -e RIG_SEED_BODY_BYTES -e PODIUM_DEVELOPMENT=1 \
      "$IMAGE" bun --conditions=@podium/source "$CHECKOUT/scripts/hosted-move-rig/seed.ts" /state/podium.db ${2:+"$2"} \
      || die "the history seed failed"
    docker start source >/dev/null
    wait_health
    log "seeded"
    ;;
  status)
    docker ps -a --filter "network=$NET" --format '{{.Names}} {{.Status}}'
    echo "health: $(health)"
    ;;
  *) sed -n '2,16p' "$0"; exit 2 ;;
esac
