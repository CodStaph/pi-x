import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./git-history-tasks.ts");
}

/** One commit in the format scripts/build-retrieval-golden-set.mjs requests. */
function record(hash, subject, ...files) {
  return `\x1e${hash}\x001700000000\x00${subject}\x00\n${files.join("\n")}\n`;
}

test("parses the log format the builder asks git for", async () => {
  const { parseGitLog } = await loadSubject();
  const raw = record("a".repeat(40), "fix(session): keep the tail of the session file", "lib/session-reader.ts", "lib/session-scan.ts")
    + record("b".repeat(40), "feat: add a tab", "components/TabBar.tsx");
  const commits = parseGitLog(raw);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].hash, "a".repeat(40));
  assert.equal(commits[0].subject, "fix(session): keep the tail of the session file");
  assert.deepEqual(commits[0].files, ["lib/session-reader.ts", "lib/session-scan.ts"]);
  assert.deepEqual(commits[1].files, ["components/TabBar.tsx"]);
});

test("a subject keeps its punctuation, including colons and quotes", async () => {
  const { parseGitLog } = await loadSubject();
  const commits = parseGitLog(record("c".repeat(40), 'fix(ui): don\'t clip "two:digit" lists', "lib/markdown.ts"));
  assert.equal(commits.length, 1);
  assert.equal(commits[0].subject, 'fix(ui): don\'t clip "two:digit" lists');
});

test("turns commits into tasks with the changed source files as key files", async () => {
  const { gitHistoryTasks } = await loadSubject();
  const tasks = gitHistoryTasks(
    [
      { hash: "a".repeat(40), timestamp: 2, subject: "fix(session): keep the tail of the session file", files: ["lib/session-reader.ts"] },
      { hash: "b".repeat(40), timestamp: 1, subject: "feat(ui): add a worktree row to the project tree", files: ["components/Sidebar.tsx", "lib/project-tree.ts"] },
    ],
    { exists: () => true },
  );
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].id, `gh-${"a".repeat(8)}`);
  assert.equal(tasks[0].kind, "bug-fix");
  // The conventional prefix is the classification, not part of the prompt.
  assert.equal(tasks[0].prompt, "keep the tail of the session file");
  assert.deepEqual(tasks[0].keyFiles, ["lib/session-reader.ts"]);
  assert.equal(tasks[1].kind, "feature");
  assert.deepEqual(tasks[1].keyFiles, ["components/Sidebar.tsx", "lib/project-tree.ts"]);
  assert.deepEqual(tasks[0].relatedTests, []);
  assert.deepEqual(tasks[0].distractors, []);
});

test("skips bookkeeping commits, tests, docs and data files", async () => {
  const { gitHistoryTasks } = await loadSubject();
  const commits = [
    { hash: "a".repeat(40), timestamp: 9, subject: "chore(deps): bump typescript", files: ["package.json"] },
    { hash: "b".repeat(40), timestamp: 8, subject: "docs(mcp): describe the trust dialog", files: ["docs/agents/mcp-settings.md"] },
    { hash: "c".repeat(40), timestamp: 7, subject: "fix(ci): annotate failures", files: [".github/workflows/ci.yml"] },
    { hash: "d".repeat(40), timestamp: 6, subject: "fix(search): rebuild the session search index", files: ["lib/search.ts", "lib/search.test.mjs", "lib/__tests__/x.ts"] },
    { hash: "e".repeat(40), timestamp: 5, subject: "fix: touch the golden set", files: ["lib/context-retrieval/eval/golden-set.json"] },
    { hash: "f".repeat(40), timestamp: 4, subject: "fix(session): use the incremental scanner", files: ["lib/session-list-scanner.ts"] },
  ];
  const tasks = gitHistoryTasks(commits, { exists: () => true });
  assert.deepEqual(tasks.map((task) => task.id), [`gh-${"d".repeat(8)}`, `gh-${"f".repeat(8)}`]);
  assert.deepEqual(tasks[0].keyFiles, ["lib/search.ts"], "only the implementation file survives");
});

test("a file that no longer exists is not a key file", async () => {
  const { gitHistoryTasks } = await loadSubject();
  const commits = [
    { hash: "a".repeat(40), timestamp: 2, subject: "fix(session): keep the tail of the session file", files: ["lib/gone.ts"] },
    { hash: "b".repeat(40), timestamp: 1, subject: "fix(session): keep the head of the transcript", files: ["lib/present.ts", "lib/gone.ts"] },
  ];
  const tasks = gitHistoryTasks(commits, { exists: (file) => file === "lib/present.ts" });
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].keyFiles, ["lib/present.ts"]);
});

test("a commit that touches too many files is ambiguous and skipped", async () => {
  const { gitHistoryTasks } = await loadSubject();
  const commits = [
    {
      hash: "a".repeat(40),
      timestamp: 1,
      subject: "fix: sweep the whole tree",
      files: ["lib/a.ts", "lib/b.ts", "lib/c.ts", "lib/d.ts"],
    },
  ];
  assert.equal(gitHistoryTasks(commits, { exists: () => true, maxKeyFiles: 3 }).length, 0);
  assert.equal(gitHistoryTasks(commits, { exists: () => true, maxKeyFiles: 4 }).length, 1);
});

test("short and duplicate subjects are dropped, and the limit is respected", async () => {
  const { gitHistoryTasks } = await loadSubject();
  const commits = [
    { hash: "a".repeat(40), timestamp: 4, subject: "fix: tiny", files: ["lib/a.ts"] },
    { hash: "b".repeat(40), timestamp: 3, subject: "fix(session): keep the tail of the file", files: ["lib/a.ts"] },
    { hash: "c".repeat(40), timestamp: 2, subject: "fix(session): keep the tail of the file", files: ["lib/b.ts"] },
    { hash: "d".repeat(40), timestamp: 1, subject: "feat(ui): add the worktree row to the tree", files: ["lib/c.ts"] },
  ];
  const tasks = gitHistoryTasks(commits, { exists: () => true });
  assert.deepEqual(tasks.map((task) => task.id), [`gh-${"b".repeat(8)}`, `gh-${"d".repeat(8)}`]);
  assert.equal(gitHistoryTasks(commits, { exists: () => true, limit: 1 }).length, 1);
});

test("an untyped commit is accepted when its sentence reads like a task", async () => {
  const { gitHistoryTasks } = await loadSubject();
  const tasks = gitHistoryTasks(
    [{ hash: "a".repeat(40), timestamp: 1, subject: "keep the terminal tab alive when the panel collapses", files: ["components/TerminalPanel.tsx"] }],
    { exists: () => true },
  );
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].kind, "bug-fix");
  assert.equal(tasks[0].prompt, "keep the terminal tab alive when the panel collapses");
});
