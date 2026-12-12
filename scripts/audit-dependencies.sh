#!/usr/bin/env bash
set -euo pipefail
report=${1:-security-results/osv.json}
lockfile=${2:-bun.lock}
bun scripts/security-policy.ts validate
bun scripts/check-action-pins.ts
mkdir -p "$(dirname "$report")"
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
# Suppression happens only in security-allowlist.json, after expiry validation.
: > "$temporary/osv-scanner.toml"
status=0
osv-scanner scan source --lockfile "$lockfile" --all-packages \
  --config "$temporary/osv-scanner.toml" --format json --output-file "$report" || status=$?
# OSV returns 1 for advisories of any severity. Operational errors remain fatal.
if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then exit "$status"; fi
bun scripts/security-policy.ts osv "$report"
