#!/usr/bin/env bash
# Read-only probe. The mobile app decodes a bounded set of flags, never terminal output.
set -euo pipefail
export LC_ALL=C
deny() { printf 'EASY1 %s\n' "$1"; exit 0; }
ports_free() {
  local tables=("$1/tcp")
  # A kernel booted with IPv6 disabled may not expose the tcp6 table.
  if [[ -e "$1/tcp6" ]]; then tables+=("$1/tcp6"); fi
  awk '$4=="0A" && $2 ~ /:(0050|01BB|46A0)$/ {exit 1}' "${tables[@]}"
}
[[ $# -ge 1 ]] || deny ADDRESS
[[ $EUID = 0 ]] || deny PRIVILEGE
[[ $(uname -s) = Linux && $(uname -m) = x86_64 ]] || deny PLATFORM
[[ -r /etc/os-release ]] || deny PLATFORM
. /etc/os-release
case "$ID:$VERSION_ID" in
  debian:13|ubuntu:24.04) ;;
  *) deny PLATFORM ;;
esac
for cmd in mktemp tar bash df awk systemd-run systemctl stat flock apt-get python3 sha256sum gzip; do
  command -v "$cmd" >/dev/null || deny PLATFORM
done
[[ -d /run/systemd/system && ! -L /opt && -d /opt ]] || deny PLATFORM
[[ $(stat -c '%u:%a' /opt) =~ ^0:7[05][05]$ ]] || deny PLATFORM
if [[ ${2:-} != applying ]] && systemctl is-active --quiet myclaw-easy-deploy.service; then deny RUNNING; fi
if [[ -f /opt/myclaw-easy/manifest ]]; then mode=resume; else mode=fresh; fi
for directory in /opt/myclaw-easy /opt/myclaw-easy-https /opt/myclaw-easy-tools; do
  if [[ -e "$directory" || -L "$directory" ]]; then
    [[ -d "$directory" && ! -L "$directory" && $(stat -c '%u:%a' "$directory") = 0:700 ]] || deny BUSY
    if [[ "$directory" = /opt/myclaw-easy-tools ]]; then
      [[ -f "$directory/.easy-owner" && ! -L "$directory/.easy-owner" && $(cat "$directory/.easy-owner") = easy-tools-v1 ]] || deny BUSY
    else
      [[ "$mode" = resume ]] || deny BUSY
    fi
  fi
done
if [[ "$mode" = resume ]]; then
  python3 -I -c 'import json,sys; s=json.load(open("/opt/myclaw-easy/manifest")); sys.exit(not(s["schema"]==1 and s["host"]==sys.argv[1] and s["port"]==18080))' "$1" 2>/dev/null || deny BUSY
fi
# Reject non-global, multi-address or ambiguous domains before attempting public ACME.
[[ "$1" =~ ^[a-z0-9][a-z0-9.-]{1,251}[a-z0-9]$ && "$1" == *.* && "$1" != *..* ]] || deny ADDRESS
python3 -I - "$1" <<'PY' 2>/dev/null || deny ADDRESS
import ipaddress, socket, sys
host = sys.argv[1]
addresses = {row[4][0] for row in socket.getaddrinfo(host, 443, 0, socket.SOCK_STREAM)}
if len(addresses) != 1:
    sys.exit(1)
ip = ipaddress.IPv4Address(addresses.pop())
if not ip.is_global or ip.is_multicast:
    sys.exit(1)
if all(c in '0123456789.' for c in host) and host != str(ip):
    sys.exit(1)
# A valid public certificate alone does not bind the target to this SSH host.
# A local bind without listen opens no service. NAT and floating IPs require
# the manual path when their public address is not assigned to this server.
with open('/proc/sys/net/ipv4/ip_nonlocal_bind') as setting:
    if setting.read().strip() != '0':
        sys.exit(1)
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as local:
    local.bind((str(ip), 0))
PY
memory=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
disk=$(df -Pm /opt | awk 'END{print $4}')
[[ "$memory" =~ ^[0-9]+$ && "$disk" =~ ^[0-9]+$ ]] || deny CAPACITY
if [[ "$mode" = fresh ]]; then
  ((memory >= 2900 && disk >= 10240)) || deny CAPACITY
  for unit in nginx apache2 caddy traefik my-claw; do
    if systemctl is-active --quiet "$unit"; then deny BUSY; fi
  done
  ports_free /proc/net || deny BUSY
fi
if command -v docker >/dev/null; then
  driver=existing
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || deny DOCKER
  [[ "$endpoint" = unix:///var/run/docker.sock ]] || deny DOCKER
  docker compose version >/dev/null 2>&1 || deny DOCKER
  # Protection on a previously installed host never builds an image.
  if [[ "$mode" != resume || ${2:-} != protection ]]; then
    docker buildx version >/dev/null 2>&1 || deny DOCKER
  fi
  for bin in age curl ss pgrep; do command -v "$bin" >/dev/null || deny DOCKER; done
  names=$(docker ps -a --format '{{.Names}}' 2>/dev/null) || deny DOCKER
  if [[ -n "$names" ]]; then
    [[ "$mode" = resume ]] || deny BUSY
    while IFS= read -r n; do
      [[ "$n" =~ ^myclaw-easy-(my-claw|browser|https|challenge|acme)$ ]] || deny BUSY
    done <<< "$names"
  fi
else
  [[ "$mode" = fresh && ! -e /var/lib/docker && ! -e /etc/docker && ! -e /var/run/docker.sock ]] || deny DOCKER
  driver=install
fi
printf 'EASY1 OK %s %s %s %s %s\n' "$ID" "$mode" "$driver" "$memory" "$disk"
