// ============================================================================
// Golden-set schema and scoring (phase 0 of the context-retrieval plan).
//
// The set lives in golden-set.json: real tasks from this repository, each
// annotated with the files a competent implementation has to reach. It exists
// so "retrieval got better" is a number (Recall@5) rather than an impression.
//
// This module stays pure — no filesystem, no JSON reading — so the scoring math
// is testable without a checkout, and the loader that reads the file (a test,
// the phase-2 evaluation harness) can fail loudly on a repository mismatch.
// ============================================================================

export type GoldenTaskKind = "bug-fix" | "feature" | "review" | "explain";

export const GOLDEN_TASK_KINDS: readonly GoldenTaskKind[] = ["bug-fix", "feature", "review", "explain"];

export interface GoldenTask {
  /** Stable identifier; referenced by recorded runs. */
  id: string;
  kind: GoldenTaskKind;
  /** What the user asked, phrased the way a user would. */
  prompt: string;
  /** Repository-relative paths a correct answer must reach. */
  keyFiles: string[];
  /** Tests that pin the behaviour, when the task has any. */
  relatedTests: string[];
  /**
   * Further relevant files a good answer would also reach. Not part of Hit@5:
   * keeping the scored set at one or two files is what makes that metric mean
   * "did the retriever surface the file you have to open".
   */
  supportingFiles: string[];
  /** Plausible-but-wrong files; a retriever that ranks these is wrong. */
  distractors: string[];
}

export interface GoldenSet {
  version: number;
  repository: string;
  purpose: string;
  tasks: GoldenTask[];
}

export interface GoldenSetValidation {
  ok: boolean;
  errors: string[];
  set?: GoldenSet;
}

const TASK_ID = /^[a-z0-9][a-z0-9-]*$/;
// Repository-relative, forward slashes, no traversal and no absolute form.
const REPOSITORY_PATH = /^(?![\\/])(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)[^\0]+$/;

function validatePath(raw: unknown, field: string, errors: string[]): boolean {
  if (typeof raw !== "string" || raw.trim() === "") {
    errors.push(`${field}: must be a non-empty string`);
    return false;
  }
  if (!REPOSITORY_PATH.test(raw)) {
    errors.push(`${field}: must be a repository-relative path (got ${JSON.stringify(raw)})`);
    return false;
  }
  return true;
}

/**
 * Validate an untrusted golden set.
 *
 * Collects every problem instead of stopping at the first, because the set is
 * hand-maintained and a bulk edit usually breaks several entries at once.
 */
export function parseGoldenSet(raw: unknown): GoldenSetValidation {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, errors: ["golden set must be a JSON object"] };
  }
  const source = raw as Record<string, unknown>;
  const version = source.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    errors.push("version must be a positive integer");
  }
  for (const field of ["repository", "purpose"] as const) {
    if (typeof source[field] !== "string" || (source[field] as string).trim() === "") {
      errors.push(`${field} must be a non-empty string`);
    }
  }
  if (!Array.isArray(source.tasks)) {
    errors.push("tasks must be an array");
    return { ok: false, errors };
  }

  const seenIds = new Set<string>();
  const tasks: GoldenTask[] = [];
  source.tasks.forEach((entry, index) => {
    const where = `tasks[${index}]`;
    if (typeof entry !== "object" || entry === null) {
      errors.push(`${where}: must be an object`);
      return;
    }
    const task = entry as Record<string, unknown>;

    if (typeof task.id !== "string" || !TASK_ID.test(task.id)) {
      errors.push(`${where}.id: must match ${TASK_ID}`);
    } else if (seenIds.has(task.id)) {
      errors.push(`${where}.id: duplicate id ${JSON.stringify(task.id)}`);
    } else {
      seenIds.add(task.id);
    }
    if (!GOLDEN_TASK_KINDS.includes(task.kind as GoldenTaskKind)) {
      errors.push(`${where}.kind: must be one of ${GOLDEN_TASK_KINDS.join(", ")}`);
    }
    if (typeof task.prompt !== "string" || task.prompt.trim().length < 10) {
      errors.push(`${where}.prompt: must be a real task description`);
    }

    const keyFiles = Array.isArray(task.keyFiles) ? task.keyFiles : [];
    if (keyFiles.length === 0) errors.push(`${where}.keyFiles: at least one key file is required`);
    const keySet = new Set<string>();
    keyFiles.forEach((candidate, position) => {
      if (!validatePath(candidate, `${where}.keyFiles[${position}]`, errors)) return;
      if (keySet.has(candidate as string)) {
        errors.push(`${where}.keyFiles[${position}]: duplicate key file ${JSON.stringify(candidate)}`);
      }
      keySet.add(candidate as string);
    });

    for (const field of ["relatedTests", "distractors", "supportingFiles"] as const) {
      const list = task[field];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        errors.push(`${where}.${field}: must be an array`);
        continue;
      }
      list.forEach((candidate, position) => {
        validatePath(candidate, `${where}.${field}[${position}]`, errors);
      });
    }

    const distractors = Array.isArray(task.distractors) ? (task.distractors as string[]) : [];
    for (const distractor of distractors) {
      if (keySet.has(distractor)) {
        errors.push(`${where}.distractors: ${JSON.stringify(distractor)} is also a key file`);
      }
    }

    tasks.push({
      id: String(task.id),
      kind: task.kind as GoldenTaskKind,
      prompt: String(task.prompt),
      keyFiles: keyFiles as string[],
      relatedTests: Array.isArray(task.relatedTests) ? (task.relatedTests as string[]) : [],
      supportingFiles: Array.isArray(task.supportingFiles) ? (task.supportingFiles as string[]) : [],
      distractors,
    });
  });

  if (tasks.length === 0) errors.push("tasks: the set is empty");
  return { ok: errors.length === 0, errors, set: errors.length === 0 ? {
    version: version as number,
    repository: String(source.repository),
    purpose: String(source.purpose),
    tasks,
  } : undefined };
}

/** Compare paths the way both sides spell them in this repository. */
export function normalizeCandidatePath(candidate: string): string {
  return candidate
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * Recall@k: the share of a task's key files that appear in the first `k`
 * ranked candidates. 0 when nothing critical was recalled, 1 when every key
 * file was — the metric the plan's ≥80% launch gate is stated in.
 */
export function recallAtK(rankedPaths: readonly string[], keyFiles: readonly string[], k: number): number {
  if (keyFiles.length === 0) return 1;
  const limit = Math.max(0, Math.floor(k));
  const top = new Set(rankedPaths.slice(0, limit).map(normalizeCandidatePath));
  let hit = 0;
  for (const keyFile of keyFiles) {
    if (top.has(normalizeCandidatePath(keyFile))) hit += 1;
  }
  return hit / keyFiles.length;
}

/**
 * Hit@k: whether the first `k` candidates contain at least one key file.
 *
 * This is the metric docs/agents/context-retrieval-security-plan.md states —
 * "前五个结果是否包含关键文件" — and it is the right one for a retriever that
 * feeds a model: the model can follow one relevant file, but an average over
 * four annotated paths mostly measures how many files the annotation happens to
 * list.
 */
export function hitAtK(rankedPaths: readonly string[], keyFiles: readonly string[], k: number): number {
  if (keyFiles.length === 0) return 1;
  const top = new Set(rankedPaths.slice(0, Math.max(0, Math.floor(k))).map(normalizeCandidatePath));
  return keyFiles.some((keyFile) => top.has(normalizeCandidatePath(keyFile))) ? 1 : 0;
}

/** Mean Hit@k over a run of tasks; 0 for an empty run. */
export function meanHitAtK(runs: readonly RecallRun[], k: number): number {
  if (runs.length === 0) return 0;
  const total = runs.reduce((sum, run) => sum + hitAtK(run.rankedPaths, run.keyFiles, k), 0);
  return total / runs.length;
}

export interface RecallRun {
  rankedPaths: readonly string[];
  keyFiles: readonly string[];
}

/** Mean Recall@k over a run of tasks; 0 for an empty run. */
export function meanRecallAtK(runs: readonly RecallRun[], k: number): number {
  if (runs.length === 0) return 0;
  const total = runs.reduce((sum, run) => sum + recallAtK(run.rankedPaths, run.keyFiles, k), 0);
  return total / runs.length;
}

/** Whether a mean clears the plan's launch gate (default 80%). */
export function meetsRecallGate(meanScore: number, gate = 0.8): boolean {
  return meanScore >= gate;
}
