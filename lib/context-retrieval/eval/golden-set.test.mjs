import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Phase 0's acceptance is about the repository, not about runtime behaviour:
// every annotated path must exist, the set must be big enough to measure
// Recall@5 on, and no distractor may double as a key file.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const goldenSetPath = path.join(here, "golden-set.json");

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./golden-set.ts");
}

function readGoldenSet() {
  return JSON.parse(fs.readFileSync(goldenSetPath, "utf8"));
}

function exists(relativePath) {
  return fs.existsSync(path.join(repoRoot, ...relativePath.split("/")));
}

test("the golden set passes its own schema", async (t) => {
  t.diagnostic("validating lib/context-retrieval/eval/golden-set.json");
  const { parseGoldenSet } = await loadSubject();
  const validation = parseGoldenSet(readGoldenSet());
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.ok, true);
});

test("the golden set is large enough to measure Recall@5", async (t) => {
  const { parseGoldenSet, GOLDEN_TASK_KINDS } = await loadSubject();
  const { set } = parseGoldenSet(readGoldenSet());
  // The plan asked for 30–50 tasks. The set is now 90: at 50 tasks one task is
  // two points and the 95% interval spans ±13, which cannot resolve the 80% gate
  // from 66% — `n ≈ 90` is what the binomial calculation requires. The upper bound
  // is the hand-review budget, not a statistical one.
  assert.ok(set.tasks.length >= 90, `expected at least 90 tasks, found ${set.tasks.length}`);
  assert.ok(set.tasks.length <= 120, `expected at most 120 tasks, found ${set.tasks.length}`);

  const counts = new Map(GOLDEN_TASK_KINDS.map((kind) => [kind, 0]));
  for (const task of set.tasks) counts.set(task.kind, counts.get(task.kind) + 1);
  t.diagnostic([...counts].map(([kind, count]) => `${kind}=${count}`).join(" "));
  for (const kind of GOLDEN_TASK_KINDS) {
    assert.ok(counts.get(kind) >= 4, `expected at least 4 ${kind} tasks, found ${counts.get(kind)}`);
  }
});

test("every annotated file in the golden set exists in this checkout", async () => {
  const { parseGoldenSet } = await loadSubject();
  const { set } = parseGoldenSet(readGoldenSet());
  const missing = [];
  for (const task of set.tasks) {
    for (const file of [...task.keyFiles, ...task.relatedTests, ...task.distractors, ...task.supportingFiles]) {
      if (!exists(file)) missing.push(`${task.id}: ${file}`);
    }
  }
  assert.deepEqual(missing, [], `annotations pointing at files that moved or vanished:\n${missing.join("\n")}`);
});

test("every task names one or two key files a correct answer must open", async () => {
  const { parseGoldenSet } = await loadSubject();
  const { set } = parseGoldenSet(readGoldenSet());
  // Hit@5 is the plan's metric ("do the top five contain a key file"). More key
  // files per task would silently turn it into a harder average-recall score.
  for (const task of set.tasks) {
    assert.ok(task.keyFiles.length >= 1 && task.keyFiles.length <= 2, `${task.id}: ${task.keyFiles.length} key files`);
  }
});

test("every task has a prompt that names the symptom, not the answer", async () => {
  const { parseGoldenSet } = await loadSubject();
  const { set } = parseGoldenSet(readGoldenSet());
  for (const task of set.tasks) {
    for (const keyFile of task.keyFiles) {
      const base = path.basename(keyFile);
      // A prompt that lists its own answer files measures nothing.
      assert.ok(!task.prompt.includes(keyFile), `${task.id}: prompt contains the annotated path ${keyFile}`);
      assert.ok(!task.prompt.includes(base), `${task.id}: prompt names the annotated file ${base}`);
    }
  }
});

test("distractors never double as key files", async () => {
  const { parseGoldenSet } = await loadSubject();
  const { set } = parseGoldenSet(readGoldenSet());
  for (const task of set.tasks) {
    const keys = new Set(task.keyFiles);
    for (const distractor of task.distractors) {
      assert.ok(!keys.has(distractor), `${task.id}: ${distractor} is both key file and distractor`);
    }
  }
});

// ---------------------------------------------------------------------------
// Schema and scoring units
// ---------------------------------------------------------------------------

const validTask = {
  id: "sample-task",
  kind: "bug-fix",
  prompt: "Something is visibly wrong and the user wants it fixed.",
  keyFiles: ["lib/file-access.ts"],
  relatedTests: ["lib/file-access.test.mjs"],
  distractors: ["lib/paths.ts"],
};

function setWith(tasks) {
  return { version: 1, repository: "test", purpose: "test", tasks };
}

test("parseGoldenSet refuses traversal, duplicates and unknown kinds", async () => {
  const { parseGoldenSet } = await loadSubject();
  const validation = parseGoldenSet(setWith([
    { ...validTask, id: "Bad Id", kind: "refactor" },
    { ...validTask, id: "dup" },
    { ...validTask, id: "dup" },
    { ...validTask, id: "traversal", keyFiles: ["../etc/passwd"], distractors: [] },
    { ...validTask, id: "absolute", keyFiles: ["/etc/passwd"], distractors: [] },
    { ...validTask, id: "overlap", distractors: ["lib/file-access.ts"] },
    { ...validTask, id: "empty-keys", keyFiles: [], distractors: [] },
  ]));
  assert.equal(validation.ok, false);
  const joined = validation.errors.join("\n");
  assert.match(joined, /id: must match/);
  assert.match(joined, /kind: must be one of/);
  assert.match(joined, /duplicate id/);
  assert.match(joined, /repository-relative path/);
  assert.match(joined, /is also a key file/);
  assert.match(joined, /at least one key file/);
});

test("parseGoldenSet accepts a minimal valid set", async () => {
  const { parseGoldenSet } = await loadSubject();
  const validation = parseGoldenSet(setWith([validTask]));
  assert.equal(validation.ok, true, validation.errors.join("\n"));
  assert.equal(validation.set.tasks[0].id, "sample-task");
  assert.deepEqual(validation.set.tasks[0].relatedTests, ["lib/file-access.test.mjs"]);
});

test("recallAtK counts how much of a task's key files the top-k reached", async () => {
  const { recallAtK } = await loadSubject();
  const keyFiles = ["lib/a.ts", "lib/b.ts", "lib/c.ts"];
  assert.equal(recallAtK(["lib/a.ts", "lib/b.ts", "lib/c.ts"], keyFiles, 5), 1);
  assert.equal(recallAtK(["lib/x.ts", "lib/y.ts", "lib/z.ts"], keyFiles, 5), 0);
  assert.equal(recallAtK(["lib/a.ts", "lib/x.ts", "lib/b.ts", "lib/c.ts"], keyFiles, 2), 1 / 3);
  assert.equal(recallAtK(["lib/a.ts"], keyFiles, 1), 1 / 3);
  assert.equal(recallAtK(["lib/a.ts", "lib/b.ts", "lib/c.ts"], keyFiles, 0), 0);
});

test("hitAtK is the plan's boolean metric: did the top-k contain a key file", async () => {
  const { hitAtK, meanHitAtK } = await loadSubject();
  const keyFiles = ["lib/a.ts", "lib/b.ts"];
  assert.equal(hitAtK(["lib/x.ts", "lib/a.ts"], keyFiles, 5), 1, "one key file is enough");
  assert.equal(hitAtK(["lib/x.ts", "lib/y.ts"], keyFiles, 5), 0);
  assert.equal(hitAtK(["lib/x.ts", "lib/y.ts", "lib/a.ts"], keyFiles, 2), 0, "position matters");
  assert.equal(hitAtK([], keyFiles, 5), 0);
  assert.equal(hitAtK(["lib/a.ts"], [], 5), 1, "a task with no key files cannot fail");
  assert.equal(meanHitAtK([
    { rankedPaths: ["lib/a.ts"], keyFiles },
    { rankedPaths: ["lib/x.ts"], keyFiles },
  ], 5), 0.5);
  assert.equal(meanHitAtK([], 5), 0);
});

test("recallAtK normalises separators, prefixes and trailing slashes", async () => {
  const { recallAtK, normalizeCandidatePath } = await loadSubject();
  assert.equal(normalizeCandidatePath("./lib\\file-access.ts"), "lib/file-access.ts");
  assert.equal(normalizeCandidatePath("lib/file-access.ts/"), "lib/file-access.ts");
  assert.equal(recallAtK([".\\lib\\file-access.ts"], ["lib/file-access.ts"], 5), 1);
  assert.equal(recallAtK(["/lib/file-access.ts"], ["lib/file-access.ts"], 5), 1);
});

test("meanRecallAtK and the launch gate", async () => {
  const { meanRecallAtK, meetsRecallGate } = await loadSubject();
  const runs = [
    { rankedPaths: ["a", "b", "c", "d", "e", "f"], keyFiles: ["a", "b"] },
    { rankedPaths: ["x", "y"], keyFiles: ["a"] },
  ];
  assert.equal(meanRecallAtK(runs, 5), 0.5);
  assert.equal(meanRecallAtK([], 5), 0);
  assert.equal(meetsRecallGate(0.8), true);
  assert.equal(meetsRecallGate(0.79), false);
});
