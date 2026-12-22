/**
 * A cron follow-up is a machine's turn, not the owner's: the thread draws the delivery card live
 * and on reload, and the run it opens carries `from` so notifications know the turn was not typed
 * (docs/cron.md, docs/notifications.md).
 */

import { expect, test } from "bun:test";
import { MyClawAppAdapter } from "../../../src/channels/my-claw-app/adapter.ts";
import type { MyClawAppChannelConfig } from "../../../src/core/config.ts";
import type { UnifiedMessage } from "../../../src/channels/types.ts";

function createConfig(): MyClawAppChannelConfig {
  return {
    port: 0,
    devices: { "test-device": { token: "test-secret", name: "test phone" } },
    streaming: { enabled: true, minChars: 1 },
  };
}

test("a cron follow-up goes out as its delivery card, and the run knows where it came from", async () => {
  const adapter = new MyClawAppAdapter(createConfig(), {} as never);
  const frames: Array<Record<string, unknown>> = [];
  (adapter as unknown as { broadcast: (owner: string, frame: Record<string, unknown>) => void }).broadcast = (_owner, frame) => {
    frames.push(frame);
  };
  let handled!: () => void;
  const handledOnce = new Promise<void>((resolve) => {
    handled = resolve;
  });
  let turn: UnifiedMessage | undefined;
  adapter.onMessage(async (msg) => {
    turn = msg;
    handled();
  });

  const ok = await adapter.deliverOwnerTurn("neras", "t-9", "[Cron: veille]\n\nreport\n\n---\nAct.", {
    job: "veille",
    cadence: "every 1h",
    runId: "cron-0123456789ab-1790658020173",
  });
  await handledOnce;

  expect(ok).toBe(true);
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({
    type: "chat.cron.delivery",
    threadId: "t-9",
    job: "veille",
    cadence: "every 1h",
    runId: "cron-0123456789ab-1790658020173",
    attachments: [],
  });
  expect(frames[0]!.id).toBe(turn!.id);
  expect(turn?.from).toEqual({
    label: "veille",
    kind: "cron",
    cadence: "every 1h",
    runId: "cron-0123456789ab-1790658020173",
  });
});

test("a hand-back with no origin keeps the plain owner-turn frame", async () => {
  const adapter = new MyClawAppAdapter(createConfig(), {} as never);
  const frames: Array<Record<string, unknown>> = [];
  (adapter as unknown as { broadcast: (owner: string, frame: Record<string, unknown>) => void }).broadcast = (_owner, frame) => {
    frames.push(frame);
  };
  let handled!: () => void;
  const handledOnce = new Promise<void>((resolve) => {
    handled = resolve;
  });
  let turn: UnifiedMessage | undefined;
  adapter.onMessage(async (msg) => {
    turn = msg;
    handled();
  });
  await adapter.deliverOwnerTurn("neras", "t-9", "Result handed back from sub-agent researcher: done.");
  await handledOnce;
  expect(frames[0]!.type).toBe("chat.user");
  expect(turn?.from).toBeUndefined();
});
