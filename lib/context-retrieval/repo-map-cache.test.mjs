import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./repo-map-cache.ts");
}

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-repo-map-")));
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
  write(root, "components/panel.ts", [
    'import { renderThing } from "../lib/engine-core";',
    "export function Panel() { return renderThing(); }",
  ].join("\n"));
  write(root, "lib/engine-core.ts", "export function renderThing() {\n  return 1;\n}\n");
  write(root, "lib/unrelated.ts", "export function nothing() {\n  return 2;\n}\n");
  execFileSync("git", ["-C", root, "-c", "user.email=t@e.com", "-c", "user.name=t", "add", "-A"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "-c", "user.email=t@e.com", "-c", "user.name=t", "commit", "-q", "-m", "init"], { stdio: "ignore" });
  return root;
}

test("a warm pass extracts symbols and persists them", async (t) => {
  const { warmRepoMap, repoMapPathFor, readRepoMapCache } = await loadSubject();
  const root = gitRepo(t);
  const cachePath = path.join(tempDir(t), "map.json");
  const files = ["components/panel.ts", "lib/engine-core.ts", "lib/unrelated.ts"];

  const first = await warmRepoMap({ cwd: root, files, cachePath, maxScanFiles: 10, deadlineMs: 2000 });
  assert.equal(first.scanned, 3);
  assert.equal(first.complete, true);

  const cache = readRepoMapCache(cachePath);
  assert.ok(cache.files["lib/engine-core.ts"].defines.includes("renderThing"));
  assert.ok(cache.files["components/panel.ts"].references.includes("renderThing"));
  assert.equal(repoMapPathFor(root).endsWith(".json"), true);
});

test("a second pass re-reads nothing once the checkout is unchanged", async (t) => {
  const { warmRepoMap } = await loadSubject();
  const root = gitRepo(t);
  const cachePath = path.join(tempDir(t), "map.json");
  const files = ["components/panel.ts", "lib/engine-core.ts", "lib/unrelated.ts"];

  await warmRepoMap({ cwd: root, files, cachePath, maxScanFiles: 10, deadlineMs: 2000 });
  const second = await warmRepoMap({ cwd: root, files, cachePath, maxScanFiles: 10, deadlineMs: 2000 });
  assert.equal(second.scanned, 0, "nothing stale, nothing read");
  assert.equal(second.complete, true);
});

test("the scores point from a seeded file at the module it uses", async (t) => {
  const { warmRepoMap, repoMapScores } = await loadSubject();
  const root = gitRepo(t);
  const cachePath = path.join(tempDir(t), "map.json");
  const files = ["components/panel.ts", "lib/engine-core.ts", "lib/unrelated.ts"];
  await warmRepoMap({ cwd: root, files, cachePath, maxScanFiles: 10, deadlineMs: 2000 });

  const scores = repoMapScores({
    cwd: root,
    cachePath,
    walk: false,
    seeds: new Map([["components/panel.ts", 100]]),
  });
  assert.ok((scores.get("lib/engine-core.ts") ?? 0) > 0, JSON.stringify([...scores]));
  assert.equal(scores.get("lib/engine-core.ts"), 1, "the direct reference is the top score");
  assert.equal(scores.get("components/panel.ts"), undefined, "a seed is not its own candidate");
});

test("an empty or missing cache is a miss, not an error", async (t) => {
  const { warmRepoMap, repoMapScores } = await loadSubject();
  const root = gitRepo(t);
  const cachePath = path.join(tempDir(t), "missing.json");
  assert.deepEqual(repoMapScores({ cwd: root, cachePath, seeds: new Map([["components/panel.ts", 1]]) }), new Map());

  const files = ["components/panel.ts", "lib/engine-core.ts"];
  await warmRepoMap({ cwd: root, files, cachePath, maxScanFiles: 10, deadlineMs: 1000 });
  const scores = repoMapScores({ cwd: root, cachePath, seeds: new Map([["components/panel.ts", 1]]) });
  assert.ok(scores.size > 0);
});

test("the full walk ranks the neighbourhood too", async (t) => {
  const { warmRepoMap, repoMapScores } = await loadSubject();
  const root = gitRepo(t);
  const cachePath = path.join(tempDir(t), "map.json");
  const files = ["components/panel.ts", "lib/engine-core.ts", "lib/unrelated.ts"];
  await warmRepoMap({ cwd: root, files, cachePath, maxScanFiles: 10, deadlineMs: 2000 });
  const scores = repoMapScores({ cwd: root, cachePath, walk: true, seeds: new Map([["components/panel.ts", 100]]) });
  assert.ok((scores.get("lib/engine-core.ts") ?? 0) > 0);
});
