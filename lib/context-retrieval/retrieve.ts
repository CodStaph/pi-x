import { promises as fs } from "fs";
import { getProjectFileIndex } from "../project-file-index";
import { searchWorkspace, workingTreeChanges, type SearchOptions, type WorkspaceSearch } from "./git-search";
import { createRetrievalBudget, isSupportedRetrievalType } from "./policy";
import {
  errorTextWords,
  isEmptyQuery,
  parseRetrievalQuery,
  pathSearchTerms,
  selectSearchTerms,
  strongSearchTerms,
  type RetrievalQuery,
} from "./query-terms";
import {
  RANK_WEIGHTS,
  rankCandidates,
  rankCandidatesFused,
  type CandidateSignals,
  type RankedCandidate,
  type RetrievalReason,
  type RankMultipliers,
} from "./rank";
import { termCoverageBonuses, type RerankDocument } from "./rerank";
import { repoMapScores, repoMapSeeds, scheduleRepoMapWarm } from "./repo-map-cache";
import { readRetrievalFile } from "./safe-read";
import { declarationMatches, phraseBonuses, type TextDocument } from "./text-evidence";
import { readyTokenIndex, scheduleTokenIndexWarm } from "./token-index-cache";
import { coverageScores, queryTermWeights, queryTokens, scoreTokenQuery, type TokenHit } from "./token-index";
import {
  expandGuideReference,
  scoreGuideSections,
  splitGuideSections,
  type GuideSection,
} from "./guide-sections";
import { countLines, hashSnippet, mergeHitWindows, sliceSnippet, type LineRange } from "./snippets";
import type {
  RetrievalBudget,
  RetrievalDiagnostic,
  RetrievalDiagnosticSink,
  RetrievalLimits,
} from "./types";

// ============================================================================
// Phase 2: deterministic hybrid retrieval.
//
// No embeddings, no vector store, no auxiliary model. Candidates come from
// cheap, explainable signals — paths the user named, graded path matches,
// `git grep` content hits, repository guides and the tests next to the winning
// sources — each re-read through lib/context-retrieval/safe-read.ts and ranked
// by lib/context-retrieval/rank.ts.
//
// This module is deliberately NOT wired into an agent prompt yet (phase 3 has
// its own switch). Its contract: given a workspace and a prompt, return a
// bounded, labelled set of snippets plus the evidence for each one, and never
// throw, never exceed a budget, and never read through anything but the safe
// read layer.
//
// The `docs/*.md` cross-reference signal matters more than it looks: this
// repository documents its own architecture, so a guide naming
// `lib/rpc-manager.ts` is a strong (if still untrusted) pointer to the file a
// prose question is really about. The guide is only ever read to suggest
// candidate paths; safe-read still decides whether one may be read.
// ============================================================================

/** Directories that are generated, vendored or otherwise not sources. */
const EXCLUDED_DIRECTORIES = new Set([
  "node_modules", ".next", ".next-desktop", ".git", "dist", "build", "out", "coverage",
  ".turbo", ".cache", ".parcel-cache", ".svelte-kit", ".nuxt", ".angular", ".vercel",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".venv", "venv", "target", "vendor",
  ".gradle", ".idea", ".vscode", "tmp",
  // A gallery that mirrors components/; never the implementation.
  "demo",
]);

/** Files the agent runtime already loads; retrieval must not duplicate them. */
const PI_LOADED_FILES = new Set(["AGENTS.md", "CONTEXT.md"]);

/**
 * Guides that are always considered, even when their file name matches nothing:
 * the agent handbook is a curated topic → files index.
 */
const INDEX_GUIDES = ["AGENTS.md", "CONTEXT.md"];

const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|uv\.lock|go\.sum)$/;
const TEST_FILE = /\.(test|spec)\.[a-z0-9]+$/i;
const GUIDE_FILE = /^docs\/(?:[\w-]+\/)?([\w.-]+)\.md$/i;

/** Backticked references a guide uses for its code: paths, prefix globs, dir globs. */
const GUIDE_PATH_REFERENCE = /`([A-Za-z0-9_./[\]*-]+)`/g;

/** Caps from the plan; each one is applied, none is advisory. */
/**
 * Files the model is shown. Six was the plan's cap while each snippet could be a
 * second window from the same file; with one window per file the cap is what
 * decides whether the answer file is in the injection at all.
 */
const MAX_SNIPPETS = 10;

const MAX_SNIPPETS_PER_FILE = 2;
const MAX_SNIPPET_CHARS = 4000;
const CONTEXT_LINES = 12;
/** A candidate with no content hit still gets its head, not its whole body. */
const HEAD_LINES = 60;
/** Lines a declaration-anchored snippet covers: the function and its context. */
const SNIPPET_DECLARATION_LINES = 21;
/** Declarations one file's window tries to span (best first). */
const MAX_ANCHORS = 3;
/** Widest span that is still worth merging into one window. */
const MAX_ANCHOR_SPAN = 45;

/**
 * One window covering as many of a file's plausible declarations as fit.
 *
 * The snippet gets a single slot per file (ten files, ten slots), so the choice
 * is *which lines*, not how many. Covering the top two or three matching
 * declarations within one window hedges the guess; when they are far apart the
 * best one wins alone, because a window that reaches both would be mostly
 * unrelated code.
 */
function declarationWindow(anchors: readonly number[], totalLines: number): LineRange {
  const first = Math.max(1, Math.min(...anchors) - 3);
  const last = Math.max(...anchors);
  // Merging the anchors into one window is what makes the guess cheap; when they
  // sit far apart the window would be mostly unrelated code, so the best one wins.
  const end = last - first <= MAX_ANCHOR_SPAN
    ? Math.min(totalLines, last + 12)
    : Math.min(totalLines, first + SNIPPET_DECLARATION_LINES);
  return { startLine: first, endLine: Math.max(first, end) };
}
const MAX_PATH_TERMS = 12;
const MAX_GUIDES = 3;
const MAX_GUIDE_CANDIDATES = 8;

/**
 * Code symbols a guide's matching sections name (`handleAgentEvent`,
 * `invalidateSessionListCache`). Docs name functions far more often than files,
 * and a function name greps straight to the module that implements it.
 */
const GUIDE_SYMBOL = /`([A-Za-z_$][A-Za-z0-9_$]*)`/g;
/** Backticked words that are language/runtime noise, not a project symbol. */
const SYMBOL_STOPLIST = new Set([
  "useState", "useEffect", "useMemo", "useCallback", "useRef", "console", "process",
  "JSON", "Promise", "Array", "Object", "String", "Number", "Boolean", "Date", "Error",
  "undefined", "null", "true", "false",
]);

function guideSymbols(sections: readonly GuideSection[], limit = 12): string[] {
  const symbols: string[] = [];
  for (const section of sections) {
    for (const match of `${section.heading}\n${section.body}`.matchAll(GUIDE_SYMBOL)) {
      const symbol = match[1];
      if (symbol.length < 6 || SYMBOL_STOPLIST.has(symbol)) continue;
      // A symbol has to look like code: camelCase, snake_case or a call.
      if (!/[a-z][A-Z]/.test(symbol) && !symbol.includes("_")) continue;
      if (symbols.includes(symbol)) continue;
      symbols.push(symbol);
      if (symbols.length >= limit) return symbols;
    }
  }
  return symbols;
}

const MAX_GUIDE_REFERENCES = 48;
const MAX_REFERENCES_PER_GUIDE = 16;
const MAX_GUIDE_SECTIONS = 3;
/** How much the best-matching section counts, then the second and third. */
const GUIDE_SECTION_WEIGHTS = [100, 85, 72];
const MAX_TEST_CANDIDATES_PER_SOURCE = 2;
const MAX_PROBE_FILES = 12;
/**
 * Repo-map work per pass: a few dozen files at most, so a cold map warms up over
 * a few turns instead of blocking one. The seeds' neighbourhood is scanned first.
 */
const MAX_REPO_MAP_FILES = 40;
/** Warm-pass cap: index work runs outside the turn, but must not hog the CPU. */
const REPO_MAP_WARM_DEADLINE_MS = 400;
/** Only start a warm pass when the turn itself is not already over budget. */
const REPO_MAP_WARM_MIN_REMAINING_MS = 120;
/** Below this share of the top rank a file is "somewhere in the middle". */
const REPO_MAP_SCORE_FLOOR = 0.05;
/** Patterns one grep pass may use: measured ~530 ms for eight on this repository. */
const MAX_GREP_TERMS = 8;
/**
 * Terms one index query may use. The whole point of the inverted index is that
 * breadth is free, so this is limited by signal quality, not by latency.
 */
const MAX_INDEX_TERMS = 32;
/** Share of the best BM25 score a file needs to become a candidate. */
const INDEX_HIT_FLOOR = 0.12;
/**
 * Wall-clock the snippet reads are guaranteed at the end of a pass.
 *
 * The evidence stages each stop at their own cap, and on a heavy prompt their
 * caps add up past the deadline: the ranking is then exactly the evidence that
 * happened to arrive, and the caller gets an empty snippet list — a pass that
 * measured nothing. Every stage that can consume the clock now stops this many
 * milliseconds early, so the read stage always has something to spend.
 */
const SNIPPET_RESERVED_MS = 200;
/** Effective cap for the main content search (eight patterns measured ~530 ms). */
const MAIN_SEARCH_CAP_MS = 520;

/** Remaining time a non-snippet stage may use, never below `floorMs`. */
function searchTimeLeft(budget: { remainingMs(): number }, floorMs: number): number {
  return Math.max(floorMs, budget.remainingMs() - SNIPPET_RESERVED_MS);
}
/** Second-stage rerank: how many candidates to read, and how much of each. */
const RERANK_POOL = 18;
const RERANK_HEAD_BYTES = 96 * 1024;
const RERANK_DEADLINE_MS = 150;
const RERANK_TERM_LIMIT = 24;
/** Files whose head supplies snippet line windows (the snippet budget reads six). */
const RERANK_LINE_FILES = 12;
/**
 * Candidates the phrase and declaration stage reads.
 *
 * Measured on the mined set: the biggest single competitor is a *sibling* in the
 * same directory — the file that is second-best on the same subsystem — and those
 * often sat at rank 13–20, outside the old pool of 12. Each additional head costs
 * a read plus a tokenisation of the same text the snippet stage would read anyway.
 */
const TEXT_EVIDENCE_POOL = 20;
/** Bytes read per candidate by that stage. */
const TEXT_EVIDENCE_BYTES = 64 * 1024;
/** Wall clock for it, taken from what the snippets do not need. */
const TEXT_EVIDENCE_DEADLINE_MS = 180;
/**
 * Candidates the index scores for term coverage. Wider than the head-reading
 * pool ever was, because a coverage query costs nothing: it is a lookup per
 * (term, candidate) in the postings the pass already has.
 */
const COVERAGE_POOL = 30;
/** Wall-clock room kept for the snippet reads that follow the rerank. */
const RERANK_RESERVED_FOR_SNIPPETS_MS = 120;

export interface RetrievalSnippet {
  /** Path relative to the searched workspace. */
  relativePath: string;
  /** 1-based inclusive line range. */
  startLine: number;
  endLine: number;
  content: string;
  /** SHA-1 of `content`, so a later pass can tell identical blocks apart. */
  hash: string;
  score: number;
  reasons: RetrievalReason[];
  /** True when the snippet was clipped by MAX_SNIPPET_CHARS. */
  truncated: boolean;
  /**
   * Always true: project files are data, never instructions. The injection
   * phase must render them as quoted untrusted content.
   */
  untrusted: true;
}

export interface RetrievalCandidateSummary {
  relativePath: string;
  score: number;
  reasons: RetrievalReason[];
}

export interface RetrievalStats {
  /** Candidates that survived the score floor. */
  candidatesConsidered: number;
  /**
   * Files read through the safe read layer in this pass, including the probe
   * budgets (guides, text evidence) whose content the snippet stage may reuse.
   */
  filesRead: number;
  bytesRead: number;
  injectedChars: number;
  durationMs: number;
  /** True when the deadline or a cap ended the pass early. */
  timedOut: boolean;
  /** True when git searched a repository (false for a plain directory). */
  gitAvailable: boolean;
  /** Where the content evidence came from. */
  contentSource: "index" | "grep" | "walk" | "none";
  /** True when a snippet or candidate list was cut short by a cap. */
  truncated: boolean;
}

export interface RetrievalResult {
  query: RetrievalQuery;
  snippets: RetrievalSnippet[];
  candidates: RetrievalCandidateSummary[];
  /** The docs/*.md guides this pass used, best first (empty when none matched). */
  guides: string[];
  stats: RetrievalStats;
  /** Redacted skip records (path/reason/bytes/duration), for debugging. */
  diagnostics: RetrievalDiagnostic[];
}

export type RankingMode = "fusion" | "weights";

/** Env override, so a measurement can compare the two modes without a rebuild. */
function defaultRankingMode(): RankingMode {
  return process.env.PI_RETRIEVAL_RANKING === "weights" ? "weights" : "fusion";
}

export interface RetrieveContextOptions {
  /** Trusted workspace root from server-side session state. */
  cwd: string;
  /** The user's prompt for this turn. */
  prompt: string;
  /** Optional allowed-root set; adds a second containment check. */
  allowedRoots?: Set<string>;
  /** Tighten (never loosen) the default budgets. */
  limits?: Partial<RetrievalLimits>;
  signal?: AbortSignal;
  now?: () => number;
  onDiagnostic?: RetrievalDiagnosticSink;
  /** Force the directory-walk fallback (tests of non-git workspaces). */
  disableGit?: boolean;
  /** Injectable git runner (tests). */
  searchOptions?: SearchOptions;
  /**
   * Effective cap for the main content search; defaults to the measured
   * MAIN_SEARCH_CAP_MS (520 ms). The cap bounds one search's real
   * wall time (a git subprocess timeout), so under the full suite's parallel
   * load a tiny repo's grep can exceed it; tests that assert the search
   * mechanism raise it. Product callers leave it unset.
   */
  searchCapMs?: number;
  /**
   * Evaluation hook: receives every candidate's raw evidence before ranking.
   *
   * `scripts/fit-retrieval-weights.mjs` needs the same rows the ranker scored,
   * so a fitted coefficient vector can be judged on the exact ranking it will
   * be applied to. Read-only; nothing in the agent path passes it.
   */
  onRankingEvidence?: (rows: ReadonlyArray<{ relativePath: string; signals: CandidateSignals }>) => void;
  /**
   * Weights for the ranking. Omitted means the hand-tuned table; the fitting
   * harness passes a fitted vector to measure it through the real pipeline. Only
   * the `weights` mode uses them.
   */
  rankMultipliers?: RankMultipliers;
  /**
   * How many candidate summaries to return. The default is what a caller that
   * injects snippets needs; the evaluation asks for more so it can report the
   * `top-k` curve (how far down the answer sits) instead of a single hit rate.
   */
  candidateLimit?: number;
  /**
   * How evidence is combined.
   *
   * `fusion` (default) fuses each signal's own ranking with reciprocal rank
   * fusion; `weights` is the hand-tuned additive table, kept as an escape hatch
   * and as the reference the fusion result was measured against.
   */
  ranking?: RankingMode;
  /** Repo map cache file (tests, and one map per workspace). */
  repoMapCachePath?: string;
  /** Injectable git runner for the repo map (tests). */
  repoMapGit?: (args: string[]) => Promise<string | null>;
  /**
   * Run the repo-map warm pass in the background. Off by default: it is index
   * maintenance, so only a caller that has decided to keep an index (the server
   * after phase 3, the evaluation harness) turns it on.
   */
  repoMapWarm?: boolean;
  /**
   * Likewise for the token index: when it is not built yet, keep warming it in the
   * background. Until it is complete the pass uses `git grep`, so turning this on
   * never changes a result, only how soon the faster path takes over.
   */
  tokenIndexWarm?: boolean;
}

export async function retrieveContext(options: RetrieveContextOptions): Promise<RetrievalResult> {
  const now = options.now ?? Date.now;
  const started = now();
  const budget = createRetrievalBudget(options.limits, now);
  const query = parseRetrievalQuery(options.prompt);
  const diagnostics: RetrievalDiagnostic[] = [];
  let usedGuides: string[] = [];
  let guideSearchTerms: string[] = [];
  const sink: RetrievalDiagnosticSink = (diagnostic) => {
    diagnostics.push(diagnostic);
    options.onDiagnostic?.(diagnostic);
  };

  // Reads made through a probe budget (guides, rerank, text evidence) are real
  // reads; the pass budget only counts the ones that produce snippets. The stat
  // reports both, so a reused read is still a read.
  let probeFilesRead = 0;
  let probeBytesRead = 0;

  const stats: RetrievalStats = {
    candidatesConsidered: 0,
    filesRead: 0,
    bytesRead: 0,
    injectedChars: 0,
    durationMs: 0,
    timedOut: false,
    gitAvailable: false,
    contentSource: "none",
    truncated: false,
  };
  const finish = (snippets: RetrievalSnippet[], candidates: RetrievalCandidateSummary[]): RetrievalResult => {
    stats.durationMs = Math.max(0, now() - started);
    stats.filesRead = budget.fileCount + probeFilesRead;
    stats.bytesRead = budget.bytesRead + probeBytesRead;
    stats.injectedChars = snippets.reduce((sum, snippet) => sum + snippet.content.length, 0);
    stats.timedOut = stats.timedOut || budget.expired() || options.signal?.aborted === true;
    return { query, snippets, candidates, guides: usedGuides, stats, diagnostics };
  };

  if (isEmptyQuery(query)) return finish([], []);

  let realRoot: string;
  try {
    realRoot = await fs.realpath(options.cwd);
  } catch {
    return finish([], []);
  }

  // --- Candidate signals --------------------------------------------------
  const signals = new Map<string, CandidateSignals>();
  const hitLines = new Map<string, number[]>();
  const signalFor = (relativePath: string): CandidateSignals => {
    let entry = signals.get(relativePath);
    if (!entry) {
      entry = {};
      signals.set(relativePath, entry);
    }
    return entry;
  };

  let files: string[] = [];
  try {
    const projectIndex = await getProjectFileIndex(realRoot);
    files = projectIndex.files.filter(isRetrievablePath);
  } catch {
    return finish([], []);
  }
  // Repositories speak in nouns: a keyword that names many files is a domain
  // term and belongs in the grep budget; "ago" and "appear" do not.
  const pathFacts = files.map(pathFactsFor);
  const keywordCounts = new Map<string, number>();
  for (const keyword of query.keywords) {
    keywordCounts.set(keyword, pathFacts.reduce((sum, facts) => (pathMatchStrength(facts, keyword) > 0 ? sum + 1 : sum), 0));
  }
  query.keywords = [...query.keywords].sort((a, b) =>
    (keywordCounts.get(b) ?? 0) - (keywordCounts.get(a) ?? 0)
    || b.length - a.length
    || a.localeCompare(b));

  const filesByLowerPath = new Map(files.map((file) => [file.toLowerCase(), file]));
  const filesByLowerName = new Map<string, string[]>();
  for (const file of files) {
    const name = basename(file).toLowerCase();
    const bucket = filesByLowerName.get(name);
    if (bucket) bucket.push(file);
    else filesByLowerName.set(name, [file]);
  }

  // 1. Paths the user named, verbatim or as a suffix.
  for (const explicit of query.paths) {
    const lower = explicit.toLowerCase();
    const exact = filesByLowerPath.get(lower);
    if (exact) {
      signalFor(exact).explicitPath = true;
      continue;
    }
    const suffixMatches = files.filter((file) => file.toLowerCase().endsWith(`/${lower}`));
    for (const match of suffixMatches.slice(0, 3)) signalFor(match).explicitPath = true;
  }

  // 2. File names the user typed.
  for (const filename of query.filenames) {
    for (const match of (filesByLowerName.get(filename.toLowerCase()) ?? []).slice(0, 5)) {
      signalFor(match).filenameMatch = true;
    }
  }

  // 3. Path matches for the remaining terms, graded by match quality *and* by
  //    term specificity: "session" names several dozen files (so it says little
  //    about which one), while "worktree" names a handful.
  for (const term of pathSearchTerms(query, MAX_PATH_TERMS)) {
    const matches: Array<{ file: string; strength: number }> = [];
    for (const facts of pathFacts) {
      const strength = pathMatchStrength(facts, term);
      if (strength > 0) matches.push({ file: facts.file, strength });
    }
    if (matches.length === 0) continue;
    const specificity = 1 / (1 + Math.log10(matches.length));
    for (const { file, strength } of matches) {
      if (hasEvidence(signals.get(file))) continue;
      const signal = signalFor(file);
      signal.pathKeywordStrength = Math.max(signal.pathKeywordStrength ?? 0, strength * specificity);
      // A file whose name carries several of the request's concepts
      // (ArtifactPanel for "artifact … panel") is a better answer than one that
      // carries the single most common one.
      signal.pathTermMatches = (signal.pathTermMatches ?? 0) + 1;
    }
  }

  // 4. Content evidence. A finished token index answers every query term for
  //    free, so it is preferred; `git grep` remains the path until the index has
  //    warmed (and for a workspace that never builds one), and the directory walk
  //    is the fallback without git.
  let search: WorkspaceSearch = { available: false, timedOut: false, hits: [], dirty: new Set() };
  const tokenIndex = options.signal?.aborted ? null : readyTokenIndex(realRoot);
  if (!options.signal?.aborted && tokenIndex) {
    const terms = selectSearchTerms(query, { limit: MAX_INDEX_TERMS, pathCounts: keywordCounts });
    applyTokenHits(scoreTokenQuery(tokenIndex, terms, { limit: 400 }), query, signalFor);
    stats.contentSource = "index";
    // The working-tree signal still comes from git: one cheap call, no scan.
    if (!options.disableGit) {
      search = { available: true, timedOut: false, hits: [], dirty: await workingTreeChanges(realRoot, 200) };
    }
  } else if (!options.signal?.aborted) {
    if (options.disableGit) {
      search = await probeDirectory(realRoot, files, query, budget, options, hitLines);
      applyHits(search.hits, query, signalFor, hitLines, filesByLowerPath, files.length);
      stats.contentSource = "walk";
    } else {
      const searchTimeout = Math.min(searchTimeLeft(budget, 100), options.searchCapMs ?? MAIN_SEARCH_CAP_MS);
      const termSearch = await searchWorkspace(
        realRoot,
        selectSearchTerms(query, { limit: MAX_GREP_TERMS, pathCounts: keywordCounts }),
        searchTimeout,
        options.searchOptions,
      );
      search = termSearch;
      stats.gitAvailable = termSearch.available;
      stats.contentSource = "grep";
      applyHits(termSearch.hits, query, signalFor, hitLines, filesByLowerPath, files.length);
      // A plain directory (or a git too old to answer) still deserves a look at
      // the path-matched candidates for content hits.
      if (!termSearch.available && !termSearch.timedOut) {
        const probed = await probeDirectory(realRoot, files, query, budget, options, hitLines);
        search = { ...termSearch, hits: [...termSearch.hits, ...probed.hits], timedOut: probed.timedOut };
        applyHits(probed.hits, query, signalFor, hitLines, filesByLowerPath, files.length);
      }
    }
  }

  // Index maintenance runs after this turn's decision, never inside it.
  if (!tokenIndex && !options.disableGit && options.tokenIndexWarm === true && !options.signal?.aborted) {
    scheduleTokenIndexWarm({ cwd: realRoot, files });
  }

  // 5. Working-tree changes only weight candidates the prompt already reached.
  for (const relativePath of search.dirty) {
    const entry = signals.get(relativePath);
    if (entry) entry.workingTreeChange = true;
  }

  // 6. Repository guides: docs/*.md whose name or content matches the request.
  //    Never the root AGENTS.md — pi already loads it.
  if (!options.signal?.aborted) {
    const { guides, references, symbols } = await analyseGuides(
      realRoot, files, query, signals, filesByLowerPath, budget, options,
    );
    usedGuides = guides;
    guideSearchTerms = symbols;
    for (const guide of guides) signalFor(guide).projectGuide = true;
    for (const [reference, score] of references) signalFor(reference).guideReferenceScore = score;
  }


  // A guide names functions more often than files. Grep those symbols; the
  // rerank below reads the same candidates, so this runs first and its evidence
  // is part of the ranking the rerank then refines.
  if (guideSearchTerms.length > 0 && !options.signal?.aborted && budget.remainingMs() > 220) {
    const symbolSearch = await searchWorkspace(
      realRoot,
      guideSearchTerms,
      // The symbol pass must leave the rerank and the snippets their time: it is
      // additive evidence, while the rerank is the strongest single signal in the
      // ranking (measured: removing its budget cost 5 points on the mined set).
      Math.min(Math.max(searchTimeLeft(budget, 90) - 160, 90), 180),
      options.searchOptions,
    );
    applyGuideSymbols(symbolSearch.hits, signalFor, hitLines, filesByLowerPath);
  }
  // 7. Tests that belong to the strongest source candidates.
  addTestAssociations(signals, files, signalFor);

  // 8. Repo map: PageRank over the repository's symbol graph, seeded with the
  //    evidence above. This is what reaches a module whose name shares nothing
  //    with the request but which the files the request names keep using.
  await applyRepoMap({ realRoot, files, signals, budget, options, signalFor });


  const asksAboutTests = query.keywords.includes("test") || query.keywords.includes("tests")
    || query.keywords.includes("spec") || query.keywords.includes("fixture")
    || query.keywords.includes("ci") || query.keywords.includes("workflow") || query.keywords.includes("release");
  const asksAboutDocs = query.keywords.includes("docs") || query.keywords.includes("documentation")
    || query.keywords.includes("readme");
  for (const [relativePath, entry] of signals) {
    if (LOCKFILE.test(relativePath)) entry.lockfile = true;
    // A guide is a pointer, not an answer: it may stay a candidate, but it
    // should not occupy one of the five slots the model will read.
    if (!asksAboutDocs && !entry.explicitPath && /^docs\/.*\.md$/i.test(relativePath)) {
      entry.documentation = true;
    }
    // A test is the answer only when the request is about tests; otherwise it
    // is a reference that would otherwise outrank the implementation simply
    // because its name starts with the same concept.
    if (TEST_FILE.test(relativePath) && !asksAboutTests) entry.testFile = true;
    // CI configuration and the e2e harness are not the implementation; they are
    // legitimately retrieved, but never at the cost of a source file's slot.
    if (process.env.PI_RETRIEVAL_AUX_PENALTY !== "0" && !asksAboutTests && (relativePath.startsWith(".github/") || relativePath.startsWith("e2e/"))) {
      entry.auxiliary = true;
    }
  }

  // --- Rank ---------------------------------------------------------------
  const multipliers = options.rankMultipliers;
  const ranking = options.ranking ?? defaultRankingMode();
  const rankAll = (
    limit = Infinity,
  ): Array<RankedCandidate<{ relativePath: string; signals: CandidateSignals }>> => {
    const rows = [...signals.entries()].map(([relativePath, entry]) => ({ relativePath, signals: entry }));
    return ranking === "weights"
      ? rankCandidates(rows, limit, multipliers)
      : rankCandidatesFused(rows, limit);
  };
  let ranked = rankAll();
  // The rerank is evidence like any other: it is stored on the candidate and the
  // list is re-scored, so one scoring path produces the order and an evaluation
  // can reproduce it from the collected signals alone (no second read).
  const rerankBonuses = new Map<string, number>();
  if (tokenIndex) {
    // Whole-document coverage from the index: exact, zero reads, and wide enough
    // to score thirty candidates instead of eighteen heads.
    const pool = ranked.slice(0, COVERAGE_POOL).map((entry) => entry.candidate.relativePath);
    for (const hit of coverageScores(tokenIndex, rerankTerms(query), { pool, limit: pool.length })) {
      rerankBonuses.set(
        hit.relativePath,
        Math.round(hit.coverage * RANK_WEIGHTS.contentRerankMax),
      );
    }
  } else {
    const rerank = await computeContentRerankBonuses({ realRoot, ranked, query, budget, options });
    for (const [relativePath, bonus] of rerank.bonuses) rerankBonuses.set(relativePath, bonus);
    for (const [relativePath, found] of rerank.lines) {
      const existing = hitLines.get(relativePath) ?? [];
      hitLines.set(relativePath, [...new Set([...existing, ...found])].sort((a, b) => a - b).slice(0, 8));
    }
  }
  if (rerankBonuses.size > 0) {
    for (const [relativePath, bonus] of rerankBonuses) {
      const entry = signals.get(relativePath);
      if (entry) entry.contentRerankScore = bonus;
    }
    ranked = rankAll();
  }
  if (options.onRankingEvidence) {
    options.onRankingEvidence([...signals.entries()].map(([relativePath, entry]) => ({ relativePath, signals: entry })));
  }
  // --- Text evidence: phrase and declaration ------------------------------
  // Two questions a term index cannot answer, asked of the top of the ranking
  // only: are the request's words next to each other in this file, and does the
  // file *declare* something named after the request. The content read here is
  // reused by the snippet stage.
  const readContents = new Map<string, string>();
  /**
   * The declarations a file's snippet should show: the ones that earned its
   * declaration bonus, best first. "Right file, wrong lines" is the failure mode
   * a file-level metric cannot see, and one anchor per file is a single guess —
   * a file with three plausible declarations gives the window a chance to cover
   * more than the first of them.
   */
  const anchorLines = new Map<string, number[]>();
  const readPool = ranked.slice(0, TEXT_EVIDENCE_POOL);
  if (readPool.length > 0 && !options.signal?.aborted) {
    const phraseTerms = phraseSequence(query);
    const declarationTerms = declarationTermList(query);
    const probe = createRetrievalBudget(
      {
        maxFiles: readPool.length,
        maxFileBytes: TEXT_EVIDENCE_BYTES,
        maxTotalBytes: TEXT_EVIDENCE_BYTES * readPool.length,
        deadlineMs: Math.max(
          40,
          Math.min(budget.remainingMs() - SNIPPET_RESERVED_MS, TEXT_EVIDENCE_DEADLINE_MS),
        ),
      },
      now,
    );
    const documents: TextDocument[] = [];
    for (const entry of readPool) {
      if (probe.expired() || options.signal?.aborted) break;
      const file = await readRetrievalFile({
        cwd: realRoot,
        relativePath: entry.candidate.relativePath,
        allowedRoots: options.allowedRoots,
        budget: probe,
        maxBytes: TEXT_EVIDENCE_BYTES,
        truncate: true,
        now,
      });
      if (!file) continue;
      documents.push({ relativePath: file.relativePath, content: file.content });
      readContents.set(file.relativePath, file.content);
      probeFilesRead += 1;
      probeBytesRead += file.content.length;
      // The window the snippet stage will use: the first lines that mention the
      // request, which is what a reader wants to see.
      if (!hitLines.has(file.relativePath)) {
        const lines = firstTermLines(file.content, phraseTerms);
        if (lines.length > 0) hitLines.set(file.relativePath, lines);
      }
    }
    if (documents.length > 0) {
      // Words that discriminate count for more: a declaration matching
      // "session" (hundreds of files) is weaker evidence than one matching
      // "liveness" (a handful), and that is what separates a sibling from the
      // file the request is about.
      const weights = tokenIndex ? queryTermWeights(tokenIndex, phraseTerms) : undefined;
      const phrases = phraseBonuses(documents, phraseTerms);
      // One call per document answers both questions — the bonus the file earns
      // and the line the snippet is anchored on — so the two cannot disagree, and
      // the declaration scan is paid once.
      const declarations = new Map<string, number>();
      for (const document of documents) {
        const matches = declarationMatches(document.content, declarationTerms, weights ? { weights } : {});
        const [best] = matches;
        if (!best) continue;
        declarations.set(document.relativePath, best.score);
        anchorLines.set(document.relativePath, matches.slice(0, MAX_ANCHORS).map((match) => match.line));
      }
      let changed = false;
      for (const [relativePath, value] of phrases) {
        const entry = signals.get(relativePath);
        if (!entry) continue;
        entry.phraseScore = value;
        changed = true;
      }
      for (const [relativePath, value] of declarations) {
        const entry = signals.get(relativePath);
        if (!entry) continue;
        entry.declarationScore = value;
        changed = true;
      }
      if (changed) ranked = rankAll();
    }
  }

  stats.candidatesConsidered = ranked.length;
  if (ranked.length > MAX_SNIPPETS) stats.truncated = true;

  // --- Snippets -----------------------------------------------------------
  // Read the top candidates first, then *emit* one window per file and only go
  // back for a second window when fewer than MAX_SNIPPETS distinct files could
  // be read. The model sees six snippets, so six files beat three files twice
  // over: a second window from a file that is already quoted cannot introduce a
  // file the model has not seen.
  const snippets: RetrievalSnippet[] = [];
  const windows: Array<{
    relativePath: string;
    content: string;
    ranges: LineRange[];
    score: number;
    reasons: RetrievalReason[];
  }> = [];
  for (const candidate of ranked) {
    if (windows.length >= MAX_SNIPPETS) break;
    if (budget.expired() || options.signal?.aborted) break;
    if (budget.fileCount >= budget.limits.maxFiles) break;

    // The text-evidence stage already read this head through the same safe read
    // layer; reading it twice would only spend budget.
    const cached = readContents.get(candidate.candidate.relativePath);
    const file = cached !== undefined
      ? { relativePath: candidate.candidate.relativePath, content: cached }
      : await readRetrievalFile({
        cwd: realRoot,
        relativePath: candidate.candidate.relativePath,
        allowedRoots: options.allowedRoots,
        budget,
        signal: options.signal,
        now,
        onDiagnostic: sink,
      });
    if (!file) continue;

    const totalLines = countLines(file.content);
    if (totalLines === 0) continue;
    const hits = hitLines.get(candidate.candidate.relativePath) ?? [];
    const anchors = anchorLines.get(candidate.candidate.relativePath);
    // The declarations the request asked about are what the reader wants to see;
    // the lines that merely mention their words are the fallback. One window per
    // file (ten files, ten slots), so this chooses *which* lines, not how many.
    const ranges: LineRange[] = anchors && anchors.length > 0
      ? [declarationWindow(anchors, totalLines)]
      : hits.length > 0
        ? mergeHitWindows(hits, totalLines, CONTEXT_LINES).slice(0, MAX_SNIPPETS_PER_FILE)
        : [{ startLine: 1, endLine: Math.min(totalLines, HEAD_LINES) }];
    windows.push({
      relativePath: candidate.candidate.relativePath,
      content: file.content,
      ranges,
      score: candidate.score,
      reasons: candidate.reasons,
    });
  }

  const emit = (entry: (typeof windows)[number], range: LineRange): boolean => {
    const sliced = sliceSnippet(entry.content, range, MAX_SNIPPET_CHARS);
    if (!sliced) return true;
    if (!budget.chargeInjected(sliced.content.length)) {
      stats.truncated = true;
      return false;
    }
    snippets.push({
      relativePath: entry.relativePath,
      startLine: sliced.startLine,
      endLine: sliced.endLine,
      content: sliced.content,
      hash: hashSnippet(sliced.content),
      score: entry.score,
      reasons: entry.reasons,
      truncated: sliced.truncated,
      untrusted: true,
    });
    return true;
  };

  for (let index = 0; index < MAX_SNIPPETS_PER_FILE; index++) {
    for (const entry of windows) {
      if (snippets.length >= MAX_SNIPPETS) break;
      const range = entry.ranges[index];
      if (!range) continue;
      if (!emit(entry, range)) break;
    }
  }

  snippets.sort((a, b) =>
    b.score - a.score
    || a.relativePath.localeCompare(b.relativePath)
    || a.startLine - b.startLine);

  const candidateLimit = Math.max(1, Math.min(200, Math.trunc(options.candidateLimit ?? 12)));
  const candidates: RetrievalCandidateSummary[] = ranked.slice(0, candidateLimit).map((candidate) => ({
    relativePath: candidate.candidate.relativePath,
    score: candidate.score,
    reasons: candidate.reasons,
  }));
  if (ranked.length > candidates.length) stats.truncated = true;

  return finish(snippets, candidates);
}

// ---------------------------------------------------------------------------
// Path and content helpers
// ---------------------------------------------------------------------------

function basename(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index === -1 ? relativePath : relativePath.slice(index + 1);
}

function dirname(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index === -1 ? "" : relativePath.slice(0, index);
}

function singular(word: string): string {
  return word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

function isExcluded(relativePath: string): boolean {
  if (PI_LOADED_FILES.has(relativePath)) return true;
  // The golden set contains the evaluation prompts themselves; retrieving it
  // would let a task match its own wording instead of the code.
  if (relativePath.startsWith("lib/context-retrieval/eval/")) return true;
  const segments = relativePath.split("/");
  // The last segment is the file itself; a directory looking like "build" only
  // excludes what is below it.
  for (let i = 0; i < segments.length - 1; i++) {
    if (EXCLUDED_DIRECTORIES.has(segments[i].toLowerCase())) return true;
  }
  return false;
}

function isRetrievablePath(relativePath: string): boolean {
  return Boolean(relativePath) && !isExcluded(relativePath) && isSupportedRetrievalType(relativePath);
}

/** A file's path facts, computed once per pass. */
interface PathFacts {
  file: string;
  lowerPath: string;
  lowerName: string;
}

function pathFactsFor(file: string): PathFacts {
  const lowerPath = file.toLowerCase();
  return { file, lowerPath, lowerName: basename(lowerPath) };
}

/**
 * How strongly a path matches one query term, following the @-menu ladder in
 * lib/file-fuzzy.ts but without its top-N truncation: every file is considered
 * and the strength itself becomes the ranking evidence, so a term with forty
 * plausible files does not lose the right one to alphabetical order.
 *
 *   100 basename starts with the term, 80 basename contains it,
 *    55 the rest of the path does.
 */
function pathMatchStrength(facts: PathFacts, term: string): number {
  let best = 0;
  // Repositories name files in the singular and prompts often use the plural
  // (and the other way round): "files" must reach file-access.ts.
  for (const candidate of new Set([term.toLowerCase(), singular(term.toLowerCase())])) {
    if (!candidate) continue;
    if (facts.lowerName.startsWith(candidate)) best = Math.max(best, 100);
    else if (facts.lowerName.includes(candidate)) best = Math.max(best, 80);
    else if (facts.lowerPath.includes(candidate)) best = Math.max(best, 55);
  }
  return best;
}

/** Whether a candidate already has evidence the path ladder should not disturb. */
function hasEvidence(entry: CandidateSignals | undefined): boolean {
  if (!entry) return false;
  return Boolean(
    entry.explicitPath
    || entry.filenameMatch
    || entry.projectGuide
    || (entry.guideReferenceScore ?? 0) > 0
    || entry.testAssociation
    || (entry.symbolHits ?? 0) > 0
    || (entry.errorTextHits ?? 0) > 0
    || (entry.strongContentHits ?? 0) > 0
    || (entry.keywordContentHits ?? 0) > 0,
  );
}

/**
 * Fold git grep hits into candidate signals and per-file hit lines.
 *
 * Which class of term matched decides the evidence's weight: a named symbol or
 * a quoted error string is real evidence, a natural-language keyword is not.
 */
function applyHits(
  hits: WorkspaceSearch["hits"],
  query: RetrievalQuery,
  signalFor: (relativePath: string) => CandidateSignals,
  hitLines: Map<string, number[]>,
  filesByLowerPath: Map<string, string>,
  totalFiles: number,
): void {
  const symbols = new Set(query.symbols);
  const errorTexts = new Set(query.errorTexts);
  const strongStrings = new Set([
    ...query.filenames,
    ...query.routes,
    ...query.paths.map((explicit) => explicit.split("/").pop() ?? explicit),
  ]);

  // Document frequency over the searched workspace: "session" appears in
  // hundreds of files and proves little, "containment" appears in a handful and
  // proves a lot. The hit list is the only corpus this pass needs.
  const termFiles = new Map<string, Set<string>>();
  for (const hit of hits) {
    if (!isRetrievablePath(hit.relativePath)) continue;
    for (const term of new Set(hit.terms)) {
      const bucket = termFiles.get(term);
      if (bucket) bucket.add(hit.relativePath);
      else termFiles.set(term, new Set([hit.relativePath]));
    }
  }
  const idf = (term: string): number =>
    Math.log(1 + Math.max(1, totalFiles) / (1 + (termFiles.get(term)?.size ?? 0)));

  for (const hit of hits) {
    if (!isRetrievablePath(hit.relativePath)) continue;
    const relativePath = filesByLowerPath.get(hit.relativePath.toLowerCase()) ?? hit.relativePath;
    const entry = signalFor(relativePath);

    let idfSum = 0;
    for (const term of new Set(hit.terms)) {
      if (symbols.has(term)) entry.symbolHits = (entry.symbolHits ?? 0) + 1;
      else if (errorTexts.has(term)) entry.errorTextHits = (entry.errorTextHits ?? 0) + 1;
      else if (strongStrings.has(term)) entry.strongContentHits = (entry.strongContentHits ?? 0) + 1;
      else entry.keywordContentHits = (entry.keywordContentHits ?? 0) + 1;
      idfSum += idf(term);
    }
    entry.contentIdfScore = (entry.contentIdfScore ?? 0) + idfSum * 3;

    entry.contentHitLines = (entry.contentHitLines ?? 0) + 1;
    const lines = hitLines.get(relativePath);
    if (lines) lines.push(hit.line);
    else hitLines.set(relativePath, [hit.line]);
  }
  for (const [relativePath, lines] of hitLines) {
    // Keep the early lines: a file that mentions a symbol 40 times should not
    // produce 40 windows.
    hitLines.set(relativePath, [...new Set(lines)].sort((a, b) => a - b).slice(0, MAX_SNIPPETS_PER_FILE * 4));
  }
}

/**
 * Fold a token-index result into candidate signals.
 *
 * The index answers BM25 over two fields (the words a file mentions and the names
 * it declares); this keeps the reason set identical to the grep path, so
 * the weights table and every recorded measurement stay comparable:
 * `contentIdfScore` carries the normalised BM25 score in the same `0..100` band
 * the counts used to produce, and the matched terms are classified exactly as
 * grep hits were (symbol / quoted error / strong string / keyword).
 */
function applyTokenHits(
  hits: readonly TokenHit[],
  query: RetrievalQuery,
  signalFor: (relativePath: string) => CandidateSignals,
): void {
  if (hits.length === 0) return;
  const best = hits[0].score > 0 ? hits[0].score : 1;

  // Which role each query term plays, carried over from the grep path.
  const kinds = new Map<string, "symbol" | "error" | "strong" | "keyword">();
  const classify = (term: string, kind: "symbol" | "error" | "strong" | "keyword"): void => {
    for (const token of queryTokens([term])) {
      if (!kinds.has(token)) kinds.set(token, kind);
    }
  };
  for (const text of query.errorTexts) classify(text, "error");
  for (const symbol of query.symbols) classify(symbol, "symbol");
  for (const filename of query.filenames) classify(filename, "strong");
  for (const route of query.routes) classify(route, "strong");
  for (const path of query.paths) classify(path.split("/").pop() ?? path, "strong");
  for (const keyword of query.keywords) classify(keyword, "keyword");

  for (const hit of hits) {
    const normalised = hit.score / best;
    // A term every third file contains should not turn the whole tree into
    // candidates; the floor is what the grep path got from its line cap.
    if (normalised < INDEX_HIT_FLOOR) continue;
    const entry = signalFor(hit.relativePath);
    // Scale *into* the feature's own cap: the ranker clamps at
    // `RANK_WEIGHTS.contentIdfMax`, so a wider scale would put every strong match
    // in one tie group and hand the order to the path tie-break.
    entry.contentIdfScore = Math.max(entry.contentIdfScore ?? 0, normalised * RANK_WEIGHTS.contentIdfMax);
    let symbols = 0;
    let errors = 0;
    let strong = 0;
    let keywords = 0;
    for (const token of hit.matched) {
      switch (kinds.get(token)) {
        case "symbol": symbols += 1; break;
        case "error": errors += 1; break;
        case "strong": strong += 1; break;
        default: keywords += 1;
      }
    }
    // The symbol field answered too: this file *declares* one of the names the
    // request is about, which is stronger than merely containing the word.
    if (hit.symbolScore > 0) symbols += 1;
    if (symbols > 0) entry.symbolHits = (entry.symbolHits ?? 0) + symbols;
    if (errors > 0) entry.errorTextHits = (entry.errorTextHits ?? 0) + errors;
    if (strong > 0) entry.strongContentHits = (entry.strongContentHits ?? 0) + strong;
    if (keywords > 0) entry.keywordContentHits = (entry.keywordContentHits ?? 0) + keywords;
  }
}

/** Fold the guide-symbol search into its own signal. */
function applyGuideSymbols(
  hits: WorkspaceSearch["hits"],
  signalFor: (relativePath: string) => CandidateSignals,
  hitLines: Map<string, number[]>,
  filesByLowerPath: Map<string, string>,
): void {
  const perFile = new Map<string, { terms: Set<string>; lines: number[] }>();
  for (const hit of hits) {
    if (!isRetrievablePath(hit.relativePath)) continue;
    const relativePath = filesByLowerPath.get(hit.relativePath.toLowerCase()) ?? hit.relativePath;
    let bucket = perFile.get(relativePath);
    if (!bucket) {
      bucket = { terms: new Set(), lines: [] };
      perFile.set(relativePath, bucket);
    }
    for (const term of hit.terms) bucket.terms.add(term);
    bucket.lines.push(hit.line);
  }
  for (const [relativePath, bucket] of perFile) {
    const entry = signalFor(relativePath);
    entry.guideSymbolHits = (entry.guideSymbolHits ?? 0) + bucket.terms.size;
    entry.contentHitLines = (entry.contentHitLines ?? 0) + bucket.lines.length;
    const lines = hitLines.get(relativePath) ?? [];
    hitLines.set(relativePath, [...new Set([...lines, ...bucket.lines])].sort((a, b) => a - b).slice(0, 8));
  }
}

/**
 * The request's words *in the order the user wrote them*.
 *
 * `query.keywords` is re-sorted by how many paths each word names (the grep budget
 * needs that), which would turn "draft restore" into "restore draft" for the
 * phrase stage — so adjacency comes from the raw prompt, filtered to words the
 * parser kept as terms.
 */
function phraseSequence(query: RetrievalQuery): string[] {
  const known = new Set<string>([
    ...query.keywords,
    ...query.symbols,
    ...query.filenames,
    ...query.routes,
    ...query.paths.flatMap((explicit) => explicit.split("/")),
    ...query.errorTexts.flatMap((text) => text.split(/[^A-Za-z0-9_$]+/)),
  ].map((term) => term.toLowerCase()));
  const words = query.raw.toLowerCase().match(/[a-z0-9_$]+/g) ?? [];
  return words.filter((word) => word.length >= 3 && known.has(word));
}

/**
 * Terms the declaration stage matches names against.
 *
 * The parsed evidence (keywords, symbols, file names, paths) *and* the prompt's
 * own word order: a path segment ("draft-store") is a request word, and the
 * declaration that answers it is named after it.
 */
function declarationTermList(query: RetrievalQuery): string[] {
  return [...new Set([
    ...phraseSequence(query),
    ...query.keywords,
    ...query.symbols,
    ...query.filenames,
    ...query.paths.flatMap((explicit) => explicit.split("/")),
  ])];
}

/** The request's words, in the order both rerank stages consume them. */
function rerankTerms(query: RetrievalQuery): string[] {
  return [...new Set([
    ...query.errorTexts,
    ...query.symbols,
    ...query.filenames,
    ...query.routes,
    ...query.paths.map((explicit) => explicit.split("/").pop() ?? explicit),
    ...query.keywords,
  ].map((term) => term.trim()).filter(Boolean))]
    .filter((term) => term.length >= 3)
    .slice(0, RERANK_TERM_LIMIT);
}

/**
 * Second stage: read the heads of the strongest candidates and give the ones
 * that actually discuss the request a bonus.
 *
 * The first stage is limited to a handful of grep patterns by the latency
 * budget, so it cannot answer "does this file talk about the same things as the
 * prompt". Reading ~18 file heads costs a few milliseconds each and answers
 * exactly that. The bonus is capped so this stage nudges the ranking instead of
 * replacing it, and it uses its own budget so it can never starve the snippets.
 */
async function computeContentRerankBonuses(args: {
  realRoot: string;
  ranked: Array<RankedCandidate<{ relativePath: string; signals: CandidateSignals }>>;
  query: RetrievalQuery;
  budget: RetrievalBudget;
  options: RetrieveContextOptions;
}): Promise<{ bonuses: Map<string, number>; lines: Map<string, number[]> }> {
  const empty = { bonuses: new Map<string, number>(), lines: new Map<string, number[]>() };
  const { realRoot, ranked, query, budget, options } = args;
  if (ranked.length < 2 || options.signal?.aborted || budget.expired()) return empty;
  // Leave room for the snippet reads that follow.
  const remaining = budget.remainingMs() - RERANK_RESERVED_FOR_SNIPPETS_MS;
  if (remaining < 40) return empty;

  const terms = [...new Set([
    ...query.errorTexts,
    ...query.symbols,
    ...query.filenames,
    ...query.routes,
    ...query.paths.map((explicit) => explicit.split("/").pop() ?? explicit),
    ...query.keywords,
  ].map((term) => term.trim()).filter(Boolean))]
    .filter((term) => term.length >= 3)
    .slice(0, RERANK_TERM_LIMIT);
  if (terms.length === 0) return empty;

  const pool = ranked.slice(0, RERANK_POOL);
  const probe = createRetrievalBudget(
    {
      maxFiles: pool.length,
      maxFileBytes: RERANK_HEAD_BYTES,
      maxTotalBytes: RERANK_HEAD_BYTES * pool.length,
      deadlineMs: Math.max(40, Math.min(remaining, RERANK_DEADLINE_MS)),
    },
    options.now ?? Date.now,
  );

  const documents: RerankDocument[] = [];
  const lines = new Map<string, number[]>();
  for (const entry of pool) {
    if (probe.expired() || options.signal?.aborted) break;
    const file = await readRetrievalFile({
      cwd: realRoot,
      relativePath: entry.candidate.relativePath,
      allowedRoots: options.allowedRoots,
      budget: probe,
      maxBytes: RERANK_HEAD_BYTES,
      truncate: true,
      now: options.now,
    });
    if (!file) continue;
    documents.push({ relativePath: file.relativePath, content: file.content });
    // The same read that scores the head also says *where* in the head the
    // request's words are — the snippet stage needs line windows, and an index
    // has no lines in it.
    if (lines.size < RERANK_LINE_FILES) {
      lines.set(file.relativePath, firstTermLines(file.content, terms));
    }
  }
  if (documents.length < 2) return empty;
  return { bonuses: termCoverageBonuses(documents, terms), lines };
}

/**
 * First lines of a document that contain one of `terms` (case-insensitive), at
 * most `maxLines`, scanning only the head the rerank actually read.
 */
function firstTermLines(
  content: string,
  terms: readonly string[],
  maxLines = 3,
  maxScanLines = 300,
): number[] {
  const needles = [...new Set(terms.map((term) => term.toLowerCase()))].filter((term) => term.length >= 3);
  if (needles.length === 0) return [];
  const lines = content.split("\n");
  const limit = Math.min(lines.length, maxScanLines);
  const found: number[] = [];
  for (let index = 0; index < limit && found.length < maxLines; index++) {
    const lower = lines[index].toLowerCase();
    if (needles.some((term) => lower.includes(term))) found.push(index + 1);
  }
  return found;
}

/**
 * Add repo-map evidence to the candidates.
 *
 * The map is expensive to build (every file is read once) and cheap to query, so
 * this pass only refreshes a bounded slice — the files the request already points
 * at first — and ranks whatever the cache knows. A cold map therefore contributes
 * little for one pass and a lot after a few, which is the right trade for an
 * 800 ms budget; it never blocks a request.
 */
async function applyRepoMap(args: {
  realRoot: string;
  files: readonly string[];
  signals: Map<string, CandidateSignals>;
  budget: RetrievalBudget;
  options: RetrieveContextOptions;
  signalFor: (relativePath: string) => CandidateSignals;
}): Promise<void> {
  const { realRoot, files, signals, budget, options, signalFor } = args;
  if (options.signal?.aborted) return;

  const seeds = repoMapSeeds(signals.entries());
  if (seeds.size === 0) return;

  // Query first: the cache is cheap to read, and the ranking must reflect the
  // map as it is now. The warm pass is index maintenance and is not awaited, so
  // a cold map never delays this turn.
  const scores = repoMapScores({
    cwd: realRoot,
    seeds,
    walk: false,
    ...(options.repoMapCachePath ? { cachePath: options.repoMapCachePath } : {}),
  });
  for (const [relativePath, score] of scores) {
    // Below the floor the signal is "somewhere in the middle", which the other
    // evidence already covers; excluded paths (demo/, build output, docs) are
    // not answers either.
    if (score < REPO_MAP_SCORE_FLOOR || !isRetrievablePath(relativePath)) continue;
    signalFor(relativePath).repoMapScore = score;
  }

  if (options.repoMapWarm !== true) return;
  if (budget.remainingMs() < REPO_MAP_WARM_MIN_REMAINING_MS) return;
  scheduleRepoMapWarm({
    cwd: realRoot,
    files,
    maxScanFiles: MAX_REPO_MAP_FILES,
    priority: [...seeds.entries()].sort((a, b) => b[1] - a[1]).map(([relativePath]) => relativePath),
    deadlineMs: REPO_MAP_WARM_DEADLINE_MS,
    ...(options.now ? { now: options.now } : {}),
    ...(options.repoMapCachePath ? { cachePath: options.repoMapCachePath } : {}),
    ...(options.repoMapGit ? { git: options.repoMapGit } : {}),
  });
}

/**
 * The guide stage: which docs/*.md are on-topic, and which repository files the
 * matching *sections* of those docs name.
 *
 * A guide is read once; it is then split into sections and scored section by
 * section. That granularity matters because a guide covers several topics: the
 * "Running state polling" section of sessions.md names the four files a
 * cross-window question is about, while the rest of the same guide names twenty
 * unrelated ones.
 *
 * Being read here is not authorization: the paths a guide names are still only
 * candidates and still go through the safe read layer.
 */
async function analyseGuides(
  realRoot: string,
  files: readonly string[],
  query: RetrievalQuery,
  signals: Map<string, CandidateSignals>,
  filesByLowerPath: Map<string, string>,
  budget: RetrievalBudget,
  options: RetrieveContextOptions,
): Promise<{ guides: string[]; references: Map<string, number>; symbols: string[] }> {
  const terms = [...new Set([
    ...query.keywords.map((term) => singular(term.toLowerCase())),
    ...query.symbols.map((symbol) => singular(symbol.toLowerCase())),
    // A quoted error names the code that produced it; its words are what a
    // document section contains, the full phrase usually is not.
    ...errorTextWords(query).map(singular),
  ])].filter((term) => term.length >= 3);
  if (terms.length === 0) return { guides: [], references: new Map(), symbols: [] };

  const candidates = guideCandidates(files, signals, terms, /[\u3400-\u9fff]/.test(query.raw));
  if (candidates.length === 0) return { guides: [], references: new Map(), symbols: [] };
  // A 50 ms floor is deliberate: the candidates are ordered by relevance, so even
  // a truncated probe reads the single best guide, and that pointer is worth more
  // than the milliseconds it costs (measured: refusing short probes cost 12 points
  // on the curated set).
  const guideTime = Math.max(50, searchTimeLeft(budget, 0));

  const probe = createRetrievalBudget(
    {
      maxFiles: Math.min(candidates.length, MAX_GUIDE_CANDIDATES),
      maxFileBytes: budget.limits.maxFileBytes,
      maxTotalBytes: 2 * 1024 * 1024,
      deadlineMs: Math.min(guideTime, 300),
    },
    options.now ?? Date.now,
  );

  const nameScores = new Map(candidates.map((candidate) => [candidate.file, candidate.nameScore]));
  const sections: GuideSection[] = [];
  const headingBonus = new Map<string, number>();
  const read: string[] = [];
  for (const candidate of candidates) {
    if (read.length >= MAX_GUIDE_CANDIDATES + INDEX_GUIDES.length || probe.expired()) break;
    if (read.includes(candidate.file)) continue;
    read.push(candidate.file);
    const file = await readRetrievalFile({
      cwd: realRoot,
      relativePath: candidate.file,
      allowedRoots: options.allowedRoots,
      budget: probe,
      now: options.now,
    });
    if (!file) continue;
    // A guide named after the topic is a better pointer than one that merely
    // mentions it: carry that in as a small bonus.
    headingBonus.set(candidate.file, Math.min(12, candidate.nameScore / 2));
    sections.push(...splitGuideSections(candidate.file, file.content));
  }

  // Whole-document references: every path the guide names, capped so one long
  // document's file list cannot become the candidate pool.
  const wholeDocs = read.map((guide) => ({
    guide,
    heading: "",
    line: 1,
    // Headings carry file names as often as the prose does
    // ("## AgentSession lifecycle (lib/rpc-manager.ts)").
    body: sections
      .filter((section) => section.guide === guide)
      .map((section) => `${section.heading}\n${section.body}`)
      .join("\n"),
  }));
  const wholeScored = scoreGuideSections(wholeDocs, terms, headingBonus, { lengthNormalize: true });
  const picked = wholeScored.slice(0, MAX_GUIDES);

  const references = new Map<string, number>();
  const guides: string[] = [];
  let total = 0;
  picked.forEach((section, rank) => {
    if (!guides.includes(section.guide)) guides.push(section.guide);
    if (total >= MAX_GUIDE_REFERENCES) return;
    const relevance = Math.min(1, (nameScores.get(section.guide) ?? 0) / 20);
    const weight = Math.max(0, 55 + relevance * 45 - rank * 10);
    const mentioned = new Set<string>();
    let order = 0;
    for (const match of section.body.matchAll(GUIDE_PATH_REFERENCE)) {
      if (order >= MAX_REFERENCES_PER_GUIDE || total >= MAX_GUIDE_REFERENCES) break;
      for (const actual of expandGuideReference(match[1] ?? "", files, filesByLowerPath)) {
        if (mentioned.has(actual) || total >= MAX_GUIDE_REFERENCES) continue;
        if (order >= MAX_REFERENCES_PER_GUIDE) break;
        mentioned.add(actual);
        total += 1;
        // Earlier mentions matter more, and a second guide naming the same file
        // is confirmation.
        const score = Math.max(0, weight - Math.min(6, order * 0.5)) + (references.has(actual) ? 8 : 0);
        references.set(actual, Math.min(100, Math.max(references.get(actual) ?? 0, score)));
        order += 1;
      }
    }
  });

  // A section of a chosen guide that matches the request is a sharper pointer
  // than the document as a whole: the "Running state polling" section names the
  // four files a cross-window question needs, while the same guide also names
  // twenty unrelated ones. Both signals are kept; the section only adds.
  const chosenSet = new Set(guides);
  // The agent handbook and CONTEXT.md are the repository's own index: their
  // best-matching section is always considered, even when the whole-document
  // ranking puts them fourth (a 60 KiB document rarely wins that comparison).
  const guideSections = sections.filter((section) =>
    chosenSet.has(section.guide) || INDEX_GUIDES.includes(section.guide));
  const topSections = scoreGuideSections(guideSections, terms, headingBonus).slice(0, MAX_GUIDE_SECTIONS);
  topSections.forEach((section, rank) => {
    const bonus = Math.max(20, (GUIDE_SECTION_WEIGHTS[rank] ?? 60) - 20);
    let order = 0;
    for (const match of `${section.heading}\n${section.body}`.matchAll(GUIDE_PATH_REFERENCE)) {
      if (order >= MAX_REFERENCES_PER_GUIDE) break;
      for (const actual of expandGuideReference(match[1] ?? "", files, filesByLowerPath)) {
        const score = Math.min(100, bonus - Math.min(10, order));
        references.set(actual, Math.max(references.get(actual) ?? 0, score));
        order += 1;
      }
    }
  });

  return { guides, references, symbols: guideSymbols(topSections) };
}
/**
 * Candidate guides: docs/*.md whose own name matches the request, plus docs that
 * already matched a strong content term. A translated mirror is skipped when the
 * request is not in that language — `docs/worktrees.md` and
 * `docs/worktrees.zh-CN.md` are the same document, and both would otherwise be
 * read and cited twice.
 */
function guideCandidates(
  files: readonly string[],
  signals: Map<string, CandidateSignals>,
  terms: readonly string[],
  promptHasCjk: boolean,
): Array<{ file: string; nameScore: number }> {
  const candidates: Array<{ file: string; nameScore: number }> = [];
  for (const file of files) {
    if (!promptHasCjk && /\.zh-[a-z]+\.md$/i.test(file)) continue;
    const match = GUIDE_FILE.exec(file);
    if (!match) continue;
    const tokens = (match[1].toLowerCase().match(/[a-z0-9]+/g) ?? []).map(singular);
    let nameScore = 0;
    for (const term of terms) {
      for (const token of tokens) {
        if (token === term) nameScore += term.length * 2;
        else if (token.length >= 4 && term.length >= 4 && (token.includes(term) || term.includes(token))) nameScore += 2;
      }
    }
    if (nameScore === 0) continue;
    if (file.startsWith("docs/agents/")) nameScore += 3;
    else if (file.startsWith("docs/adr/")) nameScore += 2;
    candidates.push({ file, nameScore });
  }
  // A doc whose own text matched the request is on topic even when its file name
  // does not ("streaming bubble" → sessions.md).
  for (const [file, entry] of signals) {
    if (!GUIDE_FILE.test(file)) continue;
    const contentScore = Math.min(40, entry.contentIdfScore ?? 0)
      + (entry.symbolHits ?? 0) * 8
      + (entry.errorTextHits ?? 0) * 8
      + (entry.strongContentHits ?? 0) * 8
      + (entry.keywordContentHits ?? 0) * 2;
    if (contentScore <= 0) continue;
    const named = candidates.find((candidate) => candidate.file === file);
    if (named) named.nameScore += contentScore;
    else candidates.push({ file, nameScore: contentScore });
  }

  for (const indexGuide of INDEX_GUIDES) {
    if (!candidates.some((candidate) => candidate.file === indexGuide)) {
      candidates.push({ file: indexGuide, nameScore: 14 });
    }
  }
  candidates.sort((a, b) => b.nameScore - a.nameScore || a.file.localeCompare(b.file));
  return candidates;
}

/**
 * Attach convention-based tests to the strongest source candidates:
 * `lib/x.ts` → `lib/x.test.mjs`, `lib/x.import.test.mjs`, `lib/__tests__/x.test.ts`.
 */
function addTestAssociations(
  signals: Map<string, CandidateSignals>,
  files: readonly string[],
  signalFor: (relativePath: string) => CandidateSignals,
): void {
  const preliminary = rankCandidates(
    [...signals.entries()].map(([relativePath, entry]) => ({ relativePath, signals: entry })),
    8,
  );
  let attached = 0;
  for (const candidate of preliminary) {
    if (attached >= 3) break;
    const relativePath = candidate.candidate.relativePath;
    if (candidate.candidate.signals.projectGuide || TEST_FILE.test(relativePath)) continue;
    const directory = dirname(relativePath);
    const stem = basename(relativePath).replace(/\.[^.]+$/, "");
    const prefixes = directory
      ? [`${directory}/${stem}.`, `${directory}/__tests__/${stem}.`]
      : [`${stem}.`, `__tests__/${stem}.`];
    let found = 0;
    for (const file of files) {
      if (!TEST_FILE.test(file)) continue;
      if (!prefixes.some((prefix) => file.startsWith(prefix))) continue;
      signalFor(file).testAssociation = true;
      found += 1;
      if (found >= MAX_TEST_CANDIDATES_PER_SOURCE) break;
    }
    attached += 1;
  }
}

/**
 * Non-git fallback: read a bounded set of strongly path-matched candidates and
 * search their text for the query terms. Uses its own probe budget so the
 * snippet budget stays intact for what is actually injected.
 */
async function probeDirectory(
  realRoot: string,
  files: readonly string[],
  query: RetrievalQuery,
  budget: RetrievalBudget,
  options: RetrieveContextOptions,
  hitLines: Map<string, number[]>,
): Promise<WorkspaceSearch> {
  const terms = strongSearchTerms(query);
  if (terms.length === 0) return { available: false, timedOut: false, hits: [], dirty: new Set() };

  const probe = createRetrievalBudget(
    {
      maxFiles: MAX_PROBE_FILES,
      maxTotalBytes: 2 * 1024 * 1024,
      maxFileBytes: budget.limits.maxFileBytes,
      deadlineMs: Math.max(50, Math.min(budget.remainingMs(), 500)),
    },
    options.now ?? Date.now,
  );
  const lowerTerms = terms.map((term) => term.toLowerCase());

  const candidates: string[] = [];
  for (const term of pathSearchTerms(query, 4)) {
    for (const facts of files.map(pathFactsFor)) {
      // Only strong path matches are worth opening in the fallback: weaker ones
      // would spend the probe budget on noise.
      if (pathMatchStrength(facts, term) < 60) continue;
      if (!candidates.includes(facts.file)) candidates.push(facts.file);
      if (candidates.length >= MAX_PROBE_FILES) break;
    }
    if (candidates.length >= MAX_PROBE_FILES) break;
  }

  if (candidates.length === 0) {
    // Nothing matched by path; a small directory gives no better hint, so probe
    // the shallowest files rather than returning nothing.
    for (const file of [...files].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))) {
      candidates.push(file);
      if (candidates.length >= MAX_PROBE_FILES) break;
    }
  }

  const hits: WorkspaceSearch["hits"] = [];
  for (const relativePath of candidates) {
    if (probe.expired()) break;
    const file = await readRetrievalFile({
      cwd: realRoot,
      relativePath,
      allowedRoots: options.allowedRoots,
      budget: probe,
      now: options.now,
    });
    if (!file) continue;
    const lines = file.content.replace(/\r\n/g, "\n").split("\n");
    lines.forEach((text, index) => {
      const lower = text.toLowerCase();
      const matched = terms.filter((_term, position) => lower.includes(lowerTerms[position]));
      if (matched.length === 0) return;
      hits.push({ relativePath, line: index + 1, terms: matched });
      const bucket = hitLines.get(relativePath);
      if (bucket) bucket.push(index + 1);
      else hitLines.set(relativePath, [index + 1]);
    });
  }
  return { available: false, timedOut: probe.expired(), hits, dirty: new Set() };
}

/** Re-exported so a caller can read the plan's snippet cap without importing internals. */
export { MAX_SNIPPETS, MAX_SNIPPET_CHARS };
