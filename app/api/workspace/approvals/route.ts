import { NextResponse } from "next/server";

/**
 * POST /api/workspace/approvals  body: { opId, decision: "approve" | "deny" }
 *
 * The browser half of the workspace-manager approval protocol. The extension
 * (pi-workspace-manager) blocks the three irreversible operations
 * (hard rollback, prune with gc, merge with sensitive files) on a record in
 * the in-process store below; this route writes the human's decision into it.
 * Same process as the agent session, so one globalThis store serves both.
 *
 * Record shape (kept in sync with the extension's approval store):
 *   { opId, kind, ws, detail, status: "pending" | "approved" | "denied",
 *     createdAt, expiresAt }
 * Decisions are single-use: the record is deleted the moment it is read.
 */

const APPROVAL_STORE_KEY = Symbol.for("pi:workspace-approvals");

type ApprovalRecord = {
  opId: string;
  kind: string;
  ws: string;
  detail: string;
  status: "pending" | "approved" | "denied";
  createdAt: number;
  expiresAt: number;
};

function approvalStore(): Map<string, ApprovalRecord> | null {
  const existing = (globalThis as Record<symbol, unknown>)[APPROVAL_STORE_KEY];
  return existing instanceof Map ? (existing as Map<string, ApprovalRecord>) : null;
}

const OP_ID_RE = /^[0-9a-f]{12}$/;

export async function POST(req: Request) {
  let body: { opId?: unknown; decision?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const opId = typeof body.opId === "string" ? body.opId : "";
  const decision = body.decision;
  if (!OP_ID_RE.test(opId)) {
    return NextResponse.json({ error: "opId must be a 12-hex id." }, { status: 400 });
  }
  if (decision !== "approve" && decision !== "deny") {
    return NextResponse.json({ error: 'decision must be "approve" or "deny".' }, { status: 400 });
  }

  const store = approvalStore();
  if (!store) {
    // No agent session with the extension loaded is running in this process.
    return NextResponse.json({ ok: false, reason: "No pending approvals in this server." }, { status: 404 });
  }
  const record = store.get(opId);
  if (!record) {
    return NextResponse.json({ ok: false, reason: "No pending approval with that opId." }, { status: 404 });
  }
  if (record.status !== "pending") {
    return NextResponse.json({ ok: false, reason: "That approval was already used." }, { status: 409 });
  }
  if (Date.now() >= record.expiresAt) {
    store.delete(opId);
    return NextResponse.json({ ok: false, reason: "That approval expired." }, { status: 410 });
  }
  record.status = decision === "approve" ? "approved" : "denied";
  return NextResponse.json({ ok: true });
}
