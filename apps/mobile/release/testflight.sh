#!/bin/bash
# Archive, sign and export (or upload) the Podium iOS app for .github/workflows/ios-testflight.yml.
# Run from apps/mobile after `expo prebuild -p ios --clean`, `pod install` and scripts/ios-release.ts stamp.
#
#   release/testflight.sh archive   signed App Store IPA under build/TestFlight/export, no upload
#   release/testflight.sh upload    same archive, exported straight to App Store Connect as
#                                   TestFlight Internal Only
#   release/testflight.sh cleanup   restore keychains, delete credentials and installed profiles
#
# Signing is manual: the Apple Distribution certificate from APPLE_CERTIFICATE and the App Store
# profile named in scripts/ios-release.ts (PROFILE_NAME). Xcode's automatic signing is not used: it
# creates a development certificate per machine, which a throwaway CI keychain loses after the
# first run. Credentials live under RUNNER_TEMP and are removed on success, failure and cancellation.
set -euo pipefail
# Not ${VAR:?}: under macOS /bin/bash 3.2 that error exits 0 once an EXIT trap is set.
require() { if [[ -z "${!1:-}" ]]; then echo "::error::$2" >&2; exit 1; fi; }

mode=${1:-}
case "$mode" in archive|upload|cleanup) ;; *) echo 'Usage: release/testflight.sh archive|upload|cleanup' >&2; exit 2 ;; esac
signing_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/podium-signing-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
keychain="$signing_dir/signing.keychain-db"
profile_dirs=("$HOME/Library/MobileDevice/Provisioning Profiles" "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles")
# Every release job on one Mac user swaps the user's keychain search list. One machine-wide lock
# serializes that window; onAI's mobile/ios/Tools/testflight.sh uses the same path.
lock_dir=${CI_SIGNING_LOCK_DIR:-$HOME/Library/Caches/ci-apple-signing.lock}
lock_held=0

acquire_signing_lock() {
    local waited=0 holder
    mkdir -p "$(dirname "$lock_dir")"
    until mkdir "$lock_dir" 2>/dev/null; do
        holder=$(cat "$lock_dir/pid" 2>/dev/null || true)
        if [[ -n "$holder" ]] && ! kill -0 "$holder" 2>/dev/null; then
            if [[ "$(cat "$lock_dir/pid" 2>/dev/null || true)" == "$holder" ]]; then
                echo "Removing stale signing lock left by pid $holder"
                rm -rf "$lock_dir"
            fi
            continue
        fi
        if (( waited % 60 == 0 )); then echo "Waiting for another release on this Mac to finish signing (${waited}s)"; fi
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

read_keychain_list() {
    local line
    while IFS= read -r line; do
        line=${line#"${line%%[![:space:]]*}"}; line=${line#\"}; line=${line%\"}
        [[ -n "$line" ]] && printf '%s\n' "$line"
    done < "$1"
}

cleanup() {
    # A restore failure must never skip deletion of private-key material.
    set +e
    if [[ -f "$signing_dir/keychains.txt" ]]; then
        if [[ "$lock_held" != 1 ]]; then acquire_signing_lock; fi
        local previous=()
        while IFS= read -r line; do previous+=("$line"); done < <(read_keychain_list "$signing_dir/keychains.txt")
        security list-keychains -d user -s "${previous[@]}"
        if [[ -f "$signing_dir/default-keychain.txt" ]]; then
            security default-keychain -d user -s "$(read_keychain_list "$signing_dir/default-keychain.txt" | head -1)"
        fi
    fi
    if [[ -f "$keychain" ]]; then security delete-keychain "$keychain"; fi
    if [[ -f "$signing_dir/installed-profiles.txt" ]]; then
        while IFS= read -r installed; do rm -f "$installed"; done < "$signing_dir/installed-profiles.txt"
    fi
    rm -rf "$signing_dir"
    release_signing_lock
}
if [[ "$mode" == cleanup ]]; then cleanup; exit 0; fi
# Keep the failing status through cleanup.
trap 'status=$?; cleanup; exit "$status"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077
mkdir -p "$signing_dir"

require APPLE_TEAM_ID "Missing APPLE_TEAM_ID"
require APPLE_API_KEY "Missing App Store Connect key ID (APPLE_API_KEY)"
require APPLE_API_ISSUER "Missing App Store Connect issuer ID (APPLE_API_ISSUER)"
require APPLE_API_KEY_CONTENT "Missing App Store Connect .p8 content (APPLE_API_KEY_CONTENT)"
require APPLE_CERTIFICATE "Missing the base64 Apple Distribution .p12 (APPLE_CERTIFICATE)"
require APPLE_CERTIFICATE_PASSWORD "Missing the .p12 password (APPLE_CERTIFICATE_PASSWORD)"
require PODIUM_IOS_BUILD_NUMBER "Missing build number; run scripts/ios-release.ts check first"
export APPLE_API_KEY_PATH="$signing_dir/AuthKey_${APPLE_API_KEY}.p8"
printf '%s\n' "$APPLE_API_KEY_CONTENT" > "$APPLE_API_KEY_PATH"
unset APPLE_API_KEY_CONTENT
grep -q -- '-----BEGIN PRIVATE KEY-----' "$APPLE_API_KEY_PATH" \
    || { echo '::error::APPLE_API_KEY_CONTENT is not a PEM private key (missing BEGIN line).' >&2; exit 1; }
printf '%s' "$APPLE_CERTIFICATE" | /usr/bin/base64 --decode > "$signing_dir/distribution.p12"
certificate_password=$APPLE_CERTIFICATE_PASSWORD
unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY

# The signing keychain: the distribution identity plus Apple's current WWDR intermediate (G3),
# without which the identity is not valid on a machine that only has the expired one.
acquire_signing_lock
security list-keychains -d user > "$signing_dir/keychains.txt"
security default-keychain -d user > "$signing_dir/default-keychain.txt"
keychain_password=$(openssl rand -hex 32)
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$signing_dir/distribution.p12" -k "$keychain" -P "$certificate_password" -T /usr/bin/codesign -T /usr/bin/security \
    || { echo '::error::Could not import APPLE_CERTIFICATE with APPLE_CERTIFICATE_PASSWORD.' >&2; exit 1; }
unset certificate_password
curl -sSfL --retry 3 -o "$signing_dir/AppleWWDRCAG3.cer" https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer
security import "$signing_dir/AppleWWDRCAG3.cer" -k "$keychain" >/dev/null || true
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$keychain" >/dev/null
previous=()
while IFS= read -r line; do previous+=("$line"); done < <(read_keychain_list "$signing_dir/keychains.txt")
security list-keychains -d user -s "$keychain" "${previous[@]}"
security default-keychain -d user -s "$keychain"
if ! security find-identity -v -p codesigning "$keychain" | grep -q '"Apple Distribution: '; then
    security find-identity -p codesigning "$keychain" >&2
    echo '::error::APPLE_CERTIFICATE holds no valid Apple Distribution identity.' >&2
    exit 1
fi

# The App Store provisioning profile, fetched by name; Xcode looks in both directories.
profile_name=$(bun -e 'import { PROFILE_NAME } from "./scripts/ios-release.ts"; console.log(PROFILE_NAME)')
profile_uuid=$(bun scripts/ios-release.ts profile "$signing_dir/app.mobileprovision")
for dir in "${profile_dirs[@]}"; do
    mkdir -p "$dir"
    if [[ ! -f "$dir/$profile_uuid.mobileprovision" ]]; then
        cp "$signing_dir/app.mobileprovision" "$dir/$profile_uuid.mobileprovision"
        echo "$dir/$profile_uuid.mobileprovision" >> "$signing_dir/installed-profiles.txt"
    fi
done
echo "Signing with \"$profile_name\" ($profile_uuid) and the Apple Distribution identity."

python3 release/manual-signing.py ios/Podium.xcodeproj/project.pbxproj Podium "$APPLE_TEAM_ID" "$profile_name"

release_dir=build/TestFlight
archive="$release_dir/Podium.xcarchive"
rm -rf "$release_dir"
mkdir -p "$release_dir"
if ! xcodebuild -workspace ios/Podium.xcworkspace -scheme Podium -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive" -derivedDataPath build/DerivedDataRelease \
    OTHER_CODE_SIGN_FLAGS="--keychain $keychain" archive; then
    echo '::error::Archive failed; see the xcodebuild error above.' >&2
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
codesign -dvv "$app" 2>&1 | grep -E '^Authority=Apple Distribution' \
    || { echo '::error::The archived app is not signed with the Apple Distribution identity.' >&2; exit 1; }

# Upload mode exports straight to App Store Connect, like Xcode's Organizer with
# "TestFlight Internal Only" ticked; archive mode writes the IPA locally.
destination=export
if [[ "$mode" == upload ]]; then destination=upload; fi
bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")
cat > "$release_dir/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$destination</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>provisioningProfiles</key><dict><key>$bundle_id</key><string>$profile_name</string></dict>
  <key>teamID</key><string>$APPLE_TEAM_ID</string>
  <key>testFlightInternalTestingOnly</key><true/>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
PLIST
if ! xcodebuild -exportArchive -archivePath "$archive" -exportPath "$release_dir/export" \
    -exportOptionsPlist "$release_dir/ExportOptions.plist" \
    -authenticationKeyPath "$APPLE_API_KEY_PATH" -authenticationKeyID "$APPLE_API_KEY" -authenticationKeyIssuerID "$APPLE_API_ISSUER"; then
    echo "::error::Export ($destination) failed; see the xcodebuild error above." >&2
    exit 1
fi
unset keychain_password

version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Info.plist")
if [[ "$mode" == upload ]]; then
    result="Uploaded Podium $version ($archived_build) to App Store Connect as TestFlight Internal Only."
else
    result="Exported signed Podium $version ($archived_build) IPA without upload."
fi
echo "$result"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then printf '%s\n\n' "$result" >> "$GITHUB_STEP_SUMMARY"; fi
