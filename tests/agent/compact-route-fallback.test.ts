/**
 * The summarizer walks the chain the session is on.
 *
 * It used to resolve one model and call it once: a tag whose first account was out of quota turned
 * every compaction into an HTTP 429 while the second account sat idle, where the same run would
 * have answered on it (measured 2026-11-02, error `HTTP 429 -- You've exceeded your subscription
 * rate limits` on a two-account tag). A run walks `providerFallbackTargets` on a provider failure;
 * a compaction is the same call and takes the same walk, on the same list.
 */

import { test, afterEach } from "bun:test";
import assert from "node:assert/strict";
import { compactSession } from "../../src/sessions/compaction.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { sseFromCompletion, sseResponse } from "../helpers/sse.ts";
import { saveSessionWithLog, type SessionLogSetup } from "../helpers/session-log.ts";
import type { MyClawConfig } from "../../src/core/config.ts";
import type { LegacySessionData } from "../../src/sessions/store.ts";

let logSetup: SessionLogSetup | undefined;

afterEach(async () => {
  await logSetup?.cleanup();
  logSetup = undefined;
});

const SESSION_ID = "my-claw-app/thread/neras/compact-route";

function config(): MyClawConfig {
  return {
    whitelist: [], blacklist: [], channels: {},
    llm: {
      // Two plain OpenAI-compatible endpoints: the route is what is under test, not a subscription
      // sign-in a unit test cannot produce.
      providers: {
        alpha: { baseUrl: "https://alpha.local/v1" },
        beta: { baseUrl: "https://beta.local/v1" },
      },
      models: [
        { id: "alpha-1", label: "Alpha", provider: "alpha" },
        { id: "beta-1", label: "Beta", provider: "beta" },
      ],
      defaultProvider: "beta",
      defaultModel: "beta-1",
      providerRetry: { delaysMs: [1] },
    },
    agents: {},
    tags: { TwoAccounts: { route: [{ model: "alpha-1" }, { model: "beta-1" }] } },
    // A handful of short entries: the default verbatim tail would swallow the whole fixture.
    context: { autoCompact: { tailTokens: 40 } },
  } as unknown as MyClawConfig;
}

const SUMMARY = `1. What the owner asked 2. What was built ${"and the rest of it ".repeat(5)}`;

function sessionWithLog(quotaRetry?: boolean, modelOverride = "tag:TwoAccounts", pin?: string): Promise<LegacySessionData> {
  const now = new Date().toISOString();
  const data: LegacySessionData = {
    id: SESSION_ID,
    platform: "my-claw-app",
    chatType: "dm",
    createdAt: now,
    lastActiveAt: now,
    messages: [],
    modelOverride,
    ...(pin ? { pinModel: pin } : {}),
    ...(quotaRetry ? { quotaRetry: { enabled: true } } : {}),
  };
  return (async () => {
    logSetup = await saveSessionWithLog(SESSION_ID, data);
    for (let i = 0; i < 14; i++) {
      if (i % 2 === 0) logSetup.log.append({ type: "user", prompt: true, text: `turn ${i} ${"filler ".repeat(20)}` });
      else logSetup.log.append({ type: "phase", prompt: true, text: `turn ${i} ${"filler ".repeat(20)}`, runId: `r${i}` });
    }
    await logSetup.log.flush();
    return data;
  })();
}

function modelOf(init: RequestInit | undefined): string {
  const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
  return body.model ?? "unknown";
}

function spentPlan(): Response {
  return new Response(
    JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }),
    { status: 429, headers: { "Content-Type": "application/json" } },
  );
}

test("a tag whose first account is spent is summarized on its second", async () => {
  const models: string[] = [];
  const mock = mockFetch(async (_input, init) => {
    const model = modelOf(init);
    models.push(model);
    if (model === "alpha-1") return spentPlan();
    return sseFromCompletion({ choices: [{ message: { content: SUMMARY } }], usage: {} });
  });
  try {
    const result = await compactSession(config(), await sessionWithLog());
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(models, ["alpha-1", "beta-1"], "one request to the wall, then the next account");
  } finally {
    mock.restore();
  }
});

/**
 * The switch outranks the run's *siblings*, never the route the owner wrote -- docs/quota-retry.md,
 * "The switch outranks the fallback, not the route".
 *
 * Refusing the walk as soon as the switch was on is the loop the owner hit on 2026-11-29: a thread
 * on `tag:Quota` compacted against its spent first account, the wait re-armed "now" because the
 * second account had room, the next run died on the first one again -- one run per tick, for ever.
 * The switch refuses the models the pick never named, not the ones it did.
 */
test("with the quota switch on, a wall still moves along the route", async () => {
  const models: string[] = [];
  const mock = mockFetch(async (_input, init) => {
    const model = modelOf(init);
    models.push(model);
    if (model === "alpha-1") return spentPlan();
    return sseFromCompletion({ choices: [{ message: { content: SUMMARY } }], usage: {} });
  });
  try {
    const result = await compactSession(config(), await sessionWithLog(true));
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(models, ["alpha-1", "beta-1"], "the route first, switch or not");
  } finally {
    mock.restore();
  }
});

/**
 * A route that is spent end to end is where the pass stops and the wait begins: the run ends on the
 * wall, parks, and compacts its own start when it resumes (owner, 2026-11-22).
 */
test("with the quota switch on, a spent route parks the pass instead of answering elsewhere", async () => {
  const models: string[] = [];
  const mock = mockFetch(async (_input, init) => {
    models.push(modelOf(init));
    return spentPlan();
  });
  try {
    const result = await compactSession(config(), await sessionWithLog(true));
    assert.equal(result.ok, false);
    assert.equal(result.retryableQuota, true);
    assert.match(result.reason ?? "", /Compaction error/);
    assert.deepEqual(models, ["alpha-1", "beta-1"], "every candidate of the route, and then the wall");
    // The wait asks the chain that could have written the summary, not only the account that
    // refused: a compaction wall on one account parked the thread behind its own week while a
    // ChatGPT week reopened first (2026-11-23).
    const cause = result.cause as { provider?: string; providers?: string[] };
    assert.equal(cause.provider, "beta");
    assert.deepEqual(cause.providers, ["alpha", "beta"]);
  } finally {
    mock.restore();
  }
});

/** Off the route, the only target left is a sibling the switch refuses. */
test("with the quota switch on, a sibling off the route is never borrowed", async () => {
  const models: string[] = [];
  const mock = mockFetch(async (_input, init) => {
    models.push(modelOf(init));
    return spentPlan();
  });
  try {
    const result = await compactSession(config(), await sessionWithLog(true, "alpha-1"));
    assert.equal(result.ok, false);
    assert.equal(result.retryableQuota, true);
    assert.deepEqual(models, ["alpha-1"], "the default beta-1 is not on the pick, so it is not asked");
  } finally {
    mock.restore();
  }
});

test("a Siphon pin on a tag walks the route before it waits", async () => {
  // The pin is the same decision said once for the whole tree (docs/siphon.md), so the summarizer
  // takes the same walk: the pin rules out a sibling, never the route it names.
  const models: string[] = [];
  const mock = mockFetch(async (_input, init) => {
    const model = modelOf(init);
    models.push(model);
    if (model === "alpha-1") return spentPlan();
    return sseFromCompletion({ choices: [{ message: { content: SUMMARY } }], usage: {} });
  });
  try {
    const result = await compactSession(config(), await sessionWithLog(false, "tag:TwoAccounts", "tag:TwoAccounts"));
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(models, ["alpha-1", "beta-1"]);
  } finally {
    mock.restore();
  }
});

/** The pin is the chat's model for the compaction too, over a stale pick (owner, 2026-11-29). */
test("a Siphon pin moves the summarizer off the conversation's pick", async () => {
  const models: string[] = [];
  const mock = mockFetch(async (_input, init) => {
    models.push(modelOf(init));
    return sseFromCompletion({ choices: [{ message: { content: SUMMARY } }], usage: {} });
  });
  try {
    const result = await compactSession(config(), await sessionWithLog(false, "beta-1", "alpha-1"));
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(models, ["alpha-1"], "the pin outranks the pick, exactly as it does for a run");
  } finally {
    mock.restore();
  }
});

/** A model that answered badly is not a provider failure: another model would write the same absence. */
test("an empty summary does not walk the route", async () => {
  const models: string[] = [];
  const mock = mockFetch(async (_input, init) => {
    models.push(modelOf(init));
    return sseResponse("");
  });
  try {
    const result = await compactSession(config(), await sessionWithLog());
    assert.equal(result.ok, false);
    assert.ok(!models.includes("beta-1"), `the route must not be walked: ${models.join(",")}`);
  } finally {
    mock.restore();
  }
});
