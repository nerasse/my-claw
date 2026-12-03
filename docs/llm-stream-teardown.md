# Letting a streamed body go

## The failure

Seven runs ended on this, minutes into the work, every one of them right after a tool result:

```
TypeError: undefined is not a function
    at <anonymous> (native:1:11)
    at readChatData (.../src/llm/provider.ts:147:12)
```

Line 147 was `reader.releaseLock()`, in the `finally` of the SSE reader. Nothing called it with a
value that could be `undefined`: the throw comes from **inside** the binding, which is why the
message is JSC's bare `undefined is not a function` and not Bun's `X is not a function` with the
offending expression quoted.

A `fetch` response body is a native-backed stream under Bun 1.3.13. Releasing its reader runs
`readableStreamReaderGenericRelease`, whose last step for a native-backed stream is
`underlyingSource.$resume(false)` -- and that hook is not on every source Bun builds for a response
body. When it is missing, the call is a TypeError raised at our call site.

It does not reproduce in isolation: complete bodies, empty bodies, early breaks, mid-stream
aborts, keep-alive reuse, gzip and TLS were all driven through the same teardown on 1.3.13 without
it. What the logs show is the shape of the run, not the state of the stream at that instant -- and
that state is exactly what the old code threw away.

## Why it cost the whole run

The release ran in a `finally`. A throw there **replaces** whatever the stream had ended on: a
connection the far side hung up mid-frame, which the transport would normally treat as transient
and retry, surfaced as an opaque TypeError and ended the run instead. In four of the seven cases
the failing iteration came 2 to 5 seconds after a tool result, on a socket that had sat idle for a
60-second wait -- the shape of a provider closing an idle keep-alive connection.

## The rule

A response body is read once and dropped. The lock is never wanted back, so it is never released.
`reader.cancel()` is what lets the connection and the stream's strong reference go (Bun's own
`fetch-stream-cancel-leak` test relies on `cancel` alone), and it is safe to call on a body that
ended, was cancelled, or whose connection is already gone.

`releaseBodyReader` in `src/utils/stream-body.ts` is the only place that lets a body go:

- it cancels without awaiting, and swallows both a rejected promise and a synchronous throw;
- it never calls `releaseLock`;
- it is called from a `finally`, so it must not be able to throw at all.

Used by the three LLM transports (`provider.ts`, `anthropic.ts`, `codex.ts`), the `fetch` tool and
the APNs relay's request body. Process streams (`bash`, `search`) are not bodies: cancelling one
kills the pipe, and the reader there is released, not cancelled.

## If it ever comes back

The stream implementation was rewritten in C++ for Bun 1.4, and the release path no longer reaches
into the source. A recurrence on a newer Bun means a different hook; the symptom to look for is the
same: a bare `undefined is not a function` whose innermost frame is `native`, with our code as the
next frame, thrown from a teardown.
