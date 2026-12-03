import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./shadow.ts");
}

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-shadow-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, relativePath, content) {
  const target = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function gitRepo(t) {
  const root = tempDir(t);
  execFileSync("git", ["-C", root, "init", "-q"], { stdio: "ignore" });
  write(root, "lib/widgit.ts", "export function widgitHost() {\n  return 1;\n}\n");
  write(root, "lib/other.ts", "export const other = 1;\n");
  write(root, "docs/agents/widgits.md", "# Widgits\n\n## Widgit host (`lib/widgit.ts`)\n\nThe host is created by `widgitHost`.\n");
  execFileSync("git", ["-C", root, "-c", "user.email=t@e.com", "-c", "user.name=t", "add", "-A"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "-c", "user.email=t@e.com", "-c", "user.name=t", "commit", "-q", "-m", "init"], { stdio: "ignore" });
  return root;
}

function settingsWith(mode, provider = "local") {
  return {
    mode,
    auxiliary: {
      provider,
      endpoint: "http://127.0.0.1:11434/v1",
      model: "tiny",
      timeoutMs: 500,
      allowRemote: false,
    },
  };
}

test("shadow mode logs the comparison and injects nothing", async (t) => {
  const { runShadowRetrieval } = await loadSubject();
  const root = gitRepo(t);
  const logPath = path.join(tempDir(t), "shadow.jsonl");

  const calls = [];
  const ranker = async (input) => {
    calls.push(input);
    return { ok: true, ids: input.candidates.map((c) => c.id).reverse(), durationMs: 12 };
  };

  const { record } = await runShadowRetrieval({
    cwd: root,
    prompt: "Where is the widgit host created?",
    settings: settingsWith("shadow"),
    ranker,
    logPath,
    now: () => new Date("2026-05-01T00:00:00.000Z"),
  });

  assert.equal(calls.length, 1, "the auxiliary model is consulted");
  assert.ok(!JSON.stringify(calls[0].candidates).includes("export function"), "no file content is sent");
  assert.equal(record.mode, "shadow");
  assert.equal(record.provider, "local");
  assert.equal(record.at, "2026-05-01T00:00:00.000Z");
  assert.ok(record.deterministicTop.length > 0);
  assert.ok(record.auxiliaryTop.length > 0);

  const logged = JSON.parse(fs.readFileSync(logPath, "utf8").trim());
  assert.equal(logged.mode, "shadow");
  assert.ok(!("prompt" in logged), "the prompt is never logged");
  assert.ok(!JSON.stringify(logged).includes("Where is the widgit host"), "no prompt text in the log");
  assert.ok(!JSON.stringify(logged).includes("export function"), "no code in the log");
});

test("off mode does not call the model and still logs", async (t) => {
  const { runShadowRetrieval, summarizeShadowRecords } = await loadSubject();
  const root = gitRepo(t);
  const logPath = path.join(tempDir(t), "shadow.jsonl");

  let called = 0;
  const ranker = async () => {
    called += 1;
    return { ok: true, ids: ["c1"], durationMs: 1 };
  };
  const { record } = await runShadowRetrieval({
    cwd: root,
    prompt: "Where is the widgit host?",
    settings: settingsWith("off"),
    ranker,
    logPath,
  });
  assert.equal(called, 0, "off means off");
  assert.equal(record.auxiliary.ok, false);
  assert.deepEqual(record.auxiliaryTop, []);
  assert.equal(summarizeShadowRecords([record]).answered, 0);
});

test("a disabled provider is not called even in shadow mode", async (t) => {
  const { runShadowRetrieval } = await loadSubject();
  const root = gitRepo(t);
  let called = 0;
  const ranker = async () => {
    called += 1;
    return { ok: true, ids: ["c1"], durationMs: 1 };
  };
  const { record } = await runShadowRetrieval({
    cwd: root,
    prompt: "Where is the widgit host?",
    settings: settingsWith("shadow", "none"),
    ranker,
    logPath: path.join(tempDir(t), "shadow.jsonl"),
  });
  assert.equal(called, 0);
  assert.equal(record.auxiliary.ok, false);
});

test("a failing model is recorded with a code, never with its text", async (t) => {
  const { runShadowRetrieval, summarizeShadowRecords } = await loadSubject();
  const root = gitRepo(t);
  const logPath = path.join(tempDir(t), "shadow.jsonl");
  const ranker = async () => ({ ok: false, ids: [], reason: "timeout", durationMs: 500 });

  const { record } = await runShadowRetrieval({
    cwd: root,
    prompt: "Where is the widgit host?",
    settings: settingsWith("shadow"),
    ranker,
    logPath,
  });
  assert.equal(record.auxiliary.reason, "timeout");
  assert.deepEqual(record.auxiliaryTop, []);
  assert.equal(record.agreementAt5, 0);
  const summary = summarizeShadowRecords([record, record]);
  assert.deepEqual(summary.modelFailures, { timeout: 2 });
  assert.equal(summary.records, 2);
});

test("the log rotates instead of growing without bound", async (t) => {
  const { appendShadowLog, SHADOW_LOG_FILENAME } = await loadSubject();
  const dir = tempDir(t);
  const logPath = path.join(dir, SHADOW_LOG_FILENAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(logPath, "x".repeat(2 * 1024 * 1024 + 1));

  appendShadowLog({
    at: "2026-05-01T00:00:00.000Z",
    cwd: "/tmp/project",
    mode: "shadow",
    provider: "local",
    candidatesShown: 0,
    deterministicTop: [],
    auxiliaryTop: [],
    agreementAt5: 0,
    auxiliary: { ok: false, durationMs: 0, reason: "disabled", candidateCount: 0 },
    retrieval: { durationMs: 1, timedOut: false, injectedChars: 0, snippets: 0 },
  }, logPath);

  assert.ok(fs.existsSync(`${logPath}.1`), "the oversized file is rotated aside");
  assert.equal(fs.readFileSync(logPath, "utf8").trim().split("\n").length, 1);
});

test("summarizeShadowRecords reports the comparison numbers", async () => {
  const { summarizeShadowRecords } = await loadSubject();
  const base = {
    at: "2026-05-01T00:00:00.000Z",
    cwd: "/p",
    mode: "shadow",
    provider: "local",
    candidatesShown: 5,
    deterministicTop: ["a", "b"],
    auxiliaryTop: ["b", "a"],
    agreementAt5: 1,
    auxiliary: { ok: true, durationMs: 20, candidateCount: 5 },
    retrieval: { durationMs: 700, timedOut: false, injectedChars: 100, snippets: 2 },
  };
  const summary = summarizeShadowRecords([
    base,
    { ...base, agreementAt5: 0.4, auxiliary: { ok: true, durationMs: 40, candidateCount: 5 } },
    { ...base, retrieval: { durationMs: 800, timedOut: true, injectedChars: 0, snippets: 0 }, auxiliary: { ok: false, durationMs: 0, reason: "http", candidateCount: 5 } },
  ]);
  assert.equal(summary.records, 3);
  assert.equal(summary.answered, 2);
  assert.equal(summary.meanAgreementAt5, 0.7);
  assert.equal(summary.meanAuxiliaryMs, 30);
  assert.equal(summary.timedOut, 1);
  assert.equal(summary.emptySnippets, 1);
  assert.deepEqual(summary.modelFailures, { http: 1 });
});

test("excerpts are opt-in and come from the safe read layer", async (t) => {
  const { attachCandidateExcerpts } = await loadSubject();
  const root = gitRepo(t);
  const candidates = [
    { id: "c1", path: "lib/widgit.ts", reasons: "path-keyword" },
    { id: "c2", path: "lib/secret-missing.ts", reasons: "path-keyword" },
  ];
  const withExcerpts = await attachCandidateExcerpts({ cwd: root, candidates, maxCandidates: 2, excerptChars: 120 });
  assert.match(withExcerpts[0].excerpt ?? "", /widgitHost/);
  assert.equal(withExcerpts[1].excerpt, undefined, "a file that cannot be read gets no excerpt");
  assert.deepEqual(
    withExcerpts.map((candidate) => candidate.id),
    ["c1", "c2"],
    "the id order is untouched, so the model's answer still names the same candidates",
  );
});
