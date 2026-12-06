#!/bin/bash
# Archive, sign and export (or upload) the Podium iOS app for .github/workflows/ios-testflight.yml.
# Run from apps/mobile after `expo prebuild -p ios --clean` and scripts/ios-release.ts stamp.
#
#   release/testflight.sh archive   signed App Store IPA under build/TestFlight/export, no upload
#   release/testflight.sh upload    same archive, exported straight to App Store Connect as
#                                   TestFlight Internal Only
#   release/testflight.sh cleanup   restore keychains and delete credentials (the workflow's always() step)
#
# Credentials live under RUNNER_TEMP and are removed on success, failure and cancellation.
set -euo pipefail

mode=${1:-}
case "$mode" in archive|upload|cleanup) ;; *) echo 'Usage: release/testflight.sh archive|upload|cleanup' >&2; exit 2 ;; esac
signing_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/podium-signing-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
keychain="$signing_dir/signing.keychain-db"
# Every release job on this Mac user (Podium and onAI runners alike) swaps the user's default
# keychain and search list. One machine-wide lock serializes that window; onAI's
# mobile/ios/Tools/testflight.sh uses the same path.
lock_dir=${CI_SIGNING_LOCK_DIR:-$HOME/Library/Caches/ci-apple-signing.lock}
lock_held=0

acquire_signing_lock() {
    local waited=0 holder
    mkdir -p "$(dirname "$lock_dir")"
    until mkdir "$lock_dir" 2>/dev/null; do
        holder=$(cat "$lock_dir/pid" 2>/dev/null || true)
        if [[ -n "$holder" ]] && ! kill -0 "$holder" 2>/dev/null; then
            # The holder died without cleanup (cancelled job). Re-read before removing.
            if [[ "$(cat "$lock_dir/pid" 2>/dev/null || true)" == "$holder" ]]; then
                echo "Removing stale signing lock left by pid $holder"
                rm -rf "$lock_dir"
            fi
            continue
        fi
        if (( waited % 60 == 0 )); then
            echo "Waiting for another release on this Mac to finish signing (pid ${holder:-starting}, ${waited}s)"
        fi
        if (( waited >= ${CI_SIGNING_LOCK_TIMEOUT:-3600} )); then
            echo '::error::Timed out waiting for the signing lock held by another release on this Mac.' >&2
            exit 1
        fi
        sleep 5
        waited=$((waited + 5))
    done
    echo "$$" > "$lock_dir/pid"
    lock_held=1
}

release_signing_lock() {
    if [[ "$lock_held" == 1 ]]; then rm -rf "$lock_dir"; lock_held=0; fi
}

restore_keychains() {
    local name
    for name in keychains default-keychain; do
        [[ -f "$signing_dir/$name.txt" ]] || continue
        # Each line of `security list-keychains` is one quoted path.
        local paths=()
        while IFS= read -r line; do
            line=${line#"${line%%[![:space:]]*}"}
            line=${line#\"}; line=${line%\"}
            [[ -n "$line" ]] && paths+=("$line")
        done < "$signing_dir/$name.txt"
        if [[ "$name" == keychains ]]; then
            security list-keychains -d user -s "${paths[@]}"
        elif (( ${#paths[@]} )); then
            security default-keychain -d user -s "${paths[0]}"
        fi
    done
}

cleanup() {
    # A restore failure must never skip deletion of private-key material.
    set +e
    if [[ -f "$signing_dir/keychains.txt" ]]; then
        # A cancelled run's restore must not clobber another job's keychain swap.
        if [[ "$lock_held" != 1 ]]; then acquire_signing_lock; fi
        restore_keychains
    fi
    if [[ -f "$keychain" ]]; then security delete-keychain "$keychain"; fi
    rm -rf "$signing_dir"
    release_signing_lock
}
if [[ "$mode" == cleanup ]]; then cleanup; exit 0; fi
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077
mkdir -p "$signing_dir"

: "${APPLE_TEAM_ID:?Missing APPLE_TEAM_ID}"
: "${APPLE_API_KEY:?Missing App Store Connect key ID (APPLE_API_KEY)}"
: "${APPLE_API_ISSUER:?Missing App Store Connect issuer ID (APPLE_API_ISSUER)}"
: "${APPLE_API_KEY_CONTENT:?Missing App Store Connect .p8 content (APPLE_API_KEY_CONTENT)}"
: "${PODIUM_IOS_BUILD_NUMBER:?Missing build number; run scripts/ios-release.ts check first}"
key_path="$signing_dir/AuthKey_${APPLE_API_KEY}.p8"
printf '%s\n' "$APPLE_API_KEY_CONTENT" > "$key_path"
unset APPLE_API_KEY_CONTENT
grep -q -- '-----BEGIN PRIVATE KEY-----' "$key_path" \
    || { echo '::error::APPLE_API_KEY_CONTENT is not a PEM private key (missing BEGIN line).' >&2; exit 1; }

# Keep the optional fallback certificate out of every child process's environment.
distribution_identity=${APPLE_SIGNING_IDENTITY:-}
distribution_certificate=${APPLE_CERTIFICATE:-}
distribution_password=${APPLE_CERTIFICATE_PASSWORD:-}
unset APPLE_SIGNING_IDENTITY APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD
case "$distribution_identity" in
    "Apple Distribution"|"Apple Distribution:"*)
        echo 'Trying cloud-managed distribution signing first; the stored Apple Distribution .p12 is the fallback.' ;;
    "")
        echo 'No signing identity configured: cloud-managed distribution signing through the API key only.' ;;
    *)
        echo "Ignoring APPLE_SIGNING_IDENTITY '${distribution_identity%%:*}': only an Apple Distribution certificate can sign an iOS app (Developer ID is Mac-only)."
        distribution_identity='' ;;
esac

# Xcode may create a development identity while archiving. Keep it in a throwaway keychain.
acquire_signing_lock
security list-keychains -d user > "$signing_dir/keychains.txt"
security default-keychain -d user > "$signing_dir/default-keychain.txt"
keychain_password=$(openssl rand -hex 32)
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
previous=()
while IFS= read -r line; do
    line=${line#"${line%%[![:space:]]*}"}; line=${line#\"}; line=${line%\"}
    [[ -n "$line" ]] && previous+=("$line")
done < "$signing_dir/keychains.txt"
security list-keychains -d user -s "$keychain" "${previous[@]}"
security default-keychain -d user -s "$keychain"

authentication=(-allowProvisioningUpdates -authenticationKeyPath "$key_path"
    -authenticationKeyID "$APPLE_API_KEY" -authenticationKeyIssuerID "$APPLE_API_ISSUER")
release_dir=build/TestFlight
archive="$release_dir/Podium.xcarchive"
rm -rf "$release_dir"
mkdir -p "$release_dir"

if ! xcodebuild -workspace ios/Podium.xcworkspace -scheme Podium -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive" \
    -derivedDataPath build/DerivedDataRelease \
    "${authentication[@]}" "DEVELOPMENT_TEAM=$APPLE_TEAM_ID" archive; then
    echo '::error::Archive failed. If signing failed, the API key needs the Admin or App Manager role with access to Certificates, Identifiers & Profiles.' >&2
    exit 1
fi
app="$archive/Products/Applications/Podium.app"
[[ -d "$app" ]] || { echo "::error::No app in the archive at $app" >&2; exit 1; }
archived_build=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$app/Info.plist")
if [[ "$archived_build" != "$PODIUM_IOS_BUILD_NUMBER" ]]; then
    echo "::error::Archived CFBundleVersion is $archived_build, expected $PODIUM_IOS_BUILD_NUMBER." >&2
    exit 1
fi
codesign --verify --deep --strict "$app"

# Upload mode exports straight to App Store Connect, like Xcode's Organizer with
# "TestFlight Internal Only" ticked; archive mode writes the IPA locally.
destination=export
if [[ "$mode" == upload ]]; then destination=upload; fi
cat > "$release_dir/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$destination</string>
  <key>signingStyle</key><string>automatic</string>
  <key>teamID</key><string>$APPLE_TEAM_ID</string>
  <key>testFlightInternalTestingOnly</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
PLIST

export_archive() {
    xcodebuild -exportArchive -archivePath "$archive" -exportPath "$release_dir/export" \
        -exportOptionsPlist "$release_dir/ExportOptions.plist" "${authentication[@]}"
}
signing_method='cloud-managed distribution (no stored .p12 imported)'
if ! export_archive; then
    if [[ -z "$distribution_identity" ]]; then
        echo '::error::Export failed and no Apple Distribution fallback is configured. The API key role must permit cloud-managed distribution signing (Admin or App Manager), or add an Apple Distribution .p12.' >&2
        exit 1
    fi
    : "${distribution_certificate:?Missing base64 Apple Distribution .p12 (APPLE_CERTIFICATE)}"
    : "${distribution_password:?Missing .p12 password (APPLE_CERTIFICATE_PASSWORD)}"
    echo 'Cloud-managed export failed; retrying with the stored Apple Distribution .p12 in the temporary keychain.'
    printf '%s' "$distribution_certificate" | /usr/bin/base64 --decode > "$signing_dir/distribution.p12"
    security import "$signing_dir/distribution.p12" -k "$keychain" -P "$distribution_password" \
        -T /usr/bin/codesign -T /usr/bin/security
    security set-key-partition-list -S apple-tool:,apple:,codesign: -k "$keychain_password" "$keychain" >/dev/null
    if ! security find-identity -v -p codesigning "$keychain" | grep -Fq "$distribution_identity"; then
        echo '::error::The imported .p12 does not contain the configured Apple Distribution identity.' >&2
        exit 1
    fi
    rm -rf "$release_dir/export"
    export_archive || { echo '::error::Export failed with the Apple Distribution fallback too.' >&2; exit 1; }
    signing_method='stored Apple Distribution .p12 fallback'
fi
unset distribution_certificate distribution_password keychain_password

version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Info.plist")
if [[ "$mode" == upload ]]; then
    result="Uploaded Podium $version ($archived_build) to App Store Connect as TestFlight Internal Only."
else
    result="Exported signed Podium $version ($archived_build) IPA without upload."
fi
echo "$result Distribution signing: $signing_method"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '%s\n\nDistribution signing: %s\n' "$result" "$signing_method" >> "$GITHUB_STEP_SUMMARY"
fi
