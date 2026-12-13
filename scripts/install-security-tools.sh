#!/usr/bin/env bash
set -euo pipefail
# Immutable release bytes, checked against the publisher's SHA-256 asset digest.
# No npm registry, project install or lifecycle script is involved.
tool=${1:?usage: install-security-tools.sh osv|trivy destination}
destination=${2:?destination is required}
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) arch=amd64 ;;
  Linux/aarch64|Linux/arm64) arch=arm64 ;;
  *) echo 'Security tools require Linux x64 or arm64' >&2; exit 1 ;;
esac
case "$tool/$arch" in
  osv/amd64) version=2.7.1; asset=osv-scanner_linux_amd64; digest=fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8 ;;
  osv/arm64) version=2.7.1; asset=osv-scanner_linux_arm64; digest=983d22fbad9724514e3fcc6acc83b5fa64c5ffa6b0d9f510028f22c1b223ff81 ;;
  trivy/amd64) version=0.77.0; asset=trivy_0.77.0_Linux-64bit.tar.gz; digest=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6 ;;
  trivy/arm64) version=0.77.0; asset=trivy_0.77.0_Linux-ARM64.tar.gz; digest=fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595 ;;
  *) echo "Unknown security tool: $tool" >&2; exit 1 ;;
esac
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
mkdir -p "$destination"
if [ "$tool" = osv ]; then repository=google/osv-scanner; else repository=aquasecurity/trivy; fi
curl --fail --silent --show-error --location --retry 3 \
  "https://github.com/$repository/releases/download/v$version/$asset" -o "$temporary/$asset"
printf '%s  %s\n' "$digest" "$temporary/$asset" | sha256sum --check --status
if [ "$tool" = osv ]; then
  install -m 0755 "$temporary/$asset" "$destination/osv-scanner"
else
  tar -xzf "$temporary/$asset" -C "$temporary" trivy
  install -m 0755 "$temporary/trivy" "$destination/trivy"
fi
