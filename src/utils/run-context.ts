/**
 * A correlation id for everything one inbound message triggers: routing, the agent loop, the
 * LLM calls, the tools, the sub-agents. The logger stamps it on every line, so a user can
 * quote one short id and the whole run can be pulled out of the files.
 *
 * It rides in an AsyncLocalStorage rather than a parameter: the alternative is threading an id
 * through every function of 48 modules, which nobody would keep up to date.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The ids of the bubbles a channel has opened and not yet handed over, oldest first. Taking them
 * empties the sink: they are claimed once, by the phases that were streamed into them --
 * docs/bubble-identity.md.
 */
export interface BubbleSink {
  take(): string[];
  /** The bubble an error was painted in, if the run died in one. Never taken, only read. */
  errorBubble?(): string | undefined;
  /**
   * Closes the bubble being written into, so what comes next opens another.
   *
   * A notice about the run -- a retry, a spent quota, a model it left -- belongs at the moment it
   * happened, not under the answer that came after it. Appended beside a bubble still streaming,
   * it read as stuck at the bottom of the turn: the bubble kept growing and pushed the note down
   * (owner, 2026-11-14). Sealing first puts the note where the run stood still, and the prose that
   * follows opens its own bubble.
   */
  seal?(): Promise<void>;
}

export interface RunContext {
  /**
   * This run's id, short on purpose: it is meant to be read off a phone screen and typed back. A
   * sub-agent's run has its own (`withChildRunContext`), so two runs of one child inside one parent
   * run are two runs on the child's thread, on the wire and in its log.
   */
  runId: string;
  /**
   * The id of the inbound message everything here descends from; the same as `runId` on a root
   * run. The logger stamps it, so one quoted id still pulls the whole tree out of the files.
   */
  rootRunId: string;
  platform?: string;
  sessionId?: string;
  /**
   * The conversation thread this run answers in, when the channel has one: what a notification
   * sent from inside the run points its tap at. Absent on a run nobody can be linked to.
   */
  threadId?: string;
  /**
   * The cron job this run is, when one is what runs. Wins over `threadId`: a job's own link is
   * where its result is listed, and the session it ran in is an implementation detail.
   */
  jobId?: string;
  /**
   * Bubble ids per session. Keyed, because a sub-agent paints its own bubbles inside the parent's
   * run context: unkeyed, the child's ids would be claimed by the parent's phases.
   */
  bubbles?: Map<string, BubbleSink>;
}

const storage = new AsyncLocalStorage<RunContext>();

export function newRunId(): string {
  return Math.random().toString(16).slice(2, 10).padEnd(8, "0");
}

/**
 * Opens a run context, or reuses the one already open. Channels open it at ingress so the id
 * also covers what happens outside the router (building the streamer, flushing the final
 * bubble after the run returned); the router opens it for anything that reaches it directly,
 * like cron. Nesting would hand the same message two different ids.
 */
export function withRunContext<T>(init: Omit<RunContext, "runId" | "rootRunId"> & { runId?: string }, fn: () => Promise<T>): Promise<T> {
  const existing = storage.getStore();
  if (existing) return fn();
  const runId = init.runId ?? newRunId();
  return storage.run({ ...init, runId, rootRunId: runId }, fn);
}

/**
 * Opens a run context that is its own even when one is already open.
 *
 * One inbound turn, one context. A turn the server delivers itself -- a sub-agent's answer
 * handed back to the conversation that launched it, a job's report -- is dispatched from inside
 * the flow of the run that produced it, and plain reuse hands that run's context to the
 * delivered turn. The foreign run id on every log line is the small half: the bubble sink the
 * delivered turn registers lands in the same map as the run in flight and overwrites the entry
 * the run's recorder reads (docs/bubble-identity.md), so every phase the run records from there
 * on mints an id of its own and the app, which holds the streamed bubble under the old one, draws
 * the same answer twice -- the end-of-run messages doubled while the log held them once
 * (owner, 2026-12-05, thread d692c883).
 */
export function withNewRunContext<T>(init: Omit<RunContext, "runId" | "rootRunId"> & { runId?: string }, fn: () => Promise<T>): Promise<T> {
  const runId = init.runId ?? newRunId();
  return storage.run({ ...init, runId, rootRunId: runId }, fn);
}

/**
 * A run of its own inside the run in flight: what a sub-agent gets. Everything else is inherited,
 * the bubble sinks included (the same map, since the parent registers its child's sink before the
 * child reads it). Outside any run it opens a root, so a caller never has to know which it is in.
 */
export function withChildRunContext<T>(fn: () => Promise<T>): Promise<T> {
  const parent = storage.getStore();
  if (!parent) return withRunContext({}, fn);
  return storage.run({ ...parent, runId: newRunId() }, fn);
}

export function currentRun(): RunContext | undefined {
  return storage.getStore();
}

export function currentRunId(): string | undefined {
  return storage.getStore()?.runId;
}

/** The session is only known after the router resolves it, so it lands on the live context. */
export function setRunSession(sessionId: string): void {
  const ctx = storage.getStore();
  if (ctx) ctx.sessionId = sessionId;
}

/** The thread comes from the inbound message, which the router is the first to see whole. */
export function setRunThread(threadId: string | undefined): void {
  const ctx = storage.getStore();
  if (ctx && threadId) ctx.threadId = threadId;
}

/**
 * A channel announcing where it paints one session's answer. Called when the streamer is built,
 * which is inside the run context the channel opened at ingress.
 */
export function setRunBubbles(sessionId: string, sink: BubbleSink): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  if (!ctx.bubbles) ctx.bubbles = new Map();
  ctx.bubbles.set(sessionId, sink);
}

/**
 * Whether a channel is painting this session's run: the sink exists, so the phases of this call
 * have bubbles on screen to be appended under. `takeRunBubbles` cannot say that on its own -- it
 * answers "none" both when nothing paints the session and when the sink had nothing to hand over,
 * and the second is the fault worth hearing about.
 */
export function watchingRunBubbles(sessionId: string): boolean {
  return storage.getStore()?.bubbles?.has(sessionId) ?? false;
}

/**
 * The ids of the bubbles opened for this session since the last call, oldest first. Empty when no
 * channel is painting this run (cron, a sub-agent nobody is watching), and the phases then keep
 * the ids the log mints for them.
 */
export function takeRunBubbles(sessionId: string): string[] {
  return storage.getStore()?.bubbles?.get(sessionId)?.take() ?? [];
}

/**
 * Closes the bubble this session is writing into, so a frame about to be sent lands after it.
 *
 * A no-op when nothing paints the session (cron, an unwatched sub-agent) and when the channel
 * carries no seal.
 */
export async function sealRunBubble(sessionId: string): Promise<void> {
  await storage.getStore()?.bubbles?.get(sessionId)?.seal?.();
}

/**
 * The bubble this session's error is on screen in, so the entry that journals it can carry the
 * same id -- docs/bubble-identity.md. Read, never claimed: the phases of the same run go on
 * taking their own ids from the sink.
 */
export function runErrorBubble(sessionId: string): string | undefined {
  return storage.getStore()?.bubbles?.get(sessionId)?.errorBubble?.();
}
