import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { buildEntriesFromFiles, type FileIndexEntry } from "./file-fuzzy";
import { isHiddenOutsideGit } from "./file-tree-visibility";

const execFileAsync = promisify(execFile);

// ============================================================================
// The project's file index — one implementation shared by /api/file-index and
// the context retriever (lib/context-retrieval/retrieve.ts).
//
// It lists paths only. It is not an authorization source and it is not a
// content reader: a path appearing here says nothing about whether the file may
// be read, which is lib/context-retrieval/safe-read.ts's question.
//
// Git repositories come from `git ls-files`, everything else from a bounded
// breadth-first walk, so the listing respects .gitignore where Git has a view.
// ============================================================================

/** Cap on the plain (no-query) listing a browser uses as its index. */
export const MAX_INDEX_FILES = 5000;
/** Hard caps on the full in-memory listing a query searches against. */
const GIT_HARD_CAP = 200_000;
const WALK_HARD_CAP = 50_000;
const MAX_WALK_DEPTH = 8;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;

export interface ProjectFileListing {
  /** Full listing up to the hard cap (not the client-facing cap). */
  files: string[];
  /** True when even the hard cap was exceeded. */
  hardTruncated: boolean;
}

export interface ProjectFileIndex extends ProjectFileListing {
  /** The cwd this listing belongs to (as requested, not resolved). */
  cwd: string;
  /** Path entries for fuzzy matching, derived lazily on first use. */
  entries(): FileIndexEntry[];
}

interface CacheEntry {
  listing: ProjectFileListing;
  /** Derived lazily on the first query against this listing. */
  entries?: FileIndexEntry[];
  expiresAt: number;
}

// Per-cwd cache on globalThis so it survives Next.js hot-reload: the @ menu
// re-requests on every open, and a retrieval pass asks for the same listing the
// browser just used. Without it every keystroke paid a `git ls-files`.
declare global {
  var __piFileIndexCache: Map<string, CacheEntry> | undefined;
}

function getIndexCache(): Map<string, CacheEntry> {
  if (!globalThis.__piFileIndexCache) globalThis.__piFileIndexCache = new Map();
  return globalThis.__piFileIndexCache;
}

/** Drop cached listings, for every cwd or one specific cache key. */
export function clearProjectFileIndex(cwd?: string): void {
  const cache = getIndexCache();
  if (cwd === undefined) cache.clear();
  else cache.delete(cwd);
}

async function listWithGit(cwd: string): Promise<ProjectFileListing | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
    );
    const all = stdout.split("\0").filter(Boolean);
    if (all.length > GIT_HARD_CAP) {
      return { files: all.slice(0, GIT_HARD_CAP), hardTruncated: true };
    }
    return { files: all, hardTruncated: false };
  } catch {
    // Not a git repo (or git unavailable) — caller falls back to readdir walk.
    return null;
  }
}

function listWithWalk(cwd: string): ProjectFileListing {
  const files: string[] = [];
  // BFS so shallow files win when the cap truncates the listing.
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: cwd, rel: "", depth: 0 }];
  while (queue.length > 0) {
    const { abs, rel, depth } = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      // The file tree's name list, only for this non-git fallback. Git repos
      // rely on .gitignore instead (matches the TUI's fd behavior).
      if (isHiddenOutsideGit(d.name)) continue;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (depth + 1 <= MAX_WALK_DEPTH) {
          queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
        }
      } else if (d.isFile()) {
        if (files.length >= WALK_HARD_CAP) {
          return { files, hardTruncated: true };
        }
        files.push(childRel);
      }
    }
  }
  return { files, hardTruncated: false };
}

/**
 * The (cached) listing for `cwd`.
 *
 * Caching is per requested cwd, so two worktrees of one repository never share
 * an entry even when their file sets look identical. Callers that need a fresh
 * listing after creating a file can drop the entry with clearProjectFileIndex().
 */
export async function getProjectFileIndex(cwd: string): Promise<ProjectFileIndex> {
  const cache = getIndexCache();
  const now = Date.now();
  let cached = cache.get(cwd);
  if (!cached || cached.expiresAt <= now) {
    const listing = (await listWithGit(cwd)) ?? listWithWalk(cwd);
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(key);
    }
    if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
    cached = { listing, expiresAt: now + CACHE_TTL_MS };
    cache.set(cwd, cached);
  }
  const entry = cached;
  return {
    cwd,
    files: entry.listing.files,
    hardTruncated: entry.listing.hardTruncated,
    entries() {
      entry.entries ??= buildEntriesFromFiles(entry.listing.files);
      return entry.entries;
    },
  };
}
