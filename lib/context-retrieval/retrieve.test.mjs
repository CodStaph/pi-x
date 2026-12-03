import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./retrieve.ts");
}

/** Load a sibling module with the same resolver the subject uses. */
async function createJitiImport(relativePath) {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import(relativePath);
}

function tempDir(t, prefix = "pi-web-retrieve-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, relativePath, content) {
  const target = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function gitRepo(t) {
  const root = tempDir(t);
  execFileSync("git", ["-C", root, "init", "-q"], { stdio: "ignore" });
  return root;
}

function commit(root) {
  execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"], {
    stdio: "ignore",
  });
  execFileSync(
    "git",
    ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init"],
    { stdio: "ignore" },
  );
}

const BODY = Array.from({ length: 30 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n") + "\n";

test("reads a path the user named and marks it untrusted", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/widget.ts", BODY);
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Look at lib/widget.ts and tell me how it works." });
  const snippet = result.snippets.find((entry) => entry.relativePath === "lib/widget.ts");
  assert.ok(snippet, "the explicitly named file is read");
  assert.ok(snippet.reasons.includes("explicit-path"), JSON.stringify(snippet.reasons));
  assert.equal(snippet.untrusted, true);
  assert.equal(snippet.startLine, 1);
  assert.ok(snippet.endLine >= 1);
  assert.match(snippet.hash, /^[0-9a-f]{40}$/);
  assert.ok(snippet.content.startsWith("const line1"));
});

test("a named symbol produces a window around the matching line", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/engine.ts", BODY + "\nexport function resolveWidgetScope() {\n  return 1;\n}\n");
  write(root, "lib/other.ts", BODY);
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Why does `resolveWidgetScope` return the wrong value?" });
  const snippet = result.snippets.find((entry) => entry.relativePath === "lib/engine.ts");
  assert.ok(snippet, "the symbol's file is read");
  assert.ok(snippet.reasons.includes("exact-symbol") || snippet.reasons.includes("content-hit"));
  assert.ok(snippet.startLine <= 31 && snippet.endLine >= 31, `window ${snippet.startLine}-${snippet.endLine} covers the hit`);
});

test("a project guide's file list becomes candidates, still read through the safe layer", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/widget.ts", "export const widget = 1;\n");
  write(root, "lib/widget-store.ts", "export const store = 1;\n");
  write(root, "docs/agents/widgets.md", "# Widgets\n\n## Widget host (`lib/widget.ts`)\n\nThe host lives in `lib/widget.ts` and the store in `lib/widget-store.ts`.\n");
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Where do widgets get registered at startup?" });
  assert.deepEqual(result.guides, ["docs/agents/widgets.md"]);
  const guides = result.candidates.filter((candidate) => candidate.reasons.includes("guide-reference"));
  assert.ok(guides.length > 0, "the guide's references become candidates");
  const paths = result.candidates.map((candidate) => candidate.relativePath);
  assert.ok(paths.includes("lib/widget.ts") || paths.includes("lib/widget-store.ts"));
});

test("never injects a sensitive file, even when the prompt names it", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, ".env", "API_KEY=super-secret-value\n");
  write(root, "config/auth.json", "{ \"token\": \"super-secret-value\" }\n");
  write(root, "lib/app.ts", "export const app = 1;\n");
  commit(root);

  const result = await retrieveContext({
    cwd: root,
    prompt: "Why is the API_KEY in .env ignored, and does config/auth.json hold the token at startup?",
  });
  assert.ok(!result.snippets.some((snippet) => snippet.relativePath === ".env"));
  assert.ok(!result.snippets.some((snippet) => snippet.relativePath === "config/auth.json"));
  assert.ok(result.snippets.every((snippet) => !snippet.content.includes("super-secret-value")));
  // `config/auth.json` is indexable text, so the refusal happens at the read
  // gate and is reported — that is what makes "sensitive recall" measurable.
  assert.ok(
    result.diagnostics.some(
      (diagnostic) => diagnostic.relativePath === "config/auth.json" && diagnostic.reason === "sensitive-file",
    ),
    JSON.stringify(result.diagnostics),
  );
});

test("skips a binary file that carries a text extension", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  fs.writeFileSync(path.join(root, "data.ts"), Buffer.from([0x61, 0x00, 0x62, 0x63]));
  write(root, "lib/app.ts", "export const app = 1;\n");
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "What does data.ts contain, and how is app wired?" });
  assert.ok(!result.snippets.some((snippet) => snippet.relativePath === "data.ts"));
  assert.ok(result.diagnostics.some((diagnostic) => diagnostic.reason === "binary-content"));
});

test("enforces the snippet, per-file and injection caps", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  for (let index = 0; index < 8; index++) {
    write(root, `lib/module${index}.ts`, `${"const widget = 1;\n".repeat(40)}// module ${index}\n`);
  }
  commit(root);

  const result = await retrieveContext({
    cwd: root,
    prompt: "Where is the widget defined?",
    limits: { maxFiles: 4, maxInjectedChars: 400 },
  });
  assert.ok(result.snippets.length <= 10);
  const byFile = new Map();
  for (const snippet of result.snippets) {
    byFile.set(snippet.relativePath, (byFile.get(snippet.relativePath) ?? 0) + 1);
  }
  for (const count of byFile.values()) assert.ok(count <= 2, "at most two snippets per file");
  const injected = result.snippets.reduce((sum, snippet) => sum + snippet.content.length, 0);
  assert.ok(injected <= 400, `injected ${injected}`);
  // `maxFiles` bounds the *snippet* reads; the text-evidence stage reads more
  // heads than that on purpose, so the cap is asserted on what it bounds.
  const snippetFiles = new Set(result.snippets.map((snippet) => snippet.relativePath));
  assert.ok(snippetFiles.size <= 4, `snippet files ${snippetFiles.size}`);
  assert.ok(result.stats.filesRead >= snippetFiles.size);
});

test("an aborted pass reads nothing", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/widget.ts", BODY);
  commit(root);
  const controller = new AbortController();
  controller.abort();

  const result = await retrieveContext({ cwd: root, prompt: "Where is the widget?", signal: controller.signal });
  assert.deepEqual(result.snippets, []);
  assert.equal(result.stats.timedOut, true);
});

test("a prompt with no usable terms returns an empty result", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/widget.ts", BODY);
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "   " });
  assert.deepEqual(result.snippets, []);
  assert.deepEqual(result.candidates, []);
  assert.equal(result.stats.gitAvailable, false, "an empty query does not shell out to git");
});

test("two worktrees never mix content", async (t) => {
  const { retrieveContext } = await loadSubject();
  const base = tempDir(t);
  const one = path.join(base, "one");
  const two = path.join(base, "two");
  fs.mkdirSync(one);
  fs.mkdirSync(two);
  execFileSync("git", ["-C", one, "init", "-q"], { stdio: "ignore" });
  write(one, "lib/widget.ts", "export const widget = 'from one';\n");
  write(two, "lib/widget.ts", "export const widget = 'from two';\n");

  const first = await retrieveContext({ cwd: one, prompt: "lib/widget.ts" });
  const second = await retrieveContext({ cwd: two, prompt: "lib/widget.ts" });
  assert.ok(first.snippets[0].content.includes("from one"));
  assert.ok(second.snippets[0].content.includes("from two"));
});

test("falls back to a bounded directory scan without git", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = tempDir(t);
  write(root, "lib/widget.ts", "export const widgetScope = 42;\n");
  write(root, "lib/unrelated.ts", "export const other = 7;\n");

  const result = await retrieveContext({ cwd: root, prompt: "Where is widgetScope declared?" });
  assert.equal(result.stats.gitAvailable, false);
  const snippet = result.snippets.find((entry) => entry.relativePath === "lib/widget.ts");
  assert.ok(snippet, "the content hit is found without a repository");
  assert.ok(snippet.content.includes("widgetScope"));
});

test("a missing workspace is an empty result, never an error", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = tempDir(t);
  const missing = path.join(root, "gone");
  const result = await retrieveContext({ cwd: missing, prompt: "lib/widget.ts" });
  assert.deepEqual(result.snippets, []);
  assert.equal(result.stats.durationMs >= 0, true);
});

test("a test next to a winning source is offered as a candidate", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/engine.ts", "export function resolveWidgetScope() {\n  return 1;\n}\n");
  write(root, "lib/engine.test.mjs", "import { resolveWidgetScope } from './engine.ts';\n");
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Why does `resolveWidgetScope` return 1?" });
  const test = result.candidates.find((candidate) => candidate.relativePath === "lib/engine.test.mjs");
  assert.ok(test, JSON.stringify(result.candidates));
  assert.ok(test.reasons.includes("test-association"), JSON.stringify(test.reasons));
});

test("a prompt about tests does not demote test files", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/engine.ts", "export const engine = 1;\n");
  write(root, "lib/engine.test.mjs", "import { engine } from './engine.ts';\n");
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "lib/engine.test.mjs fails; is the test correct?" });
  const test = result.candidates.find((candidate) => candidate.relativePath === "lib/engine.test.mjs");
  assert.ok(test);
  assert.ok(!test.reasons.includes("test-file"), "an explicit path is not demoted as a test file");
});

test("the reported stats match the returned snippets", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/widget.ts", BODY);
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "lib/widget.ts" });
  assert.equal(result.stats.injectedChars, result.snippets.reduce((sum, snippet) => sum + snippet.content.length, 0));
  assert.equal(result.stats.filesRead, 1);
  assert.ok(result.stats.bytesRead >= result.snippets[0].content.length);
});

test("a guide's section heading names the file, not just its prose", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/widgit-host.ts", "export const host = 1;\n");
  write(root, "docs/agents/widgits.md", "# Widgits\n\n## Widgit host (`lib/widgit-host.ts`)\n\nNothing else is named here.\n");
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Where is the widgit host created?" });
  const candidate = result.candidates.find((entry) => entry.relativePath === "lib/widgit-host.ts");
  assert.ok(candidate, JSON.stringify(result.candidates));
  assert.ok(candidate.reasons.includes("guide-reference"), JSON.stringify(candidate.reasons));
});

test("a symbol a guide names finds the module that defines it", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  // The doc names the function but never the file.
  write(root, "lib/widgit-registry.ts", "export function registerWidgitHost() {\n  return 1;\n}\n");
  write(root, "docs/agents/widgits.md", "# Widgits\n\n## Widgit host\n\nThe host is created by `registerWidgitHost` at startup.\n");
  commit(root);

  // The pass is deadline-bound, and this test is about the mechanism, not the
  // clock: under CPU load (the full suite runs files in parallel) 800 ms is not
  // enough for the second grep, so give it room.
  const result = await retrieveContext({
    cwd: root,
    prompt: "Where is the widgit host registered at startup?",
    limits: { deadlineMs: 4_000 },
  });
  const candidate = result.candidates.find((entry) => entry.relativePath === "lib/widgit-registry.ts");
  assert.ok(candidate, JSON.stringify(result.candidates));
  assert.ok(candidate.reasons.includes("guide-symbol"), JSON.stringify(candidate.reasons));
});

test("golden-set and evaluation data are never retrieved", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/context-retrieval/eval/golden-set.json", JSON.stringify({ prompt: "widgit host registry" }));
  write(root, "lib/widget.ts", "export const widget = 1;\n");
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "widgit host registry evaluation prompt" });
  assert.ok(!result.candidates.some((entry) => entry.relativePath.startsWith("lib/context-retrieval/eval/")));
});

test("the second stage lifts a file whose content covers the request", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  // Covers two query words and nothing else; its name matches no term.
  write(root, "lib/notes.ts", "// alpha widget notes\nexport const notes = 1;\n");
  // Not named after the request's first word, but its text covers the request.
  write(
    root,
    "lib/engine.ts",
    "export function resolveWidgetRegistryScope() {\n  // alpha widget registry scope resolution\n  return 1;\n}\n",
  );
  commit(root);

  const result = await retrieveContext({
    cwd: root,
    prompt: "Where is the alpha widget registry scope resolved?",
  });
  const ranked = result.candidates.map((entry) => entry.relativePath);
  const engine = result.candidates.find((entry) => entry.relativePath === "lib/engine.ts");
  assert.ok(engine, JSON.stringify(ranked));
  assert.ok(engine.reasons.includes("content-rerank"), JSON.stringify(engine.reasons));
  assert.ok(
    ranked.indexOf("lib/engine.ts") < ranked.indexOf("lib/notes.ts"),
    `engine should outrank the thinner file: ${ranked.join(", ")}`,
  );
});

test("a module a named file imports is offered by the repo map", async (t) => {
  const { retrieveContext } = await loadSubject();
  const { warmRepoMap } = await createJitiImport("./repo-map-cache.ts");
  const root = gitRepo(t);
  write(root, "components/panel.ts", 'import { renderThing } from "../lib/engine-core";\nexport const panel = renderThing;\n');
  write(root, "lib/engine-core.ts", "export function renderThing() {\n  return 1;\n}\n");
  commit(root);

  const cachePath = path.join(tempDir(t), "map.json");
  await warmRepoMap({
    cwd: root,
    files: ["components/panel.ts", "lib/engine-core.ts"],
    cachePath,
    maxScanFiles: 10,
    deadlineMs: 2000,
  });

  const result = await retrieveContext({
    cwd: root,
    prompt: "Why does the panel show the wrong number?",
    repoMapCachePath: cachePath,
  });
  const target = result.candidates.find((entry) => entry.relativePath === "lib/engine-core.ts");
  assert.ok(target, JSON.stringify(result.candidates));
  assert.ok(target.reasons.includes("repo-map"), JSON.stringify(target.reasons));
});

test("snippets prefer six files over three files twice", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  for (let index = 0; index < 8; index++) {
    write(root, `lib/module${index}.ts`, `${"const widget = 1;\n".repeat(40)}// module ${index}\n`);
  }
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Where is the widget defined?" });
  const distinct = new Set(result.snippets.map((snippet) => snippet.relativePath));
  assert.equal(result.snippets.length, distinct.size, "every snippet is a different file");
  assert.ok(distinct.size >= 6, `got ${distinct.size} distinct files`);
});

test("a second window is used when there are fewer files than slots", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  // Two hit blocks further apart than two context windows (±12 lines) merge, and
  // in comments so no declaration matches them: the windows come from the hits.
  const filler = "const unrelated = 1;\n".repeat(40);
  for (const name of ["alpha", "beta"]) {
    write(root, `lib/${name}.ts`, `// widget\n${filler}// widget\n${filler}`);
  }
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Where is the widget defined?" });
  assert.ok(result.snippets.length > 2, `got ${result.snippets.length} snippets from two files`);
  const distinct = new Set(result.snippets.map((snippet) => snippet.relativePath));
  assert.equal(distinct.size, 2, "both files are quoted");
  const perFile = new Map();
  for (const snippet of result.snippets) {
    perFile.set(snippet.relativePath, (perFile.get(snippet.relativePath) ?? 0) + 1);
  }
  for (const count of perFile.values()) assert.ok(count <= 2, "the per-file cap still holds");
});

test("a warm token index answers the content question without git grep", async (t) => {
  const { retrieveContext } = await loadSubject();
  const { warmTokenIndex } = await createJitiImport("./token-index-cache.ts");
  const root = gitRepo(t);
  write(root, "lib/draft-store.ts", "export function loadDraft() {\n  return readDraft();\n}\n");
  write(root, "lib/unrelated.ts", "export const widget = 1;\n");
  write(root, "components/Composer.tsx", "import { loadDraft } from '../lib/draft-store';\n");
  commit(root);

  // Warm to completion: a partial index is never used for a decision.
  for (let pass = 0; pass < 20; pass++) {
    const result = await warmTokenIndex({ cwd: root, files: ["components/Composer.tsx", "lib/draft-store.ts", "lib/unrelated.ts"] });
    if (result.complete) break;
  }

  const result = await retrieveContext({ cwd: root, prompt: "Where is the composer draft stored?" });
  assert.equal(result.stats.contentSource, "index");
  assert.ok(
    result.candidates.some((entry) => entry.relativePath === "lib/draft-store.ts"),
    JSON.stringify(result.candidates),
  );
});

test("an unwarmed workspace keeps using the grep path", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  write(root, "lib/widget.ts", BODY);
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "Where is the widget defined?" });
  assert.equal(result.stats.contentSource, "grep");
});

test("a snippet is anchored on the declaration the request is about", async (t) => {
  const { retrieveContext } = await loadSubject();
  const root = gitRepo(t);
  // The words appear early (a comment), the declaration that answers the request
  // is far below; the window must show the declaration, not the comment.
  const filler = "// unrelated scaffolding\n".repeat(40);
  write(
    root,
    "lib/draft-store.ts",
    `// draft handling for the composer\n${filler}export function restoreDraft() {\n  return readDraft();\n}\n`,
  );
  write(root, "lib/unrelated.ts", "export const widget = 1;\n");
  commit(root);

  const result = await retrieveContext({ cwd: root, prompt: "How is the draft loaded for a chat?" });
  const snippet = result.snippets.find((entry) => entry.relativePath === "lib/draft-store.ts");
  assert.ok(snippet, JSON.stringify(result.snippets.map((entry) => entry.relativePath)));
  assert.ok(
    snippet.startLine <= 42 && snippet.endLine >= 42,
    `window ${snippet.startLine}-${snippet.endLine} covers the declaration at 42`,
  );
  assert.ok(snippet.reasons.includes("declaration"), JSON.stringify(snippet.reasons));
});
