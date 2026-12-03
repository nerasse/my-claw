import { test } from "bun:test";
import assert from "node:assert/strict";
import { __testing, AnthropicStreamError } from "../../src/llm/anthropic.ts";
import { isOutageClass, isQuotaSpent } from "../../src/llm/outage.ts";
import { isOverflowError } from "../../src/llm/overflow.ts";
import type { ChatMessage } from "../../src/llm/provider.ts";
import type { EffortLevel } from "../../src/core/config.ts";

const {
  billingHeader,
  billingSuffix,
  billingSampleText,
  buildBody,
  buildRequest,
  buildSystem,
  maxTokensFor,
  thinkingFor,
  wireToolName,
  localToolName,
  normalizeUsage,
  processStream,
} = __testing;

function sse(events: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  });
}

// Ground truth from the captures under docs/captures/: driving the real CLI with each of these
// prompts made it emit exactly this suffix. These are the assertions in the file that pin
// behaviour to an observed request rather than to our own reading of the CLI bundle.
//
// Two releases apart on purpose. The version is an input to the hash, so a single vector cannot
// tell a correct implementation from one that happens to match on the release it was written
// against -- and the shipped version moves every time Anthropic raises its floor.
const CAPTURED_PROMPT = "Read the file /tmp/capture/hello.txt and tell me what is in it";
const CAPTURED_VERSION = "2.1.206";
const CAPTURED_SUFFIX = "ca4";

const VECTORS: ReadonlyArray<readonly [string, string, string]> = [
  [CAPTURED_PROMPT, CAPTURED_VERSION, CAPTURED_SUFFIX],
  ["Reponds juste: ok", "2.1.261", "10c"],
];

test("billing suffix reproduces every captured request byte for byte", () => {
  for (const [prompt, version, suffix] of VECTORS) {
    assert.equal(billingSuffix(prompt, version), suffix, `${version} -> ${suffix}`);
  }
});

test("billing header has the captured shape and no cch", () => {
  const header = billingHeader(CAPTURED_PROMPT);
  assert.match(header, /^x-anthropic-billing-header: cc_version=\d+\.\d+\.\d+\.[0-9a-f]{3}; cc_entrypoint=sdk-cli;$/);
  // The real cch is the literal 00000 and ships only on the first-party and vertex paths.
  assert.ok(!header.includes("cch="));
});

test("billing header never carries a cache breakpoint and is always emitted", () => {
  const blocks = buildSystem("prompt", "");
  assert.equal(blocks[0]!.cache_control, undefined);
  assert.match(blocks[0]!.text, /^x-anthropic-billing-header:/);
});

test("system layout is the captured three blocks with two 1h breakpoints", () => {
  const blocks = buildSystem("the rest of the prompt", CAPTURED_PROMPT);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[1]!.text, "You are a Claude agent, built on Anthropic's Claude Agent SDK.");
  assert.deepEqual(blocks[1]!.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(blocks[2]!.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.equal(blocks[2]!.text, "the rest of the prompt");
});

test("sampling skips system-reminder blocks the way the CLI skips meta entries", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\nAvailable agent types\n</system-reminder>" },
        { type: "text", text: CAPTURED_PROMPT },
      ],
    },
  ];
  assert.equal(billingSampleText(messages), CAPTURED_PROMPT);
  // Sampling the reminder instead would give a different, wrong suffix.
  assert.notEqual(billingHeader(CAPTURED_PROMPT), billingHeader("<system-reminder>\nAvailable agent types\n</system-reminder>"));
});

test("sampling falls back to an empty string rather than throwing", () => {
  assert.equal(billingSampleText([{ role: "system", content: "sys" }]), "");
  assert.match(billingHeader(""), /cc_version=\d+\.\d+\.\d+\.[0-9a-f]{3};/);
});

test("consecutive tool results merge into one user turn", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: "working",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
        { id: "c2", type: "function", function: { name: "read", arguments: '{"path":"/tmp/a"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "out1" },
    { role: "tool", tool_call_id: "c2", content: "out2" },
  ];
  const { system, turns } = buildRequest(messages);
  assert.equal(system, "sys");
  assert.deepEqual(turns.map((t) => t.role), ["user", "assistant", "user"]);
  // Anthropic requires the results answering one assistant turn in a single user message.
  assert.equal(turns[2]!.content.length, 2);
  assert.deepEqual(turns[2]!.content.map((b) => b.type), ["tool_result", "tool_result"]);
  assert.equal(turns[1]!.content.length, 3);
  assert.deepEqual(turns[1]!.content.map((b) => b.type), ["text", "tool_use", "tool_use"]);
});

test("a later system message becomes a user turn, not a second system slot", () => {
  const { system, turns } = buildRequest([
    { role: "system", content: "first" },
    { role: "user", content: "hi" },
    { role: "system", content: "iteration limit reached" },
  ]);
  assert.equal(system, "first");
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.role, "user");
  assert.deepEqual(
    turns[0]!.content.map((b) => (b.type === "text" ? b.text : b.type)),
    ["hi", "iteration limit reached"],
  );
});

test("data urls become base64 image sources and plain urls stay urls", () => {
  const { turns } = buildRequest([
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
        { type: "image_url", image_url: { url: "https://example.invalid/a.png" } },
      ],
    },
  ]);
  const blocks = turns[0]!.content;
  // The last block carries the run-boundary cache marker; this test is about the source shape.
  assert.equal(blocks[0]!.type, "image");
  assert.deepEqual((blocks[0] as { source: unknown }).source, { type: "base64", media_type: "image/png", data: "QUJD" });
  assert.equal(blocks[1]!.type, "image");
  assert.deepEqual((blocks[1] as { source: unknown }).source, { type: "url", url: "https://example.invalid/a.png" });
});

test("tool names are prefixed on the wire and stripped on the way back", () => {
  assert.equal(wireToolName("bash"), "mcp__myclaw__bash");
  assert.equal(localToolName("mcp__myclaw__bash"), "bash");
  // A real MCP server's tool already carries its own prefix and must not be double-wrapped.
  assert.equal(wireToolName("mcp__forgejo__list_repos"), "mcp__forgejo__list_repos");
  assert.equal(localToolName("mcp__forgejo__list_repos"), "mcp__forgejo__list_repos");
  assert.equal(localToolName(wireToolName("bash")), "bash");
});

test("usage folds the cache buckets into promptTokens", () => {
  const usage = normalizeUsage({ input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 }, 42);
  // input_tokens excludes the cache buckets on this API; LlmUsage.promptTokens includes them.
  assert.deepEqual(usage, {
    promptTokens: 1050,
    completionTokens: 42,
    totalTokens: 1092,
    cacheReadTokens: 900,
    cacheWriteTokens: 50,
  });
});

test("usage is undefined when nothing was reported", () => {
  assert.equal(normalizeUsage(undefined, 0), undefined);
  assert.equal(normalizeUsage({}, 0), undefined);
});

test("the thinking type comes from what the model declares, never from its name", () => {
  // Opus 5 reports enabled: false and adaptive: true. Sending it a budget is a 400.
  const adaptive = thinkingFor({ adaptive: true, enabled: false }, 128_000)!;
  assert.equal(adaptive.type, "adaptive");
  assert.equal(adaptive.budget_tokens, undefined, "adaptive carries no budget by design");
  // Named, not omitted: `omitted` is already the default on every model that matters, so an absent
  // field is what returns empty thinking blocks. Asking for the text has to be explicit.
  assert.equal(adaptive.display, "summarized");

  // An extended-thinking-only model still needs a number: the ceiling minus one, as the client does.
  const explicit = thinkingFor({ adaptive: false, enabled: true }, 64_000)!;
  assert.equal(explicit.type, "enabled");
  assert.equal(explicit.budget_tokens, 63_999);

  // Adaptive wins when both are offered: no budget to guess, and the docs recommend it.
  assert.equal(thinkingFor({ adaptive: true, enabled: true }, 64_000)!.type, "adaptive");
});

test("a model that declares no thinking gets no thinking block, never a disabled one", () => {
  // `{type: "disabled"}` is a 400 on Opus 5 at xhigh and max effort. Omission says the same thing.
  assert.equal(thinkingFor({ adaptive: false, enabled: false }, 64_000), undefined);
  assert.equal(thinkingFor(undefined, 64_000), undefined);
});

test("effort rides in output_config, not in the thinking block", () => {
  // The documented mechanism: output_config.effort, no beta header, a behavioural signal that
  // shapes every token including tool calls rather than a token budget.
  const body = buildBody({ effort: "medium", thinkingTypes: { adaptive: true, enabled: false } });
  assert.deepEqual(body["output_config"], { effort: "medium" });
  assert.equal((body["thinking"] as { budget_tokens?: number }).budget_tokens, undefined);
});

test("an effort value the API does not define is clamped to the ladder, never dropped", () => {
  // The ladder is low, medium, high, xhigh, max. my-claw's global vocabulary is wider, and the
  // resolver only clamps against a ladder the model published. Dropping the field here would make
  // the server apply `high`, so a request asking for as little as possible would get nearly the
  // most: the two rungs outside the ladder collapse onto its ends instead.
  assert.deepEqual(buildBody({ effort: "none" })["output_config"], { effort: "low" });
  assert.deepEqual(buildBody({ effort: "minimal" })["output_config"], { effort: "low" });
  assert.deepEqual(buildBody({ effort: "ultra" })["output_config"], { effort: "max" });
  // No pin at all stays absent: that is the one case where the API default is what was asked for.
  assert.equal(buildBody({})["output_config"], undefined);
  for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
    assert.deepEqual(buildBody({ effort: level })["output_config"], { effort: level });
  }
});

test("effort clamps to the ladder the model itself published, not to the union", () => {
  // Measured on the wire: Sonnet 4.6 publishes four rungs and answers HTTP 400 "This model does not
  // support effort level 'xhigh'. Supported levels: high, low, max, medium." Opus 5 publishes five.
  const sonnet = { effortLevels: ["low", "medium", "high", "max"] as EffortLevel[] };
  assert.deepEqual(buildBody({ ...sonnet, effort: "xhigh" })["output_config"], { effort: "high" });
  assert.deepEqual(buildBody({ ...sonnet, effort: "ultra" })["output_config"], { effort: "max" });
  assert.deepEqual(buildBody({ ...sonnet, effort: "medium" })["output_config"], { effort: "medium" });
  // A model whose ladder was never read keeps the union as its fallback, which is all the evidence
  // there is: refusing to send anything would land on the API default instead.
  assert.deepEqual(buildBody({ effort: "xhigh" })["output_config"], { effort: "xhigh" });
});

test("the reply budget is resolved, never pinned", () => {
  assert.equal(maxTokensFor({ limit: { context: 1_000_000, output: 128_000 } }), 128_000);
  assert.equal(maxTokensFor({ limit: { context: 200_000, output: 8_192 } }), 8_192);
  // Nothing declared falls back to the client's own ceiling constant, not to its default.
  assert.equal(maxTokensFor({}), 128_000);
  assert.equal(maxTokensFor({ limit: { context: 200_000, output: 0 } }), 128_000);
});

test("server-side thinking pruning never ships without an enabled thinking block", () => {
  // Anthropic answers 400 `clear_thinking_20251015 strategy requires thinking to be enabled` when
  // the edit rides alone. The real client never hits it because it always thinks; a model with no
  // effort level does, and it cost a live request to find out.
  const withEffort = buildBody({ thinkingTypes: { adaptive: true, enabled: false } });
  assert.ok(withEffort["thinking"]);
  assert.ok(withEffort["context_management"]);
  const without = buildBody({});
  assert.equal(without["thinking"], undefined);
  assert.equal(without["context_management"], undefined);
});

const OFFERED_LADDER = ["none", "low", "medium", "high", "xhigh", "max"] as EffortLevel[];

test("effort none turns thinking off, with neither display nor thinking pruning beside it", () => {
  const body = buildBody({ effort: "none", model: "claude-opus-5", effortLevels: OFFERED_LADDER, thinkingTypes: { adaptive: true, enabled: false } });
  // `thinking.disabled.display: Extra inputs are not permitted`, measured on the wire.
  assert.deepEqual(body["thinking"], { type: "disabled" });
  // `clear_thinking_20251015` needs thinking enabled or adaptive, so it must not ride along.
  assert.equal(body["context_management"], undefined);
  // Opus 5: "output_config.effort 'max' is not supported when thinking is disabled on this model.
  // Use effort 'high' or below." The floor is what `none` means anyway.
  assert.deepEqual(body["output_config"], { effort: "low" });
});

test("a model that refused to stop thinking keeps thinking, without another round trip", () => {
  const config = { effort: "none" as const, model: "claude-fable-5", effortLevels: OFFERED_LADDER, thinkingTypes: { adaptive: true, enabled: false } };
  __testing.cannotDisableThinking.add("claude-fable-5");
  try {
    const body = buildBody(config);
    // Fable 5 answers `"thinking.type.disabled" is not supported for this model`, so the rung
    // degrades to the floor of the ladder with thinking left on rather than failing the turn.
    assert.deepEqual(body["thinking"], { type: "adaptive", display: "summarized" });
    assert.deepEqual(body["output_config"], { effort: "low" });
    assert.ok(body["context_management"]);
  } finally {
    __testing.cannotDisableThinking.delete("claude-fable-5");
  }
});

test("none is never sent as an effort value, whatever the offered ladder says", () => {
  // `output_config.effort: Input should be 'low', 'medium', 'high', 'xhigh' or 'max'`, measured on
  // the wire. The rung lives in the thinking block; the effort beside it is the floor.
  for (const model of ["claude-opus-5", "claude-fable-5"]) {
    const body = buildBody({ effort: "none", model, effortLevels: OFFERED_LADDER, thinkingTypes: { adaptive: true, enabled: false } });
    assert.deepEqual(body["output_config"], { effort: "low" }, model);
  }
});

test("thinking tokens are billed inside the output count, never beside it", () => {
  const usage = normalizeUsage({ input_tokens: 100, output_tokens: 106, output_tokens_details: { thinking_tokens: 57 } }, 106);
  assert.ok(usage);
  assert.equal(usage.completionTokens, 106);
  assert.equal(usage.totalTokens, 206);
  assert.equal(usage.reasoningTokens, 57);
});

test("the thinking count rides on the usage of the last event, beside the text", async () => {
  // It only exists once the answer is written, so the transport cannot stream it: it goes back on
  // the usage, and the loop hands it to the bubble the call wrote into (docs/reasoning-visibility.md).
  const text: string[] = [];
  const result = await processStream(
    sse([
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "il demande 24/8" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "3" } },
      { type: "message_delta", usage: { output_tokens: 20, output_tokens_details: { thinking_tokens: 14 } } },
    ]),
    undefined,
    { onText: async (d) => void text.push(d) },
  );

  assert.deepEqual(text, ["il demande 24/8"]);
  assert.equal(result.reasoning, "il demande 24/8");
  assert.equal(result.content, "3");
  assert.equal(result.usage?.completionTokens, 20);
  assert.equal(result.usage?.reasoningTokens, 14);
});

test("a response that did not think reports no thinking count", async () => {
  const result = await processStream(
    sse([
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "3" } },
      { type: "message_delta", usage: { output_tokens: 1 } },
    ]),
    undefined,
    undefined,
  );
  assert.equal(result.usage?.reasoningTokens, undefined);
});

test("the stream re-arms the request timeout on every line, thinking included", async () => {
  // The wall is silence and not duration (docs/llm-timeout.md). Extended thinking sends `ping` and
  // `thinking_delta` for minutes before the first output token: fed from the text deltas only, a
  // ten-minute budget would cut a model that had been talking the whole time.
  let beats = 0;
  await processStream(
    sse([
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "ping" },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "still here" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "4" } },
    ]),
    undefined,
    undefined,
    undefined,
    () => {
      beats += 1;
    },
  );

  assert.ok(beats >= 4, `expected one beat per line, got ${beats}`);
});

test("the final turn and the owner's last text turn carry the two conversation breakpoints", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "question one" },
    { role: "assistant", content: "answer one" },
    { role: "user", content: "question two" },
    { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t1", content: "output" },
  ];
  const { turns } = buildRequest(messages);
  // The owner's turn is the point the next run still shares with this one: the prefix can grow
  // there without rewriting the history. The final tool result is the intra-run breakpoint.
  for (const [i, turn] of turns.entries()) {
    for (const [j, block] of turn.content.entries()) {
      const isOwner = i === 2 && j === turn.content.length - 1;
      const isFinal = i === turns.length - 1 && j === turn.content.length - 1;
      if (isOwner || isFinal) {
        assert.deepEqual(
          (block as { cache_control?: unknown }).cache_control,
          { type: "ephemeral", ttl: "1h" },
          `turn ${i} block ${j} should carry a conversation breakpoint`,
        );
      } else {
        assert.equal(
          (block as { cache_control?: unknown }).cache_control,
          undefined,
          `turn ${i} block ${j} must not carry a breakpoint`,
        );
      }
    }
  }
});

test("a run boundary anchors the previous request's final user turn", () => {
  // The owner's new message is the tail this request writes; the turn the previous request
  // ended on is the only message prefix it can read back. Anchoring the new message a second
  // time is what rewrote the whole history on every user turn (2026-10-23).
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "question one" },
    { role: "assistant", content: "answer one" },
    { role: "tool", tool_call_id: "t1", content: "output" },
    { role: "user", content: "question two" },
  ];
  const { turns } = buildRequest(messages);
  const marked = turns.flatMap((turn, i) =>
    turn.content.flatMap((block, j) =>
      "cache_control" in block && block.cache_control ? [`${i}:${j}`] : [],
    ),
  );
  // The tool result and the new question merge into one user turn: the anchor is the result
  // block, and the question is the tail.
  assert.deepEqual(marked, ["2:0", "2:1"]);
});

test("a run boundary after a text-only answer anchors the previous user turn", () => {
  // The assistant reply was written after the previous request, so it was never cached; the
  // user turn it answered was. Walking back past the reply is what finds the reusable prefix.
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "question one" },
    { role: "assistant", content: "answer one" },
    { role: "user", content: "question two" },
  ];
  const { turns } = buildRequest(messages);
  const marked = turns.flatMap((turn, i) =>
    turn.content.flatMap((block, j) =>
      "cache_control" in block && block.cache_control ? [`${i}:${j}`] : [],
    ),
  );
  assert.deepEqual(marked, ["0:0", "2:0"]);
});

test("a tool's images ride inside its own tool_result", () => {
  // The block exists for exactly this: what the tool put in front of the model belongs to the
  // call, mapped through the same text/image shapes a user turn uses (2026-09-22).
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "look" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"shot.png"}' } }] },
    {
      role: "tool",
      tool_call_id: "c1",
      content: [
        { type: "text", text: "Image read successfully: shot.png" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    },
  ];
  const { turns } = buildRequest(messages);
  const toolResult = turns[2]!.content[0] as { type: string; content: unknown };
  assert.equal(toolResult.type, "tool_result");
  const blocks = toolResult.content as Array<{ type: string; text?: string; source?: { media_type?: string } }>;
  assert.deepEqual(blocks.map((b) => b.type), ["text", "image"]);
  assert.equal(blocks[1]!.source?.media_type, "image/png");
});

/**
 * A failure announced from inside the message stream.
 *
 * It used to be a plain `Error`, so a stream that died after the first word ended the run: no
 * replay, no reroute, and a code (`overloaded_error`) that says transient in so many words.
 */
test("an overloaded stream is a replayable failure, not the end of the run", async () => {
  const err = await processStream(
    sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]),
    undefined,
  ).catch((e: unknown) => e);
  assert.ok(err instanceof AnthropicStreamError);
  assert.equal(err.retryable, true);
  assert.equal(err.code, "overloaded_error");
  assert.match(err.message, /stream error \(overloaded_error\): Overloaded/);
  assert.equal(isOutageClass(err), true, "another account may answer where this one could not");
});

test("a rate limit keeps the 429 the wall oracle reads", async () => {
  const err = await processStream(
    sse([{ type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." } }]),
    undefined,
  ).catch((e: unknown) => e);
  assert.ok(err instanceof AnthropicStreamError);
  assert.equal(err.status, 429);
  assert.equal(isQuotaSpent(err), false, "a rate limit is not a spent plan");
});

test("a rejected request is a verdict, and keeps its own words", async () => {
  const err = await processStream(
    sse([{ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens" } }]),
    undefined,
  ).catch((e: unknown) => e);
  assert.ok(err instanceof AnthropicStreamError);
  assert.equal(err.retryable, false);
  assert.equal(isOverflowError(err), true, "the compactor recovers an overflow, not a replay");
});

test("an unrecognised type is transient by default", async () => {
  const err = await processStream(
    sse([{ type: "error", error: { type: "some_new_error", message: "who knows" } }]),
    undefined,
  ).catch((e: unknown) => e);
  assert.ok(err instanceof AnthropicStreamError);
  assert.equal(err.retryable, true);
});

test("a body whose releaseLock throws still yields the answer", async () => {
  // docs/llm-stream-teardown.md: the release used to run in readLines' finally, where the native
  // TypeError it can raise replaced the stream's own outcome and ended the run.
  const encoder = new TextEncoder();
  const queued = [
    { type: "message_start", message: { usage: { input_tokens: 4 } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "bonjour" } },
  ].map((event) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  const reader = {
    async read() {
      const value = queued.shift();
      return value ? { done: false, value } : { done: true, value: undefined };
    },
    cancel: () => Promise.reject(new Error("the connection is already gone")),
    releaseLock: () => {
      throw new TypeError("undefined is not a function");
    },
  };
  const body = { getReader: () => reader } as unknown as ReadableStream<Uint8Array>;
  const result = await processStream(body, undefined, undefined);
  assert.equal(result.content, "bonjour");
});
