import type { Server, ServerWebSocket } from "bun";
import { mintTicket, verifyTicket } from "./media-ticket.ts";
import { apnsRegistrationSchema } from "../../notifications/apns.ts";
import { basename } from "node:path";
import { handleBrowserInfo, handleBrowserUnblock } from "./browser-handlers.ts";
import { BrowserLive } from "./browser-live.ts";
import type { BrowserSession } from "../../tools/browser/session.ts";
import type { BrowserConfig } from "../../core/config.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import type {
  ApprovalDecision,
  Attachment,
  ChannelAdapter,
  OutgoingMessage,
  ToolApprovalRequest,
  UnifiedMessage,
  ChatLocation,
  TurnOrigin,
} from "../types.ts";
import type { MyClawAppChannelConfig } from "../../core/config.ts";
import { readAppVersion } from "../../core/diagnostics.ts";
import { runRegistry } from "../../core/run-registry.ts";
import { withNewRunContext } from "../../utils/run-context.ts";
import type { StopOutcome } from "../../core/stop.ts";
import { myClawAppLog } from "../../utils/logger.ts";
import { ALWAYS_PER_INVOCATION } from "../../agent/approvals.ts";
import { approvalStats, listApprovals, recordApproval, serializeArgs, type ApprovalOutcome } from "../../approvals/store.ts";
import { canonicalArgs, originKey } from "../../approvals/grants.ts";
import { setApprovalSurface, type ApprovalSurface, type PendingApprovalView } from "../../approvals/ask.ts";
import { setApprovalGrant } from "../../core/config-edit.ts";
import type { ApprovalGrantConfig } from "../../core/config.ts";
import { nodeRecord } from "../../nodes/store.ts";
import { PairingSockets, type PairSocketData } from "./pair-socket.ts";
import { createNodeSurface, type NodeSurface } from "../../nodes/surface.ts";
import { onNodePresence } from "../../nodes/hub.ts";
import type { NodeSocketData } from "../../nodes/hub.ts";
import type { NodesConfig } from "../../core/config.ts";
import { questionManager, type PendingQuestion } from "../../questions/manager.ts";
import { undoManager } from "./undo.ts";
import { latestAppUpdate, resolveUpdateChannel, streamAppApk } from "./updates.ts";
import type { UpdateChannel } from "../../core/release-source.ts";
import { SocketRegistry } from "./socket-registry.ts";
import { LiveTurnJournal } from "./live-turn.ts";
import { StatusWatch } from "./status-watch.ts";
import { QuotaWatch } from "./quota-watch.ts";
import { decideQuotaWait } from "../../llm/quota/arm.ts";
import { isQuotaFailure } from "../../llm/quota/retry.ts";
import { LruMap } from "../../utils/lru-map.ts";
import { questionAskFrame, questionPendingFrame } from "./questions.ts";
import { hooks } from "../../hooks/index.ts";
import { newEntryId } from "../../sessions/log.ts";
import { createTicket, deny, pairingEnabled } from "./pairing.ts";
import { touchDevice } from "./devices.ts";
import { pairPageResponse } from "./pair-page.ts";
import { deviceOfSession, pruneOrphanSessions, readCookie, SESSION_COOKIE } from "./web-session.ts";
import {
  clientIp,
  pairRedirect,
  requestHost,
  requestIsSecure,
  securityHeaders,
  serveBundle,
  webEnabled,
} from "./web.ts";
import { currentRunId } from "../../utils/run-context.ts";
import { extractMediaRefs, stripMediaRefs, mediaTypeForPath } from "../../utils/media.ts";
import { commandsFor } from "../commands-catalog.ts";
import { redactCommandArgs } from "../command-log.ts";

/** What a scheduled job's follow-up hands over: the job, its cadence and the run it came from. */
export interface OwnerTurnOrigin {
  job: string;
  cadence: string;
  runId?: string;
}

/** What this channel advertises and what it intercepts, from one list so they cannot diverge. */
const APP_COMMANDS = commandsFor("my-claw-app");

/** The only windows `stats.get` accepts. Anything else is refused rather than coerced. */
const STATS_PERIODS: readonly MyClawAppStatsPeriod[] = ["7d", "30d", "90d", "all"];

/**
 * The filter a `stats.get` asked for, or null when it asked for something else.
 *
 * Refused rather than coerced, like the period. A filter that reaches the analytics with the wrong
 * type is a report narrowed by something else, and `model = 42` in SQLite matches nothing -- which
 * reads on the page as an empty window rather than as a mistake. An unknown key is refused for the
 * same reason: a misspelt dimension, silently ignored, is a filter that appears to do nothing.
 */
function statsFilterOf(raw: unknown): MyClawAppStatsFilter | null {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: MyClawAppStatsFilter = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    switch (key) {
      case "model":
      case "provider":
      case "caller":
      case "sessionId":
      case "workspace":
      case "folderId":
        if (typeof value !== "string" || value.length === 0) return null;
        out[key] = value;
        break;
      case "errorsOnly":
      case "unpricedOnly":
        if (typeof value !== "boolean") return null;
        out[key] = value;
        break;
      default:
        return null;
    }
  }
  return out;
}
import { SessionFileStore, filePathFor, parseStoredName } from "./files.ts";import type {
  MyClawAppApprovalOrigin,
  MyClawAppApprovalRequest,
  MyClawAppApprovalResponse,
  MyClawAppApprovalHistory,
  MyClawAppApprovalGrants,
  MyClawAppApprovalGrant,
  MyClawAppApprovalGrantRemove,
  MyClawAppQuestionReply,
  MyClawAppUndoChoose,
  MyClawAppUndoChooseList,
  MyClawAppUndoCancel,
  MyClawAppAttachmentMeta,
  MyClawAppChatCompacting,
  MyClawAppChatHistory,
  MyClawAppChatMessage,
  MyClawAppChatSend,
  MyClawAppHistoryAttachment,
  MyClawAppChatStop,
  MyClawAppChatContinue,
  MyClawAppSessionQuotaRetrySet,
  MyClawAppSessionQuotaRetryNow,
  MyClawAppQuotaRedeem,
  MyClawAppRunStopping,
  MyClawAppClientFrame,
  MyClawAppError,
  MyClawAppErrorScope,
  MyClawAppFileDelete,
  MyClawAppFilesList,
  MyClawAppFilesListResult,
  MyClawAppDiagReport,
  MyClawAppDiagSnapshot,
  MyClawAppLogsTail,
  MyClawAppServerFrame,
  MyClawAppAgentsConfigResult,
  MyClawAppAccountsResult,
  MyClawAppStatsGet,
  MyClawAppStatsFilter,
  MyClawAppStatsPeriod,
  MyClawAppStatusPayload,
  MyClawAppSessionArchive,
  MyClawAppSessionUnarchive,
  MyClawAppDraftSet,
  MyClawAppDraftFileAdd,
  MyClawAppDraftFileRemove,
  MyClawAppSessionDelete,
  MyClawAppFolderCreate,
  MyClawAppFolderRename,
  MyClawAppFolderRemove,
  MyClawAppFolderOrder,
  MyClawAppSessionFolder,
  MyClawAppFolderArchive,
  MyClawAppFolderUnarchive,
  MyClawAppSessionHistory,
  MyClawAppSessionSync,
  MyClawAppSessionSyncResult,
  MyClawAppToolFull,
  MyClawAppChatReasoning,
  MyClawAppSessionRunItems,
  MyClawAppSessionList,
  MyClawAppSessionListResult,
  MyClawAppSessionRename,
  MyClawAppSessionWorkspaceSet,
  MyClawAppSessionInstructionsGet,
  MyClawAppSessionInstructionsSet,
  MyClawAppSubAgentsList,
  MyClawAppSubAgentsKill,
  MyClawAppSubAgentsCallers,
  MyClawAppSubAgentsHandoff,
  MyClawAppSubAgentsReset,
  MyClawAppNotificationsRegister,
  MyClawAppNotificationsState,
  MyClawAppNotificationsChannels,
  MyClawAppLocationCapabilities,
  MyClawAppLocationPreview,
} from "./types.ts";
import { DEFAULT_THREAD } from "./types.ts";
import { MyClawAppStreamer } from "./stream.ts";
import type { CommandPlacement, MyClawAppSessionStore } from "./sessions.ts";
import { sanitizeThreadId } from "./sessions.ts";
import { applyAddressOverride, normalizeLocationInput, type MyClawAppLocationResolver } from "./location.ts";
import type {
  MyClawAppAgentsController,
  MyClawAppCommandHandler,
  MyClawAppConfigController,
  MyClawAppDiagnosticsProvider,
  MyClawAppFsProvider,
  MyClawAppInstructionsController,
  MyClawAppJobsController,
  MyClawAppMcpController,
  MyClawAppModelController,
  MyClawAppNotificationsController,
  MyClawAppProvidersController,
  MyClawAppQuotaController,
  MyClawAppSessionData,
  MyClawAppSessionInstructionsProvider,
  MyClawAppSkillsController,
  MyClawAppStatsController,
  MyClawAppSubAgentsController,
  MyClawAppTagsController,
  MyClawAppToolsController,
  MyClawAppUiPrefsController,
  MyClawAppVoiceController,
  MyClawAppUpdateChannelController,
  MyClawAppServicesController,
  MyClawAppAccountsController,
  MyClawAppWorkspacesController,
} from "./controllers.ts";
import {
  handleAgentFileCreate,
  handleAgentFileDelete,
  handleAgentFileGet,
  handleAgentFileSet,
  handleAgentsConfigGet,
  handleAgentsContextCapSet,
  handleAgentsRetrySet,
  handleAgentsDefaultCapSet,
  handleAgentsFallbackSet,
  handleAgentsIterationsSet,
  handleAgentsModelClear,
  handleAgentsModelSet,
  handleAgentsScopeSet,
  handleAgentsWorkspaceSet,
  handleConfigGet,
  handleConfigSet,
  handleInstructionsGet,
  handleInstructionsLayerSet,
  handleInstructionsList,
  handleInstructionsSet,
  handleJobDelete,
  handleJobSave,
  handleJobsList,
  handleJobsRuns,
  handleMcpAdd,
  handleMcpEnable,
  handleMcpList,
  handleMcpRemove,
  handleModel,
  handleModelContext,
  handleModelEffort,
  handleModelSiphon,
  handleModelEndpoints,
  handleModelList,
  handleModelRefresh,
  handleModelUpsert,
  handleModelRemove,
  handleProviderEnvList,
  handleProviderEnvRemove,
  handleProviderEnvRename,
  handleProviderEnvSet,
  handleProviderRemove,
  handleProviderRename,
  handleProviderRenamePreview,
  handleProviderUpsert,
  handleSkillsList,
  handleSkillsTransfer,
  handleTagsDelete,
  handleTagsList,
  handleTagsUpsert,
  handleToolsList,
  handleToolsToggle,
  handleToolsConfirm,
  handleUpdateRun,
  handleUiPrefs,
  handleVoiceMode,
  handleUpdateChannel,
  handleServices,
  handleAccounts,
  handleWorkspacesAdd,
  handleWorkspacesList,
  handleWorkspacesRemove,
  handleWorkspacesRename,
  handleWorkspacesSetPath,
} from "./settings-handlers.ts";
import type { MyClawAppSettingsDeps } from "./settings-handlers.ts";
import {
  handleFsList,
  handleFsMkdir,
  handleFsMove,
  handleFsRead,
  handleFsRemove,
  handleFsSessionRoot,
  handleFsUnwatch,
  handleFsWatch,
  handleFsWrite,
  type MyClawAppFsDeps,
} from "./fs-handlers.ts";
import { FsWatchRegistry } from "./fs-ops.ts";
import { fsDownload, fsUpload } from "./fs-http.ts";
import {
  dropDisabledSockets,
  handleDeviceList,
  handleDeviceRevoke,
  handlePairApprove,
  handlePairLookup,
  handleDeviceInvite,
  ownerFor,
  type MyClawAppDeviceDeps,
} from "./device-handlers.ts";
import {
  handleNodesAccessSet,
  handleNodesAdd,
  handleNodesDescribe,
  handleNodesList,
  handleNodesMcpSet,
  handleNodesRename,
  handleNodesRevoke,
  handleNodesUpdate,
  type MyClawAppNodeDeps,
} from "./node-handlers.ts";
import {
  handleUpload,
  handleUploadChunk,
  handleUploadComplete,
  handleUploadInit,
  handleUploadState,
  registerMedia,
  serveMedia,
  serveSkill,
  type MediaEntry,
  type MyClawAppFilesDeps,
} from "./files-http.ts";
import { sessionLogOf } from "../../sessions/log-access.ts";
import type { LogRecord } from "../../sessions/log-index.ts";
import { continuable } from "../../sessions/resume.ts";
import { rootSessionOf } from "../../sessions/siphon.ts";
import { loadSession } from "../../sessions/store.ts";

const CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;
// Healthy connections are idle on data frames for long stretches (protocol-level pings keep
// TCP alive); only reclaim sockets that look dead for 10 minutes.
const STALE_SOCKET_MS = 10 * 60 * 1000;
/** A pairing code lives minutes, so a silent pairing socket is reaped far sooner than a device. */
const STALE_PAIR_SOCKET_MS = 2 * 60 * 1000;
/** Open, unauthenticated pairing sockets allowed at once. Well past one person pairing a device. */
const MAX_PAIR_SOCKETS = 32;
/** Per frame. The device queues reports while offline, and one crash loop must not flood the log. */
const MAX_DIAG_REPORTS = 20;
/** How long a command may take before the app is told it is still running. */
const COMMAND_PENDING_NOTICE_MS = 400;

const SWEEP_INTERVAL_MS = 30_000;
const QUOTA_RETRY_TICK_MS = 30_000;

/** One armed wait, keyed by session id -- the one handle the boot scan and both owners share. */
function waitKey(sessionId: string): string {
  return sessionId;
}
/** The id `SessionManager` builds for a conversation of this channel, read back the other way. */
const APP_THREAD_SESSION = /^my-claw-app\/thread\/([^/]+)\/(.+)$/;

/** `owner` and `threadId` out of a conversation's session id, or nothing for any other session. */
function threadOf(sessionId: string): { owner: string; threadId: string } | undefined {
  const match = APP_THREAD_SESSION.exec(sessionId);
  return match ? { owner: match[1]!, threadId: match[2]! } : undefined;
}
interface PendingApproval {
  resolve: (decision: ApprovalDecision) => void;
  /** None when the agent asked by itself: that prompt waits until the owner answers. */
  timer?: ReturnType<typeof setTimeout>;
  /**
   * The sheet as it was broadcast. Kept here rather than only in the live turn journal because
   * that journal is per thread and only exists while its run does, so a window opening on another
   * thread had no way to learn a tool was waiting on it.
   */
  frame: MyClawAppApprovalRequest;
  /** Everything the journal needs once the answer lands, captured when the prompt was sent. */
  audit: {
    owner: string;
    threadId: string;
    sessionId: string;
    toolName: string;
    args: string;
    requestedAt: number;
    origin: string;
  };
}

export class MyClawAppAdapter implements ChannelAdapter {
  readonly platform = "my-claw-app" as const;
  private server?: Server<MyClawAppSessionData>;
  private sockets = new SocketRegistry();
  private media = new Map<string, MediaEntry>();
  private mediaOrder: string[] = [];
  /** The unauthenticated pairing surface, kept behind its own object and its own route. */
  private pairSockets = new PairingSockets(() => this.config);
  /** The remote-node surface (/node and its JSON routes), built when the nodes config is wired. */
  private nodeSurface?: NodeSurface;
  /** Live read of `config.nodes`: the surface is built once and the config hot-reloads. */
  private nodesConfig?: () => NodesConfig | undefined;
  /** Live read of `update.channel`: the relay routes a device's check through it. */
  private updateChannel?: () => UpdateChannel;
  /** Live read of `config.tools.alwaysAllow`, so a grant written from the app applies at once. */
  private grantsConfig?: () => readonly ApprovalGrantConfig[];
  /** The node presence subscription, dropped on stop. */
  private stopPresence?: () => void;
  /** Every open pairing socket, so the sweeper can reach the ones that never authenticate. */
  private pairing = new Set<ServerWebSocket<PairSocketData>>();
  private pendingApprovals = new Map<string, PendingApproval>();
  private messageHandler?: (msg: UnifiedMessage) => Promise<void>;
  private diagnostics?: MyClawAppDiagnosticsProvider;
  private voice?: MyClawAppVoiceController;
  /** The install's update channel, set from the Settings page; distinct from the relay's own live read. */
  private updateChannelCtrl?: MyClawAppUpdateChannelController;
  private models?: MyClawAppModelController;
  private agents?: MyClawAppAgentsController;
  private tags?: MyClawAppTagsController;
  private providers?: MyClawAppProvidersController;
  private skills?: MyClawAppSkillsController;
  private mcp?: MyClawAppMcpController;
  private tools?: MyClawAppToolsController;
  private instructions?: MyClawAppInstructionsController;
  private uiPrefs?: MyClawAppUiPrefsController;
  private services?: MyClawAppServicesController;
  private accounts?: MyClawAppAccountsController;
  private sessionInstructions?: MyClawAppSessionInstructionsProvider;
  private jobs?: MyClawAppJobsController;
  private notifications?: MyClawAppNotificationsController;
  private configEditor?: MyClawAppConfigController;
  private browser?: BrowserConfig;
  private browserSession?: BrowserSession;
  private readonly browserLive = new BrowserLive(() => (this.browser?.enabled ? this.browserSession : undefined));
  private workspacesCtrl?: MyClawAppWorkspacesController;
  private commandHandler?: MyClawAppCommandHandler;
  /** Set by the host: broadcasts `undo.prompt` and waits for the owner's `undo.choose`. */
  private subagents?: MyClawAppSubAgentsController;
  private stats?: MyClawAppStatsController;
  /** Serializes roster snapshots per parent so a slower lifecycle read cannot publish stale state. */
  private rosterPushes = new Map<string, Promise<void>>();
  private locationResolver?: MyClawAppLocationResolver;
  private stopRun?: (sessionId: string) => StopOutcome;
  private runActive?: (sessionId: string) => boolean;

  /** Background children a conversation is waiting on. Injected like `runActive`. */
  private subagentsActive?: (sessionId: string) => number;
  private backgroundWork?: () => boolean;
  private sweeper?: ReturnType<typeof setInterval>;
  /** The turn in flight, per thread, so a reload mid-run is not a hole -- docs/live-turn-replay.md. */
  private live = new LiveTurnJournal();
  /** The status pages open right now, pushed a fresh report whenever theirs moves -- docs/status-command.md. */
  private statusWatch = new StatusWatch({
    report: (owner, threadId) => this.statusOf(owner, threadId),
    send: (ws, frame) => this.sendFrame(ws, frame),
    sessionOf: (owner, threadId) => this.store.resolveSessionId(owner, threadId),
    parentOf: (sessionId) => this.store.payerOf(sessionId),
  });
  /** The provider pages open right now, each reading its provider's own usage endpoint. */
  private quotaWatch = new QuotaWatch({
    read: (provider) => this.quota?.get(provider) ?? Promise.resolve({ ok: false, code: "no-source" as const, message: "quota unavailable" }),
    send: (ws, frame) => this.sendFrame(ws, frame),
  });
  /** The quota endpoints, injected by the composition root (it holds the install's providers). */
  private quota?: MyClawAppQuotaController;
  private readonly quotaWaits = new Set<string>();
  private readonly quotaAttempts = new Map<string, number>();
  /**
   * The quota failure each conversation last died on, until a wait is armed from it.
   *
   * A wall is only seen by the run that hit it, and the switch is often turned on afterwards,
   * from the menu, on an error already on screen. Without the failure kept here, that tap changed
   * a setting and nothing else: no run was happening, so nothing ever asked for a wait, and the
   * owner had to press Continue -- which died on the same wall one call later (2026-11-10).
   */
  private readonly lastQuotaFailure = new Map<string, unknown>();
  private quotaRetryTimer: ReturnType<typeof setInterval> | null = null;
  /** One redemption in flight per provider: a double tap must not spend two credits. */
  private readonly redeeming = new Set<string>();
  /**
   * The send being admitted on each conversation, keyed by owner/thread.
   *
   * The head of a send awaits the disk (the duplicate check opens the session log, attachments
   * are looked up by id), and every frame is handled on its own: two frames a few milliseconds
   * apart reached the router in whichever order the disk answered, so a fresh thread's first
   * message could land after its second. Sends of one conversation take a turn, held until the
   * message is handed to the router or the command handler starts, and released before the
   * command runs: a `/compact` holds a session for minutes and the `/stop` typed after it must
   * not wait behind it.
   */
  private sendTurns = new Map<string, Promise<void>>();
  /** Command ids reserved before the handler starts, so a retried command cannot repeat a side effect. */
  private commandSends = new Set<string>();
  /**
   * The last sends, as the `chat.user` frame their other windows received. A send that gets parked
   * is only known to be parked once the router says so, and by then the frame is what the journal
   * has to hold for a reloading window; small, since a send is parked or routed within seconds.
   */
  private recentSends = new LruMap<string, MyClawAppServerFrame>(64);
  /** The files page's config-side answers, injected by the entry point -- docs/files-page.md. */
  private fs?: MyClawAppFsProvider;
  /** The watched paths of the files page, one set per socket, closed with the socket. */
  private fsWatches = new FsWatchRegistry();

  constructor(
    private config: MyClawAppChannelConfig,
    private store: MyClawAppSessionStore,
  ) {
    this.files = new SessionFileStore(this.config);
  }

  /**
   * Wires the node surface before the server opens. A getter, not a snapshot: the config file is
   * hot-reloaded and a `nodes` section edited meanwhile must take effect on the next claim.
   */
  setNodesConfig(read: () => NodesConfig | undefined): void {
    this.nodesConfig = read;
  }

  /** Standing grants, read live for the same reason as the nodes: the file hot-reloads. */
  setGrantsConfig(read: () => readonly ApprovalGrantConfig[]): void {
    this.grantsConfig = read;
  }

  /** The channel a device inherits when it does not name its own; live for the same reason. */
  setUpdateChannel(read: () => UpdateChannel): void {
    this.updateChannel = read;
  }

  private files: SessionFileStore;

  /** Actual bound port; 0 until started. Exposed for tests. */
  get port(): number {
    return this.server?.port ?? 0;
  }

  async start(): Promise<void> {
    // The remote-node surface shares this port: same credential resolver as every other admin
    // route (`authenticate`), and a live read of the nodes config for the mTLS header and the
    // claim TTL. docs/remote-nodes.md.
    if (this.nodesConfig) {
      this.nodeSurface = createNodeSurface({
        nodes: this.nodesConfig,
        authorizeAdmin: (req) => Boolean(this.authenticate(req, new URL(req.url))),
        updateChannel: () => this.updateChannel?.() ?? "stable",
      });
    }
    // A node that connects or drops is pushed to every screen: the roster's dot is the answer to
    // "can I use this machine right now", and a stale one is worse than none.
    this.stopPresence = onNodePresence((nodeId, online) => {
      for (const ws of this.sockets.all()) this.sendFrame(ws, { type: "nodes.presence", nodeId, online });
    });
    // The manager's broadcast path is this adapter: a run that asks without a channel would wait
    // forever, so the tool checks hasSurface() and the handler is set before the server opens.
    questionManager.setHandler((question) => {
      const frame = questionAskFrame(question);
      this.live.recordQuestion(question.owner, question.threadId, question.id, frame);
      this.broadcast(question.owner, frame);
    });
    // The `approval` tool's own door. It has no gate to open: the agent chose to wait for a person,
    // so its sheet is raised whatever `approvals` says (that flag is about the blacklist gate).
    // Installed before the server opens, and cleared on stop: a surface left behind would answer
    // for an adapter whose sockets are gone.
    setApprovalSurface({
      ask: (request) => this.confirmTool(request, { explicit: true }),
      pending: (owner) => this.pendingApprovalViews(owner),
      reachable: (owner) => this.socketsFor(owner).length > 0,
    });
    // The undo sheet: a `/undo` without an argument asks the owner which mode. Same shape as the
    // question flow (broadcast the prompt, await the owner's choose) but deliberately without the
    // live-journal treatment: the sheet is short-lived -- the command itself awaits the choice,
    // whereas a question can wait on a run for minutes.
    undoManager.setHandler((undo) => {
      this.broadcast(undo.owner, {
        type: "undo.prompt",
        id: undo.id,
        threadId: undo.threadId,
        turnPreview: undo.turnPreview,
        diff: undo.diff,
        ts: new Date(undo.requestedAt).toISOString(),
      });
    });
    // The turn picker: `/undo list` shows the last turns, each with the mode it allows, and
    // picking one is the undo. Same broadcast shape, same short life -- the command awaits it.
    undoManager.setListHandler((list) => {
      this.broadcast(list.owner, {
        type: "undo.list",
        id: list.id,
        threadId: list.threadId,
        turns: list.turns,
      });
    });
    this.server = Bun.serve({
      port: this.config.port ?? 8080,
      ...(this.config.loopbackOnly ? { hostname: "127.0.0.1" } : {}),
      fetch: (req, server) => this.handleFetch(req, server),
      websocket: {
        open: (ws) => this.handleOpen(ws),
        message: (ws, message) => this.handleMessage(ws, message),
        close: (ws) => this.handleClose(ws),
        // The device keeps the socket alive with OkHttp's 20s ping, which is a control frame and
        // never reaches `message`. Without these the sweeper read an idle `lastSeen` and reaped
        // healthy sockets at STALE_SOCKET_MS, once every 10 minutes, forever.
        //
        // Both handlers, and `ping` is the one that matters: it is the device's own 20s interval,
        // which we set. `pong` only fires in reply to a ping Bun sent on its own schedule, which
        // is undocumented and not configurable -- liveness must not depend on it.
        ping: (ws) => {
          ws.data.lastSeen = Date.now();
        },
        pong: (ws) => {
          ws.data.lastSeen = Date.now();
        },
      },
    });
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweeper.unref?.();
    // A session whose device is gone is refused at every request anyway; dropping it at boot is
    // what keeps the store from carrying credentials nobody can account for.
    const orphans = await pruneOrphanSessions(Object.keys(this.config.devices ?? {})).catch(() => 0);
    if (orphans > 0) await myClawAppLog("info", "dropped web sessions with no device", { orphans });
    await myClawAppLog("info", "adapter started", { port: this.server.port });
    // A quota wait survives a restart: its deadline lives in the session's meta. Reading them at
    // boot is what lets a wait armed before a deploy fire after it.
    await this.startQuotaRetries();
    // Plain HTTP on every interface, with no reverse proxy declared: device tokens and the web
    // cookie cross the network unencrypted. Said once per boot, where an owner looks.
    if (!this.config.loopbackOnly && (this.config.web?.trustedProxies ?? []).length === 0) {
      await myClawAppLog("warn", "serving plain HTTP on all interfaces: put it behind HTTPS (a reverse proxy, then web.trustedProxies) or reach it over a VPN -- docs/setup-guide.md 7.3", { port: this.server.port });
    }
  }

  async stop(): Promise<void> {
    this.stopPresence?.();
    this.stopPresence = undefined;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
    if (this.quotaRetryTimer) clearInterval(this.quotaRetryTimer);
    this.quotaRetryTimer = null;
    for (const ws of this.sockets.all()) {
      try {
        ws.close(1001, "server shutdown");
      } catch {
        // socket already gone
      }
    }
    this.sockets.clear();
    this.media.clear();
    this.mediaOrder = [];
    this.fsWatches.clear();
    for (const [id, pending] of this.pendingApprovals) {
      if (pending.timer) clearTimeout(pending.timer);
      // A shutdown is not a refusal by the owner: journal it as such, or a restart during a
      // prompt reads afterwards as "he said no".
      this.journalApproval(id, pending, "cancelled");
      pending.resolve("deny");
    }
    this.pendingApprovals.clear();
    // A shutdown cancels every pending question: the run is going away anyway, and a card with
    // no run behind it is a button that answers nothing.
    for (const question of questionManager.list()) {
      questionManager.cancel(question.id);
      this.broadcast(question.owner, {
        type: "question.resolved",
        id: question.id,
        threadId: question.threadId,
        reason: "canceled",
      });
    }
    questionManager.setHandler(undefined);
    // The approval surface is deliberately left installed. It used to be cleared here, and a config
    // reload (stop then start) then left a run in flight with no surface at all: the `approval`
    // tool answered "No channel surface to ask for approval on", blaming the channel for what was
    // a reload (three times on 2026-11-22, docs/tool-errors.md). Its `reachable` is answered off
    // the live sockets, so a stopped adapter says "no device connected" by itself, which is true.
    this.server?.stop(true);
    this.server = undefined;
    // Before the exit and after the sockets are gone, so nothing can append behind the write. The
    // `app:shutdown` hook would not do: emission is fire and forget, this is awaited.
    await this.store.flushDrafts().catch(() => undefined);
    await myClawAppLog("info", "adapter stopped");
  }

  setConfig(config: MyClawAppChannelConfig): void {
    this.config = config;
    dropDisabledSockets(this.deviceDeps());
  }

  streamingEnabled(): boolean {
    return this.config.streaming?.enabled === true;
  }

  async send(owner: string, message: OutgoingMessage): Promise<void> {
    if (this.socketsFor(owner).length === 0) {
      await myClawAppLog("debug", "send skipped: no device online", { owner });
      return;
    }

    const mediaRefs = extractMediaRefs(message.text);
    const text = stripMediaRefs(message.text);
    // What the run attached rides the same bubble as the refs its answer wrote -- the very order
    // the log replays in (`displayOf`: a turn's own refs, then what its tools attached). The two
    // used to be exclusive here: any `MEDIA:` ref dropped every programme attachment, which kept a
    // delivered PDF's screenshots off the live bubble and showed them only on reload (thread
    // 3fad6e60). What must not survive is the duplicate: the store keeps one copy per named file,
    // so a voice note its answer delivers arrives as two copies of one content (2026-09-23).
    const attachmentsToSend = message.attachments ?? [];

    if (!text && !mediaRefs.length && !attachmentsToSend.length) return;

    // Attachments land in the same session store as uploads: they survive restarts, count
    // toward the conversation's file size, and die with the session.
    const threadId = message.threadId ?? DEFAULT_THREAD;
    const attachments: MyClawAppAttachmentMeta[] = [];
    for (const ref of mediaRefs) {
      const meta = await this.mediaForPath(owner, threadId, ref.path, { type: mediaTypeForPath(ref.path), audioAsVoice: ref.audioAsVoice, durationMs: ref.durationMs });
      if (meta) attachments.push(meta);
    }
    // The store's verdict on which ids are one content, so a copy the answer already named is not
    // drawn again behind it. Asked only when both sides have something to compare.
    const duplicates =
      mediaRefs.length > 0 && attachmentsToSend.length > 0
        ? await this.files.duplicatesAmong(owner, threadId)
        : new Map<string, string>();
    const drawn = new Set(attachments.map((meta) => duplicates.get(meta.id) ?? meta.id));
    for (const att of attachmentsToSend) {
      if (!att.path) {
        await myClawAppLog("debug", "attachment without local path skipped", { type: att.type });
        continue;
      }
      if (att.id && drawn.has(duplicates.get(att.id) ?? att.id)) continue;
      // A run that stored its bytes when it ended named the copy here: registering it is all that
      // is left. The device then fetches exactly what the run's end marker names, and the picture
      // is not stored twice (2026-09-15).
      const stored = att.id ? await this.files.readById(owner, att.id) : null;
      const meta = stored
        ? registerMedia(this.filesDeps(), stored.path, {
            kind: stored.file.kind,
            type: stored.file.type,
            mimeType: stored.file.mimeType,
            filename: stored.file.filename,
            sizeBytes: stored.file.sizeBytes,
            width: att.width,
            height: att.height,
            durationMs: att.durationMs,
            audioAsVoice: att.audioAsVoice,
          }, stored.file.id)
        : await this.mediaForPath(owner, threadId, att.path, { type: att.type, mimeType: att.mimeType, filename: att.filename, sizeBytes: att.sizeBytes, width: att.width, height: att.height, durationMs: att.durationMs, audioAsVoice: att.audioAsVoice });
      if (meta) {
        attachments.push(meta);
        drawn.add(duplicates.get(meta.id) ?? meta.id);
      }
    }

    // A scheduled job's report is not the owner speaking: it goes out as the delivery frame the
    // reload will draw from the log, so the live thread and a reopened one agree (2026-11-17).
    const id = message.id ?? crypto.randomUUID();
    if (message.cron) {
      const delivery = {
        type: "chat.cron.delivery" as const,
        id,
        text,
        threadId,
        // The pictures a run produced ride the card exactly as they ride a message: the files are
        // already in the store by now, and dropping them here would show a report full of broken
        // references until the thread was reloaded.
        attachments,
        ts: new Date().toISOString(),
        job: message.cron.job,
        cadence: message.cron.cadence,
        ...(message.cron.status ? { status: message.cron.status } : {}),
        ...(message.cron.runId ? { runId: message.cron.runId } : {}),
      };
      this.broadcast(owner, delivery);
      return;
    }
    const frame: MyClawAppChatMessage = {
      type: "chat.message",
      id,
      text,
      threadId,
      attachments,
      replyToId: message.replyToId,
      ...(currentRunId() ? { run: currentRunId() } : {}),
      ...(message.notice ? { notice: true } : {}),
    };
    this.broadcast(owner, frame);
  }

  /**
   * Copies a file the agent generated into the session store, then registers it as media.
   * A missing or unreadable source drops just that attachment: the message still goes out.
   */
  private async mediaForPath(owner: string, threadId: string, path: string, meta: { type?: "image" | "audio" | "video" | "file"; mimeType?: string; filename?: string; sizeBytes?: number; width?: number; height?: number; durationMs?: number; audioAsVoice?: boolean }): Promise<MyClawAppAttachmentMeta | undefined> {
    try {
      const file = await this.files.saveFromPath(owner, threadId, path, meta.filename);
      if (file.sizeBytes > this.files.warnSizeBytes) {
        await myClawAppLog("warn", "large attachment from agent", { owner, threadId, filename: file.filename, size: file.sizeBytes, threshold: this.files.warnSizeBytes });
      }
      return registerMedia(this.filesDeps(), filePathFor(owner, threadId, file.storedName), {
        // The bytes are in the store: its verdict is what the device must render, not a claim made
        // before the copy (the store reads the content, whatever the caller guessed).
        kind: file.kind,
        type: file.type !== "file" ? file.type : (meta.type ?? "file"),
        mimeType: file.mimeType,
        filename: file.filename,
        sizeBytes: file.sizeBytes,
        width: meta.width,
        height: meta.height,
        durationMs: meta.durationMs,
        audioAsVoice: meta.audioAsVoice,
      }, file.id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "cannot read";
      // The agent named a file and the thread will show it as deleted: an error, not a warning
      // nobody reads. A picture that never arrives looks like the app lost it (2026-09-16).
      await myClawAppLog("error", "attachment skipped: not copied", { owner, threadId, path, reason });
      return undefined;
    }
  }

  /**
   * Stores one file a run produced, in the conversation that owns it, and answers its id.
   *
   * Called by the run before it writes its end marker -- the log never rewrites an entry, so the
   * marker has to be born able to name the copy a device will fetch. A run with no conversation of
   * its own (a sub-agent's) stores into its parent's thread: that is where its pictures are shown.
   */
  async storeRunMedia(sessionId: string, path: string): Promise<string | undefined> {
    const target = await this.store.ownerThreadOf(sessionId);
    if (!target) return undefined;
    const meta = await this.mediaForPath(target.owner, target.threadId, path, {
      type: mediaTypeForPath(path),
    });
    return meta?.id;
  }

  async confirmTool(request: ToolApprovalRequest, options: { explicit?: boolean } = {}): Promise<ApprovalDecision> {
    // `approvals` is the opt-in for this machine's blacklisted tools. A node asks before every
    // call from its pairing on, so its prompt is raised either way: refusing it would leave every
    // machine unusable on an install that never turned the flag on (docs/remote-nodes.md).
    // An explicit ask (`approval` tool) opens no gate: the agent decided to wait, so the sheet is
    // its answer whatever the flag says.
    if (!options.explicit && this.config.approvals !== true && request.origin?.kind !== "node") return "deny";
    if (this.socketsFor(request.chatId).length === 0) return "deny";

    const id = crypto.randomUUID();
    const threadId = request.threadId ?? DEFAULT_THREAD;
    const origin = originOf(request);
    const expiresAt = request.waitForever ? 0 : Date.now() + CONFIRM_TIMEOUT_MS;
    const frame: MyClawAppApprovalRequest = {
      type: "approval.request",
      id,
      threadId,
      toolName: request.toolName,
      args: request.args,
      replyToId: request.messageId,
      expiresAt,
      origin,
      requestedAt: Date.now(),
      allowSessionOffered: !ALWAYS_PER_INVOCATION.has(request.toolName),
      // A standing grant matches this call exactly: offer it wherever a prompt is shown.
      allowAlwaysOffered: true,
      ...(request.waitForever ? { waitForever: true } : {}),
      ...(request.headline ? { headline: request.headline } : {}),
    };
    const audit = {
      owner: request.chatId,
      threadId,
      sessionId: request.sessionId,
      toolName: request.toolName,
      args: serializeArgs(request.args),
      requestedAt: Date.now(),
      origin: originKey(request.origin),
    };
    // Asked on every window of the owner; the first answer wins and clears the pending entry.
    // Journalled too: a sheet broadcast once is lost by a window that reloads, and the tool then
    // waits out the timeout and is denied without the owner ever seeing the question.
    this.live.recordApproval(request.chatId, threadId, id, frame);
    this.broadcast(request.chatId, frame);
    // A prompt on screen only reaches a device that is awake on this thread. The push is the only
    // way the owner learns a blocked tool is waiting when the app is backgrounded or somewhere
    // else; the tap lands on the thread that carries the sheet.
    hooks.emit("approval:requested", {
      owner: request.chatId,
      threadId,
      sessionId: request.sessionId,
      toolName: request.toolName,
      waitForever: request.waitForever === true,
    });

    return new Promise<ApprovalDecision>((resolve) => {
      // No timer for an explicit ask: the run is deliberately waiting on a person, and a timeout
      // there is the machine answering "no" for him. Stop and typing cancel it like a question.
      const timer = request.waitForever
        ? undefined
        : setTimeout(() => {
            const pending = this.pendingApprovals.get(id);
            this.pendingApprovals.delete(id);
            this.live.resolveApproval(request.chatId, threadId, id);
            if (pending) this.journalApproval(id, pending, "expired");
            // The other windows are still showing a sheet nobody can answer any more.
            this.broadcast(audit.owner, { type: "approval.resolved", id, threadId, reason: "expired" });
            resolve("deny");
          }, CONFIRM_TIMEOUT_MS);
      this.pendingApprovals.set(id, { resolve, ...(timer ? { timer } : {}), audit, frame });
    });
  }

  /**
   * The run under a prompt is gone (stop, message typed, shutdown): everything it was waiting on
   * is cancelled, never denied. A cancelled prompt is a machine event, and reading it as "he said
   * no" afterwards would blame the owner for it.
   */
  private cancelApprovalsForSession(sessionId: string): void {
    for (const [id, pending] of [...this.pendingApprovals]) {
      if (pending.audit.sessionId !== sessionId) continue;
      this.pendingApprovals.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      this.live.resolveApproval(pending.audit.owner, pending.audit.threadId, id);
      this.journalApproval(id, pending, "cancelled");
      this.broadcast(pending.audit.owner, {
        type: "approval.resolved",
        id,
        threadId: pending.audit.threadId,
        reason: "cancelled",
      });
      pending.resolve("deny");
    }
  }

  /** How many prompts of one session are waiting; Stop closes them before killing the run. */
  private pendingApprovalCount(sessionId: string): number {
    let count = 0;
    for (const pending of this.pendingApprovals.values()) {
      if (pending.audit.sessionId === sessionId) count += 1;
    }
    return count;
  }

  /** What the approvals page shows as still waiting, scoped to one owner. */
  private pendingApprovalViews(owner: string): PendingApprovalView[] {
    return [...this.pendingApprovals.values()]
      .filter((pending) => pending.audit.owner === owner)
      .map(({ frame, audit }) => ({
        id: frame.id,
        toolName: frame.toolName,
        args: frame.args,
        origin: originLabel(frame.origin),
        ...(frame.headline ? { headline: frame.headline } : {}),
        since: new Date(audit.requestedAt).toISOString(),
        waitForever: frame.waitForever === true,
      }));
  }

  /**
   * Writes one decision to the journal. Never throws into the approval path: losing the audit
   * line is bad, refusing a tool the owner just allowed because SQLite hiccuped is worse.
   */
  private journalApproval(id: string, pending: PendingApproval, outcome: ApprovalOutcome): void {
    const { audit } = pending;
    try {
      recordApproval({
        id,
        owner: audit.owner,
        threadId: audit.threadId,
        sessionId: audit.sessionId,
        toolName: audit.toolName,
        args: audit.args,
        outcome,
        requestedAt: new Date(audit.requestedAt).toISOString(),
        decidedAt: new Date().toISOString(),
        durationMs: Date.now() - audit.requestedAt,
        auto: false,
      });
    } catch (err) {
      void myClawAppLog("error", "approval journal write failed", { id, outcome, error: String(err) });
    }
  }

  createStreamer(message: UnifiedMessage): MyClawAppStreamer {
    const owner = message.chatId;
    return new MyClawAppStreamer({
      // An entry id, not a uuid of its own: the phase written for this bubble is appended under it
      // -- docs/bubble-identity.md.
      id: newEntryId(),
      replyToId: message.id,
      threadId: message.threadId ?? DEFAULT_THREAD,
      minCharsBeforeDelta: this.config.streaming?.minChars,
      // Resolved per frame, not captured: a window that joins mid-answer still gets the rest.
      // The journal is fed from here because this is the single door every frame of a turn goes
      // through, and a window that joins mid-answer needs the part it missed too --
      // docs/live-turn-replay.md.
      send: (frame) => {
        this.live.record(owner, message.threadId ?? DEFAULT_THREAD, frame);
        this.broadcast(owner, frame);
      },
    });
  }

  onMessage(handler: (msg: UnifiedMessage) => Promise<void>): void {
    this.messageHandler = handler;
  }

  /**
   * Every turn enters the channel as a run of its own, whatever flow dispatched it.
   *
   * A turn the server delivers itself -- a sub-agent's answer handed back, a job's report, a
   * Continue -- is dispatched from inside the flow of the run that produced it, and without
   * this the delivered turn inherits that run's context: its log lines carry a foreign run id,
   * and the bubble sink it registers overwrites the entry the run in flight is about to read,
   * which is what doubled the run's answers on screen while the log held them once
   * (utils/run-context.ts, `withNewRunContext`; owner, 2026-12-05).
   */
  private dispatchTurn(msg: UnifiedMessage, failed: (err: unknown) => void): void {
    void withNewRunContext({ platform: "my-claw-app" }, async () => {
      await this.messageHandler?.(msg);
    }).catch(failed);
  }

  /** Injected by the entry point: the adapter has no view of the global config or the runtime. */
  onDiagnostics(provider: MyClawAppDiagnosticsProvider): void {
    this.diagnostics = provider;
  }

  onVoiceController(controller: MyClawAppVoiceController): void {
    this.voice = controller;
  }

  onUpdateChannelController(controller: MyClawAppUpdateChannelController): void {
    this.updateChannelCtrl = controller;
  }

  onQuotaController(controller: MyClawAppQuotaController): void {
    this.quota = controller;
  }

  onServicesController(controller: MyClawAppServicesController): void {
    this.services = controller;
  }

  onAccountsController(controller: MyClawAppAccountsController): void {
    this.accounts = controller;
  }

  /** A ChatGPT sign-in ends minutes after the frame that started it: its outcome goes to everyone. */
  pushAccounts(state: Omit<MyClawAppAccountsResult, "type" | "error">, error?: string): void {
    for (const ws of this.sockets.all()) this.sendFrame(ws, { type: "accounts.result", ...state, ...(error ? { error } : {}) });
  }

  onUiPrefsController(controller: MyClawAppUiPrefsController): void {
    this.uiPrefs = controller;
  }

  onModelController(controller: MyClawAppModelController): void {
    this.models = controller;
  }

  onAgentsController(controller: MyClawAppAgentsController): void {
    this.agents = controller;
  }

  onTagsController(controller: MyClawAppTagsController): void {
    this.tags = controller;
  }

  onProvidersController(controller: MyClawAppProvidersController): void {
    this.providers = controller;
  }

  onSkillsController(controller: MyClawAppSkillsController): void {
    this.skills = controller;
  }

  onMcpController(controller: MyClawAppMcpController): void {
    this.mcp = controller;
  }

  onToolsController(controller: MyClawAppToolsController): void {
    this.tools = controller;
  }

  onInstructionsController(controller: MyClawAppInstructionsController): void {
    this.instructions = controller;
  }

  onSessionInstructions(provider: MyClawAppSessionInstructionsProvider): void {
    this.sessionInstructions = provider;
  }

  /** Where the files page opens and what it may never remove, from the entry point: the live
   *  config (workspace keys -> directories) is not the channel's to read. */
  onFsProvider(provider: MyClawAppFsProvider): void {
    this.fs = provider;
  }

  onJobsController(controller: MyClawAppJobsController): void {
    this.jobs = controller;
  }

  /** The browser page reads config the channel never receives (sidecar, noVNC, units), so the
   *  section is handed over at boot rather than rediscovered here. */
  onBrowserConfig(browser: BrowserConfig): void {
    this.browser = browser;
  }

  /** The one browser the agents drive, which the live view watches and the owner acts in. */
  onBrowserSession(session: BrowserSession): void {
    this.browserSession = session;
  }

  onNotificationsController(controller: MyClawAppNotificationsController): void {
    this.notifications = controller;
  }

  onConfigController(controller: MyClawAppConfigController): void {
    this.configEditor = controller;
  }

  onWorkspacesController(controller: MyClawAppWorkspacesController): void {
    this.workspacesCtrl = controller;
  }

  /** Executes text slash commands; when absent, they fall through to the agent like any message. */
  onCommandHandler(handler: MyClawAppCommandHandler): void {
    this.commandHandler = handler;
  }

  /**
   * The sub-agents reachable from a session, and the two destructive actions on one. Injected like
   * everything else the adapter must not reach for: the visibility rule lives in the runner, so
   * every answer here is already filtered by it.
   */
  onSubAgentsController(controller: MyClawAppSubAgentsController): void {
    this.subagents = controller;
  }

  /** The install-wide statistics page. Absent leaves `stats.get` refused rather than empty. */
  onStatsController(controller: MyClawAppStatsController): void {
    this.stats = controller;
  }

  onLocationResolver(resolver: MyClawAppLocationResolver): void {
    this.locationResolver = resolver;
  }

  /** The run drained a queued injection at a turn boundary: lift the "queued" mark on the
   *  bubble that carried it, so the owner sees the message enter the run. */
  notifyAcked(owner: string, threadId: string, replyToId: string): void {
    this.broadcast(owner, { type: "chat.send.acked", threadId, replyToId });
    this.live.releaseQueued(owner, threadId, replyToId);
  }

  /**
   * Pushes the current model catalogue to every device of an owner, unasked. A login or logout
   * re-runs discovery, which only re-projects the in-memory picker: the app keeps the catalogue
   * it already holds until something asks again, so the ChatGPT models appear as "refresh needed"
   * instead of showing up with their efforts. Same frame `model.list` answers, so the app applies
   * it through the path it already has. Never throws: a push that cannot reach a device must not
   * fail the auth change.
   */
  /**
   * Hands the provider list to every connected surface, whatever its owner: the list is global, the
   * frame is the same for all of them, and only an authenticated socket is ever registered here.
   * A config file edited outside the app (by hand, or by another tool) reloads the server but says
   * nothing to the devices, which then keep rendering the list they were last handed.
   */
  pushAgentsConfig(frame: MyClawAppAgentsConfigResult): void {
    try {
      for (const ws of this.sockets.all()) this.sendFrame(ws, frame);
    } catch (err) {
      void myClawAppLog("debug", "agents config push failed", { error: String(err) });
    }
  }

  pushModelList(owner: string): void {
    if (!this.models) return;
    try {
      this.broadcast(owner, { type: "model.list.result", ...this.models.list() });
    } catch (err) {
      void myClawAppLog("debug", "model list push failed", { owner, error: String(err) });
    }
  }

  /** Stops the run of a session id (resolved here), so the adapter never reaches into core. The
   *  outcome is named, not a boolean: the second stop of a cycle must not be answered at all. */
  onStop(stop: (sessionId: string) => StopOutcome): void {
    this.stopRun = stop;
  }

  /**
   * The one door a stop takes on this channel, whatever carried it: the `chat.stop` frame of a
   * device, or a `/stop` typed in a thread. Both doors used to resolve the claim themselves, so a
   * stop was invisible to the window that did not press it -- and neither left anything for a
   * window that reloaded while the abort was still travelling.
   *
   * A claim that answers "stopped" is the cycle's first, so it is said exactly once: the frame
   * goes to every socket of the owner and is held with the turn in flight, where a reload finds
   * it for as long as the work it named has not departed (docs/stop.md, docs/live-turn-replay.md).
   * "stopping" and "idle" say nothing: a second answer for the same stop could only draw a
   * second bubble, and a stop with nothing to stop has nothing to report.
   */
  claimStop(sessionId: string, owner: string, threadId: string): StopOutcome {
    const outcome = this.stopRun ? this.stopRun(sessionId) : "idle";
    // A second press of a cycle already in flight draws nothing: one stop, one answer, which is
    // what the app's own one-per-cycle rule is built on.
    if (outcome === "stopping") return outcome;
    if (outcome !== "stopped") {
      // Nothing was running: the composer that pressed has a mark to lift, and no run end is
      // coming to lift it. Not journalled -- it answers a press, and a window that reloads reads
      // the run's own frames instead.
      this.broadcast(owner, { type: "chat.stop.result", threadId, outcome });
      return outcome;
    }
    const run = this.live.currentRun(owner, threadId);
    // A stopped run with no journal here: a background sub-agent outlives the turn that launched
    // it, and that turn's end closed the journal it opened. The abort is still travelling and the
    // end that reports it is journalled, so without this the frame goes nowhere, the window that
    // pressed Stop keeps reading "Stopping…" for good, and only leaving the thread -- which
    // refetches its page -- showed the run had stopped (owner, 2026-11-16).
    if (!this.live.isOpen(owner, threadId)) this.live.open(owner, threadId, run);
    const frame: MyClawAppRunStopping = {
      type: "chat.run.stopping",
      threadId,
      ...(run ? { run } : {}),
    };
    this.live.markStopping(owner, threadId, frame);
    this.broadcast(owner, frame);
    // The typed half of the same answer: `stopped` keeps the composer's spinner until the end
    // follows, and `idle` above is the one that lifts it. See `MyClawAppChatStopResult`.
    this.broadcast(owner, { type: "chat.stop.result", threadId, outcome });
    return outcome;
  }

  /**
   * Whether this thread has a run the app has not been told the end of.
   *
   * `runActive` alone answers "the engine still has work on this session", which can stay true for
   * a few milliseconds after the end frame went out -- the wind-down between the abort being
   * reported and the run's own entry leaving the registry. A window that syncs in that window is
   * told "a run is answering" and reopens the very run it just closed, with no end left to come:
   * the Stop button came back and stayed, over a chat that read "stopped" (measured 2026-11-26,
   * 17 ms of disagreement after a child's abort). The live journal is opened by the run's start
   * and closed by its end, so it is the one witness that cannot contradict the last frame the app
   * was handed.
   */
  private runOnThread(owner: string, threadId: string): boolean {
    if (!this.runActive) return false;
    if (!this.runActive(this.store.resolveSessionId(owner, threadId))) return false;
    return this.live.isOpen(owner, threadId);
  }

  /** Whether a session has a run in flight; injected because the adapter never reaches into core. */
  onRunActive(check: (sessionId: string) => boolean): void {
    this.runActive = check;
    this.store.onRunActive(check);
  }

  /** How many background children a session is waiting on; injected, like `onRunActive`. */
  onSubagentsActive(check: (sessionId: string) => number): void {
    this.subagentsActive = check;
  }

  /** Whether background work is going anywhere; injected, like `onSubagentsActive`. */
  onBackgroundWork(check: () => boolean): void {
    this.backgroundWork = check;
  }

  /** The `subagents` field for a single thread's frame: absent when nothing is running there. */
  private subagentsOf(owner: string, threadId: string): { subagents?: number } {
    if (!this.subagentsActive) return {};
    const count = this.subagentsActive(this.store.resolveSessionId(owner, threadId));
    return count > 0 ? { subagents: count } : {};
  }

  private withSubagents<T extends { threadId: string }>(owner: string, session: T): T & { subagents?: number } {
    if (!this.subagentsActive) return session;
    const count = this.subagentsActive(this.store.resolveSessionId(owner, session.threadId));
    return count > 0 ? { ...session, subagents: count } : session;
  }

  /**
   * Run lifecycle for one owner's sockets: the app pins its Stop button to these frames, not
   * to the stream bubbles, so the button survives tool calls and model turns.
   */
  /**
   * Pushes a thread's model state to the owner's devices, unasked. The header shows the share of
   * the context window this thread occupies, which moves at every turn of a run, and nothing
   * refreshed it between the opening of the thread and the end of the run: a long run displayed the
   * occupancy it had before starting. Same frame `model.get` answers, so the app applies it through
   * the path it already has.
   *
   * Never throws and never blocks the caller's turn: a header that failed to refresh must not fail
   * a run.
   */
  /**
   * The same push, addressed by the session id the agent hooks carry. Anything that is not one of
   * this channel's conversations is skipped: another channel's session, or a cron/sub-agent run the
   * app only displays, has no header of ours to refresh.
   */
  notifyModelStateForSession(sessionId: string): void {
    const match = APP_THREAD_SESSION.exec(sessionId);
    if (!match) return;
    void this.notifyModelState(match[1]!, match[2]!);
  }

  /**
   * A compaction started on this session, or settled. Broadcast for the windows that are watching
   * and held for the ones that are not: the journal replays it to whoever opens or reloads the
   * thread while it runs, which is the whole point -- the operation is minutes of silence, and
   * before this the only surface that showed it was the device that typed `/compact`.
   */
  notifyCompacting(sessionId: string, since: number | undefined): void {
    const match = APP_THREAD_SESSION.exec(sessionId);
    if (!match) return;
    const owner = match[1]!;
    const threadId = match[2]!;
    const frame: MyClawAppChatCompacting = {
      type: "chat.compacting",
      threadId,
      ...(since === undefined ? {} : { since: new Date(since).toISOString() }),
    };
    if (since === undefined) this.live.clearCompacting(owner, threadId);
    else this.live.markCompacting(owner, threadId, frame);
    this.broadcast(owner, frame);
  }

  /**
   * A fragment of the summary a compaction is writing, on its way to the windows watching it.
   *
   * Broadcast live and folded onto the held frame, so a window that was there sees the text
   * appear and a window that opens mid-compaction is handed what was written so far.
   */
  notifyCompactionProgress(sessionId: string, text: string): void {
    const match = APP_THREAD_SESSION.exec(sessionId);
    if (!match) return;
    const owner = match[1]!;
    const threadId = match[2]!;
    this.live.appendCompactingText(owner, threadId, text);
    this.broadcast(owner, { type: "chat.compacting.delta", threadId, text });
  }

  /** The same road, for what the summarizer is thinking before it writes a word. */
  notifyCompactionReasoning(sessionId: string, reasoning: string): void {
    const match = APP_THREAD_SESSION.exec(sessionId);
    if (!match) return;
    const owner = match[1]!;
    const threadId = match[2]!;
    this.live.appendCompactingReasoning(owner, threadId, reasoning);
    this.broadcast(owner, { type: "chat.compacting.delta", threadId, reasoning });
  }

  async notifyModelState(owner: string, threadId: string): Promise<void> {
    if (!this.models) return;
    try {
      const state = await this.models.current(owner, threadId);
      this.broadcast(owner, { type: "model.result", threadId, ...state });
    } catch (err) {
      await myClawAppLog("debug", "model state push failed", { threadId, error: String(err) });
    }
  }

  notifyRun(owner: string, threadId: string, active: boolean, reason?: "done" | "aborted" | "error", triggerId?: string): void {
    // A run that ends well or is stopped closes the episode: the wait and its attempts are over. A
    // run that starts is not an end -- the retry's own Continue starts one, and it must keep its count.
    // An error is settled by the failure path, which is the one that knows whether to re-arm.
    if (!active && reason !== "error") void this.cancelQuotaWait(owner, threadId);
    // The run's own lifecycle owns the journal: opened here, dropped at the end, because past the
    // end the session holds the same turn and two writers for one state is one too many. The
    // frames follow the journal's transitions and nothing else: a run announced twice (the same
    // run reached from two callers) is one run, one start and one end on the wire, and the
    // journal of the run in flight is never replaced under it -- docs/live-turn-replay.md.
    if (active) {
      // The send that opens this run was parked while a compaction rewrote the history: the run
      // is what drains it, so the mark it wears lifts here, as it does for an injected one.
      if (triggerId && this.live.isQueued(owner, threadId, triggerId)) {
        this.broadcast(owner, { type: "chat.send.acked", threadId, replyToId: triggerId });
      }
      const run = currentRunId();
      // Named to the journal, not only to the frame: a stop claim arrives on a socket long after
      // this call returned, and the "stopping" frame it emits has to say which run it holds.
      if (!this.live.open(owner, threadId, run)) return;
      this.broadcast(owner, {
        type: "chat.run.start",
        threadId,
        ...(run ? { run } : {}),
      });
      return;
    }
    if (!this.live.close(owner, threadId)) return;
    this.broadcast(owner, {
      type: "chat.run.end",
      threadId,
      reason: reason ?? "done",
      ...(currentRunId() ? { run: currentRunId() } : {}),
    });
  }

  /**
   * A sub-agent lifecycle event (spawn/complete/kill/reset) changed a conversation's roster. The
   * roster is pull-only by default; this rebuilds it from the caller session and pushes the same
   * `subagents.list.result` frame the app already knows, so every window of the owner updates
   * live instead of waiting for the next `subagents.list` request.
   *
   * Best-effort and never throws: a roster push that failed must not break the run that triggered
   * it. The caller session is the parent chat session the hook carries.
   */
  async notifyRoster(parentSessionId: string): Promise<void> {
    if (!this.subagents) return;
    const match = APP_THREAD_SESSION.exec(parentSessionId);
    if (!match) return;
    const previous = this.rosterPushes.get(parentSessionId) ?? Promise.resolve();
    const push = previous.catch(() => {}).then(async () => {
      const owner = match[1]!;
      const threadId = match[2]!;
      try {
        const agents = await this.subagents!.list(parentSessionId);
        this.broadcast(owner, { type: "subagents.list.result", threadId, agents });
      } catch (err) {
        await myClawAppLog("debug", "roster push failed", { threadId, error: String(err) });
      }
    });
    const tracked = push.finally(() => {
      if (this.rosterPushes.get(parentSessionId) === tracked) this.rosterPushes.delete(parentSessionId);
    });
    this.rosterPushes.set(parentSessionId, tracked);
    await tracked;
  }

  /**
   * Journals a run that died, so the error outlives the stream frame that showed it. Swallows its
   * own failure: this is called from a path that is already handling an error, and losing the
   * record of it must not replace the error the owner is being told about.
   */
  async recordFailure(owner: string, threadId: string, error: string, bubbleId?: string): Promise<void> {
    try {
      await this.store.recordFailure(owner, threadId, error, bubbleId);
    } catch (err) {
      void myClawAppLog("error", "failure journal failed", { owner, threadId, error: String(err) });
    }
  }

  /**
   * The send is waiting for a compaction to finish before its run can start. Sent on its own
   * frame rather than as a notice bubble: it belongs to the message the owner already sees, and
   * the app lifts it when the stream finally arrives.
   */
  notifyQueued(owner: string, threadId: string, replyToId: string, reason: "compaction" | "injection"): void {
    const queued: MyClawAppServerFrame = { type: "chat.send.queued", threadId, replyToId, reason };
    this.broadcast(owner, queued);
    // Held even when the bubble has aged out of `recentSends` (an LRU of 64): the mark is what the
    // run's ack lifts, and a send whose bubble the cache no longer holds would be marked on the
    // device and never acked -- wearing "queued" for the whole run, and replayed on every reload.
    // The bubble only enriches the replay; it is not what makes the mark liftable.
    const bubble = this.recentSends.get(`${owner}\u0000${threadId}\u0000${replyToId}`);
    this.live.holdQueued(owner, threadId, replyToId, bubble ? [bubble, queued] : [queued]);
  }

  /**
   * A compaction boundary, drawn while the owner is watching the run that caused it.
   *
   * Broadcast, like any frame addressed to a conversation, and carrying the entry id so the
   * device that already has it from a history load does not draw it twice. No notification and no
   * ring ride along: an automatic compaction is not an event the owner has to be told about.
   */
  notifyCompaction(sessionId: string, boundary: { id: string; summary: string; count: number; archive?: string }): void {
    const match = APP_THREAD_SESSION.exec(sessionId);
    if (!match) return;
    const owner = match[1]!;
    const threadId = match[2]!;
    this.broadcast(owner, {
      type: "chat.compaction",
      threadId,
      id: boundary.id,
      summary: boundary.summary,
      count: boundary.count,
      ...(boundary.archive ? { archive: boundary.archive } : {}),
      ts: new Date().toISOString(),
    });
  }

  /**
   * The orchestrator (the workspaces tool) switched a conversation's workspace: the same frame
   * the app's own menu broadcasts, so every open window moves the badge without a reload.
   */
  notifySessionWorkspace(sessionId: string, workspace: string | undefined): void {
    const match = APP_THREAD_SESSION.exec(sessionId);
    if (!match) return;
    const owner = match[1]!;
    const threadId = match[2]!;
    this.broadcast(owner, { type: "session.workspace.set.result", threadId, workspace: workspace ?? "default" });
  }

  /**
   * The workspace catalog changed outside this channel's own handlers (the agent's workspaces
   * tool edits config.json): the fresh list goes to every open window so the pickers and the
   * workspaces page follow without a reload, with the frame the settings handlers broadcast.
   */
  notifyWorkspaces(): void {
    if (!this.workspacesCtrl) return;
    try {
      const frame: MyClawAppServerFrame = { type: "workspaces.list.result", workspaces: this.workspacesCtrl.list() };
      for (const ws of this.sockets.all()) this.sendFrame(ws, frame);
    } catch {
      // The list is read from the live config; an unreadable config answers nothing, as the
      // handlers refuse on their own.
    }
  }

  /**
   * Delivered to every socket of the owner, like any other frame addressed to a conversation.
   * Transcripts arrive keyed by the file they came from; the id in the path is what the device
   * knows its bubbles by, so the mapping happens here rather than in the agent.
   */
  sendTranscript(
    owner: string,
    threadId: string,
    replyToId: string,
    transcripts: Array<{ path: string; text: string }>,
  ): void {
    const items: Array<{ id: string; text: string }> = [];
    for (const entry of transcripts) {
      const parsed = parseStoredName(basename(entry.path));
      if (parsed) items.push({ id: parsed.id, text: entry.text });
    }
    if (items.length === 0) return;
    for (const ws of this.socketsFor(owner)) {
      this.sendFrame(ws, { type: "chat.transcript", threadId, replyToId, items });
    }
  }

  /** Rebuilt per frame: config is replaced wholesale on a hot reload, so a handler must read
   *  the one in force when the frame arrived. */
  private deviceDeps(): MyClawAppDeviceDeps {
    return {
      config: this.config,
      sockets: this.sockets,
      sendFrame: (ws, frame) => this.sendFrame(ws, frame),
    };
  }

  private nodeDeps(): MyClawAppNodeDeps {
    return {
      nodes: () => this.nodesConfig?.(),
      sockets: this.sockets,
      sendFrame: (ws, frame) => this.sendFrame(ws, frame),
    };
  }

  private socketsFor(owner: string): ServerWebSocket<MyClawAppSessionData>[] {
    return this.sockets.forOwner(owner);
  }

  private broadcast(owner: string, frame: MyClawAppServerFrame): void {
    for (const ws of this.socketsFor(owner)) this.sendFrame(ws, frame);
  }

  /** The owner's other windows: for a frame the sender is the one surface that already has it. */
  private broadcastExcept(sender: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppServerFrame): void {
    for (const ws of this.socketsFor(sender.data.owner)) {
      if (ws !== sender) this.sendFrame(ws, frame);
    }
  }

  private deviceFor(deviceId: string, token: string): boolean {
    const device = this.config.devices?.[deviceId];
    if (!device) return false;
    if (device.enabled === false) return false;
    // Constant-time compare: a token check with early exit would leak the prefix by timing.
    const expected = createHash("sha256").update(device.token).digest();
    const provided = createHash("sha256").update(token).digest();
    return timingSafeEqual(expected, provided);
  }

  /** Rebuilt per request: the caches are passed by reference, the controller by value, so a
   *  skills controller registered after boot is the one a request sees. */
  private filesDeps(): MyClawAppFilesDeps {
    return {
      skills: this.skills,
      files: this.files,
      media: this.media,
      mediaOrder: this.mediaOrder,
      thumbnails: this.thumbnails,
    };
  }

  private async handleFetch(req: Request, server: Server<MyClawAppSessionData>): Promise<Response | undefined> {
    const url = new URL(req.url);

    // The remote-node surface answers /node and /node/*, and nothing else: a `null` falls through
    // to the routes below, a Response is the answer, and `undefined` means it upgraded. Its own
    // protocol on this port, like the pairing shell. docs/remote-nodes.md.
    if (this.nodeSurface) {
      const reply = await this.nodeSurface.handle(
        req,
        server as unknown as Server<NodeSocketData>,
        { ip: clientIp(this.config, req.headers, server.requestIP(req)?.address) },
      );
      if (reply !== null) return reply;
    }

    // Every authenticated route resolves its device the same way: the query pair a native client
    // presents, or the session cookie a browser cannot avoid sending. One resolver, so a route
    // can never end up covering one of the two and not the other.
    if (url.pathname === "/media" && req.method === "POST") {
      const deviceId = this.authenticate(req, url);
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      return handleUpload(this.filesDeps(), ownerFor(this.config, deviceId), req);
    }

    // The resumable transfer's four steps, same auth and owner as the one-shot POST above
    // (docs/resumable-upload.md). Matched before the `/media/` read routes, which would
    // otherwise read `upload/...` as a media id.
    if (url.pathname === "/media/upload/init" && req.method === "POST") {
      const deviceId = this.authenticate(req, url);
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      return handleUploadInit(this.filesDeps(), ownerFor(this.config, deviceId), req);
    }

    if (url.pathname === "/media/upload/state" && req.method === "GET") {
      const deviceId = this.authenticate(req, url);
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      return handleUploadState(ownerFor(this.config, deviceId), url.searchParams.get("upload") ?? "");
    }

    if (url.pathname === "/media/upload/chunk" && req.method === "POST") {
      const deviceId = this.authenticate(req, url);
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      return handleUploadChunk(this.filesDeps(), ownerFor(this.config, deviceId), req);
    }

    if (url.pathname === "/media/upload/complete" && req.method === "POST") {
      const deviceId = this.authenticate(req, url);
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      return handleUploadComplete(this.filesDeps(), ownerFor(this.config, deviceId), req);
    }

    // The PDF page fetches its document itself, and a Range header is not CORS-safelisted: the
    // browser asks first. Answered before authentication on purpose -- a preflight carries no
    // credential, and the GET it precedes is refused the same way any other unauthenticated one is.
    if (url.pathname.startsWith("/media/") && req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Range",
          "Access-Control-Max-Age": "600",
        },
      });
    }

    if (url.pathname.startsWith("/media/")) {
      const id = url.pathname.slice("/media/".length);
      const deviceId = this.authenticate(req, url, "ticket");
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      return serveMedia(this.filesDeps(), id, ownerFor(this.config, deviceId), url.searchParams.get("thumb") === "1", req.headers.get("range"), url.searchParams.get("view"));
    }

    if (url.pathname === "/skills") {
      if (!this.authenticate(req, url, "ticket")) return new Response("Unauthorized", { status: 401 });
      return serveSkill(this.filesDeps(), 
        url.searchParams.get("source") ?? "",
        url.searchParams.get("name") ?? "",
        url.searchParams.get("workspace") ?? undefined,
      );
    }

    if (url.pathname === "/health") {
      if (!this.authenticate(req, url)) return new Response("Unauthorized", { status: 401 });
      // Background work outlives the run that started it: a child or a job still working with no
      // controller alive is exactly the work an update restart would kill (owner, 2026-11-29).
      return Response.json({ activeRun: runRegistry.hasAny() || (this.backgroundWork?.() ?? false) });
    }

    if (url.pathname === "/app-update") {
      if (!this.authenticate(req, url)) return new Response("Unauthorized", { status: 401 });
      // A device may name its own channel (`?channel=nightly`); absent, it follows the server's.
      return Response.json(await latestAppUpdate(resolveUpdateChannel(this.updateChannel?.() ?? "stable", url.searchParams.get("channel"))));
    }

    if (url.pathname === "/app-update/apk" && req.method === "GET") {
      if (!this.authenticate(req, url)) return new Response("Unauthorized", { status: 401 });
      const info = await latestAppUpdate(resolveUpdateChannel(this.updateChannel?.() ?? "stable", url.searchParams.get("channel")));
      if (!info.ok) return new Response(info.error, { status: 404 });
      return streamAppApk(info);
    }

    // The files page's transfer halves -- docs/files-page.md. Same credential as the APK route:
    // the query pair a native client presents, or the browser's session cookie.
    if (url.pathname === "/fs/upload" && req.method === "POST") {
      const deviceId = this.authenticate(req, url);
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      return fsUpload(req, deviceId);
    }

    if (url.pathname === "/fs/download" && req.method === "GET") {
      if (!this.authenticate(req, url, "ticket")) return new Response("Unauthorized", { status: 401 });
      return fsDownload(url.searchParams.get("path"));
    }

    const secure = requestIsSecure(this.config, url, req.headers, server.requestIP(req)?.address);
    const host = requestHost(this.config, url, req.headers, server.requestIP(req)?.address);

    if (url.pathname === "/my-claw-app/pair") {
      if (!pairingEnabled(this.config)) return new Response("Not Found", { status: 404 });
      if (req.headers.get("upgrade") !== "websocket") {
        return new Response("Upgrade Required", { status: 426 });
      }
      const data: PairSocketData = {
        pairing: true,
        deviceId: "",
        owner: "",
        lastSeen: Date.now(),
        host,
        secure,
        origin: req.headers.get("origin") ?? undefined,
        ip: clientIp(this.config, req.headers, server.requestIP(req)?.address),
        userAgent: req.headers.get("user-agent") ?? undefined,
      };
      // Nothing here is authenticated, so the only defence is arithmetic: an upgrade costs a
      // socket and a file descriptor, and a client that never says `pair.hello` was under no
      // limit at all. The per-IP quota of the pairing store only starts at that first frame.
      if (this.pairSocketCount() >= MAX_PAIR_SOCKETS) {
        void myClawAppLog("warn", "pairing upgrade refused: too many open pairing sockets", {
          ip: data.ip, open: this.pairSocketCount(),
        });
        return new Response("Too Many Requests", { status: 429 });
      }
      if (server.upgrade(req, { data })) return undefined;
      return new Response("Upgrade Failed", { status: 500 });
    }

    if (url.pathname === "/my-claw-app/ticket" && req.method === "POST") {
      // `myclaw device add` mints the device by writing the config, then asks the running daemon
      // for a claim code: a ticket lives in memory, and the CLI is another process. The caller
      // authenticates with the credential it just created, so it can only ever ticket itself.
      const deviceId = this.presented(req, url);
      if (!deviceId) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!pairingEnabled(this.config)) {
        return new Response("Pairing disabled", { status: 409 });
      }
      const device = this.config.devices?.[deviceId];
      if (!device) return new Response("Unauthorized", { status: 401 });
      const ticket = createTicket(this.config, {
        deviceId,
        owner: ownerFor(this.config, deviceId),
        name: device.name ?? deviceId,
        token: device.token,
      });
      return Response.json({ code: ticket.code, expiresAt: ticket.expiresAt, host });
    }

    if (url.pathname === "/my-claw-app/session" && req.method === "POST") {
      if (!pairingEnabled(this.config)) return new Response("Not Found", { status: 404 });
      return this.pairSockets.handleSessionPost(req, secure);
    }

    if (url.pathname === "/pair") {
      if (!pairingEnabled(this.config)) return new Response("Not Found", { status: 404 });
      // Already paired: the shell has nothing to offer, and showing a code would mint a second
      // device for a browser that already has one.
      if (this.cookieDevice(req)) {
        return new Response(null, { status: 302, headers: securityHeaders({ Location: "/" }) });
      }
      return pairPageResponse();
    }

    if (url.pathname === "/my-claw-app") {
      if (req.headers.get("upgrade") !== "websocket") {
        return new Response("Upgrade Required", { status: 426 });
      }
      const presented = this.presented(req, url);
      const cookieDevice = presented ? null : this.cookieDevice(req);
      if (cookieDevice && !this.originMatches(req, host)) {
        // A WebSocket handshake ignores the same-origin policy, so a cookie-authenticated socket
        // is reachable from any page unless the Origin is checked here.
        return new Response("Forbidden", { status: 403 });
      }
      const deviceId = presented ?? cookieDevice;
      if (!deviceId) return new Response("Unauthorized", { status: 401 });
      if (server.upgrade(req, { data: { deviceId, owner: ownerFor(this.config, deviceId), lastSeen: Date.now() } })) {
        return undefined;
      }
      return new Response("Upgrade Failed", { status: 500 });
    }

    if (webEnabled(this.config)) {
      if (!this.cookieDevice(req)) {
        // A navigation is sent to the pairing shell; anything else gets a bare 401, so an
        // unauthenticated client cannot map what is installed by reading 404s.
        const wantsHtml = (req.headers.get("accept") ?? "").includes("text/html");
        if (wantsHtml && pairingEnabled(this.config)) {
          return new Response(null, {
            status: 302,
            headers: securityHeaders({ Location: pairRedirect(url.pathname) }),
          });
        }
        return new Response("Unauthorized", { status: 401, headers: securityHeaders() });
      }
      const served = await serveBundle(this.config, url.pathname);
      if (served) return served;
    }

    return new Response("Not Found", { status: 404 });
  }

  /**
   * The device behind a request. A native client presents its credential in headers; a media
   * view, which cannot, a ticket in the URL (`media-ticket.ts`), accepted on the read routes only
   * (`"ticket"`); a browser lets its session cookie speak. docs/my-claw-app-channel.md, "Credentials".
   */
  private authenticate(req: Request, url: URL, accepts?: "ticket"): string | null {
    const presented = this.presented(req, url);
    if (presented) return presented;
    if (accepts === "ticket") {
      const ticket = url.searchParams.get("ticket");
      if (ticket) {
        const deviceId = verifyTicket(ticket, (id) => this.enabledToken(id));
        if (deviceId) return deviceId;
      }
    }
    return this.cookieDevice(req);
  }

  /**
   * The device credential a native client presents: `X-My-Claw-Device` and
   * `Authorization: Bearer <token>`. A URL is logged by every proxy on the way, and this token
   * opens everything. The `?device=&token=` of apps before v0.6.145 is still read, for one
   * release, so that they can fetch the update that stops sending it; each use is logged.
   */
  private presented(req: Request, url: URL): string | null {
    const headerDevice = req.headers.get("x-my-claw-device") ?? "";
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
    if (headerDevice && bearer) return this.deviceFor(headerDevice, bearer) ? headerDevice : null;
    const queryDevice = url.searchParams.get("device") ?? "";
    const queryToken = url.searchParams.get("token") ?? "";
    if (!queryDevice || !queryToken || !this.deviceFor(queryDevice, queryToken)) return null;
    if (!this.legacyWarned.has(queryDevice)) {
      this.legacyWarned.add(queryDevice);
      void myClawAppLog("warn", "device credential in a URL: an app older than v0.6.145, accepted until the next major release", {
        deviceId: queryDevice, path: url.pathname,
      });
    }
    return queryDevice;
  }

  private legacyWarned = new Set<string>();

  private enabledToken(deviceId: string): string | undefined {
    const device = this.config.devices?.[deviceId];
    return device && device.enabled !== false && device.token ? device.token : undefined;
  }

  /**
   * The socket's media ticket (`media-ticket.ts`): sent as it opens, again as the bucket turns,
   * and on request, because an app whose UI restarted over a socket the native service kept open
   * never sees the socket open.
   */
  private sendMediaTicket(ws: ServerWebSocket<MyClawAppSessionData>, now = Date.now()): void {
    const token = this.enabledToken(ws.data.deviceId);
    if (!token) return;
    const { ticket, expiresAt } = mintTicket(ws.data.deviceId, token, now);
    ws.data.ticketExpiresAt = expiresAt;
    this.sendFrame(ws, { type: "media.ticket", ticket, expiresAt });
  }

  /** The device a session cookie stands for, or null. Never trusts a cookie for a disabled device. */
  private cookieDevice(req: Request): string | null {
    const sessionId = readCookie(req.headers.get("cookie"), SESSION_COOKIE);
    const deviceId = deviceOfSession(sessionId);
    if (!deviceId) return null;
    const device = this.config.devices?.[deviceId];
    if (!device || device.enabled === false) return null;
    return deviceId;
  }

  /** An Origin is compared with the host the browser used, not with a configured name: the
   *  instance is reached by tailnet name, LAN name and raw IP, and none of them is canonical. */
  private originMatches(req: Request, host: string): boolean {
    const origin = req.headers.get("origin");
    if (!origin) return true;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  /** One extraction per video: an in-flight promise dedupes concurrent first requests, and the
   *  file on disk answers every later one. */
  private thumbnails = new Map<string, Promise<string | undefined>>();

  private handleOpen(ws: ServerWebSocket<MyClawAppSessionData>): void {
    if ((ws.data as Partial<NodeSocketData>).node === true) {
      this.nodeSurface?.open(ws as unknown as ServerWebSocket<NodeSocketData>);
      return;
    }
    if (ws.data.pairing) {
      this.pairing.add(ws as unknown as ServerWebSocket<PairSocketData>);
      void myClawAppLog("info", "pairing socket opened", { ip: ws.data.ip, origin: ws.data.origin });
      return;
    }
    void touchDevice(this.config, ws.data.deviceId);
    // Several surfaces of one device are welcome. Closing the previous one used to make two tabs
    // of a browser fight over a device id that belongs to the profile, not to the tab -- see
    // SocketRegistry.
    this.sockets.add(ws);
    void myClawAppLog("info", "device connected", {
      deviceId: ws.data.deviceId,
      surfaces: this.sockets.countFor(ws.data.deviceId),
    });
    // The server names itself first: the settings page labels its "connected" state with it.
    void readAppVersion().then((version) => this.sendFrame(ws, { type: "hello", version, receipts: true, capabilities: { apns: Boolean(this.notifications?.apns) } }));
    this.sendMediaTicket(ws);
    const locationCapabilities: MyClawAppLocationCapabilities = {
      type: "location.capabilities",
      ...(this.locationResolver?.capabilities() ?? { enabled: false, address: false, provider: "geoapify" as const }),
    };
    this.sendFrame(ws, locationCapabilities);
    // A pending question outlives the socket it was asked on: nothing pushed while a device was
    // down is replayed, and the run is still blocked on the answer. The whole list is sent, and
    // an empty one is just as meaningful -- it is what clears a card left over by a server that
    // died holding a question.
    this.sendFrame(
      ws,
      questionPendingFrame(questionManager.list().filter((question) => question.owner === ws.data.owner)),
    );
    // Approvals, for the same reason and with the same contract. The sheet is broadcast once, and
    // the live turn journal only replays it to a `session.sync` of the thread it belongs to: an
    // approval raised on another thread, or while this device was asleep, was never asked again,
    // and the tool sat out its two minutes and was denied without the owner seeing anything. The
    // empty list is meaningful too, it clears a sheet left over by a restart.
    this.sendFrame(ws, {
      type: "approval.pending",
      entries: [...this.pendingApprovals.values()]
        .filter((pending) => pending.audit.owner === ws.data.owner)
        .map(({ frame }) => {
          const { type: _type, ...entry } = frame;
          return entry;
        }),
    });
    // The device needs the VAPID public key before it can register with its distributor;
    // sent at connect so the app can register on startup without another round-trip.
    void this.notifications?.info().then((vapidPublicKey) => {
      if (vapidPublicKey || this.notifications?.apns) this.sendFrame(ws, { type: "notifications.info", vapidPublicKey: vapidPublicKey ?? "", ...(this.notifications?.apns ? { apns: { relayURL: this.notifications.apns.relayURL } } : {}) });
    });
  }

  private handleClose(ws: ServerWebSocket<MyClawAppSessionData>): void {
    if ((ws.data as Partial<NodeSocketData>).node === true) {
      this.nodeSurface?.close(ws as unknown as ServerWebSocket<NodeSocketData>);
      return;
    }
    if (ws.data.pairing) {
      this.pairing.delete(ws as unknown as ServerWebSocket<PairSocketData>);
      this.pairSockets.close(ws as unknown as ServerWebSocket<PairSocketData>);
      return;
    }
    this.sockets.remove(ws);
    if (this.notifications?.apns && this.sockets.countFor(ws.data.deviceId) === 0) {
      this.detach(this.notifications.setForeground(ws.data.deviceId, { foreground: false }), "clearAPNsForeground");
    }
    this.statusWatch.unwatch(ws);
    this.quotaWatch.unwatch(ws);
    this.fsWatches.drop(ws);
    this.browserLive.drop(ws);
    void myClawAppLog("info", "device disconnected", {
      deviceId: ws.data.deviceId,
      surfaces: this.sockets.countFor(ws.data.deviceId),
    });
  }

  /**
   * Nothing a device sends may reach the process-level crash handlers. A frame is typed on the
   * wire and nowhere else: one missing field used to throw straight out of this callback (or out
   * of the promise a handler returned) and take the whole daemon, every channel with it, down.
   */
  private handleMessage(ws: ServerWebSocket<MyClawAppSessionData>, message: string | Buffer): void {
    try {
      if ((ws.data as Partial<NodeSocketData>).node === true) {
        this.nodeSurface?.message(ws as unknown as ServerWebSocket<NodeSocketData>, typeof message === "string" ? message : Buffer.from(message).toString("utf8"));
        return;
      }
      this.routeFrame(ws, message);
    } catch (err) {
      void myClawAppLog("error", "frame dispatch threw", {
        deviceId: ws.data.deviceId, error: String(err),
      });
    }
  }

  /** Same contract as `handleMessage`, for a handler that answers after its callback returned. */
  private detach(work: Promise<unknown>, handler: string): void {
    void work.catch((err) => {
      void myClawAppLog("error", "frame handler failed", { handler, error: String(err) });
    });
  }

  /**
   * The adapter state a settings handler runs against, read at dispatch: a controller is
   * registered after the constructor, so this is the same lookup the methods used to do.
   */
  private settingsDeps(): MyClawAppSettingsDeps {
    return {
      voice: this.voice,
      updateChannel: this.updateChannelCtrl,
      models: this.models,
      agents: this.agents,
      tags: this.tags,
      providers: this.providers,
      skills: this.skills,
      mcp: this.mcp,
      tools: this.tools,
      instructions: this.instructions,
      jobs: this.jobs,
      uiPrefs: this.uiPrefs,
      services: this.services,
      accounts: this.accounts,
      configEditor: this.configEditor,
      workspacesCtrl: this.workspacesCtrl,
      commandHandler: this.commandHandler,
      sendFrame: (ws, frame) => this.sendFrame(ws, frame),
      broadcastFrame: (owner, frame) => this.broadcast(owner, frame),
      refuse: (ws, scope, message, data) => this.refuse(ws, scope, message, data),
      sessionIdOf: (ws, threadId) => this.sessionIdOf(ws, threadId),
      statusChanged: (owner, threadId) => this.statusChanged(this.store.resolveSessionId(owner, threadId)),
      siphonChanged: (owner, threadId) => this.siphonChanged(owner, threadId),
    };
  }

  private fsDeps(): MyClawAppFsDeps {
    return {
      fs: this.fs,
      watches: this.fsWatches,
      sendFrame: (ws, frame) => this.sendFrame(ws, frame),
      refuse: (ws, scope, message, data) => this.refuse(ws, scope, message, data),
    };
  }

  private routeFrame(ws: ServerWebSocket<MyClawAppSessionData>, message: string | Buffer): void {
    ws.data.lastSeen = Date.now();
    const raw = typeof message === "string" ? message : Buffer.from(message).toString("utf8");

    // A pairing socket never reaches a chat handler: it is unauthenticated, and its four frames
    // are the only thing this port accepts without a credential.
    if (ws.data.pairing) {
      void this.pairSockets.message(ws as unknown as ServerWebSocket<PairSocketData>, raw);
      return;
    }

    let frame: MyClawAppClientFrame | undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && typeof (parsed as { type?: unknown }).type === "string") {
        frame = parsed as MyClawAppClientFrame;
      }
    } catch {
      // Not JSON: treated as a plain-text chat.send (console mode).
    }

    if (!frame) {
      this.detach(this.emitChatSend(ws, { type: "chat.send", id: crypto.randomUUID(), text: raw }), "emitChatSend");
      return;
    }

    switch (frame.type) {
      case "chat.send":
        this.detach(this.emitChatSend(ws, frame), "emitChatSend");
        break;
      case "location.preview":
        this.detach(this.handleLocationPreview(ws, frame), "handleLocationPreview");
        break;
      case "approval.response":
        this.resolveApproval(frame);
        break;
      case "question.reply":
        this.resolveQuestion(frame);
        break;
      case "undo.choose":
        this.resolveUndo(frame);
        break;
      case "undo.choose.list":
        this.resolveUndoList(frame);
        break;
      case "undo.cancel":
        this.cancelUndo(frame);
        break;
      case "approval.history":
        this.handleApprovalHistory(ws, frame);
        break;
      case "approval.grants":
        this.sendGrants(ws);
        break;
      case "approval.grant.remove":
        this.detach(this.removeGrant(ws, frame), "removeGrant");
        break;
      case "media.ticket.get":
        this.sendMediaTicket(ws);
        break;
      case "ping":
        // Answered, because the browser client has no transport-level ping of its own and its
        // fallback (watching bufferedAmount) cannot see a dead peer: fifteen bytes reach the
        // kernel buffer of a socket whose other end is long gone. This reply is the only proof
        // the link is still two-way.
        this.sendFrame(ws, { type: "pong" });
        break;
      case "device.capabilities":
        // Accepted and ignored: capabilities gate the M3 device tools.
        break;
      case "session.list":
        this.detach(this.handleSessionList(ws, frame), "handleSessionList");
        break;
      case "diag.snapshot":
        this.detach(this.handleDiagSnapshot(ws, ws.data.owner, frame), "handleDiagSnapshot");
        break;
      case "diag.report":
        this.detach(this.handleDiagReport(ws, frame), "handleDiagReport");
        break;
      case "logs.tail":
        this.detach(this.handleLogsTail(ws, frame), "handleLogsTail");
        break;
      case "commands.list":
        void ws.send(JSON.stringify({
          type: "commands.list.result",
          commands: APP_COMMANDS.map(({ command, description }) => ({ name: command, description })),
        }));
        break;
      case "files.list":
        this.detach(this.handleFilesList(ws, frame), "handleFilesList");
        break;
      case "session.rename":
        this.detach(this.handleSessionRename(ws, frame), "handleSessionRename");
        break;
      case "session.workspace.set":
        this.detach(this.handleSessionWorkspaceSet(ws, frame), "handleSessionWorkspaceSet");
        break;
      case "voice.mode.get":
        this.detach(handleVoiceMode(this.settingsDeps(), ws, undefined), "handleVoiceMode");
        break;
      case "voice.mode.set":
        this.detach(handleVoiceMode(this.settingsDeps(), ws, frame.mode), "handleVoiceMode");
        break;
      case "update.channel.get":
        this.detach(handleUpdateChannel(this.settingsDeps(), ws, undefined), "handleUpdateChannel");
        break;
      case "update.channel.set":
        this.detach(handleUpdateChannel(this.settingsDeps(), ws, frame.channel), "handleUpdateChannel");
        break;
      case "services.get":
        this.detach(handleServices(this.settingsDeps(), ws, undefined), "handleServices");
        break;
      case "services.set": {
        const { type: _type, ...choice } = frame;
        this.detach(handleServices(this.settingsDeps(), ws, choice), "handleServices");
        break;
      }
      case "services.free":
        this.detach(handleServices(this.settingsDeps(), ws, { free: frame.id }), "handleServices");
        break;
      case "accounts.get":
      case "accounts.login":
      case "accounts.cancel":
      case "accounts.code":
      case "accounts.token":
      case "accounts.logout":
      case "accounts.add":
      case "accounts.rename":
        this.detach(handleAccounts(this.settingsDeps(), ws, frame), "handleAccounts");
        break;
      case "uiPrefs.get":
        this.detach(handleUiPrefs(this.settingsDeps(), ws, undefined), "handleUiPrefs");
        break;
      case "uiPrefs.set":
        this.detach(handleUiPrefs(this.settingsDeps(), ws, frame.prefs), "handleUiPrefs");
        break;
      case "update.run":
        this.detach(handleUpdateRun(this.settingsDeps(), ws), "handleUpdateRun");
        break;
      case "model.refresh":
        this.detach(handleModelRefresh(this.settingsDeps(), ws), "handleModelRefresh");
        break;
      case "model.list":
        this.detach(handleModelList(this.settingsDeps(), ws), "handleModelList");
        break;
      case "model.endpoints":
        this.detach(handleModelEndpoints(this.settingsDeps(), ws, frame.model, frame.sort), "handleModelEndpoints");
        break;
      case "models.upsert":
        this.detach(handleModelUpsert(this.settingsDeps(), ws, frame), "handleModelUpsert");
        break;
      case "models.remove":
        this.detach(handleModelRemove(this.settingsDeps(), ws, frame), "handleModelRemove");
        break;
      case "skills.copy":
      case "skills.move":
        this.detach(handleSkillsTransfer(this.settingsDeps(), ws, frame), "handleSkillsTransfer");
        break;
      case "skills.list":
        this.detach(handleSkillsList(this.settingsDeps(), ws), "handleSkillsList");
        break;
      case "workspaces.list":
        this.detach(handleWorkspacesList(this.settingsDeps(), ws), "handleWorkspacesList");
        break;
      case "workspaces.add":
        this.detach(handleWorkspacesAdd(this.settingsDeps(), ws, frame), "handleWorkspacesAdd");
        break;
      case "workspaces.remove":
        this.detach(handleWorkspacesRemove(this.settingsDeps(), ws, frame), "handleWorkspacesRemove");
        break;
      case "workspaces.rename":
        this.detach(handleWorkspacesRename(this.settingsDeps(), ws, frame), "handleWorkspacesRename");
        break;
      case "workspaces.path.set":
        this.detach(handleWorkspacesSetPath(this.settingsDeps(), ws, frame), "handleWorkspacesSetPath");
        break;
      case "mcp.list":
        this.detach(handleMcpList(this.settingsDeps(), ws), "handleMcpList");
        break;
      case "tools.list":
        this.detach(handleToolsList(this.settingsDeps(), ws), "handleToolsList");
        break;
      case "instructions.list":
        this.detach(handleInstructionsList(this.settingsDeps(), ws), "handleInstructionsList");
        break;
      case "instructions.get":
        this.detach(handleInstructionsGet(this.settingsDeps(), ws, frame), "handleInstructionsGet");
        break;
      case "instructions.set":
        this.detach(handleInstructionsSet(this.settingsDeps(), ws, frame), "handleInstructionsSet");
        break;
      case "instructions.layer.set":
        this.detach(handleInstructionsLayerSet(this.settingsDeps(), ws, frame), "handleInstructionsLayerSet");
        break;
      case "model.get":
        this.detach(handleModel(this.settingsDeps(), ws, frame.threadId, undefined), "handleModel");
        break;
      case "model.set":
        this.detach(handleModel(this.settingsDeps(), ws, frame.threadId, frame.model), "handleModel");
        break;
      case "model.effort.set":
        this.detach(handleModelEffort(this.settingsDeps(), ws, frame.threadId, frame.level), "handleModelEffort");
        break;
      case "model.context.set":
        this.detach(handleModelContext(this.settingsDeps(), ws, frame), "handleModelContext");
        break;
      case "model.siphon.set":
        this.detach(handleModelSiphon(this.settingsDeps(), ws, frame), "handleModelSiphon");
        break;
      case "agents.config.get":
        this.detach(handleAgentsConfigGet(this.settingsDeps(), ws, frame), "handleAgentsConfigGet");
        break;
      case "tags.list":
        this.detach(handleTagsList(this.settingsDeps(), ws), "handleTagsList");
        break;
      case "tags.upsert":
        this.detach(handleTagsUpsert(this.settingsDeps(), ws, frame), "handleTagsUpsert");
        break;
      case "tags.delete":
        this.detach(handleTagsDelete(this.settingsDeps(), ws, frame), "handleTagsDelete");
        break;
      case "providers.upsert":
        this.detach(handleProviderUpsert(this.settingsDeps(), ws, frame), "handleProviderUpsert");
        break;
      case "providers.remove":
        this.detach(handleProviderRemove(this.settingsDeps(), ws, frame), "handleProviderRemove");
        break;
      case "providers.rename":
        this.detach(handleProviderRename(this.settingsDeps(), ws, frame), "handleProviderRename");
        break;
      case "providers.rename.preview":
        this.detach(handleProviderRenamePreview(this.settingsDeps(), ws, frame), "handleProviderRenamePreview");
        break;
      case "providers.env.set":
        this.detach(handleProviderEnvSet(this.settingsDeps(), ws, frame), "handleProviderEnvSet");
        break;
      case "providers.env.rename":
        this.detach(handleProviderEnvRename(this.settingsDeps(), ws, frame), "handleProviderEnvRename");
        break;
      case "providers.env.list":
        this.detach(handleProviderEnvList(this.settingsDeps(), ws), "handleProviderEnvList");
        break;
      case "providers.env.remove":
        this.detach(handleProviderEnvRemove(this.settingsDeps(), ws, frame), "handleProviderEnvRemove");
        break;
      case "agents.model.set":
        this.detach(handleAgentsModelSet(this.settingsDeps(), ws, frame), "handleAgentsModelSet");
        break;
      case "agents.model.clear":
        this.detach(handleAgentsModelClear(this.settingsDeps(), ws, frame), "handleAgentsModelClear");
        break;
      case "agents.fallback.set":
        this.detach(handleAgentsFallbackSet(this.settingsDeps(), ws, frame), "handleAgentsFallbackSet");
        break;
      case "agents.scope.set":
        this.detach(handleAgentsScopeSet(this.settingsDeps(), ws, frame), "handleAgentsScopeSet");
        break;
      case "agents.workspace.set":
        this.detach(handleAgentsWorkspaceSet(this.settingsDeps(), ws, frame), "handleAgentsWorkspaceSet");
        break;
      case "agents.iterations.set":
        this.detach(handleAgentsIterationsSet(this.settingsDeps(), ws, frame), "handleAgentsIterationsSet");
        break;
      case "agents.contextcap.set":
        this.detach(handleAgentsContextCapSet(this.settingsDeps(), ws, frame), "handleAgentsContextCapSet");
        break;
      case "agents.retry.set":
        this.detach(handleAgentsRetrySet(this.settingsDeps(), ws, frame), "handleAgentsRetrySet");
        break;
      case "agents.defaultcap.set":
        this.detach(handleAgentsDefaultCapSet(this.settingsDeps(), ws, frame), "handleAgentsDefaultCapSet");
        break;
      case "agents.file.get":
        this.detach(handleAgentFileGet(this.settingsDeps(), ws, frame), "handleAgentFileGet");
        break;
      case "agents.file.set":
        this.detach(handleAgentFileSet(this.settingsDeps(), ws, frame), "handleAgentFileSet");
        break;
      case "agents.file.create":
        this.detach(handleAgentFileCreate(this.settingsDeps(), ws, frame), "handleAgentFileCreate");
        break;
      case "agents.file.delete":
        this.detach(handleAgentFileDelete(this.settingsDeps(), ws, frame), "handleAgentFileDelete");
        break;
      case "tools.toggle":
        this.detach(handleToolsToggle(this.settingsDeps(), ws, frame), "handleToolsToggle");
        break;
      case "tools.confirm":
        this.detach(handleToolsConfirm(this.settingsDeps(), ws, frame), "handleToolsConfirm");
        break;
      case "mcp.add":
        this.detach(handleMcpAdd(this.settingsDeps(), ws, frame), "handleMcpAdd");
        break;
      case "mcp.remove":
        this.detach(handleMcpRemove(this.settingsDeps(), ws, frame), "handleMcpRemove");
        break;
      case "mcp.enable":
        this.detach(handleMcpEnable(this.settingsDeps(), ws, frame), "handleMcpEnable");
        break;
      case "config.get":
        this.detach(handleConfigGet(this.settingsDeps(), ws, frame), "handleConfigGet");
        break;
      case "config.set":
        this.detach(handleConfigSet(this.settingsDeps(), ws, frame), "handleConfigSet");
        break;
      case "chat.stop":
        this.detach(this.handleChatStop(ws, frame), "handleChatStop");
        break;
      case "chat.continue":
        this.detach(this.handleChatContinue(ws, frame), "handleChatContinue");
        break;
      case "status.watch": {
        const threadId = sanitizeThreadId(frame.threadId);
        if (!threadId) {
          this.detach(this.refuse(ws, "status", "invalid threadId", { threadId: frame.threadId }), "status.watch");
          break;
        }
        if (!this.commandHandler) {
          this.detach(this.refuse(ws, "status", "status unavailable"), "status.watch");
          break;
        }
        this.detach(this.statusWatch.watch(ws, ws.data.owner, threadId), "status.watch");
        break;
      }
      case "status.unwatch":
        this.statusWatch.unwatch(ws);
        break;
      case "quota.get": {
        const provider = typeof frame.provider === "string" ? frame.provider : "";
        if (!provider) {
          this.detach(this.refuse(ws, "status", "invalid provider", { provider: frame.provider }), "quota.get");
          break;
        }
        this.detach(this.sendQuota(ws, provider, frame.force === true), "quota.get");
        break;
      }
      case "quota.watch": {
        const provider = typeof frame.provider === "string" ? frame.provider : "";
        if (!provider) {
          this.detach(this.refuse(ws, "status", "invalid provider", { provider: frame.provider }), "quota.watch");
          break;
        }
        this.detach(this.quotaWatch.watch(ws, provider), "quota.watch");
        break;
      }
      case "quota.unwatch":
        this.quotaWatch.unwatch(ws);
        break;
      case "quota.redeem":
        this.detach(this.handleQuotaRedeem(ws, frame), "handleQuotaRedeem");
        break;
      case "session.quotaRetry.set":
        this.detach(this.handleQuotaRetrySet(ws, frame), "handleQuotaRetrySet");
        break;
      case "session.quotaRetry.now":
        this.detach(this.handleQuotaRetryNow(ws, frame), "handleQuotaRetryNow");
        break;
      case "stats.get":
        this.detach(this.handleStatsGet(ws, frame), "handleStatsGet");
        break;
      case "session.instructions.get":
        this.detach(this.handleSessionInstructionsGet(ws, frame), "handleSessionInstructionsGet");
        break;
      case "session.instructions.set":
        this.detach(this.handleSessionInstructionsSet(ws, frame), "handleSessionInstructionsSet");
        break;
      case "jobs.list":
        this.detach(handleJobsList(this.settingsDeps(), ws), "handleJobsList");
        break;
      case "jobs.runs":
        this.detach(handleJobsRuns(this.settingsDeps(), ws, frame), "handleJobsRuns");
        break;
      case "device.list":
        handleDeviceList(this.deviceDeps(), ws);
        break;
      case "device.revoke":
        this.detach(handleDeviceRevoke(this.deviceDeps(), ws, frame.deviceId), "handleDeviceRevoke");
        break;
      case "device.pair.lookup":
        handlePairLookup(this.deviceDeps(), ws, frame.code);
        break;
      case "device.invite":
        this.detach(handleDeviceInvite(this.deviceDeps(), ws, frame), "handleDeviceInvite");
        break;
      case "device.pair.approve":
        this.detach(handlePairApprove(this.deviceDeps(), ws, frame.code, frame.name), "handlePairApprove");
        break;
      case "device.pair.deny":
        this.sendFrame(ws, {
          type: "device.pair.result",
          ok: deny(frame.code, ws.data.deviceId),
        });
        break;
      case "nodes.list":
        this.detach(handleNodesList(this.nodeDeps(), ws), "handleNodesList");
        break;
      case "nodes.add":
        handleNodesAdd(this.nodeDeps(), ws, frame);
        break;
      case "nodes.revoke":
        this.detach(handleNodesRevoke(this.nodeDeps(), ws, frame.nodeId), "handleNodesRevoke");
        break;
      case "nodes.rename":
        this.detach(handleNodesRename(this.nodeDeps(), ws, frame), "handleNodesRename");
        break;
      case "nodes.describe":
        this.detach(handleNodesDescribe(this.nodeDeps(), ws, frame), "handleNodesDescribe");
        break;
      case "nodes.access.set":
        this.detach(handleNodesAccessSet(this.nodeDeps(), ws, frame), "handleNodesAccessSet");
        break;
      case "nodes.update":
        this.detach(handleNodesUpdate(this.nodeDeps(), ws, frame), "handleNodesUpdate");
        break;
      case "nodes.mcp.set":
        this.detach(handleNodesMcpSet(this.nodeDeps(), ws, frame), "handleNodesMcpSet");
        break;
      case "browser.unblock":
        this.detach(handleBrowserUnblock({
          browser: this.browser,
          sendFrame: (target, f) => this.sendFrame(target, f),
          refuse: (target, scope, message, data) => this.refuse(target, scope, message, data),
        }, ws), "handleBrowserUnblock");
        break;
      case "browser.watch":
        this.browserLive.watch(ws, frame, (f) => this.sendFrame(ws, f));
        break;
      case "browser.input":
        this.detach(this.browserLive.input(frame, (f) => this.sendFrame(ws, f)), "browserLive.input");
        break;
      case "browser.control":
        this.detach(this.browserLive.control(frame, (f) => this.sendFrame(ws, f)), "browserLive.control");
        break;
      case "browser.info":
        this.detach(handleBrowserInfo({
          browser: this.browser,
          sendFrame: (target, f) => this.sendFrame(target, f),
          refuse: (target, scope, message, data) => this.refuse(target, scope, message, data),
        }, ws), "handleBrowserInfo");
        break;
      case "subagents.list":
        this.detach(this.handleSubAgentsList(ws, frame), "handleSubAgentsList");
        break;
      case "subagents.kill":
      case "subagents.reset":
        this.detach(this.handleSubAgentAction(ws, frame), "handleSubAgentAction");
        break;
      case "subagents.callers":
        this.detach(this.handleSubAgentCallers(ws, frame), "handleSubAgentCallers");
        break;
      case "subagents.handoff":
        this.detach(this.handleSubAgentHandoff(ws, frame), "handleSubAgentHandoff");
        break;
      case "jobs.save":
        this.detach(handleJobSave(this.settingsDeps(), ws, frame), "handleJobSave");
        break;
      case "jobs.delete":
        this.detach(handleJobDelete(this.settingsDeps(), ws, frame), "handleJobDelete");
        break;
      case "notifications.apns.register":
      case "notifications.apns.unregister":
        this.detach(this.handleAPNs(ws, frame), "handleAPNs");
        break;
      case "notifications.register":
        this.detach(this.handleNotificationsRegister(ws, frame), "handleNotificationsRegister");
        break;
      case "notifications.state":
        this.detach(this.handleNotificationsState(ws, frame), "handleNotificationsState");
        break;
      case "notifications.channels":
        this.detach(this.handleNotificationsChannels(ws, frame), "handleNotificationsChannels");
        break;

      case "files.delete":
        this.detach(this.handleFileDelete(ws, frame), "handleFileDelete");
        break;
      case "fs.list":
        this.detach(handleFsList(this.fsDeps(), ws, frame), "handleFsList");
        break;
      case "fs.read":
        this.detach(handleFsRead(this.fsDeps(), ws, frame), "handleFsRead");
        break;
      case "fs.write":
        this.detach(handleFsWrite(this.fsDeps(), ws, frame), "handleFsWrite");
        break;
      case "fs.mkdir":
        this.detach(handleFsMkdir(this.fsDeps(), ws, frame), "handleFsMkdir");
        break;
      case "fs.move":
        this.detach(handleFsMove(this.fsDeps(), ws, frame), "handleFsMove");
        break;
      case "fs.remove":
        this.detach(handleFsRemove(this.fsDeps(), ws, frame), "handleFsRemove");
        break;
      case "fs.watch":
        this.detach(handleFsWatch(this.fsDeps(), ws, frame), "handleFsWatch");
        break;
      case "fs.unwatch":
        this.detach(handleFsUnwatch(this.fsDeps(), ws, frame), "handleFsUnwatch");
        break;
      case "fs.session.root":
        this.detach(handleFsSessionRoot(this.fsDeps(), ws, frame), "handleFsSessionRoot");
        break;
      case "session.history":
        this.detach(this.handleSessionHistory(ws, frame), "handleSessionHistory");
        break;
      case "session.sync":
        this.detach(this.handleSessionSync(ws, frame), "handleSessionSync");
        break;
      case "session.run.items":
        this.detach(this.handleRunItems(ws, frame), "handleRunItems");
        break;
      case "chat.tool.full":
        this.detach(this.handleToolFull(ws, frame), "handleToolFull");
        break;
      case "chat.reasoning":
        this.detach(this.handleReasoning(ws, frame), "handleReasoning");
        break;
      case "session.archive":
      case "session.unarchive":
        this.detach(this.handleSessionArchive(ws, frame), "handleSessionArchive");
        break;
      case "folder.create":
      case "folder.rename":
      case "folder.remove":
      case "folder.order":
      case "session.folder":
      case "folder.archive":
      case "folder.unarchive":
        this.detach(this.handleFolder(ws, frame), "handleFolder");
        break;
      case "session.delete":
        this.detach(this.handleSessionDelete(ws, frame), "handleSessionDelete");
        break;
      case "draft.set":
        this.detach(this.handleDraftSet(ws, frame), "handleDraftSet");
        break;
      case "draft.file.add":
        this.detach(this.handleDraftFileAdd(ws, frame), "handleDraftFileAdd");
        break;
      case "draft.file.remove":
        this.detach(this.handleDraftFileRemove(ws, frame), "handleDraftFileRemove");
        break;
    }
  }

  /**
   * A draft typed on one device, mirrored to the owner's others -- docs/draft-sync.md. Nothing is
   * refused out loud: a draft is not an action, and an error frame about one would interrupt the
   * owner over text they have not even sent yet.
   */
  private async handleDraftSet(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppDraftSet): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId ?? "");
    if (!threadId) return;
    const text = typeof frame.text === "string" ? frame.text : "";
    try {
      const write = await this.store.setDraft(ws.data.owner, threadId, text);
      // Unchanged text is not news: a device that reconnects and re-sends its draft costs nothing.
      if (!write.changed) return;
      this.broadcastExcept(ws, { type: "draft.changed", threadId, text, ts: write.ts });
    } catch (err) {
      await myClawAppLog("warn", "draft store failed", { chars: text.length, error: String(err) });
    }
  }

  /**
   * The composer that sent this has emptied itself, so the owner's other windows must too: they
   * were mirroring a message that has now been sent.
   */
  private async dropDraft(ws: ServerWebSocket<MyClawAppSessionData>, threadId: string): Promise<void> {
    try {
      if (!(await this.store.clearDraft(ws.data.owner, threadId))) return;
      this.broadcastExcept(ws, { type: "draft.changed", threadId, text: "", ts: Date.now() });
    } catch (err) {
      await myClawAppLog("warn", "draft clear failed", { error: String(err) });
    }
  }

  /**
   * One turn at a time for a conversation's staged files, mutations and broadcasts together.
   *
   * Every frame is handled on its own: a `draft.file.add` that awaits the file store, the send
   * that prunes it and the delete that removes a chip used to overlap, and a list read before a
   * newer mutation could be broadcast after it. That reinstated a sent recording on every composer
   * (2026-12-19). Taking a turn makes the order of the writes and the order of the lists the same.
   */
  private draftFileTurns = new Map<string, Promise<void>>();

  private draftFileTurn(owner: string, threadId: string, work: () => Promise<void>): Promise<void> {
    const key = `${owner}/${threadId}`;
    const previous = this.draftFileTurns.get(key) ?? Promise.resolve();
    const next = previous.then(work);
    const settled = next.catch(() => undefined);
    this.draftFileTurns.set(key, settled);
    void settled.then(() => {
      if (this.draftFileTurns.get(key) === settled) this.draftFileTurns.delete(key);
    });
    return next;
  }

  /**
   * A file staged in a composer: the bytes are already in the thread's store (the app uploads at
   * pick), this says they belong to a message nobody has sent.
   *
   * The id is checked against the file store, never trusted: an id the server does not hold for
   * that thread is dropped in silence, like every other draft frame -- a chip that cannot be sent
   * is not worth an error the owner has to dismiss.
   */
  private async handleDraftFileAdd(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppDraftFileAdd): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId ?? "");
    if (!threadId || typeof frame.id !== "string" || !frame.id) return;
    await this.draftFileTurn(ws.data.owner, threadId, async () => {
      try {
        const stored = await this.files.list(ws.data.owner, threadId);
        if (!stored.some((file) => file.id === frame.id)) return;
        const added = await this.store.addDraftFile(ws.data.owner, threadId, {
          id: frame.id,
          ...(frame.audioAsVoice === true ? { audioAsVoice: true } : {}),
          ...(typeof frame.durationMs === "number" ? { durationMs: frame.durationMs } : {}),
        });
        // A file this thread's message already carried is refused by the store: announcing it
        // again would put a chip back on every composer after the send (2026-12-19).
        if (added) await this.broadcastDraftFiles(ws.data.owner, threadId);
      } catch (err) {
        await myClawAppLog("warn", "draft file add failed", { error: String(err) });
      }
    });
  }

  private async handleDraftFileRemove(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppDraftFileRemove): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId ?? "");
    if (!threadId || typeof frame.id !== "string" || !frame.id) return;
    await this.draftFileTurn(ws.data.owner, threadId, async () => {
      try {
        if (!(await this.store.removeDraftFile(ws.data.owner, threadId, frame.id))) return;
        await this.broadcastDraftFiles(ws.data.owner, threadId);
      } catch (err) {
        await myClawAppLog("warn", "draft file remove failed", { error: String(err) });
      }
    });
  }

  /**
   * The composer's files as they stand now, to every window of the owner -- the one that asked
   * included. Unlike the text, a file list is not a race with a keystroke: it is idempotent, and
   * the ordering is what settles an upload finishing while another device removes the same chip.
   */
  private async broadcastDraftFiles(owner: string, threadId: string): Promise<void> {
    const files = await this.store.pendingFiles(owner, threadId);
    this.broadcast(owner, { type: "draft.files.changed", threadId, files, ts: Date.now() });
  }

  /**
   * Answers a composer preview: geocode the staged fix without persisting anything. The same
   * resolver (and cache) as chat.send, so the previewed address is the one the message gets.
   */
  private async handleLocationPreview(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppLocationPreview,
  ): Promise<void> {
    try {
      const input = normalizeLocationInput(frame.location);
      const location = this.locationResolver ? await this.locationResolver.resolve(input) : input;
      this.sendFrame(ws, { type: "location.preview.result", id: frame.id, location });
    } catch (err) {
      await this.refuse(ws, "location", err instanceof Error ? err.message : "invalid location");
    }
  }

  /**
   * Writes a command and its bubble into the conversation's journal. Two things are left out on
   * purpose: an answer the app draws as a page instead of a bubble (a structured `/status`, which
   * is a live snapshot), and the credentials `redactCommandArgs` masks.
   */
  private async journalCommand(
    owner: string,
    threadId: string,
    command: string,
    args: string,
    output: string,
    renderedAsPage: boolean,
    details: string | undefined,
    sourceId: string,
    quiet = false,
    place?: CommandPlacement,
  ): Promise<void> {
    if (renderedAsPage) return;
    const redacted = redactCommandArgs(command, args);
    const input = redacted ? `/${command} ${redacted}` : `/${command}`;
    try {
      // The entry has its own log identity. The source id is the chat.send id the app already
      // used for the command and its answer, so replay can replace both live bubbles.
      await this.store.recordCommand(owner, threadId, input, output, details, sourceId, quiet, place);
    } catch (err) {
      void myClawAppLog("error", "command journal failed", { owner, threadId, command, error: String(err) });
    }
  }

  /** The session id behind this socket's thread, or undefined when it cannot resolve. */
  private sessionOf(ws: ServerWebSocket<MyClawAppSessionData>, threadId: string): string {
    return this.store.resolveSessionId(ws.data.owner, threadId);
  }

  /** The open question of this socket's thread, if any; throws when the session is unknown. */
  private questionOf(ws: ServerWebSocket<MyClawAppSessionData>, threadId: string): PendingQuestion | undefined {
    const sessionId = this.sessionOf(ws, threadId);
    if (!sessionId) return undefined;
    return questionManager.ofSession(sessionId);
  }

  /** Whether a send with this id already reached the conversation: on its branch, or in its run's mailbox. */
  private async alreadyHeld(owner: string, threadId: string, id: string): Promise<boolean> {
    if (this.live.isQueued(owner, threadId, id)) return true;
    try {
      const log = await sessionLogOf(this.store.resolveSessionId(owner, threadId));
      if (log.has(id)) return true;
      // A command's answer bubble carries the send id as `sourceId` under an id of its own, and the
      // index does not hold that field: the handful of command entries are read, nothing else is.
      const commands: LogRecord[] = [];
      for (let i = 0; i < log.count(); i++) {
        const record = log.recordAt(i);
        if (record.type === "command") commands.push(record);
      }
      return (await log.entriesIn(commands)).some((entry) => entry.type === "command" && entry.sourceId === id);
    } catch (err) {
      await myClawAppLog("debug", "duplicate check skipped", { threadId, error: String(err) });
      return false;
    }
  }

  private async emitChatSend(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppChatSend,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId ?? "") ?? DEFAULT_THREAD;
    // The owner is acting on this conversation: a wait armed for a provider that may have come
    // back is moot, and the run this send opens is what settles it either way.
    void this.cancelQuotaWait(ws.data.owner, threadId);
    const pass = await this.takeSendTurn(`${ws.data.owner}/${threadId}`);
    try {
      await this.admitChatSend(ws, frame, threadId, pass);
    } finally {
      pass();
    }
  }

  /** Waits for the sends before this one on the conversation; the returned function passes the turn on, once. */
  private async takeSendTurn(key: string): Promise<() => void> {
    const previous = this.sendTurns.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => mine);
    this.sendTurns.set(key, chained);
    await previous;
    let passed = false;
    return () => {
      if (passed) return;
      passed = true;
      release();
      if (this.sendTurns.get(key) === chained) this.sendTurns.delete(key);
    };
  }

  private async admitChatSend(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppChatSend,
    threadId: string,
    pass: () => void,
  ): Promise<void> {
    const owner = ws.data.owner;
    // The frame is only typed on the wire: an app one version off, or one bug in its serializer,
    // sends a `chat.send` with no text at all.
    const text = typeof frame.text === "string" ? frame.text.trim() : "";
    const refs = Array.isArray(frame.attachments) ? frame.attachments : [];
    const hasLocation = frame.location !== undefined;
    if (!text && refs.length === 0 && !hasLocation) return;

    const commandHandler = this.commandHandler;
    const commandMatch = text && refs.length === 0 && !hasLocation && commandHandler
      ? /^\/([a-z-]+)(?:@[A-Za-z0-9_-]+)?/i.exec(text)
      : undefined;
    const command = commandMatch?.[1];
    const args = commandMatch ? text.slice(commandMatch[0].length).trim() : "";
    const commandInfo = command
      ? APP_COMMANDS.find((c) => c.command === command && (!c.noArgs || args.length === 0))
      : undefined;
    const commandKey = command && commandInfo && frame.id
      ? `${owner}\u0000${threadId}\u0000${frame.id}`
      : undefined;

    // The receipt goes first, to this socket only: the app has a bubble waiting on it, whatever the
    // socket claimed about itself. A send it never gets a receipt for is offered again, so the same
    // id arriving twice is taken once: on the branch already, or parked in the run's mailbox, it is
    // receipted and goes no further.
    if (typeof frame.id === "string" && frame.id) {
      this.sendFrame(ws, { type: "chat.send.received", threadId, id: frame.id });
      if (commandKey) {
        if (this.commandSends.has(commandKey)) return;
        this.commandSends.add(commandKey);
      }
      if (await this.alreadyHeld(owner, threadId, frame.id)) {
        if (commandKey) this.commandSends.delete(commandKey);
        return;
      }
    }

    // Typing instead of answering cancels the question: the message is the answer, and it
    // reaches the run as the next user turn through the normal mailbox. The card is dropped
    // everywhere; the tool reports the cancel and the run proceeds with the typed message in
    // context -- which is the exact steering the owner meant when he jumped the question.
    const pendingQuestion = (() => {
      try {
        return this.questionOf(ws, threadId);
      } catch {
        return undefined;
      }
    })();
    if (pendingQuestion && !text.startsWith("/")) {
      const canceled = questionManager.cancel(pendingQuestion.id);
      if (canceled) {
        this.live.resolveQuestion(pendingQuestion.owner, pendingQuestion.threadId, pendingQuestion.id);
        this.broadcast(pendingQuestion.owner, {
          type: "question.resolved",
          id: pendingQuestion.id,
          threadId: pendingQuestion.threadId,
          reason: "canceled",
        });
      }
    }

    // A prompt waiting on the owner is cancelled the same way by typing: his words are the
    // steering, and the message reaches the run as the next turn through the mailbox.
    if (!text.startsWith("/")) {
      try {
        this.cancelApprovalsForSession(this.store.resolveSessionId(ws.data.owner, threadId));
      } catch {
        // An unresolvable thread holds no prompt of its own.
      }
    }

    // Awaited, and before the mirrored bubble: the other window would otherwise draw the message
    // while its own composer still held the same text, showing it twice for a frame. Memory work
    // only, the disk write is on its own timer.
    await this.dropDraft(ws, threadId);
    // The files this message carries leave the composer with it. Only those: a photo staged on
    // another device while this message was being written is still unsent. Same turn as the
    // adds: a late announcement of a file this message carried is refused, in whichever order
    // the two frames reached the adapter.
    try {
      const sent = (frame.attachments ?? []).map((attachment) => attachment.id).filter(Boolean);
      await this.draftFileTurn(ws.data.owner, threadId, async () => {
        if (await this.store.removeSentDraftFiles(ws.data.owner, threadId, sent)) {
          await this.broadcastDraftFiles(ws.data.owner, threadId);
        }
      });
    } catch (err) {
      await myClawAppLog("warn", "draft files not pruned after send", { error: String(err) });
    }

    // Slash commands run on the server, exactly as they do on the other channels: a command
    // sent to the model as a plain question would be answered from nothing. The user's own
    // bubble is drawn by the app from its send; only the result is new here. Only the catalog
    // is intercepted: an unknown /word is a question like any other and must reach the agent.
    if (command && commandInfo && commandHandler) {
      // A command is a prompt too: the other windows show what was typed, then its answer.
      // A quiet command (undo, retry, branches) is the opposite: the input is navigation
      // noise, only the result bubble is worth showing, live and on every refresh.
      const quiet = commandInfo.quiet === true;
      if (!quiet) this.echoUserMessage(ws, threadId, frame, text, []);
      // Most commands answer in a blink and a placeholder bubble would only flicker. The slow
      // ones (a `/compact` on a full session runs for minutes) would otherwise leave the chat
      // silent with nothing to show for it, so the notice is sent on a delay: whichever comes
      // first wins, and the result replaces the notice when both were sent.
      const pending = quiet
        ? undefined
        : setTimeout(() => {
            // A `/compact` typed during a run waits for it to end before it can start, and the
            // wait is the whole run: saying "running" for ten minutes reads as a hung command.
            const waiting =
              command === "compact" && runRegistry.isRunning(this.store.resolveSessionId(owner, threadId));
            this.broadcast(owner, {
              type: "chat.command.pending",
              threadId,
              replyToId: frame.id,
              text: waiting ? "Waiting for the current run to finish, then compacting…" : `Running /${command}...`,
            });
          }, COMMAND_PENDING_NOTICE_MS);
      // Where the command belongs on screen, read before it runs: a `/compact` waits for the run
      // in flight and answers minutes later, and journaling it then would file it after everything
      // it caused.
      const anchor = await this.store.commandAnchor(owner, threadId).catch(() => undefined);
      const place: CommandPlacement = { ...(anchor ? { afterId: anchor } : {}), at: Date.now() };
      try {
        // The order of arrival is settled; what follows can take minutes.
        pass();
        const output = await commandHandler(owner, threadId, command, args);
        clearTimeout(pending);
        if (output) {
          const text = typeof output === "string" ? output : output.text;
          const status = typeof output === "string" ? undefined : output.status;
          const details = typeof output === "string" ? undefined : output.details;
          const reset = typeof output === "string" ? undefined : output.reset;
          const compose = typeof output === "string" ? undefined : output.compose;
          const newThreadId = typeof output === "string" ? undefined : output.newThreadId;
          this.broadcast(owner, {
            type: "chat.command.result",
            threadId,
            replyToId: frame.id,
            text,
            ...(status ? { status } : {}),
            ...(details ? { details } : {}),
            ...(reset ? { reset } : {}),
            ...(compose !== undefined ? { compose } : {}),
            ...(newThreadId ? { newThreadId } : {}),
            ...(quiet ? { dropInput: true } : {}),
          });
          await this.journalCommand(owner, threadId, command, args, text, status !== undefined, details, frame.id, quiet, place);
          if (newThreadId) {
            try {
              this.broadcast(owner, await this.sessionListFrame(owner));
            } catch (err) {
              void myClawAppLog("warn", "session list after command failed", { owner, error: String(err) });
            }
          }
        }
        return;
      } catch (err) {
        clearTimeout(pending);
        void myClawAppLog("error", "command failed", { owner, threadId, command, error: String(err) });
        const failure = `error: ${err instanceof Error ? err.message : String(err)}`;
        this.broadcast(owner, {
          type: "chat.command.result",
          threadId,
          replyToId: frame.id,
          text: failure,
          ...(quiet ? { dropInput: true } : {}),
        });
        await this.journalCommand(owner, threadId, command, args, failure, false, undefined, frame.id, quiet, place);
        return;
      } finally {
        if (commandKey) this.commandSends.delete(commandKey);
      }
    }

    if (!this.messageHandler) return;

    let location: ChatLocation | undefined;
    if (hasLocation) {
      try {
        const input = normalizeLocationInput(frame.location);
        const resolved = this.locationResolver ? await this.locationResolver.resolve(input) : input;
        const override = (frame.location as { addressOverride?: unknown } | undefined)?.addressOverride;
        if (override !== undefined) {
          if (!override || typeof override !== "object" || typeof (override as { formatted?: unknown }).formatted !== "string") {
            throw new Error("addressOverride.formatted must be a string");
          }
          location = applyAddressOverride(resolved, (override as { formatted: string }).formatted);
        } else {
          location = resolved;
        }
      } catch (err) {
        await this.refuse(ws, "location", err instanceof Error ? err.message : "invalid location");
        return;
      }
      this.broadcast(owner, {
        type: "chat.location",
        threadId,
        replyToId: frame.id,
        location,
      });
    }

    const attachments: Attachment[] = [];
    const echoed: MyClawAppHistoryAttachment[] = [];
    for (const ref of refs) {
      const stored = await this.files.findById(owner, threadId, ref.id);
      if (!stored) {
        await myClawAppLog("warn", "attachment not found, dropped from the message", { owner, threadId, id: ref.id });
        continue;
      }
      // Only meaningful on audio, and gated on the type the file actually has: a client that
      // flags a jpeg as a voice note must not steer the STT policy with it.
      const voice = stored.type === "audio" && ref.audioAsVoice === true;
      attachments.push({
        // The stored type comes from the file itself; `ref.type` is whatever the client claimed,
        // and a jpeg announced as "file" would silently skip vision routing.
        type: stored.type,
        path: filePathFor(owner, threadId, stored.storedName),
        mimeType: stored.mimeType,
        filename: stored.filename,
        sizeBytes: stored.sizeBytes,
        ...(voice ? { audioAsVoice: true } : {}),
        ...(stored.type === "audio" && typeof ref.durationMs === "number" ? { durationMs: ref.durationMs } : {}),
      });
      // The other windows hold no local copy of the file: they name it by its stored id and
      // fetch it over the media route, exactly as a replayed turn does.
      echoed.push({
        id: stored.id,
        type: stored.type,
        mimeType: stored.mimeType,
        filename: stored.filename,
        sizeBytes: stored.sizeBytes,
        ...(voice ? { audioAsVoice: true } : {}),
        ...(stored.type === "audio" && typeof ref.durationMs === "number" ? { durationMs: ref.durationMs } : {}),
      });
    }

    // Before the run, so the answer that follows finds the question it replies to already on
    // screen: a stream whose parent is missing draws its bubble at the end of the thread.
    this.echoUserMessage(ws, threadId, frame, text, echoed, location);

    this.dispatchTurn({
      id: frame.id,
      platform: "my-claw-app",
      userId: owner,
      chatId: owner,
      chatType: "dm",
      text,
      timestamp: frame.ts,
      attachments,
      ...(location ? { location } : {}),
      isForwarded: false,
      threadId,
      sessionScope: "per-user",
      raw: frame,
    }, (err) => {
      void myClawAppLog("error", "message handling failed", { owner, error: String(err) });
    });
  }

  /**
   * Delivers a turn into one of the owner's conversations without a device having typed it.
   *
   * The whole `chat.send` pipeline is reused on purpose: the bubble is mirrored to every window
   * first, then the message goes through `messageHandler`, so a target with a run in flight parks
   * it in that run's mailbox and a target at rest opens a fresh one. Anything narrower would be a
   * second delivery path with its own idea of what a queued message is.
   *
   * Used by the sub-agent hand-back: a sub-agent's answer reaches its parent only because a tool
   * call is awaiting it, and when the owner is the one chatting nothing is
   * -- docs/subagent-navigation.md, "Constraint 3".
   *
   * `origin` marks the turn as a machine's rather than the owner's: a scheduled job's follow-up
   * arrives as its delivery card, live and on reload, and the run it opens knows it was not typed
   * (docs/cron.md, docs/notifications.md).
   */
  async deliverOwnerTurn(owner: string, threadId: string, text: string, origin?: OwnerTurnOrigin): Promise<boolean> {
    const safe = sanitizeThreadId(threadId);
    if (!safe || !this.messageHandler || !text.trim()) return false;
    const id = crypto.randomUUID();
    const ts = new Date().toISOString();
    // Every window, sender included: no device drew this one, so there is no bubble to avoid
    // duplicating -- the opposite of `echoUserMessage`. A follow-up goes out as the delivery card
    // the reopened thread will draw from the log entry's `from`.
    if (origin) {
      this.broadcast(owner, {
        type: "chat.cron.delivery",
        threadId: safe,
        id,
        text,
        ts,
        attachments: [],
        job: origin.job,
        cadence: origin.cadence,
        ...(origin.runId ? { runId: origin.runId } : {}),
      });
    } else {
      this.broadcast(owner, { type: "chat.user", threadId: safe, id, text, ts });
    }
    this.dispatchTurn({
      id,
      platform: "my-claw-app",
      userId: owner,
      chatId: owner,
      chatType: "dm",
      text,
      timestamp: ts,
      attachments: [],
      isForwarded: false,
      threadId: safe,
      sessionScope: "per-user",
      ...(origin
        ? {
            from: {
              label: origin.job,
              kind: "cron" as const,
              cadence: origin.cadence,
              ...(origin.runId ? { runId: origin.runId } : {}),
            },
          }
        : {}),
      raw: { type: "chat.send", id, threadId: safe },
    }, (err) => {
      void myClawAppLog("error", "delivered turn failed", { owner, threadId: safe, error: String(err) });
    });
    return true;
  }

  /**
   * Delivers a background sub-agent's answer into the conversation that launched it.
   *
   * Same pipeline as `deliverOwnerTurn`, one thing apart: the turn says where it came from, and the
   * frame that opens it is not `chat.user`. The owner did not type this, and a reopened thread has
   * to keep saying so -- the marker rides the log entry, the frame is only how it is drawn live.
   */
  async deliverSubAgentReturn(
    owner: string,
    threadId: string,
    text: string,
    display: string,
    from: TurnOrigin & { sessionId: string },
    attachments: Attachment[],
  ): Promise<boolean> {
    const safe = sanitizeThreadId(threadId);
    if (!safe || !this.messageHandler || !text.trim()) return false;
    const id = crypto.randomUUID();
    const ts = new Date().toISOString();
    this.broadcast(owner, {
      type: "chat.subagent.return",
      threadId: safe,
      id,
      text: display,
      ts,
      subagentId: from.sessionId,
      label: from.label,
      status: from.status === "error" || from.status === "stopped" ? from.status : "complete",
      ...(from.kind === "job" ? { kind: "job" as const } : {}),
    });
    this.dispatchTurn({
      id,
      platform: "my-claw-app",
      userId: owner,
      chatId: owner,
      chatType: "dm",
      text,
      timestamp: ts,
      attachments,
      isForwarded: false,
      threadId: safe,
      sessionScope: "per-user",
      from,
      raw: { type: "subagent.return", id, threadId: safe },
    }, (err) => {
      void myClawAppLog("error", "sub-agent return failed", { owner, threadId: safe, error: String(err) });
    });
    return true;
  }

  /**
   * Mirrors a prompt to the owner's *other* windows. The sender drew this bubble the moment it
   * hit send and owns the id, so echoing it back would be a frame whose only job is to be
   * ignored. The app still drops an echo whose id it already holds, as a reconnect can put two
   * sockets of one window in the list for a moment.
   */
  private echoUserMessage(
    ws: ServerWebSocket<MyClawAppSessionData>,
    threadId: string,
    frame: MyClawAppChatSend,
    text: string,
    attachments: MyClawAppHistoryAttachment[],
    location?: ChatLocation,
  ): void {
    const bubble: MyClawAppServerFrame = {
      type: "chat.user",
      threadId,
      id: frame.id,
      text,
      ...(frame.ts ? { ts: frame.ts } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(location ? { location } : {}),
    };
    this.recentSends.set(`${ws.data.owner}\u0000${threadId}\u0000${frame.id}`, bubble);
    this.broadcastExcept(ws, bubble);
  }

  private async handleSessionRename(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSessionRename,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    try {
      await this.store.rename(ws.data.owner, threadId, frame.title ?? "");
      // Answered with the whole list, like every other mutation of it: the device renders the
      // result the server actually stored rather than the name it hoped for.
      this.broadcast(ws.data.owner, await this.sessionListFrame(ws.data.owner));
    } catch (err) {
      await this.refuse(ws, "session", "rename failed", { threadId, error: String(err) });
    }
  }

  private async handleSessionWorkspaceSet(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSessionWorkspaceSet,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    if (!frame.workspace) {
      await this.refuse(ws, "session", "workspace is required", { threadId });
      return;
    }
    try {
      await this.store.setWorkspace(ws.data.owner, threadId, frame.workspace);
      this.broadcast(ws.data.owner, { type: "session.workspace.set.result", threadId, workspace: frame.workspace });
    } catch (err) {
      await this.refuse(ws, "session", "workspace.set failed", { threadId, workspace: frame.workspace, error: String(err) });
    }
  }

  private async handleSubAgentsList(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSubAgentsList,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "subagents", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    if (!this.subagents) {
      await this.refuse(ws, "subagents", "sub-agents unavailable");
      return;
    }
    try {
      const agents = await this.subagents.list(this.store.resolveSessionId(ws.data.owner, threadId));
      this.sendFrame(ws, { type: "subagents.list.result", threadId, agents });
    } catch (err) {
      await this.refuse(ws, "subagents", "subagents.list failed", { threadId, error: String(err) });
    }
  }

  /**
   * One handler for both destructive actions: they differ only in which runner method runs, and
   * both answer with the parent's roster so the app never has to guess what survived.
   */
  private async handleSubAgentAction(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSubAgentsKill | MyClawAppSubAgentsReset,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    const parentThreadId = sanitizeThreadId(frame.parentThreadId);
    if (!threadId || !parentThreadId) {
      await this.refuse(ws, "subagents", "invalid threadId", { threadId: frame.threadId, parentThreadId: frame.parentThreadId });
      return;
    }
    if (!this.subagents) {
      await this.refuse(ws, "subagents", "sub-agents unavailable");
      return;
    }
    const caller = this.store.resolveSessionId(ws.data.owner, parentThreadId);
    try {
      const outcome = frame.type === "subagents.kill"
        ? await this.subagents.kill(threadId, caller)
        : await this.subagents.reset(threadId, caller);
      // The runner reports a refusal as text rather than throwing, and an unreachable sub-agent is
      // indistinguishable from a missing one on purpose (docs/subagent-visibility.md).
      if (outcome.startsWith("Error:")) {
        await this.refuse(ws, "subagents", outcome, { threadId });
        return;
      }
      const agents = await this.subagents.list(caller);
      this.broadcast(ws.data.owner, { type: "subagents.list.result", threadId: parentThreadId, agents });
    } catch (err) {
      await this.refuse(ws, "subagents", `${frame.type} failed`, { threadId, error: String(err) });
    }
  }

  /**
   * Which conversations a sub-agent has worked for, so the owner can pick who its answer goes back
   * to. Answered to the asking socket alone: it is a menu being opened, not a state change every
   * window needs.
   */
  private async handleSubAgentCallers(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSubAgentsCallers,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    const parentThreadId = sanitizeThreadId(frame.parentThreadId);
    if (!threadId || !parentThreadId) {
      await this.refuse(ws, "subagents", "invalid threadId", { threadId: frame.threadId, parentThreadId: frame.parentThreadId });
      return;
    }
    if (!this.subagents) {
      await this.refuse(ws, "subagents", "sub-agents unavailable");
      return;
    }
    const caller = this.store.resolveSessionId(ws.data.owner, parentThreadId);
    try {
      const callers = await this.subagents.callers(threadId, caller);
      // Unreachable and missing answer the same way, on purpose (docs/subagent-visibility.md).
      if (!callers) {
        await this.refuse(ws, "subagents", `Error: sub-agent ${threadId} not found.`, { threadId });
        return;
      }
      this.sendFrame(ws, { type: "subagents.callers.result", threadId, callers });
    } catch (err) {
      await this.refuse(ws, "subagents", "subagents.callers failed", { threadId, error: String(err) });
    }
  }

  /**
   * Hands one of the sub-agent's messages back to conversations that called it.
   *
   * Broadcast, unlike the list: this writes into other conversations, so every window of the owner
   * must learn what landed. The per-target outcome is reported rather than a single ok, since one
   * target being gone must not hide the ones that worked.
   */
  private async handleSubAgentHandoff(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSubAgentsHandoff,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    const parentThreadId = sanitizeThreadId(frame.parentThreadId);
    if (!threadId || !parentThreadId) {
      await this.refuse(ws, "subagents", "invalid threadId", { threadId: frame.threadId, parentThreadId: frame.parentThreadId });
      return;
    }
    if (!this.subagents) {
      await this.refuse(ws, "subagents", "sub-agents unavailable");
      return;
    }
    const targets = Array.isArray(frame.targets) ? frame.targets.filter((t: unknown): t is string => typeof t === "string" && t.length > 0) : [];
    if (targets.length === 0) {
      await this.refuse(ws, "subagents", "no target", { threadId });
      return;
    }
    const caller = this.store.resolveSessionId(ws.data.owner, parentThreadId);
    // Resolved here, not in the controller: the ids the owner tapped are the ids this replay view
    // minted, and deriving them a second time somewhere else is one drift away from handing back
    // the wrong turn -- or nothing at all.
    let body: string;
    try {
      const resolved = await this.resolveHandoffBody(ws.data.owner, threadId, frame.messageId);
      if (!resolved) {
        await this.refuse(ws, "subagents", "nothing to hand back", { threadId, messageId: frame.messageId });
        return;
      }
      body = resolved;
    } catch (err) {
      await this.refuse(ws, "subagents", "subagents.handoff failed", { threadId, error: String(err) });
      return;
    }
    try {
      const delivered = await this.subagents.handoff({
        threadId,
        callerSessionId: caller,
        targets,
        body,
        mode: frame.mode === "note" ? "note" : "ask",
        ...(typeof frame.note === "string" && frame.note ? { note: frame.note } : {}),
      });
      this.broadcast(ws.data.owner, { type: "subagents.handoff.result", threadId, delivered });
    } catch (err) {
      await this.refuse(ws, "subagents", "subagents.handoff failed", { threadId, error: String(err) });
    }
  }

  /**
   * The text behind the bubble the owner picked, or the sub-agent's last answer when none was.
   *
   * Only an assistant bubble is eligible: handing back the owner's own question tells the parent
   * nothing it does not already have, and a tool card is an implementation detail of the run.
   */
  private async resolveHandoffBody(owner: string, threadId: string, messageId?: string): Promise<string | undefined> {
    const { entries } = await this.store.history(owner, threadId);
    const answers = entries.filter((e) => e.role === "assistant" && e.text.trim().length > 0);
    if (typeof messageId === "string" && messageId) {
      const picked = answers.find((e) => e.id === messageId);
      return picked && picked.role === "assistant" ? picked.text : undefined;
    }
    const last = answers.at(-1);
    return last && last.role === "assistant" ? last.text : undefined;
  }

  private async handleAPNs(ws: ServerWebSocket<MyClawAppSessionData>, frame: Extract<MyClawAppClientFrame,
    { type: "notifications.apns.register" | "notifications.apns.unregister" }>): Promise<void> {
    const controller = this.notifications?.apns;
    if (!controller) {
      this.sendFrame(ws, { type: "notifications.apns.result", ok: false, ...(frame.type === "notifications.apns.register" && /^[0-9a-f-]{36}$/.test(frame.registrationId) ? { registrationId: frame.registrationId } : {}), error: "APNs unavailable" }); return;
    }
    try {
      if (frame.type === "notifications.apns.register") {
        const value = apnsRegistrationSchema.parse({ registrationId: frame.registrationId, secret: frame.secret });
        await controller.register(ws.data.deviceId, value);
        this.sendFrame(ws, { type: "notifications.apns.result", ok: true, registrationId: value.registrationId });
      } else {
        await controller.unregister(ws.data.deviceId);
        this.sendFrame(ws, { type: "notifications.apns.result", ok: true });
      }
    } catch {
      this.sendFrame(ws, { type: "notifications.apns.result", ok: false, ...(frame.type === "notifications.apns.register" && typeof frame.registrationId === "string" && /^[0-9a-f-]{36}$/.test(frame.registrationId) ? { registrationId: frame.registrationId } : {}), error: "APNs registration refused" });
    }
  }

  private async handleNotificationsRegister(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppNotificationsRegister,
  ): Promise<void> {
    if (!this.notifications) {
      await this.refuse(ws, "notifications", "notifications unavailable");
      return;
    }
    try {
      if (frame.endpoint) {
        await this.notifications.register(ws.data.deviceId, frame);
      } else {
        await this.notifications.unregister(ws.data.deviceId);
      }
    } catch (err) {
      await this.refuse(ws, "notifications", "notifications.register failed", { error: String(err) });
    }
  }

  private async handleNotificationsState(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppNotificationsState,
  ): Promise<void> {
    if (!this.notifications) return;
    await this.notifications.setForeground(ws.data.deviceId, {
      foreground: Boolean(frame.foreground),
      threadId: frame.threadId || undefined,
    });
  }

  /**
   * The sounds a device picked, carried by the names of the channels it pre-created. The socket's
   * own device wins when it has one, so a frame can never write another device's selection; the
   * store ignores an unregistered device and any name outside the accepted grammar.
   */
  private async handleNotificationsChannels(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppNotificationsChannels,
  ): Promise<void> {
    if (!this.notifications) return;
    const deviceId = ws.data.deviceId || frame.deviceId;
    if (!deviceId) return;
    await this.notifications.setChannels(deviceId, frame.channels ?? {});
  }

  /** The session a frame names, as a spreadable field: an unusable threadId yields nothing at
   *  all, so an absolute nested path arrives with no session to authorise it. */
  /** The status report of one conversation, through the same pipeline as a typed `/status`. */
  private async statusOf(owner: string, threadId: string): Promise<MyClawAppStatusPayload | undefined> {
    if (!this.commandHandler) return undefined;
    try {
      const output = await this.commandHandler(owner, threadId, "status", "");
      return typeof output === "string" || !output ? undefined : output.status;
    } catch (err) {
      void myClawAppLog("warn", "status report failed", { owner, threadId, error: String(err) });
      return undefined;
    }
  }

  /**
   * Something in a session's report moved (a call recorded, a run started or ended, a compaction,
   * a model change): every status page open on it, or on a conversation it bills to, is pushed a
   * fresh report. `payer` is the session the change was billed to, when the event knows it.
   */
  statusChanged(sessionId: string, payer?: string): void {
    void this.statusWatch.changed(sessionId, payer);
  }

  /**
   * The install-wide statistics, for one period.
   *
   * The period is checked against the list rather than passed through: it reaches SQL as a date
   * bound, and a frame is whatever the socket sent. An unknown one is refused, not defaulted --
   * a page that asked for six months and was quietly shown seven days would be believed.
   */
  private async handleStatsGet(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppStatsGet): Promise<void> {
    if (!this.stats) {
      await this.refuse(ws, "stats", "stats unavailable");
      return;
    }
    if (!STATS_PERIODS.includes(frame.period)) {
      await this.refuse(ws, "stats", "invalid period", { period: String(frame.period) });
      return;
    }
    const filter = statsFilterOf(frame.filter);
    if (filter === null) {
      await this.refuse(ws, "stats", "invalid filter");
      return;
    }
    try {
      this.sendFrame(ws, {
        type: "stats.result",
        stats: await this.stats.report(frame.period, filter, (await this.store.folders(ws.data.owner)).map((f) => ({ id: f.id, name: f.name }))),
      });
    } catch (err) {
      await this.refuse(ws, "stats", "stats.get failed", { error: String(err) });
    }
  }

  private sessionIdOf(ws: ServerWebSocket<MyClawAppSessionData>, threadId: string | undefined): { sessionId?: string } {
    const clean = threadId ? sanitizeThreadId(threadId) : null;
    return clean ? { sessionId: this.store.resolveSessionId(ws.data.owner, clean) } : {};
  }

  /**
   * The Continue under a stopped or failed run: the same pipeline as a send, with no bubble and no
   * text of its own. The run reads the conversation as it stands and picks it up -- docs/continue.md.
   */
  private async handleChatContinue(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppChatContinue,
  ): Promise<void> {
    const owner = ws.data.owner;
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "chat", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    const result = await this.startContinue(owner, threadId, frame.parentThreadId);
    if (!result.ok) this.sendFrame(ws, { type: "chat.command.result", threadId, text: result.reason });
  }

  /**
   * Picks the thread's last run back up. Shared by the Continue button and the quota retry, so the
   * two cannot disagree on what "resumable" means or on the two guards around it.
   */
  private async startContinue(
    owner: string,
    threadId: string,
    parentThreadId?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const sessionId = this.store.resolveSessionId(owner, threadId);
    if (runRegistry.isRunning(sessionId) || runRegistry.canInject(sessionId)) {
      return { ok: false, reason: "A run is already going here." };
    }
    const entries = await sessionLogOf(sessionId);
    const state = continuable(await entries.context(), entries.leaf());
    if (!state.ok) return { ok: false, reason: state.reason };
    if (!this.messageHandler) return { ok: false, reason: "Continue is not available." };
    const id = `continue-${crypto.randomUUID()}`;
    this.dispatchTurn({
      id,
      platform: "my-claw-app",
      userId: owner,
      chatId: owner,
      chatType: "dm",
      text: state.lastUserText,
      timestamp: new Date().toISOString(),
      attachments: [],
      isForwarded: false,
      threadId,
      sessionScope: "per-user",
      resume: true,
      // Carried like a send's: the sub-agent path reads the parent thread from it.
      raw: { type: "chat.continue", id, threadId, ...(parentThreadId ? { parentThreadId } : {}) },
    }, (err) => {
      void myClawAppLog("error", "continue failed", { owner, threadId, error: String(err) });
    });
    return { ok: true };
  }

  /** One provider's answer, asked by the app (a page opened, a refresh pressed). */
  private async sendQuota(ws: ServerWebSocket<MyClawAppSessionData>, provider: string, force: boolean): Promise<void> {
    const outcome = this.quota
      ? await this.quota.get(provider, force)
      : { ok: false as const, code: "no-source" as const, message: "Quota is not available on this server." };
    this.sendFrame(ws, { type: "quota.state", provider, outcome });
  }

  private async handleQuotaRedeem(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppQuotaRedeem,
  ): Promise<void> {
    const provider = typeof frame.provider === "string" ? frame.provider : "";
    if (!provider) {
      await this.refuse(ws, "status", "invalid provider", { provider: frame.provider });
      return;
    }
    const answer = (ok: boolean, code: string, message: string): void => {
      this.sendFrame(ws, { type: "quota.redeem.result", provider, ok, code, message });
    };
    if (this.redeeming.has(provider)) {
      answer(false, "busy", "A reset is already being redeemed.");
      return;
    }
    if (!this.quota) {
      answer(false, "unsupported", "Quota is not available on this server.");
      return;
    }
    this.redeeming.add(provider);
    try {
      const result = await this.quota.redeem(provider);
      answer(result.ok, result.code ?? (result.ok ? "ok" : "failed"), result.message);
      // Fresh numbers either way: a refusal can mean the card was already stale.
      await this.sendQuota(ws, provider, false);
    } finally {
      this.redeeming.delete(provider);
    }
  }

  private async handleQuotaRetrySet(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSessionQuotaRetrySet,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    if (typeof frame.enabled !== "boolean") {
      await this.refuse(ws, "session", "invalid retry switch", { enabled: frame.enabled });
      return;
    }
    const owner = ws.data.owner;
    const state = await this.store.setQuotaRetryEnabled(owner, threadId, frame.enabled);
    if (!frame.enabled) {
      const key = waitKey(this.store.resolveSessionId(owner, threadId));
      this.quotaWaits.delete(key);
      this.quotaAttempts.delete(key);
      this.lastQuotaFailure.delete(key);
    }
    this.broadcast(owner, state);
    this.statusChanged(this.store.resolveSessionId(owner, threadId));
    // Turned on while the wall is already on screen: arm it now instead of waiting for a run that
    // nothing is going to start. The failure the last run died on is the one to decide from.
    if (frame.enabled) {
      const failed = this.lastQuotaFailure.get(waitKey(this.store.resolveSessionId(owner, threadId)));
      if (failed !== undefined) await this.settleQuotaRetry(owner, threadId, failed);
    }
  }

  /** The pill's "retry now": the provider came back before its published second. */
  private async handleQuotaRetryNow(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSessionQuotaRetryNow,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    const owner = ws.data.owner;
    const state = await this.store.quotaRetryOf(owner, threadId);
    if (!state.waiting) {
      this.sendFrame(ws, { type: "chat.command.result", threadId, text: "Nothing is waiting for a quota." });
      return;
    }
    await this.fireQuotaRetry(owner, threadId);
  }

  /**
   * Settles a run that just died: a spent quota with a published reset arms the wait, anything
   * else cancels one. Called from the composition root's failure path, which is the only place
   * that holds both the error and the thread.
   */
  async settleQuotaRetry(owner: string, threadId: string, err: unknown): Promise<void> {
    if (!this.quota) return;
    const key = waitKey(this.store.resolveSessionId(owner, threadId));
    // The decision is shared with the sub-agent path (llm/quota/arm.ts): two answers to "when does
    // this plan reopen" is how a pill and a roster end up disagreeing.
    // The switch, or a Siphon pin: either one is the owner asking for the wall to be waited out.
    const waits = await this.store.waitsForQuota(owner, threadId).catch(() => false);
    const decision = await decideQuotaWait({
      readQuota: (provider) => this.quota!.get(provider, true),
      err,
      switchOff: !waits,
      previousAttempts: this.quotaAttempts.get(key) ?? 0,
    });
    if (!decision.wait) {
      // Kept for the moment the owner turns the switch on, if this was a wall at all.
      if (isQuotaFailure(err)) this.lastQuotaFailure.set(key, err);
      else this.lastQuotaFailure.delete(key);
      await this.cancelQuotaWait(owner, threadId);
      return;
    }
    const armed = await this.store.armQuotaRetry(owner, threadId, decision.wait);
    if (!armed) return;
    this.lastQuotaFailure.delete(key);
    this.quotaAttempts.set(key, decision.wait.attempts);
    this.quotaWaits.add(key);
    this.broadcast(owner, await this.store.quotaRetryOf(owner, threadId));
    await myClawAppLog("info", "quota retry armed", {
      owner,
      threadId,
      // The account the wait waits for, not the model the run happened to die on.
      provider: decision.wait.provider ?? (err as { provider?: string } | undefined)?.provider,
      providers: (err as { providers?: string[] } | undefined)?.providers,
      at: decision.wait.at,
      attempts: decision.wait.attempts,
      windows: decision.wait.windows,
      ...(decision.wait.probe ? { probe: true } : {}),
    });
  }

  /**
   * The pin changed: what it was holding may be released.
   *
   * A wait armed under Siphon belongs to the pin, not to the switch, so clearing the pin drops it
   * -- and leaving it would resume a conversation the owner has just unpinned. When the switch is
   * on, the wait is the owner's anyway and stays exactly where it was (docs/siphon.md).
   */
  async siphonChanged(owner: string, threadId: string): Promise<void> {
    if (await this.store.waitsForQuota(owner, threadId).catch(() => false)) return;
    const key = waitKey(this.store.resolveSessionId(owner, threadId));
    if (!this.quotaWaits.has(key) && !(await this.store.pendingQuotaWaitBySession(this.store.resolveSessionId(owner, threadId)).catch(() => undefined))) return;
    this.quotaWaits.delete(key);
    this.quotaAttempts.delete(key);
    await this.store.clearQuotaRetryPending(owner, threadId).catch(() => undefined);
    this.broadcast(owner, await this.store.quotaRetryOf(owner, threadId));
  }

  private async cancelQuotaWait(owner: string, threadId: string): Promise<void> {
    const key = waitKey(this.store.resolveSessionId(owner, threadId));
    if (!this.quotaWaits.has(key) && !this.quotaAttempts.has(key)) return;
    this.quotaWaits.delete(key);
    this.quotaAttempts.delete(key);
    await this.store.clearQuotaRetryPending(owner, threadId).catch(() => undefined);
    this.broadcast(owner, await this.store.quotaRetryOf(owner, threadId));
  }

  /**
   * Fires one armed wait: the wait stops existing first, then the Continue.
   *
   * The order is the whole point. Clearing after `startContinue` looked equivalent and was not:
   * the Continue opens a run, and that run writes the session it is holding -- with the wait still
   * in it, because nobody had removed it yet. The file then carried a wait that had already fired,
   * its clock long past, so the pill sat there saying "retrying now" while the retry it described
   * was the run on screen (2026-11-01). Clearing first means the run's own snapshot can only ever
   * write a session without one.
   */
  private async fireQuotaRetry(owner: string, threadId: string): Promise<void> {
    const sessionId = this.store.resolveSessionId(owner, threadId);
    const key = waitKey(sessionId);
    // What the wait was armed for, read before it is cleared: a `/compact` queued on the wall runs
    // now, where an ordinary wait resumes the conversation it interrupted.
    const pending = await this.store.pendingQuotaWaitBySession(sessionId).catch(() => undefined);
    this.quotaWaits.delete(key);
    this.lastQuotaFailure.delete(key);
    await this.store.clearQuotaRetryPending(owner, threadId).catch(() => undefined);
    this.broadcast(owner, await this.store.quotaRetryOf(owner, threadId));
    if (pending?.task === "compact") {
      const handler = this.commandHandler;
      const output = handler ? await handler(owner, threadId, "compact", "") : "Compaction skipped: no command handler.";
      // An answer means it did not compact (and may have queued itself again); nothing means the
      // boundary was written, and the wait is spent.
      const ok = output === undefined;
      await myClawAppLog(ok ? "info" : "warn", "quota retry fired a queued compaction", {
        owner,
        threadId,
        compacted: ok,
        ...(ok ? {} : { reason: typeof output === "string" ? output : output.text }),
      });
      if (ok) this.quotaAttempts.delete(key);
      return;
    }
    const result = await this.startContinue(owner, threadId);
    await myClawAppLog(result.ok ? "info" : "warn", "quota retry fired", {
      owner,
      threadId,
      started: result.ok,
      ...(result.ok ? {} : { reason: result.reason }),
    });
    if (!result.ok) this.quotaAttempts.delete(key);
  }

  /**
   * Queues a `/compact` on the conversation's own quota switch, instead of letting it die on the
   * wall.
   *
   * Same decision as a failed run's (`decideQuotaWait`, the provider's usage endpoint is the
   * oracle): a per-minute burst arms nothing and the caller reports the failure, a real wall names
   * the second it reopens and the compaction runs then. The wait carries `task: "compact"`, which
   * is the only thing telling the tick which of the two jobs to fire.
   */
  async queueCompactQuotaRetry(owner: string, threadId: string, err: unknown): Promise<string | undefined> {
    const quota = this.quota;
    if (!quota) return undefined;
    const key = waitKey(this.store.resolveSessionId(owner, threadId));
    const waits = await this.store.waitsForQuota(owner, threadId).catch(() => false);
    const decision = await decideQuotaWait({
      readQuota: (provider) => quota.get(provider, true),
      err,
      switchOff: !waits,
      previousAttempts: this.quotaAttempts.get(key) ?? 0,
    });
    if (!decision.wait) return undefined;
    const armed = await this.store.armQuotaRetry(owner, threadId, { ...decision.wait, task: "compact" });
    if (!armed) return undefined;
    this.quotaAttempts.set(key, decision.wait.attempts);
    this.quotaWaits.add(key);
    this.broadcast(owner, await this.store.quotaRetryOf(owner, threadId));
    await myClawAppLog("info", "compaction queued on quota retry", {
      owner,
      threadId,
      at: decision.wait.at,
      attempts: decision.wait.attempts,
      windows: decision.wait.windows,
    });
    return `Compaction queued: the plan reopens at ${new Date(decision.wait.at).toLocaleString()}. It compacts then.`;
  }

  /**
   * Fires a sub-agent's wait: the same Continue, driven through the runner.
   *
   * A child has no chat thread of its own, so `startContinue` cannot reach it. The runner is the one
   * that can resume it, and the parent's card is where the owner is looking -- so the outcome is
   * reported on the parent's thread, not on a thread the child does not have.
   */
  private async fireSubAgentQuotaRetry(sessionId: string): Promise<void> {
    const parentSessionId = await this.subagents?.parentOf(sessionId).catch(() => undefined);
    this.quotaWaits.delete(sessionId);
    // Same order as the conversation's: the wait goes first, so the resumed run can only write a
    // session that no longer carries one -- docs/quota-retry.md.
    await this.store.clearQuotaWaitBySession(sessionId).catch(() => undefined);
    const result = this.subagents
      ? await this.subagents.resumeAfterQuota(sessionId)
      : { ok: false as const, reason: "Sub-agents are unavailable." };
    if (parentSessionId) void this.notifyRoster(parentSessionId);
    await myClawAppLog(result.ok ? "info" : "warn", "sub-agent quota retry fired", {
      sessionId,
      started: result.ok,
      ...(result.ok ? {} : { reason: result.reason }),
    });
    if (!result.ok) this.quotaAttempts.delete(sessionId);
  }

  /** Reads the armed waits off disk and starts the tick; a restart does not lose one. */
  private async startQuotaRetries(): Promise<void> {
    if (this.quotaRetryTimer) return;
    const waits = await this.store.listQuotaWaits().catch(() => []);
    for (const wait of waits) this.quotaWaits.add(wait.sessionId);
    this.quotaRetryTimer = setInterval(() => void this.tickQuotaRetries(), QUOTA_RETRY_TICK_MS);
    this.quotaRetryTimer.unref?.();
    if (this.quotaWaits.size > 0) void this.tickQuotaRetries();
  }

  /** One tick, driven by hand: the wait's own clock is tested against, not the 30 s timer. */
  async tickQuotaRetriesNow(): Promise<void> {
    await this.tickQuotaRetries();
  }

  /**
   * The waits the boot scan would find, put in the tick's set without firing it -- a test seam.
   *
   * `startQuotaRetries` schedules its own first tick and never awaits it, which is right at boot
   * and makes a test that wants to count ticks indeterminate.
   */
  async seedQuotaWaitsForTest(): Promise<void> {
    const waits = await this.store.listQuotaWaits().catch(() => []);
    for (const wait of waits) this.quotaWaits.add(wait.sessionId);
  }

  /**
   * One tick for every armed wait, whatever owns it.
   *
   * A conversation and a sub-agent are both sessions on disk, and both store the wait the same way;
   * what differs is only who can resume them. Keeping two timers would have been two schedulers for
   * one rule, and the second one would have drifted -- docs/quota-retry.md.
   *
   * The set is keyed by session id, which is the only handle both writers share: `settleQuotaRetry`
   * arms a conversation, the runner arms a child, and the boot scan reads them all back by session.
   * It used to hold `owner\0thread` for a conversation, which no scan or lookup ever produced --
   * the tick then read no pending wait, deleted the entry, and the retry never fired.
   */
  private async tickQuotaRetries(): Promise<void> {
    if (this.quotaWaits.size === 0) return;
    const now = Date.now();
    // One resume per tree per tick, whatever the level: several sessions of one conversation coming
    // due at the same second were relaunched together against a provider that had only just
    // reopened, and the one that lost that race re-armed the wall the first had just cleared.
    // The root goes first when it is due; descendants follow one tick at a time, and a root run
    // replays the turn that spawned them, so its own `spawn` calls drive the children anyway.
    const busy = new Set<string>();
    for (const sessionId of [...this.quotaWaits]) {
      // A wait whose session cannot be read is a bug, not something to forget: silently dropping
      // it is what left an armed retry never firing -- docs/quota-retry.md.
      const pending = await this.store.pendingQuotaWaitBySession(sessionId).catch(() => undefined);
      if (!pending) {
        this.quotaWaits.delete(sessionId);
        continue;
      }
      if (Date.parse(pending.at) > now) continue;
      // A run of the owner's own is going: the wait is moot, it will be settled by that run.
      if (runRegistry.isRunning(sessionId) || runRegistry.canInject(sessionId)) continue;
      const root = await this.rootOfSession(sessionId);
      if (busy.has(root)) continue;
      busy.add(root);
      if (sessionId.startsWith("subagent/")) {
        await this.fireSubAgentQuotaRetry(sessionId);
        continue;
      }
      const where = threadOf(sessionId);
      if (where) await this.fireQuotaRetry(where.owner, where.threadId);
      else this.quotaWaits.delete(sessionId);
    }
  }

  /**
   * The conversation a session's work is billed to, which is the tree it belongs to.
   *
   * Read from the session chain rather than stored on the wait: a wait that named its own root
   * would go stale the moment the agent was driven from another conversation, and the chain is
   * already the answer `rootSessionOf` gives everywhere else.
   */
  private async rootOfSession(sessionId: string): Promise<string> {
    const session = await loadSession(sessionId).catch(() => null);
    if (!session) return sessionId;
    return (await rootSessionOf(session, loadSession)).id;
  }

  private async handleChatStop(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppChatStop,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "chat", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    const sessionId = this.store.resolveSessionId(ws.data.owner, threadId);

    // A Stop while a question is pending cancels the question, not the run: the tool returns
    // "User canceled the questions" and the agent carries on with whatever it has. The second
    // Stop is a real stop. This is the one override the owner asked for -- a question is a run
    // waiting on a person, and killing the run because he pressed the button he uses to stop is
    // the one case where Stop would throw away the whole answer.
    const question = questionManager.ofSession(sessionId);
    if (question) {
      const canceled = questionManager.cancel(question.id);
      if (canceled) {
        this.live.resolveQuestion(question.owner, question.threadId, question.id);
        this.broadcast(question.owner, {
          type: "question.resolved",
          id: question.id,
          threadId: question.threadId,
          reason: "canceled",
        });
      }
      this.sendFrame(ws, {
        type: "chat.command.result",
        threadId,
        text: "Question canceled.",
      });
      return;
    }

    // A prompt waiting on the owner is not a run to kill: Stop closes it as cancelled, the tool
    // reports that, and the run carries on to the next turn exactly like a question.
    if (this.pendingApprovalCount(sessionId) > 0) {
      this.cancelApprovalsForSession(sessionId);
      this.sendFrame(ws, { type: "chat.command.result", threadId, text: "Approval canceled." });
      return;
    }

    if (!this.stopRun) {
      await this.refuse(ws, "chat", "stop unavailable");
      return;
    }
    // One stop per cycle: while the abort is in flight a second press answers nothing at all --
    // another "Stopped." would be a second bubble for the one stop. "stopped" and "idle" keep
    // the same words as the /stop command, so the app and the chat agree on what happened. The
    // claim itself goes through the channel's one door, which is also what emits the stop frame.
    switch (this.claimStop(sessionId, ws.data.owner, threadId)) {
      case "stopped":
        this.sendFrame(ws, { type: "chat.command.result", threadId, text: "Stopped." });
        return;
      case "idle":
        this.sendFrame(ws, { type: "chat.command.result", threadId, text: "Nothing running." });
        return;
      case "stopping":
        return;
    }
  }

  /**
   * What this conversation is loaded with, composed on demand: the report is a snapshot of the
   * next run's prompt, not of the last one's, because that is the one the owner can still change.
   */
  private async handleSessionInstructionsGet(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSessionInstructionsGet,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "instructions", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    if (!this.sessionInstructions) {
      await this.refuse(ws, "instructions", "session instructions unavailable");
      return;
    }
    try {
      const instructions = await this.sessionInstructions(this.store.resolveSessionId(ws.data.owner, threadId));
      this.sendFrame(ws, { type: "session.instructions.result", threadId, instructions });
    } catch (err) {
      await this.refuse(ws, "instructions", "session.instructions.get failed", { error: String(err) });
    }
  }

  private async handleSessionInstructionsSet(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSessionInstructionsSet,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "instructions", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    try {
      if (!this.sessionInstructions) {
        await this.refuse(ws, "instructions", "session instructions unavailable");
        return;
      }
      await this.store.setInstructionPatch(ws.data.owner, threadId, frame.patch);
      const instructions = await this.sessionInstructions(this.store.resolveSessionId(ws.data.owner, threadId));
      this.sendFrame(ws, { type: "session.instructions.result", threadId, instructions });
    } catch (err) {
      await this.refuse(ws, "instructions", "session.instructions.set failed", { error: String(err) });
    }
  }

  /**
   * Single exit for every refusal: it reaches the device tagged with the screen that asked,
   * and it is always logged. A refusal that appeared nowhere turned a server-side bug into a
   * button the user could only report as "dead".
   */
  private async refuse(
    ws: ServerWebSocket<MyClawAppSessionData>,
    scope: MyClawAppErrorScope,
    message: string,
    data: Record<string, unknown> = {},
  ): Promise<void> {
    await myClawAppLog("warn", `refused: ${message}`, { deviceId: ws.data.deviceId, scope, ...data });
    this.sendFrame(ws, refusalFrame(scope, message, data));
  }

  /**
   * The listing as the server holds it now. Built apart from the handlers because the same frame
   * answers a read, where it goes to the asker, and every mutation of the list, where it goes to
   * every window of the owner: a conversation renamed, filed or deleted on the phone is not a
   * fact about the phone (docs/my-claw-app-channel.md).
   */
  private async sessionListFrame(owner: string): Promise<MyClawAppSessionListResult> {
    const sessions = await this.store.list(owner);
    const withRuns = sessions
      .map((session) => (this.runActive
        ? { ...session, activeRun: this.runActive!(this.store.resolveSessionId(owner, session.threadId)) }
        : session))
      .map((session) => this.withSubagents(owner, session));
    return { type: "session.list.result", sessions: withRuns, folders: await this.store.folders(owner) };
  }

  private async handleSessionList(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppSessionList): Promise<void> {
    try {
      this.sendFrame(ws, await this.sessionListFrame(ws.data.owner));
    } catch (err) {
      await this.refuse(ws, "session", "session list failed", { error: String(err) });
    }
  }

  private async handleSessionHistory(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppSessionHistory): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    try {
      const page = await this.store.history(ws.data.owner, threadId, frame.limit, frame.before, frame.beforeId, frame.fold, frame.lazyReasoning);
      const result: MyClawAppChatHistory = {
        type: "chat.history",
        threadId,
        messages: page.entries,
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
        ...(page.draft ? { draft: page.draft } : {}),
        ...(page.files ? { files: page.files } : {}),
        // Echoed so the app can tell an older page, which it prepends, from the newest one,
        // which replaces the thread. The two arrive on the same frame type.
        ...(frame.before ? { before: frame.before } : {}),
        // Same for the id cursor, echoed only when the server resolved it. A page that fell
        // back to the count cursor (id outside the scan window, or a compaction/branch) says so
        // by the absence of beforeId, and the client refuses it rather than prepend a page that
        // overlaps what it already holds.
        ...(frame.beforeId && page.beforeIdHonoured ? { beforeId: frame.beforeId } : {}),
        // Always sent, both ways: the app makes this page authoritative over its own run flag, so
        // an omitted false would leave a stale one standing after a run ended during a disconnect.
        ...(this.runActive ? { activeRun: this.runOnThread(ws.data.owner, threadId) } : {}),
        ...this.subagentsOf(ws.data.owner, threadId),
      };
      this.sendFrame(ws, result);
    } catch (err) {
      await this.refuse(ws, "session", "history failed", { threadId, error: String(err) });
    }
  }

  /**
   * Delta sync: returns entries since the client's cursor, with metadata about the current state.
   * Replaces full history reload on reconnect with an append-only delta.
   */
  private async handleSessionSync(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppSessionSync): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    try {
      const page = await this.store.sync(ws.data.owner, threadId, frame.since, frame.leaf, frame.limit, frame.fold, frame.lazyReasoning);
      const compacting = this.live.compactionState(ws.data.owner, threadId);
      const result: MyClawAppSessionSyncResult = {
        type: "session.sync.result",
        threadId,
        entries: page.entries,
        leaf: page.leaf,
        head: page.head,
        // Said on every sync, present or absent: an absence is what a window that was not
        // connected when the compaction ended has no other way to hear.
        ...(compacting ? { compacting } : {}),
        ...(page.reset ? { reset: page.reset } : {}),
        ...(page.truncated ? { truncated: page.truncated } : {}),
        ...(page.hasMore !== undefined && page.nextBefore !== undefined
          ? { hasMore: page.hasMore, nextBefore: page.nextBefore }
          : {}),
        // Only on the answer that replaces the client's thread; a delta carries neither.
        ...(page.draft ? { draft: page.draft } : {}),
        ...(page.files ? { files: page.files } : {}),
        // The switch and the waiting pill read this: the store built it on every page, and it was
        // dropped here, so a window that opened after the setting was turned on -- or that turned
        // it on from the chat menu, which holds no listing row -- had no way to learn it.
        ...(page.quotaRetry ? { quotaRetry: page.quotaRetry } : {}),
        ...(this.runActive ? { activeRun: this.runOnThread(ws.data.owner, threadId) } : {}),
        ...this.subagentsOf(ws.data.owner, threadId),
        ...(page.lastRun ? { lastRun: page.lastRun } : {}),
      };
      this.sendFrame(ws, result);
      // The delta ends where the store ends, which is the last settled call: everything the turn
      // in flight has already shown lives only in the journal. Replayed after the page, in the
      // order it was sent, so this window converges with the ones that never left --
      // docs/live-turn-replay.md.
      for (const live of this.live.replay(ws.data.owner, threadId)) this.sendFrame(ws, live);
    } catch (err) {
      await this.refuse(ws, "session", "sync failed", { threadId, error: String(err) });
    }
  }

  /**
   * Hands back one tool card's output in full, for a reader who opened the block the card only
   * ever showed clipped. A card the session no longer holds is answered `found: false` rather
   * than with an empty string: the app then keeps what it already has instead of blanking the
   * block under the reader's eyes.
   */
  /**
   * The items a folded run row stands for -- docs/run-hydration.md. The other half of the fold:
   * the page carried a header, and this is what the reader who opened the group pays for.
   */
  private async handleRunItems(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppSessionRunItems): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId || !frame.fromId || !frame.untilId) {
      await this.refuse(ws, "session", "invalid run range", {
        threadId: frame.threadId,
        fromId: frame.fromId,
        untilId: frame.untilId,
      });
      return;
    }
    try {
      const page = await this.store.runItems(ws.data.owner, threadId, frame.fromId, frame.untilId, frame.lazyReasoning);
      this.sendFrame(ws, {
        type: "chat.run.items",
        threadId,
        // Echoed exactly as asked: that is the row the client has to replace, and it holds the
        // prefixed form.
        fromId: frame.fromId,
        messages: page.entries,
        found: page.found,
      });
    } catch (err) {
      await this.refuse(ws, "session", "run items failed", { threadId, fromId: frame.fromId, error: String(err) });
    }
  }

  private async handleReasoning(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppChatReasoning): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId || !frame.id) {
      await this.refuse(ws, "session", "invalid reasoning bubble", { threadId: frame.threadId, id: frame.id });
      return;
    }
    try {
      const reasoning = await this.store.reasoningOf(ws.data.owner, threadId, frame.id);
      this.sendFrame(ws, { type: "chat.reasoning.result", threadId, id: frame.id, reasoning: reasoning ?? "", found: reasoning !== null });
    } catch (err) {
      await this.refuse(ws, "session", "reasoning failed", { threadId, id: frame.id, error: String(err) });
    }
  }

  private async handleToolFull(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppToolFull): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId || !frame.id) {
      await this.refuse(ws, "session", "invalid tool card", { threadId: frame.threadId, id: frame.id });
      return;
    }
    try {
      const output = await this.store.toolOutput(ws.data.owner, threadId, frame.id);
      this.sendFrame(ws, {
        type: "chat.tool.full.result",
        threadId,
        id: frame.id,
        output: output ?? "",
        found: output !== null,
      });
    } catch (err) {
      await this.refuse(ws, "session", "tool output failed", { threadId, id: frame.id, error: String(err) });
    }
  }

  /**
   * Archiving keeps everything: messages, uploads and title all stay put, and the reply is the
   * refreshed listing so the thread moves between the two lists in one round-trip.
   */
  private async handleSessionArchive(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppSessionArchive | MyClawAppSessionUnarchive,
  ): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    const archiving = frame.type === "session.archive";
    try {
      if (archiving) await this.store.archive(ws.data.owner, threadId);
      else await this.store.unarchive(ws.data.owner, threadId);
      this.broadcast(ws.data.owner, await this.sessionListFrame(ws.data.owner));
    } catch (err) {
      const action = archiving ? "archive" : "unarchive";
      await this.refuse(ws, "session", `${action} failed`, { threadId, error: String(err) });
    }
  }

  /**
   * A folder belongs to the owner, not to the device that made it: the refreshed listing goes to
   * every socket of that owner, so a second client open on the drawer files the conversation where
   * the first one did, instead of showing a cabinet that disagrees with itself.
   */
  private async handleFolder(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame:
      | MyClawAppFolderCreate
      | MyClawAppFolderRename
      | MyClawAppFolderRemove
      | MyClawAppFolderOrder
      | MyClawAppSessionFolder
      | MyClawAppFolderArchive
      | MyClawAppFolderUnarchive,
  ): Promise<void> {
    const owner = ws.data.owner;
    try {
      if (frame.type === "folder.order") {
        await this.store.reorderFolders(owner, frame.folderIds);
      } else if (frame.type === "folder.create") {
        await this.store.createFolder(owner, frame.name, frame.workspace);
      } else if (frame.type === "folder.rename") {
        await this.store.renameFolder(owner, frame.folderId, frame.name);
      } else if (frame.type === "folder.remove") {
        await this.store.removeFolder(owner, frame.folderId);
      } else if (frame.type === "folder.archive") {
        await this.store.archiveFolder(owner, frame.folderId);
      } else if (frame.type === "folder.unarchive") {
        await this.store.unarchiveFolder(owner, frame.folderId);
      } else {
        const threadId = sanitizeThreadId(frame.threadId);
        if (!threadId) {
          await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
          return;
        }
        await this.store.setFolder(owner, threadId, frame.folderId);
      }
      this.broadcast(owner, await this.sessionListFrame(owner));
    } catch (err) {
      // The reason is forwarded where it is worth reading: a folder name that is taken, or empty,
      // is something the owner typed and can fix, and "folder failed" says none of that.
      const reason = err instanceof Error ? err.message : String(err);
      await this.refuse(ws, "session", reason, { scope: "folder" });
    }
  }

  private async handleSessionDelete(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppSessionDelete): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "session", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    try {
      await this.store.remove(ws.data.owner, threadId);
      await this.files.removeSessionFiles(ws.data.owner, threadId);
      this.sendFrame(ws, { type: "chat.history", threadId, messages: [] });
      // The conversation is gone from disk, so it must go from every screen: the other windows
      // drop its bubbles and its row instead of offering a thread that no longer exists.
      this.broadcastExcept(ws, { type: "chat.cleared", threadId });
      this.broadcast(ws.data.owner, await this.sessionListFrame(ws.data.owner));
    } catch (err) {
      await this.refuse(ws, "session", "delete failed", { threadId, error: String(err) });
    }
  }

  private async handleDiagSnapshot(
    ws: ServerWebSocket<MyClawAppSessionData>,
    deviceId: string,
    frame: MyClawAppDiagSnapshot,
  ): Promise<void> {
    if (!this.diagnostics) {
      await this.refuse(ws, "diag", "diagnostics unavailable");
      return;
    }
    try {
      const threadId = sanitizeThreadId(frame.threadId ?? "") ?? DEFAULT_THREAD;
      this.sendFrame(ws, { type: "diag.snapshot.result", text: await this.diagnostics.snapshot(deviceId, threadId) });
    } catch (err) {
      await this.refuse(ws, "diag", "diag.snapshot failed", { error: String(err) });
    }
  }

  private async handleLogsTail(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppLogsTail): Promise<void> {
    if (!this.diagnostics) {
      await this.refuse(ws, "logs", "diagnostics unavailable");
      return;
    }
    const query = {
      ...(frame.scope ? { scope: frame.scope } : {}),
      ...(frame.level ? { level: frame.level } : {}),
      ...(frame.run ? { run: frame.run } : {}),
      ...(frame.contains ? { contains: frame.contains } : {}),
      limit: Math.min(Math.max(frame.limit ?? 200, 1), 1000),
    };
    try {
      const { text, lines } = await this.diagnostics.logs(query);
      this.sendFrame(ws, { type: "logs.tail.result", text, lines, query });
    } catch (err) {
      await this.refuse(ws, "logs", "logs.tail failed", { error: String(err) });
    }
  }

  /** Same split as the session listing: a read answers the asker, a delete answers every window. */
  private async filesListFrame(owner: string, threadId: string): Promise<MyClawAppFilesListResult> {
    const [files, totalBytes] = await Promise.all([
      this.files.list(owner, threadId),
      this.files.sessionSizeBytes(owner, threadId),
    ]);
    return { type: "files.list.result", threadId, files, totalBytes };
  }

  private async handleFilesList(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppFilesList): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "files", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    try {
      this.sendFrame(ws, await this.filesListFrame(ws.data.owner, threadId));
    } catch (err) {
      await this.refuse(ws, "files", "files.list failed", { threadId, error: String(err) });
    }
  }

  private async handleFileDelete(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppFileDelete): Promise<void> {
    const threadId = sanitizeThreadId(frame.threadId);
    if (!threadId) {
      await this.refuse(ws, "files", "invalid threadId", { threadId: frame.threadId });
      return;
    }
    try {
      const removed = await this.files.remove(ws.data.owner, threadId, frame.id);
      if (removed) {
        // A staged chip whose bytes are gone must leave every composer too, or the next send
        // references a file that no longer exists.
        await this.draftFileTurn(ws.data.owner, threadId, async () => {
          if (await this.store.removeDraftFile(ws.data.owner, threadId, frame.id)) {
            await this.broadcastDraftFiles(ws.data.owner, threadId);
          }
        });
        this.broadcast(ws.data.owner, await this.filesListFrame(ws.data.owner, threadId));
      } else {
        await this.refuse(ws, "files", "file not found", { threadId, id: frame.id });
      }
    } catch (err) {
      await this.refuse(ws, "files", "files.delete failed", { threadId, error: String(err) });
    }
  }

  private resolveApproval(frame: MyClawAppApprovalResponse): void {
    const pending = this.pendingApprovals.get(frame.id);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingApprovals.delete(frame.id);
    this.live.resolveApproval(pending.audit.owner, pending.audit.threadId, frame.id);

    // The wire is not a place to trust. Anything that is not one of the four grants is a deny:
    // an old client that still sends `accepted` lands here, and a tool must never run because a
    // frame was unreadable.
    const claimed: ApprovalDecision =
      frame.decision === "allow-once" || frame.decision === "allow-session" || frame.decision === "allow-always" || frame.decision === "deny"
        ? frame.decision
        : "deny";

    // A session grant is refused for the per-invocation tools even if a device asks for one:
    // the offer is not made for them.
    const decision: ApprovalDecision =
      claimed === "allow-session" && ALWAYS_PER_INVOCATION.has(pending.audit.toolName)
        ? "allow-once"
        : claimed;

    // The standing grant is written before the call is told it may run: a grant that lands
    // afterwards leaves the next identical call asking again, which is the one thing the owner
    // asked this button to stop.
    if (decision === "allow-always") {
      void setApprovalGrant({
        tool: pending.audit.toolName,
        origin: pending.audit.origin,
        args: canonicalArgs(pending.frame.args),
      }, true).then((written) => {
        if (written.ok) this.pushGrants(pending.audit.owner);
        else void myClawAppLog("error", "approval grant write failed", { error: written.error, tool: pending.audit.toolName });
      });
    }

    this.journalApproval(frame.id, pending, decision);
    // The owner's other windows are showing the same sheet: close it there too.
    this.broadcast(pending.audit.owner, {
      type: "approval.resolved",
      id: frame.id,
      threadId: pending.audit.threadId,
      reason: "answered-elsewhere",
    });
    pending.resolve(decision);
  }

  /** The owner answered a question card: one frame, all answers, resolved exactly once. */
  private resolveQuestion(frame: MyClawAppQuestionReply): void {
    const question = questionManager.reply(frame.id, frame.answers);
    if (!question) return;
    this.live.resolveQuestion(question.owner, question.threadId, frame.id);
    // The owner's other windows are showing the same card: drop it there too.
    this.broadcast(question.owner, {
      type: "question.resolved",
      id: frame.id,
      threadId: question.threadId,
      reason: "answered",
    });
  }

  /** The owner picked a mode in the undo sheet. */
  private resolveUndo(frame: MyClawAppUndoChoose): void {
    const undo = undoManager.choose(frame.id, frame.mode);
    if (!undo) return;
    // The owner's other windows are showing the same sheet: close it there too.
    this.broadcast(undo.owner, {
      type: "undo.resolved",
      id: frame.id,
      threadId: undo.threadId,
      reason: "chosen",
    });
  }

  /** The owner picked a turn in the picker: the command is awaiting this, and it runs the undo. */
  private resolveUndoList(frame: MyClawAppUndoChooseList): void {
    const list = undoManager.chooseList(frame.id, frame.n, frame.mode);
    if (!list) return;
    this.broadcast(list.owner, {
      type: "undo.resolved",
      id: frame.id,
      threadId: list.threadId,
      reason: "chosen",
    });
  }

  /** The owner dismissed the sheet: the prompt resolves as canceled, nothing runs. */
  private cancelUndo(frame: MyClawAppUndoCancel): void {
    const undo = undoManager.cancel(frame.id);
    if (!undo) return;
    this.broadcast(undo.owner, {
      type: "undo.resolved",
      id: frame.id,
      threadId: undo.threadId,
      reason: "canceled",
    });
  }

  private handleApprovalHistory(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppApprovalHistory): void {
    const owner = ws.data.owner;
    try {
      const entries = listApprovals({
        owner,
        threadId: frame.threadId,
        limit: frame.limit,
        before: frame.before,
      });
      this.sendFrame(ws, {
        type: "approval.history.result",
        threadId: frame.threadId,
        entries: entries.map((entry) => ({
          id: entry.id,
          threadId: entry.threadId,
          toolName: entry.toolName,
          args: entry.args,
          outcome: entry.outcome,
          requestedAt: entry.requestedAt,
          decidedAt: entry.decidedAt,
          durationMs: entry.durationMs,
          auto: entry.auto,
        })),
        stats: approvalStats(owner),
      });
    } catch (err) {
      void myClawAppLog("error", "approval history read failed", { owner, error: String(err) });
      this.sendFrame(ws, {
        type: "approval.history.result",
        threadId: frame.threadId,
        entries: [],
        stats: { total: 0, allowed: 0, denied: 0, expired: 0 },
      });
    }
  }

  /** The standing grants as they stand on disk; the page is the only editor. */
  private grantRows(): MyClawAppApprovalGrant[] {
    return (this.grantsConfig?.() ?? []).map((grant) => ({ ...grant }));
  }

  private sendGrants(ws: ServerWebSocket<MyClawAppSessionData> | undefined): void {
    this.sendFrame(ws, { type: "approval.grants.result", grants: this.grantRows() });
  }

  private pushGrants(owner: string): void {
    for (const ws of this.socketsFor(owner)) this.sendGrants(ws);
  }

  /** Removing a grant: the exact call asks again from its next invocation. */
  private async removeGrant(ws: ServerWebSocket<MyClawAppSessionData>, frame: MyClawAppApprovalGrantRemove): Promise<void> {
    const written = await setApprovalGrant({ tool: frame.tool, origin: frame.origin, args: frame.args }, false);
    if (!written.ok) void myClawAppLog("error", "approval grant removal failed", { error: written.error });
    this.sendGrants(ws);
    this.pushGrants(ws.data.owner);
  }

  private sendFrame(ws: ServerWebSocket<MyClawAppSessionData> | undefined, frame: MyClawAppServerFrame): void {
    if (!ws) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch (err) {
      void myClawAppLog("debug", "send failed", { error: String(err) });
    }
  }

  /**
   * Post-mortems, so they describe a process that is already gone: logged at error level and
   * acknowledged, and only then does the device drop them from its own store. An unacknowledged
   * report is kept and resent, because losing the trace of the crash that killed the app is the
   * one failure mode this whole path exists to prevent.
   */
  private async handleDiagReport(
    ws: ServerWebSocket<MyClawAppSessionData>,
    frame: MyClawAppDiagReport,
  ): Promise<void> {
    const reports = Array.isArray(frame.reports) ? frame.reports.slice(0, MAX_DIAG_REPORTS) : [];
    for (const report of reports) {
      await myClawAppLog("error", "device diagnostic", {
        deviceId: ws.data.deviceId,
        kind: report.kind,
        at: new Date(typeof report.at === "number" ? report.at : Date.now()).toISOString(),
        message: String(report.message ?? "").slice(0, 2000),
        ...(report.reason ? { reason: report.reason } : {}),
        ...(report.appVersion ? { appVersion: report.appVersion } : {}),
        ...(typeof report.stack === "string" ? { stack: report.stack.slice(0, 8000) } : {}),
      });
    }
    if (frame.notificationChannels) {
      await myClawAppLog("info", "device notification channels", {
        deviceId: ws.data.deviceId,
        ...frame.notificationChannels,
      });
    }
    ws.send(JSON.stringify({ type: "diag.report.result", accepted: reports.length }));
  }

  /**
   * Keeps a quiet socket alive, and finds out early when it is not.
   *
   * The Android app pings every 20s from OkHttp, which is what kept `lastSeen` fresh. A browser
   * cannot: JavaScript has no way to send a WebSocket ping frame. A web client that sat there
   * reading was therefore reaped as stale, and any socket the OS had already dropped stayed in
   * the map until the next sweep. Pinging from here covers both: the browser's own stack answers
   * with a pong (the `pong` handler refreshes `lastSeen`), and a dead socket surfaces at once.
   */
  private keepAlive(): void {
    for (const ws of this.sockets.all()) {
      try {
        ws.ping();
      } catch {
        // A socket that cannot be pinged is gone; the sweep below takes it out.
      }
    }
  }

  /** A socket open for days is handed the next ticket as the bucket turns, well before its own expires. */
  private refreshTickets(now: number): void {
    const due = this.sockets.all().filter((ws) => {
      const token = this.enabledToken(ws.data.deviceId);
      return token !== undefined && ws.data.ticketExpiresAt !== mintTicket(ws.data.deviceId, token, now).expiresAt;
    });
    for (const ws of due) this.sendMediaTicket(ws, now);
  }

  private sweep(): void {
    this.keepAlive();
    const now = Date.now();
    this.refreshTickets(now);
    for (const ws of this.sockets.all()) {
      if (now - ws.data.lastSeen > STALE_SOCKET_MS) {
        try {
          ws.close(1001, "stale");
        } catch {
          // already closed
        }
        this.sockets.remove(ws);
      }
    }
    // A pairing socket is unauthenticated and short-lived by nature: a code expires in minutes,
    // so one still silent long after that is not a browser waiting, it is a socket held open.
    for (const ws of this.pairing) {
      if (now - ws.data.lastSeen <= STALE_PAIR_SOCKET_MS) continue;
      try {
        ws.close(1001, "stale");
      } catch {
        // already closed
      }
      this.pairing.delete(ws);
    }
  }

  private pairSocketCount(): number {
    return this.pairing.size;
  }
}

/**
 * The frame a refusal sends.
 *
 * The cause travels with it. Logged only, it left every refused settings action reading
 * "providers.remove failed" on screen: true, and actionable by nobody -- the config-edit refusal
 * that names the models still pointing at a provider never reached the app. The "Error: " prefix
 * is what `String(new Error(x))` adds, and it is noise in a sentence.
 */
export function refusalFrame(
  scope: MyClawAppErrorScope,
  message: string,
  data: Record<string, unknown> = {},
): MyClawAppError {
  return {
    type: "error",
    message,
    scope,
    ...(typeof data.error === "string" ? { detail: data.error.replace(/^Error:\s*/, "") } : {}),
  };
}

/** Where an approval's call would run, resolved for the sheet: this machine, or a paired node. */
function originOf(request: ToolApprovalRequest): MyClawAppApprovalOrigin {
  if (!request.origin) return { kind: "local" };
  const record = nodeRecord(request.origin.nodeId);
  return {
    kind: "node",
    nodeId: request.origin.nodeId,
    ...(record?.name ? { name: record.name } : {}),
  };
}

/** The label the approvals page groups by. */
function originLabel(origin: MyClawAppApprovalOrigin | undefined): string {
  if (!origin || origin.kind === "local") return "local";
  return origin.name ?? origin.nodeId ?? "node";
}
