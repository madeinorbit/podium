#!/bin/bash
# Linux: fresh servers from the published package. Removes what it made.
set -uo pipefail
df -h / | tail -1
W=/tmp/podium-9512-start; mkdir -p "$W/headless" "$W/results"
curl -fsSL -o "$W/h.tgz" https://github.com/madeinorbit/podium/releases/download/edge/podium-headless-linux-x64.tar.gz && tar xzf "$W/h.tgz" -C "$W/headless"
export OUT=/tmp/podium-9512-start/results PODIUM_DEVELOPMENT=1 LD_LIBRARY_PATH=
python3 mac-app-tests/server_start.py "$W/headless/headless" "${1:-2}" "${2:-0}" 2>&1 | grep -vE "login 200|setPassword|setLogin|auth status|website" | cut -c1-2700
for d in "$W"/results/logs-start/*/; do echo "#### $d"; cat "$d"*.ndjson | grep -E '"level":"(warn|error)"|child|stopping|exit' | cut -c1-700 | sort | head -40; done
rm -rf /tmp/podium-9512-start
df -h / | tail -1
