/**
 * The cron guarantees the owner ran into on 2026-09-26/27, one test each:
 * writes that were lost, a weekly job killed at thirty minutes with six sub-agents mid-pass, a mail
 * check held up behind it, deliveries that never reached the conversation, and a job list that said
 * nothing about the last run.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CronScheduler, DEFAULT_FOLLOW_UP, wrapUpLeadMs } from "../../src/cron/scheduler.ts";
import {
  cleanupOrphanJobTemps,
  createJob,
  loadJobs,
  mutateJobs,
  parseJobTimeout,
  recoverInterruptedRuns,
  saveJobs,
  updateJob,
} from "../../src/cron/store.ts";
import type { CronDeliveryTarget } from "../../src/cron/types.ts";
import { createCronTool, type CronToolContext } from "../../src/tools/cron.ts";
import { cronCapabilityDeny, ToolRegistry } from "../../src/tools/registry.ts";
import { writeFileAtomically } from "../../src/utils/atomic-write.ts";
import { hooks } from "../../src/hooks/index.ts";
import { sessionLogOf } from "../../src/sessions/log-access.ts";
import { runRegistry } from "../../src/core/run-registry.ts";
import { MY_CLAW_DIR, type MyClawConfig } from "../../src/core/config.ts";
import type { MessageRouter, RouteResult } from "../../src/core/router.ts";
import type { SessionManager } from "../../src/sessions/manager.ts";
import type { ChannelAdapter, UnifiedMessage } from "../../src/channels/types.ts";
import type { Tool } from "../../src/tools/types.ts";

const CRON_DIR = join(MY_CLAW_DIR, "cron");

const owner: UnifiedMessage = {
  id: "m1", platform: "my-claw-app", userId: "neras", chatId: "neras", chatType: "dm",
  text: "", attachments: [], isForwarded: false, raw: null, threadId: "origin-thread",
};

function toolContext(over: Partial<CronToolContext> = {}): CronToolContext {
  return {
    models: () => ["fast-1"],
    defaultModel: () => "fast-1",
    workspaces: () => ["career"],
    skills: () => [],
    mcp: () => [],
    cronTools: () => ["bash", "conversation_search"],
    cronAgentSkills: () => "all",
    cronAgentMcp: () => "all",
    defaultTimeoutMs: () => undefined,
    ...over,
  };
}

/** A router whose runs end when the test says so. */
function controllableRouter(): {
  router: MessageRouter;
  started: string[];
  finish: (sessionId: string, text?: string) => void;
  stopped: string[];
} {
  const pending = new Map<string, (r: RouteResult) => void>();
  const started: string[] = [];
  const stopped: string[] = [];
  const router = {
    routeCron: (_m: UnifiedMessage, sessionId: string) =>
      new Promise<RouteResult>((resolve) => {
        started.push(sessionId);
        pending.set(sessionId, resolve);
      }),
    route: async () => ({ text: "" }),
    setApprovalHandler: () => {},
    stop: (sessionId: string) => {
      stopped.push(sessionId);
      pending.get(sessionId)?.({ text: "" });
      return "stopped";
    },
  } as unknown as MessageRouter;
  return {
    router,
    started,
    stopped,
    finish: (sessionId, text = "done") => pending.get(sessionId)?.({ text }),
  };
}

function sessions(): SessionManager {
  return {
    getOrCreateWithMeta: async (id: string) => ({ id, platform: "cron", chatType: "dm", messages: [] }),
    deleteSession: async () => {},
    listSessions: async () => [],
  } as unknown as SessionManager;
}

function config(over: Partial<MyClawConfig> = {}): MyClawConfig {
  return {
    whitelist: [], blacklist: [], channels: {}, llm: { models: [] }, agents: {},
    cron: { enabled: true }, workspaces: { career: "/tmp/career" }, ...over,
  } as MyClawConfig;
}

const sent: Array<{ chatId: string; text: string; threadId?: string }> = [];
const adapter: ChannelAdapter = {
  platform: "my-claw-app",
  start: async () => {},
  stop: async () => {},
  send: async (chatId, msg) => {
    sent.push({ chatId, text: msg.text, ...(msg.threadId ? { threadId: msg.threadId } : {}) });
  },
  onMessage: () => {},
};

function due<T extends { nextRunAt: string | null }>(job: T): T {
  job.nextRunAt = new Date(Date.now() - 1000).toISOString();
  return job;
}

async function until(check: () => boolean): Promise<void> {
  // Each await yields to the event loop, so the run under test advances between two checks. It is
  // the run's own progress that ends the wait, never a count of turns.
  while (!check()) await new Promise((r) => setImmediate(r));
}

beforeEach(async () => {
  hooks.clear();
  sent.length = 0;
  await mkdir(CRON_DIR, { recursive: true });
  await saveJobs([]);
});

afterEach(() => {
  runRegistry.clear();
});

describe("jobs.json writes are never lost", () => {
  test("twelve creates in one tool block keep twelve jobs", async () => {
    const tool = createCronTool({ tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler, toolContext());
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        tool.execute({ action: "create", name: `job ${i}`, prompt: "p", schedule: "every 1h", deliver: "local" }),
      ),
    );
    expect(results.every((r) => r.success)).toBe(true);
    // Each call used to load, change and write its own copy: all twelve answered OK and one survived.
    expect((await loadJobs()).map((j) => j.name).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `job ${i}`).sort());
  });

  test("a create and an update side by side both land", async () => {
    await saveJobs([createJob({ name: "old", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" })]);
    const [existing] = await loadJobs();
    const tool = createCronTool({ tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler, toolContext());
    await Promise.all([
      tool.execute({ action: "create", name: "new", prompt: "p", schedule: "every 1h", deliver: "local" }),
      tool.execute({ action: "update", job_id: existing!.id, name: "renamed" }),
    ]);
    expect((await loadJobs()).map((j) => j.name).sort()).toEqual(["new", "renamed"]);
  });

  test("a change that throws writes nothing, and the next writer still gets its turn", async () => {
    await expect(mutateJobs(() => {
      throw new Error("refused");
    })).rejects.toThrow("refused");
    await mutateJobs((jobs) => {
      jobs.push(createJob({ name: "after", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }));
    });
    expect((await loadJobs()).map((j) => j.name)).toEqual(["after"]);
  });

  test("the temporary files of a dead writer are removed, a live writer's are kept", async () => {
    let dead = 4_000_000;
    for (;;) {
      try {
        process.kill(dead, 0);
        dead--;
      } catch {
        break;
      }
    }
    await writeFile(join(CRON_DIR, `jobs.json.${dead}.abc123.tmp`), "{}");
    await writeFile(join(CRON_DIR, `jobs.json.${process.pid}.def456.tmp`), "{}");
    expect(await cleanupOrphanJobTemps()).toBe(1);
    const left = (await readdir(CRON_DIR)).filter((n) => n.endsWith(".tmp"));
    expect(left).toEqual([`jobs.json.${process.pid}.def456.tmp`]);
  });

  test("an atomic write that fails leaves no temporary behind", async () => {
    const dir = join(MY_CLAW_DIR, "atomic-fail");
    await mkdir(join(dir, "target"), { recursive: true });
    // Renaming a file over a directory fails: the write is refused, and must not leave its tmp.
    await expect(writeFileAtomically(join(dir, "target"), "x")).rejects.toThrow();
    expect((await readdir(dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});

describe("runs", () => {
  test("a job never runs twice at once: its next occurrence skips while it runs", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    scheduler.adapters.set("my-claw-app", adapter);
    await saveJobs([due(createJob({ name: "long", prompt: "p", schedule: "every 1m", origin: null, deliver: "local" }))]);

    const first = scheduler.tick();
    await until(() => ctl.started.length === 1);
    await mutateJobs((jobs) => {
      due(jobs[0]!);
    });
    expect(await scheduler.tick()).toBe(0);
    expect(ctl.started).toHaveLength(1);

    ctl.finish(ctl.started[0]!);
    expect(await first).toBe(1);
  });

  test("trigger refuses a job that is already running", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    await saveJobs([due(createJob({ name: "long", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }))]);
    const [job] = await loadJobs();
    const first = scheduler.tick();
    await until(() => ctl.started.length === 1);

    const tool = createCronTool(scheduler, toolContext());
    const result = await tool.execute({ action: "trigger", job_id: job!.id });
    expect(result.success).toBe(false);
    expect(result.output).toContain("already running");

    ctl.finish(ctl.started[0]!);
    await first;
  });

  test("a long job does not hold another one up", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    const research = due(createJob({ name: "research", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }));
    const mail = createJob({ name: "mail", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" });
    await saveJobs([research, mail]);

    const long = scheduler.tick();
    await until(() => ctl.started.length === 1);
    await mutateJobs((jobs) => {
      due(jobs.find((j) => j.name === "mail")!);
    });
    const mailTick = scheduler.tick();
    await until(() => ctl.started.length === 2);
    ctl.finish(ctl.started[1]!);
    // The mail check completed while the research is still running. It used to wait behind it.
    expect(await mailTick).toBe(1);
    expect((await loadJobs()).find((j) => j.name === "research")!.runningSince).toBeDefined();

    ctl.finish(ctl.started[0]!);
    await long;
  });

  test("two jobs of one workspace running together are each told about the other", async () => {
    const prompts: string[] = [];
    const ctl = controllableRouter();
    const route = ctl.router.routeCron.bind(ctl.router);
    ctl.router.routeCron = (m: UnifiedMessage, sessionId: string) => {
      prompts.push(m.text);
      return route(m, sessionId);
    };
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    const a = due(createJob({ name: "research", prompt: "p", schedule: "every 1h", origin: null, deliver: "local", workspace: "career" }));
    const b = createJob({ name: "mail", prompt: "p", schedule: "every 1h", origin: null, deliver: "local", workspace: "career" });
    await saveJobs([a, b]);
    const first = scheduler.tick();
    await until(() => ctl.started.length === 1);
    await mutateJobs((jobs) => {
      due(jobs.find((j) => j.name === "mail")!);
    });
    const second = scheduler.tick();
    await until(() => ctl.started.length === 2);
    expect(prompts[0]).not.toContain("Running in this workspace");
    expect(prompts[1]).toContain("Running in this workspace at the same time: research");
    ctl.finish(ctl.started[0]!);
    ctl.finish(ctl.started[1]!);
    await Promise.all([first, second]);
  });

  test("a pause typed while a run is going survives the run's end", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    await saveJobs([due(createJob({ name: "long", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }))]);
    const [job] = await loadJobs();
    const run = scheduler.tick();
    await until(() => ctl.started.length === 1);

    const tool = createCronTool(scheduler, toolContext());
    await tool.execute({ action: "pause", job_id: job!.id, reason: "on hold" });
    ctl.finish(ctl.started[0]!);
    await run;

    const after = (await loadJobs())[0]!;
    expect(after.enabled).toBe(false);
    expect(after.pausedReason).toBe("on hold");
    expect(after.lastStatus).toBe("ok");
  });

  test("the run leaves its start, duration, model and cost on the job", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({ model: "deepseek-v4.1-flash", costUsd: 0.12, costPartial: true }));
    await saveJobs([due(createJob({ name: "j", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }))]);
    const run = scheduler.tick();
    await until(() => ctl.started.length === 1);
    ctl.finish(ctl.started[0]!);
    await run;
    const after = (await loadJobs())[0]!;
    expect(after.lastStartedAt).toBeDefined();
    expect(after.lastDurationMs).toBeGreaterThanOrEqual(0);
    expect(after.lastModel).toBe("deepseek-v4.1-flash");
    expect(after.lastCostUsd).toBe(0.12);
    expect(after.lastCostPartial).toBe(true);
    expect(after.runningSince).toBeUndefined();
  });

  test("a run the server lost is reported at the next boot", async () => {
    const job = createJob({ name: "j", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" });
    job.runningSince = new Date(Date.now() - 5 * 60_000).toISOString();
    job.lastStatus = "ok";
    await saveJobs([job]);
    expect(await recoverInterruptedRuns()).toEqual([job.id]);
    const after = (await loadJobs())[0]!;
    expect(after.lastStatus).toBe("interrupted");
    expect(after.lastError).toContain("server stopped");
    expect(after.runningSince).toBeUndefined();
    expect(after.lastDurationMs).toBeGreaterThanOrEqual(5 * 60_000 - 1000);
  });
});

describe("the time limit", () => {
  test("the run and its sub-agents are told to wrap up before the wall, then stopped at it", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    const job = due(createJob({ name: "weekly", prompt: "p", schedule: "every 1h", origin: null, deliver: "local", timeoutMs: 400 }));
    await saveJobs([job]);

    const run = scheduler.tick();
    await until(() => ctl.started.length === 1);
    const sessionId = ctl.started[0]!;
    runRegistry.openMailbox(sessionId);
    runRegistry.openMailbox("subagent/child");
    runRegistry.openMailbox("subagent/grandchild");
    hooks.emit("subagent:spawn", { id: "subagent/child", displayName: "c", type: "research", mode: "run", parentSessionId: sessionId, action: "spawn" });
    hooks.emit("subagent:spawn", { id: "subagent/grandchild", displayName: "g", type: "research", mode: "run", parentSessionId: "subagent/child", action: "spawn" });

    await until(() => runRegistry.peekInjections(sessionId).length > 0);
    expect(runRegistry.peekInjections(sessionId)[0]!.text).toContain("time limit");
    expect(runRegistry.peekInjections("subagent/child")[0]!.text).toContain("answer now with what you have");
    expect(runRegistry.peekInjections("subagent/grandchild")).toHaveLength(1);
    expect(ctl.stopped).toHaveLength(0);

    await run;
    expect(ctl.stopped).toEqual([sessionId]);
    const after = (await loadJobs())[0]!;
    expect(after.lastStatus).toBe("interrupted");
    expect(after.lastError).toContain("the job's timeout");
  });

  test("the lead is a tenth of the limit, between one and ten minutes, never more than half", () => {
    expect(wrapUpLeadMs(30 * 60_000)).toBe(3 * 60_000);
    expect(wrapUpLeadMs(4 * 60 * 60_000)).toBe(10 * 60_000);
    expect(wrapUpLeadMs(5 * 60_000)).toBe(60_000);
    expect(wrapUpLeadMs(90_000)).toBe(45_000);
  });

  test("a job's own timeout parses, is capped, and clears back to the default", async () => {
    expect(parseJobTimeout("3h")).toBe(3 * 60 * 60_000);
    expect(parseJobTimeout("45m")).toBe(45 * 60_000);
    expect(() => parseJobTimeout("2d")).toThrow("capped");
    expect(() => parseJobTimeout("soon")).toThrow("Cannot parse");

    const tool = createCronTool({ tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler, toolContext());
    const created = await tool.execute({ action: "create", name: "w", prompt: "p", schedule: "0 18 * * 0", deliver: "local", timeout: "3h" });
    expect(created.output).toContain("timeout: 3 h (job)");
    const [job] = await loadJobs();
    const cleared = await tool.execute({ action: "update", job_id: job!.id, timeout: "none" });
    // No wall by default any more: a long run is announced, the owner stops it.
    expect(cleared.output).toContain("timeout: none");
    expect((await loadJobs())[0]!.timeoutMs).toBeUndefined();
  });
});

describe("a long run is announced, not stopped", () => {
  test("alerts at the alert time and again at every interval, and the run is never stopped", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config({ cron: { enabled: true, alertAfter: 40, alertEvery: 40 } }), () => ({}));
    const alerts: number[] = [];
    hooks.on("cron:job:long", ({ runningMs }) => { alerts.push(runningMs); });
    const prompts: string[] = [];
    const route = ctl.router.routeCron.bind(ctl.router);
    ctl.router.routeCron = (m: UnifiedMessage, id: string) => {
      prompts.push(m.text);
      return route(m, id);
    };
    await saveJobs([due(createJob({ name: "weekly", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }))]);
    const run = scheduler.tick();
    await until(() => alerts.length >= 2);
    expect(ctl.stopped).toEqual([]);
    expect(prompts[0]).not.toContain("Time limit");
    ctl.finish(ctl.started[0]!);
    expect(await run).toBe(1);
  });

  test("the alert says what the run is doing: its sub-agents at work, how deep, what it cost", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config({ cron: { enabled: true, alertAfter: 60, alertEvery: 10_000 } }), () => ({ costUsd: 1.8 }));
    const alerts: Array<{ working: number; depth: number; costUsd?: number }> = [];
    const onLong = ({ working, depth, costUsd }: { working: number; depth: number; costUsd?: number }): void => { alerts.push({ working, depth, ...(costUsd !== undefined ? { costUsd } : {}) }); };
    hooks.on("cron:job:long", onLong);
    try {
      await saveJobs([due(createJob({ name: "weekly", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }))]);
      const run = scheduler.tick();
      await until(() => ctl.started.length === 1);
      const root = ctl.started[0]!;
      // Two volets, and a browser task under one of them.
      for (const [id, parent] of [["subagent/a", root], ["subagent/b", root], ["subagent/a-browser", "subagent/a"]] as const) {
        hooks.emit("subagent:spawn", { id, displayName: id, type: "general", mode: "run", parentSessionId: parent, action: "spawn" });
      }
      await until(() => alerts.length >= 1);
      expect(alerts[0]).toEqual({ working: 3, depth: 2, costUsd: 1.8 });
      ctl.finish(root);
      await run;
    } finally {
      hooks.off("cron:job:long", onLong);
    }
  });

  test("a run stopped from the app is interrupted, not a failure", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    await saveJobs([due(createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin: null, deliver: "local" }))]);
    const run = scheduler.tick();
    await until(() => ctl.started.length === 1);
    const root = ctl.started[0]!;
    // What the run leaves behind when its Stop reaches it, as the bridge writes it.
    const log = await sessionLogOf(root);
    log.append({ type: "user", prompt: true, text: "p" });
    log.append({ type: "run_start", prompt: false });
    log.append({ type: "run_end", prompt: false, reason: "aborted" });
    await log.flush();
    ctl.finish(root, "");
    await run;
    const after = (await loadJobs())[0]!;
    // It used to read "error: Agent returned empty response".
    expect(after.lastStatus).toBe("interrupted");
    expect(after.lastError).toContain("Stopped before it finished");
  });

  test("a job's own alert time is set, shown, and cleared back", async () => {
    const tool = createCronTool({ tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler, toolContext({ defaultAlertAfterMs: () => 60 * 60_000 }));
    const created = await tool.execute({ action: "create", name: "w", prompt: "p", schedule: "0 18 * * 0", deliver: "local", alert: "3h" });
    expect(created.output).toContain("alert: 3 h (job)");
    expect(created.output).toContain("timeout: none");
    const [job] = await loadJobs();
    expect(job!.alertAfterMs).toBe(3 * 60 * 60_000);
    const cleared = await tool.execute({ action: "update", job_id: job!.id, alert: "inherit" });
    expect(cleared.output).toContain("alert: 1 h |");
    expect((await loadJobs())[0]!.alertAfterMs).toBeUndefined();
  });
});

describe("follow-up: the conversation handles the report", () => {
  // Without it a report is a note the model never reads: the career jobs found offers and nobody
  // acted on them until the owner said so (2026-10-04). With it the report is the conversation's
  // next turn, so its agent runs on it -- or takes it in at the end of a run already going.
  const origin = { platform: "my-claw-app" as const, chatId: "neras", threadId: "t1" };

  function harness() {
    const order: string[] = [];
    const turns: Array<{ target: CronDeliveryTarget; text: string }> = [];
    const frames: Array<{ text?: string; attachments?: unknown[]; cron?: { job: string; cadence: string; runId?: string } }> = [];
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    scheduler.adapters.set("my-claw-app", {
      ...adapter,
      send: async (_chat: string, message: { text?: string; attachments?: unknown[]; cron?: { job: string; cadence: string; runId?: string } }) => {
        order.push("frame");
        frames.push(message);
      },
    } as ChannelAdapter);
    scheduler.journal = async () => {
      order.push("journal");
    };
    return { order, turns, frames, ctl, scheduler };
  }

  async function runOnce(h: ReturnType<typeof harness>, job: ReturnType<typeof createJob>, text = "3 nouvelles offres") {
    await saveJobs([due(job)]);
    const run = h.scheduler.tick();
    await until(() => h.ctl.started.length === 1);
    h.ctl.finish(h.ctl.started[0]!, text);
    await run;
  }

  test("the report becomes the conversation's turn, with the job's instruction, and nothing else is written", async () => {
    const h = harness();
    h.scheduler.handOver = async (target, text) => {
      h.order.push("turn");
      h.turns.push({ target, text });
      return true;
    };
    await runOnce(h, createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin, deliver: "origin", followUp: true, followUpPrompt: "Mets à jour le workspace." }));
    expect(h.order).toEqual(["turn"]);
    expect(h.turns[0]!.target.threadId).toBe("t1");
    expect(h.turns[0]!.text).toStartWith("[Cron: veille]");
    expect(h.turns[0]!.text).toContain("3 nouvelles offres");
    expect(h.turns[0]!.text).toContain("Mets à jour le workspace.");
  });

  test("with no instruction of its own, the turn says what to do with the report", async () => {
    const h = harness();
    h.scheduler.handOver = async (target, text) => {
      h.turns.push({ target, text });
      return true;
    };
    await runOnce(h, createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin, deliver: "origin", followUp: true }));
    expect(h.turns[0]!.text).toContain(DEFAULT_FOLLOW_UP);
  });

  test("a job without the option keeps the note, and opens no run", async () => {
    const h = harness();
    h.scheduler.handOver = async (target, text) => {
      h.turns.push({ target, text });
      return true;
    };
    const report = "## Results\n\n- **Ready**\n- [Details](https://example.com)";
    const journaled: string[] = [];
    h.scheduler.journal = async (_target, text) => {
      h.order.push("journal");
      journaled.push(text);
    };
    await runOnce(h, createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin, deliver: "origin" }), report);
    expect(h.turns).toEqual([]);
    expect(h.order).toEqual(["journal", "frame"]);
    expect(journaled).toEqual([`[Cron: veille]\n\n${report}`]);
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]).toMatchObject({ text: journaled[0], attachments: undefined });
    expect(h.frames[0]).not.toHaveProperty("command");
    // The frame says what the log entry says: a delivery, not a message the owner typed, and the
    // run it came from, so the card can open it (owner, 2026-11-17).
    expect(h.frames[0]!.cron).toEqual({ job: "veille", cadence: "every 1h", runId: h.ctl.started[0]!.replace(/^(\w+)\//, "cron-").replace(/\//, "-") });
  });

  test("a turn the channel refuses falls back to the note: the report is never lost", async () => {
    const h = harness();
    h.scheduler.handOver = async () => false;
    await runOnce(h, createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin, deliver: "origin", followUp: true }));
    expect(h.order).toEqual(["journal", "frame"]);
  });

  test("a [SILENT] run hands nothing over", async () => {
    const h = harness();
    h.scheduler.handOver = async (target, text) => {
      h.turns.push({ target, text });
      return true;
    };
    await runOnce(h, createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin, deliver: "origin", followUp: true }), "[SILENT] rien");
    expect(h.turns).toEqual([]);
    expect(h.order).toEqual([]);
  });

  test("a local job has no conversation to hand over to", async () => {
    const h = harness();
    h.scheduler.handOver = async (target, text) => {
      h.turns.push({ target, text });
      return true;
    };
    await runOnce(h, createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin: null, deliver: "local", followUp: true }));
    expect(h.turns).toEqual([]);
  });

  test("the cron tool sets it, rewords it, clears it, and list says which instruction applies", async () => {
    const tool = createCronTool({ tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler, toolContext());
    const created = await tool.execute({ action: "create", name: "veille", prompt: "p", schedule: "every 1h", deliver: "local", follow_up: true });
    expect(created.output).toContain("follow-up: on (default instruction)");
    const [job] = await loadJobs();
    expect(job!.followUp).toBe(true);
    const worded = await tool.execute({ action: "update", job_id: job!.id, follow_up_prompt: "Mets à jour le workspace." });
    expect(worded.output).toContain("follow-up: on -- Mets à jour le workspace.");
    const untouched = await tool.execute({ action: "update", job_id: job!.id, name: "veille 2" });
    expect(untouched.output).toContain("follow-up: on -- Mets à jour le workspace.");
    const off = await tool.execute({ action: "update", job_id: job!.id, follow_up: false, follow_up_prompt: "" });
    expect(off.output).toContain("follow-up: off");
    expect("followUp" in (await loadJobs())[0]!).toBe(false);
    expect("followUpPrompt" in (await loadJobs())[0]!).toBe(false);
  });

  test("the option is stored only when on, and an update can set, reword and clear it", () => {
    expect("followUp" in createJob({ prompt: "p", schedule: "every 1h", origin, deliver: "origin" })).toBe(false);
    const jobs = [createJob({ prompt: "p", schedule: "every 1h", origin, deliver: "origin" })];
    const id = jobs[0]!.id;
    updateJob(jobs, id, { followUp: true, followUpPrompt: "  Traite.  " });
    expect(jobs[0]!.followUp).toBe(true);
    expect(jobs[0]!.followUpPrompt).toBe("Traite.");
    updateJob(jobs, id, { followUpPrompt: "" });
    expect(jobs[0]!.followUpPrompt).toBeUndefined();
    updateJob(jobs, id, { followUp: false });
    expect("followUp" in jobs[0]!).toBe(false);
    updateJob(jobs, id, { name: "x" });
    expect("followUp" in jobs[0]!).toBe(false);
  });

  test("the turn carries the job it came from, and the way to stay quiet", async () => {
    const h = harness();
    const origins: unknown[] = [];
    h.scheduler.handOver = async (target, text, origin) => {
      h.turns.push({ target, text });
      origins.push(origin);
      return true;
    };
    await runOnce(h, createJob({ name: "veille", prompt: "p", schedule: "every 1h", origin, deliver: "origin", followUp: true }));
    const runId = h.ctl.started[0]!.replace(/^(\w+)\//, "cron-").replace(/\//, "-");
    expect(origins).toEqual([{ job: "veille", cadence: "every 1h", runId }]);
    expect(h.turns[0]!.text).toContain("[SILENT]");
  });
});

describe("delivery", () => {
  test("a delivered result is written into the conversation before the frame goes out", async () => {
    const order: string[] = [];
    const journal: Array<{ target: CronDeliveryTarget; text: string }> = [];
    const offline: ChannelAdapter = { ...adapter, send: async () => { order.push("frame"); } };
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    scheduler.adapters.set("my-claw-app", offline);
    scheduler.journal = async (target, text) => {
      order.push("journal");
      journal.push({ target, text });
    };
    await saveJobs([due(createJob({ name: "mail", prompt: "p", schedule: "every 1h", origin: { platform: "my-claw-app", chatId: "neras", threadId: "t1" }, deliver: "origin" }))]);
    const run = scheduler.tick();
    await until(() => ctl.started.length === 1);
    ctl.finish(ctl.started[0]!, "Courrier : 1 nouveau");
    await run;
    expect(order).toEqual(["journal", "frame"]);
    expect(journal[0]!.target.threadId).toBe("t1");
    expect(journal[0]!.text).toContain("[Cron: mail]");
    expect(journal[0]!.text).toContain("Courrier : 1 nouveau");
  });

  test("deliver thread:<title> resolves to the owner's conversation of that name", async () => {
    const asked: Array<{ owner: string; title: string; workspace?: string }> = [];
    const tool = createCronTool(
      { tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler,
      toolContext({
        ensureThread: async (o, title, workspace) => {
          asked.push({ owner: o, title, ...(workspace ? { workspace } : {}) });
          return "thread-crons";
        },
      }),
    );
    const result = await tool.execute({
      action: "create", name: "mail", prompt: "p", schedule: "every 1h",
      deliver: "thread:Crons career", workspace: "career", __message: owner,
    });
    expect(result.success).toBe(true);
    expect(asked).toEqual([{ owner: "neras", title: "Crons career", workspace: "career" }]);
    expect((await loadJobs())[0]!.deliver).toEqual({ platform: "my-claw-app", chatId: "neras", threadId: "thread-crons" });
    expect(result.output).toContain("deliver: my-claw-app:neras:thread-crons");
  });
});

describe("what create and list show", () => {
  let tool: Tool;
  beforeEach(() => {
    tool = createCronTool({ tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler, toolContext());
  });

  test("create answers with every setting the run will use", async () => {
    const result = await tool.execute({
      action: "create", name: "veille", prompt: "p", schedule: "0 7 * * 1-5", deliver: "local",
      model: "tag:Cheap", workspace: "career", skills: "career-routine", browser: false,
    });
    for (const expected of ["model: tag:Cheap", "workspace: career", "deliver: local", "skills: career-routine", "browser: off", "conversations: off", "last run: never", "next:"]) {
      expect(result.output).toContain(expected);
    }
  });

  test("list shows the last run: when, status, duration, model, cost, and why it failed", async () => {
    const job = createJob({ name: "weekly", prompt: "p", schedule: "0 18 * * 0", origin: null, deliver: "local" });
    Object.assign(job, {
      lastStartedAt: "2026-09-27T16:00:20.000Z",
      lastRunAt: "2026-09-27T16:30:42.000Z",
      lastStatus: "interrupted",
      lastError: "Timed out after 30 min (cron.timeoutMs)",
      lastDurationMs: 30 * 60_000,
      lastModel: "deepseek-v4.1-flash",
      lastCostUsd: 0.4,
    });
    await saveJobs([job]);
    const out = (await tool.execute({ action: "list" })).output;
    expect(out).toContain("last run:");
    expect(out).toContain("interrupted · 30 min · deepseek-v4.1-flash · $0.40 -- Timed out after 30 min");
  });
});

describe("conversation_search is a switch a job turns on", () => {
  test("in the cron baseline, withheld unless the job asks for it", () => {
    const registry = new ToolRegistry();
    for (const name of ["bash", "conversation_search", "memory", "cron"]) {
      registry.register({ name, description: "", parameters: {}, execute: async () => ({ success: true, output: "" }) });
    }
    const names = registry.getForAgent("cron").map((t) => t.name);
    expect(names).toContain("conversation_search");
    expect(names).not.toContain("memory");
    expect(names).not.toContain("cron");

    expect(cronCapabilityDeny(undefined)).toContain("conversation_search");
    expect(cronCapabilityDeny({ conversations: true })).not.toContain("conversation_search");
    expect(cronCapabilityDeny(undefined, ["bash", "conversation_search"])).not.toContain("conversation_search");
  });

  test("the tool turns it on and off, and says so", async () => {
    const tool = createCronTool({ tick: async () => 0, runningOf: () => undefined } as unknown as CronScheduler, toolContext());
    const created = await tool.execute({ action: "create", name: "relances", prompt: "p", schedule: "every 1h", deliver: "local", conversations: true });
    expect(created.output).toContain("conversations: on");
    const [job] = await loadJobs();
    expect(job!.conversations).toBe(true);
    const off = await tool.execute({ action: "update", job_id: job!.id, conversations: false });
    expect(off.output).toContain("conversations: off");
    expect((await loadJobs())[0]!.conversations).toBeUndefined();
  });
});

describe("changing a job's schedule kind", () => {
  test("a one-shot turned recurring runs twice, through the tool that changed it", async () => {
    const ctl = controllableRouter();
    const scheduler = new CronScheduler(ctl.router, sessions(), config(), () => ({}));
    const tool = createCronTool(scheduler, toolContext());
    const job = due(createJob({
      name: "once", prompt: "p", schedule: "30m",
      origin: { platform: "my-claw-app", chatId: "neras", threadId: "t1" }, deliver: "local",
    }));
    await saveJobs([job]);
    const first = scheduler.tick();
    await until(() => ctl.started.length === 1);
    ctl.finish(ctl.started[0]!, "[SILENT] rien");
    await first;
    const done = (await loadJobs())[0]!;
    expect(done.state).toBe("completed");
    expect(done.repeat).toBe(1);
    expect(done.completedRuns).toBe(1);

    const updated = await tool.execute({ action: "update", job_id: done.id, schedule: "every 1h" });
    expect(updated.success).toBe(true);
    const recurring = (await loadJobs())[0]!;
    expect(recurring.repeat).toBeNull();
    expect(recurring.completedRuns).toBe(0);
    expect(recurring.state).toBe("scheduled");
    expect(recurring.enabled).toBe(true);

    // Its next occurrence comes due: it must run, and stay scheduled after it.
    await mutateJobs((jobs) => { jobs[0]!.nextRunAt = new Date(Date.now() - 1000).toISOString(); });
    const second = scheduler.tick();
    await until(() => ctl.started.length === 2);
    ctl.finish(ctl.started[1]!, "[SILENT] rien");
    await second;
    const after = (await loadJobs())[0]!;
    expect(after.completedRuns).toBe(1);
    expect(after.state).toBe("scheduled");
    expect(after.enabled).toBe(true);
  });
});
