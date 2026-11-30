/**
 * The two numbers that keep a full-text query cheap on the main thread.
 *
 * FTS5 pays per term, and a term list built from a whole message is unbounded: one pasted message
 * of 67 217 characters produced 10 596 terms, and the synchronous query behind them froze the
 * entire instance for six minutes (2026-11-30, two panics, same thread). The head of a message
 * carries its intent, so the scan stops at a few kilobytes and a few dozen distinct terms; a short
 * query, which is what nearly every caller sends, is not touched at all.
 */
export const FTS_QUERY_MAX_CHARS = 4096;
export const FTS_QUERY_MAX_TERMS = 32;

const TOKEN = /[\p{L}\p{N}_]+/gu;

export interface FtsQueryLimits {
  maxChars?: number;
  maxTerms?: number;
}

/**
 * The distinct terms of `raw`, head-first, bounded. Deduplicated because repeating a term in an OR
 * changes nothing but the cost, and a long text repeats itself.
 */
export function ftsTerms(raw: string, limits: FtsQueryLimits = {}): string[] {
  const maxChars = limits.maxChars ?? FTS_QUERY_MAX_CHARS;
  const maxTerms = limits.maxTerms ?? FTS_QUERY_MAX_TERMS;
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const match of raw.slice(0, maxChars).toLowerCase().matchAll(TOKEN)) {
    const term = match[0] as string;
    if (term.length < 2 || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

/** An arbitrary text as a safe FTS5 MATCH expression: an OR of quoted terms. */
export function toFtsQuery(raw: string, limits?: FtsQueryLimits): string {
  return ftsTerms(raw, limits)
    .map((term) => `"${term}"`)
    .join(" OR ");
}

/**
 * How many ranked rowids to pull out of a virtual table before the caller's own filters run.
 *
 * The ranking has to happen inside the virtual table (`ORDER BY rank` there, join afterwards):
 * with the join in the same SELECT, SQLite evaluates `bm25()` for every matched row of every term,
 * which measured 163 ms per ten terms against a 3 177-entry store -- half a second for an ordinary
 * sentence, minutes for a pasted one. Ranked inside and joined on rowid, the same query is 3 ms.
 * These candidates are rowids only, so over-fetching costs nothing; the caller still filters
 * (superseded entries, platform, dates) and applies its own LIMIT.
 */
export function ftsCandidateLimit(limit: number, multiplier = 20): number {
  return limit * multiplier;
}
