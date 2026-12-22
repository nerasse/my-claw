/**
 * The marker an answer opens with when there is nothing to report.
 *
 * A cron run's `[SILENT]` suppresses its delivery (docs/cron.md); a turn a machine opened -- a
 * cron follow-up, a job notice, a sub-agent return -- keeps its answer in the thread and only
 * suppresses its push notification (docs/notifications.md).
 */
export const SILENT_MARKER = "[SILENT]";

/** Whether a reply starts with the marker. A leading blank line does not lose it. */
export function isSilentAnswer(text: string): boolean {
  return text.trimStart().startsWith(SILENT_MARKER);
}
