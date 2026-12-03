import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getPiWebSettingsPath } from "../artifact-settings";
import { writePrivateFileAtomicSync } from "../atomic-file";
import { extractDefinitions, extractReferences, rankRepoMap, type FileSymbols } from "./repo-map";
import { createRetrievalBudget } from "./policy";
import { readRetrievalFile } from "./safe-read";

// ============================================================================
// The repo map's storage and two halves of its lifecycle.
//
// Building the map means reading every source file once, which cannot happen
// inside one 800 ms retrieval pass. So the map is split in two:
//
//   warmRepoMap()    scans a bounded slice of stale files and persists them.
//                    Callers run it *without awaiting* — it is index
//                    maintenance, not part of the turn — so a cold map warms up
//                    over a few prompts instead of stalling one.
//   repoMapScores()  reads the cache and ranks a subgraph around the request's
//                    seeds. Cheap (no file reads) and the only part a turn pays
//                    for.
//
// Staleness is decided by git, not by stat-ing thousands of files: a warm pass
// reads `git rev-parse HEAD` and `git status --porcelain`, so an unchanged
// checkout costs two cached git calls and no file reads.
// ============================================================================

export const REPO_MAP_VERSION = 1;
const MAX_CACHED_FILES = 20_000;
const MAX_SYMBOLS_PER_FILE = 400;
const MAX_REFERENCES_PER_FILE = 120;
const GIT_STATE_TTL_MS = 2_000;
const GIT_CALL_TIMEOUT_MS = 150;

interface CachedFile {
  /** File size and mtime when it was scanned; both must match to reuse it. */
  size: number;
  mtimeMs: number;
  defines: string[];
  references: string[];
}

export interface RepoMapCache {
  version: number;
  head: string;
  files: Record<string, CachedFile>;
}

export function repoMapPath(piWebDir = dirname(getPiWebSettingsPath())): string {
  return join(piWebDir, "repo-map.json");
}

/**
 * One map per workspace: a shared file would mix two checkouts' symbols and
 * prune each other's entries on every pass. The key is the resolved root, so a
 * worktree gets its own map.
 */
export function repoMapPathFor(workspaceRoot: string, piWebDir = dirname(getPiWebSettingsPath())): string {
  const digest = createHash("sha1").update(workspaceRoot).digest("hex").slice(0, 16);
  return join(piWebDir, "repo-map", `${digest}.json`);
}

interface ParsedRepoMap {
  mtimeMs: number;
  size: number;
  cache: RepoMapCache;
  definers: Map<string, string[]>;
  symbolDf: Map<string, number>;
  /**
   * How many files reference a symbol this file defines (its in-degree in the
   * graph). `lib/types.ts` is imported by hundreds of modules and says almost
   * nothing about a request; `lib/draft-store.ts` is imported by two and says a
   * lot. The direct-reference score divides by this.
   */
  inbound: Map<string, number>;
}

declare global {
  var __piRepoMapParsed: Map<string, ParsedRepoMap> | undefined;
}

function parsedMap(): Map<string, ParsedRepoMap> {
  if (!globalThis.__piRepoMapParsed) globalThis.__piRepoMapParsed = new Map();
  return globalThis.__piRepoMapParsed;
}

export function readRepoMapCache(cachePath = repoMapPath()): RepoMapCache | null {
  try {
    if (!existsSync(cachePath)) return null;
    const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const cache = parsed as RepoMapCache;
    if (cache.version !== REPO_MAP_VERSION) return null;
    if (typeof cache.head !== "string") return null;
    if (cache.files === null || typeof cache.files !== "object" || Array.isArray(cache.files)) return null;
    return cache;
  } catch {
    // A corrupt cache is a miss, never a failed request.
    return null;
  }
}

export function writeRepoMapCache(cache: RepoMapCache, cachePath = repoMapPath()): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writePrivateFileAtomicSync(cachePath, JSON.stringify(cache));
  } catch {
    // Losing the cache only costs the next warm pass some reads.
  }
}

interface GitState {
  head: string;
  dirty: Set<string>;
  expiresAt: number;
}

declare global {
  // Survives Next's hot reload, like the other caches in this app.
  var __piRepoMapGitState: Map<string, GitState> | undefined;
  var __piRepoMapWarming: Map<string, Promise<void>> | undefined;
}

function gitStateCache(): Map<string, GitState> {
  if (!globalThis.__piRepoMapGitState) globalThis.__piRepoMapGitState = new Map();
  return globalThis.__piRepoMapGitState;
}

function warmingMap(): Map<string, Promise<void>> {
  if (!globalThis.__piRepoMapWarming) globalThis.__piRepoMapWarming = new Map();
  return globalThis.__piRepoMapWarming;
}

/** Injectable git runner, so tests never depend on a real checkout. */
export type RepoMapGit = (args: string[]) => Promise<string | null>;

function defaultGit(cwd: string): RepoMapGit {
  return async (args: string[]) => {
    const { execFile } = await import("node:child_process");
    return new Promise((resolve) => {
      execFile(
        "git",
        ["-C", cwd, ...args],
        { timeout: GIT_CALL_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" } },
        (error, stdout) => {
          if (error && typeof error.code !== "number") return resolve(null);
          resolve(stdout);
        },
      );
    });
  };
}

async function readGitState(cwd: string, git: RepoMapGit): Promise<{ head: string; dirty: Set<string> }> {
  const cached = gitStateCache().get(cwd);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return { head: cached.head, dirty: cached.dirty };

  const [headOutput, statusOutput] = await Promise.all([
    git(["rev-parse", "HEAD"]),
    git(["status", "--porcelain", "-z"]),
  ]);
  const head = headOutput?.trim() ?? "";
  const dirty = new Set(
    (statusOutput ?? "")
      .split("\u0000")
      .map((entry) => entry.slice(3).trim())
      .filter(Boolean),
  );
  gitStateCache().set(cwd, { head, dirty, expiresAt: now + GIT_STATE_TTL_MS });
  if (gitStateCache().size > 32) gitStateCache().clear();
  return { head, dirty };
}

export interface WarmRepoMapOptions {
  cwd: string;
  /** The project listing (only files in it are kept). */
  files: readonly string[];
  /** Files to scan in this pass. */
  maxScanFiles?: number;
  /** Files the request points at: scanned first. */
  priority?: readonly string[];
  /** Wall-clock cap for this warm pass. */
  deadlineMs?: number;
  git?: RepoMapGit;
  cachePath?: string;
  now?: () => number;
}

/**
 * Scan a bounded slice of stale files and persist what was learned.
 *
 * Falls back to a private budget so it can be called outside a retrieval pass
 * (an evaluation warm-up, a settings action) as well as from one.
 */
export async function warmRepoMap(options: WarmRepoMapOptions): Promise<{ scanned: number; complete: boolean }> {
  const cachePath = options.cachePath ?? repoMapPathFor(options.cwd);
  const cache = readRepoMapCache(cachePath) ?? { version: REPO_MAP_VERSION, head: "", files: {} };
  const listed = new Set(options.files);
  for (const relativePath of Object.keys(cache.files)) {
    if (!listed.has(relativePath)) delete cache.files[relativePath];
  }

  const git = options.git ?? defaultGit(options.cwd);
  const { head, dirty } = await readGitState(options.cwd, git);
  // A moved HEAD means the cached symbols are from another commit; re-scan the
  // files lazily rather than trusting a graph that no longer matches the tree.
  const headMoved = Boolean(cache.head) && cache.head !== head;

  const priority = new Set((options.priority ?? []).filter((file) => listed.has(file)));
  const stale: string[] = [];
  for (const relativePath of options.files) {
    if (!cache.files[relativePath]) {
      stale.push(relativePath);
      continue;
    }
    if (headMoved || dirty.has(relativePath)) stale.push(relativePath);
  }
  stale.sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)) || a.localeCompare(b));

  const now = options.now ?? Date.now;
  const maxScan = Math.max(0, options.maxScanFiles ?? 120);
  // A real budget: the safe read layer charges against it, and an object that
  // merely looks like one silently refuses every file.
  const budget = createRetrievalBudget(
    {
      maxFiles: maxScan,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 64 * 1024 * 1024,
      deadlineMs: Math.max(40, options.deadlineMs ?? 250),
    },
    now,
  );

  let scanned = 0;
  for (const relativePath of stale) {
    if (scanned >= maxScan || budget.expired()) break;
    let stat;
    try {
      stat = statSync(join(options.cwd, ...relativePath.split("/")));
    } catch {
      continue;
    }
    const known = cache.files[relativePath];
    if (!headMoved && known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) {
      // git calls it dirty, but the bytes on disk are the ones already scanned.
      continue;
    }
    const file = await readRetrievalFile({
      cwd: options.cwd,
      relativePath,
      budget,
      maxBytes: budget.limits.maxFileBytes,
      truncate: true,
      now,
    });
    if (!file) continue;
    cache.files[relativePath] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      defines: extractDefinitions(file.content).slice(0, MAX_SYMBOLS_PER_FILE),
      references: extractReferences(file.content).slice(0, MAX_REFERENCES_PER_FILE),
    };
    scanned += 1;
  }

  cache.head = head;
  cache.version = REPO_MAP_VERSION;
  writeRepoMapCache({ ...cache, files: pruneCache(cache.files) }, cachePath);
  return { scanned, complete: options.files.every((file) => Boolean(cache.files[file])) };
}

/**
 * Start (or join) a background warm pass for this workspace.
 *
 * Deliberately not awaited by the retrieval path: a turn must never wait for
 * index maintenance. Concurrent prompts share one pass.
 */
export function scheduleRepoMapWarm(options: WarmRepoMapOptions): void {
  const key = options.cachePath ?? repoMapPathFor(options.cwd);
  if (warmingMap().has(key)) return;
  const run = warmRepoMap(options)
    .then((result) => {
      if (!result.complete) {
        // One more slice on the next turn; the map fills as the user works.
      }
    })
    .catch(() => undefined)
    .finally(() => warmingMap().delete(key));
  warmingMap().set(key, run);
}

export interface RepoMapScoresOptions {
  cwd: string;
  /** Seeds: the files the request already points at. */
  seeds: ReadonlyMap<string, number>;
  /** Cap on the subgraph the walk touches, so a turn stays fast. */
  maxNodes?: number;
  iterations?: number;
  /** Walk the graph (PageRank) or only score the seeds' direct references. */
  walk?: boolean;
  cachePath?: string;
}

/**
 * Rank the map around the seeds and return `file → score` in `0..1`.
 *
 * Only a subgraph is walked: the seeds, the files they reference, and the files
 * those reference. A whole-repository walk would be correct and too slow; two
 * hops around the request is where the answer lives, and it is what keeps this
 * query flat as the repository grows.
 */
/**
 * The parsed map plus its symbol indexes, cached until the file changes.
 *
 * Building the definers and document-frequency maps is O(files × symbols); doing
 * it per turn cost ~250 ms on a 1 400-file repository, which is a third of the
 * whole retrieval budget. Both the file stat and the parse therefore happen once.
 */
function loadParsedRepoMap(cachePath: string): ParsedRepoMap | null {
  let stat;
  try {
    stat = statSync(cachePath);
  } catch {
    return null;
  }
  const cached = parsedMap().get(cachePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;

  const cache = readRepoMapCache(cachePath);
  if (!cache) return null;
  const definers = new Map<string, string[]>();
  const symbolDf = new Map<string, number>();
  const inbound = new Map<string, number>();
  for (const [relativePath, entry] of Object.entries(cache.files)) {
    for (const name of entry.defines) {
      const list = definers.get(name);
      if (list) list.push(relativePath);
      else definers.set(name, [relativePath]);
    }
    for (const name of new Set(entry.references)) {
      symbolDf.set(name, (symbolDf.get(name) ?? 0) + 1);
    }
  }
  // In-degree: how many distinct files reference anything this file defines.
  for (const file of Object.values(cache.files)) {
    const targets = new Set<string>();
    for (const name of file.references) {
      for (const definer of definers.get(name) ?? []) targets.add(definer);
    }
    for (const target of targets) inbound.set(target, (inbound.get(target) ?? 0) + 1);
  }
  const parsed: ParsedRepoMap = { mtimeMs: stat.mtimeMs, size: stat.size, cache, definers, symbolDf, inbound };
  parsedMap().set(cachePath, parsed);
  if (parsedMap().size > 8) parsedMap().clear();
  return parsed;
}

export function repoMapScores(options: RepoMapScoresOptions): Map<string, number> {
  const cachePath = options.cachePath ?? repoMapPathFor(options.cwd);
  const parsed = loadParsedRepoMap(cachePath);
  if (!parsed) return new Map();
  const { cache, definers, symbolDf, inbound } = parsed;
  if (Object.keys(cache.files).length < 2) return new Map();

  // Direct references out of the seeds: the strongest clue the graph has. A
  // module a seed imports is usually the module the request is about, and this
  // is the only signal that reaches a file whose name shares nothing with the
  // request.
  const hop1 = new Map<string, number>();
  for (const seed of options.seeds.keys()) {
    const entry = cache.files[seed];
    if (!entry) continue;
    for (const name of new Set(entry.references)) {
      const weight = 1 / (1 + Math.log(1 + (symbolDf.get(name) ?? 1)));
      for (const definer of definers.get(name) ?? []) {
        if (definer === seed) continue;
        const definerEntry = cache.files[definer];
        if (!definerEntry) continue;
        // A module that defines hundreds of symbols is a library; a module that
        // defines a handful is the one feature's home.
        const specificity = 1 / Math.sqrt(1 + definerEntry.defines.length / 20);
        // Edge rarity: an import of a module that eighty other modules import is
        // a weak pointer, whatever symbol it came from.
        const popularity = 1 / (1 + Math.log(1 + (inbound.get(definer) ?? 1)) / 4);
        hop1.set(definer, (hop1.get(definer) ?? 0) + weight * specificity * popularity);
      }
    }
  }

  if (options.walk === false) {
    // Default path: normalise the direct-reference score and stop. No graph, no
    // PageRank — measured ~10 ms against ~250 ms, and it is the part of the
    // signal that actually carries the answer.
    let maxDirect = 0;
    for (const value of hop1.values()) if (value > maxDirect) maxDirect = value;
    if (maxDirect <= 0) return new Map();
    return new Map([...hop1].map(([file, value]) => [file, value / maxDirect]));
  }

  const maxNodes = Math.max(8, options.maxNodes ?? 900);
  const selected = new Map<string, FileSymbols>();
  const queue: string[] = [];
  for (const seed of options.seeds.keys()) {
    if (cache.files[seed]) {
      queue.push(seed);
      selected.set(seed, { relativePath: seed, defines: cache.files[seed].defines, references: cache.files[seed].references });
    }
  }
  if (selected.size === 0) return new Map();

  // Two hops: a seed's symbols reach their definers, and their definers' symbols
  // reach one step further. That is the neighbourhood a request is about.
  for (let hop = 0; hop < 2 && selected.size < maxNodes; hop++) {
    const frontier = [...queue];
    queue.length = 0;
    for (const relativePath of frontier) {
      const entry = cache.files[relativePath];
      if (!entry) continue;
      for (const name of entry.references) {
        for (const definer of definers.get(name) ?? []) {
          if (selected.has(definer) || selected.size >= maxNodes) continue;
          const definerEntry = cache.files[definer];
          if (!definerEntry) continue;
          selected.set(definer, {
            relativePath: definer,
            defines: definerEntry.defines,
            references: definerEntry.references,
          });
          queue.push(definer);
        }
      }
    }
  }

  const files = [...selected.values()];
  const graph = {
    nodes: files.map((file) => file.relativePath),
    edges: referenceEdges(files, definers),
  };
  const ranks = rankRepoMap(graph, {
    personalization: options.seeds,
    iterations: options.iterations ?? 12,
  });
  let maxRank = 0;
  for (const value of ranks.values()) if (value > maxRank) maxRank = value;
  let maxHop = 0;
  for (const value of hop1.values()) if (value > maxHop) maxHop = value;

  const scores = new Map<string, number>();
  for (const relativePath of graph.nodes) {
    const rank = maxRank > 0 ? (ranks.get(relativePath) ?? 0) / maxRank : 0;
    const direct = maxHop > 0 ? (hop1.get(relativePath) ?? 0) / maxHop : 0;
    // The direct reference dominates (it is the specific clue); the walk adds
    // the wider neighbourhood.
    const score = 0.7 * direct + 0.3 * rank;
    if (score > 0) scores.set(relativePath, score);
  }
  return scores;
}

function referenceEdges(files: readonly FileSymbols[], definers: ReadonlyMap<string, readonly string[]>) {
  const known = new Set(files.map((file) => file.relativePath));
  const weights = new Map<string, number>();
  for (const file of files) {
    for (const name of file.references) {
      for (const definer of definers.get(name) ?? []) {
        if (definer === file.relativePath || !known.has(definer)) continue;
        const key = `${file.relativePath}\u0000${definer}`;
        weights.set(key, (weights.get(key) ?? 0) + 1);
      }
    }
  }
  return [...weights].map(([key, weight]) => {
    const [from, to] = key.split("\u0000");
    return { from, to, weight };
  });
}

/** Keep the cache bounded; the least recently scanned files go first. */
function pruneCache(files: Record<string, CachedFile>): Record<string, CachedFile> {
  const entries = Object.entries(files);
  if (entries.length <= MAX_CACHED_FILES) return files;
  entries.sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
  return Object.fromEntries(entries.slice(entries.length - MAX_CACHED_FILES));
}

/** The seeds: what the deterministic pass already believes about the request. */
export function repoMapSeeds(
  entries: Iterable<[string, {
    explicitPath?: boolean;
    filenameMatch?: boolean;
    pathKeywordStrength?: number;
    guideReferenceScore?: number;
    strongContentHits?: number;
    keywordContentHits?: number;
    contentHitLines?: number;
    testAssociation?: boolean;
  }]>,
): Map<string, number> {
  const seeds = new Map<string, number>();
  for (const [relativePath, entry] of entries) {
    const score = (entry.explicitPath ? 100 : 0)
      + (entry.filenameMatch ? 60 : 0)
      + (entry.pathKeywordStrength ?? 0) * 0.4
      + (entry.guideReferenceScore ?? 0) * 0.4
      + (entry.strongContentHits ?? 0) * 8
      + (entry.keywordContentHits ?? 0) * 2
      + Math.min(6, entry.contentHitLines ?? 0)
      + (entry.testAssociation ? 5 : 0);
    if (score > 0) seeds.set(relativePath, score);
  }
  return seeds;
}
