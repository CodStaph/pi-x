// ============================================================================
// Repo map: the symbol graph, and PageRank over it.
//
// A file can be the right answer without sharing a single word with the
// request: `lib/draft-store.ts` never appears in "a half-typed message should
// survive switching chats", but `components/ChatInput.tsx` imports it, and the
// composer is a file the request does name. Aider calls this a repo map
// (tree-sitter tags → defines/references graph → PageRank); this is the same
// idea without the parser dependency: definitions come from the declaration
// syntax of the languages this repository uses, references are *identifiers
// that are defined somewhere in the repository*, which is what keeps the graph
// from filling up with local variables.
//
// Pure: extraction, graph and ranking only. Reading files and caching the
// result live in repo-map-cache.ts.
// ============================================================================

/** Symbols a file declares. */
export interface FileSymbols {
  relativePath: string;
  /** Names this file defines (exported or not; the graph only needs identity). */
  defines: string[];
  /** Global symbol names this file mentions. */
  references: string[];
}

export interface RepoGraph {
  /** Files that were analysed. */
  nodes: string[];
  /** Edge `from → to` with a weight: `from` uses a symbol `to` defines. */
  edges: Array<{ from: string; to: string; weight: number }>;
}

/** Declarations worth treating as symbols: functions, classes, types, constants. */
const DECLARATION_PATTERNS: RegExp[] = [
  /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]{2,})/g,
  /\b(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]{2,})/g,
  /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]{2,})\s*(?::|=|<)/g,
  /\b(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]{2,})/g,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]{2,})/gm,
  /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_][\w]{2,})/gm,
  /^\s*def\s+([A-Za-z_][\w]{2,})/gm,
  /^\s*class\s+([A-Za-z_][\w]{2,})/gm,
];

/** Identifiers that are language or runtime noise rather than project symbols. */
const IDENT_IGNORE = new Set([
  "useState", "useEffect", "useMemo", "useCallback", "useRef", "useReducer", "useContext",
  "console", "process", "window", "document", "globalThis", "JSON", "Promise", "Symbol",
  "Array", "Object", "String", "Number", "Boolean", "Date", "Error", "Map", "Set", "WeakMap",
  "undefined", "function", "return", "typeof", "instanceof", "constructor", "prototype",
  "exports", "default", "require", "import", "export", "async", "await", "yield", "class",
]);

const IDENTIFIER = /\b[A-Za-z_$][\w$]{3,}\b/g;

/** Declared symbols of one source file. */
export function extractDefinitions(content: string): string[] {
  const names = new Set<string>();
  for (const pattern of DECLARATION_PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const name = match[1];
      if (!name || IDENT_IGNORE.has(name)) continue;
      names.add(name);
      if (names.size >= 400) return [...names];
    }
  }
  return [...names];
}

export interface Declaration {
  name: string;
  /** 1-based line of the declaration. */
  line: number;
  /**
   * Whether the declaration is exported. An exported name is the module's
   * surface — the thing a question about the module is usually about — while a
   * private helper is an implementation detail.
   */
  exported: boolean;
}

/**
 * Declarations with their line numbers.
 *
 * The same patterns `extractDefinitions()` uses, so "which names does this file
 * declare" and "where does it declare them" can never disagree. The line is
 * derived from the match offset, which is why the patterns are applied to the
 * whole text rather than line by line.
 */
export function extractDeclarationLines(content: string): Declaration[] {
  const found: Declaration[] = [];
  const seen = new Set<string>();
  // Line starts once, then a binary search per match: slicing the prefix per
  // match is O(file) each, and a 64 KiB head with 200 symbols cost ~170 ms.
  const lineStarts = [0];
  for (let index = 0; index < content.length; index++) {
    if (content.charCodeAt(index) === 10) lineStarts.push(index + 1);
  }
  const lineOf = (offset: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  for (const pattern of DECLARATION_PATTERNS) {
    // A fresh lastIndex per pattern: the tables are module constants and `g`
    // regexes carry state between calls.
    const regex = new RegExp(pattern.source, pattern.flags);
    for (const match of content.matchAll(regex)) {
      const name = match[1];
      if (!name || IDENT_IGNORE.has(name) || seen.has(name)) continue;
      seen.add(name);
      const line = lineOf(match.index ?? 0);
      found.push({ name, line, exported: /export/.test(match[0]) });
      if (found.length >= 400) return found;
    }
  }
  found.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
  return found;
}

/**
 * Identifier-shaped candidates a file mentions.
 *
 * The cache extracts per file, before the repository-wide definition set is
 * known, so this keeps anything that *looks* like a project symbol (CamelCase,
 * snake_case, ALL_CAPS, or a name long enough to be deliberate) and lets
 * buildRepoGraph intersect with the definitions it actually has. Filtering here
 * by "defined in this file" would have kept only self-references.
 */
export function extractReferences(content: string, limit = 120): string[] {
  const found = new Set<string>();
  for (const match of content.matchAll(IDENTIFIER)) {
    const name = match[0];
    if (found.has(name) || IDENT_IGNORE.has(name)) continue;
    const symbolic = /[a-z][A-Z]/.test(name) || name.includes("_") || /^[A-Z0-9]{3,}$/.test(name);
    if (!symbolic && name.length < 8) continue;
    found.add(name);
    if (found.size >= limit) break;
  }
  return [...found];
}

/** Build the directed graph: a file points at every file whose symbols it uses. */
export function buildRepoGraph(files: ReadonlyArray<FileSymbols>): RepoGraph {
  const definers = new Map<string, string[]>();
  for (const file of files) {
    for (const name of file.defines) {
      const list = definers.get(name);
      if (list) list.push(file.relativePath);
      else definers.set(name, [file.relativePath]);
    }
  }

  const weights = new Map<string, number>();
  for (const file of files) {
    for (const name of file.references) {
      for (const definer of definers.get(name) ?? []) {
        if (definer === file.relativePath) continue;
        const key = `${file.relativePath}\0${definer}`;
        weights.set(key, (weights.get(key) ?? 0) + 1);
      }
    }
  }

  const edges = [...weights.entries()].map(([key, weight]) => {
    const [from, to] = key.split("\0");
    return { from, to, weight };
  });
  return { nodes: files.map((file) => file.relativePath), edges };
}

export interface PageRankOptions {
  /** Seeds: a file the caller already believes in is a stronger starting point. */
  personalization?: ReadonlyMap<string, number>;
  damping?: number;
  iterations?: number;
}

/**
 * PageRank over the repository graph.
 *
 * `personalization` is the whole trick: the retriever already knows which files
 * the *request* pointed at (explicit paths, file names, guide references,
 * content hits). Seeding the walk there makes the rank say "what else belongs to
 * this part of the repository", which is exactly the file a lexical match misses.
 *
 * Deterministic: fixed iteration count, nodes in sorted order, no randomness.
 */
export function rankRepoMap(graph: RepoGraph, options: PageRankOptions = {}): Map<string, number> {
  const nodes = [...new Set(graph.nodes)].sort();
  if (nodes.length === 0) return new Map();
  const damping = options.damping ?? 0.85;
  const iterations = Math.max(1, options.iterations ?? 20);

  const index = new Map(nodes.map((node, position) => [node, position]));
  const outgoing: Array<Array<{ to: number; weight: number }>> = nodes.map(() => []);
  for (const edge of graph.edges) {
    const from = index.get(edge.from);
    const to = index.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    outgoing[from].push({ to, weight: Math.max(1, edge.weight) });
  }
  const outSum = outgoing.map((list) => list.reduce((sum, edge) => sum + edge.weight, 0));

  const seeds = options.personalization;
  const seedTotal = seeds ? [...seeds.values()].reduce((sum, value) => sum + Math.max(0, value), 0) : 0;
  // A file the caller believes in seeds the walk; with no seeds every file is equal.
  const seedVector = nodes.map((node) =>
    seedTotal > 0 ? Math.max(0, seeds?.get(node) ?? 0) / seedTotal : 1 / nodes.length);

  let ranks = nodes.map(() => 1 / nodes.length);
  for (let iteration = 0; iteration < iterations; iteration++) {
    const next = seedVector.map((seed) => (1 - damping) * seed);
    let dangling = 0;
    for (let position = 0; position < nodes.length; position++) {
      const rank = ranks[position];
      if (outSum[position] === 0) {
        dangling += damping * rank;
        continue;
      }
      const share = (damping * rank) / outSum[position];
      if (share <= 0) continue;
      for (const edge of outgoing[position]) next[edge.to] += share * edge.weight;
    }
    // A file that references nothing (a leaf) spreads its rank over the seeds
    // instead of vanishing from the graph.
    if (dangling > 0) {
      for (let position = 0; position < nodes.length; position++) next[position] += dangling * seedVector[position];
    }
    ranks = next;
  }
  return new Map(nodes.map((node, position) => [node, ranks[position]]));
}
