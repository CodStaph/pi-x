import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

/** Read a file with line endings normalized, so the assertions are OS-independent. */
async function readText(filePath) {
  return (await readFile(filePath, "utf8")).replace(/\r\n/g, "\n");
}

/** Stand-in for the Pi `ExtensionAPI` surface this extension uses. */
function makePi() {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  return {
    tools,
    commands,
    handlers,
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    on(name, handler) {
      handlers.set(name, handler);
    },
    exec(command, args, options = {}) {
      return new Promise((resolvePromise) => {
        execFile(command, args, { timeout: options.timeout ?? 60_000, signal: options.signal, env: options.env }, (error, stdout, stderr) => {
          resolvePromise({
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
            killed: Boolean(error && error.killed),
          });
        });
      });
    },
  };
}

function textOf(result) {
  return result.content.map((part) => part.text).join("\n");
}

async function callTool(pi, name, params, cwd) {
  const tool = pi.tools.get(name);
  assert.ok(tool, `tool ${name} is registered`);
  return tool.execute("test-call", params ?? {}, undefined, undefined, { cwd });
}

/** Fire the extension's before_agent_start hook the way the SDK would. */
async function fireBeforeAgentStart(pi, cwd) {
  const handler = pi.handlers.get("before_agent_start");
  assert.ok(handler, "before_agent_start handler is registered");
  await handler(
    { type: "before_agent_start", messageType: "user", prompt: "do it", systemPrompt: "", systemPromptOptions: {} },
    { cwd },
  );
}

/** The auto-checkpoint refs recorded for a workspace, as raw ref names. */
async function autoRefs(repo) {
  return (await git(repo, ["for-each-ref", "--format=%(refname)", "refs/pi/auto/"])).trim().split("\n").filter((r) => r && !r.endsWith("/untracked"));
}

async function untrackedRefs(repo) {
  return (await git(repo, ["for-each-ref", "--format=%(refname)", "refs/pi/auto/"])).trim().split("\n").filter((r) => r.endsWith("/untracked"));
}

const root = await mkdtemp(path.join(os.tmpdir(), "pi-workspace-manager-"));
const main = path.join(root, "repo");
const worktree = path.join(root, "repo-worktrees", "feature");

const pi = makePi();
const { default: workspaceManager, isSensitivePath, autoCheckpointPolicy, approvalPolicy, decideApproval, isDestructiveBashCommand } = await import("../extensions/workspace-manager.ts");
workspaceManager(pi);

before(async () => {
  await mkdir(main, { recursive: true });
  await git(main, ["init"]);
  await git(main, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(main, ["config", "user.email", "test@example.com"]);
  await git(main, ["config", "user.name", "Pi Test"]);
  // Keep the test's own line endings so file assertions are OS-independent.
  await git(main, ["config", "core.autocrlf", "false"]);
  await writeFile(path.join(main, "file.txt"), "base\n");
  await git(main, ["add", "-A"]);
  await git(main, ["commit", "-m", "init"]);
  await mkdir(path.dirname(worktree), { recursive: true });
  await git(main, ["worktree", "add", "-b", "feature", worktree, "main"]);
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("isSensitivePath flags secrets but not templates", () => {
  assert.equal(isSensitivePath(".env"), true);
  assert.equal(isSensitivePath("config/.env.local"), true);
  assert.equal(isSensitivePath("certs/server.pem"), true);
  assert.equal(isSensitivePath("keys/id_ed25519"), true);
  assert.equal(isSensitivePath(".env.example"), false);
  assert.equal(isSensitivePath("docs/README.md"), false);
});

test("workspace_status describes the linked worktree and its base", async () => {
  const result = await callTool(pi, "workspace_status", {}, worktree);
  const text = textOf(result);
  assert.match(text, /mode: linked worktree/);
  assert.match(text, /branch: feature/);
  assert.match(text, /base: main/);
  assert.match(text, /checkpoints: none/);
});

test("workspace_merge checkpoints the worktree and merges it into the base", async () => {
  await writeFile(path.join(worktree, "file.txt"), "changed in worktree\n");

  const result = await callTool(pi, "workspace_merge", { message: "merge feature" }, worktree);
  assert.ok(!result.isError, textOf(result));
  assert.match(textOf(result), /Merged workspace/);
  assert.match(textOf(result), /pre-merge checkpoint: #1/);

  // The base now contains the worktree change, as a two-parent merge commit.
  assert.equal(await readText(path.join(main, "file.txt")), "changed in worktree\n");
  const parents = (await git(main, ["log", "-1", "--format=%P"])).split(" ").filter(Boolean);
  assert.equal(parents.length, 2, "workspace_merge must create a merge commit");

  const checkpoints = await git(main, ["for-each-ref", "--format=%(refname)", "refs/pi/checkpoints/"]);
  assert.match(checkpoints, /refs\/pi\/checkpoints\/[0-9a-f]+\/1/);
  const merges = await git(main, ["for-each-ref", "--format=%(refname)", "refs/pi/merges/"]);
  assert.match(merges, /refs\/pi\/merges\/[0-9a-f]+\/1\/base/);
  assert.match(merges, /refs\/pi\/merges\/[0-9a-f]+\/1\/head/);
});

test("workspace_revert undoes the recorded merge with git revert", async () => {
  const result = await callTool(pi, "workspace_revert", {}, worktree);
  assert.ok(!result.isError, textOf(result));
  assert.match(textOf(result), /Reverted merge/);
  assert.equal(await readText(path.join(main, "file.txt")), "base\n");

  const reverts = await git(main, ["for-each-ref", "--format=%(refname)", "refs/pi/merges/"]);
  assert.match(reverts, /refs\/pi\/merges\/[0-9a-f]+\/1\/revert/);
});

test("workspace_merge refuses sensitive-looking untracked files", async () => {
  await writeFile(path.join(worktree, "wt-only.txt"), "worktree change\n");
  await writeFile(path.join(worktree, ".env"), "TOKEN=secret\n");

  const result = await callTool(pi, "workspace_merge", {}, worktree);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /sensitive/i);
  // The base was not touched.
  assert.equal(await readText(path.join(main, "file.txt")), "base\n");

  await rm(path.join(worktree, ".env"), { force: true });
});

test("workspace_merge auto-syncs the base into the worktree", async () => {
  // Align file.txt with the base and change a separate file, so the sync is clean.
  await writeFile(path.join(worktree, "file.txt"), "base\n");
  await writeFile(path.join(main, "base-only.txt"), "base move\n");
  await git(main, ["add", "-A"]);
  await git(main, ["commit", "-m", "base moves on"]);

  const result = await callTool(pi, "workspace_merge", {}, worktree);
  assert.ok(!result.isError, textOf(result));
  // Both sides landed on the base.
  assert.equal(await readText(path.join(main, "file.txt")), "base\n");
  assert.equal(await readText(path.join(main, "base-only.txt")), "base move\n");
  assert.equal(await readText(path.join(main, "wt-only.txt")), "worktree change\n");
});

test("workspace_merge reports a sync conflict without touching the base", async () => {
  await writeFile(path.join(worktree, "file.txt"), "worktree wins\n");
  await writeFile(path.join(main, "file.txt"), "base wins\n");
  await git(main, ["add", "-A"]);
  await git(main, ["commit", "-m", "conflicting base change"]);

  const before = await git(main, ["rev-parse", "HEAD"]);
  const result = await callTool(pi, "workspace_merge", {}, worktree);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /sync-conflict/);
  assert.equal(await git(main, ["rev-parse", "HEAD"]), before, "base must be unchanged after a sync conflict");
});

test("the /workspace command is registered", () => {
  assert.ok(pi.commands.get("workspace"));
});

// ---------------------------------------------------------------------------
// P1: create / sync / rollback / list / diff / prune (each on its own repo)
// ---------------------------------------------------------------------------

/** Fresh repo with one commit; the worktree is created by workflow_create itself. */
async function makeRepo(name) {
  const repo = path.join(root, name, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, ["init"]);
  await git(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Pi Test"]);
  await git(repo, ["config", "core.autocrlf", "false"]);
  await writeFile(path.join(repo, "file.txt"), "base\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-m", "init"]);
  return { repo };
}

test("workspace_create makes a worktree and records its base", async () => {
  const { repo } = await makeRepo("p1-create");
  const created = await callTool(pi, "workspace_create", { branch: "feature", base: "main" }, repo);
  assert.ok(!created.isError, textOf(created));
  const { ws, worktree, base } = created.details;
  assert.equal(base, "main");
  assert.ok(existsSync(worktree), "worktree path exists");
  assert.equal(await git(repo, ["symbolic-ref", "--short", `refs/pi/workspaces/${ws}/base`]), "main");

  const status = await callTool(pi, "workspace_status", {}, worktree);
  assert.match(textOf(status), /mode: linked worktree/);
  assert.match(textOf(status), /branch: feature/);
  assert.match(textOf(status), /base: main/);
});

test("workspace_sync brings the base branch into the worktree", async () => {
  const { repo } = await makeRepo("p1-sync");
  const created = await callTool(pi, "workspace_create", { branch: "sync", base: "main" }, repo);
  const { worktree } = created.details;

  await writeFile(path.join(repo, "base.txt"), "base\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-m", "base change"]);

  const synced = await callTool(pi, "workspace_sync", {}, worktree);
  assert.ok(!synced.isError, textOf(synced));
  assert.equal(await readText(path.join(worktree, "base.txt")), "base\n");
});

test("workspace_rollback restores tracked files and keeps untracked ones", async () => {
  const { repo } = await makeRepo("p1-rollback");
  const created = await callTool(pi, "workspace_create", { branch: "rollback", base: "main" }, repo);
  const { worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await callTool(pi, "workspace_checkpoint", { label: "v1" }, worktree);
  await writeFile(path.join(worktree, "file.txt"), "v2\n");
  await writeFile(path.join(worktree, "untracked.txt"), "leave me\n");

  const rolled = await callTool(pi, "workspace_rollback", {}, worktree);
  assert.ok(!rolled.isError, textOf(rolled));
  assert.equal(await readText(path.join(worktree, "file.txt")), "v1\n");
  assert.equal(await readText(path.join(worktree, "untracked.txt")), "leave me\n");
});

test("workspace_diff shows committed and uncommitted changes", async () => {
  const { repo } = await makeRepo("p1-diff");
  const created = await callTool(pi, "workspace_create", { branch: "diff", base: "main" }, repo);
  const { worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "committed\n");
  await git(worktree, ["add", "-A"]);
  await git(worktree, ["commit", "-m", "change"]);
  await writeFile(path.join(worktree, "extra.txt"), "uncommitted\n");

  const diff = await callTool(pi, "workspace_diff", { stat: true }, worktree);
  assert.ok(!diff.isError, textOf(diff));
  const text = textOf(diff);
  assert.match(text, /file\.txt/);
  assert.match(text, /extra\.txt/);
});

test("workspace_list and workspace_prune manage recorded refs", async () => {
  const { repo } = await makeRepo("p1-prune");
  const created = await callTool(pi, "workspace_create", { branch: "prune", base: "main" }, repo);
  const { ws, worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await callTool(pi, "workspace_checkpoint", {}, worktree);
  await callTool(pi, "workspace_checkpoint", {}, worktree);

  const listed = await callTool(pi, "workspace_list", {}, worktree);
  assert.match(textOf(listed), new RegExp(`workspace ${ws}`));

  const pruned = await callTool(pi, "workspace_prune", { seq: 1 }, worktree);
  assert.ok(!pruned.isError, textOf(pruned));
  const remaining = await git(repo, ["for-each-ref", "--format=%(refname)", "refs/pi/checkpoints/"]);
  assert.doesNotMatch(remaining, /\/1$/);
  assert.match(remaining, /\/2$/);

  const all = await callTool(pi, "workspace_prune", { all: true }, worktree);
  assert.ok(!all.isError, textOf(all));
  assert.equal(await git(repo, ["for-each-ref", "--format=%(refname)", "refs/pi/checkpoints/"]), "");
});

// ---------------------------------------------------------------------------
// Auto checkpoints (per-turn safety net)
// ---------------------------------------------------------------------------

test("the before_agent_start hook is registered", () => {
  assert.ok(pi.handlers.get("before_agent_start"));
});

test("auto checkpoint: before_agent_start snapshots tracked changes", async () => {
  const { repo } = await makeRepo("auto-1");
  const created = await callTool(pi, "workspace_create", { branch: "auto", base: "main" }, repo);
  const { worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await fireBeforeAgentStart(pi, worktree);

  const refs = await autoRefs(repo);
  assert.equal(refs.length, 1, "one auto checkpoint ref is recorded");
  assert.match(refs[0], /^refs\/pi\/auto\/[0-9a-f]+\/\d+$/);
});

test("auto checkpoint: skipped when nothing tracked changed", async () => {
  const { repo } = await makeRepo("auto-2");
  const created = await callTool(pi, "workspace_create", { branch: "auto2", base: "main" }, repo);
  const { worktree } = created.details;

  await fireBeforeAgentStart(pi, worktree); // clean worktree
  assert.deepEqual(await autoRefs(repo), []);

  // Untracked changes alone are not snapshotted either.
  await writeFile(path.join(worktree, "untracked.txt"), "not tracked\n");
  await fireBeforeAgentStart(pi, worktree);
  assert.deepEqual(await autoRefs(repo), []);
});

test("auto checkpoint: a deleted tracked file is recoverable via rollback", async () => {
  const { repo } = await makeRepo("auto-3");
  const created = await callTool(pi, "workspace_create", { branch: "auto3", base: "main" }, repo);
  const { ws, worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await fireBeforeAgentStart(pi, worktree); // baseline snapshot #1
  await git(worktree, ["rm", "-f", "file.txt"]); // tracked deletion inside the turn

  const rolled = await callTool(pi, "workspace_rollback", { ref: `refs/pi/auto/${ws}/1` }, worktree);
  assert.ok(!rolled.isError, textOf(rolled));
  assert.equal(await readText(path.join(worktree, "file.txt")), "v1\n");
});

test("auto checkpoint: retention keeps the latest N", async () => {
  autoCheckpointPolicy.keepLatest = 2;
  try {
    const { repo } = await makeRepo("auto-4");
    const created = await callTool(pi, "workspace_create", { branch: "auto4", base: "main" }, repo);
    const { worktree } = created.details;

    for (let i = 1; i <= 4; i++) {
      await writeFile(path.join(worktree, "file.txt"), `v${i}\n`);
      await fireBeforeAgentStart(pi, worktree);
    }
    const seqs = (await autoRefs(repo)).map((ref) => Number(ref.split("/").at(-1))).sort((a, b) => a - b);
    assert.deepEqual(seqs, [3, 4], "only the latest two auto checkpoints survive");
  } finally {
    autoCheckpointPolicy.keepLatest = 10;
  }
});

test("workspace_status reports the auto checkpoints", async () => {
  const { repo } = await makeRepo("auto-5");
  const created = await callTool(pi, "workspace_create", { branch: "auto5", base: "main" }, repo);
  const { worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await fireBeforeAgentStart(pi, worktree);

  const status = await callTool(pi, "workspace_status", {}, worktree);
  assert.match(textOf(status), /auto-checkpoints: 1 retained \(latest #1\)/);
  assert.ok(status.details.autoCheckpoints.length === 1);
});

test("rollback in the main checkout needs an explicit ref and refuses --hard", async () => {
  const { repo } = await makeRepo("auto-6");
  await writeFile(path.join(repo, "file.txt"), "v1\n"); // uncommitted — that is what the net snapshots

  await fireBeforeAgentStart(pi, repo); // main-checkout snapshot
  const refs = await autoRefs(repo);
  assert.equal(refs.length, 1);

  await git(repo, ["rm", "-f", "file.txt"]); // the turn deletes a tracked file

  const rolled = await callTool(pi, "workspace_rollback", { ref: refs[0] }, repo);
  assert.ok(!rolled.isError, textOf(rolled));
  assert.equal(await readText(path.join(repo, "file.txt")), "v1\n");

  const hard = await callTool(pi, "workspace_rollback", { ref: refs[0], hard: true }, repo);
  assert.equal(hard.isError, true, "--hard is refused in the main checkout");

  const noRef = await callTool(pi, "workspace_rollback", {}, repo);
  assert.equal(noRef.isError, true, "a seq-less rollback is refused in the main checkout");
});

// ---------------------------------------------------------------------------
// Human approval gate (irreversible operations)
// ---------------------------------------------------------------------------

after(() => {
  // The approval store is process-global; drop it so tests stay independent.
  delete globalThis[Symbol.for("pi:workspace-approvals")];
  approvalPolicy.ttlMs = 10 * 60 * 1000;
});

// A missed decision must fail fast in tests, not after the full 10-minute TTL.
before(() => {
  approvalPolicy.ttlMs = 30_000;
});

/** Poll for the gate's approval frame (the emit is synchronous at gate entry,
 *  but git calls before it can be slow under load). */
async function waitForApprovalFrame(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!gatedFrames.some((frame) => frame.details?.approval) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return lastApprovalOpId();
}

/** Frames recorded while a gated call waits on the human (last one wins). */
let gatedFrames = [];

/** Start a gated call without awaiting it; the gate blocks on the human. */
function startGated(name, params, worktree) {
  gatedFrames = [];
  const tool = pi.tools.get(name);
  assert.ok(tool, `tool ${name} is registered`);
  return tool.execute("test-call", params ?? {}, undefined, (partial) => gatedFrames.push(partial), { worktree: undefined, cwd: worktree });
}

function lastApprovalOpId() {
  const frame = gatedFrames.find((f) => f.details?.approval);
  assert.ok(frame, "the tool emitted an approval frame");
  return frame.details.approval.opId;
}

test("hard rollback waits for human approval and is refused without one", async () => {
  const { repo } = await makeRepo("gate-1");
  const created = await callTool(pi, "workspace_create", { branch: "gate", base: "main" }, repo);
  const { worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await git(worktree, ["rm", "-f", "file.txt"]);
  const call = startGated("workspace_rollback", { hard: true, seq: 1 }, worktree);
  const decided = decideApproval(await waitForApprovalFrame(), "denied");
  const outcome = { result: await call, decided };

  assert.equal(outcome.decided.ok, true);
  assert.equal(outcome.result.isError, true, "refused without approval");
  assert.match(textOf(outcome.result), /human approval/);
  // the branch was NOT moved: later commits remain reachable
  assert.equal(await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), "gate");
});

test("hard rollback proceeds once the human approves", async () => {
  const { repo } = await makeRepo("gate-2");
  const created = await callTool(pi, "workspace_create", { branch: "gate2", base: "main" }, repo);
  const { worktree } = created.details;

  for (let i = 1; i <= 2; i++) {
    await writeFile(path.join(worktree, "file.txt"), `v${i}\n`);
    await fireBeforeAgentStart(pi, worktree);
  }
  const autoRef = (await autoRefs(repo))[0];
  const call = startGated("workspace_rollback", { hard: true, ref: autoRef }, worktree);
  const decided = decideApproval(await waitForApprovalFrame(), "approved");
  const outcome = { result: await call, decided };

  assert.equal(outcome.decided.ok, true, "the human decision is recorded");
  assert.ok(!outcome.result.isError, textOf(outcome.result));
  assert.equal(await readText(path.join(worktree, "file.txt")), "v1\n");
});

test("hard rollback is refused when the human denies", async () => {
  const { repo } = await makeRepo("gate-3");
  const created = await callTool(pi, "workspace_create", { branch: "gate3", base: "main" }, repo);
  const { worktree } = created.details;

  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  const call = startGated("workspace_rollback", { hard: true, seq: 1 }, worktree);
  const decided = decideApproval(await waitForApprovalFrame(), "denied");
  const outcome = { result: await call, decided };

  assert.equal(outcome.decided.ok, true);
  assert.equal(outcome.result.isError, true, "denied: nothing changed");
  assert.equal(await readText(path.join(worktree, "file.txt")), "v1\n");
});

test("a decision is single-use", async () => {
  const outcome = decideApproval("aaaaaaaaaaaa", "approved");
  assert.equal(outcome.ok, false, "unknown opId");

  const { repo } = await makeRepo("gate-4");
  const created = await callTool(pi, "workspace_create", { branch: "gate4", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  const call = startGated("workspace_rollback", { hard: true, seq: 1 }, worktree);
  const opId = await waitForApprovalFrame();
  const first = decideApproval(opId, "approved");
  const second = decideApproval(opId, "approved");
  await call;
  assert.equal(first.ok, true);
  assert.equal(second.ok, false, "the record was consumed by the first decision");
});

test("an approval nobody decides expires", async () => {
  approvalPolicy.ttlMs = 300;
  try {
    const { repo } = await makeRepo("gate-5");
    const created = await callTool(pi, "workspace_create", { branch: "gate5", base: "main" }, repo);
    const { worktree } = created.details;
    await writeFile(path.join(worktree, "file.txt"), "v1\n");
    const call = startGated("workspace_rollback", { hard: true, seq: 1 }, worktree);
    const outcome = await call;
    assert.equal(outcome.isError, true, "expired: refused");
    assert.match(textOf(outcome), /human approval/);
  } finally {
    approvalPolicy.ttlMs = 30_000; // the test default, not the production TTL
  }
});

test("prune --gc waits for human approval", async () => {
  const { repo } = await makeRepo("gate-6");
  const created = await callTool(pi, "workspace_create", { branch: "gate6", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await callTool(pi, "workspace_checkpoint", {}, worktree);

  const call = startGated("workspace_prune", { gc: true, all: true }, worktree);
  const decided = decideApproval(await waitForApprovalFrame(), "approved");
  const outcome = { result: await call, decided };

  assert.equal(outcome.decided.ok, true);
  assert.ok(!outcome.result.isError, textOf(outcome.result));
  assert.equal(await git(repo, ["for-each-ref", "--format=%(refname)", "refs/pi/checkpoints/"]), "");
  assert.equal((await git(repo, ["count-objects", "-v"])).includes("garbage"), true, "gc ran");
});

test("merge with sensitive files waits for human approval", async () => {
  const { repo } = await makeRepo("gate-7");
  const created = await callTool(pi, "workspace_create", { branch: "gate7", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await writeFile(path.join(worktree, ".env"), "SECRET=1\n");

  const call = startGated("workspace_merge", { allowSensitive: true }, worktree);
  const decided = decideApproval(await waitForApprovalFrame(), "approved");
  const outcome = { result: await call, decided };

  assert.equal(outcome.decided.ok, true);
  assert.ok(!outcome.result.isError, textOf(outcome.result));
  assert.equal(await git(repo, ["ls-files", ".env"]), ".env", "the approved merge committed the sensitive file");
});

test("merge with sensitive files is refused without approval", async () => {
  const { repo } = await makeRepo("gate-8");
  const created = await callTool(pi, "workspace_create", { branch: "gate8", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "file.txt"), "v1\n");
  await writeFile(path.join(worktree, ".env"), "SECRET=1\n");

  const call = startGated("workspace_merge", { allowSensitive: true }, worktree);
  await waitForApprovalFrame();
  const outcome = await call;
  assert.equal(outcome.isError, true, "refused without approval");
  assert.equal(await git(repo, ["ls-files", ".env"]), "", "the sensitive file was not committed");
});

// ---------------------------------------------------------------------------
// Bash interception (layer 3 — main-checkout destruction)
// ---------------------------------------------------------------------------

test("destructive command patterns match the dangerous ones", () => {
  for (const command of [
    "rm -rf build",
    "rm important.txt",
    "rm -r notes",
    "rmdir old-dir",
    "git reset --hard",
    "git clean -fdx",
    "git checkout -- .",
    "git rm file.txt",
    "git stash drop",
    "git reflog expire --expire=now --all",
    "git gc --prune=now",
    "git worktree remove ../other",
    "git branch -D feature",
  ]) {
    assert.equal(isDestructiveBashCommand("bash", command), true, command);
  }
  for (const command of [
    "ls -la",
    "git status",
    "git log --oneline -5",
    "cat README.md",
    "echo hello",
    "git diff",
    "node scripts/build.mjs",
  ]) {
    assert.equal(isDestructiveBashCommand("bash", command), false, command);
  }
});

test("powershell destructive patterns", () => {
  assert.equal(isDestructiveBashCommand("powershell", "Remove-Item -Recurse -Force build"), true);
  assert.equal(isDestructiveBashCommand("powershell", "del old.txt"), true);
  assert.equal(isDestructiveBashCommand("powershell", "Get-ChildItem"), false);
});

/** Fire the tool_call handler the way the SDK would. */
async function fireToolCall(toolName, command, cwd) {
  const handler = pi.handlers.get("tool_call");
  assert.ok(handler, "tool_call handler is registered");
  return await handler(
    { type: "tool_call", toolCallId: "tc1", toolName, input: { command } },
    { cwd },
  );
}

test("destructive bash in the main checkout is blocked", async () => {
  const { repo } = await makeRepo("bash-1");
  await writeFile(path.join(repo, "file.txt"), "v1\n");

  const blocked = await fireToolCall("bash", "git reset --hard", repo);
  assert.deepEqual(Object.keys(blocked ?? {}), ["block", "reason"], "blocked with a reason");
  assert.equal(blocked.block, true);
  assert.match(String(blocked.reason), /main checkout/);

  const rmBlocked = await fireToolCall("bash", "rm -rf file.txt", repo);
  assert.equal(Boolean(rmBlocked?.block), true, "rm in the main checkout is blocked");
});

test("the same command is allowed inside a linked worktree", async () => {
  const { repo } = await makeRepo("bash-2");
  const created = await callTool(pi, "workspace_create", { branch: "bash2", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "file.txt"), "v1\n");

  const allowed = await fireToolCall("bash", "rm -rf file.txt", worktree);
  assert.equal(allowed, undefined, "worktree deletions are recoverable by design");

  const escapeBlocked = await fireToolCall("bash", "git -C ../repo reset --hard", worktree);
  assert.equal(Boolean(escapeBlocked?.block), true, "a .. escape targeting the base is blocked");
});

test("destructive bash outside any git repo is allowed", async () => {
  const outside = await mkdtemp(path.join(os.tmpdir(), "pi-wm-nogit-"));
  const allowed = await fireToolCall("bash", "rm -rf whatever", outside);
  assert.equal(allowed, undefined);
});

// ---------------------------------------------------------------------------
// Untracked snapshot (layer 4 — the last data-loss hole)
// ---------------------------------------------------------------------------

test("untracked files are snapshotted before each turn", async () => {
  const { repo } = await makeRepo("untracked-1");
  const created = await callTool(pi, "workspace_create", { branch: "untracked1", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "scratch.txt"), "draft notes\n");

  await fireBeforeAgentStart(pi, worktree);
  const refs = await untrackedRefs(repo);
  assert.equal(refs.length, 1, "one untracked snapshot ref");

  const listing = await git(repo, ["ls-tree", refs[0]]);
  assert.match(listing, /scratch\.txt/, "the snapshot indexes the untracked file");
});

test("sensitive untracked files are never snapshotted", async () => {
  const { repo } = await makeRepo("untracked-2");
  const created = await callTool(pi, "workspace_create", { branch: "untracked2", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "notes.txt"), "ok\n");
  await writeFile(path.join(worktree, "secrets.pem"), "-----BEGIN-----\n");

  await fireBeforeAgentStart(pi, worktree);
  const refs = await untrackedRefs(repo);
  assert.equal(refs.length, 1);
  const listing = await git(repo, ["ls-tree", refs[0]]);
  assert.match(listing, /notes\.txt/);
  assert.doesNotMatch(listing, /secrets\.pem/, "sensitive files must not enter the object database");
});

test("workspace_restore_untracked recreates deleted untracked files", async () => {
  const { repo } = await makeRepo("untracked-3");
  const created = await callTool(pi, "workspace_create", { branch: "untracked3", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "scratch.txt"), "draft notes\n");
  await fireBeforeAgentStart(pi, worktree); // snapshot

  await rm(path.join(worktree, "scratch.txt")); // the turn deletes it

  const restored = await callTool(pi, "workspace_restore_untracked", {}, worktree);
  assert.ok(!restored.isError, textOf(restored));
  assert.equal(await readText(path.join(worktree, "scratch.txt")), "draft notes\n");
});

test("workspace_restore_untracked never overwrites files that still exist", async () => {
  const { repo } = await makeRepo("untracked-4");
  const created = await callTool(pi, "workspace_create", { branch: "untracked4", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "scratch.txt"), "old draft\n");
  await fireBeforeAgentStart(pi, worktree); // snapshot holds "old draft"

  await writeFile(path.join(worktree, "scratch.txt"), "new draft\n"); // the turn edits it

  const restored = await callTool(pi, "workspace_restore_untracked", {}, worktree);
  assert.ok(!restored.isError, textOf(restored));
  assert.equal(await readText(path.join(worktree, "scratch.txt")), "new draft\n", "the turn's edit survives");
  assert.match(textOf(restored), /Skipped \(already exist\)/);
});

test("workspace_restore_untracked in the main checkout needs an explicit ref", async () => {
  const { repo } = await makeRepo("untracked-5");
  await writeFile(path.join(repo, "scratch.txt"), "draft\n");
  await fireBeforeAgentStart(pi, repo);
  const refs = await untrackedRefs(repo);
  assert.equal(refs.length, 1);

  const noArg = await callTool(pi, "workspace_restore_untracked", {}, repo);
  assert.equal(noArg.isError, true, "seq-less restore is refused in the main checkout");

  const restored = await callTool(pi, "workspace_restore_untracked", { ref: refs[0] }, repo);
  assert.ok(!restored.isError, textOf(restored));
  assert.equal(await readText(path.join(repo, "scratch.txt")), "draft\n");
});

test("workspace_status reports untracked snapshots", async () => {
  const { repo } = await makeRepo("untracked-6");
  const created = await callTool(pi, "workspace_create", { branch: "untracked6", base: "main" }, repo);
  const { worktree } = created.details;
  await writeFile(path.join(worktree, "scratch.txt"), "draft\n");
  await fireBeforeAgentStart(pi, worktree);

  const status = await callTool(pi, "workspace_status", {}, worktree);
  assert.ok(!status.isError, textOf(status));
  assert.match(textOf(status), /untracked-snapshots: 1 retained \(latest #1\)/);
  assert.match(textOf(status), /workspace_restore_untracked/);
});

test("retention expires untracked snapshots with their checkpoints", async () => {
  autoCheckpointPolicy.keepLatest = 5;
  try {
    const { repo } = await makeRepo("untracked-7");
    const created = await callTool(pi, "workspace_create", { branch: "untracked7", base: "main" }, repo);
    const { worktree } = created.details;
    for (let i = 1; i <= 5; i++) {
      await writeFile(path.join(worktree, `scratch${i}.txt`), `draft ${i}\n`);
      await fireBeforeAgentStart(pi, worktree);
    }
    const refs = await untrackedRefs(repo);
    assert.equal(refs.length, 5, `snapshots taken: ${refs.length}`);
    await fireBeforeAgentStart(pi, worktree); // #6 expires #1
    const after = await untrackedRefs(repo);
    assert.equal(after.length, 5, "the oldest snapshot is dropped, the latest 5 survive");
    assert.equal(after[0].endsWith("/2/untracked"), true, "#1 is the one that expired");
  } finally {
    autoCheckpointPolicy.keepLatest = 10;
  }
});
