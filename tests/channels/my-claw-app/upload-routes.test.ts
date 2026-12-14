/**
 * The resumable upload's four HTTP routes, over a booted adapter (docs/resumable-upload.md).
 *
 * Route-level because the risk lives in the wiring: the auth each step must demand, the match
 * order against the `/media/` read routes, and the answer shapes the client plans around.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { MyClawAppAdapter } from "../../../src/channels/my-claw-app/adapter.ts";
import type { MyClawAppChannelConfig } from "../../../src/core/config.ts";

const DEVICE = "app-test";
const TOKEN = "device-secret-token";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Two chunks and a remainder, so the protocol's arithmetic is exercised, not just its happy path.
const PAYLOAD = new Uint8Array(2 * 512 * 1024 + 13).map((_, i) => (i * 7) % 251);
const CHUNK = 512 * 1024;
const COUNT = 3;

describe("the resumable upload routes", () => {
  let adapter: MyClawAppAdapter;
  let base: string;
  const headers = { "X-My-Claw-Device": DEVICE, Authorization: `Bearer ${TOKEN}` };

  beforeEach(async () => {
    adapter = new MyClawAppAdapter(
      { port: 0, devices: { [DEVICE]: { token: TOKEN, name: "phone" } } } as MyClawAppChannelConfig,
      { flushDrafts: async () => {}, listQuotaWaits: async () => [] } as never,
    );
    await adapter.start();
    base = `http://127.0.0.1:${adapter.port}`;
  });
  afterEach(async () => {
    await adapter.stop();
  });

  const uploadId = () => `upl-${Math.random().toString(36).slice(2, 14)}`;

  async function init(id: string): Promise<Response> {
    return fetch(`${base}/media/upload/init`, {
      method: "POST",
      headers: {
        ...headers,
        "x-upload-id": id,
        "x-thread-id": "t-route",
        "x-filename": encodeURIComponent("note de voix.m4a"),
        "x-type": "audio",
        "x-total-size": String(PAYLOAD.byteLength),
        "x-total-hash": sha256(PAYLOAD),
        "x-chunk-size": String(CHUNK),
        "x-chunk-count": String(COUNT),
      },
    });
  }

  test("the whole protocol lands one file, and only what was missing is re-sent", async () => {
    const id = uploadId();
    const initResponse = await init(id);
    expect(initResponse.status).toBe(200);
    const state = (await initResponse.json()) as { held: number[]; chunkCount: number };
    expect(state).toMatchObject({ chunkCount: COUNT, held: [] });

    // A chunk whose hash lies is refused and does not count as held.
    const chunk = (i: number) => PAYLOAD.subarray(i * CHUNK, Math.min((i + 1) * CHUNK, PAYLOAD.byteLength));
    const liar = await fetch(`${base}/media/upload/chunk`, {
      method: "POST",
      headers: { ...headers, "x-upload-id": id, "x-chunk-index": "0", "x-chunk-hash": sha256(new Uint8Array(1)) },
      body: chunk(0),
    });
    expect(liar.status).toBe(400);

    for (const i of [0, 1, 2]) {
      const put = await fetch(`${base}/media/upload/chunk`, {
        method: "POST",
        headers: { ...headers, "x-upload-id": id, "x-chunk-index": String(i), "x-chunk-hash": sha256(chunk(i)) },
        body: chunk(i),
      });
      expect(put.status).toBe(200);
    }

    // Complete answers the one-shot upload's shape.
    const complete = await fetch(`${base}/media/upload/complete`, {
      method: "POST",
      headers: { ...headers, "x-upload-id": id },
    });
    expect(complete.status).toBe(200);
    const stored = (await complete.json()) as { id: string; filename: string; type: string; sizeBytes: number };
    expect(stored.filename).toBe("note de voix.m4a");
    expect(stored.type).toBe("audio");
    expect(stored.sizeBytes).toBe(PAYLOAD.byteLength);

    // The same complete answers the same file: the retry of a request that already landed.
    const repeat = await fetch(`${base}/media/upload/complete`, {
      method: "POST",
      headers: { ...headers, "x-upload-id": id },
    });
    expect(((await repeat.json()) as { id: string }).id).toBe(stored.id);

    // The bytes the store serves are the bytes the client hashed.
    const served = await fetch(`${base}/media/${stored.id}`, { headers });
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PAYLOAD);
  });

  test("a resume picks up the held chunks and does not re-send them", async () => {
    const id = uploadId();
    await init(id);
    const chunk = (i: number) => PAYLOAD.subarray(i * CHUNK, Math.min((i + 1) * CHUNK, PAYLOAD.byteLength));
    await fetch(`${base}/media/upload/chunk`, {
      method: "POST",
      headers: { ...headers, "x-upload-id": id, "x-chunk-index": "0", "x-chunk-hash": sha256(chunk(0)) },
      body: chunk(0),
    });
    // The connection "drops"; the client comes back and asks first, exactly as the protocol says.
    const state = (await (await fetch(`${base}/media/upload/state?upload=${id}`, { headers })).json()) as { held: number[] };
    expect(state.held).toEqual([0]);
    const completeTooEarly = await fetch(`${base}/media/upload/complete`, {
      method: "POST",
      headers: { ...headers, "x-upload-id": id },
    });
    expect(completeTooEarly.status).toBe(409);
    for (const i of [1, 2]) {
      await fetch(`${base}/media/upload/chunk`, {
        method: "POST",
        headers: { ...headers, "x-upload-id": id, "x-chunk-index": String(i), "x-chunk-hash": sha256(chunk(i)) },
        body: chunk(i),
      });
    }
    const complete = await fetch(`${base}/media/upload/complete`, {
      method: "POST",
      headers: { ...headers, "x-upload-id": id },
    });
    expect(complete.status).toBe(200);
  });

  test("every step demands the device credential, and a bad claim is refused", async () => {
    for (const [path, method] of [
      ["/media/upload/init", "POST"],
      ["/media/upload/state?upload=x", "GET"],
      ["/media/upload/chunk", "POST"],
      ["/media/upload/complete", "POST"],
    ] as const) {
      const refused = await fetch(`${base}${path}`, { method });
      expect(refused.status).toBe(401);
    }
    const bad = await fetch(`${base}/media/upload/init`, {
      method: "POST",
      headers: {
        ...headers,
        "x-upload-id": "gone",
        "x-thread-id": "t",
        "x-total-size": "100",
        "x-total-hash": sha256(new Uint8Array()),
        "x-chunk-size": "10",
        "x-chunk-count": "2",
      },
    });
    expect(bad.status).toBe(400);
    const unknown = await fetch(`${base}/media/upload/state?upload=never-staged-anywhere`, { headers });
    expect(unknown.status).toBe(404);
  });
});
