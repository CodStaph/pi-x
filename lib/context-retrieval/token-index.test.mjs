import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./token-index.ts");
}

test("an identifier is indexed whole and as its words", async () => {
  const { tokenizeSource } = await loadSubject();
  const counts = tokenizeSource("export function useAgentSession() { return 1; }");
  assert.ok(counts.has("useagentsession"), "the identifier itself is searchable");
  assert.ok(counts.has("agent"), "and so are its parts");
  assert.ok(counts.has("session"));
  assert.ok(!counts.has("export"), "code keywords are not content");
  assert.ok(!counts.has("function"));
});

test("words are stemmed with the same stemmer the path matcher uses", async () => {
  const { tokenizeSource, queryTokens } = await loadSubject();
  const counts = tokenizeSource("// refreshing the page, sessions and schedulers");
  assert.ok(counts.has("refresh"), [...counts.keys()].join(","));
  assert.ok(counts.has("schedul"));
  assert.deepEqual(queryTokens(["refreshing"]), ["refresh"]);
  assert.deepEqual(queryTokens(["useAgentSession"]), ["useagentsession", "agent", "session"]);
});

test("BM25 ranks the file that mentions the query terms", async () => {
  const { buildTokenIndex, scoreTokenQuery } = await loadSubject();
  const index = buildTokenIndex([
    { relativePath: "lib/draft-store.ts", content: "export function loadDraft() { return draftFor(sessionId); }\nconst draft = 1;" },
    { relativePath: "lib/unrelated.ts", content: "export const widget = 1;\n" },
  ]);
  const hits = scoreTokenQuery(index, ["draft"]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].relativePath, "lib/draft-store.ts");
  assert.ok(hits[0].score > 0);
});

test("a rare term outweighs a term every file contains", async () => {
  const { buildTokenIndex, scoreTokenQuery } = await loadSubject();
  const files = [
    { relativePath: "lib/rare.ts", content: "containment boundary" },
    ...Array.from({ length: 20 }, (_unused, position) => ({
      relativePath: `lib/common${position}.ts`,
      content: "session handling",
    })),
  ];
  const index = buildTokenIndex(files);
  const hits = scoreTokenQuery(index, ["session", "containment"]);
  assert.equal(hits[0].relativePath, "lib/rare.ts");
  assert.ok(hits[0].matched.includes("contain"), "the token is stemmed");
});

test("the symbol field ranks the module that declares the name", async () => {
  const { buildTokenIndex, scoreTokenQuery, SYMBOL_FIELD_WEIGHT } = await loadSubject();
  assert.ok(SYMBOL_FIELD_WEIGHT > 0);
  const index = buildTokenIndex([
    { relativePath: "lib/draft-store.ts", content: "export function draftStore() { return 1; }", defines: ["draftStore"] },
    { relativePath: "lib/caller.ts", content: "draftStore()\ndraftStore()\ndraftStore()\ndraftStore()", defines: [] },
  ]);
  const hits = scoreTokenQuery(index, ["draftStore"]);
  assert.equal(hits[0].relativePath, "lib/draft-store.ts", "declaring beats mentioning");
  assert.ok(hits[0].symbolScore > 0);
  const caller = hits.find((hit) => hit.relativePath === "lib/caller.ts");
  assert.ok(caller && caller.symbolScore === 0);
});

test("re-indexing a file replaces its contribution", async () => {
  const { createTokenIndex, addFileToIndex, tokenizeSource, scoreTokenQuery } = await loadSubject();
  const index = createTokenIndex(["lib/a.ts"]);
  addFileToIndex(index, 0, tokenizeSource("widget widget widget"), []);
  assert.equal(scoreTokenQuery(index, ["widget"]).length, 1);
  addFileToIndex(index, 0, tokenizeSource("gadget"), []);
  assert.equal(scoreTokenQuery(index, ["widget"]).length, 0, "the old tokens are gone");
  assert.equal(scoreTokenQuery(index, ["gadget"]).length, 1);
  assert.equal(index.indexed, 1, "the file is still counted once");
});

test("an index with no files or no terms answers nothing", async () => {
  const { buildTokenIndex, scoreTokenQuery } = await loadSubject();
  assert.deepEqual(scoreTokenQuery(buildTokenIndex([]), ["widget"]), []);
  assert.deepEqual(scoreTokenQuery(buildTokenIndex([{ relativePath: "a.ts", content: "widget" }]), ["the"]), []);
});

test("results are capped and ordered deterministically", async () => {
  const { buildTokenIndex, scoreTokenQuery } = await loadSubject();
  const files = Array.from({ length: 10 }, (_unused, position) => ({
    relativePath: `lib/file${position}.ts`,
    content: "widget ".repeat(position + 1),
  }));
  const index = buildTokenIndex(files);
  const hits = scoreTokenQuery(index, ["widget"], { limit: 3 });
  assert.equal(hits.length, 3);
  const again = scoreTokenQuery(index, ["widget"], { limit: 3 });
  assert.deepEqual(again.map((hit) => hit.relativePath), hits.map((hit) => hit.relativePath));
});

test("coverage weighs rare terms and covers the whole document", async () => {
  const { buildTokenIndex, coverageScores } = await loadSubject();
  const index = buildTokenIndex([
    { relativePath: "lib/rare.ts", content: "containment session boundary" },
    { relativePath: "lib/common.ts", content: "session handling" },
    ...Array.from({ length: 20 }, (_unused, position) => ({
      relativePath: `lib/other${position}.ts`,
      content: "session only",
    })),
  ]);
  const hits = coverageScores(index, ["session", "containment"]);
  assert.equal(hits[0].relativePath, "lib/rare.ts");
  assert.ok(hits[0].coverage > hits[1].coverage);
  assert.ok(hits[0].matched.includes("contain"));
});

test("coverage can be restricted to a pool and capped", async () => {
  const { buildTokenIndex, coverageScores } = await loadSubject();
  const index = buildTokenIndex([
    { relativePath: "lib/a.ts", content: "widget" },
    { relativePath: "lib/b.ts", content: "widget" },
    { relativePath: "lib/c.ts", content: "widget" },
  ]);
  const pooled = coverageScores(index, ["widget"], { pool: ["lib/b.ts", "lib/absent.ts"] });
  assert.deepEqual(pooled.map((hit) => hit.relativePath), ["lib/b.ts"]);
  assert.equal(coverageScores(index, ["widget"], { limit: 1 }).length, 1);
});

test("query term weights fall with how common the term is", async () => {
  const { buildTokenIndex, queryTermWeights } = await loadSubject();
  const index = buildTokenIndex([
    { relativePath: "lib/probe.ts", content: "probe" },
    ...Array.from({ length: 20 }, (_unused, position) => ({
      relativePath: `lib/session${position}.ts`,
      content: "session handling",
    })),
  ]);
  const weights = queryTermWeights(index, ["probe", "session"]);
  const rare = weights.get("probe") ?? 0;
  const common = weights.get("session") ?? 0;
  assert.equal(rare, 1, "the rarest term defines the scale");
  assert.ok(common < 0.5, `session weighted ${common}`);
});
