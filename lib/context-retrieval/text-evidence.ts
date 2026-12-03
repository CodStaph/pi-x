// ============================================================================
// Text evidence that needs the file itself: proximity and declarations.
//
// BM25 and coverage answer "does this file contain these words". They cannot
// answer the two questions that separate a file which *mentions* the request
// from the file the request is about:
//
//   phrase        are the words next to each other? "scroll" and "restore" three
//                 paragraphs apart is a different claim from `scrollRestore`.
//   declaration   does the file *declare* something named after the request?
//                 `lib/draft-store.ts` declares `loadDraft`; `components/
//                 ChatWindow.tsx` only calls it.
//
// Both read the text, so they run on a narrow pool (the top of the ranking), not
// on the whole workspace. Pure: the caller supplies the documents.
// ============================================================================

import { extractDeclarationLines } from "./repo-map";
import { queryTokens } from "./token-index";

export interface TextDocument {
  relativePath: string;
  content: string;
}

export interface PhraseOptions {
  /** Tokens between two query words for them to count as a phrase (default 6). */
  window?: number;
  /** Most adjacent pairs considered (default 8). */
  maxPairs?: number;
}

export interface DeclarationOptions {
  /** Most declared names inspected per file (default 400). */
  maxNames?: number;
  /**
   * Per-token discrimination (0..1), from the corpus. A match on a word every file
   * contains says less than one on a word two files contain, which is the
   * difference between "this file mentions the subsystem" and "this file is the
   * subsystem".
   */
  weights?: ReadonlyMap<string, number>;
}

/**
 * Stemmed token → the token positions it occupies.
 *
 * The stemmer runs once per *distinct* word: a 64 KiB head has ~10 000 words but
 * far fewer unique ones, and this is on the hot path of the pass.
 */
function tokenPositions(content: string): Map<string, number[]> {
  const positions = new Map<string, number[]>();
  const memo = new Map<string, string[]>();
  const words = content.match(/[A-Za-z][A-Za-z0-9_$]*/g) ?? [];
  words.forEach((raw, position) => {
    const lower = raw.toLowerCase();
    let stems = memo.get(lower);
    if (!stems) {
      stems = queryTokens([raw]);
      memo.set(lower, stems);
    }
    for (const stem of stems) {
      const list = positions.get(stem);
      if (list) list.push(position);
      else positions.set(stem, [position]);
    }
  });
  return positions;
}

/**
 * Share of the request's adjacent word pairs that appear close together.
 *
 * Adjacency comes from the prompt's own word order, so "draft restore" and
 * "restore draft" are different questions. The window is generous on purpose: the
 * question is "same sentence", not "same identifier" — declaring a name is what
 * `declarationBonuses()` measures.
 */
export function phraseBonuses(
  documents: readonly TextDocument[],
  orderedTerms: readonly string[],
  options: PhraseOptions = {},
): Map<string, number> {
  const bonuses = new Map<string, number>();
  const window = Math.max(1, options.window ?? 6);
  const maxPairs = Math.max(1, options.maxPairs ?? 8);

  // Adjacent pairs among the request's own words, in the order they were written.
  const sequence = orderedTerms.flatMap((term) => queryTokens([term]));
  const pairs: Array<[string, string]> = [];
  for (let index = 0; index + 1 < sequence.length && pairs.length < maxPairs; index++) {
    const left = sequence[index];
    const right = sequence[index + 1];
    if (left === right) continue;
    if (pairs.some(([a, b]) => a === left && b === right)) continue;
    pairs.push([left, right]);
  }
  if (pairs.length === 0) return bonuses;

  for (const document of documents) {
    const positions = tokenPositions(document.content);
    let matched = 0;
    for (const [left, right] of pairs) {
      const leftPositions = positions.get(left);
      const rightPositions = positions.get(right);
      if (!leftPositions || !rightPositions) continue;
      // A pair counts once, however often the phrase occurs.
      const close = leftPositions.some((position) => {
        for (const other of rightPositions) {
          if (other > position && other - position <= window) return true;
        }
        return false;
      });
      if (close) matched += 1;
    }
    if (matched > 0) bonuses.set(document.relativePath, matched / pairs.length);
  }
  return bonuses;
}

/**
 * How well the best declared name covers the request's words (0..1).
 *
 * A name covering one request word scores 0.5, two or more score 1.0: a file that
 * declares `restoreDraft` is a better answer to "the draft should come back" than
 * one that declares `getDraft`, and both are better than a caller.
 */
/** A declaration that covers some of the request, with its line. */
export interface DeclarationMatch {
  name: string;
  line: number;
  /** 0..1: matched request-word mass over the two-word bar. */
  score: number;
  /** The declaration is exported (the module's surface, not a helper). */
  exported: boolean;
}

/**
 * Declarations of one file that cover the request, best first.
 *
 * One function so that the bonus a file earns and the line its snippet is
 * anchored on can never disagree: the anchored declaration *is* the evidence.
 */
export function declarationMatches(
  content: string,
  orderedTerms: readonly string[],
  options: DeclarationOptions = {},
): DeclarationMatch[] {
  const wanted = new Set(queryTokens(orderedTerms));
  if (wanted.size === 0) return [];
  const weightOf = (token: string): number => options.weights?.get(token) ?? 1;
  const maxNames = Math.max(1, options.maxNames ?? 400);
  const matches: DeclarationMatch[] = [];
  for (const declaration of extractDeclarationLines(content).slice(0, maxNames)) {
    const tokens = new Set(queryTokens([declaration.name]));
    let mass = 0;
    for (const token of tokens) {
      if (wanted.has(token)) mass += weightOf(token);
    }
    if (mass <= 0) continue;
    // Two unweighted words, or one rare word, are a full match.
    matches.push({
      name: declaration.name,
      line: declaration.line,
      score: Math.min(1, mass / 2),
      exported: declaration.exported,
    });
  }
  // Same score, exported first: when a file both exports `loadSession` and keeps
  // a private `sessionCache`, the request is about the surface. Then the earliest
  // line, so two identical runs anchor on the same place.
  matches.sort((a, b) => b.score - a.score
    || Number(b.exported) - Number(a.exported)
    || a.line - b.line
    || a.name.localeCompare(b.name));
  return matches;
}

export function declarationBonuses(
  documents: readonly TextDocument[],
  orderedTerms: readonly string[],
  options: DeclarationOptions = {},
): Map<string, number> {
  const bonuses = new Map<string, number>();
  for (const document of documents) {
    const best = declarationMatches(document.content, orderedTerms, options)[0];
    if (best) bonuses.set(document.relativePath, best.score);
  }
  return bonuses;
}
