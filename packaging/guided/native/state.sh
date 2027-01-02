#!/usr/bin/env bash
# Sourced only from the verified upload. Call after the native host probe.
app=/opt/my-claw
home=/home/myclaw
pending=$state/pending

as_user() (
  cd /
  runuser -u myclaw -- env HOME="$home" PATH=/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR="/run/user/$uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" "$@" 8<&- 9<&-
)

account() {
  uid=$(id -u myclaw) || exit 44
  [[ "$uid" -gt 0 && $(getent passwd myclaw | cut -d: -f6) == "$home" && ! -L "$home" &&
     $(stat -c %u "$home") == "$uid" && $(id -Gn myclaw) == myclaw ]] || exit 44
  if [[ -f "$state/uid" ]]; then [[ $(cat "$state/uid") == "$uid" ]] || exit 44; fi
}

check_unclaimed() {
  # Match the CLI's lastSeenAt rule, including disabled devices. Never parse a
  # service-owned config as root or relay its contents to the SSH client.
  local seen
  seen=$(as_user timeout 10 jq -rs '
    if length != 1 then error("config") else .[0].channels["my-claw-app"].devices end
    | if type != "object" or any(.[]; type != "object") then error("devices")
      else any(.[]; .lastSeenAt) end
  ' "$home/.my-claw/config.json" 2>/dev/null) || exit 44
  case "$seen" in true) exit 38 ;; false) ;; *) exit 44 ;; esac
}

check_resume() {
  local marker
  for marker in "$state"/{identity,uid,prepared,ready}; do
    [[ ! -L "$marker" ]] || exit 44
    if [[ -e "$marker" ]]; then
      [[ -f "$marker" && $(stat -c '%u:%a' "$marker") == 0:600 ]] || exit 44
    fi
  done
  [[ ! -L "$app" && ! -L "$pending" ]] || exit 44
  if [[ -f "$state/uid" ]]; then
    account
  elif [[ -e "$home" || -L "$home" ]] || getent passwd myclaw >/dev/null; then
    # Only an interrupted useradd from this setup can precede the UID record.
    [[ -f "$state/creating-user" && ! -L "$state/creating-user" ]] || exit 44
    account
  fi
  if [[ -e "$pending" || -f "$state/prepared" ]]; then
    [[ -f "$state/uid" ]] || exit 44
    if [[ -e "$pending" ]]; then
      [[ -d "$pending" && ! -e "$app" && ! -f "$state/ready" &&
         $(stat -c %u "$pending") == "$uid" && $(stat -c %d "$pending") == "$(stat -c %d /opt)" ]] || exit 44
    else
      [[ -d "$app" && $(stat -c %u "$app") == "$uid" ]] || exit 44
    fi
    check_unclaimed
  else
    # In particular, do not replay an older interrupted root install over a
    # visible, user-owned tree if its handover checkpoint is missing.
    [[ ! -e "$app" && ! -f "$state/ready" ]] || exit 44
  fi
}
