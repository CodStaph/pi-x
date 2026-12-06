#!/usr/bin/env node
/**
 * CI mount check (REQ-10, AC-10c): verifies the repository SHIPS the git
 * hooks and the one-click installer. The hooks live in scripts/hooks and
 * propagate with every clone/checkout; `core.hooksPath` is per-clone local
 * state (set by hooks:install), so CI checks the repo-level mount — the
 * files and the installer — and the installer verifies the local mount
 * end to end when a clone runs it.
 *
 * Exits non-zero when the repo-level mount is missing.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const problems = [];

for (const hook of ["commit-msg", "pre-push"]) {
  const hookPath = join("scripts", "hooks", hook);
  if (!existsSync(hookPath)) {
    problems.push(`${hookPath} is missing from the checkout`);
    continue;
  }
  // The exec bit is what makes git run the hook; a checkout without it
  // silently loses the gate. Windows filesystems do not store it (git for
  // Windows runs the hook via its shebang regardless), so the check is
  // POSIX-only — CI runs on ubuntu.
  if (process.platform === "win32") continue;
  if (!(statSync(hookPath).mode & 0o111)) {
    problems.push(`${hookPath} is not executable in this checkout`);
  }
}

if (!existsSync("scripts/install-git-hooks.mjs")) {
  problems.push("scripts/install-git-hooks.mjs (the one-click installer) is missing");
}

if (problems.length > 0) {
  console.error("[pi-web] git hooks are not mounted (REQ-10 AC-10c):");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("  clone then run: npm run hooks:install");
  process.exit(1);
}

console.log("[pi-web] git hooks mounted: commit-msg + pre-push (REQ-10 AC-10c).");
