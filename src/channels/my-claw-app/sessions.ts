import { existsSync } from "node:fs";
import { basename } from "node:path";
import { myClawAppLog } from "../../utils/logger.ts";
import { SessionManager } from "../../sessions/manager.ts";
import { FAILURE_TEXT_LIMIT, attributionParent } from "../../sessions/store.ts";
import { summaryBodyOf } from "../../sessions/compaction.ts";
import type { ArmedQuotaWait } from "../../llm/quota/arm.ts";
import { waitsForQuotaOf } from "../../sessions/siphon.ts";
import { readToolOutput } from "../../sessions/tool-output.ts";
import { sessionLogOf } from "../../sessions/log-access.ts";
import { listingFactsOf, readMeta, type ListingFacts } from "../../sessions/meta.ts";
import { pathOf, UnknownCursorError, type Provisioned, type Entry, type UserEntry, type PhaseEntry, type ToolEntry, type CompactionEntry, type CommandEntry, type FailureEntry, type SessionLog } from "../../sessions/log.ts";
import { displayOf, lastRunOf, mediaRefsOf, MAX_CURSOR_SCAN, pageBeforeRecords, pageOfRecords, placeAnchoredCommands, runFold, runFoldPlan, withSpawnCards, windowNeedsFiles, type DisplayResolvers, type MediaRef } from "./display.ts";
import { spawnStates, type SpawnCardState, type SpawnView } from "../../sessions/spawn-state.ts";
import type { SessionSubAgentState } from "../../sessions/store.ts";
import { DANGLING_PARENT, NO_PARENT, type LogRecord } from "../../sessions/log-index.ts";
import { splitAttachmentBlock, stripLocationBlock, stripTranscriptEnvelope } from "../../agent/preprocess.ts";
import { toolDisplayName } from "../../agent/tools/display.ts";
import { extractMediaRefs, stripMediaRefs, mediaTypeForPath, refBasename, refsWithoutCopy, trimRefPath } from "../../utils/media.ts";
import { DraftStore, type DraftWrite } from "./drafts.ts";
import { FolderStore, type Folder } from "./folders.ts";
import { parseStoredName, type SessionFile, type SessionFileStore } from "./files.ts";
import { TOOL_OUTPUT_LIMIT } from "./stream.ts";
import { toolCardId } from "./types.ts";
import type { MyClawAppHistoryAttachment, MyClawAppHistoryEntry, MyClawAppHistoryPage, MyClawAppRunMeta, MyClawAppSessionSummary, MyClawAppSessionInstructionPatch, MyClawAppPendingFile, MyClawAppSessionQuotaRetryState } from "./types.ts";
import type { SessionData, SessionQuotaRetry } from "../../sessions/store.ts";

const THREAD_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Where a command's bubbles belong on screen: after the entry that was the leaf when the owner
 * sent it, and stamped with the instant he sent it.
 */
export interface CommandPlacement {
  /** The branch's leaf at admission; undefined on a thread that had no entry yet. */
  afterId?: string;
  /** When the send was admitted, ms. */
  at?: number;
}

/** The return value of `sync`, carrying the delta plus metadata. */
export interface MyClawAppSyncPage {
  entries: MyClawAppHistoryEntry[];
  leaf: string | null;
  head: string | null;
  reset?: "unknown-cursor" | "branch-switch";
  truncated?: boolean;
  /** Whether anything remains before the newest window just served (fresh page only). */
  hasMore?: boolean;
  /** Count of entries before that window; the client's next `history` cursor. */
  nextBefore?: number;
  /** The branch's last run, as `runFold` reads it now. */
  lastRun?: MyClawAppRunMeta;
  /**
   * The conversation's unsent draft, on the window that replaces the client's thread (fresh open
   * or reset) -- docs/draft-sync.md.
   */
  draft?: string;
  /** The files the composer holds, on the same window as `draft`. */
  files?: MyClawAppPendingFile[];
  /** The owner's quota-retry setting, and the wait it has armed. */
  quotaRetry: { enabled: boolean; waiting?: { at: string; attempts: number; windows: string[] } };
}

/** The return value of `runItems`: the work a folded row stood for -- docs/run-hydration.md. */
export interface MyClawAppRunItemsPage {
  entries: MyClawAppHistoryEntry[];
  /** False when the current branch no longer holds the range, or when it is implausibly wide. */
  found: boolean;
}

export interface MyClawAppSessionStore {
  resolveSessionId(owner: string, threadId: string): string;
  /**
   * Who says whether a session has a run in flight. The log cannot: a server that went down under
   * a run never wrote its end, so a run and the sub-agents it started read `running` for good.
   */
  onRunActive(check: (sessionId: string) => boolean): void;
  /**
   * The session a sub-agent session bills its runs to: whoever drove the last run, else its
   * creator. Undefined for a conversation of its own, or a session that no longer exists.
   */
  payerOf(sessionId: string): Promise<string | undefined>;
  /**
   * The conversation that owns a session's files: itself, or its parent's when the session is a
   * sub-agent's -- the thread a device shows its pictures in, and therefore where its copies go.
   */
  ownerThreadOf(sessionId: string): Promise<{ owner: string; threadId: string } | undefined>;
  list(owner: string, limit?: number): Promise<MyClawAppSessionSummary[]>;
  history(owner: string, threadId: string, limit?: number, before?: number, beforeId?: string, fold?: boolean, lazyReasoning?: boolean): Promise<MyClawAppHistoryPage>;
  /**
   * Returns entries since the client's cursor, plus the current leaf and head.
   * When the cursor is unknown or the branch diverges, returns a fresh page with `reset` set.
   */
  sync(owner: string, threadId: string, since?: string | null, clientLeaf?: string, limit?: number, fold?: boolean, lazyReasoning?: boolean): Promise<MyClawAppSyncPage>;
  /**
   * The items a folded run row stands for -- docs/run-hydration.md. `found` false is a range the
   * current branch no longer holds.
   */
  runItems(owner: string, threadId: string, fromId: string, untilId: string, lazyReasoning?: boolean): Promise<MyClawAppRunItemsPage>;
  /** One tool card's output in full; null when the session no longer holds the call. */
  toolOutput(owner: string, threadId: string, cardId: string): Promise<string | null>;
  reasoningOf(owner: string, threadId: string, bubbleId: string): Promise<string | null>;
  /**
   * Journals a slash command and the bubble it produced, so a reopened thread still shows it.
   * No-op on a thread that has no session yet: there is no history to put it in.
   *
   * `place` is where the bubbles belong on screen (see `commandAnchor`): the leaf the branch had
   * when the send was admitted, and the instant it was sent.
   */
  recordCommand(owner: string, threadId: string, input: string, output: string, details?: string, sourceId?: string, quiet?: boolean, place?: CommandPlacement): Promise<void>;
  /**
   * The entry a command sent right now belongs after: the branch's leaf, read before it runs.
   * Undefined on a thread with no session, which has no position to speak of.
   */
  commandAnchor(owner: string, threadId: string): Promise<string | undefined>;
  /**
   * Journals a run that died and the error the owner was shown, so a reopened thread still says
   * why the question got no answer. No-op on a thread that has no session yet.
   */
  recordFailure(owner: string, threadId: string, error: string, bubbleId?: string): Promise<void>;
  /** The conversation's quota-retry setting, and the wait it has armed. */
  quotaRetryOf(owner: string, threadId: string): Promise<MyClawAppSessionQuotaRetryState>;
  /** The stored retry setting alone, for the one decision that needs it before arming. */
  /** Whether this conversation waits its walls out: the retry switch, or a Siphon pin. */
  waitsForQuota(owner: string, threadId: string): Promise<boolean>;
  /** Turns it on or off; turning it off cancels a wait in the same write. */
  setQuotaRetryEnabled(owner: string, threadId: string, enabled: boolean): Promise<MyClawAppSessionQuotaRetryState>;
  /** Arms a wait, refused when the owner never turned the setting on. */
  armQuotaRetry(owner: string, threadId: string, wait: ArmedQuotaWait): Promise<boolean>;
  clearQuotaRetryPending(owner: string, threadId: string): Promise<void>;
  /** Every armed wait on disk -- conversations and sub-agents alike -- for the boot that picks them back up. */
  listQuotaWaits(): Promise<Array<ArmedQuotaWait & { sessionId: string }>>;
  /**
   * The armed wait of any session by its id, and its clearing. The tick owns both kinds of session,
   * so it reads and clears them the same way rather than through the conversation-only helpers.
   */
  pendingQuotaWaitBySession(sessionId: string): Promise<ArmedQuotaWait | undefined>;
  clearQuotaWaitBySession(sessionId: string): Promise<void>;
  /** Files the thread away, reversibly: no message is moved, deleted or snapshotted. */
  archive(owner: string, threadId: string): Promise<void>;
  unarchive(owner: string, threadId: string): Promise<void>;
  /** Files the folder and every conversation in it away, reversibly. Nothing is deleted. */
  archiveFolder(owner: string, folderId: string): Promise<void>;
  /** Puts an archived folder back, conversations included. */
  unarchiveFolder(owner: string, folderId: string): Promise<void>;
  remove(owner: string, threadId: string): Promise<void>;
  rename(owner: string, threadId: string, title: string): Promise<void>;
  /**
   * Stores what the owner has typed and not sent, so every device they own sees it. Reports whether
   * anything actually changed: the caller broadcasts only then -- docs/draft-sync.md.
   */
  setDraft(owner: string, threadId: string, text: string): Promise<DraftWrite>;
  clearDraft(owner: string, threadId: string): Promise<boolean>;
  /** Stages an uploaded file in the composer: unsent, so another device shows its chip. */
  addDraftFile(owner: string, threadId: string, file: { id: string; audioAsVoice?: boolean; durationMs?: number }): Promise<boolean>;
  removeDraftFile(owner: string, threadId: string, id: string): Promise<boolean>;
  /** The files a sent message carried leave the composer; the ones it did not are still unsent. */
  removeSentDraftFiles(owner: string, threadId: string, ids: readonly string[]): Promise<boolean>;
  /** The composer's files, resolved against the thread's own file store. */
  pendingFiles(owner: string, threadId: string): Promise<MyClawAppPendingFile[]>;
  /** Writes the pending drafts. Awaited by the adapter's shutdown, which runs before the exit. */
  flushDrafts(): Promise<void>;
  /**
   * Sets the conversation's workspace ("default" or a config.workspaces key), creating the
   * session if it does not exist yet. Throws on an unknown key.
   */
  setWorkspace(owner: string, threadId: string, workspace: string): Promise<void>;
  /** The owner's folders, in rank order. */
  folders(owner: string): Promise<Folder[]>;
  createFolder(owner: string, name: string, workspace?: string): Promise<Folder>;
  renameFolder(owner: string, folderId: string, name: string): Promise<void>;
  /** Removes the folder and unfiles its conversations. Answers how many lost their place. */
  removeFolder(owner: string, folderId: string): Promise<number>;
  /** Rewrites the folder order. Ids the owner cannot see keep their place, after the named ones. */
  reorderFolders(owner: string, folderIds: string[]): Promise<void>;
  /** Files a conversation into a folder, or out of every folder when `folderId` is null. */
  setFolder(owner: string, threadId: string, folderId: string | null): Promise<void>;
  /**
   * Applies one per-session instruction control: nested AGENTS.md toggle/unload, prompt layer
   * toggle, skill toggle, memory recall toggle. The session is peeked, mutated, persisted. Throws
   * when the conversation does not exist: the adapter turns that into a refused frame.
   */
  setInstructionPatch(owner: string, threadId: string, patch: MyClawAppSessionInstructionPatch): Promise<void>;
}

/** Long enough for a real name, short enough to stay one line in the drawer. */
export const MAX_TITLE_LENGTH = 60;

/** Thread ids come from the device and later land in file paths; keep them strictly safe. */
export function sanitizeThreadId(raw: string): string | null {
  if (THREAD_ID_PATTERN.test(raw)) return raw;
  return null;
}

const HISTORY_LIMIT = 50;
/** Maximum entries returned by sync, per docs/session-log.md §3.4 and §4.1. */
const SYNC_LIMIT = 500;
/**
 * Widest range hydration will answer. A folded row never spans more than the page it was cut
 * from, and a page is `SYNC_LIMIT` plus the turn-alignment walk, so this is generous for anything
 * this server minted. It exists for the request that was not: two ids far apart would otherwise
 * serve tens of megabytes off a single frame.
 */
const RUN_ITEMS_LIMIT = 1000;

/** How far back a card's output is looked for, in records, when the spill file is not there. */
const MAX_TOOL_SCAN = 20_000;

/**
 * How far the run fold may walk off a page before it gives up and folds the whole log instead.
 *
 * A run is a turn, and a turn of ten thousand entries is not a run, it is a session nobody
 * compacted -- which pays the old price, loudly, instead of drawing itself wrong.
 */
const MAX_RUN_SCAN = 20_000;

/** Where a fold that must cover `position` starts: the `run_start` that opened its run. */
function runSliceStart(path: readonly LogRecord[], position: number): number {
  // Clamped to a record that exists: a thread whose first message is still being written has an
  // empty branch, and a reload of it asks for the fold of a page that holds nothing. Reading
  // `path[0]` there was a crash rather than an empty page (owner, 2026-11-19: a reload of an empty
  // chat that still had a draft).
  for (let i = Math.min(Math.max(position, 0), path.length - 1); i >= 0 && i >= position - MAX_RUN_SCAN; i--) {
    if (path[i]!.type === "run_start") return Math.max(i - 1, 0);
  }
  return Math.max(0, position - MAX_RUN_SCAN);
}

/** The branch's last run, read off the records: what a delta that carries none of its entries cannot say. */
function lastRunOfRuns(path: readonly LogRecord[], runs: ReadonlyMap<string, MyClawAppRunMeta>, from: number): MyClawAppRunMeta | undefined {
  for (let i = Math.min(from, path.length - 1); i >= 0; i--) {
    const record = path[i]!;
    if (record.type !== "run_start") continue;
    const meta = runs.get(record.id);
    if (meta) return meta;
  }
  return undefined;
}

/** Where it ends: past `position`, at the end of the run that holds it. */
function runSliceEnd(path: readonly LogRecord[], position: number): number {
  for (let i = position + 1; i < path.length && i <= position + MAX_RUN_SCAN; i++) {
    const type = path[i]!.type;
    if (type === "run_end" || type === "run_start") return i + 1;
  }
  return path.length;
}

/**
 * The bare entry id behind a row id. `run-<id>` is what the client holds on a folded row, and
 * `toolOutput` already takes `t-<callId>` the same way: the wire accepts what the client has
 * rather than making it strip prefixes it did not invent.
 */
function bareEntryId(raw: string): string {
  return raw.startsWith("run-") ? raw.slice(4) : raw;
}
/**
 * How far back the newest page may reach to start on a question rather than mid-work. One
 * agentic turn is easily two hundred messages, and a page that starts inside one reads as a
 * lost message; the cap only stops a pathological turn from dragging a whole session in.
 */
const MAX_TURN_LOOKBACK = 400;

/**
 * Walks the page's first message back to the user message that opened its turn.
 *
 * A page is a count of messages, but a conversation is read in turns, and one agentic turn is
 * easily fifty tool results: cut at a fixed count, the newest page begins in the middle of the
 * work and leaves the question that caused it on the page above, which reads as a lost message
 * rather than as pagination. The walk is bounded by `lookback`, so a turn longer than that still
 * starts mid-flight instead of dragging the whole session in.
 */
function turnAlignedStart(messages: { role: string }[], rawStart: number, lookback: number): number {
  const floor = Math.max(rawStart - Math.max(lookback, 0), 0);
  let start = rawStart;
  while (start > floor && messages[start]!.role !== "user") start -= 1;
  return start;
}

function parseToolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { value: parsed };
  } catch {
    return { raw };
  }
}

/**
 * A stored turn names its attachments by server path; the id sits in the file name. Metadata
 * comes from the thread's own listing so a replayed bubble matches what the explorer shows.
 */
/** `1234 ms` in the block details. The recorder measured it; the server never decodes the file. */
function durationFrom(details: string[]): number | undefined {
  for (const detail of details) {
    const match = /^(\d+) ms$/.exec(detail.trim());
    if (match) return Number(match[1]);
  }
  return undefined;
}

function historyAttachments(entries: ReturnType<typeof splitAttachmentBlock>["attachments"], files: SessionFile[]): MyClawAppHistoryAttachment[] {
  const byId = new Map(files.map((file) => [file.id, file]));
  const out: MyClawAppHistoryAttachment[] = [];
  for (const entry of entries) {
    const parsed = parseStoredName(basename(entry.source));
    if (!parsed) continue;
    const file = byId.get(parsed.id);
    if (file) {
      const durationMs = durationFrom(entry.details);
      out.push({
        id: file.id,
        type: file.type,
        mimeType: file.mimeType,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        ...(durationMs === undefined ? {} : { durationMs }),
      });
    } else {
      const type = entry.type === "image" || entry.type === "audio" || entry.type === "video" ? entry.type : "file";
      out.push({ id: parsed.id, type, filename: parsed.filename, deleted: true });
    }
  }
  return out;
}

/**
 * An assistant turn names its media by the path the agent wrote (`MEDIA:/tmp/out.jpg`), but the
 * bytes live in the session store under a fresh id. The store copy keeps the agent's basename, so
 * a ref resolves by filename -- newest copy wins when the agent regenerated the same file. A ref
 * whose copy is gone replays as a deleted attachment rather than dead text.
 */
/**
 * One bubble's worth of a replayed turn: a thinking phase and the text it produced. A turn that
 * thought once is one phase, and the stored `segments` are the cuts of a turn that thought again
 * mid-answer -- docs/reasoning-visibility.md.
 */
interface HistoryPhase {
  reasoning?: string;
  reasoningTokens?: number;
  content: string;
}

/**
 * One attachment per content: a turn's refs first (the files its answer names), then the run's own
 * media -- and never the same bytes twice.
 *
 * A run stores what its tools produced and its answer often delivers the very same file with
 * `MEDIA:` after copying it out of the tool's scratch dir. Two refs, two copies by the store's
 * contract, and the bubble drew the voice note twice -- one player with its duration and one
 * without (2026-09-23, the starter-kit thread). `duplicates` is the store's verdict on which ids
 * are one content; the first ref to reach one wins (the answer's name), and what the run attached
 * behind it falls away. A run's media the answer does *not* name stays: screenshots a tool
 * produced beside a PDF the agent delivered ride the same bubble and are not each other's
 * duplicate.
 */
export function mediaRefAttachments(
  refs: MediaRef[],
  files: SessionFile[],
  duplicates: ReadonlyMap<string, string> = new Map(),
): MyClawAppHistoryAttachment[] {
  const used = new Set<string>();
  const drawn = new Set<string>();
  const out: MyClawAppHistoryAttachment[] = [];
  const claim = (id: string): boolean => {
    if (used.has(id)) return false;
    const content = duplicates.get(id) ?? id;
    if (drawn.has(content)) return false;
    used.add(id);
    drawn.add(content);
    return true;
  };
  for (const ref of refs) {
    const name = refBasename(ref.path);
    // The log paired this ref with the copy the run made: the id is what the device fetches, and
    // the type and the name ride the path itself, so no directory is read at all. It also resolves
    // from any thread of the owner, which is the half a filename match in one directory misses.
    if (ref.id) {
      if (!claim(ref.id)) continue;
      out.push({ id: ref.id, type: mediaTypeForPath(ref.path), filename: name });
      continue;
    }
    // listInThread sorts newest first: a regenerated file replaces the previous copy.
    const file = files.find((f) => f.filename === name && !used.has(f.id) && !(drawn.has(duplicates.get(f.id) ?? f.id)));
    if (file) {
      used.add(file.id);
      drawn.add(duplicates.get(file.id) ?? file.id);
      out.push({
        id: file.id,
        type: file.type,
        mimeType: file.mimeType,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
      });
    } else {
      out.push({ id: `media-${out.length}`, type: mediaTypeForPath(ref.path), filename: name, deleted: true });
    }
  }
  return out;
}

/** Convert SessionAttachment[] to MyClawAppHistoryAttachment[] using thread files. */
import type { SessionAttachment } from "../../sessions/store.ts";

function sessionAttachmentsToHistory(
  attachments: SessionAttachment[],
  files: SessionFile[],
): MyClawAppHistoryAttachment[] {
  const byId = new Map(files.map((f) => [f.id, f]));
  const out: MyClawAppHistoryAttachment[] = [];
  for (const att of attachments) {
    const parsed = parseStoredName(basename(att.path));
    if (!parsed) continue;
    const file = byId.get(parsed.id);
    if (file) {
      out.push({
        id: file.id,
        type: file.type,
        mimeType: file.mimeType,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
      });
    } else {
      out.push({ id: parsed.id, type: att.type, filename: parsed.filename, deleted: true });
    }
  }
  return out;
}

/** Build display resolvers for a thread's files. */
function makeResolvers(files: SessionFile[], duplicates: ReadonlyMap<string, string>): DisplayResolvers {
  return {
    attachmentsOf: (attachments) => sessionAttachmentsToHistory(attachments, files),
    attachmentsOfBlock: (entries) => historyAttachments(entries, files),
    mediaOf: (refs) => mediaRefAttachments(refs, files, duplicates),
  };
}

export class MyClawAppSessionStoreImpl implements MyClawAppSessionStore {
  /**
   * The conversation that owns a session's files: itself, or its parent's when the session is a
   * sub-agent's. A sub-agent's pictures are shown in the thread that asked for it -- the app opens
   * no conversation of its own -- so that is where its copies belong; the fetch by id finds them
   * from any thread of the owner either way (2026-09-15).
   */
  async ownerThreadOf(sessionId: string): Promise<{ owner: string; threadId: string } | undefined> {
    let current = sessionId;
    for (let hop = 0; hop < 3; hop++) {
      const segments = current.split("/");
      if (segments[0] === "my-claw-app" && segments.length >= 4) {
        return { owner: segments[segments.length - 2]!, threadId: segments[segments.length - 1]! };
      }
      const session = await this.sessionManager.read(current).catch(() => null);
      if (!session) return undefined;
      const parent = attributionParent(session);
      if (parent === current) return undefined;
      current = parent;
    }
    return undefined;
  }

  /** Nothing runs until the entry point says otherwise: a store alone has no runs. */
  private runActive: (sessionId: string) => boolean = () => false;

  onRunActive(check: (sessionId: string) => boolean): void {
    this.runActive = check;
  }

  constructor(
    private sessionManager: SessionManager,
    private files: SessionFileStore,
    /**
     * Runs after a conversation is removed, with its session id: the hook that lets the private
     * sub-agents it owns die with it (docs/subagent-navigation.md). Injected so the channel does
     * not reach into the sub-agent runner.
     */
    private onRemove?: (sessionId: string) => Promise<void>,
    /** Injected from the entry point: the adapter must not read the global config itself. */
    private isWorkspaceKey: (key: string) => boolean = () => true,
    private drafts: DraftStore = new DraftStore(),
    private folderStore: FolderStore = new FolderStore(),
  ) {}

  async setDraft(owner: string, threadId: string, text: string): Promise<DraftWrite> {
    return this.drafts.set(this.resolveSessionId(owner, threadId), text);
  }

  async clearDraft(owner: string, threadId: string): Promise<boolean> {
    return this.drafts.clear(this.resolveSessionId(owner, threadId));
  }

  /** Stages a file the device just uploaded: its bytes are in the thread's file store. */
  async addDraftFile(owner: string, threadId: string, file: { id: string; audioAsVoice?: boolean; durationMs?: number }): Promise<boolean> {
    return this.drafts.addFile(this.resolveSessionId(owner, threadId), file);
  }

  async removeDraftFile(owner: string, threadId: string, id: string): Promise<boolean> {
    return this.drafts.removeFile(this.resolveSessionId(owner, threadId), id);
  }

  /** The files a sent message carried leave the composer; the ones it did not are still unsent. */
  async removeSentDraftFiles(owner: string, threadId: string, ids: readonly string[]): Promise<boolean> {
    if (ids.length === 0) return false;
    return this.drafts.consumeFiles(this.resolveSessionId(owner, threadId), ids);
  }

  /**
   * The files the composer holds, as the wire shows them: the pending claim resolved against the
   * session's own file store, so a name, a type and a size always describe bytes that exist.
   */
  async pendingFiles(owner: string, threadId: string): Promise<MyClawAppPendingFile[]> {
    const refs = await this.drafts.filesOf(this.resolveSessionId(owner, threadId));
    if (refs.length === 0) return [];
    const stored = new Map((await this.files.list(owner, threadId)).map((file) => [file.id, file]));
    return refs.flatMap((ref): MyClawAppPendingFile[] => {
      const file = stored.get(ref.id);
      if (!file) return [];
      return [{
        id: file.id,
        filename: file.filename,
        type: file.type,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        ts: file.ts,
        ...(ref.audioAsVoice ? { audioAsVoice: true } : {}),
        ...(ref.durationMs === undefined ? {} : { durationMs: ref.durationMs }),
      }];
    });
  }

  async flushDrafts(): Promise<void> {
    return this.drafts.flush();
  }

  async payerOf(sessionId: string): Promise<string | undefined> {
    const session = await this.sessionManager.read(sessionId);
    if (!session) return undefined;
    const payer = attributionParent(session);
    return payer === sessionId ? undefined : payer;
  }

  resolveSessionId(owner: string, threadId: string): string {
    return SessionManager.resolveSessionId("my-claw-app", "dm", owner, owner, {
      threadId,
      sessionScope: "per-user",
    });
  }

  /**
   * The two numbers a row of the drawer needs, from `meta.json` when it has them.
   *
   * Opening the log instead is what this avoids: the listing walks every conversation the owner
   * ever had, and each open parses a whole JSONL file into objects and keeps it -- 214 MB on disk
   * here, several times that in memory, to draw a sidebar. A session written before the meta
   * carried these is backfilled by opening its log that once; the write that follows means the
   * next listing does not.
   */
  private async listingCounts(sessionId: string): Promise<ListingFacts> {
    // An open log outranks the file: a run in flight has appended entries the meta has not seen.
    const open = this.sessionManager.peekLog(sessionId);
    if (open) return listingFactsOf(open);
    const meta = await readMeta(sessionId).catch(() => null);
    if (meta?.promptCount !== undefined) {
      return {
        promptCount: meta.promptCount,
        ...(meta.firstUserText === undefined ? {} : { firstUserText: meta.firstUserText }),
        ...(meta.lastUserAt === undefined ? {} : { lastUserAt: meta.lastUserAt }),
      };
    }
    return listingFactsOf(await sessionLogOf(sessionId));
  }

  /** Every conversation of this owner. A cap here made the oldest ones unreachable and unsearchable. */
  async list(owner: string, limit = Number.MAX_SAFE_INTEGER): Promise<MyClawAppSessionSummary[]> {
    const ids = await this.sessionManager.listSessions(`my-claw-app/thread/${owner}/`, limit);
    // Once for the whole listing: the drawer marks every conversation holding unsent text, and a
    // per-thread lookup would await the same loaded map N times.
    const drafted = await this.drafts.drafted();
    const summaries: MyClawAppSessionSummary[] = [];
    for (const sessionId of ids) {
      // The live copy, not the file: a conversation with a run in flight must count the turn it
      // is producing, or the drawer shows a stale message count next to a thread that is moving.
      const session = await this.sessionManager.read(sessionId);
      if (!session) continue;
      const counts = await this.listingCounts(sessionId);
      const raw = counts.firstUserText;
      // Without the block, a "here, look" + photo would be titled by a server path. The transcript
      // envelope is the model's: the title takes the words, never `[Audio]:` nor its note.
      const firstText = raw ? stripTranscriptEnvelope(stripLocationBlock(splitAttachmentBlock(raw).text)) : "";
      const derived = firstText.trim().replace(/\s+/g, " ").slice(0, MAX_TITLE_LENGTH);
      // Read off the text rather than carried as a third field: the block is in the message the
      // owner sent, which is exactly what makes it strippable above.
      const hadLocation = raw !== undefined && stripLocationBlock(raw) !== raw;
      const title = session.title?.trim() || derived || (hadLocation ? "(location)" : "(new conversation)");
      summaries.push({
        threadId: sessionId.slice(sessionId.lastIndexOf("/") + 1),
        title,
        messageCount: counts.promptCount,
        createdAt: session.createdAt,
        lastActiveAt: session.lastActiveAt,
        // A meta written before the field existed has only the session's own clock to offer.
        lastMessageAt: counts.lastUserAt ?? session.lastActiveAt,
        ...(session.archivedAt ? { archived: true } : {}),
        ...(session.folderId ? { folderId: session.folderId } : {}),
        workspace: session.workspace ?? "default",
        ...(drafted.has(sessionId) ? { hasDraft: true } : {}),
        ...(session.quotaRetry?.enabled === true ? { quotaRetry: true } : {}),
      });
    }
    // The last message sent orders the list, not the log's clock: a run answering in another
    // conversation would otherwise lift it above the one the owner just wrote in.
    return summaries.sort((left, right) => (left.lastMessageAt < right.lastMessageAt ? 1 : left.lastMessageAt > right.lastMessageAt ? -1 : 0));
  }

  /**
   * The refs of a window whose bytes still want a copy in the store, and the copies that make
   * them resolvable.
   *
   * A ref is resolved by file name on every replay, and its copy is made once, when the turn is
   * sent. A copy that failed -- a path wrongly read, a file that came back -- left the thread
   * saying "deleted" about bytes nobody lost, for good. While the file is still where the agent
   * wrote it, one stat and one copy put that right (2026-09-16).
   */
  /**
   * The display resolvers for a window: the copies it can resolve to, and which of them are one
   * content under two names. Healed refs land first so the comparison sees them (the answer's
   * `MEDIA:` copy is usually written while the run's own is older).
   */
  /**
   * Where the run fold for a page of the branch has to start and end.
   *
   * The fold is a left-to-right machine over a branch, so a page needs the run it opens inside:
   * the marker that started it (and the turn that triggered it, for a run that died having written
   * nothing) on the left, and the end of the run it ends inside on the right. Both walks are over
   * the index and both are bounded -- a run longer than the bound is not a run, it is a session
   * without compaction.
   */
  private async runFoldNear(log: SessionLog, path: readonly LogRecord[], from: number, to: number): Promise<Map<string, MyClawAppRunMeta>> {
    const start = runSliceStart(path, from);
    const end = runSliceEnd(path, Math.max(to - 1, 0));
    if (start === 0 && end >= path.length) {
      // No marker bounds the page: there is nothing to fold against but the branch itself.
      return runFold(await log.all() as Entry[], this.runActive(log.sessionId));
    }
    return runFold(await log.entriesIn(path.slice(start, end)), this.runActive(log.sessionId));
  }

  /** The fold for a delta, anchored on the runs its own entries belong to. */
  private async runFoldAround(log: SessionLog, path: readonly LogRecord[], delta: readonly Entry[], lastPosition: number): Promise<Map<string, MyClawAppRunMeta>> {
    const ids = new Set(delta.map((entry) => entry.id));
    let from = Math.min(lastPosition, path.length - 1);
    for (let i = from; i >= 0 && i >= from - MAX_RUN_SCAN; i--) {
      if (ids.has(path[i]!.id)) from = i;
    }
    return this.runFoldNear(log, path, from, Math.max(lastPosition + 1, from + 1));
  }

  /**
   * The cards the spawn states revise, and their states -- read without the rest of the log.
   *
   * Two small sets, and both are found from the index alone: the states are `spawn_state` records,
   * and the cards are the `spawn` / `send` / `delegate_browser_task` tool entries, which the index
   * flags by name as they are written. Everything else in a conversation of 46 000 entries is
   * irrelevant to drawing a child's card, and none of it is read.
   */
  private async spawnViewFor(log: SessionLog, window: readonly Entry[]): Promise<SpawnView> {
    const facts = await this.spawnFacts(log);
    // A pre-log `spawn` rode its tool entry, and the window is where those still are: they act as
    // the floor, exactly as `spawnStates` reads them.
    const inline = window.filter((entry) => entry.type === "tool" && entry.spawn !== undefined);
    const folded = inline.length === 0 ? facts.states : spawnStates([...inline]);
    if (inline.length > 0) for (const [callId, state] of spawnStates(inline)) if (!folded.has(callId)) folded.set(callId, state);
    const carded = new Set<string>(facts.carded);
    for (const entry of window) if (entry.type === "tool") carded.add(entry.callId);
    const live = this.runActive;
    const out = new Map<string, SpawnCardState>();
    for (const [callId, state] of folded) {
      out.set(callId, state.status === "running" && !live(state.subagentId) ? { ...state, status: "interrupted" } : state);
    }
    return { states: out, carded };
  }

  /** The spawn cards of the whole log, keyed by call id: what a delta's states stand in for. */
  private async spawnCardsOf(log: SessionLog): Promise<Map<string, Entry>> {
    return (await this.spawnFacts(log)).cards;
  }

  /**
   * The spawn states and cards of a conversation, read once per log length.
   *
   * A page asks for both, twice over (the view, then the card a delta's state stands in for), and
   * they only change when an entry is appended -- which the count says. A conversation with a
   * hundred children otherwise pays two reads of a hundred entries on every page.
   */
  private async spawnFacts(log: SessionLog): Promise<{ states: Map<string, SessionSubAgentState>; cards: Map<string, Entry>; carded: Set<string> }> {
    const key = log.sessionId;
    const cached = this.spawnCache.get(key);
    if (cached && cached.count === log.count()) return cached.facts;
    const { states: stateRecords, cards: cardRecords } = log.spawnRecords();
    const [stateEntries, cardEntries] = await Promise.all([log.entriesIn(stateRecords), log.entriesIn(cardRecords)]);
    const cards = new Map<string, Entry>();
    const carded = new Set<string>();
    for (const entry of cardEntries) {
      if (entry.type !== "tool") continue;
      carded.add(entry.callId);
      if (!cards.has(entry.callId)) cards.set(entry.callId, entry);
    }
    const facts = { states: spawnStates(stateEntries), cards, carded };
    this.spawnCache.set(key, { count: log.count(), facts });
    return facts;
  }

  /**
   * Spawn facts by session, keyed on the log length they were read at.
   *
   * Bounded on purpose: a cache miss costs two reads of a handful of entries, so keeping more than
   * the handful of conversations a device actually moves between buys nothing.
   */
  private spawnCache = new Map<string, { count: number; facts: { states: Map<string, SessionSubAgentState>; cards: Map<string, Entry>; carded: Set<string> } }>();

  /**
   * How a cursor the index cannot place by id is resolved: a tool card's `t-<callId>` and a
   * command's send id name fields the byte map does not carry, so the records of that one type are
   * read backwards, in a bounded window, until one matches.
   *
   * What it answers is where the page has to end: the matched record, or -- for a command, which
   * sits on screen right after the entry it was typed under -- that entry's position. Paging back
   * from a command bubble asks for what is older than the thing it follows.
   */
  private async cursorMatcher(log: SessionLog, path: readonly LogRecord[], beforeId: string): Promise<(position: number) => number | undefined> {
    const isToolCard = beforeId.startsWith("t-");
    const byId = /^[0-9a-f-]{36}$/.test(beforeId) || beforeId.startsWith("run-");
    if (byId) return () => undefined;
    const callId = isToolCard ? beforeId.slice(2) : undefined;
    const sourceId = isToolCard ? undefined : beforeId.startsWith("cmd-") ? beforeId.slice(4) : beforeId;
    const candidates: number[] = [];
    for (let i = path.length - 1; i >= 0 && i >= path.length - MAX_CURSOR_SCAN && candidates.length < 400; i--) {
      const type = path[i]!.type;
      if (isToolCard ? type === "tool" : type === "command") candidates.push(i);
    }
    const positionOf = new Map(candidates.map((position) => [path[position]!.id, position]));
    const positionOfEntry = new Map(path.map((record, position) => [record.id, position]));
    const hits = new Map<number, number>();
    for (const entry of await log.entriesIn(candidates.map((position) => path[position]!))) {
      const position = positionOf.get(entry.id);
      if (position === undefined) continue;
      if (entry.type === "tool" && callId !== undefined && entry.callId === callId) hits.set(position, position);
      if (entry.type === "command" && sourceId !== undefined && (entry.sourceId || entry.id) === sourceId) {
        const anchor = entry.afterId !== undefined ? positionOfEntry.get(entry.afterId) : undefined;
        hits.set(position, anchor ?? position);
      }
    }
    return (position: number) => hits.get(position);
  }

  private async resolversFor(
    owner: string,
    threadId: string,
    window: readonly Entry[],
  ): Promise<{ resolvers: DisplayResolvers; files: SessionFile[] }> {
    const stored = windowNeedsFiles(window) ? await this.files.list(owner, threadId) : [];
    const healed = stored.length > 0 ? await this.recoverRefs(owner, threadId, window, stored) : [];
    const files = healed.length > 0 ? [...stored, ...healed] : stored;
    const duplicates = files.length > 0 ? await this.files.duplicatesAmong(owner, threadId) : new Map<string, string>();
    return { resolvers: makeResolvers(files, duplicates), files };
  }

  private async recoverRefs(
    owner: string,
    threadId: string,
    window: readonly Entry[],
    stored: readonly SessionFile[],
  ): Promise<SessionFile[]> {
    const names = new Set(stored.map((file) => file.filename));
    const refs = refsWithoutCopy(mediaRefsOf(window), names);
    if (refs.length === 0) return [];
    const recovered: SessionFile[] = [];
    for (const ref of refs) {
      const path = trimRefPath(ref.path);
      if (!existsSync(path)) continue;
      try {
        const file = await this.files.saveFromPath(owner, threadId, path);
        names.add(file.filename);
        recovered.push(file);
        await myClawAppLog("info", "attachment recovered from the path the agent wrote", {
          owner,
          threadId,
          path,
          id: file.id,
        });
      } catch {
        // Still unreadable: the next replay tries again, and the ref keeps saying it is missing.
      }
    }
    return recovered;
  }

  async history(
    owner: string,
    threadId: string,
    limit = HISTORY_LIMIT,
    before = 0,
    beforeId?: string,
    fold = false,
    lazyReasoning = false,
  ): Promise<MyClawAppHistoryPage> {
    // Reading the file here would replay a thread as it stood before the current turn started,
    // and the app replaces what is on screen with what this returns: the question just sent and
    // the cards already streamed would vanish until the run ends.
    const sessionId = this.resolveSessionId(owner, threadId);
    // The newest page only, and even when there is no session yet: a thread whose first message is
    // still being written is exactly where a draft matters most.
    const draft = before ? "" : await this.drafts.textOf(sessionId);
    // Same page rule as the text: the files ride the newest page, and a page reaching backwards
    // has no business carrying a composer.
    const staged = before ? [] : await this.pendingFiles(owner, threadId);
    const session = await this.sessionManager.read(sessionId);
    if (!session) {
      return {
        entries: [],
        hasMore: false,
        nextBefore: before,
        ...(draft ? { draft } : {}),
        ...(staged.length ? { files: staged } : {}),
      };
    }

    // The branch as positions, straight off the index: the page is a range of them, and only the
    // entries inside that range are ever read -- docs/session-log.md. The display shows everything,
    // including what a compaction stands for.
    const log = await sessionLogOf(sessionId);
    const path = log.pathRecords();
    // A thread whose first message is still being written has no entry yet: nothing to page over,
    // but the composer is still there.
    if (path.length === 0) {
      return {
        entries: [],
        hasMore: false,
        nextBefore: before,
        ...(draft ? { draft } : {}),
        ...(staged.length ? { files: staged } : {}),
      };
    }

    // Pagination: a page aligns on turn boundaries. `beforeId` is the client's oldest held entry
    // (or a tool call id, or a send id: three shapes the index does not carry, and the reason the
    // matcher below reads the records of the one type that could hold it).
    const page = beforeId
      ? pageBeforeRecords(path, beforeId, limit, before, await this.cursorMatcher(log, path, beforeId))
      : { ...pageOfRecords(path, limit, before), honoured: false as const };
    // Commands go back to the place they were typed in before anything reads the window: the page
    // is what the owner sees, and a command journalled after its own effect would otherwise close
    // it -- `placeAnchoredCommands`.
    const window = placeAnchoredCommands(await log.entriesIn(path.slice(page.from, page.to)));

    // List thread files for attachment resolution: what a media ref resolves to, asked of the
    // refs themselves -- a tool's pictures ride the run's end marker, with no `MEDIA:` anywhere
    // (2026-09-15).
    const { resolvers, files } = await this.resolversFor(owner, threadId, window);

    // Folded over the runs this page touches, not over the whole branch: a card whose child
    // settled pages ago still reads as settled, and a page that starts mid-run still tags its
    // entries with the run they belong to (docs/run-grouping.md).
    const runs = await this.runFoldNear(log, path, page.from, page.to);
    // A finished run travels as its header when the client asked for that -- docs/run-hydration.md.
    const plan = fold ? runFoldPlan(window, runs) : undefined;
    const spawn = await this.spawnViewFor(log, window);
    const entries = displayOf(window, resolvers, TOOL_OUTPUT_LIMIT, spawn, files, runs, plan, lazyReasoning);
    return {
      entries,
      hasMore: page.hasMore,
      nextBefore: page.nextBefore,
      ...(beforeId !== undefined ? { beforeIdHonoured: page.honoured } : {}),
      ...(draft ? { draft } : {}),
      ...(staged.length ? { files: staged } : {}),
    };
  }

  /**
   * Returns entries since the client's cursor, or a fresh page when the cursor is unknown or
   * the branch diverges. This is the delta sync that replaces full history reload on reconnect.
   */
  async sync(
    owner: string,
    threadId: string,
    since?: string | null,
    clientLeaf?: string,
    limit = SYNC_LIMIT,
    fold = false,
    lazyReasoning = false,
  ): Promise<MyClawAppSyncPage> {
    const sessionId = this.resolveSessionId(owner, threadId);
    // One map read behind an already-resolved promise, paid on every sync so the code has a
    // single shape: only the window that replaces the client's thread ever spreads it.
    const draft = await this.drafts.textOf(sessionId);
    const session = await this.sessionManager.read(sessionId);
    if (!session) {
      // No session yet: nothing to sync. A thread the owner wrote in before its first message
      // still has a draft, and an empty answer that dropped it would lose it for good.
      const staged = await this.pendingFiles(owner, threadId);
      return {
        entries: [],
        leaf: null,
        head: null,
        ...(draft ? { draft } : {}),
        ...(staged.length ? { files: staged } : {}),
        quotaRetry: { enabled: false },
      };
    }

    const log = await sessionLogOf(sessionId);
    const serverLeaf = log.leaf();
    const head = log.head();
    const path = log.pathRecords();

    // Effective limit, capped at SYNC_LIMIT
    const effectiveLimit = Math.min(Math.max(limit ?? SYNC_LIMIT, 1), SYNC_LIMIT);

    // Detect branch switch: the client's leaf is not on the path to the server's leaf
    let reset: "unknown-cursor" | "branch-switch" | undefined;
    if (clientLeaf && serverLeaf && clientLeaf !== serverLeaf) {
      if (!path.some((record) => record.id === clientLeaf)) reset = "branch-switch";
    }

    let delta: Entry[];
    // True when the answer replaces the client's held thread (fresh open or a reset): this is
    // the newest page, so it also carries the paging cursor the client needs to walk back -
    // the delta path leaves the client's own cursor standing, so only the replaced window gets one.
    let freshWindow = false;
    let windowFrom = 0;
    let windowTo = path.length;
    let lastPosition = path.length - 1;
    if (reset === "branch-switch" || since === undefined || since === null) {
      // Fresh page: the newest window of the branch, aligned on a turn like a history page is.
      // A flat slice cuts wherever the count falls, and one agentic turn is easily 300 entries:
      // an opened thread then starts on a tool card whose question sits above the window, which
      // reads as a run that came from nowhere.
      const page = pageOfRecords(path, effectiveLimit, 0);
      windowFrom = page.from;
      windowTo = page.to;
      delta = await log.entriesIn(path.slice(windowFrom, windowTo));
      if (since === undefined || since === null) reset = undefined; // Not a reset, just a fresh open
      freshWindow = true;
    } else {
      // Try to get delta since the cursor
      try {
        const records = log.recordsSince(since);
        // Only a delta can be truncated, and the cut is on positions: the client's own cursor
        // stands, so the answer only carries the newest end of a burst it fell behind on.
        const kept = records.length > effectiveLimit ? records.slice(-effectiveLimit) : records;
        delta = await log.entriesIn(kept);
        lastPosition = kept.length > 0 ? kept[kept.length - 1]!.index : path.length - 1;
      } catch (err) {
        if (err instanceof UnknownCursorError) {
          reset = "unknown-cursor";
          const page = pageOfRecords(path, effectiveLimit, 0);
          windowFrom = page.from;
          windowTo = page.to;
          delta = await log.entriesIn(path.slice(windowFrom, windowTo));
          freshWindow = true;
        } else {
          throw err;
        }
      }
    }

    // Only a delta can be truncated. A fresh window is a whole page by construction, and the
    // turn alignment above can push it past the limit: flagging that as truncated would send the
    // client asking for a forward delta it already holds, instead of paging backwards.
    const truncated = !freshWindow && delta.length > effectiveLimit;
    if (truncated) delta = delta.slice(-effectiveLimit);
    const windowLength = freshWindow ? windowTo - windowFrom : delta.length;

    // A state entry the client cannot draw becomes the card it revised, before anything else looks
    // at the delta -- including the attachment scan, which now sees a tool entry rather than an
    // annotation.
    // The window as it was *before* that substitution is what the fold reasons about: an injected
    // card comes from another position on the branch, and folding it into a group here would put
    // it outside the range the summary claims -- hydration would then never hand it back.
    const foldWindow = delta;
    // A command goes back where the owner typed it before anything draws the delta: an entry
    // journalled minutes after its own effect would otherwise land under it, on the very frame that
    // delivers it -- `placeAnchoredCommands`.
    const withCards = placeAnchoredCommands(withSpawnCards(delta, await this.spawnCardsOf(log)));

    // Resolve attachments for display
    const { resolvers, files } = await this.resolversFor(owner, threadId, withCards);
    // The run fold covers the runs this answer touches, so entries of a delta that starts mid-run
    // still carry their run: the client folds them under the right header even when the
    // `run_start` marker itself predates the cursor.
    const runs = freshWindow
      ? await this.runFoldNear(log, path, windowFrom, windowTo)
      : await this.runFoldAround(log, path, foldWindow, lastPosition);
    // Only the window that replaces the client's thread folds. A delta is work the client is
    // watching arrive, item by item, and its runs are usually the ones still running -- which
    // never fold anyway. Folding a delta would also have to reason about what the client already
    // holds, since the run it continues is half on screen.
    const plan = fold && freshWindow ? runFoldPlan(foldWindow, runs) : undefined;
    const entries = displayOf(withCards, resolvers, TOOL_OUTPUT_LIMIT, await this.spawnViewFor(log, withCards), files, runs, plan, lazyReasoning);
    const lastRun = lastRunOfRuns(path, runs, Math.max(lastPosition, 0));

    const branchLength = path.length;
    // The files of the composer come back with the same answer as its text, and only with that
    // one: a delta is work arriving, not a page.
    const staged = freshWindow ? await this.pendingFiles(owner, threadId) : [];
    return {
      entries,
      leaf: serverLeaf,
      head,
      ...(reset ? { reset } : {}),
      ...(truncated ? { truncated } : {}),
      // The window that replaces the client's held thread is the newest page: it carries the
      // paging cursor so the client knows older work exists and where to ask for it --
      // docs/session-log.md. A delta leaves the client's own cursor standing, or it would march
      // ahead of what the client actually holds.
      ...(freshWindow && !truncated
        ? { hasMore: windowLength < branchLength, nextBefore: branchLength - windowLength }
        : {}),
      ...(lastRun ? { lastRun } : {}),
      // The window that replaces the client's thread is where its draft comes back: a delta is
      // work the client is watching arrive, and it must never overwrite text typed here.
      ...(freshWindow && draft ? { draft } : {}),
      ...(staged.length ? { files: staged } : {}),
      // The setting travels on every answer: it can be turned on from another device while this
      // one is reading a delta, and the pill has to appear without a reload.
      quotaRetry: this.quotaRetryPayload(session),
    };
  }

  /**
   * The work a folded row stood for, fetched when the reader opens the group.
   *
   * The other half of the fold, and the same trade `toolOutput` already makes: the page carries a
   * header, whoever opens it pays for the items. Addressed by the range the row itself carries and
   * not by a run id, because a run cut by a page boundary folds into one row per page -- answering
   * with the whole run would hand back items the client already holds and splice them twice.
   *
   * `found` false rather than a partial answer when the range is gone (a compaction dropped the
   * turn, a rewind moved to another branch): the group then says so and stays collapsed, which is
   * recoverable. Silently emptying itself is not.
   */
  async runItems(owner: string, threadId: string, fromId: string, untilId: string, lazyReasoning = false): Promise<MyClawAppRunItemsPage> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.read(sessionId);
    if (!session) return { entries: [], found: false };

    const log = await sessionLogOf(sessionId);
    const path = log.pathRecords();
    // The row id or the bare entry id, like `toolOutput` takes `t-<callId>` or the call id: the
    // client holds `run-<id>` on the row and a bare id in `lastId`, and should not have to know
    // which of the two the wire wants.
    const from = bareEntryId(fromId);
    const until = bareEntryId(untilId);
    const start = path.findIndex((entry) => entry.id === from);
    const end = path.findIndex((entry) => entry.id === until);
    if (start < 0 || end < start) return { entries: [], found: false };
    // No row this server minted spans more than a page. A wider range is a client asking for the
    // session in one frame, and answering it would serve tens of megabytes off one request.
    if (end - start + 1 > RUN_ITEMS_LIMIT) return { entries: [], found: false };

    const window = await log.entriesIn(path.slice(start, end + 1));
    const { resolvers, files } = await this.resolversFor(owner, threadId, window);
    // Folded over the runs this row touches, for the same reasons a page is: a child spawned inside
    // this run may have settled long after it, and the run meta must be the one the header shows.
    const runs = await this.runFoldNear(log, path, start, end + 1);
    const entries = displayOf(window, resolvers, TOOL_OUTPUT_LIMIT, await this.spawnViewFor(log, window), files, runs, undefined, lazyReasoning);
    return { entries, found: true };
  }

  /**
   * One tool card's output, whole, straight out of the session.
   *
   * The cards themselves are pushed clipped: a thread's history would otherwise carry every byte
   * every tool ever printed, on every reconnect, for the sake of the few a reader opens. This is
   * the other half of that trade, and it is a read of what is already on disk -- nothing is kept
   * in memory for it.
   *
   * Null when the session no longer holds the call: a compaction can drop the turn it belonged
   * to, and the card outlives it.
   */
  async toolOutput(owner: string, threadId: string, cardId: string): Promise<string | null> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.read(sessionId);
    if (!session) return null;
    // cardId = "t-" + callId per toolCardId()
    const callId = cardId.startsWith("t-") ? cardId.slice(2) : cardId;
    const log = await sessionLogOf(sessionId);
    // The spill is named after the call id, so the file answers before any entry is looked at.
    const spilled = await readToolOutput(sessionId, callId);
    if (spilled !== null) return spilled;
    // A card is named by its call id, which the index does not carry: the tool entries are read
    // backwards from the newest, in batches, and the walk stops at the first match. Opening a card
    // is a reader's action on work that is almost always recent.
    const positions: number[] = [];
    for (let i = log.count() - 1; i >= 0 && i >= log.count() - MAX_TOOL_SCAN; i--) {
      if (log.recordAt(i).type === "tool") positions.push(i);
    }
    for (let at = 0; at < positions.length; at += 128) {
      const records: LogRecord[] = [];
      for (const position of positions.slice(at, at + 128)) records.push(log.recordAt(position));
      for (const entry of await log.entriesIn(records)) {
        if (entry.type !== "tool" || entry.callId !== callId) continue;
        // No spill, or a file that is gone: the inline extract is what the card already showed.
        if (entry.output) return entry.output;
        // Settled as an error or abort before any output was produced. For a `spawn` card that is
        // the child's own ending, which lands well after this entry was written.
        const spawn = entry.spawn ?? (await this.spawnViewFor(log, [entry])).states.get(callId);
        return spawn?.status === "error" || spawn?.status === "aborted" ? (spawn.error ?? "") : "";
      }
    }
    return null;
  }

  /** The reasoning of one bubble, which a page leaves out past `REASONING_INLINE_LIMIT`. */
  async reasoningOf(owner: string, threadId: string, bubbleId: string): Promise<string | null> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.read(sessionId);
    if (!session) return null;
    const log = await sessionLogOf(sessionId);
    const entry = await log.entryById(bubbleId);
    return entry?.type === "phase" && entry.reasoning ? entry.reasoning : null;
  }

  /**
   * `bubbleId` is the bubble the error is already on screen in, when a streamer painted one. The
   * entry then carries that id, so a page replaces the bubble instead of adding a second copy of
   * the same error below the thread -- docs/bubble-identity.md. An id the log already holds is
   * refused by `append`, and the entry keeps one of its own: a duplicate error is a nuisance, a
   * lost failure entry is a question with nothing under it.
   */
  async recordFailure(owner: string, threadId: string, error: string, bubbleId?: string): Promise<void> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.peek(sessionId);
    if (!session) return;
    // An empty error is not journalled: there is nothing to show and nothing to explain.
    const text = error.trim();
    if (!text) return;
    const log = await sessionLogOf(sessionId);
    const entry: Provisioned<FailureEntry> = {
      type: "failure",
      prompt: false,
      error: text.slice(0, FAILURE_TEXT_LIMIT),
    };
    try {
      log.append<FailureEntry>(entry, bubbleId);
    } catch {
      log.append<FailureEntry>(entry);
    }
    await this.sessionManager.persist(sessionId);
  }

  /**
   * The quota-retry setting of one conversation, as the wire carries it.
   *
   * `enabled` is the owner's decision and survives a run that recovered on its own; `waiting` is
   * armed only when a run actually died on a spent quota and the provider published a reset. The
   * two are read together because the menu shows the switch and the thread shows the wait.
   */
  private quotaRetryPayload(session: SessionData): MyClawAppSyncPage["quotaRetry"] {
    const pending = session.quotaRetry?.pending;
    return {
      enabled: session.quotaRetry?.enabled === true,
      ...(pending
        ? {
            waiting: {
              at: pending.at,
              attempts: pending.attempts,
              windows: pending.windows,
              ...(pending.provider ? { provider: pending.provider } : {}),
            },
          }
        : {}),
    };
  }

  async quotaRetryOf(owner: string, threadId: string): Promise<MyClawAppSessionQuotaRetryState> {
    const session = await this.sessionManager.read(this.resolveSessionId(owner, threadId));
    return {
      type: "session.quotaRetry.state",
      threadId,
      ...(session ? this.quotaRetryPayload(session) : { enabled: false }),
    };
  }

  async pendingQuotaWaitBySession(sessionId: string): Promise<ArmedQuotaWait | undefined> {
    const meta = await readMeta(sessionId).catch(() => null);
    // A pending wait only exists while something holds it: the switch or a Siphon pin. Asking the
    // switch here would have dropped every wait a pin armed (docs/siphon.md).
    return meta?.quotaRetry?.pending;
  }

  async clearQuotaWaitBySession(sessionId: string): Promise<void> {
    const session = await this.sessionManager.peek(sessionId);
    if (!session?.quotaRetry) return;
    const next: SessionQuotaRetry = { ...session.quotaRetry };
    delete next.pending;
    session.quotaRetry = next;
    await this.sessionManager.persist(session.id);
  }

  /** Whether this conversation waits its walls out: the retry switch, or a Siphon pin. */
  async waitsForQuota(owner: string, threadId: string): Promise<boolean> {
    const session = await this.sessionManager.read(this.resolveSessionId(owner, threadId));
    return session ? waitsForQuotaOf(session) : false;
  }

  /** Turning it off is also what cancels a wait: one switch, one meaning. */
  async setQuotaRetryEnabled(owner: string, threadId: string, enabled: boolean): Promise<MyClawAppSessionQuotaRetryState> {
    // `peek`, like every other mutator here: `read` leaves a session it had to load out of the
    // cache, and `persist` writes the cache. A conversation that was cold when the owner flipped
    // the switch therefore answered "on" and stored nothing, and the next sync put it back to
    // off. Reading a session only to look at it can stay on `read`; touching it cannot.
    const session = await this.sessionManager.peek(this.resolveSessionId(owner, threadId));
    if (!session) return { type: "session.quotaRetry.state", threadId, enabled: false };
    const next: SessionQuotaRetry = { ...(session.quotaRetry ?? {}), enabled };
    if (!enabled) delete next.pending;
    session.quotaRetry = next;
    await this.sessionManager.persist(session.id);
    return { type: "session.quotaRetry.state", threadId, ...this.quotaRetryPayload(session) };
  }

  /** Arms the wait the bridge decided on. Does nothing when the owner never turned it on. */
  async armQuotaRetry(
    owner: string,
    threadId: string,
    wait: ArmedQuotaWait,
  ): Promise<boolean> {
    const session = await this.sessionManager.peek(this.resolveSessionId(owner, threadId));
    if (!session || !waitsForQuotaOf(session)) return false;
    // The switch keeps its own value: a pin arming a wait must not turn a setting on behind the
    // owner's back, or turning the pin off would leave the switch lit (docs/siphon.md).
    session.quotaRetry = { ...(session.quotaRetry ?? {}), pending: wait };
    await this.sessionManager.persist(session.id);
    return true;
  }

  async clearQuotaRetryPending(owner: string, threadId: string): Promise<void> {
    const session = await this.sessionManager.peek(this.resolveSessionId(owner, threadId));
    if (!session?.quotaRetry?.pending) return;
    const next: SessionQuotaRetry = { ...session.quotaRetry };
    delete next.pending;
    session.quotaRetry = next;
    await this.sessionManager.persist(session.id);
  }

  /**
   * Every armed wait on disk, read at boot so a restart does not lose one.
   *
   * The pending wait lives in the session's own meta, which is why this scans rather than keeping
   * a second index that could disagree with it. A deleted conversation takes its wait with it.
   */
  async listQuotaWaits(): Promise<Array<ArmedQuotaWait & { sessionId: string }>> {
    const ids = [
      ...(await this.sessionManager.listSessions("my-claw-app/thread/")),
      // A sub-agent arms its own wait on its own session -- docs/quota-retry.md. The runner writes
      // it, the tick here fires it, and neither keeps a second index that could disagree.
      ...(await this.sessionManager.listSessions("subagent/")),
    ];
    const waits: Array<ArmedQuotaWait & { sessionId: string }> = [];
    for (const id of ids) {
      const meta = await readMeta(id).catch(() => null);
      const pending = meta?.quotaRetry?.pending;
      if (!pending) continue;
      waits.push({ sessionId: id, ...pending });
    }
    return waits;
  }

  async recordCommand(owner: string, threadId: string, input: string, output: string, details?: string, sourceId?: string, quiet = false, place?: CommandPlacement): Promise<void> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.peek(sessionId);
    if (!session) return;
    const log = await sessionLogOf(sessionId);
    log.append<CommandEntry>({
      type: "command",
      prompt: false,
      input,
      output,
      ...(details ? { details } : {}),
      ...(sourceId ? { sourceId } : {}),
      ...(quiet ? { quiet } : {}),
      ...(place?.afterId ? { afterId: place.afterId } : {}),
      ...(place?.at !== undefined ? { anchorTs: place.at } : {}),
    });
    await this.sessionManager.persist(sessionId);
  }

  /**
   * Where a command the owner just sent belongs on screen: the leaf the branch holds right now.
   *
   * Read at admission, before the command runs. A `/compact` waits for the run in flight and only
   * answers minutes later, and a command journalled then takes the end of the file -- after the
   * run, after the boundary it wrote, after the messages queued behind it. The bubble belongs
   * where it was typed, so the anchor is captured now and handed to `recordCommand`.
   */
  async commandAnchor(owner: string, threadId: string): Promise<string | undefined> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.peek(sessionId);
    if (!session) return undefined;
    const log = await sessionLogOf(sessionId);
    return log.leaf() ?? undefined;
  }

  /**
   * Files the conversation away without touching a single message. Nothing is moved and
   * nothing is snapshotted: the thread simply leaves the main list, and `unarchive` puts it
   * back exactly as it was.
   */
  async archive(owner: string, threadId: string): Promise<void> {
    await this.setArchived(owner, threadId, new Date().toISOString());
  }

  async unarchive(owner: string, threadId: string): Promise<void> {
    await this.setArchived(owner, threadId, undefined);
  }

  private async setArchived(owner: string, threadId: string, at: string | undefined): Promise<void> {
    const sessionId = this.resolveSessionId(owner, threadId);
    // Filing away a thread that was never opened would create an empty one, the way naming does.
    const session = await this.sessionManager.peek(sessionId);
    if (!session) throw new Error("conversation not found");
    if (at) session.archivedAt = at;
    else {
      delete session.archivedAt;
      // Bringing one conversation out of an archived folder brings the folder back: it was filed
      // away as a unit, and a session restored into a folder the drawer does not draw is a row
      // neither list shows. Restoring the cabinet is the one answer that loses nothing.
      if (session.folderId) {
        const folder = (await this.folderStore.list(owner)).find((entry) => entry.id === session.folderId);
        if (folder?.archivedAt) await this.unarchiveFolder(owner, folder.id);
      }
    }
    await this.sessionManager.persist(sessionId);
  }

  /**
   * Files a folder and everything in it away. The conversations are written first: a crash
   * between the two leaves them archived under a folder that is still drawn -- an empty section
   * -- rather than active under one that is not, which is a row no list shows.
   */
  async archiveFolder(owner: string, folderId: string): Promise<void> {
    if (!(await this.folderStore.list(owner)).some((folder) => folder.id === folderId)) {
      throw new Error("folder not found");
    }
    const at = new Date().toISOString();
    for (const sessionId of await this.ownerSessionIds(owner)) {
      const session = await this.sessionManager.peek(sessionId);
      if (!session || session.folderId !== folderId || session.archivedAt) continue;
      session.archivedAt = at;
      await this.sessionManager.persist(sessionId);
    }
    await this.folderStore.archive(owner, folderId);
  }

  /** Puts an archived folder back, conversations included -- all of them, even one archived on its own before the folder was. */
  async unarchiveFolder(owner: string, folderId: string): Promise<void> {
    await this.folderStore.unarchive(owner, folderId);
    for (const sessionId of await this.ownerSessionIds(owner)) {
      const session = await this.sessionManager.peek(sessionId);
      if (!session || session.folderId !== folderId || !session.archivedAt) continue;
      delete session.archivedAt;
      await this.sessionManager.persist(sessionId);
    }
  }

  async remove(owner: string, threadId: string): Promise<void> {
    const sessionId = this.resolveSessionId(owner, threadId);
    await this.sessionManager.deleteSession(sessionId);
    await this.onRemove?.(sessionId);
  }

  /**
   * Names a conversation, or hands it back to the automatic title when given nothing. The
   * session has to exist: naming a thread that was never opened would create an empty one that
   * then shows up in the list.
   */
  async rename(owner: string, threadId: string, title: string): Promise<void> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.peek(sessionId);
    if (!session) throw new Error("conversation not found");
    const clean = title.trim().replace(/\s+/g, " ").slice(0, MAX_TITLE_LENGTH);
    if (clean) session.title = clean;
    else delete session.title;
    await this.sessionManager.persist(sessionId);
  }

  async setWorkspace(owner: string, threadId: string, workspace: string): Promise<void> {
    if (!this.isWorkspaceKey(workspace)) throw new Error(`unknown workspace: ${workspace}`);
    const sessionId = this.resolveSessionId(owner, threadId);
    const key = workspace === "default" ? undefined : workspace;
    // A new conversation is created here with the chosen workspace: the + button picks a
    // workspace before the first message exists. An existing one is switched on the spot.
    const session = await this.sessionManager.getOrCreateWithMeta(sessionId, "my-claw-app", "dm", key);
    if (key) session.workspace = key;
    else delete session.workspace;
    await this.sessionManager.persist(sessionId);
  }

  async folders(owner: string): Promise<Folder[]> {
    return this.folderStore.list(owner);
  }

  async createFolder(owner: string, name: string, workspace?: string): Promise<Folder> {
    if (workspace !== undefined && !this.isWorkspaceKey(workspace)) throw new Error(`unknown workspace: ${workspace}`);
    return this.folderStore.create(owner, name, workspace);
  }

  async renameFolder(owner: string, folderId: string, name: string): Promise<void> {
    return this.folderStore.rename(owner, folderId, name);
  }

  /**
   * Drops the folder, then unfiles what it held.
   *
   * The order is the point: the folder leaves the list first, so a crash in the middle leaves
   * conversations pointing at a folder nobody can see -- repaired by deleting it again, since the
   * sweep is idempotent -- instead of a folder whose children silently point elsewhere.
   */
  async removeFolder(owner: string, folderId: string): Promise<number> {
    if (!(await this.folderStore.remove(owner, folderId))) return 0;
    let unfiled = 0;
    for (const sessionId of await this.ownerSessionIds(owner)) {
      const session = await this.sessionManager.peek(sessionId);
      if (session?.folderId !== folderId) continue;
      delete session.folderId;
      await this.sessionManager.persist(sessionId);
      unfiled += 1;
    }
    return unfiled;
  }

  async reorderFolders(owner: string, folderIds: string[]): Promise<void> {
    return this.folderStore.reorder(owner, folderIds);
  }

  async setFolder(owner: string, threadId: string, folderId: string | null): Promise<void> {
    const sessionId = this.resolveSessionId(owner, threadId);
    // Filing a thread that was never opened would create an empty one, the way pinning refused to.
    const session = await this.sessionManager.peek(sessionId);
    if (!session) throw new Error("conversation not found");
    if (folderId === null) {
      delete session.folderId;
    } else {
      const known = (await this.folderStore.list(owner)).some((folder) => folder.id === folderId);
      if (!known) throw new Error("folder not found");
      session.folderId = folderId;
    }
    await this.sessionManager.persist(sessionId);
  }

  /** Every conversation of this owner. The sweep on a deleted folder walks them all. */
  private ownerSessionIds(owner: string): Promise<string[]> {
    return this.sessionManager.listSessions(`my-claw-app/thread/${owner}/`, Number.MAX_SAFE_INTEGER);
  }

  async setInstructionPatch(owner: string, threadId: string, patch: MyClawAppSessionInstructionPatch): Promise<void> {
    const sessionId = this.resolveSessionId(owner, threadId);
    const session = await this.sessionManager.peek(sessionId);
    if (!session) throw new Error(`no session: ${sessionId}`);
    switch (patch.kind) {
      case "nested.toggle": {
        if (!patch.path) throw new Error("nested.toggle needs a path");
        const disabled = new Set(session.nestedDisabled ?? []);
        if (patch.on === true) disabled.add(patch.path);
        else if (patch.on === false) disabled.delete(patch.path);
        else if (disabled.has(patch.path)) disabled.delete(patch.path);
        else disabled.add(patch.path);
        if (disabled.size > 0) session.nestedDisabled = [...disabled];
        else delete session.nestedDisabled;
        break;
      }
      case "nested.unload": {
        if (!patch.path) throw new Error("nested.unload needs a path");
        session.nestedAgents = (session.nestedAgents ?? []).filter((r) => r.path !== patch.path);
        break;
      }
      case "layer.toggle": {
        if (!patch.layer) throw new Error("layer.toggle needs a layer");
        const off = new Set(session.promptLayersOff ?? []);
        if (patch.on === true) off.add(patch.layer);
        else if (patch.on === false) off.delete(patch.layer);
        else if (off.has(patch.layer)) off.delete(patch.layer);
        else off.add(patch.layer);
        if (off.size > 0) session.promptLayersOff = [...off];
        else delete session.promptLayersOff;
        break;
      }
      case "skill.toggle": {
        if (!patch.skill) throw new Error("skill.toggle needs a skill");
        const off = new Set(session.skillsOff ?? []);
        if (patch.on === true) off.add(patch.skill);
        else if (patch.on === false) off.delete(patch.skill);
        else if (off.has(patch.skill)) off.delete(patch.skill);
        else off.add(patch.skill);
        if (off.size > 0) session.skillsOff = [...off];
        else delete session.skillsOff;
        break;
      }
      case "memory.toggle": {
        if (patch.on === true) session.memoryRecallOff = true;
        else if (patch.on === false) delete session.memoryRecallOff;
        else if (session.memoryRecallOff) delete session.memoryRecallOff;
        else session.memoryRecallOff = true;
        break;
      }
    }
    await this.sessionManager.persist(sessionId);
  }
}
