import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./repo-map.ts");
}

const CHAT_INPUT = `
import { draftStore } from "../lib/draft-store";
import { useState } from "react";
export function ChatInput() {
  const draft = draftStore.read();
  return draft;
}
`;

const DRAFT_STORE = `
export const draftStore = {
  read() { return cache.get("k"); },
};
const cache = new Map();
`;

test("extractDefinitions finds the declarations a file exports or declares", async () => {
  const { extractDefinitions } = await loadSubject();
  const names = extractDefinitions(CHAT_INPUT);
  assert.ok(names.includes("ChatInput"), names.join(","));
  const storeNames = extractDefinitions(DRAFT_STORE);
  assert.ok(storeNames.includes("draftStore"), storeNames.join(","));
  assert.ok(storeNames.includes("cache"), storeNames.join(","));
});

test("extractReferences keeps symbol-shaped identifiers and drops language noise", async () => {
  const { extractReferences } = await loadSubject();
  const refs = extractReferences(CHAT_INPUT);
  assert.ok(refs.includes("draftStore"), refs.join(","));
  assert.ok(!refs.includes("useState"), "framework hooks are ignored as noise");
  assert.ok(!refs.includes("return"), "language keywords are dropped");
  assert.ok(!refs.includes("draft"), "a short lowercase word is not a reference");
});

test("the graph points at the file that defines the symbol", async () => {
  const { buildRepoGraph } = await loadSubject();
  const graph = buildRepoGraph([
    { relativePath: "components/ChatInput.tsx", defines: ["ChatInput"], references: ["draftStore", "cache"] },
    { relativePath: "lib/draft-store.ts", defines: ["draftStore", "cache"], references: [] },
  ]);
  const edge = graph.edges.find((entry) => entry.from === "components/ChatInput.tsx");
  assert.equal(edge?.to, "lib/draft-store.ts");
  assert.ok((edge?.weight ?? 0) >= 1);
});

test("PageRank pushes rank to the defining file a seed references", async () => {
  const { buildRepoGraph, rankRepoMap } = await loadSubject();
  const graph = buildRepoGraph([
    { relativePath: "components/ChatInput.tsx", defines: ["ChatInput"], references: ["draftStore"] },
    { relativePath: "lib/draft-store.ts", defines: ["draftStore"], references: [] },
    { relativePath: "lib/unrelated.ts", defines: ["unrelated"], references: [] },
  ]);
  const ranks = rankRepoMap(graph, {
    personalization: new Map([["components/ChatInput.tsx", 100]]),
  });
  assert.ok((ranks.get("lib/draft-store.ts") ?? 0) > (ranks.get("lib/unrelated.ts") ?? 0));
});

test("PageRank is deterministic and only ranks what is connected to a seed", async () => {
  const { buildRepoGraph, rankRepoMap } = await loadSubject();
  const graph = buildRepoGraph([
    { relativePath: "a.ts", defines: ["alpha"], references: ["beta"] },
    { relativePath: "b.ts", defines: ["beta"], references: [] },
    { relativePath: "c.ts", defines: ["gamma"], references: [] },
  ]);
  const first = rankRepoMap(graph, { personalization: new Map([["a.ts", 1]]) });
  const second = rankRepoMap(graph, { personalization: new Map([["a.ts", 1]]) });
  assert.deepEqual([...first.entries()].sort(), [...second.entries()].sort());
  assert.ok((first.get("b.ts") ?? 0) > 0, "the referenced file inherits the seed's rank");
  assert.equal(first.get("c.ts"), 0, "an unrelated file with no seed earns nothing");
});

test("an empty graph ranks nothing", async () => {
  const { buildRepoGraph, rankRepoMap } = await loadSubject();
  assert.equal(rankRepoMap(buildRepoGraph([])).size, 0);
});
