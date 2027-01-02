#!/usr/bin/env bash
# Run only from the verified release directory owned by the native receiver.
set -euo pipefail
set +x
umask 077
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
action=${1:-} host=${2:-}
case "$action" in
  apply) [[ $# == 3 && $3 == --yes ]] || exit 2 ;;
  pair) [[ $# == 2 ]] || exit 2 ;;
  *) exit 2 ;;
esac
state=/opt/myclaw-native
release=$(cd "$(dirname "$0")/.." && pwd -P)
[[ $EUID == 0 && $release =~ ^/opt/myclaw-native/build-[0-9a-f]{64}$ && ! -L "$state" &&
   $(stat -c '%u:%a' "$state") == 0:700 && $(stat -c '%u:%a' "$release") == 0:700 ]] || exit 37
cd "$release"
exec 9<"$state"
flock -n 9 || exit 31
# The receiver can disappear mid-install. Losing its progress file is harmless.
steps=${MYCLAW_INSTALL_STEPS:-}
unset MYCLAW_INSTALL_STEPS
progress() {
  if [[ "$steps" =~ ^/opt/\.myclaw-upload-[a-zA-Z0-9]{8}/steps$ && -f "$steps" && ! -L "$steps" ]]; then
    printf '%s\n' "$1" 2>/dev/null >>"$steps" || :
  fi
}
result=$(bash native/check.sh "$host" applying)
read -r proto ok distro mode driver memory disk <<< "$result"
[[ "$proto $ok $mode $driver" == 'EASY1 OK resume native' ]] || exit 37

source native/state.sh
check_resume
health() {
  as_user systemctl --user is-active --quiet my-claw.service &&
    as_user systemctl --user is-active --quiet my-claw-auto-update.timer &&
    as_user systemctl --user is-active --quiet my-claw-browser-sidecar.service &&
    [[ $(curl -q --noproxy '*' -s --max-time 4 -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/health) == 401 ]] &&
    ss -H -ltn | awk '
      $4 ~ /:(18080|5900|6080|9222|9223|8000)$/ {
        if ($4 !~ /^(127\.0\.0\.1|\[::1\]):/) bad=1
        if ($4 == "127.0.0.1:18080") bound=1
        if ($4 == "127.0.0.1:9222") browser=1
        if ($4 == "127.0.0.1:9223") sidecar=1
      } END { exit !(bound && browser && sidecar && !bad) }'
}
if [[ "$action" == pair ]]; then
  [[ -f "$state/ready" ]] || exit 35
  health || exit 35
  bash native/https.sh status "$host" >/dev/null || exit 36
  result=$(as_user /usr/local/bin/myclaw setup --url "https://$host" 2>/dev/null) || exit 35
  if [[ "$result" == *"Already paired"* ]]; then exit 38; fi
  printf '%s\n' "$result" | python3 -I -B -c '
import re, sys
links = re.findall(r"^Web[ \t]+(" + re.escape("https://" + sys.argv[1]) + r"/pair#[0-9A-HJKMNP-TV-Z]{8})\r?$", sys.stdin.read(), re.M)
if len(links) != 1: sys.exit(35)
print(links[0])' "$host"
  exit
fi

if [[ ! -f "$state/prepared" && ! -d "$pending" ]]; then
  progress packages
  source native/apt.sh
  guided_dpkg_audit
  guided_apt_update
  guided_apt_install ca-certificates curl procps iproute2 jq git ripgrep
  check_resume
  if ! getent passwd myclaw >/dev/null; then
    [[ ! -e "$state/uid" && ! -e "$home" && ! -L "$home" ]] || exit 37
    touch "$state/creating-user"
    useradd --system --create-home --user-group --home-dir "$home" --shell /bin/bash myclaw || exit 33
  fi
  account
  chmod 700 "$home"
  if [[ ! -f "$state/uid" ]]; then
    printf '%s\n' "$uid" >"$state/uid.new"
    mv -T "$state/uid.new" "$state/uid"
  fi
  rm -f -- "$state/creating-user"

  # Use a private throwaway release tree. A retry never runs code from the
  # service user's installed copy as root or mutates the uploaded bundle.
  work=$(mktemp -d "$state/.stage-XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  mkdir "$work/source"
  tar -xzf native.tar.gz --no-same-owner -C "$work/source" || exit 32
  (
    cd "$work/source"
    mv packaging/units packaging/templates .
    mkdir etc
    mv packaging/.env.example etc/
    jq -e '.channels["my-claw-app"] |= (.port=18080 | .loopbackOnly=true | .web.trustedProxies=["127.0.0.1"])' \
      packaging/config.json > etc/config.json
    chmod 755 packaging/*.sh packaging/whisper-server.py scripts/myclaw.sh
    chmod 644 units/* templates/*
  )
  # Drop-ins survive the upstream updater re-rendering its user service files.
  as_user bash -eu <<'VNC'
cd "$HOME"
base=.config/systemd/user
mkdir -p "$base"/my-claw-{vnc,novnc}.service.d
cat > "$base/my-claw-vnc.service.d/loopback.conf" <<'UNIT'
[Service]
ExecStart=
ExecStart=/usr/bin/x11vnc -display :99 -rfbport 5900 -localhost -forever -shared -noxdamage -noxkb -xkb -noxrecord -noxfixes -noxrandr -rfbauth %h/.vnc/passwd
UNIT
cat > "$base/my-claw-novnc.service.d/loopback.conf" <<'UNIT'
[Service]
ExecStart=
ExecStart=/usr/bin/websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900
UNIT
VNC
  # The root-only upload and private home protect secrets. The system-wide
  # Node and Chromium directories must be traversable by the service user.
  progress download
  (cd / && umask 022 && MY_CLAW_RELEASE_URL=https://github.com/nerasse/my-claw \
    MYCLAW_GUIDED_APT="$release/native/apt.sh" \
    bash "$work/source/packaging/install.sh" --user myclaw --guided-source) || {
      code=$?
      case "$code" in 33|41|42|44) exit "$code" ;; *) exit 34 ;; esac
    }
  as_user node --version >/dev/null && as_user chromium --version >/dev/null &&
    as_user "$home/.bun/bin/bun" --version >/dev/null || exit 34
  # Only fully checked trees can reach pending. It stays behind the private
  # root directory until prepared is durable enough for a subsequent retry.
  mv -nT "$work/app" "$pending"
  [[ ! -e "$work/app" ]] || exit 44
  check_resume
fi
if [[ -d "$pending" ]]; then
  if [[ ! -f "$state/prepared" ]]; then touch "$state/prepared"; fi
  mv -nT "$pending" "$app"
  [[ ! -e "$pending" ]] || exit 44
fi

progress start
if ! health; then
  # Once handed over, only the unprivileged user can repair or start the tree.
  as_user "$app/current/packaging/update.sh" --activate || exit 35
  for ((i=0; i<20; i++)); do
    if health; then break; fi
    sleep 2
  done
  health || exit 35
fi
progress https
bash native/https.sh apply "$host" || {
  code=$?
  case "$code" in 33|41|42) exit "$code" ;; *) exit 36 ;; esac
}
if [[ ! -f "$state/ready" ]]; then touch "$state/ready"; fi
