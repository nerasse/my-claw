/**
 * Where a run goes when its provider fails: the owner's own configuration, read in order.
 *
 * No new setting is involved -- a tag's route *is* a chain, and an agent's default is the fallback
 * for a run that is not on one. What is pinned here is the order, and the one case that must stay
 * empty: a run already on its default has no target, because the target would be the model that
 * just failed.
 */

import { test } from "bun:test";
import assert from "node:assert/strict";
import { providerFallbackTargets, routeProvidersOf } from "../../src/llm/provider-fallback.ts";
import type { MyClawConfig } from "../../src/core/config.ts";

function config(): MyClawConfig {
  return {
    whitelist: [], blacklist: [], channels: {},
    llm: {
      providers: {
        litellm: { baseUrl: "https://litellm.local/v1" },
        anthropic: { type: "anthropic" },
      },
      models: [
        { id: "mimo", label: "Mimo", provider: "litellm" },
        { id: "claude-sonnet-5", label: "Sonnet", provider: "anthropic" },
        { id: "claude-opus-5", label: "Opus", provider: "anthropic" },
      ],
      defaultProvider: "litellm",
      defaultModel: "mimo",
    },
    agents: {}, memory: { enabled: false },
  };
}

const attempted = (models: string[] = []) => new Set(models);

test("a run on a non-default model falls back to the configured default", () => {
  const targets = providerFallbackTargets({
    config: config(),
    agent: "main",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  assert.deepEqual(targets.map((t) => t.model), ["mimo"]);
  assert.equal(targets[0]?.label, "configured default");
  assert.equal(targets[0]?.config.provider, "litellm");
});

test("a run already on its default has nowhere to go", () => {
  // The target would be the model that just failed: a reroute to it is a retry, and the retry
  // schedule is the thing that owns retries.
  const targets = providerFallbackTargets({
    config: config(),
    agent: "main",
    current: { model: "mimo", provider: "litellm" },
    hasImages: false,
    attempted: attempted(["mimo"]),
  });
  assert.deepEqual(targets, []);
});

test("a route walks what is left of it, in order, then the global default when it says so", () => {
  const route = {
    tag: "Cheap",
    candidates: [
      { model: "claude-sonnet-5", effort: "max" as const, contextCap: 120000 },
      { model: "claude-opus-5" },
    ],
    fallbackToGlobalDefault: true,
    selectedIndex: 0,
  };
  const targets = providerFallbackTargets({
    config: config(),
    agent: "main",
    route,
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  // The selected candidate is skipped -- it is the one that just failed -- and the tag's own
  // global default comes last, after the route is exhausted.
  assert.deepEqual(targets.map((t) => t.model), ["claude-opus-5", "mimo"]);
  assert.equal(targets[0]?.label, "Cheap route candidate 2");
  assert.equal(targets[0]?.config.effort, undefined);
  assert.equal(targets[1]?.label, "Cheap global default");
});

/**
 * The candidate a fallback adopts carries its route cap, and the tag's when it does not -- the
 * same merge the selected candidate gets at resolution.
 *
 * The effort always travelled; the cap did not, so a tag pinned at 720k answered on the adopted
 * model's declared window whole (1050k), and the note said so (owner, 2026-11-29).
 */
test("an adopted route candidate keeps the context cap the route named", () => {
  const cfg = config();
  cfg.tags = { Quota: { route: [{ model: "claude-sonnet-5" }, { model: "claude-opus-5", contextCap: 720000 }], fallbackToGlobalDefault: true } };
  const targets = providerFallbackTargets({
    config: cfg,
    agent: "main",
    tagRef: "tag:Quota",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  assert.equal(targets[0]?.config.contextCapOverride, 720000, "the candidate's own cap");

  const fromTag = providerFallbackTargets({
    config: { ...cfg, tags: { Quota: { route: [{ model: "claude-sonnet-5" }, { model: "claude-opus-5" }], contextCap: 480000, fallbackToGlobalDefault: true } } } as MyClawConfig,
    agent: "main",
    tagRef: "tag:Quota",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  assert.equal(fromTag[0]?.config.contextCapOverride, 480000, "the tag's cap when the candidate names none");

  const globalStep = providerFallbackTargets({
    config: cfg,
    agent: "main",
    tagRef: "tag:Quota",
    current: { model: "claude-opus-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-opus-5"]),
  });
  assert.equal(globalStep[0]?.config.contextCapOverride, undefined, "the global default is not the tag and carries no cap of its");
});

test("a global default already on the route is not tried twice", () => {
  // It used to come back as a last target after the route had tried it: a second go at a model
  // that just failed is a retry, and the retry schedule is what owns retries.
  const route = { tag: "Cheap", candidates: [{ model: "claude-sonnet-5" }, { model: "mimo" }], fallbackToGlobalDefault: true, selectedIndex: 0 };
  const targets = providerFallbackTargets({
    config: config(), agent: "main", route,
    current: { model: "claude-sonnet-5", provider: "anthropic" }, hasImages: false, attempted: attempted(["claude-sonnet-5"]),
  });
  assert.deepEqual(targets.map((t) => t.model), ["mimo"]);
});

test("off its route, a run whose agent default is a tag falls back along the whole route", () => {
  // A volet spawned on a model of its own (mimo) with `general` on tag:Medium. Only the route's
  // first candidate used to be offered, and the volet died once it failed too, opus unused.
  const cfg = config();
  cfg.tags = { Medium: { route: [{ model: "claude-sonnet-5" }, { model: "mimo" }, { model: "claude-opus-5" }], fallbackToGlobalDefault: true } };
  cfg.agents = { general: { llm: { defaultModel: "tag:Medium" } } } as MyClawConfig["agents"];
  const targets = providerFallbackTargets({
    config: cfg, agent: "general",
    current: { model: "mimo", provider: "litellm" }, hasImages: false, attempted: attempted(["mimo"]),
  });
  assert.deepEqual(targets.map((t) => t.model), ["claude-sonnet-5", "claude-opus-5"]);
  assert.deepEqual(targets.map((t) => t.label), ["Medium route candidate 1", "Medium route candidate 3"]);
});

test("a candidate the resolver refuses is skipped, not fatal", () => {
  const route = {
    tag: "Cheap",
    candidates: [{ model: "ghost-model" }, { model: "mimo" }],
    fallbackToGlobalDefault: false,
    selectedIndex: 0,
    unavailableIndices: [],
  };
  const targets = providerFallbackTargets({
    config: config(),
    agent: "main",
    route,
    current: { model: "ghost-model" },
    hasImages: false,
    attempted: attempted(["ghost-model"]),
  });
  assert.deepEqual(targets.map((t) => t.model), ["mimo"]);
});

test("a model the run already tried is never handed back", () => {
  const targets = providerFallbackTargets({
    config: config(),
    agent: "main",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5", "mimo"]),
  });
  assert.deepEqual(targets, []);
});

/**
 * The route the conversation picked, when the run did not carry it.
 *
 * Measured 2026-10-27: a chat pinned on `tag:CubeFlowSol` -- two ChatGPT subscriptions -- spent the
 * first account's quota, and the run answered on `Medium`'s first candidate instead of the tag's own
 * second account. `chatgpt-3` answered fine ninety seconds later, so the target had been there and
 * was simply not looked at.
 *
 * `RunModel.route` is what the walk wants, and it does not always survive the trip: the dispatcher
 * hands the bridge the concrete winner as a forced model (which resolves to no tag), and a sub-agent
 * hands it a resolved config. Both lose the route; what the conversation picked does not.
 */
test("a tag still names the chain when the run arrives without its route", () => {
  const cfg = config();
  cfg.tags = {
    TwoAccounts: {
      route: [{ model: "claude-sonnet-5" }, { model: "claude-opus-5" }],
      fallbackToGlobalDefault: false,
    },
  };
  const targets = providerFallbackTargets({
    config: cfg,
    agent: "main",
    tagRef: "tag:TwoAccounts",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  // The tag's own second candidate, never the global default: the tag does not say so.
  assert.deepEqual(targets.map((t) => t.model), ["claude-opus-5"]);
  assert.equal(targets[0]?.label, "TwoAccounts route candidate 2");
});

test("a run that left its tag is not dragged back onto it", () => {
  // The preflight already fell through this tag to the global default (both candidates were
  // unavailable before the run). Walking the route now would retry a model the resolver refused.
  const cfg = config();
  cfg.tags = { TwoAccounts: { route: [{ model: "claude-sonnet-5" }, { model: "claude-opus-5" }] } };
  const targets = providerFallbackTargets({
    config: cfg,
    agent: "main",
    tagRef: "tag:TwoAccounts",
    current: { model: "mimo", provider: "litellm" },
    hasImages: false,
    attempted: attempted(["mimo"]),
  });
  assert.deepEqual(targets, []);
});

test("a deleted tag leaves the run on the ordinary chain", () => {
  const targets = providerFallbackTargets({
    config: config(),
    agent: "main",
    tagRef: "tag:Gone",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  assert.deepEqual(targets.map((t) => t.model), ["mimo"]);
  assert.equal(targets[0]?.label, "configured default");
});

test("the route wins over the tag reference when both are present", () => {
  // The resolved route knows things the stored pick does not: which candidates the preflight judged
  // unavailable, and where the effort and ceiling come from.
  const cfg = config();
  cfg.tags = {
    Cheap: { route: [{ model: "claude-sonnet-5" }, { model: "mimo" }, { model: "claude-opus-5" }] },
    Other: { route: [{ model: "claude-opus-5" }] },
  };
  const targets = providerFallbackTargets({
    config: cfg,
    agent: "main",
    route: { tag: "Cheap", candidates: [{ model: "claude-sonnet-5" }, { model: "mimo" }], fallbackToGlobalDefault: false, selectedIndex: 0 },
    tagRef: "tag:Other",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  assert.deepEqual(targets.map((t) => t.model), ["mimo"]);
});

/**
 * Which targets are the run's own route, and which are siblings -- docs/quota-retry.md.
 *
 * A conversation that asked to wait out its wall still walks the list it wrote: the tag it picked
 * or pinned is the model, in order, and the wait is for when nothing in that list is left. What it
 * refuses is a model the pick never named, so the two have to be tellable apart here rather than by
 * reading a label.
 */
test("a route's candidates are marked as the run's own route, a sibling is not", () => {
  const cfg = config();
  cfg.tags = { Route: { route: [{ model: "claude-opus-5" }, { model: "claude-sonnet-5" }] } };
  const targets = providerFallbackTargets({
    config: cfg,
    agent: "main",
    route: { tag: "Route", candidates: [{ model: "claude-opus-5" }, { model: "claude-sonnet-5" }], fallbackToGlobalDefault: false, selectedIndex: 0 },
    current: { model: "claude-opus-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-opus-5"]),
  });
  assert.deepEqual(targets.map((t) => [t.model, t.fromRoute]), [["claude-sonnet-5", true]]);
});

test("the tag's global default is part of the route it belongs to", () => {
  const cfg = config();
  cfg.tags = { Route: { route: [{ model: "claude-opus-5" }], fallbackToGlobalDefault: true } };
  const targets = providerFallbackTargets({
    config: cfg,
    agent: "main",
    tagRef: "tag:Route",
    current: { model: "claude-opus-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-opus-5"]),
  });
  assert.deepEqual(targets.map((t) => [t.model, t.fromRoute]), [["mimo", true]]);
});

test("the agent's own pin is a sibling, never the run's route", () => {
  // A run that left the agent's pin on purpose -- a spawn `model` -- must not be walked back onto
  // it when the owner's conversation asked to wait out a wall.
  const cfg = config();
  cfg.tags = { Pinned: { route: [{ model: "claude-opus-5" }, { model: "claude-sonnet-5" }] } };
  cfg.agents = { orchestrator: { llm: { defaultModel: "tag:Pinned" } } };
  const targets = providerFallbackTargets({
    config: cfg,
    agent: "orchestrator",
    current: { model: "claude-sonnet-5", provider: "anthropic" },
    hasImages: false,
    attempted: attempted(["claude-sonnet-5"]),
  });
  assert.ok(targets.length > 0);
  assert.deepEqual(targets.filter((t) => t.fromRoute), [], "nothing here is the run's own route");
});

test("a route's providers are all of them, in the order the owner wrote them", () => {
  // Measured 2026-11-11: a Siphon tag with two Claude accounts armed its wait from the account the
  // run died on, because only the providers it had *called* reached the arm. A resumed run starts on
  // the candidate it was left on, so the account it never called this time is exactly the one the
  // wait has to ask. The route is the answer, not the walk.
  const route = {
    tag: "Fable",
    candidates: [{ model: "anthropic/claude-fable-5-2" }, { model: "claude-2/claude-fable-5-2" }],
    fallbackToGlobalDefault: false,
    selectedIndex: 1,
  };
  const two = config();
  two.llm!.providers = { ...two.llm!.providers, "claude-2": { type: "anthropic" } };
  assert.deepEqual(routeProvidersOf(two, route), ["anthropic", "claude-2"]);
});

test("a candidate with no provider of its own is read as the config's default", () => {
  const route = { tag: "Cheap", candidates: [{ model: "mimo" }, { model: "claude-opus-5" }], fallbackToGlobalDefault: false, selectedIndex: 0 };
  assert.deepEqual(routeProvidersOf(config(), route), ["litellm", "anthropic"]);
});

test("no route has no provider to ask", () => {
  assert.deepEqual(routeProvidersOf(config(), undefined), []);
});
