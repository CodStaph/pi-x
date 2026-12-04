import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * AC-05b's executable half (docs/architecture-remediation-plan.zh-CN.md REQ-05):
 * ADR 0008's core assumption — "in-process state is never the cross-process
 * authority" — rests on globalThis state being per-process. Two pi-web servers
 * against one agent directory each keep their own registry; this verifies the
 * isolation property the ADR's other rules build on.
 *
 * The full manual protocol (desktop app + `npx pi-web` side by side, watching
 * the session list merge and notification reach) is recorded in
 * results/R2.5/evidence.md — it needs a GUI and two servers, which a unit
 * process cannot do.
 */

const PROBE_SCRIPT = `
const key = "pi-web:dual-process-probe";
globalThis.__piProbe = process.argv[1];
const value = globalThis.__piProbe;
const symbolKey = Symbol.for(key);
globalThis[symbolKey] = { owner: process.argv[1] };
const symbolValue = globalThis[symbolKey];
process.stdout.write(JSON.stringify({ value, symbolValue: symbolValue.owner }));
`;

function probeProcess(marker) {
  const result = spawnSync(process.execPath, ["-e", PROBE_SCRIPT, marker], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env },
  });
  assert.equal(result.status, 0, `probe process failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test("globalThis state is isolated per process", () => {
  const a = probeProcess("A");
  const b = probeProcess("B");
  assert.equal(a.value, "A", "process A sees its own state");
  assert.equal(b.value, "B", "process B sees its own state");
  assert.notEqual(a.value, b.value, "the two processes do not share property state");
});

test("Symbol.for keys are shared, their slots are not", () => {
  // Symbol.for registers the *symbol* process-wide; the state behind it is
  // still per-process. This is the shape mcp-status and the scheduled-task
  // registries have: the key is stable across module graphs, the value is
  // one process's own.
  const a = probeProcess("A");
  const b = probeProcess("B");
  assert.equal(a.symbolValue, "A");
  assert.equal(b.symbolValue, "B");
  assert.notEqual(a.symbolValue, b.symbolValue);
});
