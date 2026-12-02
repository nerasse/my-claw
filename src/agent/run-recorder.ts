/**
 * A run, written as entries -- docs/session-log.md §3, partie 5.
 *
 * The bridge decides what happens; this decides what is kept. Splitting them is what keeps the
 * loop readable, but it is also the only way the mapping can be tested at all: a run is an API
 * call in a retry loop around a tool executor, and nothing about that is worth standing up to
 * find out whether a cut turn produced the right two entries.
 *
 * Three decisions live here and nowhere else.
 *
 * **A turn id groups one API call's output.** Every phase and every tool of one call share it
 * (stored as `runId`, a name from before runs had markers), and that is what lets `promptOf` fold
 * the phases back into the single assistant turn they were before the streamer cut them. It is
 * minted per call, not per run: an agentic run is a dozen calls, and folding all of them into one
 * turn would hand the model its own history as a single message. The run itself is named by the
 * run context's id, which its `run_start` marker carries.
 *
 * **A tool entry is written when the call settles, never before.** The old store persisted the
 * assistant turn with its `tool_calls` before the tools ran, so a process killed mid-tool left a
 * request nothing would ever answer -- and an OpenAI-compatible provider refuses that prompt
 * outright, killing the conversation rather than one turn. Here the calls in the prompt are
 * derived from the entries that carry the results, so the two cannot drift apart and the seal that
 * repairs the old shape has nothing to repair.
 *
 * **A failed run branches, it does not truncate.** The old loop cut the array back to where the
 * turn started, destroying what the run had produced. Moving the cursor instead leaves the dead
 * branch on disk, reachable, which is what makes `/retry` a sibling rather than an overwrite.
 */

import { currentRunId, newRunId, takeRunBubbles, watchingRunBubbles } from "../utils/run-context.ts";
import { log } from "../utils/logger.ts";
import { spillToolOutput } from "../sessions/tool-output.ts";
import type { SessionLog, Entry, PhaseEntry, ToolEntry, UserEntry } from "../sessions/log.ts";
import type { SessionAttachment } from "../sessions/store.ts";
import type { ChatLocation } from "../channels/types.ts";
import type { ProviderMeta } from "../llm/provider.ts";
import { isToolName } from "../llm/provider.ts";

/** One phase of a model turn: what it thought, then what it wrote. */
export interface RecordedPhase {
  content: string;
  reasoning?: string;
  /** How long that thinking lasted, measured at the stream -- docs/reasoning-visibility.md. */
  reasoningMs?: number;
}

export interface RecordedTurn {
  /** The whole turn's text, used when the provider reported no phases. */
  content: string;
  reasoning?: string;
  /** How long the turn spent thinking, when it thought as one phase. */
  reasoningMs?: number;
  /**
   * How long the call took to put its first thing on screen, before any phase had a word to show.
   * On the first phase alone: it is one wait per call, and every later phase of the same call was
   * reached through the first.
   */
  waitMs?: number;
  /** Set only when one call produced more than one thinking phase. */
  segments?: RecordedPhase[];
  /** What the call spent thinking, as the endpoint counted it, words or none. */
  reasoningTokens?: number;
  /** Opaque provider state. Persisted, unlike before -- a resumed run kept losing the chain. */
  providerMeta?: ProviderMeta;
  /** The turn came back cut. Its provider state describes a position it never reached. */
  incomplete?: boolean;
}

export interface RecordedToolCall {
  callId: string;
  name: string;
  arguments: string;
  output: string;
  ok: boolean;
  durationMs?: number;
  /** Images the tool deposited into the model's context, already narrowed to image + path. */
  attachments?: SessionAttachment[];
  /** The run ended under the call: the result is the interruption, not the tool's. */
  interrupted?: boolean;
}

/**
 * What the log keeps of a call whose name was not an identifier.
 *
 * The name itself is kept, in the only place the log can hold arbitrary text: the output. Nothing
 * about what the model did is lost, and the entry stays replayable -- docs/session-log.md.
 */
function mangledNameOutput(name: string, output: string): string {
  const shown = name.replace(/\s+/g, " ").slice(0, 200);
  return output.startsWith("Error:") ? `${output}\n(the call name was malformed: ${shown})` : output;
}

/**
 * The entry that was written, and what the caller should put in the live prompt for it.
 *
 * Two views of one output, decided in a single place (`spillToolOutput`): the entry is what every
 * later run replays and is kept small, the message is what the run that made the call still gets
 * to see. Handing the caller a string it has to re-derive is how the two drift apart.
 */
export interface RecordedTool {
  entry: ToolEntry;
  message: string;
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { value: parsed };
  } catch {
    // A turn cut on `length` stops mid-serialization, so the arguments are half-written. Keeping
    // the raw text is what lets the card show what was attempted rather than an empty object.
    return { raw };
  }
}

let turnCounter = 0;

/**
 * A fresh id for one API call's output. Monotonic within a process, unique across one. Stored on
 * phases and tools under `runId`, a name from before runs had markers: it groups one model turn,
 * while the run itself is named by the run context's id (`run-context.ts`).
 */
export function newTurnId(): string {
  turnCounter += 1;
  return `run-${Date.now().toString(36)}-${turnCounter.toString(36)}`;
}

/**
 * Whether this call wrote words on screen that no bubble on screen carries.
 *
 * A phase and the bubble it was streamed into are one identity (`docs/bubble-identity.md`), and
 * when the pairing is lost the turn keeps two: the app holds a bubble the page does not carry and
 * draws the reasoning and its message twice until a reload (owner, 2026-11-18, CubeFlow Desk 2).
 *
 * An empty take is normal in two very different situations -- nobody paints the run (cron, an
 * unwatched sub-agent), or a channel paints it and handed nothing over -- and only the second is a
 * fault. A call that only produced a tool call carries no words either, so it has nothing to pair.
 */
export function lostBubblePairing(
  phases: readonly RecordedPhase[],
  bubbles: readonly string[],
  watching: boolean,
): boolean {
  if (!watching || bubbles.length > 0) return false;
  return phases.some(phase => phase.content.trim() !== '' || Boolean(phase.reasoning?.trim()));
}

/**
 * Writes one run's entries into a session's log.
 *
 * It holds no cursor of its own: every entry lands at the log's leaf, wherever that is. A run
 * therefore never moves the conversation, it only extends it, and moving is left to the commands
 * whose job it is (`/retry`, `/undo`). That is also what makes an abandoned branch a sibling of
 * the attempt that replaced it rather than something the attempt overwrote.
 */
export class RunRecorder {
  private readonly entries: SessionLog;
  private currentTurnId: string;

  constructor(entries: SessionLog) {
    this.entries = entries;
    this.currentTurnId = newTurnId();
  }

  /** The turn id in force. Phases and tools written now are one model turn. */
  turnId(): string {
    return this.currentTurnId;
  }

  /**
   * Marks the opening of this run under the trigger turn just written.
   *
   * Everything logged from here to `runEnd` is one run's work -- docs/run-grouping.md. The marker
   * is the floor the app folds a finished run under, and the absence of its `run_end` pair is what
   * tells a reopened thread that the run is still in flight. It carries the run context's id, the
   * same one `chat.run.start` put on the wire, so the fold names the run the app already knows.
   */
  runStart(runId: string = currentRunId() ?? newRunId()): Entry {
    return this.entries.append({ type: "run_start", prompt: false, runId });
  }

  /**
   * Marks the closing of this run, why it ended, and what its tools produced.
   *
   * The media is written here rather than on the phase because the phase exists before the tools
   * run: this is the first entry that can name what they attached to the answer.
   */
  runEnd(reason: "done" | "aborted" | "error", media?: string[], mediaIds?: Array<string | null>, failure?: string): Entry {
    return this.entries.append({
      type: "run_end",
      prompt: false,
      reason,
      // Only ever on an error: a `done` that carried one would be a contradiction to read later.
      ...(failure && reason === "error" ? { failure } : {}),
      ...(media && media.length > 0 ? { media } : {}),
      // Written only when the run had somewhere to store them: a marker without this field is one
      // the sweep at boot still has to pair, and one with nulls has already been looked for.
      ...(media && media.length > 0 && mediaIds ? { mediaIds } : {}),
    });
  }

  /**
   * Starts a new model turn.
   *
   * Called before each API call, so the phases of one call stay together and two calls stay apart.
   */
  nextTurn(): string {
    this.currentTurnId = newTurnId();
    return this.currentTurnId;
  }

  /** What the owner (or another agent) asked. */
  user(input: {
    /** The channel bubble id, when this turn was already drawn before persistence. */
    id?: string;
    text: string;
    /** What the model reads, when the prompt carries more than the owner's words. */
    promptText?: string;
    attachments?: SessionAttachment[];
    location?: ChatLocation;
    transcripts?: Record<string, string>;
    from?: { sessionId: string; label: string; kind?: "send" | "return" | "job"; status?: string };
  }): UserEntry {
    const entry = this.entries.append<UserEntry>({
      type: "user",
      prompt: true,
      text: input.text,
      ...(input.promptText !== undefined && input.promptText !== input.text ? { promptText: input.promptText } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.location ? { location: input.location } : {}),
      ...(input.transcripts && Object.keys(input.transcripts).length > 0 ? { transcripts: input.transcripts } : {}),
      ...(input.from ? { from: input.from } : {}),
    }, input.id);
    return entry;
  }

  /**
   * What the model produced in one call: one entry per phase.
   *
   * The cuts are kept because the live stream closes a bubble whenever thinking follows text, and
   * a reopened conversation that glued them back together stacked every thought above prose they
   * were not about. `promptOf` folds them back for the provider, which has no slot for them.
   *
   * Opaque provider state rides on the last phase alone, and only when the turn came back whole.
   * A cut turn can carry a half-formed reasoning item, and handing that back is how a signed chain
   * gets refused for the rest of the run -- docs/reasoning-replay.md.
   */
  turn(recorded: RecordedTurn): PhaseEntry[] {
    const phases: RecordedPhase[] = recorded.segments?.length
      ? recorded.segments
      : [{
          content: recorded.content,
          ...(recorded.reasoning ? { reasoning: recorded.reasoning } : {}),
          ...(recorded.reasoningMs !== undefined ? { reasoningMs: recorded.reasoningMs } : {}),
        }];
    const replayable = recorded.providerMeta && !recorded.incomplete ? recorded.providerMeta : undefined;

    // The ids of the bubbles this turn was streamed into, so a phase and the bubble holding its
    // text are one identity -- docs/bubble-identity.md.
    //
    // Paired from the END. A turn does not always line up: a provider can report one phase for a
    // stream the channel cut in three, and a segment can hold thinking that never became prose.
    // Giving up on the pairing in that case (what this did until 0.7.176) left the answer with two
    // ids, and a window watching the run drew it twice -- once streaming, once from the page that
    // arrived when the call returned -- until a reload replaced one (owner, 2026-11-14: "en live
    // j'ai des message/reasoning en double"). The last phase is the answer and the last bubble is
    // the one it was streamed into whatever the count says, so the tail pairs and only the head
    // keeps minted ids.
    const bubbles = takeRunBubbles(this.entries.sessionId);
    // Words on screen with no bubble to pair them with: the turn keeps two identities, so the app
    // holds a bubble the page does not carry and draws the reasoning and the message twice until a
    // reload (owner, 2026-11-18, CubeFlow Desk 2). The pairing cannot answer for it on its own --
    // docs/bubble-identity.md -- so the one case worth hearing about is reported.
    if (lostBubblePairing(phases, bubbles, watchingRunBubbles(this.entries.sessionId))) {
      void log("warn", "phase recorded with no bubble to pair it with", {
        sessionId: this.entries.sessionId,
        runId: currentRunId(),
        phases: phases.length,
      });
    }
    const paired = Math.min(bubbles.length, phases.length);
    const ids: Array<string | undefined> = new Array(phases.length).fill(undefined);
    for (let k = 0; k < paired; k++) {
      ids[phases.length - paired + k] = bubbles[bubbles.length - paired + k];
    }

    return phases.map((phase, index) => {
      const last = index === phases.length - 1;
      return this.entries.append<PhaseEntry>({
        type: "phase",
        prompt: true,
        text: phase.content,
        ...(phase.reasoning ? { reasoning: phase.reasoning } : {}),
        ...(phase.reasoningMs !== undefined ? { reasoningMs: phase.reasoningMs } : {}),
        // The wait belongs to the call, and the call opened its first phase.
        ...(index === 0 && recorded.waitMs !== undefined ? { waitMs: recorded.waitMs } : {}),
        // One number for the whole turn: repeated per phase, every reader adding them up would
        // multiply what the model actually thought.
        ...(last && recorded.reasoningTokens ? { reasoningTokens: recorded.reasoningTokens } : {}),
        runId: this.currentTurnId,
        ...(last && replayable ? { providerMeta: replayable } : {}),
      }, ids[index]);
    });
  }

  /**
   * A tool call that has settled, with its result.
   *
   * Awaits the spill, unlike the append itself: the entry names a file, and an entry pointing at a
   * file that does not exist yet is the one state the card's see-all button cannot recover from.
   */
  async tool(call: RecordedToolCall): Promise<RecordedTool> {
    const spilled = await spillToolOutput(this.entries.sessionId, call.callId, call.output);
    // A name the model mangled is recorded as one, never as itself -- 2026-11-02. The entry is the
    // log, the log is replayed on every request, and a provider refuses a replayed call whose name
    // is not an identifier: one bad name made a conversation permanently unanswerable, Continue
    // included. The original is kept in the output so nothing about what happened is lost.
    // Both fields are the model's, both are echoed back to the provider, and both are validated by
    // it. A name is rewritten to keep the entry readable; a call id that is not an identifier has
    // nothing to pair a result with, so the projection leaves the pair out on replay instead.
    const mangled = isToolName(call.name) ? undefined : call.name;
    const entry = this.entries.append<ToolEntry>({
      type: "tool",
      prompt: true,
      callId: call.callId,
      name: mangled ? "unknown_tool" : call.name,
      args: parseArguments(call.arguments),
      output: mangled ? mangledNameOutput(mangled, call.output) : spilled.output,
      ...(spilled.outputPath ? { outputPath: spilled.outputPath } : {}),
      truncated: spilled.truncated,
      ok: call.ok,
      ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
      ...(call.attachments?.length ? { attachments: call.attachments } : {}),
      ...(call.interrupted ? { interrupted: true as const } : {}),
      // No sub-agent state here, and it is not an omission: a `spawn` returns while its child runs,
      // so this entry is written before there is anything terminal to record. `spawn_state` entries
      // carry the lifecycle -- src/sessions/spawn-state.ts.
      runId: this.currentTurnId,
    });
    return { entry, message: spilled.message };
  }

  /** A slash command and the answer the owner was shown. Never part of a prompt. */
  command(input: string, output: string, details?: string): Entry {
    return this.entries.append({ type: "command", prompt: false, input, output, ...(details ? { details } : {}) });
  }

  /**
   * A provider's note: a retry, a spent bar, a model the run left, a picture it could not read.
   *
   * `prompt: false` -- this is the harness talking about the call, never something the model has
   * to read back. It exists here because the note used to live on the live surface alone:
   * invented by the app from a hook, with no entry behind it, so it was the one item of a thread
   * no run could group and no reload brought back. Written, it is a row of its run like any tool
   * card -- folded with the rest of the work, and there again when the thread is reopened.
   */
  note(text: string): Entry {
    return this.entries.append({ type: "note", prompt: false, text });
  }

  /** Why a run died. Display-only: stored as an assistant turn it would come back as the agent's own words. */
  failure(error: string): Entry {
    return this.entries.append({ type: "failure", prompt: false, error });
  }
}
