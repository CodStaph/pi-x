import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const {
  maybeStartAutoReview,
  scanRunEntries,
  snapshotAutoReviewFiles,
  touchedSourceFiles,
} = await createJiti(import.meta.url).import("./code-review.ts");
const { writeCodeReviewSettings, readCodeReviewSettings } = await createJiti(import.meta.url).import("./subagent-settings.ts");

function toolCall(name, input, id = "c1") {
  return { type: "toolCall", id, name, arguments: input };
}

function messageEntry(role, content) {
  return { type: "message", id: "e1", parentId: null, message: { role, content } };
}

function userEntry() {
  return messageEntry("user", [{ type: "text", text: "do the thing" }]);
}

function customMessageEntry(customType) {
  return { type: "custom_message", customType, content: "review report" };
}

function fakeCtx(entries, sessionId = "sess-1") {
  return {
    cwd: "/tmp/repo",
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => entries,
    },
  };
}

function recordingRuntime() {
  const calls = [];
  return {
    calls,
    runtime: {
      start: async (request) => {
        calls.push(request);
        return { run: { sessionId: "review-1" } };
      },
    },
  };
}

test("only source-file tool calls arm the trigger", () => {
  const calls = [
    toolCall("read", { path: "src/a.ts" }),
    toolCall("write", { path: "notes.md" }),
    toolCall("edit", { path: "src/b.ts", edits: [] }),
    toolCall("bash", { command: "echo hi" }),
    toolCall("bash", { command: "git apply patch.diff" }),
  ];
  assert.deepEqual(touchedSourceFiles(calls), ["src/b.ts", "(patch applied: git apply patch.diff)"]);
  assert.deepEqual(touchedSourceFiles([toolCall("grep", { pattern: "x" })]), []);
  assert.deepEqual(touchedSourceFiles([]), []);
});

test("scanRunEntries reads only the settled run and spots a delivered review", () => {
  // Chronology: a user turn, the review delivered into it, then the fix turn that review started.
  const entries = [
    userEntry(),
    messageEntry("assistant", [toolCall("edit", { path: "src/new.ts" })]),
    customMessageEntry("pi-web:subagent-notification"),
    messageEntry("assistant", [toolCall("edit", { path: "src/fix.ts" })]),
  ];
  // Scanned backward: the delivered review starts the settled run, so the older turn is out of scope.
  assert.deepEqual(scanRunEntries(entries), {
    calls: [toolCall("edit", { path: "src/fix.ts" })],
    reviewDelivered: true,
  });

  const fresh = [userEntry(), messageEntry("assistant", [toolCall("write", { path: "src/fresh.ts" })])];
  assert.deepEqual(scanRunEntries(fresh), {
    calls: [toolCall("write", { path: "src/fresh.ts" })],
    reviewDelivered: false,
  });
});

test("code review settings default off and round-trip through the file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-code-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "agents", "settings.json");

  assert.deepEqual(readCodeReviewSettings(settingsPath), { enabled: false, model: undefined, maxRounds: 2 });

  writeCodeReviewSettings({ enabled: true, model: "openai/gpt-5", maxRounds: 3 }, settingsPath);
  assert.deepEqual(readCodeReviewSettings(settingsPath), { enabled: true, model: "openai/gpt-5", maxRounds: 3 });
  // A minimal edit: unrelated fields survive.
  await writeFile(settingsPath, JSON.stringify({ ...JSON.parse(await readFile(settingsPath, "utf8")), future: 1 }));
  writeCodeReviewSettings({ maxRounds: 1 }, settingsPath);
  const stored = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.equal(stored.future, 1);
  assert.deepEqual(readCodeReviewSettings(settingsPath), { enabled: true, model: "openai/gpt-5", maxRounds: 1 });

  assert.throws(() => writeCodeReviewSettings({ maxRounds: 9 }, settingsPath));
  assert.throws(() => writeCodeReviewSettings({ model: 5 }, settingsPath));
});

test("the trigger starts a background reviewer after a source-changing turn, and stops when disabled", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-code-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "agents", "settings.json");
  const { calls, runtime } = recordingRuntime();
  const entries = [userEntry(), messageEntry("assistant", [toolCall("edit", { path: "src/a.ts" })])];

  await maybeStartAutoReview({ ctx: fakeCtx(entries), runtime, reviewProfileEnabled: () => true, settingsPath });
  assert.equal(calls.length, 0, "off by default");

  writeCodeReviewSettings({ enabled: true }, settingsPath);
  await maybeStartAutoReview({ ctx: fakeCtx(entries), runtime, reviewProfileEnabled: () => true, settingsPath });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].profile, "code-review");
  assert.equal(calls[0].runInBackground, true);
  assert.equal(calls[0].description, "Automatic code review");
  assert.match(calls[0].task, /src\/a\.ts/);
  assert.equal(calls[0].model, undefined, "no override follows the parent model");

  writeCodeReviewSettings({ model: "openai/gpt-5" }, settingsPath);
  await maybeStartAutoReview({ ctx: fakeCtx(entries), runtime, reviewProfileEnabled: () => true, settingsPath });
  assert.equal(calls[1].model, "openai/gpt-5");

  // A turn that only read files reviews nothing.
  await maybeStartAutoReview({
    ctx: fakeCtx([userEntry(), messageEntry("assistant", [toolCall("read", { path: "src/a.ts" })])]),
    runtime,
    reviewProfileEnabled: () => true,
    settingsPath,
  });
  assert.equal(calls.length, 2);
});

test("the review → fix loop is capped per change cycle and resets on a fresh user turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-code-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "agents", "settings.json");
  writeCodeReviewSettings({ enabled: true, maxRounds: 2 }, settingsPath);
  const { calls, runtime } = recordingRuntime();
  const fixTurn = [
    userEntry(),
    customMessageEntry("pi-web:subagent-notification"),
    messageEntry("assistant", [toolCall("edit", { path: "src/a.ts" })]),
  ];
  // A fresh turn resets the cycle even after earlier reviews.
  const freshTurn = [userEntry(), messageEntry("assistant", [toolCall("edit", { path: "src/b.ts" })])];

  await maybeStartAutoReview({ ctx: fakeCtx(freshTurn), runtime, reviewProfileEnabled: () => true, settingsPath });
  await maybeStartAutoReview({ ctx: fakeCtx(fixTurn), runtime, reviewProfileEnabled: () => true, settingsPath });
  await maybeStartAutoReview({ ctx: fakeCtx(fixTurn), runtime, reviewProfileEnabled: () => true, settingsPath });
  assert.equal(calls.length, 2, "review after the fix, then the cap stops the loop");
  await maybeStartAutoReview({ ctx: fakeCtx(fixTurn), runtime, reviewProfileEnabled: () => true, settingsPath });
  assert.equal(calls.length, 2);
  await maybeStartAutoReview({ ctx: fakeCtx(freshTurn), runtime, reviewProfileEnabled: () => true, settingsPath });
  assert.equal(calls.length, 3, "a new user turn starts a new cycle");
});

test("shell redirections and cp/mv count as source writes in the fallback scan", () => {
  const calls = [
    toolCall("bash", { command: "echo 'x' > src/new.ts" }),
    toolCall("bash", { command: "cat > src/a.ts <<EOF" }),
    toolCall("bash", { command: "mv old.ts src/b.ts" }),
    toolCall("bash", { command: "cp x.txt src/c.ts" }),
    toolCall("powershell", { command: "Set-Content src/d.ts 'x'" }),
    toolCall("bash", { command: "curl -o src/e.ts https://x/y" }),
    // Not source files, and verbs without a path: no trigger.
    toolCall("bash", { command: "grep foo > out.txt" }),
    toolCall("bash", { command: "echo note > notes.md" }),
    toolCall("bash", { command: "python gen.py" }),
  ];
  assert.deepEqual(touchedSourceFiles(calls), ["src/new.ts", "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"]);
});

test("the git scan detects files written however they were written", async (t) => {
  const { execSync } = await import("node:child_process");
  const root = await mkdtemp(join(tmpdir(), "pi-web-code-review-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execSync("git init -q", { cwd: root });
  await mkdir(join(root, "src"), { recursive: true });
  const settingsRoot = await mkdtemp(join(tmpdir(), "pi-web-code-review-settings-"));
  t.after(() => rm(settingsRoot, { recursive: true, force: true }));
  const settingsPath = join(settingsRoot, "agents", "settings.json");
  writeCodeReviewSettings({ enabled: true }, settingsPath);
  const { calls, runtime } = recordingRuntime();
  const ctx = (entries) => ({
    cwd: root,
    sessionManager: { getSessionId: () => "sess-git", getEntries: () => entries },
  });
  const userEntry = () => messageEntry("user", [{ type: "text", text: "x" }]);
  const settle = (entries) => () => maybeStartAutoReview({
    ctx: ctx(entries),
    runtime,
    reviewProfileEnabled: () => true,
    settingsPath,
  });

  // A file written by redirection during the run: absent at the snapshot, dirty at settle.
  await snapshotOnly(ctx([userEntry()]));
  await writeFile(join(root, "src", "gen.ts"), "export const a = 1;\n");
  await settle([userEntry(), messageEntry("assistant", [])])();
  assert.equal(calls.length, 1);
  assert.match(calls[0].task, /src\/gen\.ts/);

  // A file already dirty before the run, written again during it: hash delta.
  await writeFile(join(root, "src", "dirty.ts"), "v1\n");
  await snapshotOnly(ctx([userEntry()]));
  await writeFile(join(root, "src", "dirty.ts"), "v2\n");
  await settle([userEntry(), messageEntry("assistant", [])])();
  assert.equal(calls.length, 2);
  assert.match(calls[1].task, /src\/dirty\.ts/);

  // Deleted during the run.
  await snapshotOnly(ctx([userEntry()]));
  await rm(join(root, "src", "dirty.ts"));
  await settle([userEntry(), messageEntry("assistant", [])])();
  assert.equal(calls.length, 3);

  // A read-only run leaves the delta empty: no review.
  const before = calls.length;
  await snapshotOnly(ctx([userEntry()]));
  await settle([userEntry(), messageEntry("assistant", [])])();
  assert.equal(calls.length, before);

  async function snapshotOnly(context) {
    snapshotAutoReviewFiles(context);
  }
});

test("a failing reviewer does not throw and frees the round for retry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-code-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsPath = join(root, "agents", "settings.json");
  writeCodeReviewSettings({ enabled: true }, settingsPath);
  const entries = [userEntry(), messageEntry("assistant", [toolCall("edit", { path: "src/a.ts" })])];
  const broken = { start: async () => { throw new Error("no profile"); } };
  await assert.doesNotReject(() => maybeStartAutoReview({
    ctx: fakeCtx(entries),
    runtime: broken,
    reviewProfileEnabled: () => true,
    settingsPath,
  }));
  // The round was freed, so the next settled turn retries instead of being capped.
  const { calls, runtime } = recordingRuntime();
  await maybeStartAutoReview({ ctx: fakeCtx(entries), runtime, reviewProfileEnabled: () => true, settingsPath });
  assert.equal(calls.length, 1);
});
