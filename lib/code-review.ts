import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionContext } from "./pi-types";
import { CODE_REVIEW_PROFILE, resolveSubagentProfile } from "./subagents";
import { getSubagentSettingsPath, readCodeReviewSettings } from "./subagent-settings";

/**
 * Automatic write-then-review gate: after an agent run settles, a read-only
 * reviewer sub-agent (the built-in `code-review` profile) inspects whatever the
 * turn changed and delivers its report to the parent session as a follow-up
 * message. The parent model then fixes what the reviewer flagged, and the next
 * settled turn is reviewed again — the review → fix → re-review loop is capped
 * by `maxRounds` (one review per change cycle plus re-reviews after fixes).
 *
 * The trigger is an `agent_settled` handler in the subagent extension, so it
 * runs only in sessions that load that extension: never in Chat-only or
 * sub-agent sessions, which cannot recurse into their own reviews.
 */

/** File extensions that count as source code for the trigger. */
const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx",
  ".py", ".go", ".rs", ".java", ".kt", ".swift",
  ".c", ".h", ".cpp", ".hpp", ".cc",
  ".css", ".scss", ".html", ".vue", ".svelte",
  ".sh", ".ps1",
]);

/** `git apply` / `am` / `cherry-pick` / `merge` land a patch without an edit tool call. */
const PATCH_COMMAND_RE = /\bgit\s+(?:apply|am|cherry-pick|merge)\b/;

/**
 * Shell verbs that land file content without an edit tool call — the fallback
 * for repositories git cannot describe (the git worktree scan covers them in
 * real repositories). Best effort: a script that writes files internally is
 * still invisible here.
 */
const DEST_AFTER_VERB_RE =
  /(?:^|[\s;&|(])(?:>>?|1?>|2?>|\btee\b|\bSet-Content\b|\bOut-File\b|\bAdd-Content\b|\bcurl\s+-o\b|\bwget\s+-O\b)\s*["']?([^\s"';|]+)/gi;
/** `cp` / `mv` take their destination as the last token of the command. */
const MOVE_DEST_RE = /(?:^|[\s;&|(])\b(?:cp|mv)\b\s+(?:"[^"]+"|[^\s]+)\s+(?:"[^"]+"|[^\s]+)/g;

function redirectTargets(command: string): string[] {
  const targets: string[] = [];
  const take = (raw: string) => {
    const target = raw.replace(/[;&|]+$/, "").replace(/^["']|["']$/g, "");
    if (target && !target.startsWith("-")) targets.push(target);
  };
  for (const match of command.matchAll(DEST_AFTER_VERB_RE)) take(match[1]);
  for (const match of command.matchAll(MOVE_DEST_RE)) {
    const tokens = match[0].trim().split(/\s+/);
    if (tokens.length > 0) take(tokens[tokens.length - 1]);
  }
  return targets;
}

interface ToolCallLike {
  toolName?: unknown;
  name?: unknown;
  input?: Record<string, unknown>;
  arguments?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolCallsOfMessage(message: unknown): ToolCallLike[] {
  const content = isRecord(message) ? message.content : undefined;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block): ToolCallLike[] => {
    if (!isRecord(block) || block.type !== "toolCall") return [];
    return [block as ToolCallLike];
  });
}

function hasSourceExtension(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0 || dot < path.lastIndexOf("/")) return false;
  return SOURCE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/**
 * Source files the worktree currently reports as added, modified, or deleted —
 * or undefined when `cwd` is not a git repository (the caller falls back to
 * scanning the run's tool calls).
 */
function gitStatusSourceFiles(cwd: string): string[] | undefined {
  try {
    const result = spawnSync("git", ["status", "--porcelain", "-uall"], { cwd, encoding: "utf8" });
    if (result.error || result.status !== 0) return undefined;
    const paths = new Set<string>();
    for (const line of result.stdout.split("\n")) {
      if (line.length < 4) continue;
      let path = line.slice(3);
      if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
      if (path.includes(" -> ")) path = path.slice(path.indexOf(" -> ") + 4);
      if (hasSourceExtension(path)) paths.add(path);
    }
    return [...paths];
  } catch {
    return undefined;
  }
}

function contentHash(cwd: string, path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(resolve(cwd, path))).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * The tool calls of the settled run — the entries after the last user prompt or
 * delivered custom message — plus whether a review report was delivered during
 * that run (which makes it a fix turn rather than a fresh user turn).
 */
export function scanRunEntries(entries: readonly unknown[]): { calls: ToolCallLike[]; reviewDelivered: boolean } {
  const calls: ToolCallLike[] = [];
  let reviewDelivered = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    if (entry.type === "custom_message") {
      // A delivered review report starts the run we are scanning; stop before it.
      if (entry.customType === "pi-web:subagent-notification") reviewDelivered = true;
      break;
    }
    if (entry.type === "message") {
      const message = isRecord(entry.message) ? entry.message : undefined;
      const role = message?.role;
      if (role === "user") break;
      calls.push(...toolCallsOfMessage(message));
    }
  }
  return { calls, reviewDelivered };
}

/**
 * Source files the run's tool calls wrote. `edit` / `write` carry their path;
 * patch-applying bash commands and shell redirections (`> src/a.ts`,
 * `tee`, `cp`, `Set-Content`, ...) are reported so a reviewer still learns
 * something changed without an edit tool call. In git repositories the
 * worktree scan is the authority and this list is only the fallback.
 */
export function touchedSourceFiles(calls: readonly ToolCallLike[]): string[] {
  const paths: string[] = [];
  const push = (path: string) => { if (path && hasSourceExtension(path)) paths.push(path); };
  const pushAny = (path: string) => { if (path) paths.push(path); };
  for (const call of calls) {
    const toolName = String(call.toolName ?? call.name ?? "").toLowerCase();
    const input = isRecord(call.input) ? call.input : isRecord(call.arguments) ? call.arguments : {};
    if (toolName === "edit" || toolName === "write") {
      push(typeof input.path === "string" ? input.path : "");
    } else if (toolName === "bash" || toolName === "powershell") {
      const command = typeof input.command === "string" ? input.command : "";
      if (PATCH_COMMAND_RE.test(command)) pushAny(`(patch applied: ${command.slice(0, 80)})`);
      for (const target of redirectTargets(command)) push(target);
    }
  }
  return [...new Set(paths)];
}

interface AutoReviewState {
  rounds: number;
  /** Path → content hash at the run's start (git scan), for the delta at settle. */
  files: Map<string, string | undefined>;
}

declare global {
  var __piCodeReviewRounds: Map<string, AutoReviewState> | undefined;
}

function getCodeReviewRounds(): Map<string, AutoReviewState> {
  if (!globalThis.__piCodeReviewRounds) globalThis.__piCodeReviewRounds = new Map();
  return globalThis.__piCodeReviewRounds;
}

/** The subset of the sub-agent extension runtime the trigger needs (structural, no import cycle). */
export interface AutoReviewRuntime {
  start(request: {
    parentContext: ExtensionContext;
    parentToolCallId: string;
    profile: string;
    task: string;
    description: string;
    runInBackground?: boolean;
    model?: string;
  }): Promise<unknown>;
}

function buildReviewTask(touched: string[]): string {
  const files = touched.length > 0
    ? touched.join(", ")
    : "(run git diff to find them)";
  return [
    "The parent session just finished a run that changed source files.",
    `Files whose content changed during this run: ${files}`,
    "Inspect the changes — start with `git diff` / `git status`, then read the changed regions and their callers — and report:",
    "- correctness bugs, each with file and line",
    "- quality issues: unclear naming, missing error handling, dead code, swallowed exceptions",
    "- security concerns: injection, unsafe paths, leaked secrets",
    "- missing tests for the changed behaviour",
    "Do not modify any files and do not run formatters. Be concise: one line per issue. If you find no issues, reply exactly: No issues found.",
    "This review was triggered automatically. The parent session will read your report and may fix the issues you list.",
  ].join("\n");
}

/**
 * Record the worktree's dirty source files at a run's start, so
 * `maybeStartAutoReview` can diff them at settle. No-op outside a git repository.
 */
export function snapshotAutoReviewFiles(ctx: ExtensionContext): void {
  const current = gitStatusSourceFiles(ctx.cwd);
  if (!current) return;
  const sessionId = ctx.sessionManager.getSessionId();
  const state = getCodeReviewRounds().get(sessionId) ?? { rounds: 0, files: new Map() };
  state.files = new Map(current.map((path) => [path, contentHash(ctx.cwd, path)]));
  getCodeReviewRounds().set(sessionId, state);
}

/** Drop a session's round state when its session shuts down. */
export function clearAutoReviewState(ctx: ExtensionContext): void {
  getCodeReviewRounds().delete(ctx.sessionManager.getSessionId());
}

/**
 * Start an automatic review when the settled run changed source files, subject to
 * the stored code-review settings and the round cap. Never throws: a failure to
 * start a reviewer must not break the parent session's settle sequence.
 *
 * In a git repository the worktree state is the authority: files added,
 * modified, or deleted during the run are detected however they were written
 * (tool calls, shell redirection, scripts, `cp`/`mv`). Elsewhere the run's tool
 * calls are scanned instead.
 */
export async function maybeStartAutoReview(options: {
  ctx: ExtensionContext;
  runtime: AutoReviewRuntime;
  /** Test seam; production resolves the built-in profile against the session cwd. */
  reviewProfileEnabled?: (cwd: string) => boolean;
  settingsPath?: string;
}): Promise<void> {
  const { ctx, runtime } = options;
  const settings = readCodeReviewSettings(options.settingsPath ?? getSubagentSettingsPath());
  if (!settings.enabled) return;
  // A user may switch the built-in profile off; the runtime would refuse anyway.
  const profileEnabled = options.reviewProfileEnabled
    ? options.reviewProfileEnabled(ctx.cwd)
    : resolveSubagentProfile(ctx.cwd, CODE_REVIEW_PROFILE) !== undefined;
  if (!profileEnabled) return;

  const sessionId = ctx.sessionManager.getSessionId();
  const rounds = getCodeReviewRounds();
  const state = rounds.get(sessionId) ?? { rounds: 0, files: new Map<string, string | undefined>() };
  const entries = ctx.sessionManager.getEntries() as readonly unknown[];
  const { reviewDelivered } = scanRunEntries(entries);
  let touched: string[];
  const current = gitStatusSourceFiles(ctx.cwd);
  if (current) {
    touched = [];
    for (const path of current) {
      const before = state.files.get(path);
      // Added during the run, or written again on top of an already-dirty file.
      if (before === undefined || contentHash(ctx.cwd, path) !== before) touched.push(path);
    }
    // Deleted during the run.
    for (const path of state.files.keys()) {
      if (!current.includes(path)) touched.push(path);
    }
  } else {
    touched = touchedSourceFiles(scanRunEntries(entries).calls);
  }
  if (touched.length === 0) return;

  // A fresh user turn starts a new change cycle with review #1; a fix turn after a
  // delivered review continues the cycle and may start one more re-review.
  const candidate = reviewDelivered ? state.rounds + 1 : 1;
  if (candidate > settings.maxRounds) return;
  state.rounds = candidate;
  if (current) state.files = new Map(current.map((path) => [path, contentHash(ctx.cwd, path)]));
  rounds.set(sessionId, state);

  try {
    await runtime.start({
      parentContext: ctx,
      parentToolCallId: `auto-review-${randomUUID()}`,
      profile: CODE_REVIEW_PROFILE,
      task: buildReviewTask(touched),
      description: "Automatic code review",
      runInBackground: true,
      ...(settings.model ? { model: settings.model } : {}),
    });
  } catch (error) {
    console.warn("[pi-web] automatic code review failed to start:", error instanceof Error ? error.message : error);
    state.rounds -= 1;
    if (state.rounds < 0) rounds.delete(sessionId);
  }
}
