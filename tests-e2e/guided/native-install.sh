#!/usr/bin/env bash
# Linux only. Exercise the real receiver and checkpoint logic against a private
# tree. No systemd, network, OS accounts or real installation paths.
set -euo pipefail
umask 077
export lab
lab=$(mktemp -d)
trap 'rm -rf -- "$lab"' EXIT
base=$(pwd)/packaging/guided/native
cd "$lab"
mkdir -p opt home tree/native src/packaging/{units,templates} src/scripts
chmod 755 opt
sed -e 's|/opt|'"$lab"'/opt|g' -e 's|/home/myclaw|'"$lab"'/home/myclaw|g' \
    -e 's/\$EUID/0/g' -e 's|^  cd /$|  cd "$lab"|' "$base/run.sh" > tree/native/run.sh
sed -e 's|/opt|'"$lab"'/opt|g' -e 's/\$EUID/0/g' "$base/receive.sh" >receive.sh
cp "$base/apt.sh" tree/native/
cat > tree/native/care.py <<'EOF'
import os
import sys
from pathlib import Path
assert sys.argv[1:] == ["guided.example.org", "install"]
assert (Path(os.environ["lab"]) / "opt/myclaw-native/ready").is_file()
if os.environ.get("care_exit"):
    sys.exit(int(os.environ["care_exit"]))
print("CARE1 ok ok ok ok no busy unknown")
EOF
sed -e 's|/opt|'"$lab"'/opt|g' -e 's|/home/myclaw|'"$lab"'/home/myclaw|g' \
    -e 's|^  cd /$|  cd "$lab"|' "$base/state.sh" > tree/native/state.sh
cat > tree/native/cloud-init.py <<'EOF'
import os
from pathlib import Path
lab = Path(os.environ["lab"])
if (lab / "drift").exists():
    (lab / "fail_plan").touch()
raise SystemExit(int(os.getenv("boot_status", 0)))
EOF
cat > tree/native/check.sh <<'EOF'
if [[ -f "$lab/opt/myclaw-native/identity" ]]; then
  [[ $(cat "$lab/opt/myclaw-native/identity") == "native-v1 $1 debian" ]] || { echo 'EASY1 NATIVE'; exit; }
  echo 'EASY1 OK debian resume native 4000 30000'
else
  echo 'EASY1 OK debian fresh native 4000 30000'
fi
EOF
cat > tree/native/https.sh <<'EOF'
echo "$1" >>"$lab/tls"
if [[ "$1" == apply && -f "$lab/locked" ]]; then exit 41; fi
[[ "$1" != plan || ! -e "$lab/fail_plan" ]] || exit 1
[[ "$1" != apply || ! -e "$lab/fail_tls" ]]
EOF
touch src/packaging/{whisper-server.py,units/one,templates/one,.env.example} src/scripts/myclaw.sh
echo '{"channels":{"my-claw-app":{"devices":{}}}}' >src/packaging/config.json
cat >src/packaging/install.sh <<'EOF'
set -eu
[[ "$*" == '--user myclaw --guided-source' && $(umask) == 0022 ]]
[[ "$MY_CLAW_RELEASE_URL" == https://github.com/nerasse/my-claw ]]
[[ -f "$MYCLAW_GUIDED_APT" ]]
if [[ -f "$lab/locked_install" ]]; then
  # The client must see progress before systemd-run returns.
  for i in {1..100}; do
    grep -Fxq 'MCSTEP1 download' "$lab/events" && exit 41
    command sleep 0.05
  done
  exit 99
fi
cd "$(dirname "$0")/.."
jq -e '.channels["my-claw-app"] | .port == 18080 and .loopbackOnly and .web.trustedProxies == ["127.0.0.1"]' etc/config.json
test -x scripts/myclaw.sh
grep -q '127.0.0.1:6080' "$lab"/home/myclaw/.config/systemd/user/my-claw-novnc.service.d/loopback.conf
APP_DIR="$lab/opt/my-claw" GUIDED_SOURCE=1 PROJECT_DIR="$PWD"
TARGET_USER=myclaw TARGET_HOME="$lab/home/myclaw" VERSION=1.0.0
mkdir -p "$TARGET_HOME/.my-claw"
as_user() { HOME="$TARGET_HOME" "$@"; }
chown() { :; }
EOF
sed -n '/^  seed_guided_file() {/,/^  seed_guided_file .env .env.example$/p' "$base/../../install.sh" >>src/packaging/install.sh
# Use the upstream release layout, including the actual metadata and symlink.
sed -n '/^FINAL_APP_DIR=/,/^chown -R .*"\$APP_DIR"$/p' "$base/../../install.sh" |
  sed 's|/opt|'"$lab"'/opt|g' >>src/packaging/install.sh
echo 'echo installed >>"$lab/installs"' >>src/packaging/install.sh
tar czf tree/native.tar.gz -C src .
tar czf package -C tree native native.tar.gz
digest=$(sha256sum package | cut -d' ' -f1)
head -c 10 package > partial
stat() {
  case "$2" in
    %u:%a) echo "0:$(command stat -c %a "$3")" ;;
    %u) echo 500 ;;
    *) command stat "$@" ;;
  esac
}
useradd() { mkdir -m 755 "$lab/home/myclaw"; }
id() { if [[ $1 == -u ]]; then echo 500; else echo myclaw; fi; }
getent() { [[ -d "$lab/home/myclaw" ]] && echo "myclaw:x:500:500::$lab/home/myclaw:/bin/bash"; }
apt-get() { echo apt >>"$lab/packages"; }
dpkg() { if [[ -e "$lab/broken" ]]; then echo incomplete; fi; }
lslocks() { :; }
curl() { echo 401; }
sleep() { :; }
ss() {
  for p in 18080 9222 9223; do echo "LISTEN 0 128 127.0.0.1:$p"; done
  if [[ -e "$lab/exposed" ]]; then echo "LISTEN 0 128 *:6080"; fi
}
runuser() {
  shift 3
  while [[ $1 == env || $1 == *=* ]]; do shift; done
  case "$1" in
    bash) HOME="$lab/home/myclaw" bash ;;
    timeout) "$@" ;;
    */update.sh) touch "$lab/started" ;;
    systemctl) [[ -e "$lab/started" ]] ;;
    node|chromium|*/bun) : ;;
    /usr/local/bin/myclaw)
      if [[ -e "$lab/paired" ]]; then echo "Already paired (1 device connected)."
      else echo "Web     https://$target/pair#0123ABCD"; fi ;;
    *) return 99 ;;
  esac
}
systemd-run() {
  [[ "$*" == *"native/run.sh apply "* ]] || return 99
  local arg
  for arg in "$@"; do
    case "$arg" in MYCLAW_INSTALL_STEPS=*) export MYCLAW_INSTALL_STEPS="${arg#*=}" ;; esac
  done
  [[ $(command stat -c %a "$MYCLAW_INSTALL_STEPS") == 600 ]] || return 99
  echo 'download private-data' >>"$MYCLAW_INSTALL_STEPS"
  if [[ -f "$lab/no_progress" ]]; then unset MYCLAW_INSTALL_STEPS; fi
  echo start >>"$lab/units"
  bash native/run.sh apply "$target" --yes
}
mv() {
  if [[ "${!#}" == "$lab/home/myclaw/.my-claw/.env" && -e "$lab/before_env" ]]; then return 45; fi
  if [[ "${!#}" == "$lab/opt/my-claw" && -e "$lab/before_publish" ]]; then return 45; fi
  command mv "$@" || return 1
  if [[ "${!#}" == "$lab/opt/myclaw-native/pending" && -e "$lab/before_prepared" ]]; then return 45; fi
}
export -f mv
export -f stat useradd id getent apt-get dpkg lslocks curl sleep ss runuser systemd-run
export target=guided.example.org
attempt() {
  local actual=0
  bash receive.sh "$target" "$2" "$digest" ${option:+"$option"} <"${3:-package}" >result 2>events || actual=$?
  [[ $actual == "$1" ]] || { echo "Expected $1 but got $actual"; exit 1; }
  if grep -Eq 'private-data|0123ABCD|CARE1' events; then exit 1; fi
  if [[ $actual == 0 ]]; then
    local expected="https://$target/pair#0123ABCD"
    if [[ ${option:-} == care && -z ${care_exit:-} ]]; then expected+=$'\nCARE1 ok ok ok ok no busy unknown'; fi
    [[ $(cat result) == "$expected" ]]
  else
    [[ ! -s result ]]
  fi
  [[ -z $(find opt -maxdepth 1 -name '.myclaw-upload-*' -print -quit) ]]
}
expect_steps() {
  local actual
  actual=$(sed -n 's/^MCSTEP1 //p' events | paste -sd ' ' -)
  [[ $actual == "$*" ]] || { echo "Expected steps [$*], got [$actual]"; exit 1; }
}
attempt 32 debian-fresh-native partial
expect_steps verify
option=unknown attempt 31 debian-fresh-native
attempt 31 debian-fresh-install
attempt 31 ubuntu-fresh-native
touch fail_plan
attempt 39 debian-fresh-native
rm fail_plan
boot_status=40 attempt 40 debian-fresh-native
expect_steps verify initialize
boot_status=43 attempt 43 debian-fresh-native
touch drift
attempt 39 debian-fresh-native
rm drift fail_plan
[[ ! -e opt/myclaw-native ]]
touch broken
attempt 42 debian-fresh-native
expect_steps verify initialize packages
[[ ! -e home/myclaw && ! -e packages ]]
rm broken
mkdir home/myclaw
attempt 44 debian-resume-native
rmdir home/myclaw
touch locked_install
attempt 41 debian-resume-native
expect_steps verify initialize packages download
rm locked_install
state=opt/myclaw-native
touch before_env
attempt 34 debian-resume-native
[[ ! -e home/myclaw/.my-claw/.env ]]
[[ -z $(find home/myclaw/.my-claw -name '.env.new-*' -print -quit) ]]
echo '{"channels":{"my-claw-app":{"devices":{}}},"kept":true}' >home/myclaw/.my-claw/config.json
rm before_env
touch before_prepared
attempt 45 debian-resume-native
grep -q '"kept":true' home/myclaw/.my-claw/config.json
grep -Fxq 'MY_CLAW_RELEASE_URL=https://github.com/nerasse/my-claw' home/myclaw/.my-claw/.env
[[ $(command stat -c %a home/myclaw/.my-claw/.env) == 600 ]]
[[ -d $state/pending && ! -e $state/prepared && ! -e opt/my-claw ]]
rm before_prepared
touch before_publish
attempt 45 debian-resume-native
[[ -d $state/pending && -e $state/prepared && ! -e opt/my-claw ]]
rm before_publish
mkdir opt/my-claw
attempt 44 debian-resume-native
rmdir opt/my-claw
touch locked
attempt 41 debian-resume-native
[[ ! -e $state/pending && -f opt/my-claw/current/packaging/install.sh ]]
grep -Fxq "APP_DIR=$lab/opt/my-claw" opt/my-claw/.install-meta
rm locked
cp packages snapshot
touch fail_tls
attempt 36 debian-resume-native
expect_steps verify initialize start https
[[ -f opt/myclaw-native/prepared && ! -f opt/myclaw-native/ready ]]
[[ $(command stat -c %a home/myclaw) == 700 ]]
rm fail_tls
attempt 31 debian-fresh-native
target=other.example.org attempt 31 debian-resume-native
touch exposed
attempt 35 debian-resume-native
rm exposed
option=care care_exit=45 attempt 45 debian-resume-native
option=care care_exit=46 attempt 46 debian-resume-native
expect_steps verify start https updates
option=care care_exit=1 attempt 0 debian-resume-native
option=care attempt 0 debian-resume-native
expect_steps verify start https updates pair
attempt 0 debian-resume-native
expect_steps verify start https pair
touch no_progress
attempt 0 debian-resume-native
expect_steps verify pair
rm no_progress
config=home/myclaw/.my-claw/config.json
echo '{"channels":{"my-claw-app":{"devices":{"phone":{"enabled":true}}}}}' >"$config"
boot_status=43 attempt 0 debian-resume-native
cmp packages snapshot
# The CLI is the final authority if a device connects during setup.
touch paired
attempt 38 debian-resume-native
rm paired
cp units units.snapshot
cp tls tls.snapshot
cp "$config" pending.json
echo '{"channels":{"my-claw-app":{"devices":{"phone":{"enabled":false,"lastSeenAt":"2026-01-02"}}}}}' >"$config"
option=care attempt 38 debian-resume-native
attempt 38 debian-resume-native
echo '{}' >"$config"
attempt 44 debian-resume-native
cp pending.json "$config"
echo 501 >"$state/uid"
attempt 44 debian-resume-native
echo 500 >"$state/uid"
mv "$state/ready" saved
ln -s "$lab/saved" "$state/ready"
attempt 44 debian-resume-native
rm "$state/ready"
mv "$state/prepared" prepared
attempt 44 debian-resume-native
mv prepared "$state/prepared"
mv saved "$state/ready"
cmp units units.snapshot
cmp tls tls.snapshot
cmp "$config" pending.json
[[ $(wc -l <installs) == 1 && -f opt/myclaw-native/ready ]]
echo 'changed' >>"opt/myclaw-native/build-$digest/native/run.sh"
attempt 32 debian-resume-native
echo 'PASS native upload, plan binding, partial HTTPS, exposure check, retry and pairing guard'

# Execute the updater's pre-swap capability check without fetching a release.
source <(sed -n '/^check_listener_support() {/,/^}/p' "$base/../../update.sh")
die() { return 1; }
TARGET_HOME="$lab/home/myclaw"
mkdir -p "$TARGET_HOME/.my-claw" src/channels/my-claw-app
touch src/channels/my-claw-app/adapter.ts
config="$TARGET_HOME/.my-claw/config.json"
echo '{}' >"$config"
check_listener_support .
echo '{"channels":{"my-claw-app":{"loopbackOnly":true}}}' >"$config"
if check_listener_support .; then exit 1; fi
echo 'loopbackOnly' >src/channels/my-claw-app/adapter.ts
check_listener_support .
echo 'PASS incompatible releases refused only for loopback installs'
