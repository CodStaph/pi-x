import { useState } from "react";
import type { WorkspaceApprovalRequest } from "@/lib/session/client-state";

type Translate = (key: string) => string;

/**
 * Approval card for the irreversible workspace operations (hard rollback,
 * prune with gc, merge with sensitive files). The extension blocks the tool
 * until a human decides; this card is that decision's interface. After a
 * click the button locks to "sent" — the tool settles the request itself
 * (the reducer clears the entry when the tool call ends).
 */
export function WorkspaceApprovalCard({
  request,
  onDecide,
  t,
}: {
  request: WorkspaceApprovalRequest;
  onDecide: (decision: "approve" | "deny") => void;
  t: Translate;
}) {
  const [sent, setSent] = useState<null | "approve" | "deny">(null);
  const decide = (decision: "approve" | "deny") => {
    if (sent) return;
    setSent(decision);
    onDecide(decision);
  };
  return (
    <div
      style={{
        margin: "6px 0",
        padding: "10px 12px",
        border: "1px solid color-mix(in srgb, var(--danger) 35%, var(--border))",
        borderRadius: 10,
        background: "color-mix(in srgb, var(--danger) 6%, var(--bg-panel))",
      }}
    >
      <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.03em", color: "var(--danger)", marginBottom: 4 }}>
        {t("approval.title")}
      </div>
      <div style={{ fontSize: 12, color: "var(--text)", marginBottom: 8, whiteSpace: "pre-wrap" }}>
        {request.detail}
      </div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <button
          type="button"
          disabled={Boolean(sent)}
          onClick={() => decide("approve")}
          style={{
            fontSize: 12,
            padding: "5px 14px",
            borderRadius: 6,
            border: "1px solid transparent",
            background: sent === "approve" ? "var(--bg-hover)" : "var(--accent)",
            color: sent === "approve" ? "var(--text-dim)" : "var(--bg)",
            cursor: sent ? "default" : "pointer",
          }}
        >
          {sent === "approve" ? t("approval.sent") : t("approval.allow")}
        </button>
        <button
          type="button"
          disabled={Boolean(sent)}
          onClick={() => decide("deny")}
          style={{
            fontSize: 12,
            padding: "5px 14px",
            borderRadius: 6,
            border: "1px solid var(--danger)",
            background: "transparent",
            color: "var(--danger)",
            cursor: sent ? "default" : "pointer",
          }}
        >
          {sent === "deny" ? t("approval.sent") : t("approval.deny")}
        </button>
      </div>
    </div>
  );
}
