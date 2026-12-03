import { createHash } from "crypto";

// ============================================================================
// Snippets: the unit of context a retrieval pass may inject.
//
// Phase 2 slices by line window around a hit. The structural version (a
// TypeScript Compiler API pass that emits whole functions/components) comes
// later; when it does, these are still the invariants it must satisfy:
//
//   - a snippet knows its file, its 1-based inclusive line range and a content
//     hash (so a later pass can tell "this is the same block" without storing
//     the block twice),
//   - line endings are normalised, so the same code hashes the same on a CRLF
//     checkout,
//   - a snippet is capped before it is returned, never after it was injected.
//
// Pure: no filesystem, no budgets, no ranking.
// ============================================================================

export interface LineRange {
  /** 1-based, inclusive. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
}

export interface SlicedSnippet {
  content: string;
  startLine: number;
  endLine: number;
  /** True when the requested range did not fit inside maxChars. */
  truncated: boolean;
}

/** Number of lines in `content`; an empty file has zero lines. */
export function countLines(content: string): number {
  if (content === "") return 0;
  const normalized = content.replace(/\r\n/g, "\n");
  return normalized.split("\n").length - (normalized.endsWith("\n") ? 1 : 0);
}

/**
 * Turn hit line numbers into at most one range per cluster.
 *
 * Ranges are expanded by `contextLines` on both sides, clamped to the file, and
 * merged when they overlap or touch. Adjacent hits in one function therefore
 * produce a single snippet instead of five overlapping ones — which is both
 * cheaper and easier for the model to read.
 */
export function mergeHitWindows(
  hits: readonly number[],
  totalLines: number,
  contextLines: number,
  mergeGap = 0,
): LineRange[] {
  if (totalLines <= 0) return [];
  const context = Math.max(0, Math.floor(contextLines));
  const gap = Math.max(0, Math.floor(mergeGap));
  const lines = [...new Set(hits.map((line) => Math.floor(line)).filter((line) => line >= 1 && line <= totalLines))]
    .sort((a, b) => a - b);

  const ranges: LineRange[] = [];
  for (const line of lines) {
    const startLine = Math.max(1, line - context);
    const endLine = Math.min(totalLines, line + context);
    const last = ranges[ranges.length - 1];
    if (last && startLine <= last.endLine + gap + 1) {
      last.endLine = Math.max(last.endLine, endLine);
      continue;
    }
    ranges.push({ startLine, endLine });
  }
  return ranges;
}

/**
 * Cut one range out of a file, honouring a character cap.
 *
 * When the range is too large the end is pulled back line by line; if a single
 * line still does not fit it is clipped. The `truncated` flag tells the caller
 * the snippet is a fragment, so the injection phase can say so.
 */
export function sliceSnippet(content: string, range: LineRange, maxChars: number): SlicedSnippet | null {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (!normalized) return null;
  const lines = normalized.split("\n");
  const total = lines.length;
  const startLine = Math.max(1, Math.floor(range.startLine));
  const endLine = Math.min(total, Math.floor(range.endLine));
  if (total === 0 || startLine > endLine || startLine > total) return null;

  const limit = Math.max(1, Math.floor(maxChars));
  let lastLine = endLine;
  let text = lines.slice(startLine - 1, lastLine).join("\n");
  let truncated = false;
  while (text.length > limit && lastLine > startLine) {
    lastLine -= 1;
    text = lines.slice(startLine - 1, lastLine).join("\n");
    truncated = true;
  }
  if (text.length > limit) {
    text = text.slice(0, limit);
    truncated = true;
  }
  return { content: text, startLine, endLine: lastLine, truncated };
}

/** Content hash for de-duplication and cache keys. SHA-1 hex, 40 chars. */
export function hashSnippet(content: string): string {
  return createHash("sha1").update(content, "utf8").digest("hex");
}
