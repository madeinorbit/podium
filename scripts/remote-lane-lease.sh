#!/usr/bin/env bash
# Host-independent lease lifecycle for Bash VM runners (GNU timeout required).
# Source, then arm before acquiring: lane_lease_arm "$lock" "$ttl" --repoPath "$repo".
# On acquisition call lane_lease_start_renewer; on an already-held refusal call
# lane_lease_disarm so this invocation cannot release another run's lease.
# Private runners can embed this file verbatim to stay independent of callers' branches.

lane_lease_arm() {
  lane_lease_name=$1
  lane_lease_ttl=$2
  shift 2
  lane_lease_args=("$@")
  lane_lease_state=waiting
  lane_lease_renewer=
  trap 'lane_lease_cleanup "$?"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

lane_lease_disarm() {
  lane_lease_state=none
  trap - EXIT HUP INT TERM
}

lane_lease_cli() {
  timeout --kill-after=5s "${LANE_LOCK_TIMEOUT:-30}s" \
    podium lock "$1" "$lane_lease_name" "${lane_lease_args[@]}" "${@:2}"
}

lane_lease_start_renewer() {
  lane_lease_state=held
  (
    # A subshell must never run the owner's EXIT cleanup. Its only job on a
    # signal is to stop and reap the sleep or CLI it is currently waiting for.
    trap - EXIT
    lane_lease_child=
    trap 'if [ -n "$lane_lease_child" ]; then kill "$lane_lease_child" 2>/dev/null || true; wait "$lane_lease_child" 2>/dev/null || true; fi; exit 0' HUP INT TERM
    while :; do
      sleep "${LANE_RENEW_INTERVAL:-300}" &
      lane_lease_child=$!
      wait "$lane_lease_child" || true
      timeout --kill-after=5s "${LANE_LOCK_TIMEOUT:-30}s" \
        podium lock renew "$lane_lease_name" "${lane_lease_args[@]}" --ttl "$lane_lease_ttl" &
      lane_lease_child=$!
      wait "$lane_lease_child" || true
    done
  ) >/dev/null 2>&1 </dev/null &
  lane_lease_renewer=$!
}

lane_lease_leave() {
  local attempt cancel_out release_out not_queued
  for attempt in 1 2 3; do
    not_queued=0
    if [ "$lane_lease_state" = waiting ]; then
      if cancel_out=$(lane_lease_cli cancel 2>&1); then
        printf 'remote-lane: %s\n' "$cancel_out" >&2
        return 0
      fi
      case "$cancel_out" in
        *"not queued for lock '$lane_lease_name'") not_queued=1 ;;
      esac
      # A queued grant can land before cancellation. Only release as this
      # session; never steal or cancel somebody else's queue entry.
    fi
    if release_out=$(lane_lease_cli release 2>&1); then
      printf 'remote-lane: %s\n' "$release_out" >&2
      return 0
    fi
    if [ "$lane_lease_state" = held ] || [ "$not_queued" = 1 ]; then
      # A release can commit while its reply is lost. A subsequent authoritative
      # refusal confirms that we no longer own it, including a grant to the next
      # waiter. Do not retry acquire: that would queue a runner that has exited.
      case "$release_out" in
        *"lock '$lane_lease_name' is not held"|*"lock '$lane_lease_name' is held by "*", not by you — cannot release")
          printf 'remote-lane: lease no longer held by this run: %s\n' "$release_out" >&2
          return 0 ;;
      esac
    fi
    printf 'remote-lane: cleanup attempt %s/3 failed for %s: %s\n' \
      "$attempt" "$lane_lease_name" "$release_out" >&2
    if [ "$lane_lease_state" = waiting ]; then
      printf 'remote-lane: queue cancellation failed: %s\n' "$cancel_out" >&2
    fi
    if [ "$attempt" -lt 3 ]; then sleep "${LANE_CLEANUP_RETRY_DELAY:-2}"; fi
  done
  return 1
}

lane_lease_cleanup() {
  local result=$1
  trap - EXIT
  # A second signal must not interrupt release after the renewer has stopped.
  trap '' HUP INT TERM
  if [ -n "$lane_lease_renewer" ]; then
    kill "$lane_lease_renewer" 2>/dev/null || true
    wait "$lane_lease_renewer" 2>/dev/null || true
  fi
  if [ "$lane_lease_state" != none ] && ! lane_lease_leave; then
    printf 'remote-lane: CLEANUP FAILED for %s; confirm the runner has exited before releasing it manually\n' \
      "$lane_lease_name" >&2
    # Keep a test failure or signal's status, but never report a successful run
    # when cleanup could not be confirmed.
    if [ "$result" -eq 0 ]; then result=1; fi
  fi
  exit "$result"
}
