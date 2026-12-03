import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// jiti so the module's own extensionless imports resolve the way the app
// resolves them (tsconfig moduleResolution: "bundler").
async function loadSubject() {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url);
  return {
    ...(await jiti.import("./safe-read.ts")),
    ...(await jiti.import("./policy.ts")),
  };
}

/** A temporary workspace (realpath'd, so tmp-dir links never skew the check). */
function workspace(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-retrieval-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  return { base, root };
}

function write(root, relativePath, content) {
  const target = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

async function read(root, relativePath, extra = {}) {
  const { readRetrievalFile } = await loadSubject();
  const events = [];
  const result = await readRetrievalFile({
    cwd: root,
    relativePath,
    onDiagnostic: (event) => events.push(event),
    ...extra,
  });
  return { result, events, reasons: events.map((event) => event.reason) };
}

// ---------------------------------------------------------------------------
// Path shape
// ---------------------------------------------------------------------------

test("reads a plain relative path inside the workspace", async (t) => {
  const { root } = workspace(t);
  write(root, "src/app.ts", "export const a = 1;\n");
  const { result, events } = await read(root, "src/app.ts");
  assert.equal(result?.relativePath, "src/app.ts");
  assert.equal(result?.content, "export const a = 1;\n");
  assert.equal(result?.bytes, 20);
  assert.deepEqual(events, []);
});

test("accepts a backslash- and dot-free path in either separator style", async (t) => {
  const { root } = workspace(t);
  write(root, "src/nested/deep.ts", "x");
  const { result } = await read(root, "src/nested/deep.ts");
  assert.equal(result?.content, "x");
});

test("refuses empty and whitespace-only candidates", async (t) => {
  const { root } = workspace(t);
  const empty = await read(root, "");
  assert.equal(empty.result, null);
  assert.deepEqual(empty.reasons, ["empty-path"]);
  const blank = await read(root, "   ");
  assert.equal(blank.result, null);
  assert.deepEqual(blank.reasons, ["empty-path"]);
});

test("refuses absolute paths in every spelling", async (t) => {
  const { root } = workspace(t);
  const outside = path.join(path.dirname(root), "outside.ts");
  fs.writeFileSync(outside, "secret");
  for (const candidate of [
    outside,
    outside.replace(/\\/g, "/"),
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "\\\\host\\share\\file.ts",
    "~/.ssh/id_rsa",
  ]) {
    const { result, reasons } = await read(root, candidate);
    assert.equal(result, null, `expected refusal for ${candidate}`);
    assert.deepEqual(reasons, ["absolute-path"], candidate);
  }
});

test("refuses parent-directory segments, including one that stays inside", async (t) => {
  const { root } = workspace(t);
  write(root, "src/app.ts", "inside");
  fs.writeFileSync(path.join(path.dirname(root), "sibling.ts"), "secret");
  for (const candidate of ["../sibling.ts", "src/../../sibling.ts", "..\\sibling.ts", "src/../src/app.ts"]) {
    const { result, reasons } = await read(root, candidate);
    assert.equal(result, null, `expected refusal for ${candidate}`);
    assert.deepEqual(reasons, ["parent-segment"], candidate);
  }
});

test("refuses empty and dot segments that would re-anchor a join", async (t) => {
  const { root } = workspace(t);
  for (const candidate of ["/src/app.ts", "src//app.ts", "./src/app.ts", "src/./app.ts"]) {
    const { result } = await read(root, candidate);
    assert.equal(result, null, candidate);
  }
});

test("never throws for a candidate that is not a string", async (t) => {
  const { root } = workspace(t);
  const { readRetrievalFile } = await loadSubject();
  assert.equal(await readRetrievalFile({ cwd: root, relativePath: undefined }), null);
  assert.equal(await readRetrievalFile({ cwd: root, relativePath: 42 }), null);
});

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

test("refuses a file symlink that resolves outside the workspace", async (t) => {
  const { base, root } = workspace(t);
  const outside = path.join(base, "outside.txt");
  fs.writeFileSync(outside, "outside secret");
  const link = path.join(root, "linked.txt");
  fs.symlinkSync(outside, link, "file");

  const { result, reasons } = await read(root, "linked.txt");
  assert.equal(result, null);
  assert.deepEqual(reasons, ["unauthorized-root"]);
});

test("refuses a path beneath a directory symlink that leaves the workspace", async (t) => {
  const { base, root } = workspace(t);
  const outsideDir = path.join(base, "outside-dir");
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(outsideDir, "notes.ts"), "secret");
  fs.symlinkSync(outsideDir, path.join(root, "vendor"), process.platform === "win32" ? "junction" : "dir");

  const { result, reasons } = await read(root, "vendor/notes.ts");
  assert.equal(result, null);
  assert.deepEqual(reasons, ["unauthorized-root"]);
});

test("follows a symlink that stays inside the workspace", async (t) => {
  const { root } = workspace(t);
  write(root, "src/real.ts", "real content");
  fs.symlinkSync(path.join(root, "src", "real.ts"), path.join(root, "alias.ts"), "file");

  const { result } = await read(root, "alias.ts");
  assert.equal(result?.content, "real content");
});

// ---------------------------------------------------------------------------
// Sensitive material
// ---------------------------------------------------------------------------

test("refuses credentials, keys, certificates and database files by name", async (t) => {
  const { root } = workspace(t);
  const candidates = [
    ".env",
    ".env.local",
    "packages/api/.env.production",
    "config/auth.json",
    "id_rsa",
    "deploy/server.pem",
    "certs/client.p12",
    ".ssh/config",
    ".npmrc",
    "data/app.sqlite3",
    "secrets.json",
  ];
  for (const candidate of candidates) {
    write(root, candidate, "SENSITIVE-VALUE");
    const { result, reasons } = await read(root, candidate);
    assert.equal(result, null, `expected refusal for ${candidate}`);
    assert.deepEqual(reasons, ["sensitive-file"], candidate);
  }
});

test("does not read bytes for a sensitive candidate", async (t) => {
  const { root } = workspace(t);
  write(root, ".env", "API_KEY=abc");
  const { events } = await read(root, ".env");
  assert.equal(events[0].bytes, 0);
});

// ---------------------------------------------------------------------------
// Types and content
// ---------------------------------------------------------------------------

test("refuses unknown and binary-format names before opening them", async (t) => {
  const { root } = workspace(t);
  write(root, "assets/logo.png", "not really a png");
  write(root, "no-extension", "text");
  for (const candidate of ["assets/logo.png", "no-extension"]) {
    const { result, reasons } = await read(root, candidate);
    assert.equal(result, null, candidate);
    assert.deepEqual(reasons, ["unsupported-type"], candidate);
  }
});

test("refuses a text-named file that turns out to be binary", async (t) => {
  const { root } = workspace(t);
  // NUL byte: the classic binary signal.
  fs.writeFileSync(path.join(root, "looks-like-code.ts"), Buffer.from([0x61, 0x00, 0x62]));
  const nul = await read(root, "looks-like-code.ts");
  assert.equal(nul.result, null);
  assert.deepEqual(nul.reasons, ["binary-content"]);

  // Valid latin-1 that is not valid UTF-8 (0xFF alone).
  fs.writeFileSync(path.join(root, "latin1.py"), Buffer.from([0x70, 0x72, 0xff, 0x0a]));
  const latin = await read(root, "latin1.py");
  assert.equal(latin.result, null);
  assert.deepEqual(latin.reasons, ["binary-content"]);
});

test("refuses a directory and a missing file instead of failing the pass", async (t) => {
  const { root } = workspace(t);
  fs.mkdirSync(path.join(root, "src", "module.ts"), { recursive: true });
  const directory = await read(root, "src/module.ts");
  assert.equal(directory.result, null);
  // Opening a directory fails on Windows (EPERM) and Linux (EISDIR); which
  // gate reports it depends on the platform, the refusal does not.
  assert.ok(
    ["not-regular-file", "read-failed"].includes(directory.reasons[0]),
    `unexpected reason ${directory.reasons[0]}`,
  );

  const missing = await read(root, "src/gone.ts");
  assert.equal(missing.result, null);
  assert.deepEqual(missing.reasons, ["not-found"]);
});

test("a deleted or renamed file is a miss, never a throw", async (t) => {
  const { root } = workspace(t);
  const target = write(root, "src/moving.ts", "v1");
  fs.renameSync(target, path.join(root, "src", "moved.ts"));
  const renamed = await read(root, "src/moving.ts");
  assert.equal(renamed.result, null);
  assert.deepEqual(renamed.reasons, ["not-found"]);
  const moved = await read(root, "src/moved.ts");
  assert.equal(moved.result?.content, "v1");
});

// ---------------------------------------------------------------------------
// Caps and budget
// ---------------------------------------------------------------------------

test("refuses a file larger than the per-file cap", async (t) => {
  const { root } = workspace(t);
  write(root, "big.ts", "x".repeat(2048));
  const { result, reasons } = await read(root, "big.ts", { maxBytes: 1024 });
  assert.equal(result, null);
  assert.deepEqual(reasons, ["too-large"]);
});

test("the per-file cap can never exceed the budget's own cap", async (t) => {
  const { root, } = workspace(t);
  write(root, "big.ts", "x".repeat(4096));
  const { createRetrievalBudget } = await loadSubject();
  const budget = createRetrievalBudget({ maxFileBytes: 512, maxTotalBytes: 4096, maxFiles: 4 });
  const { result, reasons } = await read(root, "big.ts", { budget, maxBytes: 1_000_000 });
  assert.equal(result, null);
  assert.deepEqual(reasons, ["too-large"]);
});

test("stops charging files once the pass file cap is reached", async (t) => {
  const { root } = workspace(t);
  const { createRetrievalBudget } = await loadSubject();
  write(root, "a.ts", "a");
  write(root, "b.ts", "b");
  write(root, "c.ts", "c");
  const budget = createRetrievalBudget({ maxFiles: 2, maxTotalBytes: 1024 });
  assert.equal((await read(root, "a.ts", { budget })).result?.content, "a");
  assert.equal((await read(root, "b.ts", { budget })).result?.content, "b");
  const third = await read(root, "c.ts", { budget });
  assert.equal(third.result, null);
  assert.deepEqual(third.reasons, ["budget-exhausted"]);
  assert.equal(budget.fileCount, 2);
});

test("stops charging files once the pass byte cap would be passed", async (t) => {
  const { root } = workspace(t);
  const { createRetrievalBudget } = await loadSubject();
  write(root, "a.ts", "0123456789");
  write(root, "b.ts", "0123456789");
  const budget = createRetrievalBudget({ maxTotalBytes: 15, maxFiles: 6 });
  assert.equal((await read(root, "a.ts", { budget })).result?.content, "0123456789");
  const second = await read(root, "b.ts", { budget });
  assert.equal(second.result, null);
  assert.deepEqual(second.reasons, ["budget-exhausted"]);
});

test("stops a pass that ran past its deadline before reading", async (t) => {
  const { root } = workspace(t);
  const { createRetrievalBudget } = await loadSubject();
  write(root, "a.ts", "a");
  let clock = 0;
  const budget = createRetrievalBudget({ deadlineMs: 10 }, () => clock);
  clock = 50;
  const { result, reasons } = await read(root, "a.ts", { budget });
  assert.equal(result, null);
  assert.deepEqual(reasons, ["timeout"]);
});

test("a read that finishes past its deadline yields no context", async (t) => {
  const { root } = workspace(t);
  const { createRetrievalBudget } = await loadSubject();
  write(root, "a.ts", "a");
  let calls = 0;
  // Budget construction (#1), read start (#2) and the pre-read check (#3) all
  // see t=0; anything after the read sees t=10000.
  const now = () => (calls++ < 3 ? 0 : 10_000);
  const budget = createRetrievalBudget({ deadlineMs: 800 }, now);
  const { result, reasons } = await read(root, "a.ts", { budget, now });
  assert.equal(result, null);
  assert.deepEqual(reasons, ["timeout"]);
});

test("an aborted pass reads nothing", async (t) => {
  const { root } = workspace(t);
  write(root, "a.ts", "a");
  const controller = new AbortController();
  controller.abort();
  const { result, reasons } = await read(root, "a.ts", { signal: controller.signal });
  assert.equal(result, null);
  assert.deepEqual(reasons, ["timeout"]);
});

// ---------------------------------------------------------------------------
// Workspace authority and isolation
// ---------------------------------------------------------------------------

test("refuses a workspace that is not in the allowed-roots set", async (t) => {
  const { base, root } = workspace(t);
  write(root, "a.ts", "a");
  const other = path.join(base, "other-project");
  fs.mkdirSync(other);
  const { result, reasons } = await read(root, "a.ts", { allowedRoots: new Set([other]) });
  assert.equal(result, null);
  assert.deepEqual(reasons, ["unauthorized-root"]);

  const allowed = await read(root, "a.ts", { allowedRoots: new Set([root]) });
  assert.equal(allowed.result?.content, "a");
});

test("a missing workspace is a miss, not an exception", async (t) => {
  const { root } = workspace(t);
  const gone = path.join(root, "removed");
  const { result, reasons } = await read(gone, "a.ts");
  assert.equal(result, null);
  assert.deepEqual(reasons, ["not-found"]);
});

test("two worktrees never share a candidate's content", async (t) => {
  const { base, root } = workspace(t);
  const second = path.join(base, "project-worktree");
  fs.mkdirSync(second);
  write(root, "src/app.ts", "main checkout");
  write(second, "src/app.ts", "worktree");
  assert.equal((await read(root, "src/app.ts")).result?.content, "main checkout");
  assert.equal((await read(second, "src/app.ts")).result?.content, "worktree");
});

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

test("diagnostics carry path, reason, bytes and duration — never content", async (t) => {
  const { root } = workspace(t);
  fs.writeFileSync(path.join(root, "blob.ts"), Buffer.from("TOP-SECRET-PAYLOAD\u0000"));
  const { events } = await read(root, "blob.ts");
  assert.equal(events.length, 1);
  const event = events[0];
  assert.deepEqual(Object.keys(event).sort(), ["bytes", "durationMs", "reason", "relativePath"]);
  assert.equal(event.relativePath, "blob.ts");
  assert.equal(event.reason, "binary-content");
  assert.ok(event.durationMs >= 0);
  assert.ok(!JSON.stringify(event).includes("TOP-SECRET-PAYLOAD"));
});

test("a throwing diagnostic sink does not fail the read", async (t) => {
  const { root } = workspace(t);
  const { readRetrievalFile } = await loadSubject();
  const result = await readRetrievalFile({
    cwd: root,
    relativePath: "../escape.ts",
    onDiagnostic: () => {
      throw new Error("sink broke");
    },
  });
  assert.equal(result, null);
});

test("a prefix read returns the head of a large file and says it is truncated", async (t) => {
  const { root } = workspace(t);
  const body = `${"const value = 1;\n".repeat(2000)}// tail marker\n`;
  write(root, "big.ts", body);

  const { readRetrievalFile } = await loadSubject();
  const strict = await readRetrievalFile({ cwd: root, relativePath: "big.ts", maxBytes: 1024 });
  assert.equal(strict, null, "the default read refuses a file over the cap");

  const prefix = await readRetrievalFile({
    cwd: root,
    relativePath: "big.ts",
    maxBytes: 1024,
    truncate: true,
  });
  assert.ok(prefix, "a prefix read returns content");
  assert.equal(prefix.truncated, true);
  assert.ok(Buffer.byteLength(prefix.content, "utf8") <= 1024);
  assert.ok(!prefix.content.includes("tail marker"));
});

test("a prefix read never cuts a multi-byte character in half", async (t) => {
  const { root } = workspace(t);
  write(root, "wide.ts", "中".repeat(2000));
  const { readRetrievalFile } = await loadSubject();
  const prefix = await readRetrievalFile({
    cwd: root,
    relativePath: "wide.ts",
    maxBytes: 1001,
    truncate: true,
  });
  assert.ok(prefix, "the cut is trimmed back to a character boundary");
  assert.equal(prefix.truncated, true);
  assert.equal(prefix.content, "中".repeat(Math.floor(1001 / 3)));
});
