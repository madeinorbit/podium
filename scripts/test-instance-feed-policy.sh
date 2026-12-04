#!/bin/sh
# Environment policy for provisioned test and lab machines:
#   PODIUM_UPDATE_FEED_POLLING=off  no background public-feed polling
#   PODIUM_DEVELOPMENT=1            Labs → Podium development on, so this
#                                   machine's telemetry reads as a test install
set -eu
policy_root=${1:-/}
mkdir -p "$policy_root/etc/environment.d"
printf 'PODIUM_UPDATE_FEED_POLLING=off\n' >"$policy_root/etc/environment.d/80-podium-update-feed.conf"
printf 'PODIUM_DEVELOPMENT=1\n' >"$policy_root/etc/environment.d/80-podium-development.conf"
# PAM/SSH login shells read /etc/environment; user managers read environment.d.
touch "$policy_root/etc/environment"
sed -e '/^PODIUM_UPDATE_FEED_POLLING=/d' -e '/^PODIUM_DEVELOPMENT=/d' "$policy_root/etc/environment" >"$policy_root/etc/environment.podium-new"
printf 'PODIUM_UPDATE_FEED_POLLING=off\nPODIUM_DEVELOPMENT=1\n' >>"$policy_root/etc/environment.podium-new"
cat "$policy_root/etc/environment.podium-new" >"$policy_root/etc/environment"
rm "$policy_root/etc/environment.podium-new"
