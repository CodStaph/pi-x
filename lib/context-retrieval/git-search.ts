import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

// ============================================================================
// Git-backed search signals.
//
// Two questions, one module: "which files mention these terms" (git grep) and
// "which files did the user change" (git diff). Both are argv arrays, never a
// shell string: a prompt term may contain quotes, semicolons or `$(...)`, and
// none of them may become syntax.
//
// Paths in the result are relative to `cwd`, matching the listing from
// lib/project-file-index.ts. `git grep -z` is used because it prints paths
// verbatim (a path containing `:` or a space would otherwise be quoted) and
// emits `path\0line\0text\0` triples.
//
// Search is best-effort: a missing repository, a timeout or a git that is not
// installed all yield "nothing found", never a thrown error.
// ============================================================================

/**
 * Upper bound on parsed hits. Deliberately generous: git prints matches in path
 * order, so a small cap silently drops every match in lib/ for a broad term.
 * Per-file line counts are bounded later, where the snippets are chosen.
 */
const MAX_HITS = 20_000;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface WorkspaceHit {
  /** Path relative to the searched cwd, "/"-separated. */
  relativePath: string;
  /** 1-based line number of the match. */
  line: number;
  /** Which of the searched terms appear on that line. */
  terms: string[];
}

export interface WorkspaceSearch {
  /** True when git actually answered (a repository was searched). */
  available: boolean;
  /** True when git ran out of time; `hits` may then be partial. */
  timedOut: boolean;
  hits: WorkspaceHit[];
  /** Files changed in the working tree, relative to the searched cwd. */
  dirty: Set<string>;
}

export interface SearchOptions {
  /** Injectable runner, so tests can simulate a missing or slow git. */
  runGit?: (cwd: string, args: string[], timeoutMs: number) => Promise<GitRun>;
}

export interface GitRun {
  /** Exit code, or null when git could not be run at all. */
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

async function defaultRunGit(cwd: string, args: string[], timeoutMs: number): Promise<GitRun> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      timeout: Math.max(50, timeoutMs),
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      // No locale-dependent messages, no credential prompt on a network path.
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    });
    return { code: 0, stdout, timedOut: false };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
    const code = typeof failure.code === "number" ? failure.code : null;
    const timedOut = failure.killed === true || failure.signal === "SIGTERM";
    const stdout = typeof (error as { stdout?: unknown }).stdout === "string"
      ? (error as { stdout: string }).stdout
      : "";
    return { code, stdout, timedOut };
  }
}

function toSlashPath(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * Search the workspace for `terms`.
 *
 * One `git grep` call for all terms (a call per term would blow the 800 ms
 * budget); which term matched is recovered from the matched line itself.
 */
export async function searchWorkspace(
  cwd: string,
  terms: readonly string[],
  timeoutMs: number,
  options: SearchOptions = {},
): Promise<WorkspaceSearch> {
  const runGit = options.runGit ?? defaultRunGit;
  const queries = terms.map((term) => term.trim()).filter(Boolean);
  const dirtyPromise = workingTreeChanges(cwd, Math.min(timeoutMs, 400), runGit);

  if (queries.length === 0) {
    return { available: false, timedOut: false, hits: [], dirty: await dirtyPromise };
  }

  const result = await runGit(
    cwd,
    ["grep", "-n", "-I", "-z", "--untracked", "-F", ...queries.flatMap((term) => ["-e", term]), "--", "."],
    timeoutMs,
  );
  const dirty = await dirtyPromise;

  // Exit code 1 is git's "no matches"; anything else with no stdout means the
  // search never happened (no repository, git missing, unusable work tree).
  if (result.code !== 0 && result.code !== 1) {
    return { available: false, timedOut: result.timedOut, hits: [], dirty };
  }

  const hits: WorkspaceHit[] = [];
  const lowerQueries = queries.map((term) => term.toLowerCase());
  // `-z` NUL-terminates the *pathname* only: the record is
  // `path\0line\0text\n`. Text may contain ":" and any byte but NUL/newline,
  // which is why this walks the raw string instead of splitting on "\0".
  let offset = 0;
  const raw = result.stdout;
  while (offset < raw.length && hits.length < MAX_HITS) {
    const pathEnd = raw.indexOf("\0", offset);
    if (pathEnd < 0) break;
    const lineEnd = raw.indexOf("\0", pathEnd + 1);
    if (lineEnd < 0) break;
    const textEnd = raw.indexOf("\n", lineEnd + 1);
    const relativePath = toSlashPath(raw.slice(offset, pathEnd));
    const line = Number.parseInt(raw.slice(pathEnd + 1, lineEnd), 10);
    const text = raw.slice(lineEnd + 1, textEnd < 0 ? raw.length : textEnd);
    offset = textEnd < 0 ? raw.length : textEnd + 1;
    if (!relativePath || !Number.isFinite(line) || line < 1) continue;
    const lowerText = text.toLowerCase();
    const matched = queries.filter((_term, position) => lowerText.includes(lowerQueries[position]));
    hits.push({ relativePath, line, terms: matched.length > 0 ? matched : [...queries] });
  }

  return { available: true, timedOut: result.timedOut, hits, dirty };
}

/** Tracked files changed in the working tree, relative to `cwd`. */
export async function workingTreeChanges(
  cwd: string,
  timeoutMs: number,
  runGit: (cwd: string, args: string[], timeoutMs: number) => Promise<GitRun> = defaultRunGit,
): Promise<Set<string>> {
  const dirty = new Set<string>();
  // `--relative` keeps the paths comparable with the cwd-relative listing.
  // A repository without a commit has no HEAD and simply yields no changes.
  const result = await runGit(cwd, ["diff", "--name-only", "-z", "--relative", "HEAD"], timeoutMs);
  if (result.code !== 0) return dirty;
  for (const entry of result.stdout.split("\0")) {
    const path = toSlashPath(entry.trim());
    if (path) dirty.add(path);
  }
  return dirty;
}
