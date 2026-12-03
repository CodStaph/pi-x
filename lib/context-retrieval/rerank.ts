// ============================================================================
// Second-stage lexical rerank.
//
// The first stage can only spend a handful of grep patterns inside the latency
// budget, so its content evidence is narrow. Once a candidate pool exists,
// reading the *heads* of those ~18 files is cheap (a few milliseconds each), and
// that buys a much better question: of these files, which ones actually talk
// about what the request talks about?
//
// Scoring is deliberately simple and explainable: distinct query terms found in
// the text, weighted by inverse document frequency *within the pool* (a term all
// candidates contain cannot separate them) and length-normalised (a big file
// mentions more of everything). The result is a bonus in the same scale as the
// first-stage score, so it moves a file a few places rather than replacing the
// ranking wholesale.
//
// Pure: no filesystem, no budgets.
// ============================================================================

export interface RerankDocument {
  relativePath: string;
  /** The document's head, as read by the caller. */
  content: string;
}

export interface RerankOptions {
  /** Largest bonus a candidate can earn; keeps stage 1 authoritative. */
  maxBonus?: number;
  /** Divide by sqrt(words/300) so long files do not win by sheer size. */
  lengthNormalize?: boolean;
}

export const DEFAULT_RERANK_MAX_BONUS = 55;

/** How many distinct terms the rerank considers (breadth over precision). */
const MAX_RERANK_TERMS = 32;

/** Distinct query terms present in `content`, lowercased. */
export function matchedTerms(content: string, terms: readonly string[]): string[] {
  const lower = content.toLowerCase();
  return terms.filter((term) => term.length >= 3 && lower.includes(term));
}

/**
 * Score every document and return a bonus in `0..maxBonus`.
 *
 * A candidate with no matched term earns nothing; the best candidate in the pool
 * earns `maxBonus`. Ties keep the first-stage order because the caller adds the
 * bonus rather than replacing the score.
 */
export function termCoverageBonuses(
  documents: readonly RerankDocument[],
  terms: readonly string[],
  options: RerankOptions = {},
): Map<string, number> {
  const bonuses = new Map<string, number>();
  if (documents.length === 0) return bonuses;

  const uniqueTerms = [...new Set(terms.map((term) => term.trim().toLowerCase()))]
    .filter((term) => term.length >= 3)
    .slice(0, MAX_RERANK_TERMS);
  if (uniqueTerms.length === 0) return bonuses;

  const maxBonus = Math.max(0, options.maxBonus ?? DEFAULT_RERANK_MAX_BONUS);
  const lengthNormalize = options.lengthNormalize ?? true;
  const matches = documents.map((document) => matchedTerms(document.content, uniqueTerms));

  // Document frequency inside the pool: the only corpus this stage has.
  const documentFrequency = new Map<string, number>();
  for (const matched of matches) {
    for (const term of matched) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }

  const raw = documents.map((document, index) => {
    let score = 0;
    for (const term of matches[index]) {
      const df = documentFrequency.get(term) ?? 1;
      const idf = Math.log((documents.length + 1) / (1 + df));
      score += idf * (1 + Math.min(term.length, 12) / 12);
    }
    if (score <= 0) return 0;
    if (lengthNormalize) {
      const words = document.content.length / 6 + 1;
      score /= Math.sqrt(1 + words / 300);
    }
    return score;
  });

  const best = Math.max(...raw);
  if (best <= 0) return bonuses;
  documents.forEach((document, index) => {
    const value = raw[index];
    if (value <= 0) return;
    bonuses.set(document.relativePath, Math.round((value / best) * maxBonus));
  });
  return bonuses;
}
