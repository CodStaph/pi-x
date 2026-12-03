// ============================================================================
// Types for the context-retrieval layer (docs/agents/context-retrieval.md).
//
// The retrieval layer is not an authorization source. It only reads files the
// session's own workspace already covers, through lib/context-retrieval/safe-read.ts,
// and it never widens what /api/files would allow. Everything here is data the
// model may look at, always labelled untrusted project content.
// ============================================================================

/** Why a candidate was skipped. Diagnostics carry this, never file content. */
export type RetrievalRejectionReason =
  | "empty-path"
  | "absolute-path"
  | "parent-segment"
  | "invalid-path"
  | "sensitive-file"
  | "unsupported-type"
  | "unauthorized-root"
  | "not-regular-file"
  | "not-found"
  | "too-large"
  | "binary-content"
  | "budget-exhausted"
  | "timeout"
  | "read-failed";

/** Hard upper bounds. Every one of them is enforced, not advisory. */
export interface RetrievalLimits {
  /** Largest single file that may be read, in bytes. */
  maxFileBytes: number;
  /** Largest total volume one retrieval pass may read, in bytes. */
  maxTotalBytes: number;
  /** Largest number of files one retrieval pass may read. */
  maxFiles: number;
  /** Wall-clock budget for one retrieval pass. */
  deadlineMs: number;
  /** Largest amount of context a pass may inject, in characters. */
  maxInjectedChars: number;
}

/** Mutable per-pass accounting. Created by createRetrievalBudget(). */
export interface RetrievalBudget {
  readonly limits: RetrievalLimits;
  /** Files charged against the pass so far. */
  readonly fileCount: number;
  /** Bytes charged against the pass so far. */
  readonly bytesRead: number;
  /** Milliseconds remaining before the pass deadline. */
  remainingMs(): number;
  expired(): boolean;
  /** Charge one file. False (and no change) when a cap would be exceeded. */
  chargeFile(bytes: number): boolean;
  /** Reserve injected characters. False when the injection cap would be passed. */
  chargeInjected(chars: number): boolean;
}

/** A successfully read retrieval candidate. */
export interface RetrievalFile {
  /** Path as requested, "/"-separated and relative to the workspace root. */
  relativePath: string;
  /** Canonical path after resolving symbolic links (never shown to the model). */
  realPath: string;
  /** The file's text content, already validated as UTF-8 text. */
  content: string;
  /** Bytes read (UTF-8 byte length of `content`). */
  bytes: number;
  /**
   * Set when the caller asked for a prefix (`truncate: true`) and the file was
   * larger than the byte cap. The default read refuses such a file instead.
   */
  truncated?: boolean;
}

/**
 * A skipped candidate. Deliberately limited to metadata an operator may log:
 * requested path, reason, size and duration. Never source, prompt or secret
 * content — the same object is safe to write to a log line.
 */
export interface RetrievalDiagnostic {
  relativePath: string;
  reason: RetrievalRejectionReason;
  bytes: number;
  durationMs: number;
}

export type RetrievalDiagnosticSink = (diagnostic: RetrievalDiagnostic) => void;
