/**
 * Client side of the workspace-manager approval protocol: POST a human
 * decision to the in-process store the extension's gated tools poll.
 * The extension (pi-workspace-manager) owns the protocol; this is the
 * browser half of it. Decisions are single-use server-side — a second
 * POST for the same opId is refused.
 */

export type WorkspaceApprovalDecision = "approve" | "deny";

export interface WorkspaceApprovalOutcome {
  ok: boolean;
  reason?: string;
}

export async function decideWorkspaceApproval(
  opId: string,
  decision: WorkspaceApprovalDecision,
): Promise<WorkspaceApprovalOutcome> {
  const res = await fetch("/api/workspace/approvals", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ opId, decision }),
  });
  if (!res.ok) return { ok: false, reason: `Approval request failed (${res.status}).` };
  return (await res.json()) as WorkspaceApprovalOutcome;
}
