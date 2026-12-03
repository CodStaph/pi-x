import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./text-evidence.ts");
}

test("a phrase counts when the request's words are close together", async () => {
  const { phraseBonuses } = await loadSubject();
  const close = phraseBonuses(
    [{ relativePath: "lib/a.ts", content: "const scrollRestore = restoreScrollPosition();" }],
    ["scroll", "restore"],
  );
  const far = phraseBonuses(
    [{ relativePath: "lib/b.ts", content: `scroll ${"filler ".repeat(30)}restore` }],
    ["scroll", "restore"],
  );
  assert.equal(close.get("lib/a.ts"), 1);
  assert.equal(far.get("lib/b.ts"), undefined);
});

test("phrases follow the request's word order, not the reverse", async () => {
  const { phraseBonuses } = await loadSubject();
  const reversed = phraseBonuses(
    [{ relativePath: "lib/a.ts", content: "restore the scroll position" }],
    ["draft", "restore"],
  );
  assert.equal(reversed.size, 0);
  const forward = phraseBonuses(
    [{ relativePath: "lib/a.ts", content: "restore the scroll position" }],
    ["restore", "scroll"],
  );
  assert.equal(forward.get("lib/a.ts"), 1);
});

test("a declaration named after the request beats a caller", async () => {
  const { declarationBonuses } = await loadSubject();
  const bonuses = declarationBonuses(
    [
      { relativePath: "lib/draft-store.ts", content: "export function restoreDraft() {\n  return 1;\n}\n" },
      // A call is not a declaration: no `function` / `const` here.
      { relativePath: "components/Composer.tsx", content: "restoreDraft();" },
    ],
    ["draft", "restore"],
  );
  assert.equal(bonuses.get("lib/draft-store.ts"), 1, "two request words in one name");
  assert.equal(bonuses.get("components/Composer.tsx"), undefined, "a call is not a declaration");
});

test("one matching word in a name is worth half", async () => {
  const { declarationBonuses } = await loadSubject();
  const bonuses = declarationBonuses(
    [{ relativePath: "lib/a.ts", content: "export function getDraft() { return 1; }\n" }],
    ["draft", "restore"],
  );
  assert.equal(bonuses.get("lib/a.ts"), 0.5);
});

test("no usable words answers nothing", async () => {
  const { phraseBonuses, declarationBonuses } = await loadSubject();
  const document = [{ relativePath: "lib/a.ts", content: "const draft = 1;" }];
  assert.equal(phraseBonuses(document, ["draft"]).size, 0, "a single word is not a phrase");
  assert.equal(declarationBonuses(document, ["zzz"]).size, 0);
});

test("a declaration matching a rare word beats one matching a common word", async () => {
  const { declarationBonuses } = await loadSubject();
  const weights = new Map([["probe", 1], ["session", 0.2]]);
  const documents = [
    { relativePath: "lib/probe.ts", content: "export function probeWidget() { return 1; }" },
    { relativePath: "lib/sessions.ts", content: "export function listSessions() { return []; }" },
  ];
  const bonuses = declarationBonuses(documents, ["probe", "session"], { weights });
  assert.ok((bonuses.get("lib/probe.ts") ?? 0) > (bonuses.get("lib/sessions.ts") ?? 0));
  assert.equal(bonuses.get("lib/probe.ts"), 0.5, "one rare word is half of the two-word bar");
});
