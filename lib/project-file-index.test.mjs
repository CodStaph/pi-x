import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("../project-file-index.ts");
}

function tempDir(t, prefix = "pi-web-index-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, relativePath, content = "x\n") {
  const target = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function git(cwd, args) {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "user.email=test@example.com", "-c", "user.name=test", ...args],
    { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  );
}

test("lists a plain directory breadth-first, skipping generated names", async (t) => {
  const { getProjectFileIndex, clearProjectFileIndex } = await loadSubject();
  const root = tempDir(t);
  clearProjectFileIndex();
  write(root, "src/app.ts");
  write(root, "docs/readme.md");
  write(root, "node_modules/pkg/index.js");
  write(root, "dist/out.js");

  const index = await getProjectFileIndex(root);
  assert.deepEqual([...index.files].sort(), ["docs/readme.md", "src/app.ts"]);
  assert.equal(index.hardTruncated, false);
  assert.equal(index.cwd, root);
});

test("a git repository lists tracked and untracked files but not ignored ones", async (t) => {
  const { getProjectFileIndex, clearProjectFileIndex } = await loadSubject();
  const root = tempDir(t);
  clearProjectFileIndex();
  git(root, ["init", "-q"]);
  fs.writeFileSync(path.join(root, ".gitignore"), "build/\n");
  write(root, "src/app.ts", "export const a = 1;\n");
  write(root, "build/out.js", "ignored\n");
  write(root, "notes.txt", "untracked\n");
  git(root, ["add", "src/app.ts", ".gitignore"]);
  git(root, ["commit", "-q", "-m", "init"]);

  const index = await getProjectFileIndex(root);
  assert.ok(index.files.includes("src/app.ts"));
  assert.ok(index.files.includes("notes.txt"), "untracked-but-not-ignored files are listed");
  assert.ok(!index.files.includes("build/out.js"), "gitignored files are not listed");
});

test("entries are derived once and reused", async (t) => {
  const { getProjectFileIndex, clearProjectFileIndex } = await loadSubject();
  const root = tempDir(t);
  clearProjectFileIndex();
  write(root, "src/deep/file.ts");
  const index = await getProjectFileIndex(root);
  const first = index.entries();
  assert.equal(index.entries(), first, "the entry list is built once per index");
  assert.ok(first.some((entry) => entry.path === "src" && entry.isDir));
  assert.ok(first.some((entry) => entry.path === "src/deep/file.ts" && !entry.isDir));
});

test("the cache is keyed by cwd and can be dropped after a change", async (t) => {
  const { getProjectFileIndex, clearProjectFileIndex } = await loadSubject();
  const root = tempDir(t);
  clearProjectFileIndex();
  write(root, "a.ts");
  const before = await getProjectFileIndex(root);
  assert.deepEqual(before.files, ["a.ts"]);

  write(root, "b.ts");
  const cached = await getProjectFileIndex(root);
  assert.deepEqual(cached.files, ["a.ts"], "within the TTL the listing is reused");

  clearProjectFileIndex(root);
  const refreshed = await getProjectFileIndex(root);
  assert.deepEqual([...refreshed.files].sort(), ["a.ts", "b.ts"]);
});

test("two directories never share a cached listing", async (t) => {
  const { getProjectFileIndex, clearProjectFileIndex } = await loadSubject();
  const root = tempDir(t);
  clearProjectFileIndex();
  const first = path.join(root, "one");
  const second = path.join(root, "two");
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  write(first, "only-in-one.ts");
  write(second, "only-in-two.ts");

  assert.deepEqual((await getProjectFileIndex(first)).files, ["only-in-one.ts"]);
  assert.deepEqual((await getProjectFileIndex(second)).files, ["only-in-two.ts"]);
});
