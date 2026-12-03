import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./query-terms.ts");
}

test("extracts explicit paths, file names, symbols and API routes", async () => {
  const { parseRetrievalQuery } = await loadSubject();
  const query = parseRetrievalQuery(
    "The rule lives in lib/enabled-models.ts and `resolveModelScopeWithDiagnostics`; models.json is stale, and GET /api/models/enabled returns it.",
  );
  assert.deepEqual(query.paths, ["lib/enabled-models.ts"]);
  assert.ok(query.filenames.includes("models.json"));
  assert.ok(query.symbols.includes("resolveModelScopeWithDiagnostics"));
  assert.deepEqual(query.routes, ["/api/models/enabled"]);
});

test("quoted error text is preserved verbatim", async () => {
  const { parseRetrievalQuery, strongSearchTerms } = await loadSubject();
  const query = parseRetrievalQuery("It dies with `TypeError: generate is not a function` on start.");
  assert.ok(query.errorTexts.includes("TypeError: generate is not a function"));
  // Error text is the strongest grep term, so it leads the budget.
  assert.equal(strongSearchTerms(query)[0], "TypeError: generate is not a function");
});

test("path-looking tokens contribute their segments as keywords, never the whole string", async () => {
  const { parseRetrievalQuery } = await loadSubject();
  const query = parseRetrievalQuery("Nothing connects for ~/.pi/agent/mcp.json, and worktree/branch comparison fails.");
  assert.deepEqual(query.paths, [], "an absolute or unvalidatable path is not a candidate");
  for (const keyword of ["mcp", "json", "worktree", "branch"]) {
    assert.ok(query.keywords.includes(keyword), `expected keyword ${keyword} in ${query.keywords.join(",")}`);
  }
  assert.ok(!query.keywords.some((keyword) => keyword.includes("/")), "no keyword contains a separator");
});

test("CJK requests keep their own terms", async () => {
  const { parseRetrievalQuery } = await loadSubject();
  const query = parseRetrievalQuery("为什么新的会话不会立刻出现在侧边栏列表里？");
  assert.ok(query.keywords.length > 0);
  assert.ok(query.keywords.some((keyword) => keyword.includes("会话")));
});

test("limits every list so a pasted log cannot become hundreds of greps", async () => {
  const { parseRetrievalQuery } = await loadSubject();
  const prompt = Array.from({ length: 200 }, (_, index) => `lib/module${index}.ts keyword${index}`).join(" ");
  const query = parseRetrievalQuery(prompt);
  assert.equal(query.paths.length, 6);
  assert.ok(query.keywords.length <= 16);
});

test("an empty or non-string prompt yields an empty query", async () => {
  const { parseRetrievalQuery, isEmptyQuery } = await loadSubject();
  for (const prompt of ["", "   ", "\n\n", undefined, null, 42]) {
    const query = parseRetrievalQuery(prompt);
    assert.equal(isEmptyQuery(query), true, String(prompt));
  }
  assert.equal(isEmptyQuery(parseRetrievalQuery("sidebar")), false);
});

test("strongSearchTerms respects the caller's keyword order and drops duplicates", async () => {
  const { parseRetrievalQuery, strongSearchTerms } = await loadSubject();
  const query = parseRetrievalQuery("session sidebar session");
  const terms = strongSearchTerms({ ...query, keywords: ["session", "sidebar", "session"] });
  assert.deepEqual(terms, ["session", "sidebar"]);
  const limited = strongSearchTerms({ ...query, keywords: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }, 3);
  assert.equal(limited.length, 3);
});

test("pathSearchTerms prefers named evidence over plain keywords", async () => {
  const { parseRetrievalQuery, pathSearchTerms } = await loadSubject();
  const query = parseRetrievalQuery("lib/enabled-models.ts resolveModelScope templates");
  const terms = pathSearchTerms(query, 6);
  assert.ok(terms.includes("enabled-models"));
  assert.ok(terms.includes("resolveModelScope"));
});

test("selectSearchTerms mixes domain words and rare words", async () => {
  const { parseRetrievalQuery, selectSearchTerms } = await loadSubject();
  const query = parseRetrievalQuery(
    "Why does the containment check fail for the worktree path on Windows?",
  );
  const counts = new Map([
    ["why", 0], ["does", 0], ["the", 0], ["containment", 0], ["check", 3],
    ["fail", 1], ["for", 0], ["worktree", 12], ["path", 30], ["on", 0], ["windows", 4],
  ]);
  const terms = selectSearchTerms(query, { limit: 8, pathCounts: counts });
  // Domain words anchor the area; rare words separate the file from its neighbours.
  assert.ok(terms.includes("path"), terms.join(","));
  assert.ok(terms.includes("worktree"), terms.join(","));
  assert.ok(terms.includes("containment"), terms.join(","));
  assert.ok(terms.length >= 6 && terms.length <= 8, terms.join(","));
  assert.equal(new Set(terms.map((term) => term.toLowerCase())).size, terms.length, "no duplicates");
});

test("named evidence never takes more than half the slots", async () => {
  const { parseRetrievalQuery, selectSearchTerms } = await loadSubject();
  const query = parseRetrievalQuery(
    "`resolveWidgetScope` and `preparseWidgetBatch` and `widgetRegistry` are involved in lib/widgets/registry.ts",
  );
  const terms = selectSearchTerms(query, { limit: 8, pathCounts: new Map() });
  assert.ok(terms.length <= 8, terms.join(","));
  const named = terms.filter((term) => query.symbols.includes(term) || term.startsWith("lib/") || term === "registry.ts");
  assert.ok(named.length <= 4, `named evidence took ${named.length} slots: ${terms.join(",")}`);
  assert.ok(terms.length > named.length, "prose keywords still get a voice");
});

test("keywords that differ only by inflection take one slot", async () => {
  const { parseRetrievalQuery, selectSearchTerms } = await loadSubject();
  const query = parseRetrievalQuery("sessions session sidebar sidebars");
  const terms = selectSearchTerms(query, {
    limit: 8,
    pathCounts: new Map([["sessions", 20], ["session", 8], ["sidebar", 4], ["sidebars", 1]]),
  });
  const stems = terms.map((term) => term.replace(/s$/, ""));
  assert.equal(new Set(stems).size, stems.length, terms.join(","));
});

test("a prompt with no path evidence still yields keywords", async () => {
  const { parseRetrievalQuery, selectSearchTerms } = await loadSubject();
  const query = parseRetrievalQuery("The streaming bubble stays empty until the run ends.");
  const terms = selectSearchTerms(query, { limit: 8, pathCounts: new Map() });
  assert.ok(terms.includes("streaming"), terms.join(","));
  assert.ok(terms.includes("bubble"), terms.join(","));
  assert.ok(terms.length <= 8);
});
