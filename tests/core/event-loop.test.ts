import { test, expect } from "bun:test";
import { EventLoopWatchdog } from "../../src/core/event-loop.ts";

test("a beat on time is not a block", () => {
  const blocked: number[] = [];
  const watchdog = new EventLoopWatchdog({ onBlocked: (ms) => blocked.push(ms) });
  expect(watchdog.beat(1_000, 1_000)).toBe(0);
  expect(watchdog.beat(1_040, 1_000)).toBe(40);
  expect(blocked).toEqual([]);
  expect(watchdog.worstLagMs()).toBe(40);
});

test("a beat that arrives late reports how long the loop was gone", () => {
  const blocked: number[] = [];
  const watchdog = new EventLoopWatchdog({ onBlocked: (ms) => blocked.push(ms) });
  watchdog.beat(0, 0);
  // The 2026-11-30 freeze, compressed: the timer was due at 1s and fired at 386s.
  expect(watchdog.beat(386_000, 1_000)).toBe(385_000);
  expect(blocked).toEqual([385_000]);
  expect(watchdog.worstLagMs()).toBe(385_000);
});

test("the worst block is kept across beats, and only blocks are reported", () => {
  const blocked: number[] = [];
  const watchdog = new EventLoopWatchdog({ warnMs: 500, onBlocked: (ms) => blocked.push(ms) });
  watchdog.beat(0, 0);
  watchdog.beat(1_000, 0);
  watchdog.beat(1_100, 0);
  expect(blocked).toEqual([1_000, 1_100]);
  expect(watchdog.worstLagMs()).toBe(1_100);
});

test("start and stop own one timer, and a stopped watchdog stops beating", async () => {
  const blocked: number[] = [];
  const watchdog = new EventLoopWatchdog({ intervalMs: 5, warnMs: 1_000, onBlocked: (ms) => blocked.push(ms) });
  watchdog.start();
  watchdog.start();
  await Bun.sleep(30);
  watchdog.stop();
  const seen = watchdog.worstLagMs();
  await Bun.sleep(20);
  expect(watchdog.worstLagMs()).toBe(seen);
  expect(blocked).toEqual([]);
});
