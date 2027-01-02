#!/usr/bin/env bash
# native-care-v1
# The reviewed Android client supplies exactly one binary payload on stdin.
set -euo pipefail
set +x
umask 077
[[ $# == 3 || ( $# == 4 && $4 == care ) ]] || exit 31
host=$1 review=$2 digest=$3
[[ "$host" =~ ^[a-z0-9][a-z0-9.-]{1,251}[a-z0-9]$ && "$review" =~ ^(ubuntu|debian)-(fresh|resume)-native$ &&
   "$digest" =~ ^[0-9a-f]{64}$ && $EUID = 0 && ! -L /opt && $(stat -c '%u:%a' /opt) =~ ^0:7[05][05]$ ]] || exit 31
exec 8</opt
flock -n 8 || exit 31
# stdout is the pairing receipt. Never stream a log line, command or URL.
progress() { printf 'MCSTEP1 %s\n' "$1" >&2 || :; }
state=/opt/myclaw-native
stage=$(mktemp -d /opt/.myclaw-upload-XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
head -c 10000001 >payload.tar.gz
progress verify
[[ $(stat -c %s payload.tar.gz) -le 10000000 ]] || exit 32
printf '%s  payload.tar.gz\n' "$digest" | sha256sum --status -c - || exit 32
mkdir tree
tar --no-same-owner -xzf payload.tar.gz -C tree || exit 32
source tree/native/state.sh
validate_review() {
  result=$(bash tree/native/check.sh "$host")
  read -r proto ok distro mode driver memory disk <<< "$result"
  [[ "$proto $ok" = "EASY1 OK" && "$driver" = native && "$review" = "$distro-$mode-native" ]] || exit 31
  # A paired owner must invite the next device. Stop before caching a new
  # bundle or asking systemd to do any work, even with an older installed build.
  if [[ "$mode" == resume ]]; then check_resume; fi
  bash tree/native/https.sh plan "$host" >/dev/null || exit 39
}
validate_review
if [[ ! -f "$state/ready" ]]; then
  # First boot may install packages, create users or take ports after the probe.
  progress initialize
  python3 -I -B tree/native/cloud-init.py
  validate_review
fi
if [[ "$mode" == fresh ]]; then
  mkdir identity
  printf 'native-v1 %s %s\n' "$host" "$distro" >identity/identity
  mv -T identity "$state"
fi
release="$state/build-$digest"
if [[ -e "$release" || -L "$release" ]]; then
  [[ ! -L "$release" && -d "$release" && $(stat -c '%u:%a' "$release") == 0:700 ]] || exit 32
  diff -qr --no-dereference tree "$release" >/dev/null || exit 32
else
  mv -T tree "$release"
fi
# A network failure must not tear down the install or delete the unit's input.
cd "$release"
# The unit appends fixed milestones to this attempt's private staging area.
# Never connect the lifetime of the systemd job to an SSH pipe.
drain_steps() {
  local step
  while IFS= read -r step <&7; do
    case "$step" in packages|download|start|https) progress "$step" ;; esac
  done
}
: >"$stage/steps"
systemd-run --quiet --collect --wait --unit=myclaw-native-deploy \
  --property=RuntimeMaxSec=2400 --property=UMask=0077 \
  /usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C \
  MYCLAW_INSTALL_STEPS="$stage/steps" \
  /bin/bash "$release/native/run.sh" apply "$host" --yes </dev/null >/dev/null &
deploy=$!
{
  while kill -0 "$deploy" 2>/dev/null; do
    drain_steps
    command sleep 0.5
  done
  drain_steps
} 7<"$stage/steps"
wait "$deploy"
if [[ $# == 4 ]]; then
  # Never delay a short-lived invitation while waiting for the package manager.
  # No pairing data or credentials are passed to this optional step.
  progress updates
  report=$(python3 -I -B native/care.py "$host" install 2>/dev/null) || {
    code=$?
    case "$code" in 45|46) exit "$code" ;; esac
    report=
  }
fi
# Only SSH sees the invitation. It never crosses the systemd journal.
progress pair
bash native/run.sh pair "$host"
if [[ $# == 4 && -n ${report:-} ]]; then printf '%s\n' "$report"; fi
