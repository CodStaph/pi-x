// ============================================================================
// BM25 token index: the content half of the retriever, without `git grep`.
//
// The first stage used to be eight `git grep -F` patterns. That is not a ranking
// decision but a budget decision: one process call costs ~530 ms for eight
// patterns on this repository, so eight words was all the 800 ms pass could
// afford — and whether the ninth word mattered is never asked. It also made the
// ranking depend on the clock: a slow pass skipped the symbol search entirely
// (measured: ±2 tasks between runs).
//
// This module is a small inverted index with BM25 scoring instead:
//
//   tokenizeSource()   identifier-aware tokens: `useAgentSession` is indexed as
//                      itself *and* as `use`, `agent`, `session`; words are
//                      stemmed with the same stemmer the path matcher uses.
//   scoreTokenQuery()  BM25 over the body field plus a symbol field (the names a
//                      file *declares* are a different question from the words it
//                      mentions), normalised per query so the caller can turn it
//                      into a signal.
//
// Pure: building and querying take plain data. Reading the workspace, caching and
// the warm pass live in token-index-cache.ts.
// ============================================================================

import { extractDefinitions } from "./repo-map";
import { identifierWords, stemTerm, STOPWORDS } from "./terms";

/** Per-token term-frequency cap: one file must not win by repeating a word. */
const MAX_TERM_FREQUENCY = 20;
/** Distinct tokens kept per file; a minified bundle is not a document. */
const MAX_TOKENS_PER_FILE = 4_000;

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
/**
 * The symbol field counts this much against the body field. Declaring a name is
 * stronger evidence than mentioning it: a file that *defines* `draftStore` is the
 * module a question about the draft store is about, while a file that mentions it
 * is a caller.
 */
export const SYMBOL_FIELD_WEIGHT = 1.6;

export interface TokenIndexInput {
  relativePath: string;
  content: string;
  /** Declared names, when the caller already has them (the repo map does). */
  defines?: readonly string[];
}

export interface TokenIndex {
  /**
   * File ordinals are positions in this list, so an index can be extended file
   * by file without renumbering anything (the cache warms a slice per call).
   */
  paths: string[];
  /** stemmed token → (file ordinal → term frequency) */
  postings: Map<string, Map<number, number>>;
  /** Body length in tokens, per file ordinal; 0 = not indexed yet. */
  lengths: number[];
  /** Defined-symbol token → file ordinals that declare it. */
  symbolPostings: Map<string, Set<number>>;
  /** Number of declared symbol tokens, per file ordinal. */
  symbolLengths: number[];
  /** Files whose tokens are in the index. */
  indexed: number;
  totalLength: number;
  totalSymbolLength: number;
}

/** Average body length over the indexed files. */
export function averageLength(index: TokenIndex): number {
  return index.indexed === 0 ? 0 : index.totalLength / index.indexed;
}

/** Average symbol-field length over the indexed files. */
export function averageSymbolLength(index: TokenIndex): number {
  return index.indexed === 0 ? 0 : index.totalSymbolLength / index.indexed;
}

export interface TokenIndexQueryOptions {
  /** Cap on returned files, best first. */
  limit?: number;
}

export interface TokenHit {
  relativePath: string;
  /** BM25 (body + weighted symbol field), before per-query normalisation. */
  score: number;
  /** The part of `score` that came from the symbol field alone. */
  symbolScore: number;
  /** Stemmed query terms this file contains. */
  matched: string[];
}

/** Tokens of one source file, with term frequencies. */
export function tokenizeSource(content: string): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (token: string): void => {
    if (token.length < 2 || token.length > 48) return;
    if (STOPWORDS.has(token)) return;
    if (/^[0-9]+$/.test(token)) return;
    const stem = stemTerm(token);
    if (stem.length < 2 || STOPWORDS.has(stem)) return;
    const next = (counts.get(stem) ?? 0) + 1;
    counts.set(stem, Math.min(MAX_TERM_FREQUENCY, next));
  };

  // Whole words first (so an identifier stays searchable as one token), then the
  // words it is built from (so "session" reaches `useAgentSession`).
  const words = tokenizeTermText(content);
  for (const word of words) {
    add(word);
    if (/[a-z][A-Z]|[A-Z]{2}[a-z]|[_$]/.test(word)) {
      for (const part of identifierWords(word)) add(part);
    }
  }
  if (counts.size > MAX_TOKENS_PER_FILE) {
    // Keep the most frequent tokens: a file with 4 000 distinct tokens is
    // generated, and the tail is noise either way.
    const kept = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_TOKENS_PER_FILE);
    return new Map(kept);
  }
  return counts;
}

/** Split text into lowercase words; CJK runs stay whole (they have no spaces). */
function tokenizeTermText(text: string): string[] {
  return text.match(/[\p{Script=Han}]+|[A-Za-z0-9_$]+/gu) ?? [];
}

/** An empty index whose ordinals already match `paths`. */
export function createTokenIndex(paths: readonly string[]): TokenIndex {
  return {
    paths: [...paths],
    postings: new Map(),
    lengths: paths.map(() => 0),
    symbolPostings: new Map(),
    symbolLengths: paths.map(() => 0),
    indexed: 0,
    totalLength: 0,
    totalSymbolLength: 0,
  };
}

/**
 * Add (or replace) one file's tokens.
 *
 * Idempotent per ordinal: a re-indexed file replaces its own lengths and its
 * symbol-field membership, so a warm pass can run over a changed checkout without
 * rebuilding the whole index.
 */
export function addFileToIndex(
  index: TokenIndex,
  ordinal: number,
  counts: ReadonlyMap<string, number>,
  defines: readonly string[],
): void {
  if (ordinal < 0 || ordinal >= index.paths.length) return;

  // Re-indexing: remove the old contribution of this ordinal.
  if (index.lengths[ordinal] > 0) {
    index.totalLength -= index.lengths[ordinal];
    index.totalSymbolLength -= index.symbolLengths[ordinal] ?? 0;
    index.indexed = Math.max(0, index.indexed - 1);
    for (const [token, bucket] of index.postings) {
      if (!bucket.delete(ordinal)) continue;
      if (bucket.size === 0) index.postings.delete(token);
    }
    for (const [token, bucket] of index.symbolPostings) {
      if (!bucket.delete(ordinal)) continue;
      if (bucket.size === 0) index.symbolPostings.delete(token);
    }
  }

  let length = 0;
  for (const [token, frequency] of counts) {
    length += frequency;
    const bucket = index.postings.get(token);
    if (bucket) bucket.set(ordinal, frequency);
    else index.postings.set(token, new Map([[ordinal, frequency]]));
  }

  const symbols = new Set<string>();
  for (const name of defines) {
    for (const token of symbolTokens(name)) symbols.add(token);
  }
  for (const token of symbols) {
    const bucket = index.symbolPostings.get(token);
    if (bucket) bucket.add(ordinal);
    else index.symbolPostings.set(token, new Set([ordinal]));
  }

  index.lengths[ordinal] = length;
  index.symbolLengths[ordinal] = symbols.size;
  index.totalLength += length;
  index.totalSymbolLength += symbols.size;
  index.indexed += 1;
}

/** Build an index over the given files in one pass (tests, small workspaces). */
export function buildTokenIndex(files: readonly TokenIndexInput[]): TokenIndex {
  const index = createTokenIndex(files.map((file) => file.relativePath));
  files.forEach((file, ordinal) => {
    addFileToIndex(
      index,
      ordinal,
      tokenizeSource(file.content),
      file.defines ?? extractDefinitions(file.content),
    );
  });
  return index;
}

/** Tokens a declared symbol contributes to the symbol field. */
function symbolTokens(name: string): string[] {
  const tokens = [name.toLowerCase(), ...identifierWords(name)];
  return tokens
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token))
    .map((token) => stemTerm(token));
}

/** Query terms → the stemmed tokens the index stores. */
export function queryTokens(terms: readonly string[]): string[] {
  const tokens: string[] = [];
  for (const term of terms) {
    for (const word of tokenizeTermText(term)) {
      const parts = identifierWords(word);
      const candidates = parts.length > 1 ? [word, ...parts] : [word];
      for (const candidate of candidates) {
        if (candidate.length < 2 || STOPWORDS.has(candidate)) continue;
        const stem = stemTerm(candidate);
        if (stem.length < 2 || STOPWORDS.has(stem) || tokens.includes(stem)) continue;
        tokens.push(stem);
      }
    }
  }
  return tokens;
}

/**
 * Rank files against `terms` with BM25 over two fields.
 *
 * `idf` uses the corpus itself, so a term in three files out of 1 400 outweighs
 * one in 400 — the calibration the grep pass had to approximate with a
 * document-frequency counter over its own hit list.
 */
export function scoreTokenQuery(
  index: TokenIndex,
  terms: readonly string[],
  options: TokenIndexQueryOptions = {},
): TokenHit[] {
  const tokens = queryTokens(terms);
  if (tokens.length === 0 || index.paths.length === 0) return [];
  const total = index.paths.length;
  const averageDocumentLength = averageLength(index);
  const averageSymbols = averageSymbolLength(index);
  const bodyScores = new Map<number, number>();
  const symbolScores = new Map<number, number>();
  const matched = new Map<number, Set<string>>();

  const bm25 = (frequency: number, length: number, average: number, df: number): number => {
    if (frequency <= 0 || df <= 0) return 0;
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
    const normalised = average > 0 ? length / average : 1;
    const denominator = frequency + BM25_K1 * (1 - BM25_B + BM25_B * normalised);
    return idf * (frequency * (BM25_K1 + 1)) / denominator;
  };

  for (const token of tokens) {
    const bucket = index.postings.get(token);
    if (bucket && bucket.size > 0) {
      for (const [ordinal, frequency] of bucket) {
        const value = bm25(frequency, index.lengths[ordinal] ?? 0, averageDocumentLength, bucket.size);
        bodyScores.set(ordinal, (bodyScores.get(ordinal) ?? 0) + value);
        const set = matched.get(ordinal);
        if (set) set.add(token);
        else matched.set(ordinal, new Set([token]));
      }
    }
    const symbols = index.symbolPostings.get(token);
    if (!symbols || symbols.size === 0) continue;
    for (const ordinal of symbols) {
      const value = bm25(1, index.symbolLengths[ordinal] ?? 0, averageSymbols, symbols.size);
      symbolScores.set(ordinal, (symbolScores.get(ordinal) ?? 0) + value);
      const set = matched.get(ordinal);
      if (set) set.add(token);
      else matched.set(ordinal, new Set([token]));
    }
  }

  const hits: TokenHit[] = [];
  for (const ordinal of new Set([...bodyScores.keys(), ...symbolScores.keys()])) {
    const body = bodyScores.get(ordinal) ?? 0;
    const symbol = symbolScores.get(ordinal) ?? 0;
    hits.push({
      relativePath: index.paths[ordinal],
      score: body + symbol * SYMBOL_FIELD_WEIGHT,
      symbolScore: symbol,
      matched: [...(matched.get(ordinal) ?? [])],
    });
  }
  hits.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath));
  const limit = Math.max(1, options.limit ?? 400);
  return hits.slice(0, limit);
}

export interface CoverageHit {
  relativePath: string;
  /** Share of the request's IDF mass this file covers, 0..1. */
  coverage: number;
  /** Stems of the query terms present in the file or among its declarations. */
  matched: string[];
}

/**
 * How much of the request a file covers, over its *whole* text.
 *
 * The second stage used to answer this by reading the heads of the top 18 files
 * (96 KiB each, ~150 ms of the budget). The index already holds the term
 * frequencies for every file, so the same question — "does this file talk about
 * what the request talks about" — is answered exactly, for a much wider pool, and
 * without a single read. Coverage is the share of the query's IDF mass present,
 * so a rare word counts more than "session", and a long file gains nothing by
 * being long (unlike a term count).
 */
export function coverageScores(
  index: TokenIndex,
  terms: readonly string[],
  options: { pool?: readonly string[]; limit?: number; minCoverage?: number } = {},
): CoverageHit[] {
  const tokens = queryTokens(terms);
  if (tokens.length === 0 || index.paths.length === 0) return [];

  const ordinals = new Map<string, number>();
  index.paths.forEach((path, ordinal) => ordinals.set(path, ordinal));
  const pool = options.pool
    ? options.pool.map((path) => ordinals.get(path)).filter((ordinal): ordinal is number => ordinal !== undefined)
    : index.paths.map((_path, ordinal) => ordinal);
  if (pool.length === 0) return [];

  // IDF over the whole corpus: the query's own mass, and how much a candidate
  // covers of it.
  let totalMass = 0;
  const idf = new Map<string, number>();
  for (const token of tokens) {
    const df = index.postings.get(token)?.size ?? 0;
    const value = df > 0 ? Math.log(1 + (index.paths.length - df + 0.5) / (df + 0.5)) : 0;
    idf.set(token, value);
    totalMass += value;
  }
  if (totalMass <= 0) return [];

  const hits: CoverageHit[] = [];
  for (const ordinal of pool) {
    const path = index.paths[ordinal];
    if (!path) continue;
    let covered = 0;
    const matched: string[] = [];
    for (const token of tokens) {
      const inBody = (index.postings.get(token)?.get(ordinal) ?? 0) > 0;
      const inSymbols = index.symbolPostings.get(token)?.has(ordinal) === true;
      if (!inBody && !inSymbols) continue;
      covered += idf.get(token) ?? 0;
      matched.push(token);
    }
    if (matched.length === 0) continue;
    const coverage = covered / totalMass;
    if (coverage < (options.minCoverage ?? 0)) continue;
    hits.push({ relativePath: path, coverage, matched });
  }

  hits.sort((a, b) => b.coverage - a.coverage || a.relativePath.localeCompare(b.relativePath));
  return hits.slice(0, Math.max(1, options.limit ?? 60));
}

/**
 * How much each query token can discriminate, from the corpus it will be matched
 * against: `1` for a term almost nothing contains, lower for one every file has.
 *
 * The text-evidence stage uses these so that a declaration matching "session"
 * (hundreds of files) does not count as much as one matching "liveness" (two).
 */
export function queryTermWeights(index: TokenIndex, terms: readonly string[]): Map<string, number> {
  const tokens = queryTokens(terms);
  const weights = new Map<string, number>();
  if (tokens.length === 0) return weights;
  const total = Math.max(1, index.paths.length);
  let max = 0;
  const raw = new Map<string, number>();
  for (const token of tokens) {
    const df = index.postings.get(token)?.size ?? 0;
    const value = Math.log(1 + (total - df + 0.5) / (df + 0.5));
    raw.set(token, value);
    if (value > max) max = value;
  }
  for (const [token, value] of raw) weights.set(token, max > 0 ? value / max : 0);
  return weights;
}
