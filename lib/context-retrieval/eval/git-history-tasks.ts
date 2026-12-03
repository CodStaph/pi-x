// ============================================================================
// A golden set mined from git history.
//
// The curated set in golden-set.json is 50 hand-written tasks. At 50 tasks one
// task is two points and the 95% interval spans ~27 points, so no single change
// can be told apart from run-to-run noise — and weight tuning against that signal
// is what produced the long list of "tried and reverted" experiments in
// docs/agents/context-retrieval.md.
//
// This module turns the repository's own commits into measurement tasks instead:
// the commit message is the prompt (what a developer asked for), the source files
// the commit touched are the key files. A thousand commits give a thousand
// tasks, a usable train/dev split, and an interval narrow enough to accept or
// reject a change.
//
// Pure on purpose: `parseGitLog()` takes the raw text, `gitHistoryTasks()` takes
// an `exists` predicate so it runs without touching the filesystem. The git call
// and the checkout check live in scripts/build-retrieval-golden-set.mjs and
// scripts/retrieval-eval.mjs.
// ============================================================================

import type { GoldenTask, GoldenTaskKind } from "./golden-set";

export interface GitHistoryCommit {
  hash: string;
  /** Committer timestamp, seconds. */
  timestamp: number;
  /** First line of the message. */
  subject: string;
  /** Repository-relative paths the commit touched, as git printed them. */
  files: string[];
}

export interface GitHistoryOptions {
  /** Whether a path still exists in the checkout the retriever will search. */
  exists: (relativePath: string) => boolean;
  /** Newest-first cap on the number of tasks produced. */
  limit?: number;
  /** A task is only unambiguous while its commit stays small. */
  maxKeyFiles?: number;
  /** Below this the commit message is not a task description. */
  minPromptLength?: number;
  /** Commit types to skip entirely (defaults in DEFAULT_SKIPPED_TYPES). */
  skipTypes?: readonly string[];
}

/** Source extensions worth a task: prose, data and generated files are not. */
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|rs|css|ps1|nsh|toml)$/i;

/** Files whose presence makes the commit a test-only or docs-only change. */
const NOT_A_KEY_FILE = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[a-z0-9]+|__tests__|fixtures?|e2e|docs)\//i;
const TEST_FILE = /\.(?:test|spec)\.[a-z0-9]+$/i;
const GENERATED_PATH = /^(?:lib\/context-retrieval\/eval\/|node_modules\/|\.next|dist\/|target\/|src-tauri\/gen\/)/;

/**
 * Commit types whose message describes a change to behaviour, and the task kind
 * each maps to. Everything else (docs, chore, deps, release, merge, revert) is
 * skipped: its "prompt" would ask for something the retriever is not meant to
 * answer, and a task that cannot be answered only lowers every measurement.
 */
const TYPE_TO_KIND: Record<string, GoldenTaskKind> = {
  fix: "bug-fix",
  bugfix: "bug-fix",
  repair: "bug-fix",
  hotfix: "bug-fix",
  feat: "feature",
  feature: "feature",
  add: "feature",
  implement: "feature",
  support: "feature",
  refactor: "explain",
  perf: "explain",
  simplify: "explain",
  improve: "explain",
  move: "explain",
};

/**
 * Conventional-commit prefix; the type is kept for classification, then dropped.
 * Positional groups, not named ones: the project targets ES2017.
 */
const CONVENTIONAL = /^([A-Za-z]+)(?:\([^)]*\))?!?:\s*(.*)$/;

/** Commits that are bookkeeping rather than behaviour. */
const SKIPPED_SUBJECT = /^(?:merge|wip|release|version|bump|revert|initial|chore\b)/i;

/**
 * Parse `git log --pretty=format:%x1e%H%x00%ct%x00%s%x00 --name-only`.
 *
 * The record separator leads each commit, so a commit's file list (which git
 * prints after the formatted header) stays inside that commit's segment instead
 * of leaking into the next one. Fields are NUL-separated, so a subject containing
 * quotes, colons or any other punctuation stays one field. The body is
 * deliberately not requested: the subject is the prompt, and a multi-line body
 * would make the boundary between message and file list ambiguous.
 */
export function parseGitLog(raw: string): GitHistoryCommit[] {
  const commits: GitHistoryCommit[] = [];
  for (const record of raw.split("\x1e")) {
    if (record.trim() === "") continue;
    const [hash = "", timestamp = "", subject = "", fileText = ""] = record.split("\0");
    if (!/^[0-9a-f]{7,40}$/i.test(hash.trim())) continue;
    const files = fileText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    commits.push({
      hash: hash.trim(),
      timestamp: Number.parseInt(timestamp.trim(), 10) || 0,
      subject: subject.trim(),
      files,
    });
  }
  return commits;
}

/** Split a subject into its conventional-commit type and the human sentence. */
export function splitCommitSubject(subject: string): { type: string; prompt: string } {
  const match = CONVENTIONAL.exec(subject.trim());
  if (!match) return { type: "", prompt: subject.trim() };
  return { type: match[1].toLowerCase(), prompt: match[2].trim() };
}

/** Whether a changed path may be a key file of a task. */
export function isHistoryKeyFile(relativePath: string): boolean {
  if (!SOURCE_EXTENSION.test(relativePath)) return false;
  if (NOT_A_KEY_FILE.test(relativePath) || TEST_FILE.test(relativePath)) return false;
  if (GENERATED_PATH.test(relativePath)) return false;
  return true;
}

/**
 * Turn commits into golden tasks.
 *
 * Deterministic: commits keep git's order (newest first), the id is derived from
 * the hash, and every filter is a pure predicate — two runs on the same history
 * produce the same task list, which is what makes runs comparable.
 */
export function gitHistoryTasks(
  commits: readonly GitHistoryCommit[],
  options: GitHistoryOptions,
): GoldenTask[] {
  const limit = Math.max(1, options.limit ?? 600);
  const maxKeyFiles = Math.max(1, options.maxKeyFiles ?? 3);
  const minPromptLength = Math.max(10, options.minPromptLength ?? 20);
  const skipTypes = new Set((options.skipTypes ?? []).map((type) => type.toLowerCase()));
  const seenPrompts = new Set<string>();
  const tasks: GoldenTask[] = [];

  for (const commit of commits) {
    if (tasks.length >= limit) break;
    const subject = commit.subject.trim();
    if (!subject || SKIPPED_SUBJECT.test(subject)) continue;
    const { type, prompt } = splitCommitSubject(subject);
    if (skipTypes.has(type)) continue;
    // An untyped commit is accepted when its sentence reads like a task.
    const kind = type ? TYPE_TO_KIND[type] : "bug-fix";
    if (!kind) continue;
    if (prompt.length < minPromptLength) continue;
    if (/^docs?\b/i.test(prompt)) continue;

    const keyFiles = [...new Set(commit.files.filter(isHistoryKeyFile))]
      .filter((file) => options.exists(file));
    if (keyFiles.length === 0 || keyFiles.length > maxKeyFiles) continue;

    // The same sentence twice is the same task; keep the newest occurrence.
    const fingerprint = prompt.toLowerCase().replace(/\s+/g, " ");
    if (seenPrompts.has(fingerprint)) continue;
    seenPrompts.add(fingerprint);

    tasks.push({
      id: `gh-${commit.hash.slice(0, 8).toLowerCase()}`,
      kind,
      prompt,
      keyFiles,
      relatedTests: [],
      supportingFiles: [],
      distractors: [],
    });
  }
  return tasks;
}
