#!/usr/bin/env bash
# Shared by the guided bootstrap, upstream installer and HTTPS setup.
guided_dpkg_audit() {
  local report deadline=$((SECONDS + 180))
  # dpkg may report unfinished packages while returning success. A concurrent
  # transaction can also temporarily leave packages unpacked but unconfigured.
  while :; do
    if report=$(LC_ALL=C dpkg --audit 2>&1) && [[ -z "$report" ]]; then return 0; fi
    lslocks -n -r -o PATH 2>/dev/null | grep -Ex '/var/lib/dpkg/lock(-frontend)?' >/dev/null || return 42
    (( SECONDS < deadline )) || return 41
    sleep 5 || return 33
  done
}

_guided_apt() (
  umask 022
  export LC_ALL=C DEBIAN_FRONTEND=noninteractive
  local output deadline=$((SECONDS + 180))
  # DPkg::Lock::Timeout does not cover the lists or archive locks. Use one
  # retry budget for contention and never interrupt a running transaction.
  while :; do
    if output=$("$@" 2>&1); then return 0; fi
    case "$output" in
      *'dpkg was interrupted'*|*'Unmet dependencies'*) return 42 ;;
      *'Could not get lock /var/lib/apt/lists/lock'*|*'Could not get lock /var/lib/dpkg/lock'*|\
      *'Could not get lock /var/cache/apt/archives/lock'*)
        (( SECONDS < deadline )) || return 41
        sleep 5 || return 33 ;;
      *) guided_dpkg_audit || return $?
         return 33 ;;
    esac
  done
)

guided_apt_update() {
  _guided_apt apt-get -o APT::Update::Error-Mode=any update -qq
}

guided_apt_install() {
  _guided_apt apt-get -o DPkg::Lock::Timeout=0 --no-remove install -y --no-install-recommends "$@" || return $?
  guided_dpkg_audit
}

guided_chromium_deps() (
  # Playwright owns the distribution-specific package list and invokes apt-get
  # itself. Restrict its child processes without changing the host's apt config.
  local cfg
  cfg=$(mktemp) || return 33
  trap 'rm -f -- "$cfg"' EXIT
  printf '%s\n' 'DPkg::Lock::Timeout "0";' 'APT::Get::Remove "false";' 'APT::Update::Error-Mode "any";' >"$cfg" || return 33
  export APT_CONFIG="$cfg"
  _guided_apt "$@" install-deps chromium || return $?
  guided_dpkg_audit
)
