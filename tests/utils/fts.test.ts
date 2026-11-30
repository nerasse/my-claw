import { test, expect } from "bun:test";
import {
  FTS_QUERY_MAX_CHARS,
  FTS_QUERY_MAX_TERMS,
  ftsCandidateLimit,
  ftsTerms,
  toFtsQuery,
} from "../../src/utils/fts.ts";

test("tokens are lowered, deduplicated and kept head-first", () => {
  expect(ftsTerms("Alpha alpha BETA beta gamma")).toEqual(["alpha", "beta", "gamma"]);
});

test("single characters and punctuation are not terms", () => {
  expect(ftsTerms("a b c, d! e? f-g 42")).toEqual(["42"]);
  expect(toFtsQuery("!!! ... ---")).toBe("");
});

test("quotes and FTS syntax in the input cannot reach the expression", () => {
  expect(toFtsQuery('" OR * NEAR(evil) "')).toBe('"or" OR "near" OR "evil"');
});

test("the expression stops at the term cap, the tail of a long text is not scanned", () => {
  const pasted = `${"alpha ".repeat(5000)}${"zulu ".repeat(5000)}`;
  const terms = ftsTerms(pasted);
  expect(terms.length).toBeLessThanOrEqual(FTS_QUERY_MAX_TERMS);
  expect(terms).not.toContain("zulu");
});

test("only the head of a long text is tokenized", () => {
  expect(ftsTerms(`needle ${"!".repeat(200)}`, { maxChars: 64 })).toEqual(["needle"]);
  expect(ftsTerms(`${"!".repeat(200)} needle`, { maxChars: 64 })).toEqual([]);
});

test("a short query is untouched by the limits", () => {
  expect(toFtsQuery("how does the deployment pipeline work")).toBe(
    '"how" OR "does" OR "the" OR "deployment" OR "pipeline" OR "work"',
  );
});

test("candidates scale with the requested limit", () => {
  expect(ftsCandidateLimit(20)).toBe(400);
  expect(ftsCandidateLimit(5, 4)).toBe(20);
});
