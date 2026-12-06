#!/usr/bin/env node
/**
 * One-click git-hook mount (REQ-10, AC-10c): points `core.hooksPath` at
 * scripts/hooks so the hooks live in the repository and propagate with every
 * clone — copying into .git/hooks would leave new clones ungated and
 * undetectable. Idempotent: re-running only re-asserts the config.
 *
 * Usage: node scripts/install-git-hooks.mjs   (or npm run hooks:install)
 */
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = process.cwd();
const hooksDir = join(repoRoot, "scripts", "hooks");

function git(...args) {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    // git config --get exits 1 when the key is unset; that is an answer, not a failure.
    return "";
  }
}

const required = ["commit-msg", "pre-push"];
for (const hook of required) {
  const hookPath = join(hooksDir, hook);
  if (!existsSync(hookPath)) {
    console.error(`[pi-web] missing hook: ${hookPath}`);
    process.exit(1);
  }
  if (statSync(hookPath).mode & 0o111) continue;
  // The exec bit is tracked by git; on Windows it is a no-op but git's sh
  // still runs the script via its shebang. Untracked files cannot be
  // chmod'ed through the index — the commit that adds them carries the bit.
  try {
    git("update-index", "--chmod=+x", `scripts/hooks/${hook}`);
  } catch {
    console.log(`[pi-web] note: scripts/hooks/${hook} is not tracked yet — commit it with the exec bit`);
  }
}

const current = git("config", "--get", "core.hooksPath").trim();
if (current !== "scripts/hooks") {
  git("config", "core.hooksPath", "scripts/hooks");
  console.log(`[pi-web] core.hooksPath: ${current ?? "(unset)"} -> scripts/hooks`);
} else {
  console.log(`[pi-web] core.hooksPath already scripts/hooks`);
}

// Verify the mount end to end: git must resolve the hooks from the new path.
const resolved = git("config", "--get", "core.hooksPath");
if (resolved !== "scripts/hooks") {
  console.error(`[pi-web] mount verification failed: core.hooksPath is "${resolved}"`);
  process.exit(1);
}
console.log("[pi-web] hooks mounted: commit-msg + pre-push (REQ-10).");
