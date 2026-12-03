import { isSupportedRetrievalType, normalizeRetrievalPath } from "./policy";
import { stemTerm } from "./terms";

// ============================================================================
// Prompt → retrieval query.
//
// The deterministic retriever has no language model to understand the request,
// so this module does the only thing it can do honestly: pull out the tokens
// that are worth searching for, and rank the evidence behind each one. It is a
// recall device, not an intent classifier — a wrong term costs one grep, and
// the caller's budgets bound the total cost.
//
// Pure on purpose: token classification is where "the retriever found the wrong
// thing" usually starts, so it must be testable without a repository.
// ============================================================================

export interface RetrievalQuery {
  /** The user's request, untouched. */
  raw: string;
  /** Explicit workspace-relative paths (validated by normalizeRetrievalPath). */
  paths: string[];
  /** Bare file names such as `models.json`. */
  filenames: string[];
  /** Identifiers: CamelCase, snake_case, ALL_CAPS, or backticked symbols. */
  symbols: string[];
  /** API routes such as `/api/models`. */
  routes: string[];
  /** Quoted error text worth matching verbatim. */
  errorTexts: string[];
  /** Remaining natural-language terms, lowercased. */
  keywords: string[];
}

const EMPTY_QUERY: RetrievalQuery = {
  raw: "",
  paths: [],
  filenames: [],
  symbols: [],
  routes: [],
  errorTexts: [],
  keywords: [],
};

const LIMITS = {
  paths: 6,
  filenames: 6,
  symbols: 8,
  routes: 4,
  errorTexts: 3,
  keywords: 16,
} as const;

/** Words that carry no retrieval signal; instructions and glue. */
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "than", "that", "this", "these", "those",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did", "done",
  "have", "has", "had", "having", "can", "could", "should", "would", "might", "must", "may",
  "will", "shall", "to", "of", "in", "on", "at", "by", "for", "with", "without", "from",
  "into", "onto", "over", "under", "about", "as", "so", "not", "no", "nor", "only", "just",
  "also", "too", "very", "much", "many", "more", "most", "some", "any", "all", "each",
  "it", "its", "they", "them", "their", "there", "here", "where", "when", "while", "which",
  "who", "whom", "whose", "what", "why", "how", "i", "we", "you", "he", "she", "my", "our",
  "your", "me", "us", "please", "explain", "describe", "tell", "show", "make", "made",
  "add", "fix", "change", "update", "review", "use", "using", "used", "get", "got", "need",
  "needs", "want", "wants", "should", "after", "before", "during", "between", "through",
  "still", "already", "now", "new", "old", "one", "two", "some", "same", "different",
  "instead", "because", "since", "until", "unless", "however", "though", "although",
  // Chinese glue/instruction words; CJK text has no spaces, so whole runs are
  // compared, which is why these are multi-character.
  "的", "了", "是", "在", "和", "与", "及", "等", "为", "把", "被", "这", "那", "个",
  "请", "我们", "你们", "可以", "需要", "应该", "如何", "为什么", "哪里", "怎么", "什么",
  "一个", "一下", "现在", "然后", "但是", "因为", "所以", "如果", "以及", "进行", "实现",
]);

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const HAS_CJK = /[\u3400-\u9fff]/;
// A leading dot is part of the token: `.env` is a file, not the word "env".
const EDGE_PUNCTUATION = /^[;:!?()[\]{}<>"'`|]+|[.,;:!?()[\]{}<>"'`|]+$/g;
const QUOTED_SPAN = /`([^`\n]{1,200})`|"([^"\n]{1,200})"|'([^'\n]{1,200})'/g;

function isRoute(candidate: string): boolean {
  return /^\/(?:api|app)?\/?[\w-]+(\/[\w\-./[\]]*)*$/.test(candidate) && candidate.startsWith("/api");
}

function isFilename(candidate: string): boolean {
  return /^[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(candidate)
    && isSupportedRetrievalType(candidate);
}

function isSymbol(candidate: string): boolean {
  if (!IDENTIFIER.test(candidate) || candidate.length < 3) return false;
  // PascalCase / camelCase / snake_case / ALL_CAPS; plain lowercase words are
  // keywords, not symbols.
  if (candidate.includes("_") || candidate.includes("$")) return true;
  if (/^[A-Z0-9_]+$/.test(candidate)) return true;
  return /[a-z][A-Z]|[A-Z][a-z]+[A-Z]/.test(candidate);
}

function looksLikeErrorText(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length < 8) return false;
  if (/error|exception|cannot|can't|could not|does not|doesn't|failed|undefined|not a function|not found/i.test(trimmed)) {
    return true;
  }
  return /\s/.test(trimmed) && trimmed.length >= 16;
}

function splitKeywords(text: string): string[] {
  const words = text.split(/[\s]+/);
  const keywords: string[] = [];
  for (const word of words) {
    const cleaned = word.replace(EDGE_PUNCTUATION, "").replace(/[。，、；：！？（）【】《》“”‘’]/g, "");
    if (!cleaned) continue;
    if (HAS_CJK.test(cleaned)) {
      if (cleaned.length >= 2 && !STOPWORDS.has(cleaned)) keywords.push(cleaned);
      continue;
    }
    if (!/[A-Za-z]/.test(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (lower.length < 3 || STOPWORDS.has(lower)) continue;
    keywords.push(lower);
  }
  return keywords;
}

function pushUnique(list: string[], value: string, limit: number): void {
  if (list.length >= limit) return;
  if (value && !list.includes(value)) list.push(value);
}

/**
 * Turn a user prompt into search terms.
 *
 * Every list is capped, so a 10 000-character paste cannot turn one request
 * into hundreds of greps. Order is preserved: stronger evidence (quoted error
 * text, explicit paths) first.
 */
export function parseRetrievalQuery(prompt: string): RetrievalQuery {
  if (typeof prompt !== "string" || !prompt.trim()) return { ...EMPTY_QUERY };

  const query: RetrievalQuery = {
    raw: prompt,
    paths: [],
    filenames: [],
    symbols: [],
    routes: [],
    errorTexts: [],
    keywords: [],
  };

  // Quoted spans are the strongest signal a plain prompt carries: users quote
  // what they saw (`...`), what they ran ("..."), or what broke ('...').
  const quoted: string[] = [];
  for (const match of prompt.matchAll(QUOTED_SPAN)) {
    const span = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!span) continue;
    quoted.push(span);
  }
  const unquoted = prompt.replace(QUOTED_SPAN, " ");

  const classify = (candidate: string, fromQuote: boolean): void => {
    const value = candidate.trim();
    if (!value) return;
    // A quoted error message wins over every other reading: users paste what
    // they saw, and such a message often contains a path
    // ("Cannot find module .../quickjs.wasm"), which must not be mistaken for a
    // candidate path and thrown away.
    if (fromQuote && looksLikeErrorText(value)) {
      pushUnique(query.errorTexts, value, LIMITS.errorTexts);
      return;
    }
    if (isRoute(value)) {
      pushUnique(query.routes, value, LIMITS.routes);
      return;
    }
    if (value.includes("/") || value.includes("\\")) {
      const check = normalizeRetrievalPath(value);
      if (check.ok && isSupportedRetrievalType(check.path)) {
        pushUnique(query.paths, check.path, LIMITS.paths);
      }
      // A path-looking token is never searched as one string, but its segments
      // are still words: `worktree/branch` must yield "worktree" and
      // `~/.pi/agent/mcp.json` must yield "mcp" and "json".
      for (const piece of value.split(/[\/]+/)) {
        for (const keyword of splitKeywords(piece)) {
          pushUnique(query.keywords, keyword, LIMITS.keywords);
        }
      }
      return;
    }
    if (isFilename(value)) {
      pushUnique(query.filenames, value, LIMITS.filenames);
      return;
    }
    if (isSymbol(value)) {
      pushUnique(query.symbols, value, LIMITS.symbols);
      return;
    }
    if (looksLikeErrorText(value)) {
      pushUnique(query.errorTexts, value, LIMITS.errorTexts);
      return;
    }
    for (const keyword of splitKeywords(value)) {
      pushUnique(query.keywords, keyword, LIMITS.keywords);
    }
  };

  for (const span of quoted) classify(span, true);
  for (const token of unquoted.split(/\s+/)) {
    const cleaned = token.replace(EDGE_PUNCTUATION, "");
    if (!cleaned) continue;
    classify(cleaned, false);
    // A path or symbol token also carries useful plain words around its
    // separators (`rpc-manager` → `rpc`, `manager`).
    if (/[-/._]/.test(cleaned) && !query.paths.includes(cleaned)) {
      for (const keyword of splitKeywords(cleaned.replace(/[-/._]+/g, " "))) {
        pushUnique(query.keywords, keyword, LIMITS.keywords);
      }
    }
  }

  return query;
}

/** Whether the prompt produced anything worth searching for. */
export function isEmptyQuery(query: RetrievalQuery): boolean {
  return query.paths.length === 0
    && query.filenames.length === 0
    && query.symbols.length === 0
    && query.routes.length === 0
    && query.errorTexts.length === 0
    && query.keywords.length === 0;
}

/**
 * The terms worth sending to `git grep`, strongest first: quoted error text,
 * symbols, file names, API routes, the basenames of explicit paths (a path
 * itself rarely appears in file *content*, its name does), and finally a few
 * natural-language keywords — a prose-only request has nothing else to search
 * for.
 */
export function strongSearchTerms(query: RetrievalQuery, limit = 8): string[] {
  const terms: string[] = [];
  const add = (value: string): void => {
    const term = value.trim();
    if (!term || terms.includes(term) || terms.length >= limit) return;
    terms.push(term);
  };
  for (const text of query.errorTexts) add(text);
  for (const symbol of query.symbols) add(symbol);
  for (const filename of query.filenames) add(filename);
  for (const route of query.routes) add(route);
  for (const path of query.paths) add(path.split("/").pop() ?? path);
  // A grep pass costs one scan per pattern, so the eight slots are budgeted:
  // after the named evidence (symbols, file names, routes, error text), the
  // caller's keyword order decides — the retriever puts the repository's
  // domain words first, because "session" earns a slot and "ago" does not.
  for (const keyword of query.keywords) add(keyword);
  return terms;
}

/**
 * Path-fragment terms for fuzzy path matching. Kept separate from
 * strongSearchTerms: `manager` is a useful path fragment and a useless grep
 * pattern.
 */
export function pathSearchTerms(query: RetrievalQuery, limit = 6): string[] {
  const terms: string[] = [];
  const add = (value: string): void => {
    if (!value || terms.includes(value) || terms.length >= limit) return;
    terms.push(value);
  };
  for (const path of query.paths) {
    for (const segment of path.split("/")) {
      if (segment) add(segment.replace(/\.[^.]+$/, ""));
    }
  }
  for (const filename of query.filenames) add(filename.replace(/\.[^.]+$/, ""));
  for (const symbol of query.symbols) add(symbol);
  for (const keyword of query.keywords) add(keyword);
  return terms;
}

/**
 * Distinctive words from the quoted error messages.
 *
 * A quoted error identifies the code that produced it ("runToolCall",
 * "quickjs-wasi"), but the full phrase rarely appears verbatim in the document
 * that explains it. Its words do, so sections and guides are matched against
 * those instead.
 */
export function errorTextWords(query: RetrievalQuery, limit = 8): string[] {
  const words: string[] = [];
  const generic = new Set([
    "cannot", "could", "does", "error", "failed", "module", "named", "provide",
    "found", "missing", "export", "import", "undefined", "cannot", "cannot",
  ]);
  for (const text of query.errorTexts) {
    for (const token of text.split(/[^A-Za-z0-9_$]+/)) {
      if (token.length < 4) continue;
      const lower = token.toLowerCase();
      if (generic.has(lower) || words.includes(lower)) continue;
      words.push(lower);
      if (words.length >= limit) return words;
    }
  }
  return words;
}

export interface SearchTermOptions {
  /** Patterns the grep budget allows. */
  limit?: number;
  /** How many files each keyword names, from the project file index. */
  pathCounts?: ReadonlyMap<string, number>;
  /**
   * Keyword slots reserved for terms that match no path at all. Domain words
   * find the area; one or two rare words can separate the file inside it. The
   * default is 0 because a larger share measurably cost bug-fix recall.
   */
  rareSlots?: number;
}

/**
 * The terms worth spending a grep pattern on.
 *
 * Two classes of keyword matter, and they are not the same words. **Domain
 * words** name many files ("session", "worktree") and anchor the search in the
 * right area; **rare words** ("containment", "overnight") barely appear in any
 * path but are what actually separates the one relevant file from its
 * neighbours. Spending every slot on domain words finds the area and not the
 * file; spending every slot on rare ones loses the area.
 *
 * Named evidence (error text, symbols, file names, routes, path basenames) is
 * taken first, but never more than half the budget: a prompt that quotes three
 * symbols would otherwise leave the prose — where the topic words live — with
 * nothing.
 */
export function selectSearchTerms(query: RetrievalQuery, options: SearchTermOptions = {}): string[] {
  const limit = Math.max(1, options.limit ?? 8);
  const counts = options.pathCounts ?? new Map<string, number>();
  const terms: string[] = [];
  const add = (value: string): void => {
    const term = value.trim();
    if (!term || terms.length >= limit || terms.includes(term)) return;
    terms.push(term);
  };

  // 1. Named evidence, at most half the slots.
  const namedBudget = Math.max(2, Math.ceil(limit / 2));
  const named = (): boolean => terms.length < namedBudget;
  for (const text of query.errorTexts) if (named()) add(text);
  for (const symbol of query.symbols) if (named()) add(symbol);
  for (const filename of query.filenames) if (named()) add(filename);
  for (const route of query.routes) if (named()) add(route);
  for (const explicit of query.paths) if (named()) add(explicit.split("/").pop() ?? explicit);

  // 2. Keywords, alternating domain and rare so both classes get a slot.
  const keywordPathCount = (keyword: string): number => counts.get(keyword) ?? 0;
  const domain = query.keywords
    .filter((keyword) => keyword.length >= 3 && keywordPathCount(keyword) >= 2)
    .sort((a, b) => keywordPathCount(b) - keywordPathCount(a) || b.length - a.length || a.localeCompare(b));
  const rare = query.keywords
    .filter((keyword) => keyword.length >= 3 && keywordPathCount(keyword) < 2)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));

  const rareSlots = Math.max(0, Math.min(options.rareSlots ?? 0, limit - terms.length));
  const mergeOrder: string[] = [
    ...domain.slice(0, Math.max(0, limit - terms.length - rareSlots)),
    ...rare.slice(0, rareSlots),
    ...domain.slice(Math.max(0, limit - terms.length - rareSlots)),
    ...rare.slice(rareSlots),
  ];
  const seenStems = new Set<string>();
  for (const keyword of mergeOrder) {
    const stem = stemTerm(keyword);
    if (seenStems.has(stem)) continue;
    seenStems.add(stem);
    add(keyword);
  }
  // 3. Anything left (a very short prompt, or all-named evidence) fills in
  //    order, still honouring the stem de-duplication.
  for (const keyword of query.keywords) {
    const stem = stemTerm(keyword);
    if (seenStems.has(stem)) continue;
    seenStems.add(stem);
    add(keyword);
  }
  return terms;
}
