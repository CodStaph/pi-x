import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./snippets.ts");
}

const FILE = ["line one", "line two", "line three", "line four", "line five", "line six"].join("\n");

test("countLines ignores a trailing newline and handles an empty file", async () => {
  const { countLines } = await loadSubject();
  assert.equal(countLines(""), 0);
  assert.equal(countLines("one"), 1);
  assert.equal(countLines("one\n"), 1);
  assert.equal(countLines("one\ntwo\n"), 2);
  assert.equal(countLines("one\r\ntwo\r\n"), 2);
});

test("mergeHitWindows expands, clamps and merges overlapping hits", async () => {
  const { mergeHitWindows } = await loadSubject();
  assert.deepEqual(mergeHitWindows([3], 6, 1), [{ startLine: 2, endLine: 4 }]);
  assert.deepEqual(mergeHitWindows([1], 6, 2), [{ startLine: 1, endLine: 3 }]);
  assert.deepEqual(mergeHitWindows([5], 6, 2), [{ startLine: 3, endLine: 6 }]);
  // Two hits one line apart produce one window, not two overlapping ones.
  assert.deepEqual(mergeHitWindows([2, 4], 6, 1), [{ startLine: 1, endLine: 5 }]);
  // Distant hits stay separate.
  assert.deepEqual(mergeHitWindows([1, 6], 6, 0), [{ startLine: 1, endLine: 1 }, { startLine: 6, endLine: 6 }]);
});

test("mergeHitWindows ignores duplicates and out-of-range lines", async () => {
  const { mergeHitWindows } = await loadSubject();
  assert.deepEqual(mergeHitWindows([3, 3, 0, -2, 99], 6, 0), [{ startLine: 3, endLine: 3 }]);
  assert.deepEqual(mergeHitWindows([], 6, 2), []);
  assert.deepEqual(mergeHitWindows([1], 0, 2), []);
});

test("sliceSnippet returns the requested 1-based inclusive range", async () => {
  const { sliceSnippet } = await loadSubject();
  const sliced = sliceSnippet(FILE, { startLine: 2, endLine: 4 }, 1000);
  assert.equal(sliced.content, "line two\nline three\nline four");
  assert.equal(sliced.startLine, 2);
  assert.equal(sliced.endLine, 4);
  assert.equal(sliced.truncated, false);
});

test("sliceSnippet shrinks a range that exceeds the character cap and says so", async () => {
  const { sliceSnippet } = await loadSubject();
  const sliced = sliceSnippet(FILE, { startLine: 1, endLine: 6 }, 20);
  assert.ok(sliced.content.length <= 20);
  assert.equal(sliced.truncated, true);
  assert.equal(sliced.startLine, 1);
  assert.ok(sliced.endLine < 6);
});

test("sliceSnippet clips a single over-long line instead of returning nothing", async () => {
  const { sliceSnippet } = await loadSubject();
  const sliced = sliceSnippet("x".repeat(500), { startLine: 1, endLine: 1 }, 50);
  assert.equal(sliced.content.length, 50);
  assert.equal(sliced.truncated, true);
});

test("sliceSnippet normalises CRLF so the same code hashes the same", async () => {
  const { sliceSnippet } = await loadSubject();
  const lf = sliceSnippet("a\nb\nc", { startLine: 1, endLine: 2 }, 100);
  const crlf = sliceSnippet("a\r\nb\r\nc", { startLine: 1, endLine: 2 }, 100);
  assert.equal(lf.content, crlf.content);
});

test("sliceSnippet refuses an empty or inverted range", async () => {
  const { sliceSnippet } = await loadSubject();
  assert.equal(sliceSnippet("", { startLine: 1, endLine: 2 }, 100), null);
  assert.equal(sliceSnippet("a\nb", { startLine: 3, endLine: 4 }, 100), null);
  assert.equal(sliceSnippet("a\nb", { startLine: 2, endLine: 1 }, 100), null);
});

test("hashSnippet is stable and content addressed", async () => {
  const { hashSnippet } = await loadSubject();
  assert.equal(hashSnippet("a"), hashSnippet("a"));
  assert.notEqual(hashSnippet("a"), hashSnippet("b"));
  assert.match(hashSnippet("a"), /^[0-9a-f]{40}$/);
});
