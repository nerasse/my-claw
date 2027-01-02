#!/usr/bin/env bash
# Invoked by the native installer after its dedicated-host and address checks.
set -euo pipefail
set +x
umask 077
export LC_ALL=C
die() { printf 'HTTPS: %s\n' "$*" >&2; exit 1; }
action=${1:-} host=${2:-}
[[ $# == 2 && "$action" =~ ^(plan|apply|status)$ ]] || die 'Expected plan|apply|status HOST.'
[[ "$host" =~ ^[a-z0-9][a-z0-9.-]{1,251}[a-z0-9]$ && "$host" == *.* && "$host" != *..* ]] || die 'Invalid address.'
[[ "$(uname -s)" == Linux && "$(id -u)" == 0 ]] || die 'Linux root required.'
identifier=(-d "$host")
if [[ "$host" =~ ^[0-9.]+$ ]]; then identifier=(--ip-address "$host" --preferred-profile shortlived); fi
state=/etc/myclaw-native-https
units=/etc/systemd/system
dropin=$units/nginx.service.d
renew=myclaw-native-renew
client=$state/client/bin
template=$(dirname "${BASH_SOURCE[0]}")/../https/nginx.conf
[[ -r "$template" ]] || die 'Missing proxy template.'
options=(--non-interactive --cert-name myclaw-easy --config-dir "$state/letsencrypt" --work-dir "$state/work" --logs-dir "$state/logs")

# Install this drop-in BEFORE apt can start nginx. Even unattended starts must
# see our configuration or skip the service, including during an interrupted setup.
proxy_unit() {
  cat <<EOF
[Unit]
ConditionPathExists=$state/nginx.conf
[Service]
Type=simple
PIDFile=
PrivateTmp=true
BindReadOnlyPaths=$state/webroot:/tmp/acme
ExecStartPre=
ExecStartPre=/usr/sbin/nginx -t -q -c $state/nginx.conf
ExecStart=
ExecStart=/usr/sbin/nginx -c $state/nginx.conf -g 'daemon off;'
ExecStop=
ExecReload=
ExecReload=/usr/sbin/nginx -t -q -c $state/nginx.conf
ExecReload=/bin/kill -HUP \$MAINPID
EOF
}
renew_unit() {
  cat <<EOF
[Unit]
Description=Renew MyClaw HTTPS certificate
After=network-online.target nginx.service
Wants=network-online.target nginx.service
[Service]
Type=oneshot
PrivateTmp=true
UMask=0077
ExecStart=$client/certbot renew ${options[*]} --quiet --no-random-sleep-on-renew
ExecStartPost=/usr/bin/systemctl reload nginx.service
EOF
}
timer_unit() {
  cat <<EOF
[Unit]
Description=Check MyClaw HTTPS certificate every six hours
[Timer]
OnCalendar=*-*-* 00/6:00:00
RandomizedDelaySec=15min
Persistent=true
[Install]
WantedBy=timers.target
EOF
}
render() {
  sed -e 's/^user nginx;/user www-data;/' -e 's|/var/www/acme|/tmp/acme|g' \
      -e "s|/etc/letsencrypt|$state/letsencrypt|g" -e "s/@HOST@/$host/g" -e 's/@PORT@/18080/g' "$template"
}
exists() { [[ -e "$1" || -L "$1" ]]; }
exec 9<"$units"
flock -n 9 || die 'Another HTTPS operation is in progress.'
mode=fresh
if exists "$state"; then
  [[ -d "$state" && ! -L "$state" && "$(stat -c '%u:%a' "$state")" == 0:700 &&
     -f "$state/identity" && ! -L "$state/identity" && "$(cat "$state/identity")" == "native-https-v1 $host" ]] ||
    die 'Unsafe state or HTTPS identity mismatch.'
  mode=resume
else
  for path in /etc/nginx /usr/sbin/nginx "$dropin"; do
    if exists "$path"; then die "Existing installation at $path."; fi
  done
  # A filtered list with no matches exits 1 on systemd 255/257. Query the
  # inventory once so we can distinguish an unused host from a failed lookup.
  installed=$(systemctl list-unit-files --no-legend --no-pager) || die 'Cannot read systemd unit inventory.'
  [[ -n "$installed" ]] || die 'Empty systemd unit inventory.'
  awk -v renew="$renew" '$1=="nginx.service" || $1==renew".service" || $1==renew".timer" {exit 1}' \
    <<<"$installed" || die 'Existing web or renewal service.'
fi
if exists "$dropin"; then
  [[ -d "$dropin" && ! -L "$dropin" && "$(stat -c '%u:%a' "$dropin")" == 0:755 ]] || die 'Unsafe nginx overrides.'
fi
for path in "$units/nginx.service" "$units/$renew.service.d" "$units/$renew.timer.d" "$dropin"/*.conf; do
  if exists "$path" && [[ "$path" != "$dropin/myclaw.conf" ]]; then die "Unexpected systemd configuration at $path."; fi
done
check_unit() {
  if exists "$1"; then
    [[ "$mode" == resume && -f "$1" && ! -L "$1" && "$(stat -c '%u:%a' "$1")" == 0:644 ]] &&
      "$2" | cmp -s - "$1" || die "Foreign systemd configuration at $1."
  elif [[ -f "$state/ready" ]]; then die "Missing $1."; fi
}
check_unit "$dropin/myclaw.conf" proxy_unit
check_unit "$units/$renew.service" renew_unit
check_unit "$units/$renew.timer" timer_unit
if [[ -f "$state/ready" ]]; then
  [[ -x "$client/certbot" && -f "$state/nginx.conf" && ! -L "$state/nginx.conf" ]] || die 'Incomplete HTTPS installation.'
  render | cmp -s - "$state/nginx.conf" || die 'Unexpected nginx configuration.'
fi
if [[ "$action" == plan ]]; then
  echo "$mode HTTPS for $host via nginx and Certbot --webroot ${identifier[*]}. Apply accepts the Let's Encrypt terms."
  exit
fi

probe() {
  local expected=$1 code
  shift
  code=$(curl -q --noproxy '*' -s --max-time 5 -o /dev/null -w '%{http_code}' "$@") || return 1
  [[ "$code" == "$expected" ]]
}
tls() { probe 401 --connect-to "$host:443:127.0.0.1:443" "https://$host/health"; }
healthy() {
  systemctl is-active --quiet nginx.service && systemctl is-enabled --quiet nginx.service &&
    systemctl is-active --quiet "$renew.timer" && systemctl is-enabled --quiet "$renew.timer" &&
    ! systemctl is-failed --quiet "$renew.service" && tls
}
check_proxy() {
  local source
  source=$(systemctl show nginx.service -p FragmentPath --value)
  [[ "$source" == /lib/systemd/system/nginx.service || "$source" == /usr/lib/systemd/system/nginx.service ]] ||
    die 'Expected the packaged nginx service.'
  [[ "$(systemctl show nginx.service -p DropInPaths --value)" == "$dropin/myclaw.conf" ]] || die 'Unexpected nginx overrides.'
}
ss -H -ltn 'sport = :18080' | awk 'NR == 1 && $4 == "127.0.0.1:18080" {ok=1} END {exit !(ok && NR == 1)}' ||
  die 'Expected a loopback-only engine.'
probe 401 http://127.0.0.1:18080/health || die 'Engine health check failed.'
if [[ -f "$state/ready" ]]; then
  check_proxy
  if ! healthy; then
    [[ "$action" == apply ]] || die 'HTTPS or renewal unavailable.'
    systemctl enable --now nginx.service "$renew.timer"
    systemctl start "$renew.service"
    healthy || die 'HTTPS or renewal unavailable.'
  fi
  echo "HTTPS and automatic renewal checked for $host."
  exit
fi
[[ "$action" == apply ]] || die 'HTTPS installation incomplete.'
if systemctl is-active --quiet nginx.service; then
  [[ "$mode" == resume && -f "$state/nginx.conf" ]] || die 'Existing nginx service.'
  check_proxy
  systemctl stop nginx.service
fi
listeners=$(ss -H -ltn '( sport = :80 or sport = :443 )')
[[ -z "$listeners" ]] || die 'TCP 80 or 443 already in use.'
if [[ "$mode" == fresh ]]; then
  initial=$(mktemp -d "$state.new-XXXXXXXX")
  echo "native-https-v1 $host" > "$initial/identity"
  mv -nT "$initial" "$state"
  [[ ! -e "$initial" ]] || die 'HTTPS state appeared during installation.'
fi
install -d -m 755 "$dropin" "$state/webroot" "$state/webroot/.well-known" "$state/webroot/.well-known/acme-challenge"
write_unit() {
  if ! exists "$1"; then
    "$2" > "$state/unit.new"
    chmod 644 "$state/unit.new"
    mv -nT "$state/unit.new" "$1"
    [[ ! -e "$state/unit.new" ]] || die "Conflict at $1."
  fi
}
write_unit "$dropin/myclaw.conf" proxy_unit
write_unit "$units/$renew.service" renew_unit
write_unit "$units/$renew.timer" timer_unit
systemctl daemon-reload
if [[ ! -x "$client/certbot" ]]; then
  source "$(dirname "${BASH_SOURCE[0]}")/apt.sh"
  guided_dpkg_audit
  guided_apt_install nginx python3-venv
  python3 -I -m venv "$state/client"
  PIP_CONFIG_FILE=/dev/null "$client/python" -I -m pip --isolated install --disable-pip-version-check --no-cache-dir \
    --only-binary=:all: --index-url https://pypi.org/simple certbot==5.12.1 acme==5.12.1
fi
systemctl daemon-reload
check_proxy
systemctl disable nginx.service

challenge=.well-known/acme-challenge/myclaw-probe
cleanup() {
  systemctl stop "$renew.timer" nginx.service || :
  rm -f "$state/nginx.conf" "$state/webroot/$challenge"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
render | sed '/# HTTPS-BEGIN/,/# HTTPS-END/d' > "$state/next"
mv "$state/next" "$state/nginx.conf"
systemctl start nginx.service
wait_for() {
  local attempt
  for ((attempt=0;attempt<15;attempt++)); do
    if "$@"; then return 0; fi
    sleep 1
  done
  return 1
}
wait_for probe 404 -H "Host: $host" http://127.0.0.1/ || die 'ACME bootstrap failed.'
echo myclaw > "$state/webroot/$challenge"
chmod 644 "$state/webroot/$challenge"
probe 200 -H "Host: $host" "http://127.0.0.1/$challenge" || die 'ACME webroot inaccessible.'
rm -f "$state/webroot/$challenge"
"$client/certbot" certonly "${options[@]}" --agree-tos --keep-until-expiring --webroot -w "$state/webroot" "${identifier[@]}" \
  >/dev/null 2>&1 || die 'Certificate issuance failed. Check DNS, TCP 80 reachability and ACME limits.'
render > "$state/next"
mv "$state/next" "$state/nginx.conf"
systemctl restart nginx.service
wait_for tls || die 'Trusted HTTPS check failed.'
systemctl enable --now nginx.service "$renew.timer"
healthy || die 'HTTPS or renewal unavailable.'
touch "$state/ready"
trap - EXIT INT TERM
echo "HTTPS and automatic renewal checked for $host."
