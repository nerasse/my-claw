# Browser

## Architecture

The app runs under **Bun**, but Playwright's `connectOverCDP` **hangs under Bun**
(proven: works under Node, hangs under Bun even though the CDP HTTP/WebSocket endpoint
is healthy). So all Playwright lives in a separate **Node sidecar** process; the Bun app
drives it over loopback HTTP. Playwright `Page`/`Context` objects never cross the process
boundary — they are referenced by opaque string ids. Screenshots are written to `/tmp`
(shared FS) and only the path is returned.

```
User → Main Agent → delegate_browser_task → SubAgentRunner → browser agent (AgentBridge) → BrowserClient ──HTTP──> Node sidecar → Playwright → Chromium (Xvfb :99)
        (Bun)                                                  session subagent/run-<uuid>         (Bun)        :9223      (Node)                       :9222
                                                                                                                                                          ↓
                                                                                                                                                   noVNC :6080 (human view)
```

## The browser is a sub-agent

Since 0.7 a browsing task is a run of the `browser` agent through the same runner and loop as
`spawn`: a private one-shot session of the caller (`subagent/run-<uuid>`, type `browser`), announced
with the delegate's own tool call id so the card in the parent thread is a door, streamed to its own
thread (tokens, tool cards, reasoning), steerable mid-run, and kept: the owner opens it, reads what
the agent did, messages it to carry on in the same browser, kills or resets it from the roster.
Compaction, the iteration budget and the summary forced at the end of it are the bridge's.

Before that it was a private loop (`src/agent/subagents/browser.ts`, 490 lines) with its own tool
registry, its own messages array and no session: nothing to open, nothing to replay, no streaming,
no steering. `docs/file-agents.md` had deferred folding it into the runner ("a separate decision");
the owner took it when the card's UX fell short of every other sub-agent's.

What the door (`src/tools/browser/delegate.ts`) still does around the run:

- frames the task: `Task: … / Start URL: … / ## Open browser tabs …`, the tab list read from the
  sidecar so the reuse rule has something to work with;
- runs the agent as `spawn` would (`SubAgentRunner.spawn`, mode `run`, visibility `private`);
- reads back what the run recorded for it (`src/tools/browser/session.ts`): `browser_done` records
  the summary and `needs_human`; a tool whose failure has an infrastructure signature records it and
  tells the model to stop. A run with no recorded `browser_done` is reported as a failure carrying
  its last words, never as a completed task;
- returns the screenshots the run's tools produced as the tool result's attachments, so they reach
  the person through the caller's reply as they always did (`SubAgentRunner.spawn` now returns them
  for every sub-agent, and `spawn` passes them on too).

What the runner does for a `browser`-typed run, whoever started it (the door or a `send`): nothing
waits. `BrowserSession.beginRun` gives the run an empty set of windows, the run takes the windows it
uses, and `BrowserSession.endRun` in the `finally` gives them back however the run ended. Any number
of runs drive the one Chromium at once, each in windows of its own: `docs/browser-windows.md`.

`spawn` still does not offer `browser` (`AgentRegistry.list`): a spawn of it would skip the framing,
the windows and the handoff. The delegate is the door; `agents list`, `/agents`, the roster and the
app see the runs it creates like any other one-shot.

## Layers

| Layer | Files | Role |
|---|---|---|
| Sidecar | `sidecar/` (Node) | Owns Playwright. `browser.mjs`: CDP connection, page registry by CDP target id, the browser CDP session for windows, dialog + download + file chooser policy. `snapshot.mjs`: ref stamping, cross-frame resolution, label overlay. `handlers.mjs`: one function per operation. `server.mjs`: HTTP routing only |
| Client | `src/browser/client.ts` (Bun) | Thin, stateless HTTP client to the sidecar, one for every run; pages addressed by CDP target id, windows by CDP window id, per-endpoint timeouts; `reconfigure()` at each run start follows the live config |
| Tools | `src/tools/browser/` | `windows` (which run holds which window, each run's page in it, the handoff hold), `state` (the `window` parameter, URL guard, the run's workspace), `navigation` (pages, windows, tabs), `inspect` (find/network/response), `actions` (things done to the page), `lowlevel` (eval/CDP/dialog/download/pdf), `session` (the one browser, run start and end, the outcome, `browser_done`), `register` (the toolbox into the registry), `delegate` (`delegate_browser_task`, the door every other agent sees) |
| Agent | `src/agents/builtin/browser.md` | The browser agent: `base: browser`, prompt and rules, `maxIterations: 60`. Runs through `src/subagents/runner.ts` and `src/agent/bridge.ts` like every sub-agent |

## Tools

| Tool | Purpose |
|---|---|
| `browser_navigate(url)` | Open URL, return snapshot with refs |
| `browser_reload()` | Reload the current page in place, return a fresh snapshot |
| `browser_text()` | The visible text of the page and its iframes (what the a11y tree does not carry), whole |
| `browser_read_output(path, offset?)` | The rest of one of the run's own results that was too long for the live message, part by part |
| `browser_fetch(url, method?, headers?, body?)` | Issue a request **from the page** (same origin, session cookies) and read the body |
| `browser_snapshot()` | Accessibility tree with `[__ref=N]` |
| `browser_click(ref)` | Click element by ref |
| `browser_type(ref, text)` | Fill field by ref |
| `browser_select_option(ref, value)` | Pick a value in a native `<select>` **or** a custom combobox (options have no clickable ref of their own) |
| `browser_upload_file(path, ref?)` | Upload a local file through the native OS dialog. `ref` optional: a file input is usually hidden, so it is located in the page |
| `browser_press_key(key, ref?)` | Enter/Tab/Escape/Arrow... — often the only way to drive a custom dropdown |
| `browser_scroll(direction?, amount?, ref?)` | Scroll the page or bring an element into view (needed for `(offscreen)` refs) |
| `browser_hover(ref)` | Hover — menus that open on hover, tooltips |
| `browser_drag(from_ref, to_ref)` | Drag and drop (sliders, reorderable lists, drop zones) |
| `browser_click_at(x, y)` | Click by position, as **fractions** of the viewport. Reaches anything with no ref: canvas, WebGL, maps |
| `browser_wait_for(text?, ref?, timeout_ms?)` | Wait for text/ref/delay instead of re-snapshotting in a loop |
| `browser_act(steps, stop_on_error?)` | Run a sequence of actions in ONE call, one snapshot at the end. Stops at the first failing step, which the report names. Includes a `download` step: it saves what the step before it triggered |
| `browser_handle_dialog(accept, prompt_text?)` | Decide the answer to the NEXT native dialog (one-shot; auto-accept otherwise) |
| `browser_download(filename?, dir?, id?, overwrite?, timeout_ms?)` | Save a file the page downloaded: secured the moment Chromium starts it, so the tab may be gone. Renames (`filename`), files into a subdirectory (`dir`), reports the real type and size |
| `browser_downloads()` | The files this window downloaded: id, the page's name, state, size, real type, where each went |
| `browser_file_list(dir?)` | What is in the download directory, with sizes and types |
| `browser_file_stat(path)` | Whether one downloaded file exists, plus its size and type |
| `browser_file_move(from, to, overwrite?)` | Rename or move a downloaded file, inside the download directory |
| `browser_file_remove(path, recursive?)` | Delete a file or a directory, inside the download directory |
| `browser_pdf(path?)` | Save the page as a PDF (headful-safe: goes through CDP `Page.printToPDF`) |
| `browser_eval(js)` | **Gated** by `allowEval`. JS in the page, statement body with `return` |
| `browser_cdp(method, params)` | **Gated** by `allowCdp` + allowlist. Raw CDP on the current page |
| `browser_screenshot(labels?)` | Screenshot. `labels=true` overlays red ref tags |
| `browser_list_windows()` | The windows with their tabs, and who is using each (yours, free, another task's) |
| `browser_new_window(url)` | Open a window, the caller's until its run ends. At most 8 opened by agents |
| `browser_close_window()` | Close a window and its tabs |
| `browser_focus_tab(tab)` | Switch to a tab of the window, by its number in it |
| `browser_close_tab(tab)` | Close a tab of the window, by its number in it |

Every tool but `browser_list_windows`, `browser_new_window`, `browser_read_output` and `browser_done` takes `window`, the
window to act in: the first one to name a free window takes it for the run (`docs/browser-windows.md`).
| `browser_done(summary, needs_human?)` | Record the outcome for the caller (summary, human takeover), then the agent answers with the summary |
| `delegate_browser_task(url, instructions, model?)` | Any other agent → a run of the browser agent. Screenshots auto-attached to response |

**Why `reload`, `text` and `fetch` are first-class.** A survey of the 132 browser runs up to
2026-09-20 found `browser_eval` was the single most-called tool (1103 calls, 114 of 132 runs) with
only a 3% error rate: the model was not flailing, it was doing three things the toolbox did not
offer — a `fetch` to the site's own API, `location.reload`, and reading `document.body.innerText`.
Those three are now tools of their own, so `eval` keeps its place as the top rung of the ladder.

**Scoping.** The `browser_*` tools are the `browser` tool base (`ToolRegistry.getForAgent("browser")`,
a closed set: its own tools plus `skills` (read-only), no MCP, no plugin) and every other base (`main`, `general`, `research`,
`cron`) is filtered of them: a driver outside a browser run would hold no window and be released by nothing.
`browser_eval` and `browser_cdp` are registered always and taken away per run through
`ResolvedAgent.deny` when `browser.allowEval` / `browser.allowCdp` are off, so a hot-reload toggles
them without a restart and a disabled tool is never advertised. Only the agent named `browser` may
declare `base: browser` in its file; another file claiming it falls back to `general` with a warning.
The tools read the calling run's workspace from `__workspaceDir` (uploads, downloads, PDFs), since
one registration serves every conversation.

This surface is being extended so the subagent can finish tasks that currently end in a human
handoff (uploads, custom comboboxes, elements without a ref). Spec, phases and security model:
**`docs/browser-autonomy.md`**.

## Human-in-the-Loop

**LLM-driven, no keyword scan.** The subagent decides itself when it is genuinely
blocked (real CAPTCHA / bot-check / 2FA-OTP it cannot solve) and calls
`browser_done(summary, needs_human=true)`. It does NOT stop at ordinary login/password
forms — it fills them in.

When `needs_human` is set, `delegate_browser_task` returns a message pointing the user to
the live browser (`config.browser.novncUrl`, default `http://localhost:6080`). The user
solves the blocker and replies "continue".

> Rationale (browser-use / BrowserAct / Skyvern): handoff is a structured signal decided by
> the agent, never a regex on page text. Keyword scanning false-positives on normal login
> pages.

## Fingerprint

A browser that is driven is not a browser nobody drives, and the difference is measurable. On
2026-09-20 the 10 human handoffs of the job-application workflow were replayed and every one was
a CAPTCHA or an OTP at **submission** -- never a field the agent could not fill. The toolbox was
not the problem, the browser was, in three ways that were confirmed by measurement rather than
assumed:

- **WebGL was dead.** The unit ran Chromium with `--disable-gpu`, so `canvas.getContext('webgl')`,
  `webgl2` and `experimental-webgl` all returned `null`. No consumer browser has no WebGL at all.
  Replaced by `--use-gl=angle --use-angle=swiftshader`: WebGL comes back (renderer
  `ANGLE (... SwiftShader driver)`), verified on a witness Chromium first and then on the live one.
- **Compositing on Xvfb.** The user unit and Compose use `--disable-gpu-compositing`. SwiftShader
  still draws WebGL content. Chromium's software compositor combines the layers, so a small
  repeating animation needn't go through an emulated GPU on every frame. This keeps the browser
  available for the next job, a pending form or a VNC takeover. It doesn't suspend tabs, limit
  JavaScript or guarantee low CPU on a busy page. A running browser picks up the flag the next
  time it starts. Finish any in-progress forms before deliberately restarting it.
  The browser E2E suite checks both WebGL versions in a screenshot (`tests-e2e/browser/basic.test.ts`).
- **The locale contradicted the timezone.** `navigator.languages` was `en-US,en` while the clock
  read `Europe/Paris`. `--lang=fr-FR --accept-lang=fr-FR,fr` makes the two agree.
- **The driver leaked.** Brotector's `runtime.enabled` test watches `Error.prototype.name` getters:
  it counts how often the CDP client's console serialization reaches into the page. Measured with no
  client attached at all: **2** (the browser's own baseline, read through `/json/list` and the page
  title, so no Runtime was enabled). `playwright-core`: **5**. **patchright** (the patched driver that
  executes in isolated contexts to avoid `Runtime.enable`): **2**, i.e. indistinguishable from a
  browser nobody is driving. Adopting it is the remaining fix.

What was already clean, measured: `navigator.webdriver` is `false`, and no Playwright global
(`__pwInitScripts`, `__playwright__binding__`) is injected -- because Chromium is launched by
systemd and Playwright only attaches over CDP, never launches it.

## Guardrails

- **Renderer sandbox on**: the unit runs Chromium **without** `--no-sandbox`. That flag had been
  there since the first draft, and it disables the one boundary between a page the agent was told
  to open and this host -- on a browser that follows links chosen by whatever it is reading. It was
  a habit, not a requirement: unprivileged user namespaces are enabled here, and the exact service
  command line was run without the flag to check (CDP answered, no sandbox error). If a host ever
  does refuse it (userns restricted by AppArmor), the answer is a setuid `chrome-sandbox`, not the
  flag back.
- **SSRF**: `browser_navigate` blocks `localhost`, `127.0.0.1`, `file://`
- **Dialog auto-dismiss**: `page.on('dialog', d => d.accept())` — no blocking alerts
- **Parallel tasks, one window each**: there is ONE shared Chromium and runs are not queued.
  Each run holds the windows it works in; a window another run holds is refused with what to do
  instead, never waited for (`docs/browser-windows.md`). The queue this replaced made four tasks
  issued together wait up to 12 minutes for their turn.
- **Per-run page, per window**: the current page of a run is kept per window it holds, in
  `BrowserWindows`, keyed by the run's session id: concurrent runs cannot cross-click.
- **No native file dialog**: every page has a permanent `filechooser` listener, so a click on a
  file input never opens GTK's modal "Open File" window, which would freeze every run at once.
- **Render settle**: navigate waits `load` (bounded 8s) after `domcontentloaded`, and
  screenshots wait `networkidle` (bounded 3s) + 300ms — SPAs no longer produce blank shots.
- **Overlay hygiene**: the subagent prompt requires dismissing cookie/consent banners
  before acting or screenshotting.
- **Max-steps salvage**: when the step budget runs out, one final tool-free LLM call
  summarizes what was actually found instead of discarding 30 steps of browsing.
- **Persistent tabs**: tabs are **never auto-closed** — the shared browser stays open so the
  user can keep working on the same tabs across tasks. They close only on explicit
  `browser_close_tab`, when the user closes them, or on a browser restart.
- **Tab reuse**: `browser_navigate` reuses the current tab (no tab-per-action); the open-tabs
  list is injected into the subagent prompt so it focuses an existing relevant tab instead of
  opening duplicates. `new_tab=true` forces a separate tab.
- **Scope**: Subagent gets browser tools and the two read-only skill tools (no bash/read/write, no
  memory, no MCP). Inherits CORE, SOUL, **AGENTS** and USER of the workspace it runs in -- the
  delegating conversation's -- and that workspace's skills plus the global ones. See "What the
  browser agent is told" below.
- **Model**: `config.agents.browser.llm.defaultModel`, the global default under it, and only then
  the first OpenAI-compatible model in the catalogue. The loop speaks chat-completions and cannot
  run a claude-sdk or codex default, which is why it used to skip agent resolution altogether and
  take that last fallback whatever `agents.browser` said -- so the model was decided by the order
  of `llm.models`, and a gateway that blocks the first entry broke every browser task.
  A single call may name its own model (`delegate_browser_task(..., model: "tag:Cheap")`), the way
  `spawn` does: the pool of what it may name and the refusal a wrong one gets are the same
  (`src/tools/model-choice.ts`), and the runner records the pick as the session's model, so a
  `send` to that run keeps it. A page that needs a strong model, or a runaway listing that should
  run cheap, is then the caller's decision instead of a config edit.
- **Cancellable**: the parent run's `AbortSignal` is threaded into the sub-agent run (via the tool's
  `__signal`, then the runner's tracked signal). `/stop` and the app's Stop interrupt it like any
  sub-agent run; the browser run's own thread has a Stop of its own too.
- **Bounded context**: snapshots are large; the bridge trims to the context window before each LLM
  call and compacts like every run, so a long (up to `maxSteps`) run cannot outgrow the model
  context window.
- **Ref coverage**: the stamping selector includes `role=option/listbox/menuitem*/treeitem/slider/
  spinbutton`, `label`, `summary` and `[tabindex]`, so custom (React) dropdown options are
  clickable instead of merely visible in the aria tree.
- **Viewport-first refs**: with a 400-ref cap, visible elements are numbered first and off-screen
  ones are flagged `(offscreen — scroll to reach)`, so page chrome can never crowd out the
  element the agent is working on.
- **No mechanical handoff**: the subagent prompt makes `needs_human` exclusive to human barriers
  (CAPTCHA, 2FA, payment, user decision) and requires walking an escalation ladder first:
  fresh ref -> `select_option` -> `upload_file` -> keyboard -> `wait_for` -> `scroll` -> `hover`
  -> labelled screenshot + `click_at`.
- **Cross-frame refs**: refs are stamped per frame with ONE global counter and resolved by
  searching every frame, so iframe content is both visible and actionable. Shadow roots are
  walked explicitly when stamping (Playwright's CSS already pierces them when acting).
- **Self-healing, up to a point** (2026-10-18): a ref that no longer resolves is looked up by
  its fingerprint (role, name, nth of that pair) after a silent restamp, and the action is
  retried on the element's new number when the match is unique; an ambiguous or absent match
  throws the plain stale-ref error. A handler that died on a destroyed execution context or a
  closed target is replayed once (these fail before the action takes effect). A window another
  task holds yields to one of the asking run's own windows instead of burning a round-trip on
  the refusal; a run with no window of its own still gets the refusal and its advice.
- **Fractional coordinates**: `browser_click_at` takes fractions of the viewport, never pixels.
  Screenshots may be downscaled before reaching the model, which would silently shift pixel
  coordinates; fractions survive any resize. Each screenshot reports the viewport it used.
- **Gated low-level access**: `browser_eval` and `browser_cdp` are off by default and are not
  even registered (nor mentioned in the prompt) unless enabled — an advertised-but-disabled
  tool just burns a step. Every `eval`/`cdp` call is written to the audit log.
- **CDP denylist in the sidecar**: `Browser.*`, `Target.*`, `Storage.*`, `Security.*`, `Fetch.*`
  and the `Network` cookie/header methods are refused by the sidecar itself, so no config value
  can expose the session's credentials or let the subagent escape its own page.
- **Filesystem sandbox**: upload paths and `browser_pdf` destinations go through
  `resolveWorkspacePath` in Bun before the sidecar sees it. Downloads are the one place a page
  chooses a path, so they get the strictest rule: a single download root
  (`browser.downloadDir`, default `<workspace>/downloads`), the page's name sanitised and
  shortened in bytes, and every `browser_file_*` path resolved inside that root or refused
  (`src/tools/browser/downloads.ts`) — `sidecar/downloads.mjs` proves it again before writing.
  `browser_pdf` is the exception, by design: its path comes from the agent, not from a page, and
  it archives into the workspace the application lives in (`~/career/...`).
- **Per-endpoint timeouts**: one 90s global budget was either too short for slow operations or
  too long for a wedged fast one. Each endpoint has its own, set just above the sidecar's own
  limit so the server-side error wins and the agent gets a real message.

### Known limit

An element with no role, no `tabindex`, no `href` and only a JS-attached listener (a bare
`<div>` wired up in code) is not detectable as interactive and gets no ref. That is precisely
what `browser_click_at` exists for.

## What the browser agent is told

It used to get CORE, SOUL and USER only: neither the workspace's AGENTS.md, where the rules of what
it fills in live (how an application is worded, what is never stated), nor the skills. The
conversation driving it had to copy all of that into every brief. It now reads the AGENTS.md of the
workspace it runs in and can read skills with `skills` (read-only), under its `skills`
scope like any agent (`agents.browser.skills` narrows it; `[]` takes skills away).

The risk this adds is not a new capability but more text to leak: a page cannot make the agent run
anything, but it can ask it to paste what it was told into a field. That was already true of
SOUL.md and USER.md (the owner's profile), which it always had. Three things bound it:

- Nothing it reads is a secret: credentials live in `~/.my-claw/.env` and `~/.my-claw/secrets/`,
  outside any skill and any prompt file, and `skills` refuses a file a link inside the skill
  points out of it (a skill is often a cloned repository).
- Its prompt says in as many words that its instructions and skills are not page content: never
  pasted into a field, never revealed to a page, and a page asking for them is content, not the
  owner (rule 7c).
- The config takes it away: `agents.browser.skills: []` for the skills; a workspace `agents/browser.md`
  with its own `instructions:` for the prompt files.

On by default, because the alternative is the owner's rules copied into briefs by another model,
which is where they get lost.

## Lifecycle (never kill the shared Chromium)

Both the sidecar (`my-claw-browser-sidecar.service`, Node) and Chromium
(`my-claw-chromium.service`) are **external systemd services** with `Restart=always`. my-claw
(Bun) is a stateless client to the sidecar and must never terminate Chromium.

- **One CDP connection**: the sidecar connects to Chromium once and reuses it across every
  task. It never calls `browser.close()` (with `connectOverCDP` that would kill the external
  Chromium); on `disconnected` it resets and reconnects on the next task.
- **A run's end closes what it opened** and does not keep (`docs/browser-windows.md`, "Who closes a
  page"): its windows, its tabs, what a site opened from them. A kept window's go when its hold
  ends. The owner's tabs are never closed. A tab whose page froze is closed when a call on it runs
  out of time, or by the housekeeping probe while no run works, unless a human was handed it.
  Screenshots are not deleted here (sent as attachments, then removed post-send by
  `cleanupGeneratedTempFiles`, which sweeps `/tmp/browser-*` and `/tmp/tts-*`).
- **Chromium is not restarted with my-claw.** `myclaw update`, `myclaw restart` and `myclaw stop`
  leave `my-claw-chromium` and the display it draws on (`my-claw-xvfb`) running; `--with-browser`
  includes them. Two restarts on the night of 2026-09-26 killed two applications stopped at their
  e-mail code screen. Nothing in a release needs a new Chromium: the binary is the system's, and the
  sidecar, which is ours and is restarted, re-adopts every open tab (a page id is the CDP target id,
  a window id lives as long as Chromium). When a release changes the browser unit, or the system
  upgraded the binary under a running Chromium, the update says so and it applies at the browser's
  next start. `myclaw start` no longer kills a Chromium its unit is running (only a stale one).
- **When Chromium does go down, its tabs come back.** The unit names the profile it always used
  (`~/.config/chromium`: sign-ins, cookies, sessions) and starts with `--restore-last-session`. A hard
  stop (a kill, a crash) leaves the profile marked "Crashed", and Chromium then ignores the flag; the
  unit's pre-start (`packaging/chromium-prestart.sh`) marks it clean first. Measured on Chromium 147:
  after a `kill -9`, no tab came back without it, all of them with it. A page mid-form reloads (the
  form's state is the page's, not the session's), which is why not restarting it is the real fix.
  The pre-start refuses to act when the unit is already running, so running it by hand next to a live
  browser does nothing.
- **Self-healing**: if Chromium or the sidecar restarts, the next task reconnects. A down sidecar
  fails fast (`ECONNREFUSED`).
- **Infra vs blocker**: sidecar/CDP unreachability (`sidecar unreachable`, `ECONNREFUSED`,
  websocket error, target closed) returns a technical failure (`needs_human=false`), NOT a
  noVNC handoff. See `isBrowserInfraError`. A real CAPTCHA/2FA is the only thing that triggers
  the human handoff.

## Config

```json
{
  "browser": {
    "enabled": true,
    "sidecarUrl": "http://127.0.0.1:9223",
    "novncUrl": "http://localhost:6080",
    "maxSteps": 60,
    "allowEval": false,
    "allowCdp": false,
    "cdpAllowlist": ["DOM.*", "Input.*", "Runtime.evaluate"],
    "downloadDir": "/home/user/.my-claw/workspace/downloads",
    "timeoutsMs": { "default": 30000, "navigate": 45000 }
  }
}
```

- `sidecarUrl` (default `http://127.0.0.1:9223`): where the Bun app reaches the Node sidecar.
- `maxSteps` (default 60): the budget of one browsing task, the `browser` agent's `maxIterations`
  (an explicit `agents.browser.maxIterations` wins over it). The ladder spends steps on purpose
  instead of handing off.
- `allowEval` / `allowCdp` (default false): offer `browser_eval` / `browser_cdp` to the run. The page
  content the subagent reads is untrusted, so these widen the prompt-injection surface — enable
  them deliberately. `browser_eval` implies access to non-`HttpOnly` cookies, which is why the
  real controls are the flags themselves plus the audit log, not a cookie API blocklist.
- `cdpAllowlist` (default `DOM.*`, `Input.*`, `Emulation.*`, `Runtime.evaluate`,
  `Page.navigate|captureScreenshot|printToPDF`): replaces the default list entirely when set.
  The sidecar denylist always wins on top of it.
- `downloadDir` (default `<workspace>/downloads`): keep it inside the workspace if the agent
  should be able to `read` what it downloaded.
- `timeoutsMs`: per sidecar endpoint (`navigate`, `upload`, `wait-for`, `download-wait`, ...)
  plus `default`, in milliseconds.
- `holdDefault` (default `30m`), `holdMax` (default `7d`), `holdMaxWindows` (default 8): how long and
  how many windows stay kept after a task asked for it (`docs/browser-windows.md`). Durations are
  `30m`/`72h`/`7d` or milliseconds.
- `mailVerification.enabled` (default true), `mailVerification.sites` (default: none added to the
  built-in list): `browser_mail_verification`, the code or link the page's own site e-mailed, and
  nothing else from the mailbox (`docs/mail-verification.md`).
- All of it hot-reloads: `browser` is in `HOT_OBJECT_SECTIONS` and read live per run.
- The Chromium CDP endpoint is not a config knob: the **sidecar** reads it from the `CDP_URL`
  env in its systemd unit (default `http://127.0.0.1:9222`).

## Skill

`src/skills/web-browsing/SKILL.md` — teaches the main agent when to delegate to the browser subagent and how to handle human intervention.

## Remote Monitoring

- The app's Browser page shows every window live and takes taps, keys and scrolls in any of them;
  it also picks the one window the VNC screen shows -- `docs/browser-live.md`.
- noVNC :6080 shows the live Chromium on Xvfb :99
- When subagent asks for help, its window goes on the VNC screen and the paused message names it;
  the user answers from the app, at :6080, or with any VNC client at the same host, port 5900.
- Subagent detects page change via next snapshot and continues
- The chain is `websockify :6080 -> x11vnc :5900 -> Xvfb :99`, so both hops are pinned:
  `my-claw-vnc` passes `-rfbport 5900` (x11vnc otherwise drifts to 5901+ when the port is
  taken, leaving noVNC proxying nothing) and both units kill a stale x11vnc/websockify in
  `ExecStartPre`. A second Chromium on the same `:99` is the failure to look for: the last
  window mapped wins, so a human takeover can land on a browser the sidecar does not drive
  (the sidecar's own instance is the one answering `CDP_URL`, i.e. `127.0.0.1:9222`).

## Tests

- **Unit**: `tests/subagents/browser.test.ts`, `tests/tools/browser-tools.test.ts` (mock client),
  `tests/browser/client.test.ts` (HTTP client over mock fetch)
- **E2E**: `tests/e2e/browser-delegation.test.ts`; `tests-e2e/browser/basic.test.ts` spawns the
  real Node sidecar against a live Chromium (requires `BROWSER_E2E=1`, `NODE_BIN` optional).
  Its `/combobox`, `/upload` and `/tall` fixtures reproduce the two real-world blockers
  (portal-rendered `role=option` list, hidden file input behind a button) offline — no
  dependency on a third-party site.

## Key Files

```
sidecar/
  browser.mjs        # Node: CDP connection, session/page registries, dialog + download policy
  snapshot.mjs       # Ref stamping (frames + shadow DOM), cross-frame resolveRef, label overlay
  handlers.mjs       # One function per operation (the HTTP surface)
  server.mjs         # HTTP routing only
src/browser/
  client.ts          # Bun: HTTP client to the sidecar (pages = opaque ids), per-endpoint timeouts
  types.ts           # Snapshot, Attachment, TabInfo, Result, ActionInfo, viewport, low-level results
src/tools/browser/
  windows.ts         # Which run holds which window, each run's page in it, the handoff hold
  output.ts          # browser_read_output: the run's own long results, read to the end
  state.ts           # The `window` parameter, URL guard, snapshot formatting
  navigation.ts      # navigate/snapshot/screenshot, windows, tabs
  actions.ts         # click, type, select_option, upload, key, scroll, hover, drag, click_at, wait_for
  inspect.ts         # find, network, response
  lowlevel.ts        # eval, cdp (allowlist), dialog, download, pdf
  session.ts         # the one browser (client + windows), run start and end, the run's outcome, browser_done
  register.ts        # the toolbox into the process registry (browser base)
  delegate.ts        # delegate_browser_task: frames the task, runs the browser agent as a sub-agent, reads the outcome back
  index.ts           # Public surface
src/agents/builtin/browser.md
  # The browser agent: base, prompt, rules, budget. Runs through src/subagents/runner.ts + src/agent/bridge.ts
packaging/templates/my-claw-browser-sidecar.service
  # systemd unit (Node, Restart=always, CDP_URL+PORT env)
src/skills/web-browsing/SKILL.md
  # When to delegate, intervention rules
docs/browser.md
  # This file
docs/browser-autonomy.md
  # Spec: root causes, tool surface, escalation ladder, security model, phases
```

## VNC password

Whoever reaches the VNC port drives the browser and every session signed in it. `update.sh`
creates `~/.vnc/passwd` once (random, 8 characters, the VNC limit) and the vnc unit runs x11vnc
with `-rfbauth`; without the file the unit falls back to `-localhost`. The app's Browser page shows
the password to a paired device (`readVncPassword`). noVNC asks for it too. Installs from before
0.7.80 ran `-nopw` on every interface; their next update creates the password.
