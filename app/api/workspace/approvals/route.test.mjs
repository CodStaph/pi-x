import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route");

const APPROVAL_KEY = Symbol.for("pi:workspace-approvals");

function seedApproval(overrides = {}) {
  const record = {
    opId: "abcdef123456",
    kind: "rollback-hard",
    ws: "ws1",
    detail: "hard rollback — test",
    status: "pending",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
  globalThis[APPROVAL_KEY] = new Map([[record.opId, record]]);
  return record;
}

function post(body) {
  return POST(new Request("http://localhost/api/workspace/approvals", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

test("an approve decision marks the record and consumes it", async () => {
  seedApproval();
  const res = await post({ opId: "abcdef123456", decision: "approve" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  const store = globalThis[APPROVAL_KEY];
  assert.equal(store.get("abcdef123456").status, "approved");
});

test("a second decision for the same opId is refused", async () => {
  seedApproval();
  await post({ opId: "abcdef123456", decision: "approve" });
  const res = await post({ opId: "abcdef123456", decision: "deny" });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).ok, false);
});

test("a deny decision marks the record", async () => {
  seedApproval();
  const res = await post({ opId: "abcdef123456", decision: "deny" });
  assert.equal(res.status, 200);
  assert.equal(globalThis[APPROVAL_KEY].get("abcdef123456").status, "denied");
});

test("an expired approval is dropped", async () => {
  seedApproval({ expiresAt: Date.now() - 1000 });
  const res = await post({ opId: "abcdef123456", decision: "approve" });
  assert.equal(res.status, 410);
  assert.equal(globalThis[APPROVAL_KEY].has("abcdef123456"), false, "the stale record was deleted");
});

test("an unknown opId is a 404", async () => {
  seedApproval();
  const res = await post({ opId: "000000000000", decision: "approve" });
  assert.equal(res.status, 404);
});

test("a missing store (no extension session running) is a 404", async () => {
  delete globalThis[APPROVAL_KEY];
  const res = await post({ opId: "abcdef123456", decision: "approve" });
  assert.equal(res.status, 404);
});

test("an invalid opId is a 400", async () => {
  seedApproval();
  const res = await post({ opId: "not-hex", decision: "approve" });
  assert.equal(res.status, 400);
});

test("an invalid decision is a 400", async () => {
  seedApproval();
  const res = await post({ opId: "abcdef123456", decision: "maybe" });
  assert.equal(res.status, 400);
});

test("invalid JSON is a 400", async () => {
  const res = await POST(new Request("http://localhost/api/workspace/approvals", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  }));
  assert.equal(res.status, 400);
});
