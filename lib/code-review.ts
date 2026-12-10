import { randomUUID } from "node:crypto";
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
 * patch-applying bash commands are reported as a synthetic entry so the reviewer
 * still learns something changed even without a path.
 */
export function touchedSourceFiles(calls: readonly ToolCallLike[]): string[] {
  const paths: string[] = [];
  for (const call of calls) {
    const toolName = String(call.toolName ?? call.name ?? "").toLowerCase();
    const input = isRecord(call.input) ? call.input : isRecord(call.arguments) ? call.arguments : {};
    if (toolName === "edit" || toolName === "write") {
      const path = typeof input.path === "string" ? input.path : undefined;
      if (path && hasSourceExtension(path)) paths.push(path);
    } else if (toolName === "bash" || toolName === "powershell") {
      const command = typeof input.command === "string" ? input.command : "";
      if (PATCH_COMMAND_RE.test(command)) paths.push(`(patch applied: ${command.slice(0, 80)})`);
    }
  }
  return [...new Set(paths)];
}

declare global {
  var __piCodeReviewRounds: Map<string, number> | undefined;
}

function getCodeReviewRounds(): Map<string, number> {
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
    "The parent session just finished a turn that modified source files.",
    `Files touched by tool calls in this turn: ${files}`,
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
 * Start an automatic review when the settled run touched source files, subject to
 * the stored code-review settings and the round cap. Never throws: a failure to
 * start a reviewer must not break the parent session's settle sequence.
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

  const entries = ctx.sessionManager.getEntries() as readonly unknown[];
  const { calls, reviewDelivered } = scanRunEntries(entries);
  const touched = touchedSourceFiles(calls);
  if (touched.length === 0) return;

  const rounds = getCodeReviewRounds();
  const sessionId = ctx.sessionManager.getSessionId();
  const started = rounds.get(sessionId) ?? 0;
  // A fresh user turn starts a new change cycle with review #1; a fix turn after a
  // delivered review continues the cycle and may start one more re-review.
  const candidate = reviewDelivered ? started + 1 : 1;
  if (candidate > settings.maxRounds) return;
  rounds.set(sessionId, candidate);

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
    rounds.delete(sessionId);
  }
}
