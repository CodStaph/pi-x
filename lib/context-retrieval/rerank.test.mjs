import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./rerank.ts");
}

test("a candidate that is about the request earns a bonus; one that is not earns none", async () => {
  const { termCoverageBonuses } = await loadSubject();
  const bonuses = termCoverageBonuses(
    [
      { relativePath: "lib/usage.ts", content: "cost per model usage breakdown and cache warming" },
      { relativePath: "lib/unrelated.ts", content: "nothing to see here" },
    ],
    ["cost", "model", "usage", "warming"],
  );
  assert.ok((bonuses.get("lib/usage.ts") ?? 0) > 0);
  assert.equal(bonuses.get("lib/unrelated.ts"), undefined);
});

test("a rare term outweighs a term every candidate contains", async () => {
  const { termCoverageBonuses } = await loadSubject();
  const bonuses = termCoverageBonuses(
    [
      { relativePath: "a.ts", content: "session handling" },
      { relativePath: "b.ts", content: "session handling with reconciliation" },
      { relativePath: "c.ts", content: "session handling" },
    ],
    ["session", "reconciliation"],
    { lengthNormalize: false },
  );
  assert.equal(bonuses.get("b.ts"), 55);
  assert.equal(bonuses.get("a.ts"), undefined);
});

test("the best candidate earns maxBonus and the rest scale below it", async () => {
  const { termCoverageBonuses } = await loadSubject();
  const bonuses = termCoverageBonuses(
    [
      { relativePath: "strong.ts", content: "alpha beta gamma" },
      { relativePath: "weak.ts", content: "alpha" },
      { relativePath: "other.ts", content: "nothing relevant" },
    ],
    ["alpha", "beta", "gamma"],
    { maxBonus: 40, lengthNormalize: false },
  );
  assert.equal(bonuses.get("strong.ts"), 40);
  const weak = bonuses.get("weak.ts") ?? 0;
  assert.ok(weak > 0 && weak < 40);
});

test("length normalisation keeps a focused file ahead of a sprawling one", async () => {
  const { termCoverageBonuses } = await loadSubject();
  const filler = "unrelated filler ".repeat(600);
  const documents = [
    { relativePath: "focused.ts", content: "the widgit host is registered here" },
    { relativePath: "sprawling.ts", content: `${filler}the widgit host is registered here` },
    { relativePath: "other.ts", content: "nothing relevant" },
  ];
  const normalized = termCoverageBonuses(documents, ["widgit", "host", "registered", "starts"], {
    lengthNormalize: true,
  });
  assert.ok((normalized.get("focused.ts") ?? 0) > (normalized.get("sprawling.ts") ?? 0));

  const plain = termCoverageBonuses(documents, ["widgit", "host", "registered", "starts"], {
    lengthNormalize: false,
  });
  assert.equal(plain.get("focused.ts"), plain.get("sprawling.ts"), "without normalisation they tie");
});

test("empty inputs and short terms are ignored", async () => {
  const { termCoverageBonuses } = await loadSubject();
  assert.equal(termCoverageBonuses([], ["alpha"]).size, 0);
  assert.equal(termCoverageBonuses([{ relativePath: "a.ts", content: "alpha" }], []).size, 0);
  assert.equal(
    termCoverageBonuses([{ relativePath: "a.ts", content: "ab alpha" }], ["ab"]).size,
    0,
    "terms shorter than three characters carry no signal",
  );
});

test("matchedTerms reports what the scoring actually saw", async () => {
  const { matchedTerms } = await loadSubject();
  assert.deepEqual(matchedTerms("The Widget host registers at startup", ["widget", "startup", "absent"]), [
    "widget",
    "startup",
  ]);
});
