#!/bin/bash
# Linux rehearsal on a test VM: published server package, plain Chromium. Cleans up after itself.
set -uo pipefail
W=$HOME/mac-app-rehearsal; mkdir -p "$W"
[ -d "$W/headless" ] || { curl -fsSL -o "$W/h.tgz" https://github.com/madeinorbit/podium/releases/download/edge/podium-headless-linux-x64.tar.gz && tar xzf "$W/h.tgz" -C "$W" && rm "$W/h.tgz"; }
R=$(mktemp -d "$W/run.XXXX")
export OUT="$R/results" LD_LIBRARY_PATH=
timeout "${LIMIT:-150}" python3 mac-app-tests/rehearse.py "$W/headless" "$R/root" 2>&1 | cut -c1-600 | tail -n 700
echo "server log:"; tail -n 15 "$R/results/server-40796.log" | cut -c1-400
# Only what this rehearsal started: its processes all carry its own folder in the command line.
pkill -f "$W/headless/podium-host" ; pkill -f podium-test-9512/mac-app-tests/fake-claude.cjs
rm -rf "$W"/run.*; [ "${KEEP:-1}" = 1 ] || rm -rf "$W"; df -h / | tail -1
