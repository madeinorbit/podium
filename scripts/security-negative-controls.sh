#!/usr/bin/env bash
set -euo pipefail
# Run after installing the pinned scanner. All deliberately vulnerable inputs
# live in a temporary directory, never in the repository's dependency tree.
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
cat > "$temporary/bun.lock" <<'JSON'
{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "security-negative-control", "dependencies": { "lodash": "4.17.11" } } },
  "packages": { "lodash": ["lodash@4.17.11", "", {}, ""] }
}
JSON
status=0
bash scripts/audit-dependencies.sh "$temporary/osv.json" "$temporary/bun.lock" > "$temporary/output" 2>&1 || status=$?
cat "$temporary/output"
if [ "$status" -ne 1 ] || ! grep -q '^BLOCKED .*lodash@4.17.11' "$temporary/output"; then
  echo 'FAIL: old lockfile did not fail the vulnerability gate' >&2
  exit 1
fi
echo 'PASS: deliberately old lodash fails the dependency gate (exit 1)'
