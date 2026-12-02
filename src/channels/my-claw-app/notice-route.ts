/**
 * Whether a provider note was raised by the conversation it is addressed to.
 *
 * A note is now written to the log of the run that raised it (`RunRecorder.note`), so it is an
 * item of that run: grouped with its work, folded away with it, and there again when the thread is
 * reopened. The live frame is the same note for a reader who is looking now, and the two have to
 * name the same place or the surfaces drift again.
 *
 * A sub-agent and a cron run answer *through* the chat that started them: their message carries
 * that chat and its thread (`subagents/runner.ts`, `channels/my-claw-app/job-fields.ts`), so the
 * note travelled into a conversation whose own run never used that model. Nothing there could
 * claim it -- it arrived with no run open, at the bottom of a thread that had already answered --
 * and no reload brought it back, since the parent's log never held it (owner, 2026-12-01).
 *
 * Everything that is not this channel keeps its live note: a chat platform has no log to replay,
 * so the frame is all the reader will ever get.
 */
export function noticeBelongsToThread(event: {
  platform: string;
  chatId: string;
  threadId?: string;
  sessionId: string;
}): boolean {
  if (event.platform !== "my-claw-app" || !event.threadId) return true;
  return event.sessionId === `my-claw-app/thread/${event.chatId}/${event.threadId}`;
}
