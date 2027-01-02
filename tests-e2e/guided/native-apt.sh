#!/usr/bin/env bash
# Offline, unprivileged tests. All package management and sleeps are fakes.
set -euo pipefail
cd "$(dirname "$0")/../.."
source packaging/guided/native/apt.sh
lab=$(mktemp -d)
trap 'rm -rf -- "$lab"' EXIT
export TMPDIR="$lab"

expect_status() {
  local want=$1 got=0
  shift
  "$@" || got=$?
  [[ $got == "$want" ]] || { echo "$* returned $got, expected $want" >&2; exit 1; }
}
sleep() {
  [[ "$1" == 5 ]] || return 1
  echo wait >>"$lab/waits"
  SECONDS=$((SECONDS + 180))
  # Also bound the test if the retry budget regresses.
  [[ $(wc -l <"$lab/waits") -lt 3 ]]
}
lslocks() { echo "${held_lock:-}"; }
dpkg() {
  [[ "$*" == --audit ]] || return 1
  printf '%s' "${report:-}"
  return "${audit_status:-0}"
}
apt-get() {
  [[ $LC_ALL == C && $DEBIAN_FRONTEND == noninteractive && $(umask) == 0022 ]] || return 1
  printf '%s\n' "$*" >>"$lab/calls"
  if [[ -n ${problem:-} && ( ${persistent:-} || ! -e "$lab/waits" ) ]]; then
    echo "$problem" >&2
    return 100
  fi
}
playwright() {
  [[ "$*" == 'install-deps chromium' ]] || return 1
  grep -Fxq 'APT::Get::Remove "false";' "$APT_CONFIG" || return 1
  grep -Fxq 'APT::Update::Error-Mode "any";' "$APT_CONFIG" || return 1
  printf '%s\n' "$APT_CONFIG" >"$lab/config"
  apt-get install
}

umask 077
problem='E: Could not get lock /var/lib/apt/lists/lock. It is held by process 123'
expect_status 0 guided_apt_update
[[ $(wc -l <"$lab/calls") == 2 && $(umask) == 0077 ]]
grep -q 'APT::Update::Error-Mode=any update' "$lab/calls"
for lock in /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/cache/apt/archives/lock; do
  : >"$lab/waits"
  problem="E: Could not get lock $lock. It is held by process 123"
  persistent=1 expect_status 41 guided_apt_install curl ca-certificates
  [[ $(wc -l <"$lab/waits") == 1 ]]
done
grep -q -- '--no-remove install -y --no-install-recommends curl ca-certificates' "$lab/calls"

: >"$lab/waits"
persistent=1
problem='E: dpkg was interrupted, you must manually run dpkg --configure -a'
expect_status 42 guided_apt_install curl
problem='E: Could not open lock file /var/lib/dpkg/lock-frontend - Permission denied
E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?'
expect_status 33 guided_apt_install curl
problem='E: Failed to fetch packages'
expect_status 33 guided_apt_update
[[ ! -s "$lab/waits" ]]
held_lock=/var/lib/dpkg/lock report='In progress' expect_status 41 guided_apt_update
: >"$lab/waits"
problem=''
report='The following packages are only half configured' expect_status 42 guided_apt_install curl
held_lock=/var/lib/dpkg/lock report='In progress' expect_status 41 guided_dpkg_audit
: >"$lab/waits"
audit_status=1 expect_status 42 guided_dpkg_audit
expect_status 0 guided_apt_install curl
expect_status 0 guided_chromium_deps playwright
[[ ! -e $(cat "$lab/config") ]]
problem='E: Could not get lock /var/lib/apt/lists/lock'
expect_status 41 guided_chromium_deps playwright
[[ ! -e $(cat "$lab/config") ]]
echo "Guided APT tests passed"
