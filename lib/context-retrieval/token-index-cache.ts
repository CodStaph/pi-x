import { realpathSync } from "node:fs";
import { getProjectFileIndex } from "../project-file-index";
import { createRetrievalBudget } from "./policy";
import { readRetrievalFile } from "./safe-read";
import { addFileToIndex, createTokenIndex, tokenizeSource, type TokenIndex } from "./token-index";

// ============================================================================
// The token index's storage and warm pass.
//
// Reading 1 400 files cannot happen inside an 800 ms turn, so the index is built
// in bounded slices by a warm pass — exactly like the repo map — and a turn only
// ever *reads* a finished index. Until the index is complete, the retriever keeps
// using the old `git grep` path: a partial index would silently answer half of
// every question, and a ranking that depends on how far the warm pass got is not
// a measurement.
//
// Ordinals come from the project file listing, so a slice can extend the index
// file by file without renumbering. State lives on `globalThis` (Next's hot
// reload replaces module state) and is keyed by the real workspace root, so two
// worktrees never share an index.
// ============================================================================

/** Files larger than this are generated or vendored; their tokens are noise. */
const MAX_INDEXED_FILE_BYTES = 256 * 1024;
/** Concurrent reads inside one warm slice. */
const READ_CONCURRENCY = 8;
/** Wall-clock for one warm slice, so a background pass stays in the background. */
const WARM_SLICE_MS = 400;
/** Files per warm slice. */
const WARM_SLICE_FILES = 160;

interface IndexState {
  /** The listing this index was built for; a different listing starts over. */
  paths: string[];
  index: TokenIndex;
  /** Ordinals still to read (ascending, so progress is reproducible). */
  pending: number[];
  /** Files whose size/mtime changed since they were indexed. */
  signatures: Map<string, string>;
  complete: boolean;
}

declare global {
  var __piTokenIndexStates: Map<string, IndexState> | undefined;
  var __piTokenIndexWarming: Map<string, Promise<{ indexed: number; complete: boolean }>> | undefined;
}

function states(): Map<string, IndexState> {
  if (!globalThis.__piTokenIndexStates) globalThis.__piTokenIndexStates = new Map();
  return globalThis.__piTokenIndexStates;
}

function warming(): Map<string, Promise<{ indexed: number; complete: boolean }>> {
  if (!globalThis.__piTokenIndexWarming) globalThis.__piTokenIndexWarming = new Map();
  return globalThis.__piTokenIndexWarming;
}

/**
 * Cache key: the canonical workspace path.
 *
 * `retrieveContext()` resolves the workspace with `fs.promises.realpath`, and on
 * Windows that expands an 8.3 short name (`ADMINI~1`) while `realpathSync` does
 * not — so two spellings of the same directory would be two indexes, and the
 * retrieval would never find the warm one. `realpathSync.native` matches.
 */
function indexKey(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let position = 0; position < left.length; position++) {
    if (left[position] !== right[position]) return false;
  }
  return true;
}

/** The finished index for this workspace, or null while it is still warming. */
export function readyTokenIndex(cwd: string): TokenIndex | null {
  const state = states().get(indexKey(cwd));
  return state?.complete ? state.index : null;
}

/** Progress of this workspace's index: `total` files listed, `indexed` done. */
export function tokenIndexStatus(cwd: string): { indexed: number; total: number; complete: boolean } | null {
  const state = states().get(indexKey(cwd));
  if (!state) return null;
  return { indexed: state.index.indexed, total: state.paths.length, complete: state.complete };
}

export function invalidateTokenIndex(cwd?: string): void {
  if (cwd) states().delete(indexKey(cwd));
  else states().clear();
}

export interface WarmTokenIndexOptions {
  cwd: string;
  /** The project listing, from lib/project-file-index.ts. */
  files?: readonly string[];
  /** Files to read in this slice. */
  maxFiles?: number;
  /** Wall-clock cap for this slice. */
  deadlineMs?: number;
  now?: () => number;
}

/**
 * Read one bounded slice of the listing and add it to this workspace's index.
 *
 * Returns how many files this slice indexed and whether the index is now
 * complete. Safe to call concurrently for the same workspace (the caller is
 * joined onto one promise); safe to call with a changed listing, which restarts
 * the index.
 */
export async function warmTokenIndex(
  options: WarmTokenIndexOptions,
): Promise<{ indexed: number; complete: boolean }> {
  const cwd = options.cwd;
  const key = indexKey(cwd);
  const files = options.files ?? (await getProjectFileIndex(cwd)).files;
  let state = states().get(key);
  if (!state || !samePaths(state.paths, files)) {
    state = {
      paths: [...files],
      index: createTokenIndex(files),
      pending: files.map((_file, ordinal) => ordinal),
      signatures: new Map(),
      complete: files.length === 0,
    };
    states().set(key, state);
  }
  if (state.complete) return { indexed: 0, complete: true };

  const now = options.now ?? Date.now;
  const started = now();
  const deadlineMs = Math.max(40, options.deadlineMs ?? WARM_SLICE_MS);
  const maxFiles = Math.max(1, options.maxFiles ?? WARM_SLICE_FILES);
  const budget = createRetrievalBudget(
    {
      maxFiles: 10_000,
      maxFileBytes: MAX_INDEXED_FILE_BYTES,
      maxTotalBytes: 64 * 1024 * 1024,
      // The slice deadline is enforced below; the budget only bounds a single read.
      deadlineMs: deadlineMs * 4,
    },
    now,
  );

  const slice = state.pending.splice(0, maxFiles);
  let indexed = 0;
  for (let position = 0; position < slice.length; position += READ_CONCURRENCY) {
    if (now() - started >= deadlineMs) {
      // Put the unread tail back; the next slice continues from here.
      state.pending.unshift(...slice.slice(position));
      break;
    }
    const batch = slice.slice(position, position + READ_CONCURRENCY);
    await Promise.all(batch.map(async (ordinal) => {
      const relativePath = state.paths[ordinal];
      if (!relativePath) return;
      const file = await readRetrievalFile({
        cwd,
        relativePath,
        budget,
        maxBytes: MAX_INDEXED_FILE_BYTES,
        now,
      });
      // A refused read (too large, binary, a type outside the allow-list) is a
      // file with no tokens; leave its ordinal marked as indexed so the pass can
      // finish instead of retrying it forever.
      addFileToIndex(state.index, ordinal, file ? tokenizeSource(file.content) : new Map(), []);
      state.signatures.set(relativePath, `${file ? file.content.length : 0}`);
      indexed += 1;
    }));
  }
  // `splice` returns the ordinals in ascending order; re-sort what went back.
  state.pending.sort((left, right) => left - right);
  state.complete = state.pending.length === 0;
  return { indexed, complete: state.complete };
}

/**
 * Start (or join) a background warm pass for this workspace.
 *
 * Never awaited by the retrieval path: index maintenance must not delay a turn.
 * Concurrent prompts share one pass.
 */
export function scheduleTokenIndexWarm(options: WarmTokenIndexOptions): void {
  const key = indexKey(options.cwd);
  if (warming().has(key)) return;
  const run = warmTokenIndex(options)
    .catch(() => ({ indexed: 0, complete: false }))
    .finally(() => warming().delete(key));
  warming().set(key, run);
}
