/**
 * A watchdog for the one failure the process cannot report while it happens.
 *
 * A synchronous block on the main thread stops everything at once: no log line, no socket accept,
 * no cron tick, no sub-agent progress, and systemd still sees an active unit. On 2026-11-30 a
 * pasted message held the loop for six minutes and the only trace was a silence in the log, read
 * afterwards by grepping for the gap.
 *
 * A timer that measures its own lateness is the cheapest honest signal: it cannot fire while the
 * loop is blocked, so the first beat after the block knows exactly how long the loop was gone. It
 * costs one timer and one subtraction, and it turns a silent stall into a log line that names it.
 */

export interface EventLoopWatchdogOptions {
  /** How often the loop is asked to beat. */
  intervalMs?: number;
  /** A lateness at or above this is reported as a block. */
  warnMs?: number;
  /** Called with the measured lateness, in milliseconds. */
  onBlocked?: (ms: number) => void;
}

export const LOOP_BEAT_MS = 1000;
export const LOOP_BLOCK_MS = 2000;

export class EventLoopWatchdog {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private expected = 0;
  private worst = 0;
  private readonly interval: number;
  private readonly warnMs: number;

  constructor(private readonly options: EventLoopWatchdogOptions = {}) {
    this.interval = options.intervalMs ?? LOOP_BEAT_MS;
    this.warnMs = options.warnMs ?? LOOP_BLOCK_MS;
  }

  start(): void {
    if (this.timer) return;
    this.expected = Date.now() + this.interval;
    this.schedule();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One beat: the lateness against the moment it was due. Exposed so a test can stall the clock. */
  beat(now: number, due = this.expected): number {
    const lag = Math.max(0, now - due);
    if (lag > this.worst) this.worst = lag;
    if (lag >= this.warnMs) this.options.onBlocked?.(lag);
    return lag;
  }

  /** The longest block seen since the watchdog started. */
  worstLagMs(): number {
    return this.worst;
  }

  private schedule(): void {
    const delay = Math.max(0, this.expected - Date.now());
    this.timer = setTimeout(() => {
      const now = Date.now();
      this.beat(now, this.expected);
      // Measured from now, not from the due time: a loop that stalled should not be asked to
      // catch up on every beat it missed, which would fire a burst of blocks for one stall.
      this.expected = now + this.interval;
      this.schedule();
    }, delay);
    this.timer.unref?.();
  }
}
