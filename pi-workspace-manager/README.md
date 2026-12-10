# pi-workspace-manager

A Pi extension (no UI) that gives the agent a **checkpoint → merge → revert**
workflow over git worktrees. The agent calls it through natural language; the
tools are registered with `pi.registerTool`.

## Model

- **base** — the local repo's normal checkout and branch.
- **worktree** — a linked `git worktree` where the agent/user edits.
- **checkpoint** — a tracked-only snapshot under an independent ref namespace
  (`refs/pi/checkpoints/<ws>/<n>`), created automatically before every merge.
- **auto checkpoint** — a tracked-only snapshot under `refs/pi/auto/<ws>/<n>`,
  taken automatically before every agent turn (`before_agent_start`). This is
  the safety net: a turn that deletes or rewrites tracked files is always
  recoverable with `workspace_rollback { ref }`. Silent when nothing tracked
  changed; never breaks a turn on failure. Retention: the latest 10 survive,
  anything older than 7 days is dropped (auto checkpoints are the disposable
  kind — a checkpoint worth keeping long-term is a manual one).
- **merge** — `git merge --no-ff` of the worktree branch into the base, always
  a merge commit.
- **revert** — the only base rollback: `git revert -m 1 <merge commit>`.
  `git reset --hard` is never used on the base.

## Install

```
pi install ./pi-workspace-manager          # local
pi install npm:pi-workspace-manager        # if published
pi install git:github.com/<you>/pi-workspace-manager
```

Or try it for one run: `pi -e ./pi-workspace-manager`.

## Tools

| Tool | Purpose |
|---|---|
| `workspace_status` | Repo/worktree/base branch, dirty state, checkpoints and recorded merges. |
| `workspace_create` | Create a linked worktree (`git worktree add -b`) and record `refs/pi/workspaces/<ws>/base`. |
| `workspace_sync` | Bring the base branch into the worktree (`git merge --no-ff`); aborts on conflict. |
| `workspace_checkpoint` | Manual tracked-only checkpoint (also created automatically before merges). |
| `workspace_diff` | Committed changes since the base/another target, uncommitted changes, and untracked files. |
| `workspace_merge` | Pre-merge checkpoint → commit the worktree → sync the base in → `merge --no-ff` into the base. |
| `workspace_revert` | `git revert -m 1` a recorded merge on the base. |
| `workspace_rollback` | Restore tracked files to a checkpoint (default, no branch move), or move the branch with `hard=true`. In a linked worktree any checkpoint works; in the main checkout only an explicit ref is accepted (never `--hard`). |
| `workspace_list` | List every recorded workspace, its base, checkpoint ids and merge ids. |
| `workspace_prune` | Delete checkpoint/merge refs (`seq`, explicit `refs`, or `all`), optionally `git gc`. |

A `/workspace` command exposes the same operations to the TUI:
`/workspace status | create <branch> [base] | sync [base] | checkpoint [label] |
diff [target] [--stat] | merge [message] | revert [seq] |
rollback [seq] [--hard] | list | prune <seq|all>`.

## Typical flow

1. Create the worktree through the tool (or pi-web's worktree switcher):
   `workspace_create({ branch: "feature", base: "main" })`.
2. Run Pi with the returned worktree path as the session cwd and edit there.
3. Optionally `workspace_sync` / `workspace_diff` to review.
4. Ask the agent to merge, or call `workspace_merge`. It:
   - snapshots tracked changes into a pre-merge checkpoint;
   - commits tracked + new non-ignored files (refusing sensitive-looking ones);
   - merges the base into the worktree first (conflicts are resolved in the
     worktree; the base is never touched on conflict);
   - merges the worktree into the base with `--no-ff`.
5. If the merge turned out wrong, call `workspace_revert` (optionally with the
   merge `seq` from `workspace_status`); to discard worktree edits instead, use
   `workspace_rollback`.

## Refs written

```
refs/pi/workspaces/<ws>/base                     # symbolic ref to the base branch
refs/pi/checkpoints/<ws>/<n>           # manual checkpoints
refs/pi/auto/<ws>/<n>                  # per-turn auto checkpoints (auto-expired)
refs/pi/merges/<ws>/<n>/base
refs/pi/merges/<ws>/<n>/source
refs/pi/merges/<ws>/<n>/head
refs/pi/merges/<ws>/<n>/revert
```

`<ws>` is a hash of the shared git dir plus the worktree branch, so it is
stable and derivable from the cwd. Manual checkpoint/merge refs have no
retention cap; use `workspace_prune` (or delete refs manually) to reclaim
space. Auto checkpoints expire on their own: the latest 10 survive, anything
older than 7 days is dropped.

## Safety

- All git commands run via `pi.exec("git", argv)` — never through a shell.
- The base must be clean before a merge or revert.
- Sensitive-looking untracked/modified files (`.env`, `*.pem`, `id_rsa*`, …)
  are refused unless `allowSensitive` is true; `.env.example`-style templates
  are allowed.
- Checkpoints contain tracked changes only; untracked files are never captured.
- Conflicts abort and leave the base unchanged.
- Every agent turn starts with a tracked-only auto checkpoint (`before_agent_start`),
  so a turn that deletes or rewrites tracked files is always recoverable — pass
  the ref listed by `workspace_status` to `workspace_rollback`. This is what
  makes agent autonomy safe: tracked-file deletions are never permanent.
- Untracked files are snapshotted the same way (layer 4): before each turn they
  are hashed into git blobs and indexed under
  `refs/pi/auto/<ws>/<seq>/untracked` via a throwaway index — the real index is
  never touched. `workspace_restore_untracked` (no args = latest) recreates
  untracked files a turn deleted; files that still exist are never overwritten.
  Sensitive-looking untracked files are never snapshotted, and an over-cap
  worktree is skipped rather than half-snapshotted. Retention (`keepLatest`)
  drops the oldest auto refs — tracked and untracked kinds together.

### Bash interception (the last bypass path)

Raw `bash`/`powershell` can bypass the workspace tools. The extension blocks
destructive commands (`rm`, `rmdir`, `git reset --hard`, `git clean -fdx`,
`git checkout -- .`, `git rm`, `git stash drop`, `git reflog expire`, `git gc`,
`git worktree remove`, `git branch -D`, `Remove-Item -Recurse -Force`, …)
**when they target the main checkout** — from the main checkout itself, via an
absolute path, or via a `..` escape (`git -C ../base reset --hard`). The
agent sees the block reason and uses the workspace tools instead. Inside a
linked worktree the same commands stay allowed: the per-turn auto checkpoint
makes deletions there recoverable by design.

### Human approval for irreversible operations

Three operations are genuinely irreversible and wait for a human decision
before running (fail-closed: nobody decides inside the TTL, nothing runs):

- `workspace_rollback { hard: true }` — later commits become unreachable;
- `workspace_prune { gc: true }` — checkpoint objects are physically destroyed;
- `workspace_merge { allowSensitive: true }` — secrets enter history forever.

While a gated tool waits it streams an update frame carrying
`details.approval { opId, kind, detail }`; pi-web renders the approval card
from it, and `/workspace approve <opId>` / `/workspace deny <opId>` work in
the TUI. Decisions are single-use (the record is consumed on read) and
bound to the operation content, so an approved op cannot be replayed.
The store is one `globalThis[Symbol.for("pi:workspace-approvals")]` map —
the extension, the pi-web route (`POST /api/workspace/approvals`) and the
commands all run in the same server process.

## Test

```
node --experimental-strip-types --test test/workspace-manager.test.mjs
```

The test drives the tools against a real temporary git repo and a linked
worktree (create, sync, merge, revert, rollback, diff, list, prune,
sensitive-file refusal, base auto-sync, sync conflict).
