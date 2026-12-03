#!/usr/bin/env bash
# Assert a release directory carries EVERY headless platform, correctly.
#
# Runs against a downloaded release (the published smoke does exactly that) or against a
# local `dist-bun/release` produced by `bun scripts/release.ts --prepare-cross` plus a
# manifest build — which is what makes it possible to find a packaging mistake before a
# release page exists rather than after.
#
# For each platform it proves, without needing to EXECUTE the binary:
#   - the tarball and its .sig are present and non-empty
#   - SHA256SUMS covers the exact bytes that are there
#   - the manifest names the platform, points at the plain asset or its identical
#     content-addressed copy, and advertises the signature that shipped beside it
#   - the tarball verifies under Podium's release key — the check `podium update` will
#     make on the target machine, run with the same primitive
#   - the bundle survives the shipped-bundle assertions (architecture, the Rust process
#     host, no retired helpers, and for Darwin the ad-hoc
#     code signature and its JIT entitlements)
#   - the VERSION inside agrees with the manifest
#
# And, across platforms, that the manifest declares EXACTLY the published set: an extra
# key is an artifact nobody summed, a missing one is a machine that can never update.
#
# Usage: scripts/assert-release-platform-set.sh <release-dir> [--pubkey <base64-spki-der>]
#
# `--pubkey` names a non-release publisher key: the development host signs its own bundles
# with the dev key, and asserting over a dev release directory is a real use, not a test
# hack. The published smoke never passes it, so that path always checks the release key.
set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="${HOME}/.local/bin:${HOME}/.cargo/bin:${PATH}"

DIR=""
PUBKEY_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --pubkey) PUBKEY_ARGS=(--pubkey "${2:-}"); shift 2 ;;
    *) DIR="$1"; shift ;;
  esac
done
[ -n "$DIR" ] && [ -d "$DIR" ] || { echo "ABORT: pass the release directory (got '$DIR')" >&2; exit 1; }

fail() { echo "ABORT: $*" >&2; exit 1; }

assert_asset_sum() {
  local asset="$1" published actual
  [ -s "$DIR/$asset" ] || fail "the release is missing $asset"
  published="$(awk -v asset="$asset" '$0 == $1 "  " asset { print $1 }' "$DIR/SHA256SUMS")"
  [ -n "$published" ] || fail "SHA256SUMS has no line for $asset"
  actual="$(sha256sum "$DIR/$asset" | cut -d' ' -f1)"
  [ "$published" = "$actual" ] \
    || fail "$asset does not match SHA256SUMS (published=$published actual=$actual)"
  printf '%s\n' "$actual"
}

# platform:asset-infix. Kept in step with scripts/build-bun.ts BUN_TARGETS; the manifest
# comparison below fails loudly if the two ever drift.
PLATFORMS="linux-x86_64:linux-x64 linux-aarch64:linux-arm64 darwin-aarch64:darwin-arm64 darwin-x86_64:darwin-x64"

MANIFEST="$DIR/podium-update.json"
[ -s "$MANIFEST" ] || fail "no podium-update.json in $DIR"
[ -s "$DIR/SHA256SUMS" ] || fail "no SHA256SUMS in $DIR"

TARGET_VERSION="$(jq -er '.version' "$MANIFEST")" || fail "manifest has no version"
TARGET_SOURCE="$(jq -er '.artifacts.web.digest' "$MANIFEST")" \
  || fail "manifest has no approved client source commit"
# This value travelled in unsigned manifest metadata with the artifacts. It is a
# cross-platform consistency check here, not an independent binding to the approved
# source commit; the release job supplies that independent commit when it gates output.
# The root sidecar is useful inspection metadata, but it is not trusted here: it travelled
# with the artifact. Build-to-package continuity was already checked against process-local
# state by scripts/release.ts before this directory was staged.
[ -s "$DIR/client-root-digest.sha256" ] \
  || fail "release has no client root digest inspection record"

MANIFEST_PLATFORMS="$(jq -r '.artifacts.headless.platforms | keys[]' "$MANIFEST" | sort | tr '\n' ' ')"
EXPECTED_PLATFORMS="$(for pair in $PLATFORMS; do echo "${pair%%:*}"; done | sort | tr '\n' ' ')"
[ "$MANIFEST_PLATFORMS" = "$EXPECTED_PLATFORMS" ] \
  || fail "manifest declares [$MANIFEST_PLATFORMS], expected exactly [$EXPECTED_PLATFORMS]"
echo "manifest version $TARGET_VERSION declares exactly: $MANIFEST_PLATFORMS"


for pair in $PLATFORMS; do
  platform="${pair%%:*}"
  asset="podium-headless-${pair##*:}.tar.gz"
  echo "--- $platform ($asset) ---"
  WANT_SUM="$(assert_asset_sum "$asset")" || exit 1
  [ -s "$DIR/$asset.sig" ] || fail "the release is missing $asset.sig"

  versioned_asset="${asset%.tar.gz}-$TARGET_VERSION-$WANT_SUM.tar.gz"
  URL="$(jq -er --arg p "$platform" '.artifacts.headless.platforms[$p].url' "$MANIFEST")"
  case "$URL" in
    *"/$asset") : ;;
    *"/$versioned_asset")
      versioned_sum="$(assert_asset_sum "$versioned_asset")" || exit 1
      [ "$versioned_sum" = "$WANT_SUM" ] \
        || fail "$versioned_asset does not match $asset (versioned=$versioned_sum plain=$WANT_SUM)"
      [ -s "$DIR/$versioned_asset.sig" ] || fail "the release is missing $versioned_asset.sig"
      cmp -s "$DIR/$asset.sig" "$DIR/$versioned_asset.sig" \
        || fail "$versioned_asset.sig differs from the published $asset.sig"
      ;;
    *) fail "manifest url for $platform is $URL, which names neither $asset nor $versioned_asset" ;;
  esac
  MANIFEST_SIG="$(jq -er --arg p "$platform" '.artifacts.headless.platforms[$p].signature' "$MANIFEST")"
  FILE_SIG="$(tr -d '\n' < "$DIR/$asset.sig")"
  [ "$MANIFEST_SIG" = "$FILE_SIG" ] \
    || fail "manifest signature for $platform differs from the published $asset.sig — one of the two is from a different build"

  bun --conditions=@podium/source scripts/verify-headless-signature.ts "$DIR/$asset" "$MANIFEST_SIG" "${PUBKEY_ARGS[@]+"${PUBKEY_ARGS[@]}"}" || exit 1

  bash scripts/assert-headless-bundle.sh "$DIR/$asset" "$platform" \
    --source-commit "$TARGET_SOURCE" \
    || exit 1

  BUNDLE_VERSION="$(tar -xzOf "$DIR/$asset" headless/VERSION | tr -d '\n')"
  [ "$BUNDLE_VERSION" = "$TARGET_VERSION" ] \
    || fail "$asset carries VERSION $BUNDLE_VERSION, manifest says $TARGET_VERSION"
  echo "OK: $platform present, summed, signed, verified and well-formed at $TARGET_VERSION"
done

echo "=== ALL PLATFORMS VERIFIED at $TARGET_VERSION ==="
echo "NOT claimed here: that a Darwin bundle EXECUTES — that needs a Mac (spec section 8b, POD-2520)."
