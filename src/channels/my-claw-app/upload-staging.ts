import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MY_CLAW_DIR } from "../../core/config.ts";
import { type SessionFile, type SessionFileStore } from "./files.ts";

/**
 * Resumable uploads -- docs/resumable-upload.md.
 *
 * One POST is fine for a photo on wifi; a ten-minute voice note on a train is not: the connection
 * drops, the whole request dies, and the next attempt starts from byte zero (owner, 2026-12-14).
 * The transfer is cut into chunks the server stages under `.uploads/<owner>/<uploadId>/`, each one
 * verified by its own hash the moment it lands, so what is staged is always verified bytes. The
 * client asks which chunks are already held and sends only the rest; the last step reassembles the
 * parts into the session store under the file's total hash, which is the completeness check.
 *
 * A chunk never counts as held until its bytes passed their hash, and a reassembly never reaches
 * the store unless every part was held: an interrupted transfer leaves only verified, resumable
 * state behind, never a half file the composer could mistake for the attachment.
 */

export interface StagedUpload {
  threadId: string;
  filename: string;
  totalSize: number;
  totalHash: string;
  chunkSize: number;
  chunkCount: number;
  createdAt: number;
}

/** A chunk the client may not exceed: one request must never become an unbounded write. */
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

/** The staging window. A connection that comes back tomorrow starts over, and has to. */
const STALE_MS = 24 * 60 * 60 * 1000;

const META = "meta.json";
const DONE = "done.json";

const UPLOAD_ID = /^[A-Za-z0-9_-]{8,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function validUploadId(id: string): boolean {
  return UPLOAD_ID.test(id);
}

export function chunkCountOf(totalSize: number, chunkSize: number): number {
  return Math.max(1, Math.ceil(totalSize / chunkSize));
}

/** Validates the claim once, so every later step can trust the numbers. */
export function stagingClaimError(claim: { totalSize: number; chunkSize: number; chunkCount: number; totalHash: string }): string | null {
  if (!Number.isInteger(claim.totalSize) || claim.totalSize < 0) return "bad total size";
  if (!Number.isInteger(claim.chunkSize) || claim.chunkSize < 1 || claim.chunkSize > MAX_CHUNK_BYTES) return "bad chunk size";
  if (!Number.isInteger(claim.chunkCount) || claim.chunkCount < 1 || claim.chunkCount > 100_000) return "bad chunk count";
  if (chunkCountOf(claim.totalSize, claim.chunkSize) !== claim.chunkCount) return "chunk count does not match the file's size";
  if (!SHA256.test(claim.totalHash)) return "bad total hash";
  return null;
}

function stagingRoot(owner: string): string {
  return join(MY_CLAW_DIR, "files", "my-claw-app", ".uploads", owner);
}

function stagingDir(owner: string, uploadId: string): string {
  return join(stagingRoot(owner), uploadId);
}

function chunkPath(owner: string, uploadId: string, index: number): string {
  return join(stagingDir(owner, uploadId), `${index}.part`);
}

/**
 * Drops staging directories older than the window. Run on init, the one moment the client is
 * known to be around: the sweep cost lands on the uploader, never on a request that did not
 * ask for it, and an abandoned transfer is swept the next time the same owner uploads anything.
 */
async function sweepStale(owner: string): Promise<void> {
  const root = stagingRoot(owner);
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    try {
      const info = await stat(join(root, entry));
      if (info.isDirectory() && now - info.mtimeMs > STALE_MS) {
        await rm(join(root, entry), { recursive: true, force: true });
      }
    } catch {
      // Unstatable now, deletable on the next sweep.
    }
  }
}

export async function readStaged(owner: string, uploadId: string): Promise<StagedUpload | null> {
  try {
    const meta = JSON.parse(await readFile(join(stagingDir(owner, uploadId), META), "utf-8")) as StagedUpload;
    if (stagingClaimError(meta)) return null;
    return meta;
  } catch {
    return null;
  }
}

/** The stored file's id, when this upload already completed. Answers the idempotent retry. */
export async function readDone(owner: string, uploadId: string): Promise<string | null> {
  try {
    const done = JSON.parse(await readFile(join(stagingDir(owner, uploadId), DONE), "utf-8")) as { fileId: string };
    return done.fileId ?? null;
  } catch {
    return null;
  }
}

/** Creates or refreshes the staging directory. Idempotent: an init that repeats keeps the chunks. */
export async function initStaged(owner: string, uploadId: string, meta: StagedUpload): Promise<void> {
  await sweepStale(owner);
  const dir = stagingDir(owner, uploadId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, META), JSON.stringify(meta, null, 2));
}

/** Which chunks are held. A held chunk is a verified one: only `.part` files count. */
export async function heldChunks(owner: string, uploadId: string): Promise<number[]> {
  let names: string[];
  try {
    names = await readdir(stagingDir(owner, uploadId));
  } catch {
    return [];
  }
  const held: number[] = [];
  for (const name of names) {
    const match = /^(\d+)\.part$/.exec(name);
    if (match) held.push(Number(match[1]));
  }
  return held.sort((a, b) => a - b);
}

/**
 * Stages one chunk. The bytes stream to a temp file while their hash is computed, and the part
 * exists under its final name only once that hash matched -- a connection that dies mid-chunk
 * leaves no half part for the resume to trust.
 *
 * Returns the reason when the bytes did not match their claimed hash; the caller answers, the
 * client re-sends that chunk.
 */
export async function putChunk(
  owner: string,
  uploadId: string,
  index: number,
  claimedHash: string,
  body: ReadableStream<Uint8Array> | null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!SHA256.test(claimedHash)) return { ok: false, reason: "bad chunk hash" };
  const temp = `${chunkPath(owner, uploadId, index)}.tmp`;
  const hash = createHash("sha256");
  try {
    if (!body) return { ok: false, reason: "empty chunk body" };
    await pipeline(
      Readable.fromWeb(body as never),
      async function* (source) {
        for await (const chunk of source) {
          hash.update(chunk as Buffer);
          yield chunk;
        }
      },
      createWriteStream(temp),
    );
    if (hash.digest("hex") !== claimedHash) {
      await rm(temp, { force: true }).catch(() => {});
      return { ok: false, reason: "chunk hash mismatch" };
    }
    await rename(temp, chunkPath(owner, uploadId, index));
    return { ok: true };
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    return { ok: false, reason: err instanceof Error ? err.message : "chunk write failed" };
  }
}

/**
 * Reassembles the staged parts into the session store. The total hash is computed over the
 * reassembled bytes, so the file the store keeps is the file the client hashed -- the one check
 * that closes the protocol. The parts stay when it fails: they are all individually verified, and
 * the client decides whether to start a new upload or give up.
 *
 * On success the parts go, the `done.json` marker stays for the window so a repeated complete
 * answers the same file instead of 404.
 */
export async function completeStaged(
  owner: string,
  uploadId: string,
  files: SessionFileStore,
): Promise<{ ok: true; file: SessionFile } | { ok: false; status: number; reason: string }> {
  const meta = await readStaged(owner, uploadId);
  if (!meta) return { ok: false, status: 404, reason: "unknown upload" };
  const doneFileId = await readDone(owner, uploadId);
  if (doneFileId) {
    const existing = await files.findById(owner, meta.threadId, doneFileId);
    if (existing) return { ok: true, file: existing };
  }
  const held = new Set(await heldChunks(owner, uploadId));
  if (held.size !== meta.chunkCount) {
    return { ok: false, status: 409, reason: `missing chunks (${held.size}/${meta.chunkCount} held)` };
  }
  const assembled = join(stagingDir(owner, uploadId), "assembled.bin");
  const hash = createHash("sha256");
  const out = createWriteStream(assembled);
  try {
    let written = 0;
    for (let i = 0; i < meta.chunkCount; i++) {
      // A part is at most one chunk (MAX_CHUNK_BYTES): reading it whole keeps the loop flat,
      // where a stream dance per part would only trade memory for bugs.
      const part = await readFile(chunkPath(owner, uploadId, i));
      hash.update(part);
      written += part.byteLength;
      if (!out.write(part)) await once(out, "drain");
    }
    out.end();
    await once(out, "finish");
    if (written !== meta.totalSize) {
      return { ok: false, status: 400, reason: "reassembled size does not match the declared one" };
    }
    if (hash.digest("hex") !== meta.totalHash) {
      return { ok: false, status: 400, reason: "total hash mismatch" };
    }
    const file = await files.saveFromPath(owner, meta.threadId, assembled, meta.filename);
    await writeFile(join(stagingDir(owner, uploadId), DONE), JSON.stringify({ fileId: file.id }));
    // The parts served their purpose; the marker and meta stay for the staging window so the
    // idempotent retry of this very request can still answer the file.
    for (let i = 0; i < meta.chunkCount; i++) {
      await rm(chunkPath(owner, uploadId, i), { force: true }).catch(() => {});
    }
    return { ok: true, file };
  } finally {
    await rm(assembled, { force: true }).catch(() => {});
  }
}

/** A view of the staging directory the HTTP surface can hand back verbatim. */
export async function stagedState(owner: string, uploadId: string): Promise<{
  chunkCount: number;
  chunkSize: number;
  totalSize: number;
  held: number[];
  doneFileId: string | null;
} | null> {
  const meta = await readStaged(owner, uploadId);
  if (!meta) return null;
  return {
    chunkCount: meta.chunkCount,
    chunkSize: meta.chunkSize,
    totalSize: meta.totalSize,
    held: await heldChunks(owner, uploadId),
    doneFileId: await readDone(owner, uploadId),
  };
}
