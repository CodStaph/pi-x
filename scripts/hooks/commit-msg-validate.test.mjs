// AC-10a: commit-msg hook blocks non-compliant commits.
// REQ-10: the commit-msg validation rules — track formats and trailers of
// docs/architecture-remediation-plan.zh-CN.md §5. The hook entry script is
// the thin wrapper; the rules live here and are tested.

import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { validateCommitMessage, validateStagedRootFiles } = await jiti.import("./commit-msg-validate.mjs");

const codeCommit = `R2.1 refactor(lib): extract AgentSessionWrapper to lib/session/wrapper.ts

Task-Id: R2.1
Spec-Ref: docs/architecture-remediation-plan.zh-CN.md §3.1`;

test("a code track commit passes (Task-Id + Spec-Ref, one commit one task)", () => {
  const result = validateCommitMessage(codeCommit);
  assert.equal(result.track, "code");
  assert.deepEqual(result.problems, []);
});

test("a docs track commit passes (Spec-Id only, no Task-Id)", () => {
  const result = validateCommitMessage(`R2.9 docs(docs): record the scan-layer data flow

Spec-Id: docs/architecture-remediation-plan.zh-CN.md §3.6`);
  assert.equal(result.track, "docs");
  assert.deepEqual(result.problems, []);
});

test("an exempt track commit passes with a no-behavior-change declaration", () => {
  const result = validateCommitMessage(`R2.6 chore(lib): remove dead session-scan module

no behavior change: the module had zero production callers`);
  assert.equal(result.track, "exempt");
  assert.deepEqual(result.problems, []);
});

test("a system commit (merge) passes — generated, not authored", () => {
  for (const firstLine of ["Merge pull request #42", "Revert \"R2.1 refactor(lib): x\""]) {
    assert.deepEqual(validateCommitMessage(`${firstLine}\n\nTask-Id: whatever\nSpec-Ref: whatever`), { track: "system", problems: [] });
  }
});

test("AC-10a: a code commit without Task-Id is rejected", () => {
  const result = validateCommitMessage(`R2.1 refactor(lib): extract AgentSessionWrapper

Spec-Ref: docs/architecture-remediation-plan.zh-CN.md §3.1`);
  assert.equal(result.track, "code");
  assert.ok(result.problems.length > 0, "must be blocked");
  assert.match(result.problems.join("\n"), /Task-Id/);
});

test("a code commit whose Task-Id does not match the first line is rejected (one commit one task)", () => {
  const result = validateCommitMessage(`R2.1 refactor(lib): extract AgentSessionWrapper

Task-Id: R2.2
Spec-Ref: docs/architecture-remediation-plan.zh-CN.md §3.1`);
  assert.ok(result.problems.some((problem) => problem.includes("does not match")));
});

test("a Task-Id that is not an R-major.minor id is rejected", () => {
  const result = validateCommitMessage(`R2.1 refactor(lib): extract wrapper

Task-Id: REQ-01
Spec-Ref: docs/architecture-remediation-plan.zh-CN.md §3.1`);
  assert.ok(result.problems.some((problem) => problem.includes("not an R-major.minor")));
});

test("a docs commit that carries Task-Id is rejected (track mixing)", () => {
  const result = validateCommitMessage(`R2.9 docs(docs): record the data flow

Task-Id: R2.9
Spec-Id: docs/architecture-remediation-plan.zh-CN.md §3.6`);
  assert.ok(result.problems.length > 0);
});

test("a commit with no trailer and no declaration is rejected (exempt needs its declaration)", () => {
  const result = validateCommitMessage(`R2.6 chore(lib): remove dead session-scan module

Some cleanup.`);
  assert.equal(result.track, "exempt");
  assert.ok(result.problems.some((problem) => problem.includes("no-behavior-change declaration")));
});

test("a first line that does not match the track format is rejected", () => {
  const result = validateCommitMessage(`refactor: extract the wrapper

Task-Id: R2.1
Spec-Ref: docs/architecture-remediation-plan.zh-CN.md §3.1`);
  assert.ok(result.problems.some((problem) => problem.includes("does not match the track format")));
});

test("a Chinese no-behavior-change declaration satisfies the exempt track", () => {
  const result = validateCommitMessage(`R2.6 chore(lib): tidy imports

无行为变更`);
  assert.deepEqual(result.problems, []);
});

test("REQ-09: staged root files inside the allowlist pass", () => {
  assert.deepEqual(
    validateStagedRootFiles(["package.json", ".gitignore", "README.md"]),
    [],
  );
});

test("REQ-09: a staged root file outside the allowlist is rejected", () => {
  const problems = validateStagedRootFiles(["scan.tmp"]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /root file "scan\.tmp" is not in the root allowlist/);
  assert.match(problems[0], /ALLOWED_ROOT_FILES/);
});

test("REQ-09: a root bundle and an empty list are handled", () => {
  assert.equal(validateStagedRootFiles(["cb-sidebar.js"]).length, 1);
  assert.deepEqual(validateStagedRootFiles([]), []);
});
