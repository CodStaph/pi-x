// The phase-3 switch, as data.
//
// Kept out of the component so the two contracts that matter are testable
// without a DOM: the three legal values, and the fact that saving a mode writes
// *only* `mode` — the auxiliary rerank (phase 4) is a separate decision and must
// never be touched by a switch that does not mention it.
export const RETRIEVAL_MODES = ["off", "shadow", "on"] as const;
export type RetrievalMode = (typeof RETRIEVAL_MODES)[number];

/** A stored or posted value, or null when it is not a mode. */
export function parseRetrievalMode(raw: unknown): RetrievalMode | null {
  return typeof raw === "string" && (RETRIEVAL_MODES as readonly string[]).includes(raw)
    ? (raw as RetrievalMode)
    : null;
}

/** The request body for one change: exactly the mode, never the auxiliary block. */
export function retrievalModeBody(mode: RetrievalMode): { mode: RetrievalMode } {
  return { mode };
}
