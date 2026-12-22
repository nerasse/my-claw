import { isAbsolute, resolve } from "node:path";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { type Tool, type ToolResult, type ToolProgress, str, strOpt, num, numOpt, bool } from "./types.ts";
import { jobs, type JobRecord } from "../core/jobs.ts";
import { formatError } from "../utils/errors.ts";
import { rethrowIfAborted } from "../core/aborted.ts";
import { hooks } from "../hooks/index.ts";
import { log } from "../utils/logger.ts";
import type { BashConfig } from "../core/config.ts";

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMEOUT_MS = 3_600_000;
/** Where a call hands its command over to the conversation -- docs/jobs.md. */
export const DEFAULT_YIELD_MS = 120_000;
const MAX_YIELD_MS = 600_000;
/** How long a handed-off command may run. A build is not a command that hung. */
const DEFAULT_JOB_WALL_MS = 6 * 3_600_000;

/** A tiny timeout is a 'kill fast' probe; one below a second races the spawn itself. */
function clampTimeout(value: number): number {
  return Math.min(Math.max(Math.floor(value), 1_000), MAX_TIMEOUT_MS);
}

function clampYield(value: number): number {
  return Math.min(Math.max(Math.floor(value), 0), MAX_YIELD_MS);
}
const MAX_OUTPUT_BYTES = 1_048_576;
/** In-memory ceiling per output stream: the result keeps 1 MB, and the accumulator is dropped
 * past this so a flooding command cannot build gigabytes of strings for one join (2026-11-30
 * freeze audit). A job's file still receives the whole output. */
const STREAM_CAP_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
/**
 * How long the output is still read after the shell is gone. A command that detaches a child
 * (`setsid -f ...`) leaves it holding our stdout and stderr, so EOF may never come; what the kernel
 * buffered arrives at once, and anything later belongs to a process this call no longer waits for.
 */
const PIPE_GRACE_MS = 500;

/** What any shell needs to behave like a shell. Nothing here is a credential. */
const BASE_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "LANG",
  "TZ",
  "PWD",
  "MY_CLAW_DIR",
];

/** Prefixes that carry locale and desktop wiring, never secrets. */
const BASE_ENV_PREFIXES = ["LC_", "XDG_"];

/**
 * The service tokens the skills drive, and only those. Overridable through
 * `tools.bashEnvPassthrough` for an owner who wires a skill to something else.
 */
export const DEFAULT_PASSTHROUGH = [
  "FORGEJO_URL",
  "FORGEJO_TOKEN",
  "NEXTCLOUD_URL",
  "NEXTCLOUD_USER",
  "NEXTCLOUD_TOKEN",
];

let passthrough = DEFAULT_PASSTHROUGH;

/**
 * Set at boot and on every config reload. A module-level seam rather than a parameter because
 * `bashTool` is a value, not a factory, and the list has to follow a hot-reloaded config.
 */
export function setBashEnvPassthrough(names: string[] | undefined): void {
  passthrough = names ?? DEFAULT_PASSTHROUGH;
}

/** "8 GiB", in the words the config uses. */
export function memoryLabel(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024);
  return `${gib % 1 === 0 ? gib : gib.toFixed(1)} GiB`;
}

/**
 * Kill every process of a call's scope.
 *
 * `systemctl --user kill` is the direct route, and it is asked first. It is not the only one: a
 * host whose user bus refuses the call would leave the command running, and the unit name is
 * enough to find the processes without asking anybody -- every process of the scope names it in
 * `/proc/<pid>/cgroup`. This is what reaches a command `setsid -f` detached, which no signal to
 * our own process group can touch.
 */
function killScope(unit: string, sig: NodeJS.Signals): void {
  try {
    // `--unit=` takes the name bare; systemd knows the unit as <name>.scope. Without the suffix
    // systemctl resolves <name>.service, answers "not loaded", and nothing dies.
    Bun.spawn(["systemctl", "--user", "kill", `--signal=${sig}`, `${unit}.scope`], { stdout: "ignore", stderr: "ignore" })
      .exited.catch(() => undefined);
  } catch {
    // no systemctl, or no bus: the scan below does the same work
  }
  const marker = `/${unit}.scope`;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/cgroup`, "utf8").includes(marker)) process.kill(Number(entry), sig);
    } catch {
      // gone already, or not ours to signal
    }
  }
}

/**
 * A scope unit name unique to one call: `run-p<pid>-i<pid>` is what systemd-run generates, and two
 * names must never collide or one call's kill reaches another's processes.
 */
let scopeSeq = 0;
function uniqueScopeUnit(): string {
  scopeSeq += 1;
  return `my-claw-bash-${process.pid}-${scopeSeq}-${Math.floor(Math.random() * 1e6)}`;
}

/** The box one call runs in. Defaults chosen for this host: 8 GiB of 11 GiB for one command,
 * 2 GiB of swap (the rest is the server's reserve), 512 tasks. See docs/bash-limits.md. */
export interface BashLimits {
  memoryMaxBytes: number;
  swapMaxBytes: number;
  tasksMax: number;
  cgroup: boolean;
  /** The wall when a call passes no `timeout` of its own: builds and test runs outgrow two minutes. */
  timeoutMs: number;
}

const DEFAULT_MEMORY_MAX_BYTES = 8 * 1024 * 1024 * 1024;
const DEFAULT_SWAP_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_TASKS_MAX = 512;

let limits: BashLimits = {
  memoryMaxBytes: DEFAULT_MEMORY_MAX_BYTES,
  swapMaxBytes: DEFAULT_SWAP_MAX_BYTES,
  tasksMax: DEFAULT_TASKS_MAX,
  cgroup: true,
  timeoutMs: DEFAULT_TIMEOUT_MS,
};

/** Follows a hot-reloaded `tools.bash`, like the env passthrough above. */
export function setBashLimits(config?: BashConfig): void {
  limits = {
    memoryMaxBytes: config?.memoryMaxBytes ?? DEFAULT_MEMORY_MAX_BYTES,
    swapMaxBytes: config?.swapMaxBytes ?? DEFAULT_SWAP_MAX_BYTES,
    tasksMax: config?.tasksMax ?? DEFAULT_TASKS_MAX,
    cgroup: config?.cgroup ?? true,
    timeoutMs: config?.timeoutMs && config.timeoutMs > 0 ? clampTimeout(config.timeoutMs) : DEFAULT_TIMEOUT_MS,
  };
}

/**
 * Whether this host can run `systemd-run --user --scope`, asked once per process.
 *
 * A container with no user bus says no and every call runs bare, exactly as before -- that is
 * what the CI runner is. The probe is also what keeps a missing `systemd-run` binary from
 * turning every tool call into an ENOENT.
 */
let scopeAvailable: boolean | null = null;

export function resetBashScopeProbe(): void {
  scopeAvailable = null;
}

function probeScope(): boolean {
  if (scopeAvailable !== null) return scopeAvailable;
  try {
    scopeAvailable = Bun.spawnSync(["systemd-run", "--user", "--scope", "--quiet", "/bin/true"]).exitCode === 0;
  } catch {
    scopeAvailable = false;
  }
  return scopeAvailable;
}

/**
 * What to exec for one call.
 *
 * In a scope the command sits behind `systemd-run`: the cgroup counts the command and every
 * process it spawns, and kills them at the ceiling instead of letting the kernel's OOM killer
 * pick the server (2026-09-22: it did -- `oom_score_adj 200` made the server the preferred
 * victim). The inner shell raises its own oom_score_adj to 1000 first: a positive adjustment is
 * all an unprivileged process may write, and it makes the children die before the server even if
 * a global OOM finds no scope to blame. The command itself rides along as `$0`, never
 * interpolated, so quoting survives the round trip.
 */
export function bashArgvFor(command: string, withScope: boolean, forLimits: BashLimits = limits, unit?: string): string[] {
  const bare = ["setsid", "bash", "-c", command];
  if (!forLimits.cgroup || !withScope) return bare;
  return [
    "setsid",
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    // Named so the call can be killed as the cgroup it is. `--scope` hands the command to systemd,
    // which reparents it out of our process group: a negative-pid signal reaches the wrapper and
    // leaves the command (and whatever it detached) alive. 2026-11-24, a `setsid -f` probe held a
    // run for 14 hours that way.
    ...(unit ? [`--unit=${unit}`] : []),
    "-p",
    `MemoryMax=${forLimits.memoryMaxBytes > 0 ? forLimits.memoryMaxBytes : "infinity"}`,
    "-p",
    `MemorySwapMax=${forLimits.swapMaxBytes > 0 ? forLimits.swapMaxBytes : 0}`,
    "-p",
    `TasksMax=${forLimits.tasksMax > 0 ? forLimits.tasksMax : "infinity"}`,
    "bash",
    "-c",
    'echo 1000 > /proc/self/oom_score_adj 2>/dev/null; exec bash -c "$0"',
    command,
  ];
}

/**
 * The environment a command is given, built by name instead of inherited.
 *
 * `Bun.spawn` without `env` hands the child the whole process environment, and on a host that
 * loads its keys from an `.env` that means every provider credential is one `echo` away. The
 * model writes these commands: a page it was asked to summarise only has to suggest one. Nothing
 * in a shell needs to call an LLM API by hand -- the transports do that in-process -- so those
 * keys are simply not there any more.
 */
export function bashEnv(
  source: Record<string, string | undefined> = process.env,
  passthrough: string[] = DEFAULT_PASSTHROUGH,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const wanted =
      BASE_ENV.includes(key) ||
      BASE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      passthrough.includes(key);
    if (wanted) env[key] = value;
  }
  return env;
}

/** Searches that exit 1 when they find nothing: an answer, not a failure. */
const SEARCH_COMMANDS = new Set(["grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ugrep"]);
/** Comparisons that exit 1 when the inputs differ, with the differences on stdout. */
const DIFF_COMMANDS = new Set(["diff", "cmp"]);
/** Words that run the command after them, so the command is the next word. */
const PREFIX_WORDS = new Set(["sudo", "command", "exec", "nice", "nohup", "time"]);

/**
 * The last simple command of a command line: the one whose status the shell returns. Quote-aware,
 * so `rg 'a|b' src` is one command; `$(...)` and heredocs are not parsed, which only ever errs
 * towards calling a real failure a failure.
 */
function lastSimpleCommand(command: string): string {
  let start = 0;
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"') i++;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "\\") {
      i++;
    } else if (c === "&" && (command[i - 1] === ">" || command[i - 1] === "<" || command[i + 1] === ">")) {
      continue; // 2>&1, &>file: a redirection, not a separator
    } else if (c === "|" || c === ";" || c === "&" || c === "\n") {
      start = i + 1;
    }
  }
  return command.slice(start);
}

/**
 * What an exit status of 1 means for this command line, when it means something other than a
 * failure: a search that matched nothing, a diff that found differences. Undefined for everything
 * else, and for anything the last command does not plainly name (a loop, a function): those stay
 * failures. Claude Code made the same call for the same reason (2.1.144): a search that finds
 * nothing reported as `Command failed` reads as a broken command, and the model starts working
 * around a tool that worked (docs/tool-telemetry.md).
 */
export function exitOneMeaning(command: string): "no-match" | "differ" | undefined {
  const words = lastSimpleCommand(command).trim().split(/\s+/).filter((w) => w !== "(" && w !== "{");
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || PREFIX_WORDS.has(words[i]!))) i++;
  if (words[i] === "timeout") i += 2;
  const name = (words[i] ?? "").split("/").pop() ?? "";
  if (SEARCH_COMMANDS.has(name)) return "no-match";
  if (DIFF_COMMANDS.has(name)) return "differ";
  if (name !== "git") return undefined;
  // `git -C <dir> --no-pager grep`: the subcommand is the first word that is not an option.
  for (i += 1; i < words.length; i++) {
    const word = words[i]!;
    if (word === "-C" || word === "-c") { i++; continue; }
    if (word.startsWith("-")) continue;
    if (word === "grep") return "no-match";
    if (word === "diff") return "differ";
    return undefined;
  }
  return undefined;
}

/**
 * Wait for the output to stop arriving, not for the pipe to close.
 *
 * Once the shell is gone, whatever the kernel still holds is what this call produced; a pipe that
 * stays open belongs to a child the command detached, and waiting on it is waiting on that child.
 */
async function settlePipes(
  pending: Promise<unknown>,
  readers: { cancel: (reason?: unknown) => Promise<void> }[],
  graceMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    pending.then(() => true, () => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), graceMs); }),
  ]);
  if (timer) clearTimeout(timer);
  if (settled) return;
  for (const reader of readers) void reader.cancel().catch(() => undefined);
  await pending.catch(() => undefined);
}

/**
 * What the caller reads when its command kept running past the yield.
 *
 * Deliberately the same three sentences the three harnesses settled on: the id, where the output
 * goes, and do not poll. A model that polls a running job spends a turn proving nothing, and a
 * conversation whose agent sleeps in `while` loops is the freeze this replaced.
 */
function jobStartedText(record: JobRecord): string {
  const pid = record.pid === undefined ? "" : ` (pid ${record.pid})`;
  return [
    `Started as job ${record.id}${pid} in the background.`,
    `Its output goes to ${record.outputPath}, and you will get a <job> message when it finishes.`,
    "Do not sleep, poll or duplicate its work: continue with something else, or end your turn and let the notice wake you.",
    ...(record.detached
      ? ["It is detached: a Stop on this conversation leaves it running. `job kill` still stops it."]
      : []),
    "",
    `[job id: ${record.id}]`,
  ].join("\n");
}

export const bashTool: Tool = {
  name: "bash",
  description:
    "Execute a shell command. A command still running after 2 minutes becomes a background job of " +
    "this conversation (or at once with `background: true`): it keeps running, its output goes to a " +
    "file, and you get a <job> message when it finishes. `detached: true` starts such a job so a " +
    "Stop on this conversation leaves it running (job kill still stops it). `timeout` is the " +
    "command's own wall in milliseconds (up to 3600000): a shorter one kills it, a longer one is " +
    "how far the job may run. A search (grep, rg, git grep) that finds nothing, or a diff that " +
    "finds differences, exits 1: that is reported as a success, with the exit noted.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to execute" },
      workdir: {
        type: "string",
        description:
          "Directory to run the command in. Set this when operating in a subtree or another repo, " +
          "instead of prefixing the command with 'cd'. Relative paths resolve against the workspace; " +
          "absolute paths are used as-is. Defaults to the workspace root.",
      },
      timeout: { type: "number", description: "Wall for the command in milliseconds (max 3600000). Without one, a handed-off job may run 6 hours." },
      background: {
        type: "boolean",
        description: "Start it as a background job and return at once, for a server or a long build.",
      },
      detached: {
        type: "boolean",
        description: "Start it as a background job that survives a Stop on this conversation: it keeps running and stays visible and killable with the job tool.",
      },
      yieldMs: {
        type: "number",
        description: "How long this call waits before handing the command to a job (default 120000).",
      },
    },
    required: ["command"],
  },
  async execute(args, onProgress?: (chunk: ToolProgress) => void): Promise<ToolResult> {
    const command = str(args, "command");
    if (!command.trim()) {
      return { success: false, output: "command is required and cannot be empty." };
    }
    const signal = args["__signal"] as AbortSignal | undefined;
    rethrowIfAborted(undefined, signal);
    const sessionId = strOpt(args, "__sessionId") ?? "";
    const detached = bool(args, "detached", false);
    const background = bool(args, "background", false) || detached;
    if (background && !sessionId) {
      return { success: false, output: "", error: "background needs a conversation to own the job." };
    }
    const declaredTimeout = numOpt(args, "timeout");
    // No declared wall is the case a build hits: the call yields and the job gets room. A declared
    // one is the command's own budget, yield or not -- `timeout: 30000` still means "kill at 30 s".
    const wallMs = declaredTimeout !== undefined
      ? clampTimeout(declaredTimeout)
      : sessionId ? DEFAULT_JOB_WALL_MS : clampTimeout(limits.timeoutMs);
    const yieldMs = background ? 0 : clampYield(num(args, "yieldMs", DEFAULT_YIELD_MS));
    const workspaceDir = strOpt(args, "__workspaceDir") ?? process.env["MY_CLAW_WORKSPACE"] ?? process.cwd();
    const workdirArg = strOpt(args, "workdir");
    let cwd = workspaceDir;
    if (workdirArg && workdirArg.trim()) {
      const resolved = isAbsolute(workdirArg) ? resolve(workdirArg) : resolve(workspaceDir, workdirArg);
      try {
        if (!statSync(resolved).isDirectory()) {
          return { success: false, output: "", error: `workdir "${workdirArg}" is not a directory.` };
        }
      } catch {
        return { success: false, output: "", error: `workdir "${workdirArg}" does not exist.` };
      }
      cwd = resolved;
    }
    const startedAt = Date.now();
    try {
      // setsid runs the command as its own process-group leader (pgid == pid), so we can kill the
      // whole tree (children included) with a negative-pid signal -- no orphaned grandchildren.
      // Inside a systemd scope when the host has one: the memory ceiling is the whole point
      // (docs/bash-limits.md).
      const scoped = limits.cgroup && probeScope();
      const scopeUnit = scoped ? uniqueScopeUnit() : undefined;
      const proc = Bun.spawn(bashArgvFor(command, scoped, limits, scopeUnit), {
        stdout: "pipe",
        stderr: "pipe",
        cwd,
        env: bashEnv(process.env, passthrough),
      });

      const killGroup = (sig: "SIGTERM" | "SIGKILL") => {
        // The scope first: it is the cgroup the command really lives in, detached children included.
        // `killGroup` runs from a timer and from an abort listener: it must not throw, and the
        // group kill below still covers the unscoped case.
        if (scopeUnit) killScope(scopeUnit, sig);
        try { process.kill(-proc.pid, sig); } catch { try { proc.kill(); } catch {} }
      };

      // SIGTERM alone hangs forever on a command that traps it (trap '' TERM) or is stuck in D
      // state; escalate to SIGKILL after a grace period, same as the abort path.
      let wallHit = false;
      let stopHit = false;
      const killWithEscalation = () => {
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref?.();
      };
      const timer = setTimeout(() => {
        wallHit = true;
        killWithEscalation();
      }, wallMs);
      timer.unref?.();
      const onAbort = () => {
        stopHit = true;
        killWithEscalation();
      };
      // A detached job was asked to outlive a Stop: the run's abort signal must not reach it.
      if (!detached) signal?.addEventListener("abort", onAbort, { once: true });

      // Drain stdout and stderr concurrently: reading stdout to EOF first can deadlock a child
      // that floods stderr past the pipe buffer. With onProgress, each stream is read chunk by
      // chunk and forwarded to the caller (throttled) so a long command shows output as it lands;
      // the accumulator still holds the full text for the final result.
      //
      // The accumulator is capped: a flooding command inside its wall used to accumulate
      // gigabytes of strings in memory and then join them in one synchronous pass (2026-11-30
      // freeze audit). Past the cap the stream keeps being read -- the child must not block on a
      // full pipe -- and a job's file still receives everything; only the in-memory copy stops.
      const stdoutBuf: string[] = [];
      const stderrBuf: string[] = [];
      const heldBytes = { stdout: 0, stderr: 0 };
      let stdoutFlush = "";
      let stderrFlush = "";
      let lastFlush = 0;
      // Set at the handoff: from then on every chunk also lands in the job's file. Before it, the
      // buffers are the only place the output lives.
      let appendToJob: ((text: string) => void) | undefined;
      let progressOn = true;
      const FLUSH_MS = 200;
      const maybeFlush = (force: boolean): void => {
        if (!onProgress || !progressOn) return;
        const now = Date.now();
        if (!force && now - lastFlush < FLUSH_MS) return;
        if (stdoutFlush || stderrFlush) {
          onProgress({ ...(stdoutFlush ? { stdout: stdoutFlush } : {}), ...(stderrFlush ? { stderr: stderrFlush } : {}) });
          stdoutFlush = "";
          stderrFlush = "";
          lastFlush = now;
        }
      };
      const stdoutReader = proc.stdout?.getReader();
      const stderrReader = proc.stderr?.getReader();
      const drain = async (reader: typeof stdoutReader, buf: string[], which: "stdout" | "stderr"): Promise<void> => {
        if (!reader) return;
        const decoder = new TextDecoder();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            appendToJob?.(text);
            if (heldBytes[which] < STREAM_CAP_BYTES) {
              heldBytes[which] += text.length;
              buf.push(text);
              if (onProgress) {
                if (which === "stdout") stdoutFlush += text;
                else stderrFlush += text;
                maybeFlush(false);
              }
            } else if (onProgress && progressOn) {
              // One last flush carrying the truncation note, then the live view stops: there is
              // nothing new to show once the stream is being dropped.
              if (which === "stdout") stdoutFlush += `\n[stream capped at ${STREAM_CAP_BYTES} bytes; output continues in the job file]\n`;
              else stderrFlush += `\n[stream capped at ${STREAM_CAP_BYTES} bytes]\n`;
              maybeFlush(true);
              progressOn = false;
            }
          }
        } finally {
          reader.releaseLock();
        }
      };
      // Readers first, so the pipes can be closed on a command whose children outlive it.
      const readers = [stdoutReader, stderrReader].filter((reader) => reader !== undefined);
      const stdoutP = drain(stdoutReader, stdoutBuf, "stdout");
      const stderrP = drain(stderrReader, stderrBuf, "stderr");
      const exited = (async (): Promise<number> => {
        const code = await proc.exited;
        await settlePipes(Promise.all([stdoutP, stderrP]), readers, PIPE_GRACE_MS);
        maybeFlush(true);
        return code;
      })();

      /**
       * Past the yield the command stops being this call's: the job takes it, the call answers.
       *
       * Everything the command writes from now on goes to the job's file, and the exit is watched
       * by a promise that outlives this function. The wall timer and the Stop listener stay armed
       * for the same reason: the command is still ours to stop, long after the call returned.
       */
      const handOff = async (): Promise<ToolResult> => {
        let job: Awaited<ReturnType<typeof jobs.start>>;
        try {
          job = await jobs.start({
            sessionId,
            tool: "bash",
            label: command,
            pid: proc.pid,
            kill: killWithEscalation,
            ...(detached ? { detached: true } : {}),
          });
        } catch (err) {
          // No record means no reader and no stop: better to kill what we started than to leave a
          // build nobody can find.
          killWithEscalation();
          return { success: false, output: "", error: formatError("Could not start the job", err) };
        }
        // One turn of the loop, so nothing can append between the buffers being read and the sink
        // taking over: every chunk after this line is written once, to the file.
        const already = stdoutBuf.join("");
        const alreadyErr = stderrBuf.join("");
        appendToJob = (text) => job.append(text);
        progressOn = false;
        if (already) job.append(already);
        if (alreadyErr) job.append(`\nSTDERR: ${alreadyErr}`);
        void exited.then(async (code: number) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const killedByStop = stopHit;
          job.settle({
            status: killedByStop ? "killed" : wallHit || code !== 0 ? "failed" : "done",
            exitCode: code,
            signal: proc.signalCode ?? null,
            ...(wallHit && !killedByStop ? { note: `killed at its wall of ${Math.round(wallMs / 60_000)} min` } : {}),
          });
          await jobs.finish(job);
        }).catch((err: unknown) => {
          void log("error", "job: its end could not be recorded", { error: String(err) });
        });
        return { success: true, outcome: "background", output: jobStartedText(job.record) };
      };

      if (yieldMs >= 0 && yieldMs < wallMs && sessionId) {
        let yieldTimer: ReturnType<typeof setTimeout> | undefined;
        const yielded = await Promise.race([
          exited.then(() => false, () => false),
          new Promise<boolean>((resolve) => {
            yieldTimer = setTimeout(() => resolve(true), yieldMs);
            yieldTimer.unref?.();
          }),
        ]);
        if (yieldTimer) clearTimeout(yieldTimer);
        if (yielded && proc.exitCode === null) return await handOff();
      }

      const exitCode = await exited;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      rethrowIfAborted(undefined, signal);

      const stdout = stdoutBuf.join("");
      const stderr = stderrBuf.join("");
      let output = stdout + (stderr ? `\nSTDERR: ${stderr}` : "");
      if (output.length > MAX_OUTPUT_BYTES) {
        output = output.slice(0, MAX_OUTPUT_BYTES) + `\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]`;
      }
      hooks.emit("tool:bash:execute", { command, exitCode, durationMs: Date.now() - startedAt });
      if (exitCode === 0) {
        return { success: true, output };
      }
      const meaning = exitCode === 1 && stderr.trim() === "" ? exitOneMeaning(command) : undefined;
      if (meaning) {
        const note = meaning === "no-match" ? "[exit 1: no match]" : "[exit 1: the inputs differ]";
        return { success: true, outcome: meaning, output: output.trim() ? `${output.replace(/\n$/, "")}\n${note}` : note };
      }
      // A wall, a memory ceiling and an external kill all end in SIGKILL; only the first two are
      // ours to explain, and saying "memory limit" for a 45-minute timeout would be a lie.
      if (wallHit) {
        const waited = wallMs < 60_000 ? `${Math.round(wallMs / 1000)} s` : `${Math.round(wallMs / 60_000)} min`;
        return {
          success: false,
          output,
          error:
            `Command timed out after ${waited} and was killed. Long commands: leave the command ` +
            "running as a background job (`background: true`), or pass a larger `timeout`.",
        };
      }
      if (proc.signalCode === "SIGKILL" || exitCode === 137) {
        const ceiling =
          scoped && limits.memoryMaxBytes > 0
            ? `: the command hit its memory limit (${memoryLabel(limits.memoryMaxBytes)})`
            : "";
        return {
          success: false,
          output,
          error: `Killed (SIGKILL)${ceiling}, or killed externally. Raise tools.bash.memoryMaxBytes in config.json to allow more.`,
        };
      }
      return {
        success: false,
        output,
        error: `Command failed with exit code ${exitCode}.`,
      };
    } catch (e) {
      rethrowIfAborted(e, signal);
      return { success: false, output: "", error: formatError(`Failed to execute "${command}"`, e) };
    }
  },
};
