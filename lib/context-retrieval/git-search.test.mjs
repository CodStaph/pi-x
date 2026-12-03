import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./git-search.ts");
}

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-git-search-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, relativePath, content) {
  const target = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function gitInit(root) {
  execFileSync("git", ["-C", root, "init", "-q"], { stdio: "ignore" });
  execFileSync(
    "git",
    ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"],
    { stdio: "ignore" },
  );
  execFileSync(
    "git",
    ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init"],
    { stdio: "ignore" },
  );
}

test("finds content hits with their line numbers and the terms that matched", async (t) => {
  const { searchWorkspace } = await loadSubject();
  const root = tempDir(t);
  write(root, "lib/a.ts", "const alpha = 1;\nconst beta = alpha + 1;\n");
  write(root, "lib/b.ts", "// beta only\n");
  gitInit(root);

  const search = await searchWorkspace(root, ["alpha", "beta"], 5_000);
  assert.equal(search.available, true);
  assert.equal(search.timedOut, false);
  const hits = search.hits.map((hit) => `${hit.relativePath}:${hit.line}`);
  assert.ok(hits.includes("lib/a.ts:1"), hits.join(","));
  assert.ok(hits.includes("lib/a.ts:2"));
  assert.ok(hits.includes("lib/b.ts:1"));
  const betaHit = search.hits.find((hit) => hit.relativePath === "lib/b.ts");
  assert.deepEqual(betaHit.terms, ["beta"]);
});

test("searches untracked files but skips binary ones", async (t) => {
  const { searchWorkspace } = await loadSubject();
  const root = tempDir(t);
  write(root, "tracked.ts", "needle\n");
  gitInit(root);
  write(root, "untracked.ts", "needle\n");
  fs.writeFileSync(path.join(root, "blob.ts"), Buffer.from([0x6e, 0x65, 0x00, 0x65]));

  const search = await searchWorkspace(root, ["needle"], 5_000);
  const paths = search.hits.map((hit) => hit.relativePath);
  assert.ok(paths.includes("tracked.ts"));
  assert.ok(paths.includes("untracked.ts"));
  assert.ok(!paths.includes("blob.ts"), "a binary file is never searched");
});

test("reports working-tree changes relative to the searched directory", async (t) => {
  const { searchWorkspace } = await loadSubject();
  const root = tempDir(t);
  write(root, "src/changed.ts", "one\n");
  write(root, "src/unchanged.ts", "two\n");
  gitInit(root);
  fs.writeFileSync(path.join(root, "src/changed.ts"), "one changed\n");

  const search = await searchWorkspace(root, ["one"], 5_000);
  assert.deepEqual([...search.dirty], ["src/changed.ts"]);
});

test("a directory without a repository is a miss, not an error", async (t) => {
  const { searchWorkspace } = await loadSubject();
  const root = tempDir(t);
  write(root, "notes.ts", "needle\n");
  const search = await searchWorkspace(root, ["needle"], 5_000);
  assert.equal(search.available, false);
  assert.deepEqual(search.hits, []);
});

test("a subset of the workspace keeps paths relative to it", async (t) => {
  const { searchWorkspace } = await loadSubject();
  const root = tempDir(t);
  write(root, "inner/lib/a.ts", "needle\n");
  gitInit(root);

  const search = await searchWorkspace(path.join(root, "inner"), ["needle"], 5_000);
  assert.equal(search.available, true);
  assert.deepEqual(search.hits.map((hit) => hit.relativePath), ["lib/a.ts"]);
});

test("an injected runner can simulate a timeout and a missing git", async () => {
  const { searchWorkspace } = await loadSubject();
  const timedOut = await searchWorkspace("/tmp", ["x"], 100, {
    runGit: async () => ({ code: null, stdout: "", timedOut: true }),
  });
  assert.equal(timedOut.available, false);
  assert.equal(timedOut.timedOut, true);

  const slow = await searchWorkspace("/tmp", ["x"], 100, {
    runGit: async (_cwd, args) =>
      args[0] === "grep"
        ? { code: 0, stdout: "a.ts\u00003\u0000partial\n", timedOut: true }
        : { code: null, stdout: "", timedOut: true },
  });
  assert.equal(slow.available, true);
  assert.equal(slow.timedOut, true);
  assert.equal(slow.hits.length, 1, "partial output is still usable");
});

test("no terms means no git call", async () => {
  const { searchWorkspace } = await loadSubject();
  let calls = 0;
  const search = await searchWorkspace("/tmp", ["  ", ""], 100, {
    runGit: async () => {
      calls += 1;
      return { code: 0, stdout: "", timedOut: false };
    },
  });
  assert.equal(calls, 1, "only the working-tree query may run");
  assert.deepEqual(search.hits, []);
});
