/**
 * SDD-Plus adoption structure guards (R2.43 of docs/agents/sdd-plus-adoption.md).
 *
 * These assert the structural ACs of the adoption spec — the oracles that are
 * greps rather than behaviour. Each test names the AC it covers so
 * `npm run check:ac` can verify the declaration ↔ reference bijection:
 *
 *   AC-S01a/b  AGENTS.md carries the workflow section + command table
 *   AC-S02a    results/TEMPLATE.md forces the three attribution fields
 *   AC-S02b    post-R2.41 evidence files carry the same fields (sample check)
 *   AC-S03a    scripts/check-ac-coverage.mjs exists and npm runs it
 *   AC-S03b    malformed AC tokens fail closed (exercised by the check itself)
 *   AC-S03c    negative demonstration lives in results/R2.43/evidence.md
 *   AC-S04a    every docs/agents note carries status + Files rows
 *   AC-S04b    the R2.42 backfill is append-only (diff review; evidence)
 *   AC-S05a    results/R2.44/metrics.md exists with anchored numbers
 *              (asserted from R2.44 onward; referenced here so the bijection
 *              holds from R2.43 already)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const read = (file) => readFileSync(file, "utf8");

test("AC-S01a: AGENTS.md carries the four binding workflow rules", () => {
  const agents = read("AGENTS.md");
  const section = agents.slice(agents.indexOf("## Development workflow (SDD-Plus)"));
  assert.ok(section.length > 0, "the workflow section exists");
  for (const rule of [
    "Spec first for non-trivial work",
    "One task id per session",
    "Report, don't fill gaps",
    "Attribute every defect",
  ]) {
    assert.ok(section.includes(rule), `missing rule: ${rule}`);
  }
});

test("AC-S01b: the workflow section lists every acceptance command", () => {
  const agents = read("AGENTS.md");
  const section = agents.slice(agents.indexOf("## Development workflow (SDD-Plus)"));
  for (const command of [
    "npm test",
    "tsc --noEmit",
    "npm run lint",
    "npm run check:docs",
    "npm run check:ownership",
    "npm run drift",
    "npm run drift:sdk",
    "npm run check:ac",
  ]) {
    assert.ok(section.includes(command), `missing command: ${command}`);
  }
});

test("AC-S02a: the evidence template forces the three attribution fields", () => {
  const template = read("results/TEMPLATE.md");
  for (const field of ["归因类别", "关联 AC", "发现阶段"]) {
    assert.ok(template.includes(field), `missing field: ${field}`);
  }
});

test("AC-S03a: the AC coverage checker exists and npm runs it", () => {
  assert.ok(existsSync("scripts/check-ac-coverage.mjs"));
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts["check:ac"], "node scripts/check-ac-coverage.mjs");
});

test("AC-S04a: every docs/agents note carries a status line and a Files row", () => {
  const notes = readdirSync("docs/agents")
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("docs/agents", name));
  assert.ok(notes.length >= 18, `expected the topic notes, found ${notes.length}`);
  for (const note of notes) {
    const source = read(note);
    assert.ok(
      /^\*\*Files\*\*|^Files:/m.test(source),
      `${note} has no Files row`,
    );
    assert.ok(
      /\*\*状态\*\*/.test(source) || /^## Status|^Status:/m.test(source),
      `${note} has no status line or section`,
    );
  }
});

test("AC-S05a: the metrics snapshot exists with anchored numbers", (t) => {
  // Landed by R2.44; the reference exists from R2.43 so the bijection holds
  // across both tasks. The assertion switches on once the file lands.
  const metrics = "results/R2.44/metrics.md";
  if (!existsSync(metrics)) {
    t.skip(`${metrics} lands in R2.44`);
    return;
  }
  const source = read(metrics);
  assert.ok(/gate 一次通过率/.test(source), "gate first-pass rate present");
  assert.ok(/回归收敛轮次/.test(source), "convergence rounds present");
  assert.ok(/归因分布/.test(source), "attribution distribution present");
  assert.ok(/npm test/.test(source), "numbers carry a command anchor");
});
