import { describe, expect, test } from "bun:test";
import { MyClawAppAdapter } from "../../../src/channels/my-claw-app/adapter.ts";
import type { MyClawAppChannelConfig } from "../../../src/core/config.ts";
import {
  currentRunId,
  setRunBubbles,
  takeRunBubbles,
  withRunContext,
} from "../../../src/utils/run-context.ts";

/**
 * One inbound turn, one run context (adapter `dispatchTurn`, utils/run-context.ts
 * `withNewRunContext`).
 *
 * A turn the server delivers itself -- a sub-agent's answer handed back to the conversation that
 * launched it, a job's report -- is dispatched from inside the flow of the run that produced it.
 * AsyncLocalStorage used to hand that run's context to the delivered turn, and the bubble sink the
 * delivered turn registered overwrote the entry the run in flight was reading
 * (docs/bubble-identity.md): every phase the run recorded after that minted a second id, and the
 * app, which holds the streamed bubble under the first one, drew the same answer twice -- the
 * end-of-run messages doubled while the log held them once (owner, 2026-12-05, thread d692c883).
 */

const DEVICE = "ingress-device";
const TOKEN = "ingress-secret";

function createConfig(): MyClawAppChannelConfig {
  return {
    port: 0,
    devices: { [DEVICE]: { token: TOKEN, name: "test phone" } },
    streaming: { enabled: true, minChars: 1 },
  };
}

/** The parent's sink, holding the ids of the bubbles its run has painted and not yet recorded. */
function sinkOf(ids: string[]) {
  let held = ids;
  return {
    take: () => {
      const out = held;
      held = [];
      return out;
    },
    errorBubble: () => undefined,
  };
}

describe("a turn delivered by the server", () => {
  test("is a run of its own even when dispatched from inside another run", async () => {
    const adapter = new MyClawAppAdapter(createConfig(), {} as never);
    let handled!: () => void;
    const handledOnce = new Promise<void>((resolve) => {
      handled = resolve;
    });
    const seen: Array<string | undefined> = [];
    // The entry point's contract, unchanged: reuse the context that is active when it runs.
    adapter.onMessage(async () => {
      await withRunContext({ platform: "my-claw-app" }, async () => {
        seen.push(currentRunId());
        handled();
      });
    });

    const delivered = await withRunContext({ platform: "my-claw-app" }, async () => {
      const parentId = currentRunId();
      const ok = await adapter.deliverSubAgentReturn(
        "neras",
        "d692c883-bdcd-465c-bcdc-9a86e7bf22f2",
        "Result handed back from sub-agent researcher: the flight is confirmed.",
        "researcher: the flight is confirmed.",
        { sessionId: "subagent/run-892a7c18", label: "researcher", kind: "send", status: "complete" },
        [],
      );
      expect(ok).toBe(true);
      return { parentId };
    });
    await handledOnce;

    expect(seen[0]).toMatch(/^[0-9a-f]{8}$/);
    expect(seen[0]).not.toBe(delivered.parentId);
  });

  test("never takes over the delivering run's bubble sink", async () => {
    const adapter = new MyClawAppAdapter(createConfig(), {} as never);
    const session = "my-claw-app/thread/neras/d692c883-bdcd-465c-bcdc-9a86e7bf22f2";
    let handled!: () => void;
    const handledOnce = new Promise<void>((resolve) => {
      handled = resolve;
    });
    // The entry point registers, for every turn it handles, the sink reading that turn's streamer.
    // A parked delivered turn's streamer never paints, so its sink always answers empty -- exactly
    // the hand-off that used to cost the run in flight its own bubbles.
    adapter.onMessage(async (msg) => {
      await withRunContext({ platform: "my-claw-app" }, async () => {
        setRunBubbles(session, sinkOf([]));
        handled();
      });
    });

    // The run in flight, as the channel sees it: its own sink, holding one painted bubble.
    await withRunContext({ platform: "my-claw-app" }, async () => {
      setRunBubbles(session, sinkOf(["bubble-1"]));
      const parentId = currentRunId();

      // A child of the run hands its answer back, from inside the run's own context.
      await adapter.deliverSubAgentReturn(
        "neras",
        "d692c883-bdcd-465c-bcdc-9a86e7bf22f2",
        "Result handed back from sub-agent researcher: the flight is confirmed.",
        "researcher: the flight is confirmed.",
        { sessionId: "subagent/run-892a7c18", label: "researcher", kind: "send", status: "complete" },
        [],
      );
      await handledOnce;

      // The run's recorder still finds its own bubbles. Before the fix, the delivered turn's
      // empty sink had overwritten the entry and this take came back empty-handed: every phase
      // after it minted a second id, and the answer drew twice.
      expect(currentRunId()).toBe(parentId);
      expect(takeRunBubbles(session)).toEqual(["bubble-1"]);
    });
  });
});
