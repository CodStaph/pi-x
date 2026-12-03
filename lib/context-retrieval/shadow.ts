import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getPiWebSettingsPath } from "../artifact-settings";
import {
  createOpenAiRanker,
  MAX_AUXILIARY_CANDIDATES,
  nullRanker,
  orderByAuxiliary,
  type AuxiliaryCandidate,
  type AuxiliaryRanker,
} from "./auxiliary-model";
import { createRetrievalBudget } from "./policy";
import { retrieveContext, type RetrievalResult } from "./retrieve";
import { readRetrievalFile } from "./safe-read";
import type { RetrievalLimits } from "./types";
import type { RetrievalSettings } from "./retrieval-settings";

// ============================================================================
// Shadow mode: run retrieval and the auxiliary rerank, log what *would* have
// been injected, inject nothing.
//
// The log answers one question before phase 3 turns anything on: does the
// model's order beat the deterministic one, and what does it cost? It is
// metadata only — counts, paths, durations and our own failure codes. Prompt
// text, file content and model prose stay out: a shadow log is written on every
// turn of every session and must never become a second copy of the conversation.
// ============================================================================

export const SHADOW_LOG_FILENAME = "context-retrieval-shadow.jsonl";
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const TOP_N = 5;

export interface ShadowAuxiliaryResult {
  ok: boolean;
  durationMs: number;
  /** Our own failure code; never model output. */
  reason?: string;
  candidateCount: number;
}

export interface ShadowComparison {
  /** Candidates the model was shown (0 when it was not called). */
  candidatesShown: number;
  deterministicTop: string[];
  auxiliaryTop: string[];
  /** Share of the deterministic top five the model kept in its own top five. */
  agreementAt5: number;
  auxiliary: ShadowAuxiliaryResult;
}

export interface ShadowLogRecord extends ShadowComparison {
  at: string;
  /** Workspace path; a path, never a prompt. */
  cwd: string;
  mode: RetrievalSettings["mode"];
  provider: RetrievalSettings["auxiliary"]["provider"];
  retrieval: {
    durationMs: number;
    timedOut: boolean;
    injectedChars: number;
    snippets: number;
  };
}

/**
 * The log lives beside Pi Web's own settings file, so this module needs no
 * import of the SDK's agent directory (the SDK-boundary ratchet counts files).
 */
export function shadowLogPath(piWebDir = dirname(getPiWebSettingsPath())): string {
  return join(piWebDir, SHADOW_LOG_FILENAME);
}

/**
 * Rotate the log once it passes the cap.
 *
 * Shadow mode is meant to run for days; an unbounded file would eventually cost
 * more disk than the answers are worth. One rotated generation is enough to
 * compare the most recent sessions with the one before them.
 */
function rotateIfNeeded(logPath: string): void {
  try {
    if (!existsSync(logPath)) return;
    if (statSync(logPath).size < MAX_LOG_BYTES) return;
    renameSync(logPath, `${logPath}.1`);
  } catch {
    // A log that cannot be rotated must not fail the turn.
  }
}

export function appendShadowLog(record: ShadowLogRecord, logPath = shadowLogPath()): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    rotateIfNeeded(logPath);
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Shadow logging is diagnostics; losing a line must not break retrieval.
  }
}

/** Candidate ids are positional, so the model cannot invent a path. */
export function toAuxiliaryCandidates(result: RetrievalResult): AuxiliaryCandidate[] {
  return result.candidates.slice(0, MAX_AUXILIARY_CANDIDATES).map((candidate, index) => ({
    id: `c${index + 1}`,
    path: candidate.relativePath,
    reasons: candidate.reasons.join(","),
  }));
}

export function buildShadowRecord(args: {
  cwd: string;
  settings: RetrievalSettings;
  result: RetrievalResult;
  candidates: readonly AuxiliaryCandidate[];
  auxiliary: { ok: boolean; ids: string[]; reason?: string; durationMs: number } | null;
  now?: () => Date;
}): ShadowLogRecord {
  const { cwd, settings, result, candidates, auxiliary } = args;
  const deterministicTop = result.candidates.slice(0, TOP_N).map((candidate) => candidate.relativePath);

  let auxiliaryTop: string[] = [];
  if (auxiliary?.ok && auxiliary.ids.length > 0) {
    const idsByRelativePath = new Map(candidates.map((candidate) => [candidate.path, candidate.id]));
    auxiliaryTop = orderByAuxiliary(result.candidates, idsByRelativePath, auxiliary.ids)
      .slice(0, TOP_N)
      .map((candidate) => candidate.relativePath);
  }
  const overlap = auxiliaryTop.filter((path) => deterministicTop.includes(path)).length;

  return {
    at: (args.now?.() ?? new Date()).toISOString(),
    cwd,
    mode: settings.mode,
    provider: settings.auxiliary.provider,
    candidatesShown: auxiliary === null ? 0 : candidates.length,
    deterministicTop,
    auxiliaryTop,
    agreementAt5: auxiliaryTop.length === 0 ? 0 : overlap / TOP_N,
    auxiliary: {
      ok: auxiliary?.ok ?? false,
      durationMs: auxiliary?.durationMs ?? 0,
      ...(auxiliary?.reason ? { reason: auxiliary.reason } : {}),
      candidateCount: auxiliary === null ? 0 : candidates.length,
    },
    retrieval: {
      durationMs: result.stats.durationMs,
      timedOut: result.stats.timedOut,
      injectedChars: result.stats.injectedChars,
      snippets: result.snippets.length,
    },
  };
}

export interface RunShadowOptions {
  cwd: string;
  prompt: string;
  settings: RetrievalSettings;
  /** Injected for tests; otherwise built from the settings. */
  ranker?: AuxiliaryRanker;
  logPath?: string;
  limits?: Partial<RetrievalLimits>;
  now?: () => Date;
  /** Skip writing the log (tests, or a caller that only wants the comparison). */
  writeLog?: boolean;
}

/**
 * One shadow pass: retrieve, optionally ask the auxiliary model for an order,
 * log the comparison, return both. It never injects anything — that is phase 3.
 */
export async function runShadowRetrieval(
  options: RunShadowOptions,
): Promise<{ result: RetrievalResult; record: ShadowLogRecord }> {
  const { cwd, prompt, settings } = options;
  const result = await retrieveContext({
    cwd,
    prompt,
    ...(options.limits ? { limits: options.limits } : {}),
  });
  const candidates = toAuxiliaryCandidates(result);

  const ranker = options.ranker
    ?? (settings.auxiliary.provider === "none" ? nullRanker() : createOpenAiRanker(settings.auxiliary));
  const shouldCall = settings.mode !== "off"
    && settings.auxiliary.provider !== "none"
    && candidates.length >= 2;

  let auxiliary: { ok: boolean; ids: string[]; reason?: string; durationMs: number } | null = null;
  if (shouldCall) {
    const answer = await ranker({
      prompt,
      candidates,
      timeoutMs: settings.auxiliary.timeoutMs,
    });
    auxiliary = {
      ok: answer.ok,
      ids: answer.ids,
      ...(answer.reason ? { reason: answer.reason } : {}),
      durationMs: answer.durationMs,
    };
  }

  const record = buildShadowRecord({
    cwd,
    settings,
    result,
    candidates,
    auxiliary,
    ...(options.now ? { now: options.now } : {}),
  });
  if (options.writeLog !== false) appendShadowLog(record, options.logPath ?? shadowLogPath());
  return { result, record };
}

export interface ShadowSummary {
  records: number;
  /** Records where the auxiliary ranker produced an order. */
  answered: number;
  /** Mean share of the deterministic top five the model kept, over answered runs. */
  meanAgreementAt5: number;
  meanAuxiliaryMs: number;
  meanRetrievalMs: number;
  timedOut: number;
  emptySnippets: number;
  modelFailures: Record<string, number>;
}

/** Aggregate a log for the comparison report; pure so the eval can use it. */
export function summarizeShadowRecords(records: readonly ShadowLogRecord[]): ShadowSummary {
  const answered = records.filter((record) => record.auxiliary.ok);
  const sum = (values: number[]) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);
  const failures: Record<string, number> = {};
  for (const record of records) {
    if (record.auxiliary.ok) continue;
    const reason = record.auxiliary.reason ?? "unknown";
    failures[reason] = (failures[reason] ?? 0) + 1;
  }
  return {
    records: records.length,
    answered: answered.length,
    meanAgreementAt5: sum(answered.map((record) => record.agreementAt5)),
    meanAuxiliaryMs: sum(answered.map((record) => record.auxiliary.durationMs)),
    meanRetrievalMs: sum(records.map((record) => record.retrieval.durationMs)),
    timedOut: records.filter((record) => record.retrieval.timedOut).length,
    emptySnippets: records.filter((record) => record.retrieval.snippets === 0).length,
    modelFailures: failures,
  };
}

/** How much of a candidate's head may be shown to the model, per file. */
export const EXCERPT_CHARS = 600;

/**
 * Attach short code excerpts to the candidates.
 *
 * Sending code is a larger consent than sending paths, so this is a separate,
 * explicit step: the caller decides (the evaluation harness behind
 * `--aux-excerpts`, a future phase-3 setting). Reads go through the safe read
 * layer like every other retrieval read, and a file that is refused simply gets
 * no excerpt.
 */
export async function attachCandidateExcerpts(args: {
  cwd: string;
  candidates: readonly AuxiliaryCandidate[];
  allowedRoots?: Set<string>;
  budget?: ReturnType<typeof import("./policy").createRetrievalBudget>;
  maxCandidates?: number;
  /** Characters of each file head to show; keep it small on CPU-only models. */
  excerptChars?: number;
  now?: () => number;
}): Promise<AuxiliaryCandidate[]> {
  const { cwd, candidates } = args;
  const limit = Math.max(0, args.maxCandidates ?? 12);
  const chars = Math.max(60, args.excerptChars ?? EXCERPT_CHARS);
  const budget = args.budget ?? createRetrievalBudget({
    maxFiles: limit,
    maxFileBytes: 64 * 1024,
    maxTotalBytes: 64 * 1024 * limit,
    deadlineMs: 300,
  }, args.now ?? Date.now);

  const withExcerpts: AuxiliaryCandidate[] = [];
  for (const [index, candidate] of candidates.entries()) {
    if (index >= limit) {
      withExcerpts.push(candidate);
      continue;
    }
    const file = await readRetrievalFile({
      cwd,
      relativePath: candidate.path,
      allowedRoots: args.allowedRoots,
      budget,
      maxBytes: 64 * 1024,
      truncate: true,
      now: args.now,
    });
    if (!file) {
      withExcerpts.push(candidate);
      continue;
    }
    withExcerpts.push({
      ...candidate,
      excerpt: file.content.slice(0, chars).replace(/\s+$/, ""),
    });
  }
  return withExcerpts;
}
