#!/usr/bin/env bash
# scripts/install-sh.test.sh — runs install.sh against a local fixture "release".
#
# SCOPE [POD-3274]: install.sh is a bootstrap. It gets a signature-verified binary onto disk and
# hands control to `podium install-finish`. So this file tests exactly that contract — platform
# selection, prerequisite refusal, fail-closed verification, atomic install, independent
# instance roots, and the handoff itself.
#
# Everything AFTER the handoff — PATH persistence, the supervision probe, agent installs,
# pairing, the closing report — is the binary's, and is tested against the real implementation
# in apps/cli/src/install-{path,supervision,agents,finish}.test.ts. Asserting it here would
# only assert the behaviour of the stub below.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
export HOME="$WORK/home"; mkdir -p "$HOME"
export PODIUM_STATE_DIR="$HOME/.podium"

# --- build a fake signed release into $WORK/release ---
REL="$WORK/release"; mkdir -p "$REL/headless"
# Build the packaged unit artifacts into the local release fixture. The installer consumes these
# files exactly as it consumes a locally built headless tarball.
bun --conditions=@podium/source "$ROOT/scripts/render-systemd.ts" \
  --profile packaged --output "$REL/headless/systemd" >/dev/null
# Stub binary. It answers `--version` (the probe install.sh gates the handoff on) and logs the
# `install-finish` argv, which IS the contract under test. It deliberately implements nothing
# else: what install-finish does with those flags is covered by its own TypeScript tests.
cat > "$REL/headless/podium" <<'SH'
#!/bin/sh
instance="${PODIUM_INSTANCE:-default}"
[ -n "${PODIUM_STUB_LOG:-}" ] && echo "stub-instance $instance $*" >> "$PODIUM_STUB_LOG"
case "$1" in
  --version)
    [ -z "${PODIUM_STUB_UNRUNNABLE:-}" ] || exit 126
    echo "podium 9.9.9"
    ;;
  install-finish)
    if [ -n "${PODIUM_STUB_LOG:-}" ]; then
      echo "stub-finish $*" >> "$PODIUM_STUB_LOG"
      echo "stub-finish-token ${PODIUM_JOIN_TOKEN:-<none>}" >> "$PODIUM_STUB_LOG"
      # Proves whether the handoff reconnected a terminal (the `< /dev/tty` redirect).
      if [ -t 0 ]; then echo "stub-finish-stdin tty" >> "$PODIUM_STUB_LOG"
      else echo "stub-finish-stdin not-a-tty" >> "$PODIUM_STUB_LOG"; fi
    fi
    ;;
esac
echo podium-stub "$@"
SH
chmod +x "$REL/headless/podium"
echo "9.9.9" > "$REL/headless/VERSION"
( cd "$REL" && tar -czf podium-headless-linux-x64.tar.gz headless )
# sign with a throwaway ed25519 key; write its pubkey where install.sh expects an override
openssl genpkey -algorithm ed25519 -out "$WORK/priv.pem" 2>/dev/null
openssl pkey -in "$WORK/priv.pem" -pubout -outform DER 2>/dev/null | base64 -w0 > "$WORK/pub.b64"
openssl pkeyutl -sign -inkey "$WORK/priv.pem" -rawin \
  -in "$REL/podium-headless-linux-x64.tar.gz" -out "$REL/podium-headless-linux-x64.tar.gz.sig.raw"
base64 -w0 "$REL/podium-headless-linux-x64.tar.gz.sig.raw" > "$REL/podium-headless-linux-x64.tar.gz.sig"
# The fixture payload is architecture-neutral; duplicate the signed bytes under
# the ARM64 release name so platform selection is tested independently of compilation.
cp "$REL/podium-headless-linux-x64.tar.gz" "$REL/podium-headless-linux-arm64.tar.gz"
cp "$REL/podium-headless-linux-x64.tar.gz.sig" "$REL/podium-headless-linux-arm64.tar.gz.sig"

# install.sh reads PODIUM_INSTALL_BASE (file:// or http) + PODIUM_INSTALL_PUBKEY (override) for tests.
export PODIUM_INSTALL_BASE="file://$REL"
PODIUM_INSTALL_PUBKEY="$(cat "$WORK/pub.b64")"
export PODIUM_INSTALL_PUBKEY

LOG="$WORK/stub.log"
run_install() { rm -f "$LOG"; env PODIUM_STUB_LOG="$LOG" sh "$ROOT/install.sh" "$@"; }
logged() { grep -F -- "$1" "$LOG" >/dev/null; }

echo "== plain install =="
run_install
test -x "$HOME/.local/bin/podium"            || { echo FAIL: no launcher symlink; exit 1; }
test -f "$HOME/.local/share/podium/VERSION"  || { echo FAIL: bundle not installed; exit 1; }

echo "== the handoff carries what only the shell knew [R2] =="
# install.sh's OWN flags are not install-finish's, so a bare "$@" forward would be wrong.
logged 'stub-finish install-finish --channel stable --instance default' \
  || { echo "FAIL: handoff did not carry channel/instance"; cat "$LOG"; exit 1; }
logged "--dest $HOME/.local/share/podium --bin $HOME/.local/bin --command podium" \
  || { echo "FAIL: handoff did not carry dest/bin/command"; cat "$LOG"; exit 1; }

echo "== the handoff happens only AFTER signature verification [R2] =="
# Ordering, not just presence: a handoff that ran before the check would be a bypass of it.
grep -n 'openssl pkeyutl -verify' "$ROOT/install.sh" >/dev/null || { echo "FAIL: no verify step"; exit 1; }
verify_line="$(grep -n 'signature verification FAILED' "$ROOT/install.sh" | head -1 | cut -d: -f1)"
exec_line="$(grep -n 'exec "\$BIN/\$COMMAND"' "$ROOT/install.sh" | head -1 | cut -d: -f1)"
test "$verify_line" -lt "$exec_line" \
  || { echo "FAIL: the exec handoff is not after signature verification"; exit 1; }

echo "== a join token travels in the ENVIRONMENT, never in argv =="
# A live pairing code in argv is readable by every other user on the box via /proc/*/cmdline.
run_install --join TESTTOKEN
logged 'stub-finish-token TESTTOKEN' || { echo "FAIL: join token not passed in the environment"; exit 1; }
if logged 'stub-finish install-finish' && grep -F 'stub-finish install-finish' "$LOG" | grep -F 'TESTTOKEN' >/dev/null; then
  echo "FAIL: join token leaked into install-finish argv"; exit 1
fi

echo "== --agents, --vps and PODIUM_NO_MODIFY_PATH reach the handoff =="
run_install --agents codex,claude-code,grok
logged '--agents codex,claude-code,grok' || { echo "FAIL: --agents not forwarded"; exit 1; }
run_install --vps
logged '--vps' || { echo "FAIL: --vps not forwarded"; exit 1; }
rm -f "$LOG"; env PODIUM_STUB_LOG="$LOG" PODIUM_NO_MODIFY_PATH=1 sh "$ROOT/install.sh" >/dev/null
logged '--no-modify-path' || { echo "FAIL: PODIUM_NO_MODIFY_PATH not forwarded"; exit 1; }

echo "== --managed and --shared are accepted and change nothing [R10] =="
# POD-3309 owns whether they should mean anything. Until then they must not break a caller.
run_install --managed >/dev/null
managed="$(grep -F 'stub-finish install-finish' "$LOG")"
run_install --shared >/dev/null
shared="$(grep -F 'stub-finish install-finish' "$LOG")"
run_install >/dev/null
plain="$(grep -F 'stub-finish install-finish' "$LOG")"
test "$managed" = "$plain" && test "$shared" = "$plain" \
  || { echo "FAIL: --managed/--shared changed the handoff"; exit 1; }

echo "== a non-tty install asks for --no-interactive rather than hanging on a prompt =="
rm -f "$LOG"
env PODIUM_STUB_LOG="$LOG" sh "$ROOT/install.sh" < /dev/null >/dev/null
logged '--no-interactive' || { echo "FAIL: no-tty install did not disable prompting"; exit 1; }

echo '== under curl | sh the handoff RECONNECTS the terminal via /dev/tty =='
# THE point of the handoff: stdin is the pipe, but /dev/tty is still the controlling terminal,
# so the binary can prompt. `script` gives this test a real pty to prove it against — without
# one the else-branch always wins and the redirect would never be exercised at all.
if command -v script >/dev/null 2>&1; then
  rm -f "$LOG"
  # stdin is a PIPE (as under curl | sh), inside a pty session.
  script -qec "echo | env PODIUM_STUB_LOG=$LOG sh $ROOT/install.sh" /dev/null >/dev/null 2>&1 || true
  logged 'stub-finish-stdin tty' \
    || { echo "FAIL: piped install did not reconnect /dev/tty for the handoff"; cat "$LOG"; exit 1; }
  logged '--no-interactive' \
    && { echo "FAIL: a reconnected terminal still asked for --no-interactive"; exit 1; }
else
  echo "   (skipped: no \`script\` to allocate a pty)"
fi

echo "== an unrunnable binary reports plainly and fails, instead of claiming success [R3] =="
# Reporting a failure is part of an installer's job, so it cannot depend on the thing that
# failed. rustup hits the same case with a noexec /tmp.
rm -rf "$HOME/.local/share/podium" "$HOME/.local/bin/podium"
if unrunnable="$(env PODIUM_STUB_UNRUNNABLE=1 sh "$ROOT/install.sh" 2>&1)"; then
  echo "FAIL: install succeeded with a binary that cannot run"; exit 1
fi
grep -F 'could not be run' <<<"$unrunnable" >/dev/null \
  || { echo "FAIL: unrunnable binary was not reported"; exit 1; }
grep -F 'install-finish' <<<"$unrunnable" >/dev/null \
  || { echo "FAIL: the fallback report did not name the command to re-run"; exit 1; }

echo "== installing again keeps the OpenCode conversations in the program folder (POD-9519) =="
# Releases up to 0.4.0 store them there, and the version just installed moves them out.
rm -rf "$HOME/.local/share/podium"; run_install >/dev/null
mkdir "$HOME/.local/share/podium/opencode"
printf 'chat\n' > "$HOME/.local/share/podium/opencode/a.db"
run_install >/dev/null
grep -qx chat "$HOME/.local/share/podium/opencode/a.db" || { echo "FAIL: installing again deleted a conversation"; exit 1; }
# Going back: 0.4.0 looks in the program folder for what a newer version keeps outside it.
rm -rf "$HOME/.local/share/podium"
mkdir -p "$HOME/.local/share/podium-opencode"
printf 'chat\n' > "$HOME/.local/share/podium-opencode/b.db"
run_install >/dev/null
grep -qx chat "$HOME/.local/share/podium/opencode/b.db" || { echo "FAIL: an older version cannot find the conversations"; exit 1; }
run_install >/dev/null
grep -qx chat "$HOME/.local/share/podium-opencode/b.db" || { echo "FAIL: installing again followed the link and deleted a conversation"; exit 1; }
rm -rf "$HOME/.local/share/podium" "$HOME/.local/share/podium-opencode"

echo "== named install has an independent root and bound command =="
rm -rf "$HOME/.local/share/podium"; run_install >/dev/null
printf 'keep\n' > "$HOME/.local/share/podium/DEFAULT-SENTINEL"
env -u PODIUM_STATE_DIR PODIUM_STUB_LOG="$LOG" sh "$ROOT/install.sh" --instance blue
test -x "$HOME/.local/bin/podium-blue" || { echo FAIL: no named launcher; exit 1; }
test -f "$HOME/.local/share/podium-instances/blue/VERSION" || { echo FAIL: named bundle not installed; exit 1; }
test -f "$HOME/.local/share/podium/DEFAULT-SENTINEL" || { echo FAIL: named install replaced default bundle; exit 1; }
env -u PODIUM_STATE_DIR PODIUM_STUB_LOG="$LOG" "$HOME/.local/bin/podium-blue" status >/dev/null
grep -F 'stub-instance blue status' "$LOG" >/dev/null || { echo FAIL: named launcher did not bind identity; exit 1; }
grep -F -- '--instance blue' "$LOG" >/dev/null || { echo FAIL: named install did not tell the handoff its instance; exit 1; }
grep -F -- '--command podium-blue' "$LOG" >/dev/null || { echo FAIL: named install did not tell the handoff its command; exit 1; }

echo "== invalid instance ids fail before installation =="
if sh "$ROOT/install.sh" --instance Blue 2>/dev/null; then echo "FAIL: invalid instance accepted"; exit 1; fi

echo "== edge installs hand the edge channel to the binary that persists it =="
rm -rf "$HOME/.local/share/podium" "$HOME/.local/bin/podium" "$PODIUM_STATE_DIR"
run_install --channel edge
logged '--channel edge' || { echo "FAIL: edge install did not forward the channel"; exit 1; }

echo "== arm64 hosts select the arm64 release asset =="
ARCHBIN="$WORK/archbin"; mkdir -p "$ARCHBIN"
cat > "$ARCHBIN/uname" <<'SH'
#!/bin/sh
case "${1:-}" in
  -s) echo Linux ;;
  -m) echo aarch64 ;;
  *) echo Linux ;;
esac
SH
chmod +x "$ARCHBIN/uname"
rm -rf "$HOME/.local/share/podium" "$HOME/.local/bin/podium" "$PODIUM_STATE_DIR"
arm_output="$(env PATH="$ARCHBIN:$PATH" sh "$ROOT/install.sh")"
printf '%s\n' "$arm_output" | grep -F 'Downloading podium-headless-linux-arm64.tar.gz' >/dev/null \
  || { echo "FAIL: arm64 host did not select arm64 asset"; exit 1; }
test -f "$HOME/.local/share/podium/VERSION" || { echo FAIL: arm64-named bundle not installed; exit 1; }

echo "== authenticated fetch sends GitHub token =="
AUTHBIN="$WORK/authbin"; mkdir -p "$AUTHBIN"
cat > "$AUTHBIN/curl" <<'SH'
#!/bin/sh
log="${PODIUM_CURL_LOG:?}"
out=""
url=""
config=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --config) config="$2"; shift 2 ;;
    -D|--connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
[ -n "$config" ] && cat "$config" >> "$log"
case "$url" in
  file://*) cp "${url#file://}" "$out" ;;
  *) echo "unexpected url: $url" >&2; exit 1 ;;
esac
SH
chmod +x "$AUTHBIN/curl"
rm -rf "$HOME/.local/share/podium" "$HOME/.local/bin/podium" "$PODIUM_STATE_DIR" "$WORK/curl.log"
HANDOFF_TMP="$WORK/handoff-tmp"; mkdir -p "$HANDOFF_TMP"
env TMPDIR="$HANDOFF_TMP" PATH="$AUTHBIN:$PATH" GITHUB_TOKEN= GH_TOKEN="gh_testtoken" PODIUM_CURL_LOG="$WORK/curl.log" sh "$ROOT/install.sh" --channel edge
grep -F 'Authorization: Bearer gh_testtoken' "$WORK/curl.log" >/dev/null || { echo "FAIL: authenticated install did not send GitHub token"; exit 1; }
[ -z "$(ls -A "$HANDOFF_TMP")" ] || { echo "FAIL: the install left its download or token behind"; ls -A "$HANDOFF_TMP"; exit 1; }

echo "== primary outage fetches the artifact/signature pair from the mirror =="
MIRRORBIN="$WORK/mirrorbin"; mkdir -p "$MIRRORBIN"
cat > "$MIRRORBIN/curl" <<'SH'
#!/bin/sh
out=""; url=""; auth="no"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --config) auth="yes"; shift 2 ;;
    -D|--connect-timeout|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s auth=%s\n' "$url" "$auth" >> "$PODIUM_MIRROR_TEST_LOG"
case "$url" in
  https://github.com/madeinorbit/podium/releases/download/v0.3.1/*)
    [ -n "${PODIUM_PRIMARY_TEST_REL:-}" ] || exit 22
    cp "$PODIUM_PRIMARY_TEST_REL/${url##*/}" "$out"
    ;;
  https://github.com/*) exit 22 ;;
  https://releases.podium.do/latest/*|https://releases.podium.do/download/v0.3.1/*)
    name="${url##*/}"
    if [ -n "${PODIUM_MIRROR_BAD_SIGNATURE:-}" ] && [ "$name" = podium-headless-linux-x64.tar.gz.sig ]; then
      printf 'YmFk' > "$out"
    else cp "$PODIUM_MIRROR_TEST_REL/$name" "$out"; fi
    ;;
  *) echo "unexpected origin: $url" >&2; exit 1 ;;
esac
SH
chmod +x "$MIRRORBIN/curl"
rm -rf "$HOME/.local/share/podium" "$HOME/.local/bin/podium" "$PODIUM_STATE_DIR"
env -u PODIUM_INSTALL_BASE PATH="$MIRRORBIN:$PATH" GITHUB_TOKEN= GH_TOKEN=gh_testtoken \
  PODIUM_MIRROR_TEST_LOG="$WORK/mirror.log" PODIUM_MIRROR_TEST_REL="$REL" \
  PODIUM_STUB_LOG="$LOG" sh "$ROOT/install.sh"
test "$(wc -l < "$WORK/mirror.log")" -eq 3 || { echo "FAIL: origin retry loop"; exit 1; }
grep -F 'https://releases.podium.do/latest/podium-headless-linux-x64.tar.gz auth=no' "$WORK/mirror.log" >/dev/null \
  || { echo "FAIL: mirror artifact missing or received GitHub credentials"; exit 1; }
grep -F 'https://releases.podium.do/latest/podium-headless-linux-x64.tar.gz.sig auth=no' "$WORK/mirror.log" >/dev/null \
  || { echo "FAIL: mirror signature missing or received GitHub credentials"; exit 1; }
test -f "$HOME/.local/share/podium/VERSION" || { echo "FAIL: mirror pair did not install"; exit 1; }

echo "== mirror signature failure refuses installation =="
rm -rf "$HOME/.local/share/podium" "$HOME/.local/bin/podium"
if env -u PODIUM_INSTALL_BASE PATH="$MIRRORBIN:$PATH" \
  PODIUM_MIRROR_TEST_LOG="$WORK/mirror-bad.log" PODIUM_MIRROR_TEST_REL="$REL" \
  PODIUM_MIRROR_BAD_SIGNATURE=1 sh "$ROOT/install.sh" > "$WORK/mirror-bad-output" 2>&1; then
  echo "FAIL: invalid mirror signature installed"; exit 1
fi
grep -F 'signature verification FAILED' "$WORK/mirror-bad-output" >/dev/null \
  || { echo "FAIL: mirror failure did not reach verification"; exit 1; }
test ! -e "$HOME/.local/share/podium" || { echo "FAIL: wrote a bundle with an invalid mirror signature"; exit 1; }

echo "== version pins fetch a signed tagged bundle, preserving the update channel =="
PINREL="$WORK/pinned-release"; mkdir -p "$PINREL"
cp -R "$REL/headless" "$PINREL/headless"
printf '0.3.1\n' > "$PINREL/headless/VERSION"
( cd "$PINREL" && tar -czf podium-headless-linux-x64.tar.gz headless )
openssl pkeyutl -sign -inkey "$WORK/priv.pem" -rawin \
  -in "$PINREL/podium-headless-linux-x64.tar.gz" -out "$PINREL/signature.raw"
base64 -w0 "$PINREL/signature.raw" > "$PINREL/podium-headless-linux-x64.tar.gz.sig"
pinned_install() {
  rm -f "$LOG" "$WORK/pin-curl.log"
  env -u PODIUM_INSTALL_BASE PATH="$MIRRORBIN:$PATH" \
    GITHUB_TOKEN= GH_TOKEN=gh_testtoken \
    PODIUM_MIRROR_TEST_LOG="$WORK/pin-curl.log" PODIUM_MIRROR_TEST_REL="$PINREL" \
    PODIUM_STUB_LOG="$LOG" sh "$ROOT/install.sh" "$@"
}
PODIUM_PRIMARY_TEST_REL="$PINREL" pinned_install --version 0.3.1 >/dev/null
test "$(cat "$HOME/.local/share/podium/VERSION")" = 0.3.1 || { echo "FAIL: pinned version not installed"; exit 1; }
test "$(wc -l < "$WORK/pin-curl.log")" -eq 2 || { echo "FAIL: pinned primary not used"; exit 1; }
for name in podium-headless-linux-x64.tar.gz podium-headless-linux-x64.tar.gz.sig; do
  grep -Fx "https://github.com/madeinorbit/podium/releases/download/v0.3.1/$name auth=yes" "$WORK/pin-curl.log" >/dev/null \
    || { echo "FAIL: pinned GitHub asset/signature missing"; exit 1; }
done
logged '--channel stable' || { echo "FAIL: pin changed future update channel"; exit 1; }

echo "== PODIUM_VERSION accepts a tag and falls back to the same tag on the mirror =="
PODIUM_VERSION=v0.3.1 pinned_install >/dev/null
test "$(cat "$HOME/.local/share/podium/VERSION")" = 0.3.1 || { echo "FAIL: environment pin ignored"; exit 1; }
test "$(wc -l < "$WORK/pin-curl.log")" -eq 3 || { echo "FAIL: pinned fallback retry loop"; exit 1; }
for name in podium-headless-linux-x64.tar.gz podium-headless-linux-x64.tar.gz.sig; do
  grep -Fx "https://releases.podium.do/download/v0.3.1/$name auth=no" "$WORK/pin-curl.log" >/dev/null \
    || { echo "FAIL: pinned mirror asset/signature missing"; exit 1; }
done
PODIUM_VERSION=9.9.9 PODIUM_PRIMARY_TEST_REL="$PINREL" pinned_install --version=v0.3.1 --channel edge >/dev/null
logged '--channel edge' || { echo "FAIL: pinned edge channel not forwarded"; exit 1; }
test "$(cat "$HOME/.local/share/podium/VERSION")" = 0.3.1 || { echo "FAIL: CLI pin did not override environment"; exit 1; }

echo "== invalid pins refuse before fetching or replacing the installation =="
for version in '' v edge ../0.3.1 '0.3.1?x' '0.3.1 extra' $'0.3.1\nextra' $'0.3.1\n0.3.2'; do
  if pinned_install --version="$version" > "$WORK/pin-bad-output" 2>&1; then
    echo "FAIL: invalid version accepted: $version"; exit 1
  fi
  test ! -e "$WORK/pin-curl.log" || { echo "FAIL: fetched an invalid version"; exit 1; }
done

echo "== a signed bundle for the wrong version leaves the old installation intact =="
if PODIUM_PRIMARY_TEST_REL="$REL" pinned_install --version 0.3.1 > "$WORK/pin-wrong-output" 2>&1; then
  echo "FAIL: signed bundle for the wrong version installed"; exit 1
fi
grep -F 'does not match requested version' "$WORK/pin-wrong-output" >/dev/null \
  || { echo "FAIL: wrong bundle version not reported"; exit 1; }
test "$(cat "$HOME/.local/share/podium/VERSION")" = 0.3.1 || { echo "FAIL: mismatch replaced the installed bundle"; exit 1; }

echo "== a pinned release still refuses an invalid signature =="
if PODIUM_MIRROR_BAD_SIGNATURE=1 pinned_install --version 0.3.1 > "$WORK/pin-signature-output" 2>&1; then
  echo "FAIL: pinned release bypassed signature verification"; exit 1
fi
grep -F 'signature verification FAILED' "$WORK/pin-signature-output" >/dev/null \
  || { echo "FAIL: pin did not reach signature verification"; exit 1; }
test "$(cat "$HOME/.local/share/podium/VERSION")" = 0.3.1 || { echo "FAIL: bad signature replaced installed bundle"; exit 1; }

echo "== tamper rejection [R1] =="
printf 'x' >> "$REL/podium-headless-linux-x64.tar.gz"   # corrupt after signing
rm -rf "$HOME/.local/share/podium" "$HOME/.local/bin/podium"
if sh "$ROOT/install.sh" 2>/dev/null; then echo "FAIL: tampered install succeeded"; exit 1; fi
test ! -e "$HOME/.local/share/podium" || { echo FAIL: wrote bundle despite bad sig; exit 1; }

echo "ALL OK"
