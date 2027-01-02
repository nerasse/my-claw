#!/usr/bin/env bash
# Inside the disposable engine image, as claw, with --network none and /input mounted read-only.
set -euo pipefail
umask 077
[[ $(id -u) != 0 && $(ls -1 /sys/class/net) == lo ]] || {
  echo 'Run as claw in a container with --network none.' >&2
  exit 1
}
work=$(mktemp -d /tmp/guided-engine.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
export MY_CLAW_DIR="$work/state" MY_CLAW_BACKUP_DIR="$work/backups" TMPDIR="$work/tmp"
export MY_CLAW_INSTALL=native MY_CLAW_LOG_LEVEL=info
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
mkdir "$work/app" "$MY_CLAW_DIR" "$MY_CLAW_BACKUP_DIR" "$TMPDIR"
cd "$work/app"
tar -xzOf /input/my-claw-guided.tar.gz native.tar.gz | tar -xzf -
test -d /app/node_modules
ln -s /app/node_modules node_modules
cp packaging/.env.example "$MY_CLAW_DIR/.env"
jq '.channels["my-claw-app"] |= (.port = 18080 | .loopbackOnly = true | .web.trustedProxies = ["127.0.0.1"])
    | .browser.enabled = false | .cron.enabled = false | .memory.enabled = false' \
    packaging/config.json > "$MY_CLAW_DIR/config.json"

cat > "$work/smoke.mjs" <<'BUN'
import {execFileSync} from "node:child_process";
import {existsSync, readFileSync, watchFile, unwatchFile} from "node:fs";

const config = process.env.MY_CLAW_DIR + "/config.json";
const devices = () => JSON.parse(readFileSync(config, "utf8")).channels["my-claw-app"].devices;
const health = "http://127.0.0.1:18080/health";
const socket = "ws://127.0.0.1:18080/my-claw-app";
const forwarded = {"X-Forwarded-Proto": "https", "X-Forwarded-Host": "guided.example.test"};
const argv = ["run", "src/index.ts"];
let step = "starting the extracted Bun engine";
function check(ok) { if (!ok) throw new Error(step); }

// Keep both CLI output and protocol replies out of stdout, stderr and process arguments.
function setup() {
  return execFileSync(process.execPath, [...argv, "setup", "--url", "https://guided.example.test"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000,
  });
}
function exchange(path, headers, onOpen, onFrame) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(socket + path, {headers: {...forwarded, ...headers}});
    const fail = () => { reject(new Error(step)); ws.close(); };
    ws.onclose = () => reject(new Error(step));
    ws.onerror = fail;
    ws.onopen = () => {
      try { onOpen(ws); } catch { fail(); }
    };
    ws.onmessage = event => {
      try {
        const reply = onFrame(ws, JSON.parse(String(event.data)));
        if (reply) { resolve(reply); ws.close(); }
      } catch { fail(); }
    };
  });
}
function claim(code) {
  let sent = false;
  return exchange("/pair", {}, ws => ws.send(JSON.stringify({type: "pair.hello", kind: "native"})),
    (ws, frame) => {
      if (frame.type === "pair.challenge" && !sent) {
        sent = true;
        ws.send(JSON.stringify({type: "pair.claim", code}));
      }
      if (sent && (frame.type === "pair.granted" || frame.type === "pair.denied")) return frame;
    });
}
function waitForConnection(id) {
  // The server sets lastSeenAt asynchronously on the first authenticated chat socket.
  return new Promise((resolve, reject) => {
    function inspect() {
      try {
        if (!devices()[id]?.lastSeenAt) return;
        unwatchFile(config, inspect);
        resolve();
      } catch { reject(new Error(step)); }
    }
    watchFile(config, {interval: 100}, inspect);
    inspect();
  });
}

// The engine's optional model catalogue requests must fail locally. The CLI and
// the simulated phone connect directly to the real listener on the loopback interface.
const server = Bun.spawn([process.execPath, ...argv], {
  env: {...process.env, HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost"},
  stdin: "ignore", stdout: "pipe", stderr: "ignore",
});
const deadline = setTimeout(() => {
  if (server.exitCode === null) server.kill("SIGKILL");
  console.error("TIMEOUT " + step);
  process.exit(1);
}, 90000);
let passed = false;
try {
  const reader = server.stdout.getReader();
  let output = "";
  while (!output.includes("[ORCHESTRATOR][INFO] my-claw started")) {
    const {value, done} = await reader.read();
    check(!done);
    output = output.slice(-128) + Buffer.from(value).toString();
  }
  step = "checking the loopback binding";
  const tables = ["/proc/net/tcp", "/proc/net/tcp6"].filter(existsSync);
  const listeners = execFileSync("cat", tables, {encoding: "utf8"}).split("\n")
    .map(line => line.trim().split(/\s+/))
    .filter(row => row[3] === "0A" && row[1].endsWith(":46A0"));
  check(listeners.length === 1 && listeners[0][1] === "0100007F:46A0");
  step = "checking unauthenticated health";
  check((await fetch(health)).status === 401 && Object.keys(devices()).length === 0);
  console.log("PASS 127.0.0.1:18080 only, anonymous /health denied (401)");

  step = "issuing an invitation with the real setup CLI";
  const matches = [...setup().matchAll(/^Web\s+https:\/\/guided\.example\.test\/pair#([0-9A-HJKMNP-TV-Z]{8})\s*$/gm)];
  check(matches.length === 1);
  const code = matches[0][1];
  step = "claiming the CLI invitation as a native client";
  const grant = await claim(code);
  check(grant.type === "pair.granted" && grant.deviceId && grant.token && !grant.grant);
  step = "checking single use";
  check((await claim(code)).type === "pair.denied");
  console.log("PASS setup URL, native WebSocket claim and replay refusal");

  step = "checking authenticated health";
  const headers = {"X-My-Claw-Device": grant.deviceId, Authorization: "Bearer " + grant.token};
  const response = await fetch(health, {headers});
  check(response.status === 200 && typeof (await response.json()).activeRun === "boolean");
  step = "opening an authenticated chat socket and recording lastSeenAt";
  const [hello] = await Promise.all([
    exchange("", headers, () => {}, (_, frame) => frame.type === "hello" && frame),
    waitForConnection(grant.deviceId),
  ]);
  check(hello.version === JSON.parse(readFileSync("package.json", "utf8")).version);
  console.log("PASS authenticated /health (200), chat hello and lastSeenAt");

  step = "checking that a paired server issues no new invitation";
  const retry = setup();
  check(/^Already paired \(1 device connected\)\.$/m.test(retry) && !/\/pair#|^Code\s/m.test(retry));
  check(Object.keys(devices()).length === 1 && devices()[grant.deviceId]?.token === grant.token);
  check((await fetch(health)).status === 401);
  console.log("PASS setup retry reports already paired, same device, no new invitation");
  passed = true;
} catch {
  console.error("FAIL " + step);
} finally {
  step = "stopping the engine";
  if (server.exitCode === null) server.kill("SIGTERM");
  await server.exited;
  clearTimeout(deadline);
}
process.exit(passed ? 0 : 1);
BUN
bun run "$work/smoke.mjs"
