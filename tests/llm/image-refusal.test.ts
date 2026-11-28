/**
 * A model that cannot read a picture must never be sent one.
 *
 * Two ways it happens. The table says the model has no vision (`vision: false`, what Mistral
 * publishes per model and what models.dev mirrors): the request is built without the image part,
 * before the endpoint can refuse it. Or the table says nothing and the endpoint answers 400
 * "Image input is not enabled for this model": the call is replayed with the image replaced by a
 * line, and the refusal is remembered so the same model is never sent an image again in this
 * process. Measured 2026-11-28 on `mistral_vibe/zai-glm-5-3`, which killed a seventeen-minute run
 * at its sixty-eighth tool call.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chatCompletion } from "../../src/llm/provider.ts";
import { resetLearnedRepairs } from "../../src/llm/request-repair.ts";
import type { ChatMessage } from "../../src/llm/provider.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

const base = { baseUrl: "https://api.example.test/v1", apiKey: "k" };
const IMAGE_REFUSAL = "Image input is not enabled for this model";

const withImage: ChatMessage[] = [
  { role: "system", content: "SYS" },
  {
    role: "user",
    content: [
      { type: "text", text: "look at this" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ],
  },
];

type Capture = Array<Record<string, unknown>>;

const handles: Array<{ restore(): void }> = [];

function scriptedFetch(script: Array<() => Response>): Capture {
  const bodies: Capture = [];
  handles.push(
    mockFetch(async (_url?: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const next = script.shift();
      if (!next) throw new Error("fetch called more times than the script allows");
      return next();
    }),
  );
  return bodies;
}

function refused(detail = IMAGE_REFUSAL): Response {
  return new Response(JSON.stringify({ error: { message: detail } }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });
}

function ok(content = "hello"): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Every image_url the wire body carries, wherever it sits. */
function imagesOnTheWire(body: Record<string, unknown>): number {
  const messages = Array.isArray(body["messages"]) ? (body["messages"] as Array<{ content: unknown }>) : [];
  return messages.reduce((count, message) => {
    if (!Array.isArray(message.content)) return count;
    return count + message.content.filter((part) => (part as { type?: string }).type === "image_url").length;
  }, 0);
}

function textOnTheWire(body: Record<string, unknown>): string {
  const messages = Array.isArray(body["messages"]) ? (body["messages"] as Array<{ content: unknown }>) : [];
  return messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content) }]))
    .filter((part) => (part as { type?: string }).type === "text")
    .map((part) => (part as { text: string }).text)
    .join("\n");
}

beforeEach(() => {
  resetLearnedRepairs();
});

afterEach(() => {
  for (const handle of handles.splice(0)) handle.restore();
  resetLearnedRepairs();
});

describe("a model declared without vision", () => {
  test("receives no image part and a line saying it was not attached", async () => {
    const bodies = scriptedFetch([() => ok("fine")]);
    const response = await chatCompletion({ ...base, model: "blind", vision: false }, withImage);

    expect(response.content).toBe("fine");
    expect(bodies.length).toBe(1);
    expect(imagesOnTheWire(bodies[0]!)).toBe(0);
    expect(textOnTheWire(bodies[0]!)).toContain("look at this");
    expect(textOnTheWire(bodies[0]!)).toContain("image not attached");
  });

  test("still gets its images when it is not the model being asked", async () => {
    const bodies = scriptedFetch([() => ok("seen")]);
    await chatCompletion({ ...base, model: "seeing", vision: true }, withImage);

    expect(imagesOnTheWire(bodies[0]!)).toBe(1);
  });
});

describe("a model that refuses images on the call", () => {
  test("is replayed without them, and the text around them survives", async () => {
    const bodies = scriptedFetch([() => refused(), () => ok("read the text")]);
    const response = await chatCompletion({ ...base, model: "unknown" }, withImage);

    expect(response.content).toBe("read the text");
    expect(bodies.length).toBe(2);
    expect(imagesOnTheWire(bodies[0]!)).toBe(1);
    expect(imagesOnTheWire(bodies[1]!)).toBe(0);
    expect(textOnTheWire(bodies[1]!)).toContain("look at this");
    expect(textOnTheWire(bodies[1]!)).toContain("image not attached");
  });

  test("the next call to the same model starts already stripped, with no refusal", async () => {
    const bodies = scriptedFetch([() => refused(), () => ok("first"), () => ok("second")]);
    await chatCompletion({ ...base, model: "unknown" }, withImage);
    await chatCompletion({ ...base, model: "unknown" }, withImage);

    expect(bodies.length).toBe(3);
    expect(imagesOnTheWire(bodies[2]!)).toBe(0);
  });

  test("another model on the same endpoint still gets its images", async () => {
    const bodies = scriptedFetch([() => refused(), () => ok("stripped"), () => ok("seen")]);
    await chatCompletion({ ...base, model: "unknown" }, withImage);
    await chatCompletion({ ...base, model: "other-model" }, withImage);

    expect(bodies.length).toBe(3);
    expect(imagesOnTheWire(bodies[2]!)).toBe(1);
  });

  test("a refusal that is not about images is still thrown as itself", async () => {
    const bodies = scriptedFetch([() => refused("something we have never seen")]);
    await expect(chatCompletion({ ...base, model: "unknown" }, withImage)).rejects.toThrow(/never seen/);
    expect(bodies.length).toBe(1);
  });
});
