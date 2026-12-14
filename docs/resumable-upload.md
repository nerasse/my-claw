# Resumable uploads

One `POST /media` streams a whole attachment in a single request. On a phone on a moving train
that is one connection that must survive for the entire file: when it drops, the request dies with
it and the retry starts from byte zero (owner, 2026-12-14). Above one chunk the app switches to a
staged transfer: the client cuts the file, the server stages each chunk as it arrives, and the
client resumes by asking which chunks are already there.

## The protocol

Four routes, same device auth and owner resolution as `POST /media` (`adapter.ts`, matched before
the `/media/` read routes):

| Route | Method | Carries | Answers |
| --- | --- | --- | --- |
| `/media/upload/init` | POST | `x-upload-id`, `x-thread-id`, `x-filename` (percent-encoded), `x-total-size`, `x-total-hash`, `x-chunk-size`, `x-chunk-count` | `{ ok, chunkCount, chunkSize, totalSize, held, doneFileId }` |
| `/media/upload/state?upload=<id>` | GET | nothing | same shape as init |
| `/media/upload/chunk` | POST | `x-upload-id`, `x-chunk-index`, `x-chunk-hash`, raw bytes | `{ ok, index }` |
| `/media/upload/complete` | POST | `x-upload-id` | the same JSON as `POST /media` answers |

The client owns the `uploadId` (a UUID per upload attempt, so a retried init lands on the same
staging). The four rules that make the protocol safe:

1. **A chunk is held only once its bytes passed its own SHA-256.** It streams to `<i>.part.tmp`
   and is renamed to `<i>.part` only on a match; a connection that dies mid-chunk leaves no half
   part the resume could trust.
2. **The resume sends only what is missing.** `held` is the list of verified parts; the client
   subtracts and walks on.
3. **Completeness is checked once, over the reassembled bytes.** `complete` concatenates the parts
   while hashing them and refuses anything whose SHA-256 is not the declared total hash; only then
   does the file enter the session store, exactly as a one-shot upload would.
4. **Every step is idempotent.** A repeated init keeps the chunks, a repeated chunk overwrites its
   part, and a repeated complete answers the same stored file through the `done.json` marker
   rather than 404.

## Limits and layout

- `MAX_CHUNK_BYTES` (4 MiB): one request is never an unbounded write, and the server also refuses
  a chunk body larger than the declared chunk size at `handleUploadChunk`.
- The claim is validated once at init (`stagingClaimError`): the chunk count must follow from the
  total size and chunk size, and both hashes must be 64 hex characters.
- Staging lives in `$MY_CLAW_DIR/files/my-claw-app/.uploads/<owner>/<uploadId>/` (`meta.json`,
  `0.part...`, `done.json`), deliberately outside the per-thread directories so a half transfer
  never lists as an attachment. A directory older than 24 h is swept on the owner's next init: a
  connection that comes back tomorrow starts over, and has to (the total-hash check is the reason).
- `complete` leaves `meta.json` + `done.json` behind for the staging window so its own retry can
  answer the file id; the sweep is what finally removes them.

## What the client does (Android, `DeviceBridgeModule.kt`)

`uploadFileResumable` runs the protocol on one worker thread with synchronous OkHttp calls: hash
the file once, init, fetch the state, upload the missing chunks (each retried with backoff on
transport failures only), complete. Progress events keep the same `transferId` channel as the
one-shot upload, so the composer's percentage does not care which path it is on. `upload.ts`
switches to it above one chunk of a file; anything smaller, and the web client, keep the one-shot
POST.
