import { test, expect } from "bun:test";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { chatCompletionStream } from "../../src/llm/provider.ts";
import { releaseBodyReader } from "../../src/utils/stream-body.ts";
import type { ResolvedLlmConfig } from "../../src/core/config.ts";

/**
 * The teardown of an SSE body, and what it is allowed to decide.
 *
 * History: seven runs died on `TypeError: undefined is not a function` at `provider.ts:147`, every
 * one of them minutes in and right after a tool result. The line was `reader.releaseLock()`: on a
 * `fetch` body the binding can throw it, and because it ran in a `finally` the throw replaced the
 * outcome of the stream -- a network fault the transport would have retried ended the run with an
 * opaque message instead. docs/llm-stream-teardown.md.
 */

const llm: ResolvedLlmConfig = {
  model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
  apiModel: "hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
  baseUrl: "https://api.synthetic.new/openai/v1",
  apiKey: "fixture",
  backend: "openai",
};

const frame = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;

/**
 * What a `fetch` body can be on a bad day: it reads, it refuses to cancel once the connection is
 * gone, and `releaseLock` throws the bare native TypeError the binding raises.
 */
function hostileBody(
  lines: string[],
  failure?: { after: number; error: Error },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const queue = lines.map((line) => encoder.encode(line));
  let delivered = 0;
  let failed = false;
  const reader = {
    async read() {
      if (failure && !failed && delivered >= failure.after) {
        failed = true;
        throw failure.error;
      }
      const next = queue.shift();
      if (!next) return { done: true, value: undefined };
      delivered++;
      return { done: false, value: next };
    },
    cancel: () => Promise.reject(new Error("the connection is already gone")),
    releaseLock: () => {
      throw new TypeError("undefined is not a function");
    },
  };
  return { getReader: () => reader } as unknown as ReadableStream<Uint8Array>;
}

function respond(body: ReadableStream<Uint8Array>): { restore(): void } {
  return mockFetch(async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body,
  }) as unknown as Response);
}

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected the call to fail");
}

test("a body that throws on releaseLock still delivers its answer", async () => {
  const mock = respond(hostileBody([
    frame({ choices: [{ delta: { content: "Bonjour" } }] }),
    "data: [DONE]\n\n",
  ]));
  try {
    const reply = await chatCompletionStream(llm, [{ role: "user", content: "hi" }], () => {});
    expect(reply.content).toBe("Bonjour");
  } finally {
    mock.restore();
  }
});

test("a stream failure reaches the caller unchanged, not replaced by the teardown", async () => {
  const network = new Error("the far side hung up mid-frame");
  const mock = respond(hostileBody([frame({ choices: [{ delta: { content: "Part" } }] })], { after: 1, error: network }));
  try {
    const err = await failureOf(chatCompletionStream(llm, [{ role: "user", content: "hi" }], () => {}));
    expect(err.message).toBe(network.message);
  } finally {
    mock.restore();
  }
});

test("releaseBodyReader cannot throw, whatever the body does on cancel", () => {
  const rejecting = { cancel: () => Promise.reject(new Error("gone")), releaseLock: () => {} };
  const throwing = {
    cancel: () => {
      throw new Error("gone too");
    },
    releaseLock: () => {
      throw new TypeError("undefined is not a function");
    },
  };
  expect(() => releaseBodyReader(rejecting as never)).not.toThrow();
  expect(() => releaseBodyReader(throwing as never)).not.toThrow();
});
