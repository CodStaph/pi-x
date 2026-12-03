import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./mode-options.ts");
}

test("the three modes are the only legal values", async () => {
  const { RETRIEVAL_MODES } = await loadSubject();
  assert.deepEqual([...RETRIEVAL_MODES], ["off", "shadow", "on"]);
});

test("anything else parses to null, so the switch falls back to off", async () => {
  const { parseRetrievalMode } = await loadSubject();
  assert.equal(parseRetrievalMode("on"), "on");
  assert.equal(parseRetrievalMode("shadow"), "shadow");
  for (const bad of ["", "ON", "enabled", null, undefined, 1, {}]) {
    assert.equal(parseRetrievalMode(bad), null, JSON.stringify(bad));
  }
});

test("saving a mode never sends the auxiliary settings", async () => {
  const { retrievalModeBody } = await loadSubject();
  assert.deepEqual(retrievalModeBody("shadow"), { mode: "shadow" });
  assert.deepEqual(Object.keys(retrievalModeBody("on")), ["mode"]);
});
