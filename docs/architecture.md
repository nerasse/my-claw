# Architecture - my-claw

## Implementation Status

| Component | Status |
|---|---|
| my-claw-app channel | Complete — see `docs/my-claw-app-channel.md` |
| Router + auth | Complete |
| Sessions (memory + disk) | Complete |
| Agent bridge | Complete — tool call loop, configurable iteration budgets (90/50), grace call summary, typed session messages |
| LLM provider | Complete — sync + streaming |
| Tools (8 base + voice, browser, skill, subagent, search, cron) | Complete: bash, read, write, apply_patch, fetch, search, ls, memory + audio, delegate_browser_task, spawn, send, agents, skills, web_search, cron |
| System prompt builder | Complete (8-layer: hardcoded core + 3 workspace files + 4 dynamic) |
| Nested AGENTS.md | Complete — lazy per-tool discovery: the AGENTS.md chain from the git root down to a touched subtree is appended to the tool result (file tools via `path`, bash via `workdir`), scanned + byte-capped + deduped per run — see `docs/nested-agents.md` |
| Context pruning + auto-compaction | Complete — prompt-side stubbing of tool results older than 5 assistant turns (session file untouched), auto LLM compaction on a dynamic threshold checked at run start, mid-run and on provider overflow, with a 20k verbatim tail and a speculative pre-threshold summary — see `docs/context-pruning.md` and `docs/compaction.md` |
| `/compact` | Complete — one shared command over two engines (SDK session vs local summarizer), the session is held for the whole operation so no run can race it, `/stop` reaches it, the app shows it running — see `docs/compaction.md` |
| Sub-agents | Complete — persistent sessions, FIFO queueing, 5 tools, 2 types |
| Skills system | Complete — hybrid 3-tier (built-in/custom/workspace), progressive disclosure, multi-file, scripts |
| Cron / Scheduling | Complete — interval/cron/one-shot, at-most-once, tool-restricted cron agent type, [SILENT] delivery suppression, manual JSON editing + chat creation |
| Hooks / Event System | Complete — 96 hooks (84 void + 7 gate + 5 waterfall), instrumented across app/message/agent/tool/session/memory/skill/subagent/cron/stream/channel lifecycles |
| Run control (`/stop`) | Complete — aborts the session run + all sub-agents via one shared AbortSignal, abortable LLM/bash/fetch/web_search, live run tree in `/status` — see `docs/stop.md` |
| Mid-run injection (steering) | Complete — a message arriving during an active run is injected at the next iteration boundary (text + media), answered in its own threaded bubble, with correct reactions; per-session mailbox, cap + reroute fallback — see `docs/injection.md` |
| Active Memory | Complete — SQLite store (no cap), hybrid FTS5 + optional embeddings (local transformers.js / OpenAI-compatible http), dedup, background consolidation, soft-delete + 365d purge, MEMORY.md view — see `docs/memory.md` |
| Blacklist system | Complete — approval is purely blacklist-driven (empty by default = full autonomy); listed tools require an interactive accept/deny, everything else runs unconfirmed |
| Voice / Multimedia | Complete — STT auto (Groq + faster-whisper), TTS manual (Gemini or Edge TTS + Piper), voice mode runtime, echo transcript, image vision (ffmpeg resize + base64), video frames (ffmpeg 1 frame/3s, max 20) |
| Full wiring (index.ts) | Complete — config -> skills -> tools -> sessions -> agent -> router -> adapter |
| Event-loop watchdog | Complete — one unref'd timer measures its own lateness; a synchronous block is named in the log right after it ends (2026-11-30: six silent minutes on a pasted message) |

## Channel Structure

- `src/index.ts` wires the channel adapter into the router/session stack
- `src/channels/my-claw-app/adapter.ts` — WSS server for the my-claw client apps (device auth, media, tool cards) -- docs/my-claw-app-channel.md
- The channel folder contains split modules: `sessions.ts`, `files.ts`, `stream.ts`, `commands.ts`, `devices.ts`, `pairing.ts`
- The chat-platform channels (Telegram, Matrix) were removed: the app/web surface is the only one.

## Decisions

### Responsiveness

The process has one thread, so anything synchronous is the whole instance: while it runs, the app
serves nothing, cron does not tick, sub-agents make no progress, and systemd still reports the unit
active. Two rules follow, and both come from the same afternoon (2026-11-30, a 67 KB paste froze
my-claw for six minutes):

- **Nothing unbounded touches user text on the hot path.** A recall query is capped to a few
  kilobytes and a few dozen terms, and FTS ranking happens inside the virtual table
  (`docs/memory.md`, "What a recall query is allowed to cost").
- **A stall is at least visible.** `src/core/event-loop.ts` beats once a second and reports the
  lateness of the first beat after a block, because a timer cannot fire while the loop is held and
  therefore knows exactly how long it was gone. It logs `event loop blocked` with the measured
  milliseconds; it never restarts anything by itself.

The full audit of 2026-11-30 (two read-only passes over `src/`) found and fixed, in the same class:

- **Streaming answers.** The live strip of `MEDIA:` refs re-read the whole segment on every token;
  a 100 KB answer cost ~55 s of accumulated main-thread CPU (measured). `StreamingMediaStrip`
  (`utils/media.ts`) decides each line once and holds back only a tail that could still grow into
  a ref: the same answer now strips in ~30 ms, and the machine's decisions are pinned equal to the
  one-shot strip by tests.
- **Tool inputs.** `apply_patch`'s ambiguity report copied the file prefix once per occurrence
  (minutes on a short anchor in a minified file); `read` decoded a file of any size before its cap
  applied (now refused above 64 MB, window it with bash); `bash` accumulated unbounded output in
  memory before truncating (capped per stream at 4 MB, the job file still receives everything);
  `ls` capped at 5000 entries.
- **Backreference regexes.** `fetch`'s HTML conversion and `promptEchoIn`'s fence stripping each
  carried `\1`-shaped pairs: an input of unclosed openers made the engine re-scan to the end of
  the text once per opening. Both now pair opener and closer in one linear scan, and the fetch
  cache stores the converted text so a windowed re-read never re-converts.
- **Embedding inputs.** Every model embeds a few hundred tokens; a pasted message was tokenized
  whole (tens of thousands of tokens of synchronous CPU on the local backend). `embed()` reads at
  most 4 KB and the local pipeline truncates explicitly.

Known costs left, measured or reasoned, none freeze-class under default config:

- A session with **no compaction boundary** falls back to parsing its whole log at run start
  (1.1 s on the 127 MB measurement). Auto-compaction is what bounds it; a config with compaction
  off carries the cost by design.
- The tool loop re-projects the prompt for the mid-run gate (~10-30 ms per iteration on a large
  context) and `trimToContextWindow`'s drop search is quadratic while a run sits over its window.
- The stats pages aggregate synchronously over `api_calls` and `tool_calls` (measured 380-740 ms
  per open at 235k rows). A worker or a rollup is the fix if the tables keep growing.
- Local ONNX embeddings run their session on the main thread (the binding is synchronous). The
  input cap bounds a single call; a worker is the structural fix if the local backend becomes the
  default.

### Channels

- my-claw-app: WSS server, paired devices, app + web client -- the only channel
- Startup toggle: `channels.<name>.enabled: false`

### Scope & permissions

- Full access on the VM (filesystem, shell, network, everything)
- Blacklist system for sensitive actions:
  - Commands/tools on the blacklist require explicit accept (interactive accept/deny button in the channel)
  - No accept -> automatically denied (not executed)
  - Everything NOT on the blacklist runs without confirmation
  - Blacklist empty by default (everything passes), populated over time
  - Planned for: email sending, sensitive skills, etc.

### Sessions & isolation

- One session per conversation thread (devices sharing an owner share the thread list)
- One file per actual session
- Sessions persist across restarts
- Sessions stored in `~/.my-claw/sessions/`

### Auth & access

- Agent only responds to authorized users, no exceptions
- Forwarded messages from an authorized user are processed normally
- Global whitelist (an authorized user has access everywhere)

### Voice / Multimedia

- **STT auto**: inbound audio transcribed automatically before agent processing
  - Cloud: Groq API (whisper-large-v3), requires GROQ_API_KEY
  - Local: faster-whisper server on :8000 (matches the my-claw-whisper systemd unit; override via `FASTER_WHISPER_ENDPOINT`)
  - No fallback — error explicit if chosen mode fails
  - Echo transcript sent as visible message: `📝 "transcription"`
- **TTS manual**: agent calls the `audio` tool (`speak`) only when user asks for audio
  - Cloud: `voice.tts.provider`, Edge TTS (fr-FR-RemyMultilingualNeural, default) or Gemini TTS
    (long text in pieces, dialogue of up to four voices, MP3 via ffmpeg) -- docs/config.md "Gemini TTS"
  - Local: Piper (fr_FR-siwis-medium)
  - No automatic TTS post-response
  - Written answer streamed before generation; a short spoken summary by default, full reading only on request.
  - Edge generation has no total deadline but a stall watch: killed once the output file has not grown
    for 20s (a 4 950-character reading took 83.6s, measured 2026-10-04). Binary discovery probes have 5s
    each. A stall, a probe timeout or the existing run `__signal` kills the subprocess with SIGKILL;
    partial files are removed before failure returns.
    Errors never echo Edge command arguments or the spoken text. No automatic retries or engine fallback.
  - Piper keeps its 30s deadline and now honours the same run signal (CLI and HTTP).
  - Uses the existing commentary stream and cancellation plumbing, not a background job or new tool API.
- **Images (vision)**: inbound images converted to base64 and sent via `image_url` in content array
  - ffmpeg resize if > 2MB (scale to max 2000px)
  - Only sent when `llm.vision: true` in config
  - Session store keeps text representation only (not base64 blob)
- **Video**: inbound videos converted to image frames before processing
  - ffmpeg extracts 1 frame every 3 seconds, max 20 frames
  - Frames become `image` attachments, processed by the image pipeline
  - Original video attachments removed after extraction
  - Text note `[Video]: "filename" (N frames extracted)` added to message
- **Voice mode**: runtime switchable without reboot
  - `audio(action="mode", mode="cloud", feature="all")`
  - Priority: per-call > feature-level > global > auto-detect
- Config: `voice.mode`, `voice.stt.mode`, `voice.tts.mode`, `voice.tts.voice`, `llm.vision`
- See `docs/config.md` for full LLM configuration reference

### Storage

```
~/.my-claw/
├── config.json              # global config (providers, models, whitelist, blacklist, voice, etc.)
├── workspace/               # agent's working directory (filesystem tools resolve here)
│   ├── SOUL.md              # system prompt files (seeded from docs/prompt/ on first boot)
│   ├── AGENTS.md
│   ├── USER.md
│   ├── MEMORY.md            # human-readable memory view (source of truth is memory.db)
│   └── skills/              # workspace-tier (agent-generated) skills
├── skills/                  # custom (user-managed) skills; built-in live under skills/.builtin/
├── cron/
│   ├── jobs.json            # scheduled jobs (atomic writes)
│   └── output/<jobId>/<timestamp>.md   # per-run execution history
├── sessions/
│   ├── my-claw-app/
│   │   └── thread/
│   │       └── <owner>/     # devices sharing an owner share these threads
│   │           └── <thread_id>.json
│   └── subagent/            # persistent sub-agent sessions
│       └── <name>-<hex4>.json
├── sessions-archive/        # transcripts a sub-agent reset put aside
├── files/                   # my-claw-app uploads: <owner>/<thread_id>/<id>.<ext>
├── analytics.db             # SQLite — per-API-call token usage (WAL mode)
├── approvals.db             # SQLite — every tool-approval outcome, incl. the automatic ones (WAL mode)
├── memory.db                # SQLite — long-term memory: entries + FTS5 (WAL mode)
├── tmp/                     # transient media/temp files (cleaned on boot)
└── logs/
```

Hooks are an in-process event bus (`src/hooks/`), not persisted to disk.

- Runtime logs are split by scope: `orchestrator`, `my-claw-app`
- Every command is recorded (`command received`, with the resolved `sessionId`, plus
  `command not recognized`), because a session whose history changed could not otherwise be tied to
  the command that changed it.
- Command arguments are masked by `src/channels/command-log.ts` before they are logged or emitted
  on the `command:received` hook. `/claude set-token <token>` carries a live credential and used to
  be written to disk in clear.

- Config format: JSON (jq-compatible)

### pi-mono integration

- SDK direct import as primary method (same process)
- RPC or subprocess when needed (isolation, crash recovery)

### LLM

- Standard API: OpenAI-compatible (universal format)
- **Multi-provider**: unlimited OpenAI-compatible providers via `config.llm.providers`
- Any provider works: Fireworks, Groq, OpenRouter, Anthropic (via OpenRouter), Together, Ollama, vLLM, LM Studio, or any custom endpoint
- Current default: Fireworks AI (FirePass, Kimi K2.6 Turbo)
- Model configurable per session/agent — `/model` command switches provider at runtime
- Auth: API key per provider via env vars (`apiKeyEnv` in provider config), with global fallback
- Custom headers per provider supported
- Backward-compatible: legacy `{baseUrl, model}` configs auto-migrate on boot
- **Retry**: 3 attempts, one policy for the three transports (`llm/retry.ts`). Retryable is
  `408, 429, 500, 502, 503, 504, 520-524, 529` -- the Cloudflare 52x because half the providers sit
  behind one, and 529 because Anthropic's overloaded is a queue, not a fault. Backoff is
  exponential, jittered (an outage releases every caller at once, and a bare doubling brings them
  all back at the same instant), and capped at 30 s **after** the jitter. A `Retry-After` the server
  sent wins, capped the same way so a header of an hour cannot park a run for an hour. The wait
  itself is abortable: see `docs/stop.md`
- **Timeout**: 120s non-streaming, 300s streaming (AbortController)
- **Safe parsing**: malformed JSON in SSE chunks or tool args logged + skipped, never crashes
- Error responses read and included in thrown error messages
- **Context window**: auto-trims old messages before each LLM call when `limit.context` is set (4 chars/token heuristic, 15% safety margin, respects tool-call/result pairs)
- **Usage tracking**: captures `prompt_tokens`/`completion_tokens` from every API response (including streaming via `stream_options.include_usage`), accumulates per session in `tokenUsage`, persisted to disk, shown in `/status`
- **Approvals DB**: SQLite at `~/.my-claw/approvals.db` — one row per approval outcome (grant kind, tool, arguments, how long it took, whether it was asked at all). WAL mode, 0600. Read from the app under Settings > Tool approvals
- **Analytics DB**: SQLite at `~/.my-claw/analytics.db` — one row per API call with session, model, tokens, duration, caller type. WAL mode. Queryable via `sqlite3` or any SQL tool

### Sub-agents

- 2 types: **general** (full tools) and **research** (read-only: read, search, ls, fetch)
- Mode `run` = one-shot (no concurrency cap, depth 2), mode `session` = persistent on disk
- Persistent sessions stored in `~/.my-claw/sessions/subagent/${name}-${hex4}.json`
- 3 tools: `spawn`, `send`, `agents` (list, kill, reset)
- FIFO queueing: concurrent `send` to same sub-agent queues instead of rejecting
- Configurable LLM per type via `config.agents.<agent>.llm.defaultModel` (`docs/agent-model.md`)
- Optional `workspaceDir` per sub-agent for filesystem isolation

### Skills

- Hybrid 3-tier: **built-in** (repo, versioned, auto-sync), **custom** (user-managed), **workspace** (agent-generated)
- Format: `SKILL.md` with YAML frontmatter (agentskills.io standard)
- Progressive disclosure: only index (name + description) in system prompt; full content loaded on-demand via `skills`
- Multi-file skills: `references/`, `examples/`, `scripts/` subdirectories supported
- Script execution: `${SKILL_DIR}` placeholder substituted with absolute skill directory path in what `skills` reads
- 1 tool: `skills`; read is the default action, the catalog is the prompt's layer 5
  - the orchestrator's writes: `create`, `update`, `delete`, `reload`; every other agent gets it read-only
  - Auto-reload: registry refreshes automatically after create/update/delete
  - User command: `/reload-skills` forces rescan from disk
- Shared globally: main agent and all sub-agents see the same skills regardless of `workspaceDir`
- Resolution priority: workspace > custom > built-in
- Auto-update: SHA256 hash comparison at boot, manifest.json tracking
- Built-in skills read-only for agent

### Invocation

- DM: responds to every message from an authorized user
- Group: responds to every message from an authorized user (no mention required)
- Forwarded messages from an authorized user: processed normally

### System prompt

- Hybrid architecture: hardcoded core + workspace files + dynamic content
- Inspired by Hermes Agent (safety/tool-use) + OpenClaw (two-zone cache concept, simplified)
- Ultra-minimal hardcoded base (~15 lines) — models are smart enough
- Rich tool/skill descriptions do the heavy lifting

#### Prompt build order

| # | Layer | Source | Content |
|---|---|---|---|
| 0 | Core directives | **Hardcoded** (incassable) | Tool-use enforcement, safety, verification, skill reload, memory rules |
| 1 | Identity | SOUL.md (workspace) | Personality, tone, style |
| 2 | Directives | AGENTS.md (workspace) | Workspace rules, red lines |
| 3 | User context | USER.md (workspace) | User profile |
| 4 | Skills | Dynamic | Available skills index + `skills(name)` injonction |
| 5 | Platform hints | Dynamic | App rendering + media conventions |
| 6 | Runtime | Dynamic | Date, model, channel, session ID |

Long-term memory is no longer a prompt layer. Relevant entries are recalled per turn and injected into the user message (see `docs/memory.md`).

Layer 2 is only the **workspace-root** AGENTS.md. AGENTS.md files in subtrees the run
touches are surfaced lazily, appended to the relevant tool result rather than preloaded
here (see `docs/nested-agents.md`).

Layers 1-3 are re-read per run and cached on mtime only, with no time-based staleness
window: editing a workspace prompt file applies from the very next message. This holds on
both engines -- the Claude Agent SDK receives the freshly built prompt in its `initialize`
request on every run, and a changed prompt takes effect even when resuming an existing SDK
session.

#### Untrusted content

- All workspace files are normalised before injection, plus every nested AGENTS.md discovered
  in a subtree (untrusted external content) -- see `docs/nested-agents.md`
- Normalisation strips invisible characters only, so the model reads what a human sees. The
  pattern denylist that used to sit here was removed after measurement -- it is not a security
  boundary and no longer pretends to be. See `docs/untrusted-content.md`

#### SYSTEM.md

- Reference document (not injected into prompt)
- Documents hardcoded rules for user reference
- Auto-seeded from `docs/prompt/SYSTEM.md` template
