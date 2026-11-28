/**
 * A tool that hands the model a picture is a turn like any other, and the run must not die on it.
 *
 * The case that started this: `mistral_vibe/zai-glm-5-3` is text-only, a `read` of a PNG at the
 * sixty-eighth tool call pushed an image part into the next request, and Mistral refused the whole
 * call with HTTP 400 "Image input is not enabled for this model". Seventeen minutes of work, gone
 * on a screenshot. The run now moves to `llm.visionFallback` when one is configured (the images
 * are then attached to the model that can read them), and degrades to a text-only turn with a line
 * saying what was left out when there is nowhere to move to.
 */

import { test, beforeEach, afterEach } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { setupSessionLog, writeLegacySessionFile } from "../helpers/session-log.ts";
import { AgentBridge } from "../../src/agent/bridge.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { SkillRegistry } from "../../src/skills/registry.ts";
import { runRegistry } from "../../src/core/run-registry.ts";
import type { MyClawConfig } from "../../src/core/config.ts";
import type { UnifiedMessage } from "../../src/channels/types.ts";
import { deleteSession, type LegacySessionData } from "../../src/sessions/store.ts";
import type { SessionLog } from "../../src/sessions/log.ts";

const SESSION_ID = "my-claw-app/thread/owner-1/t-tool-vision";

// A 1x1 png, small enough that the resizer passes it through untouched.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

type Body = { model: string; messages: Array<{ role: string; content: unknown }> };

function blindConfig(fallback: boolean): MyClawConfig {
  return {
    whitelist: ["u1"],
    blacklist: [],
    channels: {},
    llm: {
      providers: { main: { baseUrl: "https://example.com" } },
      defaultProvider: "main",
      defaultModel: "blind-model",
      models: [
        { id: "blind-model", label: "Blind", provider: "main", vision: false },
        { id: "seeing-model", label: "Seeing", provider: "main", vision: true },
      ],
      ...(fallback ? { visionFallback: "seeing-model" } : {}),
    },
    agents: {},
    memory: { enabled: false },
  };
}

function sessionMeta(): LegacySessionData {
  const now = new Date().toISOString();
  return { id: SESSION_ID, platform: "my-claw-app", chatType: "dm", createdAt: now, lastActiveAt: now, messages: [] };
}

function msg(text: string): UnifiedMessage {
  return { id: "m1", platform: "my-claw-app", userId: "u1", chatId: "c1", chatType: "dm", text, attachments: [], isForwarded: false, raw: {} };
}

function toolCall(id: string, name: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: "", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  ) as never;
}

function answer(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  ) as never;
}

let log: SessionLog;
let cleanupLog: () => void;

beforeEach(async () => {
  await deleteSession(SESSION_ID);
  await writeLegacySessionFile(SESSION_ID, sessionMeta());
  const setup = await setupSessionLog(SESSION_ID);
  log = setup.log;
  cleanupLog = setup.cleanup;
});

afterEach(() => {
  cleanupLog();
  runRegistry.clear();
});

async function runWithImageTool(config: MyClawConfig): Promise<{ bodies: Body[]; output: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tool-vision-"));
  const path = join(dir, "shot.png");
  await writeFile(path, PNG);

  const registry = new ToolRegistry();
  registry.register({
    name: "shot",
    description: "returns a picture",
    parameters: {},
    async execute() {
      return {
        success: true,
        output: `Image read successfully: ${path} (image/png, 1 KB). The image itself follows this result and is now in your context.`,
        attachments: [{ type: "image" as const, path, mimeType: "image/png" }],
        keepFromReply: true,
      };
    },
  });

  const bridge = new AgentBridge(config, registry, new SkillRegistry());
  const { signal, end } = runRegistry.startRoot(SESSION_ID);
  const bodies: Body[] = [];
  let call = 0;
  const mock = mockFetch(async (_u, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as Body);
    return call++ === 0 ? toolCall("tc1", "shot") : answer("done");
  });
  try {
    const output = await bridge.handleMessage(msg("look at the screenshot"), sessionMeta(), signal);
    return { bodies, output };
  } finally {
    mock.restore();
    end();
    runRegistry.clear();
  }
}

function imageCount(body: Body): number {
  return body.messages.reduce((count, message) => {
    return count + (Array.isArray(message.content) ? message.content.filter((part) => (part as { type?: string }).type === "image_url").length : 0);
  }, 0);
}

function textOf(body: Body): string {
  return body.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content) }]))
    .filter((part) => (part as { type?: string }).type === "text")
    .map((part) => (part as { text: string }).text)
    .join("\n");
}

test("a tool image on a text-only model is not sent, and the turn says so", async () => {
  const { bodies, output } = await runWithImageTool(blindConfig(false));

  assert.equal(output, "done");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1]!.model, "blind-model");
  assert.equal(imageCount(bodies[1]!), 0);
  assert.match(textOf(bodies[1]!), /image not attached/);
  assert.match(textOf(bodies[1]!), /Image read successfully/);
});

test("a tool image moves the run onto the vision fallback, which receives it", async () => {
  const { bodies, output } = await runWithImageTool(blindConfig(true));

  assert.equal(output, "done");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]!.model, "blind-model");
  assert.equal(bodies[1]!.model, "seeing-model");
  assert.equal(imageCount(bodies[1]!), 1);
});

test("the tool entry keeps the image for a later vision run", async () => {
  await runWithImageTool(blindConfig(false));
  await log.flush();

  const tool = (await log.all()).find((entry) => entry.type === "tool" && entry.callId === "tc1");
  assert.ok(tool && tool.type === "tool");
  assert.equal(tool.attachments?.length, 1);
});
