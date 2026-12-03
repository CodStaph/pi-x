import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./rank.ts");
}

test("named evidence outranks weak noise", async () => {
  const { scoreCandidate } = await loadSubject();
  const explicit = scoreCandidate({ explicitPath: true }).score;
  const symbol = scoreCandidate({ symbolHits: 2 }).score;
  const pathOnly = scoreCandidate({ pathKeywordStrength: 80 }).score;
  const keywordOnly = scoreCandidate({ keywordContentHits: 2 }).score;
  assert.ok(explicit > symbol, `${explicit} > ${symbol}`);
  assert.ok(symbol > keywordOnly, `${symbol} > ${keywordOnly}`);
  assert.ok(pathOnly > keywordOnly, `${pathOnly} > ${keywordOnly}`);
});

test("only evidence that is present contributes, with canonical reasons", async () => {
  const { scoreCandidate } = await loadSubject();
  assert.deepEqual(scoreCandidate({}), { score: 0, reasons: [] });
  assert.deepEqual(scoreCandidate({ explicitPath: true }), {
    score: 130,
    reasons: ["explicit-path"],
  });
  assert.deepEqual(scoreCandidate({ filenameMatch: true, pathKeywordStrength: 100 }).reasons, [
    "filename-match",
    "path-keyword",
  ]);
});

test("hit counts are capped so repetition cannot dominate", async () => {
  const { scoreCandidate } = await loadSubject();
  const a = scoreCandidate({ symbolHits: 2 }).score;
  const b = scoreCandidate({ symbolHits: 20 }).score;
  assert.equal(a, b);
  const one = scoreCandidate({ contentIdfScore: 40 }).score;
  const many = scoreCandidate({ contentIdfScore: 4000 }).score;
  assert.equal(one, many);
});

test("a second content-hit variant does not duplicate the reason", async () => {
  const { scoreCandidate } = await loadSubject();
  const scored = scoreCandidate({ keywordContentHits: 2, contentHitLines: 3, contentIdfScore: 10 });
  assert.deepEqual(scored.reasons, ["content-hit"]);
});

test("test files and lockfiles are demoted, never excluded", async () => {
  const { scoreCandidate } = await loadSubject();
  const source = scoreCandidate({ pathKeywordStrength: 80 });
  const testFile = scoreCandidate({ pathKeywordStrength: 80, testFile: true });
  assert.ok(testFile.score < source.score);
  assert.ok(testFile.reasons.includes("test-file"));

  const lockfile = scoreCandidate({ filenameMatch: true, lockfile: true });
  assert.ok(lockfile.score < scoreCandidate({ filenameMatch: true }).score);
  assert.ok(lockfile.score > 0, "a lockfile remains a candidate");
});

test("scores never go below zero", async () => {
  const { scoreCandidate } = await loadSubject();
  assert.equal(scoreCandidate({ testFile: true }).score, 0);
});

test("rankCandidates orders by score then path, and drops the noise floor", async () => {
  const { rankCandidates, MIN_RETRIEVAL_SCORE } = await loadSubject();
  const ranked = rankCandidates([
    { relativePath: "lib/b.ts", signals: { pathKeywordStrength: 55 } },
    { relativePath: "lib/a.ts", signals: { pathKeywordStrength: 55 } },
    { relativePath: "lib/named.ts", signals: { explicitPath: true } },
    { relativePath: "lib/noise.ts", signals: {} },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.candidate.relativePath), [
    "lib/named.ts",
    "lib/a.ts",
    "lib/b.ts",
  ]);
  assert.ok(ranked.every((entry) => entry.score >= MIN_RETRIEVAL_SCORE));
});

test("ranking is deterministic for equal evidence", async () => {
  const { rankCandidates } = await loadSubject();
  const input = ["z.ts", "a.ts", "m.ts"].map((relativePath) => ({
    relativePath,
    signals: { filenameMatch: true },
  }));
  const first = rankCandidates(input).map((entry) => entry.candidate.relativePath);
  const second = rankCandidates([...input].reverse()).map((entry) => entry.candidate.relativePath);
  assert.deepEqual(first, ["a.ts", "m.ts", "z.ts"]);
  assert.deepEqual(second, first);
});

test("rankCandidates honours its limit", async () => {
  const { rankCandidates } = await loadSubject();
  const ranked = rankCandidates(
    ["a.ts", "b.ts", "c.ts"].map((relativePath) => ({ relativePath, signals: { filenameMatch: true } })),
    2,
  );
  assert.equal(ranked.length, 2);
});

test("the feature vector and the score are the same number", async () => {
  const { scoreCandidate, candidateFeatures, CANDIDATE_FEATURE_NAMES } = await loadSubject();
  const signals = {
    explicitPath: true,
    pathKeywordStrength: 80,
    pathTermMatches: 3,
    contentIdfScore: 30,
    contentRerankScore: 40,
    contentHitLines: 5,
    repoMapScore: 0.5,
    testFile: true,
  };
  const features = candidateFeatures(signals);
  const hand = CANDIDATE_FEATURE_NAMES.reduce(
    (sum, name) => sum + (["testFile", "documentation", "auxiliary"].includes(name) ? -1 : 1) * features[name],
    0,
  );
  assert.equal(scoreCandidate(signals).score, hand);
});

test("the second-stage rerank is evidence like any other", async () => {
  const { scoreCandidate } = await loadSubject();
  const without = scoreCandidate({ contentIdfScore: 10 });
  const withRerank = scoreCandidate({ contentIdfScore: 10, contentRerankScore: 55 });
  assert.equal(withRerank.score - without.score, 55);
  assert.ok(withRerank.reasons.includes("content-rerank"));
});

test("a multiplier changes the weight without changing the reported evidence", async () => {
  const { scoreCandidate, NEUTRAL_MULTIPLIERS } = await loadSubject();
  const signals = { pathKeywordStrength: 80, symbolHits: 2 };
  const hand = scoreCandidate(signals);
  const muted = scoreCandidate(signals, { ...NEUTRAL_MULTIPLIERS, pathKeyword: 0 });
  assert.equal(muted.score, 60, "only the symbol evidence is left");
  assert.ok(muted.score > 0);
  assert.deepEqual(muted.reasons, hand.reasons);
  const doubled = scoreCandidate(signals, { ...NEUTRAL_MULTIPLIERS, symbol: 2 });
  assert.equal(doubled.score, hand.score + 60);
});

test("fusion weights decide between two candidates that each win one signal", async () => {
  const { rankCandidatesFused, FUSION_SIGNAL_WEIGHTS } = await loadSubject();
  // The fitted table is the whole point of fusion: two candidates with the same
  // rank in different signals are separated by how much that signal is trusted.
  assert.ok((FUSION_SIGNAL_WEIGHTS.contentIdf ?? 1) > (FUSION_SIGNAL_WEIGHTS.contentRerank ?? 1));
  const ranked = rankCandidatesFused([
    { relativePath: "lib/heavy.ts", signals: { contentIdfScore: 40 } },
    { relativePath: "lib/light.ts", signals: { contentRerankScore: 55 } },
  ]);
  assert.equal(ranked[0].candidate.relativePath, "lib/heavy.ts", JSON.stringify(ranked));
});

test("a file the user named outranks the fused order", async () => {
  const { rankCandidatesFused } = await loadSubject();
  const ranked = rankCandidatesFused([
    { relativePath: "lib/top.ts", signals: { contentRerankScore: 55, contentIdfScore: 40, guideReferenceScore: 90 } },
    { relativePath: "lib/named.ts", signals: { explicitPath: true } },
  ]);
  assert.equal(ranked[0].candidate.relativePath, "lib/named.ts");
  assert.ok(ranked[0].reasons.includes("explicit-path"));
});

test("fusion applies the demotions and drops candidates with no orderable evidence", async () => {
  const { rankCandidatesFused } = await loadSubject();
  const ranked = rankCandidatesFused([
    { relativePath: "lib/a.ts", signals: { contentIdfScore: 30 } },
    { relativePath: "lib/a.test.mjs", signals: { contentIdfScore: 30, testFile: true } },
    { relativePath: "lib/silent.ts", signals: {} },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.candidate.relativePath), ["lib/a.ts", "lib/a.test.mjs"]);
  assert.ok(ranked[1].score < ranked[0].score);
});

test("fusion is deterministic and honours its limit", async () => {
  const { rankCandidatesFused } = await loadSubject();
  const rows = ["b", "a", "c"].map((name) => ({ relativePath: `lib/${name}.ts`, signals: { contentIdfScore: 20 } }));
  const first = rankCandidatesFused(rows, 2).map((entry) => entry.candidate.relativePath);
  const again = rankCandidatesFused(rows, 2).map((entry) => entry.candidate.relativePath);
  assert.deepEqual(first, again);
  assert.deepEqual(first, ["lib/a.ts", "lib/b.ts"], "ties break on path, not input order");
});
