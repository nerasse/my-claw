import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const test = process.env.GUIDED_E2E === '1' ? nodeTest : nodeTest.skip;
const guided = fileURLToPath(new URL('../../packaging/guided', import.meta.url));
const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
const script = readFileSync(join(guided, 'native/https.sh'), 'utf8');
const domain = 'demo.myclaw.fr';
const ip = '51.100.11.20';

// Only the generated files are real. No systemd, network, package manager or listeners.
const simulation = String.raw`
set -eu
uname() { echo Linux; }
id() { echo 0; }
stat() {
  case "$3" in
    ./state) echo 0:700 ;;
    */nginx.service.d) echo 0:755 ;;
    *) echo 0:644 ;;
  esac
}
flock() { :; }
sleep() { :; }
ss() {
  if [[ "$*" == *18080* ]]; then
    echo 'LISTEN 0 128 127.0.0.1:18080 0.0.0.0:*'
    if [[ $scenario == exposed ]]; then echo 'LISTEN 0 128 [::]:18080 [::]:*'; fi
  elif [[ $scenario == busy ]]; then echo 'LISTEN 0 128 *:443'; fi
}
curl() {
  echo "curl $*" >> calls
  case "$*" in
    *https://*) [[ $scenario != bad_tls && "$*" == *:443:127.0.0.1:443* && -f nginx.running ]] && echo 401 ;;
    *:18080/health) echo 401 ;;
    *127.0.0.1/.well-known/acme-challenge/myclaw-probe)
      [[ $scenario != broken_webroot && -f "$state/webroot/$challenge" ]] && echo 200 ;;
    *127.0.0.1/) echo 404 ;;
    *) return 1 ;;
  esac
}
systemctl() {
  echo "systemctl $*" >> calls
  case "$*" in
    list-unit-files*)
      # On Debian 13 systemd exits 1 when no named units match. An unfiltered
      # query succeeds and includes unrelated entries on a clean server.
      [[ "$scenario" != inventory_failed ]] || return 1
      if [[ "$*" == *" nginx.service"* && "$scenario" != existing ]]; then return 1; fi
      printf '%s\n' 'ssh.service enabled enabled' 'other-nginx.service disabled disabled'
      case "$scenario" in
        existing) echo 'nginx.service disabled disabled' ;;
        old_timer) echo 'myclaw-native-renew.timer masked disabled' ;;
        old_service) echo 'myclaw-native-renew.service static -' ;;
      esac ;;
    'show nginx.service -p FragmentPath --value') echo /usr/lib/systemd/system/nginx.service ;;
    'show nginx.service -p DropInPaths --value') echo "$dropin/myclaw.conf" ;;
    'is-active --quiet nginx.service') [[ -f nginx.running ]] ;;
    is-active*|is-enabled*) [[ -f enabled ]] ;;
    is-failed*) [[ $scenario == failed_timer ]] ;;
    'start nginx.service') cp "$state/nginx.conf" challenge.conf; touch nginx.running ;;
    'restart nginx.service') [[ -f issued ]]; touch nginx.running ;;
    'enable --now nginx.service myclaw-native-renew.timer') touch enabled nginx.running ;;
    'disable nginx.service'|'daemon-reload'|'start myclaw-native-renew.service') : ;;
    stop*) rm -f nginx.running ;;
    *) return 99 ;;
  esac
}
dpkg() { [[ "$*" == --audit ]]; }
apt-get() {
  echo "apt $*" >> calls
  [[ ! -e "$state/nginx.conf" && ! -f nginx.running ]] || return 98
  grep -Fxq "ConditionPathExists=$state/nginx.conf" "$dropin/myclaw.conf" || return 97
  grep -Fxq 'systemctl daemon-reload' calls
}
python3() {
  [[ "$*" == "-I -m venv $state/client" ]] || return 96
  mkdir -p "$client"
  cat > "$client/python" <<'EOF'
#!/usr/bin/env bash
echo "pip $*" >> calls
EOF
  cat > "$client/certbot" <<'EOF'
#!/usr/bin/env bash
echo "certbot $*" >> calls
echo SIMULATED-SECRET >&2
[[ $scenario != refused ]] || exit 42
touch issued
EOF
  chmod 700 "$client/python" "$client/certbot"
}
source native/https.sh "$@"
`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'myclaw-native-https-'));
  t.after(() => rmSync(cwd, {force:true, recursive:true}));
  const path = name => join(cwd, name);
  const read = name => readFileSync(path(name), 'utf8');
  for (const dir of ['native', 'https', 'units']) mkdirSync(path(dir));
  copyFileSync(join(guided, 'https/nginx.conf'), path('https/nginx.conf'));
  writeFileSync(path('native/apt.sh'), readFileSync(join(guided, 'native/apt.sh'), 'utf8').replaceAll('\r\n', '\n'));
  assert.match(script, /^state=\/etc\/myclaw-native-https\r?$/m);
  assert.match(script, /^units=\/etc\/systemd\/system\r?$/m);
  writeFileSync(path('native/https.sh'), script.replaceAll('\r\n', '\n')
    .replaceAll('/etc/myclaw-native-https', './state').replaceAll('/etc/systemd/system', './units')
    .replaceAll('/etc/nginx', './nginx').replaceAll('/usr/sbin/nginx', './sbin/nginx'));
  function run(action, {host = domain, scenario = 'default', ok = true} = {}) {
    writeFileSync(path('calls'), '');
    const result = spawnSync(bash, ['--noprofile', '--norc', '-c', simulation, 'tls', action, host], {
      cwd, encoding:'utf8', windowsHide:true, timeout:30_000, env:{...process.env, BASH_ENV:'', scenario},
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    const calls = read('calls');
    assert.doesNotMatch(output, /SIMULATED-SECRET/);
    assert.equal(result.status === 0, ok, output + calls);
    assert.doesNotMatch(calls, /--insecure|--staging|--no-verify-ssl|--trusted-host|docker/i);
    if (action !== 'apply') assert.doesNotMatch(calls, /systemctl (start|enable|disable|stop|restart|daemon-reload)|apt |pip |certbot /);
    return {calls, output};
  }
  return {run, path, read};
}

test('native plan is read-only and conflicts fail before package or service changes', t => {
  const {run, path} = fixture(t);
  assert.match(run('plan').output, /fresh .*--webroot -d demo\.myclaw\.fr/);
  assert.match(run('plan', {host:ip}).output, /--ip-address 51\.100\.11\.20 --preferred-profile shortlived/);
  run('plan', {host:'bad.host;false', ok:false});
  run('status', {ok:false});
  for (const scenario of ['busy', 'existing', 'old_timer', 'old_service', 'inventory_failed', 'exposed']) {
    const {calls} = run('apply', {scenario, ok:false});
    assert.doesNotMatch(calls, /apt |systemctl (stop|start|disable|enable|daemon-reload)/);
    assert.equal(existsSync(path('state')), false);
  }
  mkdirSync(path('state'));
  run('plan', {ok:false});
  run('apply', {ok:false});
});

test('IP bootstrap publishes only ACME first, then trusted HTTPS with private nginx files and renewal', t => {
  const {run, read} = fixture(t);
  const {calls} = run('apply', {host:ip});
  assert.match(calls, /apt .*nginx python3-venv/);
  assert.match(calls, /pip .*--only-binary=:all: .*certbot==5\.12\.1/);
  assert.match(calls, /certbot certonly .*--agree-tos .*--webroot .*--ip-address 51\.100\.11\.20 --preferred-profile shortlived/);
  assert.match(calls, /--connect-to 51\.100\.11\.20:443:127\.0\.0\.1:443 https:\/\/51\.100\.11\.20\/health/);
  const proxy = read('units/nginx.service.d/myclaw.conf');
  assert.match(proxy, /PrivateTmp=true/);
  assert.match(proxy, /BindReadOnlyPaths=\.\/state\/webroot:\/tmp\/acme/);
  assert.match(proxy, /ExecStart=.*nginx -c \.\/state\/nginx.conf/);
  assert.match(proxy, /ExecReload=.*nginx -t .*\nExecReload=.*-HUP \$MAINPID/);
  const bootstrap = read('challenge.conf');
  assert.match(bootstrap, /root \/tmp\/acme;/);
  assert.doesNotMatch(bootstrap, /listen 443|proxy_pass/);
  const nginx = read('state/nginx.conf');
  assert.match(nginx, /user www-data;/);
  assert.match(nginx, /ssl_certificate_key \.\/state\/letsencrypt\/live\/myclaw-easy\/privkey.pem/);
  assert.match(nginx, /proxy_pass http:\/\/127\.0\.0\.1:18080;/);
  assert.match(nginx, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.match(nginx, /access_log off;/);
  const renew = read('units/myclaw-native-renew.service');
  assert.match(renew, /certbot renew .*--config-dir \.\/state\/letsencrypt/);
  assert.match(renew, /ExecStartPost=.*systemctl reload nginx.service/);
  assert.match(read('units/myclaw-native-renew.timer'), /00\/6:00:00[\s\S]*Persistent=true/);
});

test('issuance and validation failures stop the bootstrap and allow same-host retry', t => {
  const {run, path} = fixture(t);
  assert.doesNotMatch(run('apply', {scenario:'broken_webroot', ok:false}).calls, /certbot certonly/);
  for (const scenario of ['refused', 'bad_tls']) {
    const {calls} = run('apply', {scenario, ok:false});
    assert.match(calls, /certbot certonly .* -d demo\.myclaw\.fr/);
    assert.match(calls, /systemctl stop myclaw-native-renew.timer nginx.service/);
    assert.equal(existsSync(path('nginx.running')), false);
    assert.equal(existsSync(path('state/nginx.conf')), false);
    assert.equal(existsSync(path('state/ready')), false);
  }
  assert.match(run('plan').output, /resume HTTPS/);
  assert.doesNotMatch(run('apply').calls, /apt |pip /);
});

test('healthy reapplication is read-only, status detects a failed timer and modified units are refused', t => {
  const {run, path} = fixture(t);
  run('apply');
  run('status');
  run('status', {scenario:'failed_timer', ok:false});
  run('status', {scenario:'bad_tls', ok:false});
  assert.doesNotMatch(run('apply').calls, /apt |pip |certbot |systemctl (start|enable|disable|restart|stop|daemon-reload)/);
  run('apply', {host:ip, ok:false});
  writeFileSync(path('units/myclaw-native-renew.service'), 'foreign');
  assert.match(run('apply', {ok:false}).output, /Foreign systemd/);
});
