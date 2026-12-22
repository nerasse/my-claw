/**
 * Waking a sub-agent with the end of a background job it started -- docs/jobs.md.
 *
 * A job's end is pushed into the session that owns it. For an app conversation the sink hands it
 * to the thread (a return card); for a sub-agent the session is the child, and the notice used to
 * find no conversation and die in a warning: a child that had ended its turn to wait for it, as
 * its launch text tells it to, was never run again (seen twice, 2026-12-21). The wake is a normal
 * `send`: the notice is the child's next turn and its answer comes back to the conversation as a
 * return.
 */

import type { UnifiedMessage } from "../channels/types.ts";
import { jobNoticeText, type JobRecord } from "../core/jobs.ts";
import { readMeta } from "../sessions/meta.ts";
import { log } from "../utils/logger.ts";
import type { SubAgentRunner } from "./runner.ts";

const APP_THREAD = /^my-claw-app\/thread\/([^/]+)\/(.+)$/;
const CRON_RUN = /^cron\/([^/]+)\/\d+$/;

/** Where the conversation that owns `sessionId` lives, following sub-agent parentage up. */
async function conversationOf(
  sessionId: string,
): Promise<{ platform: "my-claw-app" | "cron"; chatId: string; userId: string; threadId?: string } | undefined> {
  let current: string | undefined = sessionId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const app = APP_THREAD.exec(current);
    if (app) return { platform: "my-claw-app", chatId: app[1]!, userId: app[1]!, threadId: app[2]! };
    const cron = CRON_RUN.exec(current);
    if (cron) return { platform: "cron", chatId: `cron-${cron[1]!}`, userId: "cron" };
    if (!current.startsWith("subagent/")) return undefined;
    current = (await readMeta(current).catch(() => null))?.meta?.parentSessionId;
  }
  return undefined;
}

export interface JobWakeDeps {
  runner: Pick<SubAgentRunner, "send">;
  registry: {
    enqueue: <T>(id: string, task: () => Promise<T>) => Promise<T>;
    isRunning: (id: string) => boolean;
  };
}

/**
 * Hands a finished job's notice to the sub-agent that started it.
 *
 * Returns false when the job has no sub-agent owner, or its parent conversation cannot be found
 * (the caller logs it); a `send` that refuses is logged here and also answers false.
 */
export async function wakeSubAgentForJob(record: JobRecord, tail: string, deps: JobWakeDeps): Promise<boolean> {
  if (!record.sessionId.startsWith("subagent/")) return false;
  const meta = await readMeta(record.sessionId).catch(() => null);
  const parentSessionId = meta?.meta?.parentSessionId;
  if (!parentSessionId) return false;
  const where = await conversationOf(parentSessionId);
  if (!where) return false;
  const text = jobNoticeText(record, tail);
  // The parent's platform and thread, so an approval a tool of the woken run raises still lands
  // in the conversation that launched the child. The caller id stays the child's parent: it is
  // the visibility rule's caller, and where the child's answer is reported back.
  const trigger: UnifiedMessage = {
    id: crypto.randomUUID(),
    platform: where.platform,
    userId: where.userId,
    chatId: where.chatId,
    chatType: "dm",
    ...(where.threadId ? { threadId: where.threadId } : {}),
    text,
    attachments: [],
    isForwarded: false,
    raw: null,
  };
  const outcome = await deps.runner.send(record.sessionId, text, undefined, trigger, deps.registry, parentSessionId);
  if (outcome.startsWith("Error:")) {
    void log("warn", "job notice could not wake its sub-agent", { jobId: record.id, sessionId: record.sessionId, outcome });
    return false;
  }
  return true;
}
