/**
 * The staged transfer behind resumable uploads -- docs/resumable-upload.md.
 *
 * The property that matters: whatever kills the connection, what the server keeps is either a
 * verified chunk or nothing, and what enters the session store is either the whole file or
 * nothing. Every test below pins one half of that.
 */
import { describe, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MY_CLAW_DIR } from "../../../src/core/config.ts";
import { SessionFileStore } from "../../../src/channels/my-claw-app/files.ts";
import {
  chunkCountOf,
  completeStaged,
  heldChunks,
  initStaged,
  putChunk,
  readStaged,
  stagingClaimError,
  stagedState,
  validUploadId,
  type StagedUpload,
} from "../../../src/channels/my-claw-app/upload-staging.ts";

const OWNER = "neras";
const THREAD = "t-resume";
const UPLOAD_ID = "11111111-2222-3333-4444-555555555555";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Response(bytes).body!;
}

/** A payload big enough to split, with bytes that make reassembly order visible. */
const PAYLOAD = new Uint8Array(5 * 1024 * 1024 + 7).map((_, i) => i % 251);

function metaFor(chunkSize: number): StagedUpload {
  return {
    threadId: THREAD,
    filename: "voice-note.m4a",
    totalSize: PAYLOAD.byteLength,
    totalHash: sha256(PAYLOAD),
    chunkSize,
    chunkCount: chunkCountOf(PAYLOAD.byteLength, chunkSize),
    createdAt: Date.now(),
  };
}

function chunkOf(index: number, chunkSize: number): Uint8Array {
  return PAYLOAD.slice(index * chunkSize, Math.min((index + 1) * chunkSize, PAYLOAD.byteLength));
}

async function stageEverything(chunkSize: number): Promise<StagedUpload> {
  const meta = metaFor(chunkSize);
  await initStaged(OWNER, UPLOAD_ID, meta);
  for (let i = 0; i < meta.chunkCount; i++) {
    const chunk = chunkOf(i, chunkSize);
    const result = await putChunk(OWNER, UPLOAD_ID, i, sha256(chunk), streamOf(chunk));
    if (!result.ok) throw new Error(`chunk ${i} rejected: ${result.reason}`);
  }
  return meta;
}

describe("resumable upload staging", () => {
  beforeEach(async () => {
    // The staging key is the same across tests by design (the protocol must survive repeated
    // inits); each test starts from an empty one so a previous test's done marker cannot answer.
    await rm(join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER), { recursive: true, force: true });
  });
  test("a claim the numbers do not support is refused before anything is staged", () => {
    expect(stagingClaimError({ totalSize: 100, chunkSize: 32, chunkCount: 3, totalHash: sha256(new Uint8Array()) })).toBe("chunk count does not match the file's size");
    expect(stagingClaimError({ totalSize: 100, chunkSize: 0, chunkCount: 4, totalHash: sha256(new Uint8Array()) })).toBe("bad chunk size");
    expect(stagingClaimError({ totalSize: -1, chunkSize: 32, chunkCount: 4, totalHash: sha256(new Uint8Array()) })).toBe("bad total size");
    expect(stagingClaimError({ totalSize: 100, chunkSize: 32, chunkCount: 4, totalHash: "nothash" })).toBe("bad total hash");
    expect(stagingClaimError({ totalSize: 100, chunkSize: 32, chunkCount: 4, totalHash: sha256(new Uint8Array()) })).toBeNull();
  });

  test("an upload id outside the grammar is refused", () => {
    expect(validUploadId(UPLOAD_ID)).toBe(true);
    expect(validUploadId("../../config")).toBe(false);
    expect(validUploadId("short")).toBe(false);
    expect(validUploadId("with space")).toBe(false);
  });

  test("a chunk that does not match its hash is not held, and the honest retry lands", async () => {
    const meta = metaFor(1024 * 1024);
    await initStaged(OWNER, UPLOAD_ID, meta);
    const chunk = chunkOf(0, meta.chunkSize);
    const liar = await putChunk(OWNER, UPLOAD_ID, 0, sha256(new Uint8Array([1, 2, 3])), streamOf(chunk));
    expect(liar.ok).toBe(false);
    expect(await heldChunks(OWNER, UPLOAD_ID)).toEqual([]);
    const honest = await putChunk(OWNER, UPLOAD_ID, 0, sha256(chunk), streamOf(chunk));
    expect(honest.ok).toBe(true);
    expect(await heldChunks(OWNER, UPLOAD_ID)).toEqual([0]);
    await rm(join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER), { recursive: true, force: true });
  });

  test("the resume asks for the held chunks and complete refuses the missing ones", async () => {
    const meta = await stageEverything(1024 * 1024);
    // Simulate a connection that died after the third chunk.
    await rm(join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER, UPLOAD_ID, "3.part"), { force: true });
    const state = await stagedState(OWNER, UPLOAD_ID);
    expect(state?.held.sort((a, b) => a - b)).toEqual([0, 1, 2, 4, 5]);
    const refused = await completeStaged(OWNER, UPLOAD_ID, new SessionFileStore());
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.status).toBe(409);
    // The client re-sends only what the state said was missing.
    const again = await putChunk(OWNER, UPLOAD_ID, 3, sha256(chunkOf(3, meta.chunkSize)), streamOf(chunkOf(3, meta.chunkSize)));
    expect(again.ok).toBe(true);
    const store = new SessionFileStore();
    const done = await completeStaged(OWNER, UPLOAD_ID, store);
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    const stored = await store.findById(OWNER, THREAD, done.file.id);
    expect(stored?.filename).toBe("voice-note.m4a");
    expect(stored?.sizeBytes).toBe(PAYLOAD.byteLength);
    const onDisk = await readFile(join(MY_CLAW_DIR, "files", "my-claw-app", OWNER, THREAD, stored!.storedName));
    expect(new Uint8Array(onDisk)).toEqual(PAYLOAD);
    // The parts are gone; the marker stays so a repeated complete answers the same file.
    expect(await heldChunks(OWNER, UPLOAD_ID)).toEqual([]);
    const repeated = await completeStaged(OWNER, UPLOAD_ID, store);
    expect(repeated.ok).toBe(true);
    if (repeated.ok) expect(repeated.file.id).toBe(done.file.id);
  });

  test("a total hash that does not match keeps the parts and the store clean", async () => {
    const meta = await stageEverything(1024 * 1024);
    const tampered: StagedUpload = { ...meta, totalHash: sha256(new Uint8Array(1)) };
    const dir = join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER, UPLOAD_ID);
    await writeFile(join(dir, "meta.json"), JSON.stringify(tampered));
    const refused = await completeStaged(OWNER, UPLOAD_ID, new SessionFileStore());
    expect(refused.ok).toBe(false);
    expect((await heldChunks(OWNER, UPLOAD_ID)).length).toBe(meta.chunkCount);
    await rm(join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER), { recursive: true, force: true });
  });

  test("an init that repeats keeps the chunks already staged", async () => {
    const meta = await stageEverything(1024 * 1024);
    await initStaged(OWNER, UPLOAD_ID, meta);
    expect((await heldChunks(OWNER, UPLOAD_ID)).length).toBe(meta.chunkCount);
    expect(await readStaged(OWNER, UPLOAD_ID)).not.toBeNull();
    await rm(join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER), { recursive: true, force: true });
  });

  test("a staging directory past the window is swept on the owner's next init", async () => {
    await stageEverything(1024 * 1024);
    const dir = join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER, UPLOAD_ID);
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(dir, past, past);
    const fresh = "99999999-2222-3333-4444-555555555555";
    await initStaged(OWNER, fresh, metaFor(1024 * 1024));
    await stat(dir).then(
      () => {
        throw new Error("the stale staging survived the sweep");
      },
      () => {},
    );
    await rm(join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", OWNER), { recursive: true, force: true });
  });

  test("another owner's staging is not touched by a sweep", async () => {
    await stageEverything(1024 * 1024);
    const other = join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", "someone-else");
    await mkdir(join(other, "abcd1234-abcd-1234-abcd-1234abcd1234"), { recursive: true });
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(join(other, "abcd1234-abcd-1234-abcd-1234abcd1234"), past, past);
    await initStaged(OWNER, "88888888-2222-3333-4444-555555555555", metaFor(1024 * 1024));
    await stat(join(other, "abcd1234-abcd-1234-abcd-1234abcd1234"));
    await rm(join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads"), { recursive: true, force: true });
  });
});