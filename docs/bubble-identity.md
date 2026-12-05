# Bubble identity

## One bubble, one id

A phase entry now carries the id of the live bubble its text was streamed into.

Before, the two were minted independently: the channel gave the bubble a uuid of its own, and the
entry store minted an id when the phase was appended. The same prose therefore had two identities,
and nothing could tell that the persisted phase and the bubble on screen were the same thing.

That is what forbade replaying or re-syncing a settled bubble: a client handed both would print
the run's prose twice, permanently, and could not dedupe it. `docs/live-turn-replay.md` works
around it by dropping a bubble from the live journal the moment it closes. With one id, that
workaround stops being load-bearing and an end-of-run sync becomes possible.

A user turn already worked this way -- the entry keeps the id the device sent -- which is exactly
why a mirrored question never doubled. This extends the same rule to what the agent writes.

Commands are the one deliberate two-bubble exception. One `CommandEntry` keeps the `sourceId`
of the `chat.send`; the display projection derives the input bubble as `<sourceId>` and the answer
as `cmd-<sourceId>`. A replay therefore replaces both live command bubbles instead of appending
another pair. Legacy command entries without `sourceId` use their own entry id as the fallback.

## Identity first, then the stream, then the log

The order is the one OpenCode and pi-mono both settled on: the message exists, with its id, before
the first token; the stream fills it; persistence writes the same identity.

Where this differs from them: they mutate a row in SQLite as the parts arrive, so the entry is
created empty and updated. Our session log is append-only, deliberately -- a tool entry is written
when the call settles, never before, because a process killed mid-tool used to leave a request no
answer would ever match, and an OpenAI-compatible provider refuses that prompt outright.

So the id is minted early and the entry is still appended once, whole:

```
bubble opens   -> streamer mints an entry id (newEntryId) and streams under it
call returns   -> recorder appends the phase WITH that id
```

Nothing is mutated, nothing is written before it is complete, and the two identities collapse into
one.

## How the id travels

Not through the run loop's signature. `handleMessageStreaming` already carries eleven positional
parameters across five layers, and this is not information the loop reasons about.

It rides on the run context (`utils/run-context.ts`), the AsyncLocalStorage that already exists for
exactly this shape of problem, keyed by session id: the root run and each sub-agent register their
own streamer, and the recorder reads the sink of the session it is writing to. Without the key, a
sub-agent's bubbles would be handed to its parent's phases.

## The reroute replays the run, not the bookkeeping

One id, one entry, is enforced by the log itself: `append` refuses an id it already holds, because
reusing one makes the tree ambiguous and lets a retried send attach to an older turn.

A model fallback (`dispatcher.runWithFallback`) replays the whole run on another model. The owner's
turn is already in the log by then, written by the attempt that just failed, and under the id the
client minted -- so the replay walked straight into that refusal. Every fallback died ten
milliseconds in, reporting `Entry id already exists` where the provider outage that caused the
reroute should have been. It was measured on every reroute in production, and it was invisible in
the suite because the dispatcher tests hand it a bridge that keeps no log.

The replay therefore carries `userEntryWritten`, the same flag the sub-agent runner already used
for the same reason: the turn is recorded once, by whoever received it, and a run that is a second
attempt at an existing turn does not re-record it.

## When the counts disagree

Segments and phases usually match one for one -- the streamer seals a bubble where the provider
cuts a phase -- but nothing guarantees it: a segment can hold reasoning that never becomes prose,
and a provider can report phases the stream never split.

The recorder used to give up on the pairing entirely in that case, and mint as it always had. The
cost showed up in live: the answer then had two ids, so the page that arrives when the call
returns could not replace the bubble it was streamed into, and a window watching the run drew the
message and its thinking twice until a reload (which holds the phase alone) replaced one -- the
owner's screenshot of 2026-11-14.

It pairs **from the end** now. Whatever the counts say, the last phase is the answer and the last
bubble is the one it was streamed into, so the tail lines up and only the head keeps the ids the
log mints. Three bubbles for one phase: the phase takes the answer's bubble, and the two thoughts
keep theirs (the client drops the ones the page carries in its own words, `thread-sync.md`).

## When the pairing is lost anyway

An empty take means two different things: nothing paints the run (cron, an unwatched sub-agent),
or a channel paints it and the sink handed nothing over. Only the second is a fault, and it is the
one the log cannot show -- the turn keeps two identities and the app draws the reasoning and its
message twice until a reload (owner, 2026-11-18, CubeFlow Desk 2).

The recorder reports it, once per call, when a sink exists for the session and a phase carries
words no bubble was claimed for (`lostBubblePairing`, level `warn`, message "phase recorded with no
bubble to pair it with"). Nothing else could: an empty take is not observable from the entries.

The path that lost the ids was found on 2026-12-05: a turn the server delivers itself (a
sub-agent's answer handed back, a job's report) is dispatched from inside the flow of the run that
produced it, and the delivered turn inherited that run's context -- so the sink it registered at
ingress overwrote the entry the run in flight was reading, and every phase the run recorded after
that minted an id of its own while the app held the streamed bubble under the old one: the
end-of-run answers doubled on screen while the log held them once (thread d692c883, the warning
fired three times in one run and hundreds across the install). One inbound turn now opens a run
context of its own at the adapter's dispatch (`withNewRunContext`), and the warning is back to
meaning what it says.

## A failure is a bubble too

A run that dies is shown in a bubble like anything else: the streamer aborts, and the app either
patches the bubble it was streaming into or invents one from the id the abort frame carries. The
`failure` entry the run's error path journals used to mint an id of its own, which is the same
two-identities bug one layer down -- and it showed: a page handed to a window that had seen the
error live drew it a second time, at the end of the thread, under the answer to the next question.

So the id travels the same way the phases' does, through the run context: the streamer remembers
the bubble its abort painted in (`errorBubble()`), the sink exposes it (`runErrorBubble`), and
`recordFailure` appends the entry under it. Read, never taken: the phases of the same run go on
claiming their own ids from the sink.

`append` refuses an id the log already holds (a reroute can hand back a turn already written), and
here that refusal must not cost the entry: the failure falls back to an id of its own. A duplicated
error is a nuisance, a question with nothing under it is a mystery.

The app closes the same hole from its side, for a thread drawn by an older server: a window
replaces the range it covers instead of piling onto it (app docs/thread-sync.md).
