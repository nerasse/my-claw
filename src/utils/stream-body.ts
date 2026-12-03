/**
 * Let a body's reader go, without letting the runtime's teardown decide the run's fate.
 *
 * `ReadableStreamDefaultReader.releaseLock()` is not a safe call on a `fetch` body under Bun
 * 1.3.13: inside the binding it reaches for a hook the body's underlying source does not always
 * carry, and the failure surfaces at OUR call site as a bare `TypeError: undefined is not a
 * function`. Seven runs died on exactly that at `provider.ts:147`, every one of them right after a
 * tool result. Worse than the throw: it happened in a `finally`, so it replaced whatever the stream
 * had actually ended on -- the network fault underneath was never named, and a fault the transport
 * would have retried ended the run instead.
 *
 * Nothing needs that lock back. A body is read once and dropped, and `cancel` is what releases the
 * connection and the stream's strong reference (Bun's own fetch-stream leak test relies on `cancel`
 * alone). So this cancels, and it cannot throw into a `finally`.
 *
 * docs/llm-stream-teardown.md
 */
export interface BodyReader {
  cancel(reason?: unknown): Promise<unknown>;
}

export function releaseBodyReader(reader: BodyReader): void {
  try {
    void reader.cancel().catch(() => {});
  } catch {
    // A body whose connection is already gone refuses to cancel; there is nothing left to release.
  }
}
