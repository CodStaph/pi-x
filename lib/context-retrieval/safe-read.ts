import { promises as fs } from "fs";
import path from "path";
import { isExistingPathWithinRoots, isPathWithinRoots } from "../path-security";
import {
  createRetrievalBudget,
  decodeRetrievalText,
  isSensitiveRetrievalPath,
  isSupportedRetrievalType,
  normalizeRetrievalPath,
} from "./policy";
import type {
  RetrievalBudget,
  RetrievalDiagnostic,
  RetrievalDiagnosticSink,
  RetrievalFile,
  RetrievalRejectionReason,
} from "./types";

// ============================================================================
// The single safe read entry point for retrieval.
//
// Retrieval must never become a second way to reach the filesystem: every
// candidate goes through readRetrievalFile(), which derives its authority from
// one workspace root (the session's cwd, taken from server-side session state)
// plus a relative path — never from an absolute path a client or a model
// supplied. See docs/agents/context-retrieval.md for the threat model.
//
// Two guarantees matter to every caller:
//
//   1. It never throws and never rejects a user prompt. A refused, missing,
//      oversized, binary or timed-out candidate is `null`.
//   2. It never returns content it did not re-validate on the open handle.
//
// Residual risk: realpath-then-open is still a TOCTOU window. Opening the
// handle and checking `fstat().isFile()` narrows it (a swapped-in directory,
// device or FIFO is caught after the fact) but does not close it. On a
// single-user machine that is an accepted risk; against a hostile co-resident
// process this layer is not a sandbox — that needs the OS-level isolation in
// phase 5 of the plan.
// ============================================================================

const READ_CHUNK_BYTES = 256 * 1024;
const DEBUG_ENV = "PI_WEB_RETRIEVAL_DEBUG";

export interface ReadRetrievalFileOptions {
  /** Trusted workspace root from server-side session state (never client input). */
  cwd: string;
  /** Candidate path relative to `cwd`, as produced by the retriever. */
  relativePath: string;
  /**
   * Optional allowed-root set (lib/file-access.ts getAllowedFileRoots()).
   * Passing it adds a second containment check on the workspace itself, so a
   * cwd that is no longer authorized cannot be used even by an internal caller.
   */
  allowedRoots?: Set<string>;
  /** Per-pass accounting; defaults to a fresh one-pass budget per call. */
  budget?: RetrievalBudget;
  /** Per-file byte cap; never larger than the budget's maxFileBytes. */
  maxBytes?: number;
  /**
   * Return the file's first `maxBytes` bytes instead of refusing a file that is
   * larger. Used by the second-stage rerank, which only needs to look at a
   * candidate's head; snippets keep the strict behaviour.
   */
  truncate?: boolean;
  /** Cooperative cancellation (a pass that already gave up). */
  signal?: AbortSignal;
  /** Injectable clock, so deadline behaviour is testable without sleeping. */
  now?: () => number;
  /** Redacted skip events. Content, prompts and secrets are never included. */
  onDiagnostic?: RetrievalDiagnosticSink;
}

/**
 * Read one retrieval candidate.
 *
 * Returns the file's text, or `null` when the candidate is refused for any
 * reason. `onDiagnostic` (or PI_WEB_RETRIEVAL_DEBUG=1) reports why, with a
 * path/reason/bytes/duration record that is safe to log.
 */
export async function readRetrievalFile(
  options: ReadRetrievalFileOptions,
): Promise<RetrievalFile | null> {
  const now = options.now ?? Date.now;
  const started = now();
  const budget = options.budget ?? createRetrievalBudget({}, now);
  const sink = options.onDiagnostic ?? defaultDiagnosticSink();

  const reject = (relativePath: string, reason: RetrievalRejectionReason, bytes = 0): null => {
    if (sink) {
      const diagnostic: RetrievalDiagnostic = {
        relativePath: safeDiagnosticPath(relativePath),
        reason,
        bytes,
        durationMs: Math.max(0, now() - started),
      };
      try {
        sink(diagnostic);
      } catch {
        // A broken sink must not turn into a failed retrieval.
      }
    }
    return null;
  };

  const rejectedBeforeRead = (reason: RetrievalRejectionReason): null =>
    reject(options.relativePath, reason);

  // --- Path shape ---------------------------------------------------------
  const normalized = normalizeRetrievalPath(options.relativePath);
  if (!normalized.ok) return rejectedBeforeRead(normalized.reason);
  const relativePath = normalized.path;

  if (isSensitiveRetrievalPath(relativePath)) return reject(relativePath, "sensitive-file");
  if (!isSupportedRetrievalType(relativePath)) return reject(relativePath, "unsupported-type");

  // --- Pass-level gates ---------------------------------------------------
  if (options.signal?.aborted) return reject(relativePath, "timeout");
  if (budget.expired()) return reject(relativePath, "timeout");
  if (budget.fileCount + 1 > budget.limits.maxFiles) return reject(relativePath, "budget-exhausted");

  const maxBytes = Math.min(options.maxBytes ?? budget.limits.maxFileBytes, budget.limits.maxFileBytes);

  let handle: fs.FileHandle | undefined;
  try {
    // --- Workspace authority ---------------------------------------------
    let realRoot: string;
    try {
      if (options.allowedRoots && !isExistingPathWithinRoots(options.cwd, options.allowedRoots)) {
        return reject(relativePath, "unauthorized-root");
      }
      realRoot = await fs.realpath(options.cwd);
    } catch {
      return reject(relativePath, "not-found");
    }

    const requested = path.join(realRoot, ...relativePath.split("/"));
    let realTarget: string;
    try {
      realTarget = await fs.realpath(requested);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return reject(relativePath, code === "ENOENT" || code === "ENOTDIR" ? "not-found" : "read-failed");
    }

    // Symlinks are followed, then judged: a link inside the workspace that
    // points at ~/.ssh is refused here, not merely unlisted.
    if (!isPathWithinRoots(realTarget, new Set([realRoot]))) {
      return reject(relativePath, "unauthorized-root");
    }

    handle = await fs.open(realTarget, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return reject(relativePath, "not-regular-file");
    const truncating = options.truncate === true && stat.size > maxBytes;
    if (stat.size > maxBytes && !truncating) return reject(relativePath, "too-large");

    const bytes = truncating ? await readPrefix(handle, maxBytes) : await readBounded(handle, maxBytes);
    if (bytes === null) return reject(relativePath, "too-large");

    let content = decodeRetrievalText(bytes);
    if (content === null && truncating) content = decodeTrimmedText(bytes);
    if (content === null) return reject(relativePath, "binary-content", bytes.byteLength);

    if (options.signal?.aborted || budget.expired()) {
      return reject(relativePath, "timeout", bytes.byteLength);
    }
    if (!budget.chargeFile(bytes.byteLength)) {
      return reject(relativePath, "budget-exhausted", bytes.byteLength);
    }

    return {
      relativePath,
      realPath: realTarget,
      content,
      bytes: bytes.byteLength,
      ...(truncating ? { truncated: true } : {}),
    };
  } catch {
    // Unreadable, permission denied, vanished mid-read: all the same to a
    // retriever, which simply has one candidate fewer.
    return reject(relativePath, "read-failed");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Read at most `maxBytes` + 1 bytes. The extra byte is only there to detect a
 * file that grew after the size check: `null` means "over the cap", never a
 * truncated read handed out as if it were complete.
 */
async function readBounded(handle: fs.FileHandle, maxBytes: number): Promise<Buffer | null> {
  const limit = maxBytes + 1;
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    chunks.push(chunk.subarray(0, bytesRead));
    if (total >= limit) return total > maxBytes ? null : Buffer.concat(chunks, total);
  }
  return total > maxBytes ? null : Buffer.concat(chunks, total);
}

/** Read exactly up to `maxBytes` bytes, for a caller that asked for a prefix. */
async function readPrefix(handle: fs.FileHandle, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Decode a byte prefix whose last character may be cut in half. Trimming a few
 * trailing bytes fixes the split; a prefix that still fails is genuinely binary.
 */
function decodeTrimmedText(bytes: Buffer): string | null {
  for (let cut = 1; cut <= 4 && cut < bytes.length; cut++) {
    const decoded = decodeRetrievalText(bytes.subarray(0, bytes.length - cut));
    if (decoded !== null) return decoded;
  }
  return null;
}

/** The relative path, clipped and stripped of control characters, for logs. */
function safeDiagnosticPath(relativePath: string): string {
  const text = typeof relativePath === "string" ? relativePath : "";
  return text.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 200);
}

function defaultDiagnosticSink(): RetrievalDiagnosticSink | undefined {
  if (process.env[DEBUG_ENV] !== "1") return undefined;
  return (diagnostic) => {
    // Metadata only: no content, no prompt, no candidate body.
    console.warn("[context-retrieval]", JSON.stringify(diagnostic));
  };
}
