// ============================================================================
// Deterministic, explainable ranking.
//
// Every candidate keeps the evidence that scored it, so a surprising result can
// be explained (and a golden-set run can say *why* a key file was missed)
// without re-running the retrieval. There is no learning here and no model: the
// weights below are the whole policy.
// ============================================================================

export type RetrievalReason =
  | "explicit-path"
  | "error-text"
  | "exact-symbol"
  | "filename-match"
  | "content-hit"
  | "content-rerank"
  | "declaration"
  | "phrase"
  | "test-association"
  | "repo-map"
  | "guide-symbol"
  | "guide-reference"
  | "working-tree-change"
  | "project-guide"
  | "path-keyword"
  | "test-file"
  | "documentation"
  | "auxiliary"
  | "lockfile";

export interface CandidateSignals {
  /** The user named this path. */
  explicitPath?: boolean;
  /** Distinct quoted error strings present in the file. */
  errorTextHits?: number;
  /** Distinct symbols (identifiers) present in the file. */
  symbolHits?: number;
  /** The basename matches a file name the user typed. */
  filenameMatch?: boolean;
  /** Distinct file names / API routes from the prompt found in the file. */
  strongContentHits?: number;
  /** Distinct natural-language keywords found in the file. */
  keywordContentHits?: number;
  /** Matching lines reported by the content search (a mild term-frequency cue). */
  contentHitLines?: number;
  /**
   * IDF-weighted content match (0–100), precomputed by the retriever: a term
   * found in 5 files says far more than one found in 300. This is the signal
   * that separates `lib/path-security.ts` (rare: "containment") from a file
   * that merely mentions "session".
   */
  contentIdfScore?: number;
  /** The file is a test of a higher-ranked source candidate. */
  testAssociation?: boolean;
  /**
   * How strongly the relevant project guides point at this file (0–100),
   * precomputed by the retriever: the best-matching guide counts most, a second
   * guide adds confirmation, and a late mention in a guide's file list counts
   * slightly less than the first.
   */
  guideReferenceScore?: number;
  /** Modified in the working tree (git). */
  workingTreeChange?: boolean;
  /** A docs/*.md guide whose name matches a query term. */
  projectGuide?: boolean;
  /**
   * How well the path matched a query term (0–100): exact basename, basename
   * prefix, basename substring, or full-path substring. A graded score rather
   * than a flag, because "session-reader.ts" is stronger evidence for the term
   * "session" than "app/globals.css" is for "app".
   */
  pathKeywordStrength?: number;
  /** How many distinct query terms the path matched. */
  pathTermMatches?: number;
  /** Distinct code symbols a matched guide section names and this file defines. */
  guideSymbolHits?: number;
  /**
   * Second-stage content-rerank bonus (0–55): how much of the request's
   * vocabulary the file's own head actually covers, IDF-weighted inside the
   * candidate pool. Stored as evidence so a re-scoring pass can reproduce the
   * order without re-reading a single file.
   */
  contentRerankScore?: number;
  /**
   * Repo-map rank (0–1): how strongly this file belongs to the part of the
   * repository the request already points at, according to the symbol graph.
   */
  repoMapScore?: number;
  /**
   * Best declaration name in the file covering the request's words (0..1):
   * "where is the draft stored" against `loadDraft` / `draftStore`.
   */
  declarationScore?: number;
  /** Query words found close together in the file's own text (0..1). */
  phraseScore?: number;
  /** A test file when the request did not ask about tests. */
  testFile?: boolean;
  /** A documentation page when the request did not ask about docs. */
  documentation?: boolean;
  /** CI configuration or an e2e script when the request did not ask for it. */
  auxiliary?: boolean;
  /** A lockfile: never a primary answer, always a possible reference. */
  lockfile?: boolean;
}

/** Weights, strongest evidence first — also the order reasons are reported in. */
export const RANK_WEIGHTS = {
  explicitPath: 130,
  filenameMatch: 85,
  errorTextPerHit: 45,
  errorTextMaxHits: 2,
  pathKeywordMax: 100,
  pathExtraTermBonus: 18,
  repoMapMax: 55,
  pathExtraTermMax: 2,
  symbolPerHit: 30,
  symbolMaxHits: 2,
  guideReferenceMax: 85,
  guideSymbolPerHit: 30,
  guideSymbolMaxHits: 2,
  testAssociation: 40,
  strongContentPerHit: 18,
  strongContentMaxHits: 3,
  contentIdfMax: 40,
  testFilePenalty: 45,
  documentationPenalty: 30,
  auxiliaryPenalty: 20,
  workingTreeChange: 20,
  projectGuide: 15,
  keywordContentPerHit: 3,
  keywordContentMaxHits: 3,
  lineFrequencyPerLine: 1,
  lineFrequencyMaxLines: 12,
  contentRerankMax: 55,
  declarationMax: 45,
  phraseMax: 45,
  guideReferenceScale: 0.6,
} as const;

/**
 * Per-feature multipliers over the hand-tuned contributions.
 *
 * Fitting keeps the structure (caps, normalisation, sign) and rescales how much
 * each piece of evidence is worth; 1 means "as the table says". A fitted vector
 * therefore cannot silently widen a cap or turn a demotion into a promotion.
 */
export type RankMultipliers = Record<keyof CandidateFeatures, number>;

/**
 * The additive components of a candidate's score, before they are weighted.
 *
 * This split exists so the coefficients can be *fitted* instead of guessed:
 * a feature carries the structure (caps, normalisation, sign), a weight carries
 * only how much that evidence is worth. `scripts/fit-retrieval-weights.mjs`
 * re-weights exactly these features from labelled golden-set rows, and the
 * golden-set evaluation can compare two weight vectors over the same ranking.
 *
 * Every value is already in score units: `candidateFeatures(s) · RANK_WEIGHTS`
 * reproduces the hand-tuned score exactly.
 */
export interface CandidateFeatures {
  explicitPath: number;
  filenameMatch: number;
  pathKeyword: number;
  errorText: number;
  symbol: number;
  guideSymbol: number;
  guideReference: number;
  testAssociation: number;
  contentIdf: number;
  strongContent: number;
  repoMap: number;
  workingTreeChange: number;
  projectGuide: number;
  keywordContent: number;
  lineFrequency: number;
  contentRerank: number;
  declaration: number;
  phrase: number;
  /** Demotions are part of the same sum, so they carry a negative weight. */
  testFile: number;
  documentation: number;
  auxiliary: number;
}

export const CANDIDATE_FEATURE_NAMES: readonly (keyof CandidateFeatures)[] = [
  "explicitPath", "filenameMatch", "pathKeyword", "errorText", "symbol", "guideSymbol",
  "guideReference", "testAssociation", "contentIdf", "strongContent", "repoMap",
  "workingTreeChange", "projectGuide", "keywordContent", "lineFrequency", "contentRerank",
  "declaration", "phrase",
  "testFile", "documentation", "auxiliary",
];

/**
 * Normalised evidence of one candidate.
 *
 * Caps live here (repetition must not dominate), and every value is positive or
 * zero; the demotions are reported as positive magnitudes and subtracted by
 * their weight, which keeps a fitted vector readable (`testFile: 45`) instead of
 * hiding the sign in the data.
 */
export function candidateFeatures(signals: CandidateSignals): CandidateFeatures {
  const pathStrength = Math.max(0, Math.min(signals.pathKeywordStrength ?? 0, 100));
  const extraTerms = Math.min(
    Math.max((signals.pathTermMatches ?? 1) - 1, 0),
    RANK_WEIGHTS.pathExtraTermMax,
  );
  const guideReferences = Math.min(Math.max(signals.guideReferenceScore ?? 0, 0), 140);
  return {
    explicitPath: signals.explicitPath ? RANK_WEIGHTS.explicitPath : 0,
    filenameMatch: signals.filenameMatch ? RANK_WEIGHTS.filenameMatch : 0,
    pathKeyword: pathStrength / 100 * RANK_WEIGHTS.pathKeywordMax + extraTerms * RANK_WEIGHTS.pathExtraTermBonus,
    errorText: Math.min(Math.max(signals.errorTextHits ?? 0, 0), RANK_WEIGHTS.errorTextMaxHits) * RANK_WEIGHTS.errorTextPerHit,
    symbol: Math.min(Math.max(signals.symbolHits ?? 0, 0), RANK_WEIGHTS.symbolMaxHits) * RANK_WEIGHTS.symbolPerHit,
    guideSymbol: Math.min(Math.max(signals.guideSymbolHits ?? 0, 0), RANK_WEIGHTS.guideSymbolMaxHits) * RANK_WEIGHTS.guideSymbolPerHit,
    guideReference: guideReferences * (RANK_WEIGHTS.guideReferenceMax / 100),
    testAssociation: signals.testAssociation ? RANK_WEIGHTS.testAssociation : 0,
    contentIdf: Math.min(Math.max(signals.contentIdfScore ?? 0, 0), RANK_WEIGHTS.contentIdfMax),
    strongContent: Math.min(Math.max(signals.strongContentHits ?? 0, 0), RANK_WEIGHTS.strongContentMaxHits) * RANK_WEIGHTS.strongContentPerHit,
    repoMap: Math.min(Math.max(signals.repoMapScore ?? 0, 0), 1) * RANK_WEIGHTS.repoMapMax,
    workingTreeChange: signals.workingTreeChange ? RANK_WEIGHTS.workingTreeChange : 0,
    projectGuide: signals.projectGuide ? RANK_WEIGHTS.projectGuide : 0,
    keywordContent: Math.min(Math.max(signals.keywordContentHits ?? 0, 0), RANK_WEIGHTS.keywordContentMaxHits) * RANK_WEIGHTS.keywordContentPerHit,
    lineFrequency: Math.min(Math.max(signals.contentHitLines ?? 0, 0), RANK_WEIGHTS.lineFrequencyMaxLines) * RANK_WEIGHTS.lineFrequencyPerLine,
    contentRerank: Math.min(Math.max(signals.contentRerankScore ?? 0, 0), RANK_WEIGHTS.contentRerankMax),
    declaration: Math.min(Math.max(signals.declarationScore ?? 0, 0), 1) * RANK_WEIGHTS.declarationMax,
    phrase: Math.min(Math.max(signals.phraseScore ?? 0, 0), 1) * RANK_WEIGHTS.phraseMax,
    testFile: signals.testFile ? RANK_WEIGHTS.testFilePenalty : 0,
    documentation: signals.documentation ? RANK_WEIGHTS.documentationPenalty : 0,
    auxiliary: signals.auxiliary ? RANK_WEIGHTS.auxiliaryPenalty : 0,
  };
}

/**
 * Which reasons the evidence earns — independent of the weights, so a fitted
 * vector changes the order without changing what a candidate is reported as.
 */
export function candidateReasons(signals: CandidateSignals): RetrievalReason[] {
  const reasons: RetrievalReason[] = [];
  if (signals.explicitPath) reasons.push("explicit-path");
  if (signals.filenameMatch) reasons.push("filename-match");
  if ((signals.pathKeywordStrength ?? 0) > 0) reasons.push("path-keyword");
  if ((signals.errorTextHits ?? 0) > 0) reasons.push("error-text");
  if ((signals.symbolHits ?? 0) > 0) reasons.push("exact-symbol");
  if ((signals.guideSymbolHits ?? 0) > 0) reasons.push("guide-symbol");
  if ((signals.guideReferenceScore ?? 0) > 0) reasons.push("guide-reference");
  if (signals.testFile) reasons.push("test-file");
  if (signals.documentation) reasons.push("documentation");
  if (signals.auxiliary) reasons.push("auxiliary");
  const contentHit = (signals.contentIdfScore ?? 0) > 0
    || (signals.strongContentHits ?? 0) > 0
    || (signals.keywordContentHits ?? 0) > 0
    || (signals.contentHitLines ?? 0) > 0;
  if (contentHit) reasons.push("content-hit");
  if ((signals.repoMapScore ?? 0) > 0) reasons.push("repo-map");
  if (signals.testAssociation) reasons.push("test-association");
  if (signals.workingTreeChange) reasons.push("working-tree-change");
  if (signals.projectGuide) reasons.push("project-guide");
  if ((signals.contentRerankScore ?? 0) > 0) reasons.push("content-rerank");
  if ((signals.declarationScore ?? 0) > 0) reasons.push("declaration");
  if ((signals.phraseScore ?? 0) > 0) reasons.push("phrase");
  if (signals.lockfile) reasons.push("lockfile");
  return reasons;
}

/** Lockfiles are demoted, not excluded: they are legitimate references. */
const LOCKFILE_FACTOR = 0.25;

/** Below this a candidate carries no usable evidence. */
export const MIN_RETRIEVAL_SCORE = 10;

export interface RankedScore {
  score: number;
  reasons: RetrievalReason[];
}

/** Score one candidate from its evidence. Deterministic and side-effect free. */
export function scoreCandidate(signals: CandidateSignals, multipliers: RankMultipliers = NEUTRAL_MULTIPLIERS): RankedScore {
  const features = candidateFeatures(signals);
  let score = 0;
  for (const name of CANDIDATE_FEATURE_NAMES) {
    const magnitude = features[name];
    if (magnitude === 0) continue;
    // The demotions are stored as magnitudes; the sign is applied here.
    const signed = name === "testFile" || name === "documentation" || name === "auxiliary"
      ? -magnitude
      : magnitude;
    score += signed * multipliers[name];
  }
  if (signals.lockfile) score = Math.round(score * LOCKFILE_FACTOR);
  return { score: Math.max(0, score), reasons: candidateReasons(signals) };
}

/** The identity multipliers: the hand-tuned table, unchanged. */
export const NEUTRAL_MULTIPLIERS: RankMultipliers = {
  explicitPath: 1, filenameMatch: 1, pathKeyword: 1, errorText: 1, symbol: 1,
  guideSymbol: 1, guideReference: 1, testAssociation: 1, contentIdf: 1,
  strongContent: 1, repoMap: 1, workingTreeChange: 1, projectGuide: 1,
  keywordContent: 1, lineFrequency: 1, contentRerank: 1, declaration: 1, phrase: 1,
  testFile: 1, documentation: 1, auxiliary: 1,
};

export interface RankableCandidate {
  relativePath: string;
  signals: CandidateSignals;
}

export interface RankedCandidate<T extends RankableCandidate = RankableCandidate> extends RankedScore {
  candidate: T;
}

/**
 * Score and order candidates: score descending, then path ascending.
 *
 * The path tie-break is what makes two identical runs produce identical
 * snippets — golden-set measurements would otherwise wobble on ties. Candidates
 * under MIN_RETRIEVAL_SCORE are dropped rather than injected as noise.
 */
export function rankCandidates<T extends RankableCandidate>(
  candidates: Iterable<T>,
  limit = Infinity,
  multipliers: RankMultipliers = NEUTRAL_MULTIPLIERS,
): Array<RankedCandidate<T>> {
  const ranked: Array<RankedCandidate<T>> = [];
  for (const candidate of candidates) {
    const scored = scoreCandidate(candidate.signals, multipliers);
    if (scored.score < MIN_RETRIEVAL_SCORE) continue;
    ranked.push({ candidate, ...scored });
  }
  ranked.sort((a, b) =>
    b.score - a.score
    || a.candidate.relativePath.localeCompare(b.candidate.relativePath));
  return ranked.slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------------------
// Rank fusion
//
// The weighted sum above compares *magnitudes* across signals whose scales were
// never comparable: one path match (up to 100 + 36), one guide pointer (up to
// 85), one BM25 score normalised to 40. Measured on the mined set, the pool
// already contains the right file 100% of the time and ranks it 7th by median —
// so the missing quality is in the *combination*, not in any single signal.
//
// Fusion fixes exactly that: each signal decides an order among the candidates
// that carry it, and the orders are combined with reciprocal rank fusion
// (Cormack et al.). A signal that only two files have still says "these two, in
// this order" — which the sum could not express, because its two winners had to
// out-score files that are mediocre on five signals.
//
// Measured on the same evidence: 49.6% → 63.1% Hit@5 on the 569-task mined set,
// 56.0% → 68.0% on the curated set. Weighting the "strong" signals above the
// others made it worse (58.3% / 66.0%), so the weights below are all 1: with
// ranks, the hand weights were only ever compensating for scale.
// ---------------------------------------------------------------------------

/**
 * Signals fused by position. Demotions are not here: a penalty is not an order,
 * it is a multiplier applied afterwards.
 */
export const FUSION_SIGNALS = [
  "explicitPath",
  "filenameMatch",
  "pathKeyword",
  "errorText",
  "symbol",
  "guideSymbol",
  "guideReference",
  "contentIdf",
  "contentRerank",
  "declaration",
  "phrase",
  "repoMap",
  "testAssociation",
  "keywordContent",
  "lineFrequency",
  "strongContent",
  "workingTreeChange",
  "projectGuide",
] as const;

export type FusionSignal = (typeof FUSION_SIGNALS)[number];

/** RRF constant: the value the measurement above chose (20 beats 60 and 10). */
export const FUSION_K = 20;

/**
 * Per-signal trust where a signal is worth more than a peer of the same rank.
 *
 * Declarations are the one piece of evidence that answers "which module is this
 * about" rather than "where do these words appear": a file that *declares* a name
 * built from the request's words is the module's surface, and it deserves to
 * outrank a file that merely repeats the words. Weighting the whole "strong"
 * group failed (see the note above); weighting this one signal was measured
 * separately.
 */
export const FUSION_SIGNAL_WEIGHTS: Partial<Record<FusionSignal, number>> = {
  // Fitted by coordinate ascent on a 400/100 train-dev split of the 569-task mined
  // set, selecting on train Hit@5 and checked on dev (+3.0 points) and on the
  // curated 91-task set (+5.5, which the fit never saw):
  //   node scripts/fit-fusion-weights.mjs --limit=500 --sweeps=2
  // `k` stayed at 20, so the flatness of the fusion was not the problem — the
  // *relative* trust in each signal was.
  pathKeyword: 1.5,
  contentIdf: 3,
  contentRerank: 0.25,
  declaration: 1.5,
  phrase: 2,
  repoMap: 2,
  keywordContent: 0.75,
  // A line count says how often the words repeat, not whether the file is the
  // answer; the fit removes it entirely.
  lineFrequency: 0,
};


/** Multipliers for the demotions, which fusion keeps outside the rank lists. */
export const FUSION_PENALTIES = {
  testFile: 0.55,
  documentation: 0.55,
  auxiliary: 0.7,
  lockfile: 0.25,
} as const;

export interface FusionOptions {
  /** RRF constant; larger flattens the head of each list. */
  k?: number;
  /** Per-signal weight, default 1 (uniform wins; see the note above). */
  weights?: Partial<Record<FusionSignal, number>>;
  /** Per-penalty multiplier, default `FUSION_PENALTIES`. */
  penalties?: Partial<Record<keyof typeof FUSION_PENALTIES, number>>;
  /**
   * Per-path multiplier applied after fusion, for decisions that need the whole
   * ranking: "this file is a sibling of a better-evidenced one in the same
   * directory" is not visible from a single candidate's evidence.
   */
  dampen?: ReadonlyMap<string, number>;
}

/**
 * Order candidates by fusing each signal's own ranking.
 *
 * A candidate is kept when at least one fused signal orders it, or when the user
 * named its path — naming a file is not a hint that can be outvoted.
 */
export function rankCandidatesFused<T extends RankableCandidate>(
  candidates: Iterable<T>,
  limit = Infinity,
  options: FusionOptions = {},
): Array<RankedCandidate<T>> {
  const k = Math.max(1, Math.round(options.k ?? FUSION_K));
  const rows = [...candidates];
  if (rows.length === 0) return [];
  const features = new Map<T, CandidateFeatures>();
  for (const row of rows) features.set(row, candidateFeatures(row.signals));

  const scores = new Map<T, number>();
  for (const name of FUSION_SIGNALS) {
    const weight = options.weights?.[name] ?? FUSION_SIGNAL_WEIGHTS[name] ?? 1;
    if (weight <= 0) continue;
    const list: Array<{ row: T; value: number }> = [];
    for (const row of rows) {
      const value = features.get(row)?.[name] ?? 0;
      if (value > 0) list.push({ row, value });
    }
    if (list.length === 0) continue;
    // Magnitude decides the order inside the list; the path breaks ties so two
    // identical runs produce identical snippets.
    list.sort((a, b) => b.value - a.value || a.row.relativePath.localeCompare(b.row.relativePath));
    list.forEach((entry, position) => {
      scores.set(entry.row, (scores.get(entry.row) ?? 0) + weight / (k + position + 1));
    });
  }

  const ranked: Array<RankedCandidate<T> & { explicit: boolean }> = [];
  for (const row of rows) {
    const base = scores.get(row) ?? 0;
    const explicit = row.signals.explicitPath === true;
    if (base === 0 && !explicit) continue;
    let score = base * penaltyFactor(row.signals, options.penalties);
    score *= options.dampen?.get(row.relativePath) ?? 1;
    if (row.signals.lockfile) score = Math.round(score * FUSION_PENALTIES.lockfile);
    ranked.push({
      candidate: row,
      score,
      reasons: candidateReasons(row.signals),
      explicit,
    });
  }

  ranked.sort((a, b) => Number(b.explicit) - Number(a.explicit)
    || b.score - a.score
    || a.candidate.relativePath.localeCompare(b.candidate.relativePath));
  return ranked.slice(0, Math.max(0, limit)).map((entry) => ({
    candidate: entry.candidate,
    score: entry.score,
    reasons: entry.reasons,
  }));
}

function penaltyFactor(
  signals: CandidateSignals,
  overrides: Partial<Record<keyof typeof FUSION_PENALTIES, number>> | undefined,
): number {
  const factor = (name: keyof typeof FUSION_PENALTIES, flag: boolean): number =>
    flag ? overrides?.[name] ?? FUSION_PENALTIES[name] : 1;
  return factor("testFile", signals.testFile === true)
    * factor("documentation", signals.documentation === true)
    * factor("auxiliary", signals.auxiliary === true);
}
