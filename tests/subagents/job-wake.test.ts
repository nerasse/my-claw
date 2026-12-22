/**
 * The end of a background job goes back to the sub-agent that started it -- docs/jobs.md.
 *
 * Seen twice on 2026-12-21: a child ended its turn to wait for the job's `<job>` notice, the job
 * finished, and nothing ever ran the child again (the sink looked for an owner conversation and
 * dropped the notice). The wake is a normal `send`; its answer comes back to the conversation.
 */

import { test } from "bun:test";
import assert from "node:assert/strict";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { createSpawnTool } from "../../src/tools/spawn.ts";
import { SubAgentRunner, type SubAgentReturn } from "../../src/subagents/runner.ts";
import { SubAgentRegistry } from "../../src/subagents/registry.ts";
import { wakeSubAgentForJob } from "../../src/subagents/job-wake.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { SkillRegistry } from "../../src/skills/registry.ts";
import { VoiceManager, SttPipeline } from "../../src/voice/index.ts";
import { deleteSession } from "../../src/sessions/store.ts";
import { sessionLogOf } from "../../src/sessions/log-access.ts";
import type { MyClawConfig } from "../../src/core/config.ts";
import type { JobRecord } from "../../src/core/jobs.ts";
import type { UnifiedMessage } from "../../src/channels/types.ts";
import type { AgentInfo } from "../../src/agents/types.ts";

const config: MyClawConfig = {
  whitelist: ["owner"],
  blacklist: [],
  channels: {},
  llm: { provider: "x", baseUrl: "https://example.com", model: "base-model" },
  agents: {},
  memory: { enabled: false },
};

const voiceManager = new VoiceManager(config);
const sttPipeline = new SttPipeline(voiceManager);
const PARENT = "my-claw-app/thread/owner/main";

function parentMessage(): UnifiedMessage {
  return {
    id: "m1",
    platform: "my-claw-app",
    userId: "owner",
    chatId: "owner",
    chatType: "dm",
    text: "go",
    attachments: [],
    isForwarded: false,
    raw: {},
    threadId: "main",
  };
}

const catalog = (): AgentInfo[] => [
  { name: "research", description: "reads and reports", base: "research", source: "built-in", path: "research.md" },
];

function jobRecord(sessionId: string): JobRecord {
  return {
    id: "job-0a1b2c3d",
    sessionId,
    tool: "bash",
    label: "cargo build",
    startedAt: Date.now() - 60_000,
    lastOutputAt: Date.now(),
    status: "done",
    exitCode: 0,
    outputPath: "/tmp/job.log",
    chars: 100,
  };
}

test("the end of a job wakes the sub-agent that started it, and its answer comes back as a return", async () => {
  const registry = new SubAgentRegistry();
  const runner = new SubAgentRunner(config, new ToolRegistry(), new SkillRegistry(), voiceManager, sttPipeline);
  const notices: SubAgentReturn[] = [];
  const waiters: Array<() => void> = [];
  const untilCount = (n: number): Promise<SubAgentReturn> =>
    new Promise((resolve) => {
      const check = (): boolean => {
        if (notices.length < n) return false;
        resolve(notices[n - 1]!);
        return true;
      };
      if (check()) return;
      const attempt = (): void => {
        if (!check()) waiters.push(attempt);
      };
      waiters.push(attempt);
    });
  runner.setReturnSink({
    deliver: async (notice) => {
      notices.push(notice);
      for (const waiter of waiters.splice(0)) waiter();
    },
  });
  const spawn = createSpawnTool(runner, registry, () => [], catalog);
  let calls = 0;
  const mock = mockFetch(async () => {
    calls += 1;
    const text = calls === 1 ? "first report" : "handled the job";
    return new Response(
      JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ) as never;
  });
  let id: string | undefined;
  try {
    const out = await spawn.execute({
      name: "eyes",
      type: "research",
      mode: "session",
      task: "look",
      __message: parentMessage(),
      __sessionId: PARENT,
    });
    assert.equal(out.success, true);
    id = /\[sub-agent id: (subagent\/[^\]]+)\]/.exec(out.output)?.[1];
    assert.ok(id, `no id in the launch output: ${out.output}`);
    await untilCount(1);
    assert.equal(calls, 1);

    // The child ended its turn to wait for the notice; the job it started now ends.
    const woken = await wakeSubAgentForJob(jobRecord(id), "build ok", { runner, registry });
    assert.equal(woken, true);
    const returned = await untilCount(2);
    assert.equal(returned.parentSessionId, PARENT);
    assert.equal(returned.subagentId, id);
    assert.equal(returned.status, "complete");
    assert.equal(returned.text, "handled the job");
    assert.equal(calls, 2);

    // The notice is a user turn of the child's own log: it read the job before answering.
    const log = await sessionLogOf(id);
    const entries = await log.all();
    assert.ok(entries.some((entry) => entry.type === "user" && entry.text.includes('<job id="job-0a1b2c3d"')));
  } finally {
    mock.restore();
    if (id) await deleteSession(id);
  }
});

test("a job owned by a conversation is not a sub-agent wake", async () => {
  const runner = new SubAgentRunner(config, new ToolRegistry(), new SkillRegistry(), voiceManager, sttPipeline);
  const woken = await wakeSubAgentForJob(jobRecord(PARENT), "ok", { runner, registry: new SubAgentRegistry() });
  assert.equal(woken, false);
});
