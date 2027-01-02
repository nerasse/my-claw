// Build the same offline transfer for the CLI and the phone. Installing still
// needs the distribution repositories, container registries and public ACME.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', [
  '--no-optional-locks', '-c', 'core.autocrlf=false', '-c', 'tar.umask=0022', ...args,
], { cwd: root, windowsHide: true, maxBuffer: 64_000_000 });

const common = [
  'LICENSE', 'package.json', 'bun.lock', 'tsconfig.json', 'src', 'docs/prompt', 'sidecar',
  'scripts/apply-dependency-patches.cjs', 'scripts/dependency-patches.json',
  'packaging/config.json', 'packaging/.env.example', 'packaging/chromium-prestart.sh',
  'packaging/web-bundle.sh', 'packaging/release-source.sh',
];
const sources = [
  ...common,
  'packaging/compose/my-claw.Dockerfile', 'packaging/compose/my-claw-entrypoint.sh',
  'packaging/compose/myclaw', 'packaging/compose/browser.Dockerfile', 'packaging/compose/browser-entrypoint.sh',
];
const nativeSources = [
  ...common, 'scripts/myclaw.sh', 'packaging/units', 'packaging/templates', 'packaging/install.sh',
  'packaging/update.sh', 'packaging/uninstall.sh', 'packaging/auto-update.sh', 'packaging/myclaw-stub.sh',
  'packaging/whisper-server.py', 'packaging/install-node.sh', 'packaging/install-node.ps1',
];

const tools = [
  'check.sh', 'receive.sh', 'run.sh', 'images.sh', 'install.sh', 'install.py', 'stack.py', 'transfer.py', 'manage.py',
  'https.sh', 'https/renew.sh', 'https/proxy.sh', 'https/nginx.conf',
  'native/receive.sh', 'native/run.sh', 'native/https.sh',
  'native/apt.sh', 'native/cloud-init.py', 'native/state.sh',
  'native/updates.py', 'native/health.py',
];

// These fixed regular files need neither filesystem metadata nor a temporary
// tree. GNU and BSD tar otherwise embed different owner names and timestamps.
function tar(files) {
  const blocks = [];
  for (const [name, bytes] of files) {
    if (!/^(?:(?:https|native)\/)?[a-zA-Z0-9][a-zA-Z0-9.-]{0,80}$/.test(name)) throw Error('Unexpected package path');
    const header = Buffer.alloc(512);
    const data = Buffer.from(bytes);
    header.write(name);
    const octal = (offset, length, n) => header.write(n.toString(8).padStart(length - 1, '0'), offset);
    octal(100, 8, 0o600);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, data.length);
    octal(136, 12, 0);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write('ustar\x0000', 257);
    header.write(header.reduce((n, x) => n + x, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

export function pack() {
  const tree = git('rev-parse', 'HEAD^{tree}').toString().trim();
  if (!/^[a-f0-9]{40,64}$/.test(tree)) throw Error('No source tree');
  git('diff', '--quiet', tree, '--', ...new Set([...sources, ...nativeSources]));
  const version = JSON.parse(git('show', tree + ':package.json').toString()).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Unexpected package version');

  // A tree object with fixed timestamps has no Git commit header. Shallow
  // clones and documentation-only commits produce the same image identity.
  const archive = paths => git('archive', '--format=tar', '--mtime=1970-01-01T00:00:00Z', tree, '--', ...paths);
  const context = archive(sources);
  const compressed = gzipSync(context, { level: 9 });
  const files = new Map();
  for (const name of tools) {
    const path = 'packaging/guided/' + name;
    const file = join(root, path);
    if (!lstatSync(file).isFile()) throw Error('Expected regular file ' + name);
    // The phone runs these as root. Never mix a reviewed tree and local drafts.
    const script = git('show', tree + ':' + path);
    if (script.toString() !== readFileSync(file, 'utf8').replaceAll('\r\n', '\n')) {
      throw Error('Uncommitted installer changes in ' + path);
    }
    files.set(name, script);
  }
  // A single isolated stdin program also works on older native installs.
  // Never import a Python module from the target's service-owned tree.
  files.set('native/care.py', Buffer.concat([
    Buffer.from('#!/usr/bin/python3\n'), files.get('native/updates.py'),
    Buffer.from('\n'), files.get('native/health.py'),
  ]));
  files.delete('native/updates.py');
  files.delete('native/health.py');
  files.set('version', version + '\n');
  // Both probes run from stdin before any other file has been transferred.
  files.set('native/check.sh', '#!/usr/bin/env bash\nset -- "$1" native "${2:-}"\n' + files.get('check.sh'));
  files.set('native.tar.gz', gzipSync(archive(nativeSources), { level: 9 }));
  files.set('revision', sha256(context) + '\n');
  files.set('server.tar.gz', compressed);
  files.set('sources.sha256', sha256(compressed) + '  server.tar.gz\n');
  files.set('LICENSE', git('show', tree + ':LICENSE'));
  const output = gzipSync(tar(files), { level: 9 });
  if (output.length > 10_000_000) throw Error('Package exceeds mobile upload limit');
  return output;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--stdout')) {
    throw Error('Usage: node scripts/pack-guided.mjs [--stdout]');
  }
  const bytes = pack();
  if (process.argv[2] === '--stdout') {
    process.stdout.write(bytes);
  } else {
    mkdirSync(join(root, 'dist'), { recursive: true });
    const output = join(root, 'dist/my-claw-guided.tar.gz');
    writeFileSync(output, bytes);
    writeFileSync(output + '.sha256', sha256(bytes) + '  my-claw-guided.tar.gz\n');
    console.log(sha256(bytes), output);
  }
}
