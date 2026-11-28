# Model resolution

> **Note historique** : ce document a été écrit quand my-claw servait aussi Telegram et Matrix.
> Ces deux canaux ont été supprimés (seul `my-claw-app` subsiste). Les mentions et chemins de
> fichiers `channels/telegram/*` et `channels/matrix/*` ci-dessous sont conservés pour la trace
> de la décision : ils ne décrivent plus le code.

Which model a run uses, who may change it, and what every surface is allowed to claim about it.

This document exists because the answer was computed in two incompatible ways: the pickers and
status lines used one chain, the runtime another. A chat pinned to `claude-sonnet-5` ran
`mimo-v2.5-pro` for two days without a single screen saying so.

## The chain, once

One order, for every agent, every channel and every backend:

| # | Source | Where it lives |
|---|---|---|
| 1 | the chat's own pick | `session.modelOverride` |
| 2 | the agent's config pin | `config.agents.<key>.llm.defaultModel` |
| 3 | the agent file's `model:` | `agents/<name>.md` frontmatter |
| 4 | the global default | `config.llm.defaultModel` |

`resolveAgentLlm` (`src/core/config.ts:731`) collapses 2-3, `mergeAgentLlm`
(`src/llm/resolver.ts:194`) slots the result into the `defaultModel` position so `modelId ??
merged.defaultModel` expresses the whole order. Only `cron` inherits the orchestrator's entry; a
sub-agent with no entry of its own means "global default", never "whatever the owner picked for
the chat he is sitting in".

Then, in order:

1. **Tag expansion.** A `tag:<name>` id selects the first concrete candidate in its ordered route.
   That candidate supplies the API model, effort and context cap. `tag:Default` means *the merged
   default* -- the agent's pin when it has one, not the global default. A missing tag follows
   `tag:Default`; if an agent's own default is the missing tag, the resolver uses the global default
   once rather than looping. The reference remains unchanged in config, so recreating the tag name
   reactivates it. Nested tag candidates and cycles are refused loudly.
2. **Provider, then backend.** The chosen model's `provider` decides which backend runs it:
   `claude-sdk` (Claude subscription), `codex` (ChatGPT subscription), or an OpenAI-compatible
   HTTP provider. The engine is picked from the *resolved* model, never from the default.
3. **Vision reroute.** When the message carries an image and the resolved model cannot take one,
   the run switches to `config.llm.visionFallback` -- which may change the backend with it. The
   target may be a tag reference; it is expanded to the model its first route candidate lands on,
   which is where the capability is read.

   The same reroute happens **mid-run**, for an image the model meets after it started: a tool that
   returns a picture (`read` of a PNG, a browser screenshot), or a message steered in while the run
   is going. The run moves once, rebuilds its prompt so the picture is attached to the model that
   can read it, and carries on with the work it has already done -- the same shape as a provider
   fallback, for a capability instead of an outage. A pin (`docs/siphon.md`), a conversation that
   forbade fallbacks, or no usable target keeps the run where it is: the image is recorded on the
   log for a later vision run, the model reads a line saying it was not attached, and the run does
   not die on it. Declared `vision: false` is the only thing that withholds an image before the
   call; an undeclared model is tried, and its refusal is learned (`docs/llm-request-repair.md`).

Three different things are called a fallback; they never mix:

- `config.llm.visionFallback` -- image reroute, above.
- `providers.<claude-sdk>.fallbackModel` -- handed to the Agent SDK for its own failover.
- a tag route's next candidate -- an explicit ordered model failover;
- a route's optional `fallbackToGlobalDefault` -- one final attempt on the global default;
- falling back from an unavailable config source -- preflight resolution, not a runtime retry.

## One function, and the runtime calls it too

```ts
resolveRunModel(config, { agent, session, message? }): RunModel
```

```ts
interface RunModel {
  /** The concrete candidate selected for this attempt. */
  model: string;
  /** The stable tag/session identity that requested the candidate, when a route is active. */
  requestedModel?: string;
  /** The real id sent to the API when a transport needs a separate wire id. */
  apiModel?: string;
  provider: string;
  backend: "claude-sdk" | "codex" | "openai";
  effort?: EffortLevel;
  /** Which step of the chain won: the only way a screen can explain itself. */
  source: "session" | "agent" | "agent-file" | "global";
  /** Set when the vision reroute applied, naming the model that was displaced. */
  reroutedFrom?: string;
  route?: {
    tag: string;
    candidates: Array<{ model: string; effort?: EffortLevel; contextCap?: number }>;
    selectedIndex: number;
    fallbackToGlobalDefault: boolean;
  };
  availability: Availability;
}
```

The rule that makes this worth doing: **the dispatcher, the backends and every display call this
same function.** Today the resolution runs twice per message with different inputs -- the
dispatcher (`src/agent/dispatcher.ts:80`) resolves without the agent file's `model:`, the backend
(`src/agent/claude-sdk/backend.ts:348`, `src/agent/bridge.ts:255`) resolves with it -- and the
first of the two picks the engine. Two answers, one of which chooses the process.

Compaction is part of "the runtime": `src/agent/claude-sdk/backend.ts:291` passes
`session.modelOverride` raw (no agent pin, no tag expansion) and `src/sessions/compaction.ts:145`
resolves against the global config alone. Both must go through `resolveRunModel`.

## Writing a pick

```ts
session.modelOverride = pick === resolveRunModel(config, { agent, session: withoutOverride }).model
  ? undefined
  : pick;
```

The override is cleared only when the pick equals **what would run without it**. The old rule
compared against `config.llm.defaultModel`, so picking the global default cleared the override and
handed the chat to the agent's pin -- a model the user never chose and no screen displayed. That
is the bug this document opens with, and it is duplicated verbatim in three places
(`src/index.ts:950`, `src/channels/telegram/session-handlers.ts:202`,
`src/channels/matrix/session-handlers.ts:460`).


A pick is refused, never stored, when the model is unknown or not `ready` -- and since the picker
only offers `ready` models, a refusal here means the state changed between the two, not a UI that
let you choose the impossible.

## A pick applies to the run that is going

The chain is resolved once, when a run starts, and again at every turn boundary from the pins on
the session the run holds. The owner's pick is a setting, not a command queued for the next run: it
landed on the session object, so a run in flight can read it -- and until 2026-11-17 it did not.
A sub-agent an hour into its work kept calling the model it started on, and the only way to make a
pick apply was to kill it, which throws its history away (owner, 2026-11-17).

The switch is driven by a fingerprint of the three things the owner controls -- the siphon pin, the
model pick, the effort rung -- and never by re-resolving on every turn:

- **an unchanged fingerprint is left alone.** A run that re-resolved anyway would undo the model a
  fallback adopted on a spent bar, which is a decision the run already made and the picker never
  expressed.
- **a moved one re-resolves, and the run adopts it**: the prompt is rebuilt (it names the view's
  model), the tool block and `lastFixedTokens` are re-measured, the live run node moves
  (`setModel`), and `agent:model:changed` is emitted with `reason: "owner"` -- the same event a
  fallback emits, so the header, the status page and a roster row follow it without knowing which
  kind of change it was.
- **the models the run already walked are cleared** from its attempted set: a wall recorded against
  the previous model must not steer a pick that has never been tried.
- **a pick that no longer resolves does not end the run.** It is logged, and the model already
  answering keeps answering.

Siphon still outranks a pick, and it is read from the *root* at every run: a pick made on a
sub-agent's thread mid-run is adopted by that run, and the next run re-reads the root's pin.

## What a surface may claim

Any screen that names the model of a chat renders `resolveRunModel(...)`, and says the source
when it is not `session`:

- `claude-sonnet-5` -- the chat's own pick.
- `claude-sonnet-5 · from the agent config` -- source `agent` or `agent-file`: the chat inherits a
  pin that lives on the server, not a choice made here. The app says "the agent config" rather than
  naming the entry, because `source` is all the frame carries; naming `orchestrator` would be a
  guess on a sub-agent thread.
- `claude-sonnet-5 · global default` -- source `global`.

`model.result` carries `source` for this (`MyClawAppModelState`), absent on an older server, in
which case the row says the model alone -- what it always did.

No surface may compute `session.modelOverride ?? config.llm.defaultModel`. That expression is the
bug; it appears seven times today.

## Availability: offered is not runnable

A model can resolve perfectly and fail on every run. Three causes, one computed answer:

```ts
type Availability =
  | { state: "ready" }
  /** Declared in config.llm.models, absent from the provider's live list. */
  | { state: "stale"; provider: string }
  /** The provider needs an env key that is not set. */
  | { state: "no-key"; provider: string; env: string }
  /** claude-sdk / codex: the subscription is not authenticated. */
  | { state: "no-auth"; provider: string };
```

**A model that is not `ready` is not offered.** The picker lists what can run, and nothing else --
no greyed rows, no "removed" badges. The reason is then invisible by construction, which is why
the run notice below is not optional: it becomes the only explanation of a model that vanished.

Everything here is hot. The verdict is computed on every read from the live config -- which the
watcher mutates in place -- so a provider gained, a key added or a model declared applies to the
next message with no restart. Three seams needed care, and each has a test:

- the world is installed **before** the first picker projection, or a menu built while the default
  permissive world was still in place keeps offering unavailable models until something happens to
  re-project it (and with `discover` off, nothing does);
- the auth sample lands asynchronously, after the projection a refresh triggers, so a change in it
  re-projects the picker itself -- otherwise a token that expired between two refreshes stays on
  the menu for six hours;
- a token rotated in `.env` **alone** never reaches the sample: `readConfigFromDisk` force-refreshes
  `process.env`, then the watcher returns early because no config section changed, emitting nothing.
  The claude env token is therefore read live (`claudeTokenInEnv`), so runs and availability agree
  the instant it appears. The stored-file half stays sampled; every writer of that file goes through
  `onAuthChanged`.

Availability is derived, never stored in config, and it is derived from **the catalog's last known
good set plus the auth state** -- not from a probe at picker time. The distinction that makes this
safe, and that the code does not draw today:

| The provider... | Then |
|---|---|
| answered, and did not list the model | `stale` -- hide it |
| answered, and listed it | `ready` (subject to key/auth) |
| **did not answer** (down, timeout) | keep its last known models, hide nothing |

A discovery failure is not evidence that a model disappeared. `ModelCatalog` already keeps the
last known set and persists it (`src/llm/catalog.ts:205-217`) precisely so an outage does not
rewrite the menu; availability must inherit that resilience rather than re-introduce a live probe
on the read path.

Two consequences to accept knowingly:

- On the current box the picker loses **2 models of 436**: the two `mimo` entries that
  `config.llm.models` still declares on `litellm`, which the gateway answered without listing.
  Everything else -- 9 litellm, 405 openrouter, 13 claude-sdk, 7 chatgpt -- is keyed, authenticated
  and listed. Measured, not predicted.
- If the Claude subscription token expires, all 13 `claude-sdk` models go `no-auth` -- **including
  `claude-sonnet-5`, which is the global default**. There is nothing below the global default to
  fall back to, so that case is a loud run failure naming the provider and the auth, never another
  silent substitution.

Each state is a real case on the current box, not a hypothetical:

- **stale** -- `config.llm.models` declares `mimo-v2.5-pro` on `litellm`; the gateway dropped it
  and answers `403 litellm.PermissionDeniedError: Model is blocked`. `mergeModels`
  (`src/llm/catalog.ts:30`) keeps config entries ahead of discovery, so a declared model survives
  its own removal forever and stays offered in the picker.
- **no-key** -- a provider that names an `apiKeyEnv` and does not have it: `openrouter` discovers
  405 models over a public endpoint, so the menu offers them whether or not the key exists, and the
  first message is where you learn it does not.

  A correction to an earlier draft of this document, which claimed those 405 were dead on the
  deployed box: they are not. `EnvironmentFile=/etc/my-claw/.env` does omit `OPENROUTER_API_KEY`,
  but `loadEnv` (`src/core/config.ts:901`) reads `$MY_CLAW_DIR/.env` on its own at boot, and that
  file has it. The systemd unit is not the whole environment, and reading only it produced a
  measurement that was wrong by 405 models.
- **no-auth** -- the app's provider snapshot sets `keyPresent: provider.apiKeyEnv ? ... : false`
  (`src/index.ts:1084`), so the two subscription providers are permanently reported as having no
  key while `claudeTokenStatus()` and `codexIsLoggedIn()` know the truth.

## An id must carry its provider

A reference can now name its provider outright (`opencode_go/mimo-v2.5`), which is what the
catalogue writes for every discovered model: see docs/model-identity.md for the grammar and the
three resolution rules. The paragraph below is about the remaining hole, a bare id nobody declares.

`resolveFromMerged` takes `model?.provider ?? merged.defaultProvider` (`src/llm/resolver.ts:103`).
So an id **absent from the merged model list** is sent to the default provider -- and to that
provider's backend. Measured, with the catalog cold:

```
gpt-5.6-sol            -> provider anthropic, backend claude-sdk
xiaomi/mimo-v2.5-pro   -> provider anthropic, backend claude-sdk
```

A ChatGPT id handed to the Claude SDK. The catalog cache
(`~/.my-claw/model-catalog.json`, loaded synchronously in the constructor) usually hides this, so
the window is a first boot, an unreadable cache, or any id the catalog does not carry. A silent
misroute across vendors is not an acceptable failure mode: an unknown id must be **refused**, with
the provider named, exactly like an unknown provider already is.

The self-heal in `src/agent/dispatcher.ts:92` covers only `session.modelOverride`. An agent pin, a
tag target and a cron job's model have no equivalent -- today's incident was an agent pin, and it
failed on every message for two days.

## Ordered route failures fall back, and say so in chat and the journal

A route candidate is retried only for provider or transport failures: rate limits, quota/capacity,
5xx responses, network errors, timeouts, circuit-open errors and model/endpoint availability
errors. Authentication failures are rerouted when the error identifies credentials or permission
for that candidate. Invalid requests, policy refusals, user aborts, tool failures and a stream that
already emitted assistant reasoning/text/tool activity are final for the current run. We never
replay an executed tool.

When a candidate fails before output starts, the dispatcher advances in route order. A transition
writes a structured warning to the server journal and posts a short `[fallback]` notice in the chat.
The requested identity stays `tag:<name>`; only the effective model changes. If the route is
exhausted, `fallbackToGlobalDefault: true` permits exactly one final global-default attempt.

## A dead pin falls back, and says so once per run

Any source of the chain that names an unavailable model is skipped, and resolution continues down
to the global default. The config is never rewritten: the file keeps what its owner wrote.

A missing `tag:<name>` is different from an unavailable model. It resolves through `tag:Default`
before availability is checked. The stale reference is retained, and the concrete default model is
what is judged and sent to the provider. This applies to session picks, agent pins, agent files and
cron models.

The fallback is announced **once per agent run**, not once per LLM request -- a run is dozens of
requests, and a warning on each would be noise that trains you to ignore it. Concretely:

- the run's model is resolved once, at `agent:run:start` (`src/hooks/types.ts:45`), which already
  carries the `messageId` that keys the run;
- if resolution had to skip a source, one notice is emitted for that run and one `warn` is logged;
- `agent:turn:start` (per iteration) emits nothing;
- a sub-agent is its own run: its own pin degrading warns once, attributed to that agent, not to
  the orchestrator.

The notice names the four things needed to fix it without reading logs:

> `mimo-v2.5-pro` is not available (litellm no longer lists it) · pinned in
> `config.agents.orchestrator.llm.defaultModel` · running `claude-sonnet-5` (global default)

Delivery: `OutgoingMessage.notice` on telegram and matrix (`src/channels/types.ts:60`, already used
for out-of-band statements). The app has no equivalent, so `chat.message` gains `notice?: boolean`
and the app renders it as a statement of the system rather than a reply from the agent -- a warning
that looks like the assistant talking is a warning that gets read as content.

## A utility call borrows, and borrows deliberately

Compaction, memory consolidation and the browser sub-agent need a single completion, so they need a
model with an HTTP transport. Every backend has one except `claude-sdk`, which is a subprocess
owning its own session: there is no request to send. Only that one has to borrow, and
`src/llm/utility-model.ts` decides from whom.

1. **The native twin** -- the same wire id under a provider of type `anthropic`. Same model, same
   subscription: an SDK Opus session is summarized by Opus. The `opus` and `sonnet` aliases are
   resolved server-side and listed by no `/v1/models`, so they have no twin and fall through
   instead of being guessed at.
2. **The default's twin** -- what an alias pin inherits, since the default is normally versioned.
3. **The default model** -- the one model the owner picked on purpose.
4. **Declaration order** -- what is left when none of the above applies.

Every candidate goes through `availabilityOf` first, so a `stale` entry is skipped rather than
called. Declaration order used to be the entire policy, and on this box it selected
`Qwen3.6-35B-A3B-uncensored`: first in `config.llm.models`, dropped by the gateway months earlier,
hidden from every picker for exactly that reason, and still the model every SDK-session compaction
resolved to. The failure surfaced as "compaction does nothing", never as "that model is gone".

## Verification

All eight hold; where a test pins behaviour that was already correct rather than catching a
regression, it says so in its own comment.

1. `grep -rn 'modelOverride ?? .*defaultModel' src/` returns nothing -- and does not come back:
   the grep is itself a test (`tests/llm-run-model.test.ts`, "the shortcut that caused the
   incident exists nowhere in src"), because a convention nobody can run is a convention that
   erodes. `src/llm/chat-model.ts` is the single exception, where the fallback is the documented
   last resort.
2. One test asserts the incident: global default `A`, agent pin `B`, user picks `A` in the chat ->
   the run uses `A`, and the picker says `A`. It must fail on today's code.
3. One test per backend (`claude-sdk`, `codex`, openai) asserting that the engine follows the
   resolved model and not the default provider.
4. One test asserting an unknown id is refused instead of being routed to `defaultProvider`.
5. One test per availability state; one asserting a non-`ready` model is absent from the picker;
   one asserting a provider that **failed to answer** keeps its models listed.
6. One test asserting the fallback notice is emitted once for a run of several iterations, and
   that `agent:turn:start` adds none.
7. One test asserting an unavailable **global default** fails the run loudly instead of
   substituting anything.
8. `/status`, `/model`, the app's model row and the agent page all read the same function: one
   test renders each and compares against `resolveRunModel`.
