import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { pack } from '../../scripts/pack-guided.mjs';

const test = process.env.GUIDED_E2E === '1' ? nodeTest : nodeTest.skip;
const root = fileURLToPath(new URL('../../', import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => readFileSync(join(root, 'packaging/guided', name), 'utf8').replaceAll('\r\n', '\n');
const exec = (command, args, input) => execFileSync(command, args, {
  cwd: root, env: { ...process.env, BASH_ENV: '' }, input, stdio: 'pipe',
  timeout: 60_000, maxBuffer: 64_000_000, windowsHide: true,
});

test('same CLI and mobile bytes, fixed metadata and only reviewed source files', () => {
  const data = exec(process.execPath, ['scripts/pack-guided.mjs', '--stdout']);
  assert.ok(pack().equals(data));
  const file = name => exec('tar', ['-xzOf', '-', name], data);
  const items = exec('tar', ['-tzf', '-'], data).toString().trim().split(/\r?\n/);
  const scripts = ['install.sh', 'install.py', 'stack.py', 'transfer.py', 'manage.py', 'https.sh', 'https/proxy.sh',
    'https/nginx.conf', 'https/renew.sh', 'check.sh', 'receive.sh', 'run.sh', 'images.sh',
    'native/receive.sh', 'native/https.sh', 'native/run.sh', 'native/apt.sh', 'native/cloud-init.py',
    'native/state.sh'];
  for (const name of scripts) {
    const committed = exec('git', ['show', 'HEAD:packaging/guided/' + name]);
    assert.ok(file(name).equals(committed), name);
    assert.equal(committed.toString(), read(name));
  }
  const care = file('native/care.py');
  assert.equal(care.toString(), '#!/usr/bin/python3\n' + read('native/updates.py') + '\n' + read('native/health.py'));
  assert.ok(care.length < 65536);
  assert.equal(exec(python, ['-I', '-B', '-c', 'import sys; compile(sys.stdin.buffer.read(), "care", "exec")'], care).length, 0);
  assert.throws(() => exec(python, ['-I', '-B', '-', 'invalid', 'shell'], care),
    error => error.status === 45 && !error.stdout.length && !error.stderr.length);
  for (const name of items) {
    assert.match(name, /^(?:(?:https|native)\/)?[a-zA-Z0-9][a-zA-Z0-9.-]{0,80}$/);
    if (name.endsWith('.sh')) exec(bash, ['--noprofile', '--norc', '-n'], file(name));
  }
  const sources = file('server.tar.gz');
  assert.ok(file('native/check.sh').toString().endsWith(read('check.sh')));
  const native = exec('tar', ['-tzf', '-'], file('native.tar.gz')).toString().split(/\r?\n/);
  for (const name of ['packaging/units/my-claw.service', 'packaging/install.sh', 'packaging/update.sh',
    'packaging/myclaw-stub.sh', 'src/index.ts', 'scripts/myclaw.sh', 'bun.lock']) assert.ok(native.includes(name), name);
  for (const name of native) assert.doesNotMatch(name, /(?:^|\/)(?:\.\.|\.git|\.env|\.work|node_modules|guided|compose)(?:\/|$)/);
  assert.equal(file('sources.sha256').toString(), sha256(sources) + '  server.tar.gz\n');
  assert.equal(file('revision').toString().trim(), sha256(gunzipSync(sources)));
  const contents = exec('tar', ['-tzf', '-'], sources).toString().split(/\r?\n/);
  for (const name of ['packaging/compose/browser.Dockerfile', 'packaging/compose/my-claw.Dockerfile',
    'packaging/.env.example', 'src/index.ts', 'LICENSE', 'bun.lock']) {
    assert.ok(contents.includes(name), name);
  }
  for (const file of contents) {
    assert.doesNotMatch(file, /(?:^|\/)(?:\.\.|\.git|\.env|\.work|node_modules|guided)(?:\/|$)/);
  }
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  assert.equal(file('version').toString().trim(), version);
  assert.match(file('LICENSE').toString(), /MIT License/);
});

test('receiver authenticates bytes before extraction, and pairing stays out of the system log', () => {
  const receiver = read('receive.sh');
  const digest = receiver.indexOf('sha256sum --status');
  const extract = receiver.indexOf('tar --no-same-owner');
  const service = receiver.indexOf('systemd-run --wait');
  const pair = receiver.indexOf('bash run.sh pair');
  assert.ok(digest >= 0 && digest < extract && extract < service && service < pair);
  assert.doesNotMatch(receiver, /curl |wget |set -x/);
});

test('receiver retries reuse verified files and leave no partial upload', t => {
  if (process.platform !== 'linux') return t.skip('Requires Linux filesystem semantics');
  exec(bash, ['--noprofile', '--norc', 'tests-e2e/guided/receiver.sh']);
});

test('native first boot only accepts terminal cloud-init status', () => {
  assert.equal(exec(python, ['-I', '-B', 'tests-e2e/guided/native-cloud-init.py']).length, 0);
});

test('native diagnostics and distribution policy fixtures use no live system services', () => {
  for (const name of ['health', 'updates']) {
    exec(python, ['-I', '-B', 'tests-e2e/guided/native-' + name + '.py']);
  }
});

test('native package contention and dpkg failures are distinct', () => {
  exec(bash, ['--noprofile', '--norc', 'tests-e2e/guided/native-apt.sh']);
});

test('native installs resume after HTTPS failure without repeating setup or exposing the browser', t => {
  if (process.platform !== 'linux') return t.skip('Requires Linux filesystem semantics and jq');
  exec(bash, ['--noprofile', '--norc', 'tests-e2e/guided/native-install.sh']);
});

test('port check handles IPv4-only kernels and checks both tables when available', t => {
  const dir = mkdtempSync(join(tmpdir(), 'myclaw-guided-net-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const probe = read('check.sh').match(/^ports_free\(\) \{\n[\s\S]*?^\}/m)[0];
  const check = () => exec(bash, ['--noprofile', '--norc', '-c', probe + '\nports_free "$1"',
    'check', dir.replaceAll('\\', '/')]);
  const listening = port => '0: 00000000:' + port + ' 00000000:0000 0A\n';
  writeFileSync(join(dir, 'tcp'), listening('0016'));
  check();
  writeFileSync(join(dir, 'tcp6'), listening('01BB'));
  assert.throws(check, error => error.status === 1);
  writeFileSync(join(dir, 'tcp6'), '');
  writeFileSync(join(dir, 'tcp'), listening('46A0'));
  assert.throws(check, error => error.status === 1);
});

test('only protection of a previously installed host can proceed without Buildx', () => {
  const check = read('check.sh');
  const probe = check.slice(check.lastIndexOf('if command -v docker'), check.lastIndexOf("printf 'EASY1 OK"));
  assert.match(probe, /docker buildx version/);
  const mock = `
    mode=$1
    deny() { exit 1; }
    age() { :; }; curl() { :; }; ss() { :; }; pgrep() { :; }
    docker() {
      case "$1" in
        context) echo unix:///var/run/docker.sock ;;
        compose) return 0 ;;
        buildx) return 1 ;;
        ps) echo "$CONTAINER" ;;
        *) return 1 ;;
      esac
    }
    CONTAINER=$3
  `;
  const run = (...args) => exec(bash, ['--noprofile', '--norc', '-c', mock + probe, 'check', ...args]);
  run('resume', 'protection', 'myclaw-easy-my-claw');
  for (const args of [['resume'], ['resume', 'applying'], ['fresh', 'protection'], ['resume', 'protection', 'unrelated']]) {
    assert.throws(() => run(...args), error => error.status === 1);
  }
});

test('rejects invalid addresses and missing consent before any remote work', () => {
  for (const args of [['apply', 'some.example'], ['apply', 'bad;name', '--yes'], ['apply', '-n', '--yes'],
    ['pair', 'https://invalid']]) {
    assert.throws(() => exec(bash, ['packaging/guided/run.sh', ...args]), error => error.status === 2);
  }
  assert.throws(() => exec(bash, ['packaging/guided/images.sh']), error => error.status === 2);
});

test('Docker inventory, transfers, interrupted upgrades and rollback with no live daemon', () => {
  try {
    exec(python, ['-I', '-B', '-X', 'utf8', 'tests-e2e/guided/engine.py']);
    exec(python, ['-I', '-B', '-X', 'utf8', 'tests-e2e/guided/management.py']);
  } catch (error) {
    assert.fail(error.stderr?.toString() || error.message);
  }
});
