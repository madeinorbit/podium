#!/usr/bin/env bash
set -euo pipefail
report=${1:-security-results/osv.json}
if [ "$#" -gt 0 ]; then shift; fi
if [ "$#" -eq 0 ]; then set -- bun.lock; fi
bun scripts/security-policy.ts validate
bun scripts/check-action-pins.ts
mkdir -p "$(dirname "$report")"
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
# Suppression happens only in security-allowlist.json, after expiry validation.
: > "$temporary/osv-scanner.toml"
lockfiles=()
for lockfile in "$@"; do lockfiles+=(--lockfile "$lockfile"); done
rm -f "$report"
status=0
osv-scanner scan source "${lockfiles[@]}" --no-resolve --all-packages \
  --config "$temporary/osv-scanner.toml" --format json --output-file "$report" || status=$?
# OSV returns 1 for advisories of any severity. Operational errors remain fatal.
if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then exit "$status"; fi
bun scripts/security-policy.ts osv "$report"
