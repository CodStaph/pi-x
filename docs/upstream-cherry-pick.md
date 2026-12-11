# Upstream porting candidates (route C)

Formerly "upstream cherry-pick candidates": since the 2026-11-12 rewrite the
cherry-pick is only one of two routes (see "Runbook for one change").

Status: **in progress, and the basis changed again on 2026-12-08.** This
replaces the full-sync plan for v0.12.2; see "why not a merge" below. Ported
commits land on `main` as normal commits, each one carrying its upstream sha.

**Read this first — upstream rewrote its history.** `git merge-base HEAD
upstream/main` returns nothing: 0 shared commits, and `upstream/main`'s root
commit is `9f6d9a2f` (`fix: restore queued messages destroyed by Stop abort
(#1576)`, 2026-11-12). Everything before that date — every sha in the tables
below, and the `v0.12.2` this fork was synced from — is no longer an ancestor
of `upstream/main`. Consequences:

- `git cherry-pick <sha>` against `upstream/main` no longer works, and
  `git merge upstream/main` is not "a big conflict" but an unrelated-histories
  merge.
- A recorded sha still *exists* as an object (tags and previously fetched
  commits are kept), so the tables remain a record of what landed. Do not
  re-pick them.
- Porting is now a **file-level** comparison against a tag: `git diff HEAD
  v0.21.0 -- <path>`, re-implemented against the fork's own structure.

## Why not a merge

`git merge v0.12.2` into `de2d8ef` produced **99 conflicting files** (78 both
modified, 13 deleted upstream but modified here, 6 the reverse, 2 added on both
sides). The five runtime files alone carry 56 conflict hunks
(`lib/rpc-manager.ts` 9, `hooks/useAgentSession.ts` 10,
`components/ChatInput.tsx` 11, `components/AppShell.tsx` 25,
`lib/session-reader.ts` 1).

Two facts changed the calculus at v0.12.2 (2026-10-16):

1. **The fork was ahead on the SDK**: upstream v0.12.2 pinned pi 1.2.0 while
   this fork ran 1.3.0. A merge would *downgrade* the dependency and force us to
   hand-restore it, while the upstream work in 0.11/0.12 is pi-web's own
   (transcript notices, catalog first message, subagent codemode/MCP extensions,
   signature stripping) rather than SDK adaptation.
2. Most of what 0.11/0.12 adds is UI the fork has already declined
   (ChatMinimap, SessionSearch, sidebar explorer), so a full merge would
   re-introduce conflicts that `test/merge-guards/` exists to catch.

Route C kept the useful fixes at zero merge surface.

### The 2026-12-08 re-measurement

Both facts above are now stale, and the route-C surface is far larger:

Both dependency gaps are now closed:

- **The SDK is level again (2026-12-12).** Upstream's `aae0aa37` + `984e904a`
  bumped pi 1.8.0 → 1.9.1; this fork took the same bump the same day (all eight
  `@earendil-works/*` packages, direct four pinned `^1.9.1`). 1.9.0 forced the
  codemode self-test's stub ExtensionAPI to gain `on`/`getActiveTools`,
  `CODEMODE_INLINE_BUDGET_DEFAULT` to follow `SETTINGS_DEFAULTS` (0), and the
  Google AI Ultra sign-in's `info` events to stream as notices with links
  (`lib/oauth-login-text.ts` localizes pi's built-in sign-in lines); 1.9.1 is
  zero-code.
- **Next is level (2026-12-12).** Upstream's `5f922fe1` bumped Next to
  **16.5.1** with no config changes ("Next 16.5 drops no option this config
  uses"), and this fork took the same bump the same day: next + eslint-config-next
  16.3.8 → 16.5.1, react/react-dom → ^19.3.1, undici 8.11.0 → 8.12.4 (nine high
  advisories closed).
- **Every runtime file the plan counted on has been restructured, on both
  sides.** Upstream split the wrapper into `upstream/lib/agent-session-wrapper.ts`
  (2485 lines) + `upstream/lib/agent-events.ts`, leaving an 1110-line
  `lib/rpc-manager.ts`; this fork split it into a 210-line
  `lib/rpc-manager.ts` + `lib/session/*` and has no `agent-session-wrapper.ts`
  at all. Neither refactor is the other's.
- **Tree-level divergence** (`git diff HEAD upstream/main --shortstat`): 1569
  files, +125,620 / −108,631 lines. Of the 966 files both trees contain, 561
  (58%) differ and 405 are identical. Upstream alone moved 884 files
  (+81,474 / −16,513) between `v0.12.2` and `v0.21.0`.
- **Three subsystems the fork does not have at all**, each with an upstream
  ADR: side sessions (ADR 0007), web plugins (ADR 0008), in-place text editing
  (ADR 0009).

## Runbook for one change

The file-level route is the default since the 2026-11-12 rewrite; cherry-pick
applies only to a sha that is still an ancestor of the branch being picked from.

```bash
# 0. which route is available?
git merge-base --is-ancestor <sha> upstream/main && echo cherry-pick || echo file-level

# A. file-level (the default)
git diff HEAD v0.21.0 -- <path>     # what upstream has, against what we have
# re-implement against the fork's structure, then run the gates below

# B. cherry-pick (only for a sha that is still an ancestor)
git cherry-pick -n <sha>            # no commit yet, review the conflicts
# resolve: keep both sides where they touch different concerns, and record the
# reasoning in the commit message (the next merge will read it)

# gates, either route
node --experimental-strip-types --test <touched tests>
node node_modules/typescript/bin/tsc --noEmit
npm test && npm run lint
git commit                          # message: upstream subject + "Cherry-picked from ..." + conflict notes
git log -1 --format=%h              # read the landed sha, then add the row below
```

The "landed as" sha can only be filled in *after* the code commit exists; a
guessed sha has been wrong twice now, so this table is updated in a follow-up
commit, never alongside the code.

A Windows-only failure in a POSIX-facing test is fixed with
`{ skip: process.platform === "win32" ? "…" : false }`, not by weakening the
assertion.

## Ported

Every sha below records what landed; none of them is a pointer into the current
`upstream/main` (see the status block). To find the same change again, go by
subject — `git log --all --grep='<subject>'`, or read it off the tag diff.

| upstream | landed as | note |
|---|---|---|
| `cf3ebfb` fix(security): rotate preview-mode secrets at startup | `23929fb` | closed a proxy bypass (`x-prerender-revalidate` skipped `proxy.ts`). Conflicts: kept the fork's `network-exposure-warning` module instead of upstream's inline copy; skipped the read-only-directory test on Windows. |
| `6425d0d` perf(server): start the pi SDK import at startup | `e515054` | auto-merged. Note: `lib/migrations` already imports `getAgentDir`, so the SDK is loaded during register() anyway; the warm-up makes that independent of the accident. Fixing the ratchet's blind spots (lazy imports, root files) raised its baseline to 73 / 92 / 25. |
| `8e602ca` fix(sessions): discover external session files without manual refresh | `b1c2ef9` | scanner series 1/2: filename-only membership check, at most once per second. |
| `1a94341` perf(sessions): rescan only the appended tail of a growing session file | `6ad7260` | scanner series 2/2. Resume points (inode, offset, header+tail hash, running totals); index writes throttled to 5 s. Fork work: `compactionCount` threaded through `ScanTotals`/`foldEntry`/`ResumePoint` (upstream has no such count), `INDEX_FORMAT_VERSION` stays 2 because a resume point is optional. |
| `3ff7e1d` fix(terminal): keep input alive when the phone keyboard collapses the panel | `41a7514` | rows ≥ 1 accepted and clamped to 2 on both sides. |
| `11c2aa2` fix(worktrees): group a bare clone's worktrees under the clone | `80f8f42` | `repoRootFromCommonDir()` walks up to the owning checkout. |
| `a3a158a` fix(models): list models in pi's /model order | `cc23998` | new `orderSelectorModels()`; conflicts needed both test blocks and the fork's `buttonTitle` restored for its aria-label. |
| `37d4045` fix(sw): don't hold static responses behind the cache write | `46c325c` | clean apply; the response no longer waits for the cache write. |
| `8347ea5` fix(markdown): stop clipping two-digit ordered list numbers | `c65a8ae` | adapted: padding rule in `app/native-theme.css`, `MarkdownBody`'s `ol` sets `--ol-marker-digits`. |
| `6d4d6b5` fix(markdown): render emphasis next to CJK punctuation | `2996447` | adds the `remark-cjk-friendly` devDependency (lock updated, tauri pin still passes). |
| `8b9a084` fix(http): give connect attempts the CLI's two-second window | `7931cf4` | clean apply. |
| `4c0077b` fix(http): keep proxied HTTP origins on CONNECT tunnels | `9947cfd` | clean apply; `httpIdleTimeoutMs` now matches tunnelled requests. |
| `650d7a3` fix(http): apply settings' httpIdleTimeoutMs to the Web UI | `be6ad0a` | auto-merged into `instrumentation-node.ts` beside the migrations hook. Windows: the new `defaultAgentDir` test skips `file:///tmp/agent` (no drive letter ⇒ `fileURLToPath` rejects it). |
| `6f2b4f0` fix(subagents): reject resume with new-session options | `94020ca` | clean apply; `model`/`thinking`/`max_turns`/`inherit_context`/`input_files`/`isolation` are refused on resume instead of silently ignored. |
| `81e5b03` fix(markdown): bound table cells so long content wraps | `898d5b9` | adapted: upstream edits `app/globals.css`, which must stay byte-identical here, so the rule lives in `app/native-theme.css`. Its e2e scenario is **not** ported (unverifiable locally, CI logs unreadable). |
| `341ada5` fix(subagents): refuse to resume a subagent whose folder is gone | `ce0065d` | same check as `send()`'s, made in `resume()` because it prompts the SDK session directly. Docs hunk kept ours (it bundles other commits). |
| `b8ef31e` fix(tools): keep the sanitized bash off unless named | `5827f6e` | the fork's `bash` extension lacked `defaultActive: false`, so it came back in every session whatever `defaultTools` left out. Only the test's import block conflicted. |
| `5fd1e67` fix(chat): retry banner / t-s / history window after session switches | `fa7296a` | **partial**: #988, #877, #896 ported; #1031 needs upstream's #1058 `refreshContextUsage` refactor and is dropped. ChatWindow keeps the fork's per-session window memory and adopts the sentinel state beside it. |
| `8f3a71e` perf(sessions): omit provider signatures from browser payloads | `71f40bc` | signature strip runs *before* the fork's `slimToolResultMessage` projection (upstream's separate block would have skipped it), in both the wire and `entryToUiMessage`; non-assistant `message_start` now carries only its role. `isMessageGroupAnchor` left unimported — its users are later v0.12 commits that are not ported. |
| `921c92ab` fix: never cut an emoji in half (#2052) | `79b609c0` | new `lib/text-cut.ts` (`sliceText`/`shortenText`), an eslint rule against unit cuts with an ellipsis, every display cut routed through it; `session-search.test.mjs` loads through jiti like the other lib tests. |
| `75c6616c` fix(markdown): bracket display math in blockquotes (#2059) | `79b609c0` | `splitBlockquote` in `normalizeDisplayMath`; clean apply to the fork's `lib/markdown.ts`. |
| `f38ade53` fix(markdown): map notation out of Windows path detection (#2009) | `79b609c0` | clean apply; the fork already had `replaceNotPrecededBy`. |
| `70976fbe` fix(markdown): a reply opening with `---` keeps its text (#2011/#2012) | `79b609c0` | chat messages drop `remark-frontmatter`; file previews split real metadata via the new `splitMarkdownMetadata()` in `lib/frontmatter.ts`. |
| `88c1b61d` fix(chat): running tool card neutral until its final result (#2064) | `79b609c0` | adapted to the fork's `ToolCallBlock` (no clocks): `pending = result === undefined`, card/divider/status icon go neutral, `data-tool-state` added. |
| `38d3f6b9` fix(chat): keep the reading position when loading older messages (#2046) | `79b609c0` | both effects become layout effects plus a scroll listener that follows the reader while a page is in flight. |
| `dcf03bf2` fix(viewport): pinch-zoom pan (#2006) | `79b609c0` | the `html[data-zoomed]` rule lives in `app/native-theme.css` (globals.css must stay byte-identical); the hook sets the attribute; mobile picker measures the visual viewport. |
| `efa014e8` fix(chat): the truncation notice's Compact button compacts again (#1995) | `79b609c0` | stale-closure fix, one line. |
| `85b0621e` fix(skills): a skill linked in from any folder is toggleable (#2003) | `79b609c0` | the PATCH takes `cwd`, loads the skills for it (the loader is the allow-list), and reports read-only files as 409 `read_only`; `skillToggleError` localizes it. |
| `17d7d879` fix(composer): Enter sends on a phone (#1993) | `79b609c0` | `useEnterSendMode` gains `unset` + `effectiveEnterSendMode` (device default: Ctrl/Cmd+Enter on a phone); the composer stops forcing the send shortcut on mobile. |

## Candidates

"drifted" counts files the manifest already tracks (a merge surface); a high-risk
hit means the port needs care, not that it is wrong. `feat`, `style`, `docs` and
`chore` commits are not listed — most of them are declined UI or dependency work
the fork already has.

These tables were measured against the pre-rewrite history (upstream ≤
`v0.12.2`, 2026-10-15). They are kept because the *subjects* are still the
ranked list of what to look for, but the shas, file counts and "drifted" numbers
cannot be recomputed against `upstream/main`: re-measure a row with
`git diff HEAD v0.21.0 -- <files>` before relying on it.

**2026-12-12 — the drift ledger is clear and v0.22.1 is ported.**
`npm run drift` reported seven fork-owned files past the medium threshold that
`scripts/fork-ownership.json` did not track (AgentsConfig, subagent-settings,
the subagent settings route, subagent-extension, the login SSE route, api-types,
subagents) — all fork features living in upstream-shared files; they are
registered now, so the auto-push policy can block on them again. The release-notes
fixes of v0.22.1 landed as `79b609c0` (R2.33, rows above); the desktop shell
moved to 0.9.1 as `8de09f69` (R2.34) — its Rust code is unchanged between the
shell's v0.8.9 and v0.9.1 tags, so that was a version-bump-only upgrade.

## Security

| sha | date | subject | files | drifted |
|---|---|---|---|---|
| `cf3ebfb` | 2026-10-08 | fix(security): rotate preview-mode secrets at startup to close proxy auth bypass | 3 | 0 |

## Data integrity

| sha | date | subject | files | drifted |
|---|---|---|---|---|
| `5fd1e67` | 2026-10-09 | fix(chat): retry banner, context %, t/s and history window after session switches (#988, #1031, #877, #896) (#1114) | 10 | 3 (3 high) |

## Crash / hang / resource

| sha | date | subject | files | drifted |
|---|---|---|---|---|
| `ac54e01` | 2026-10-15 | fix(files): find a changed file's own repository for its diff (#1236) | 2 | 0 |
| `bf0730c` | 2026-10-15 | fix(files): stop overflowing panel tabs from being clipped (#1225) (#1242) | 3 | 1 |
| `e2ea7da` | 2026-10-07 | fix(markdown): preserve code backgrounds across theme changes (#1060) | 5 | 1 |

## Performance

| sha | date | subject | files | drifted |
|---|---|---|---|---|
| `1a94341` | 2026-10-15 | perf(sessions): rescan only the appended tail of a growing session file (#1259) (#1264) | 4 | 0 |
| `8f3a71e` | 2026-10-15 | perf(sessions): omit provider signatures from browser payloads (#1193) | 12 | 1 |
| `feb40f6` | 2026-10-14 | perf(settings): stop reloading every extension per provider and skills request (#1226) | 19 | 1 (1 high) |
| `3d1ac41` | 2026-10-14 | perf(chat): render long expanded thinking in pieces (#1196) | 8 | 1 (1 high) |
| `e8d91ef` | 2026-10-11 | perf(chat): re-render only the streaming reply per chunk (#1191) | 10 | 3 (3 high) |
| `046bc67` | 2026-10-11 | perf(chat): load Prism languages on demand (#1183) | 8 | 2 (1 high) |
| `b2b6a45` | 2026-10-11 | perf: image caching, subagent relation cache, view-cache sizing, deferred code highlighting (#1181) | 12 | 3 (1 high) |
| `b73fdeb` | 2026-10-11 | perf(sessions): rebuild the list once per finished run (#1177) | 5 | 2 (2 high) |
| `a952ed5` | 2026-10-11 | perf: streaming markdown, session list payload, push title, SSE image echo (#1176) | 15 | 3 (1 high) |
| `6425d0d` | 2026-10-09 | perf(server): start the pi SDK import at startup, not on the first request (#964) (#1117) | 2 | 0 |
| `80cd55e` | 2026-10-07 | perf(sidebar): replace SMIL spinner with compositor-friendly CSS animations (#1042) | 2 | 1 (1 high) |

## Remaining fixes (first 20 of 57, least entangled first)

| sha | date | subject | files | drifted |
|---|---|---|---|---|
| `8b9a084` | 2026-10-15 | fix(http): give connect attempts the CLI's two-second window (#1261) | 1 | 0 |
| `6742182` | 2026-10-09 | fix(build): keep .claude worktrees out of Tailwind's source scan | 1 | 0 |
| `f722a5d` | 2026-10-09 | fix(settings): scroll the general page across the dialog's full width | 1 | 0 |
| `84aa8d7` | 2026-10-15 | fix(worktree): focus the branch field when the create form swaps in over a filtered list (#1203) | 2 | 0 |
| `4c0077b` | 2026-10-15 | fix(http): keep proxied HTTP origins on CONNECT tunnels so httpIdleTimeoutMs applies | 2 | 0 |
| `37d4045` | 2026-10-08 | fix(sw): don't hold static responses behind the cache write (#1089) | 2 | 0 |
| `81e5b03` | 2026-10-07 | fix(markdown): wrap long table cells without squeezing wide tables (#1056) | 2 | 0 |
| `b8ef31e` | 2026-10-15 | fix(tools): keep bash off when defaultTools leaves it out (#1235) (#1245) | 3 | 0 |
| `c5555cd` | 2026-10-15 | fix(subagents): keep a settled run findable by the id it was given (#1198) | 3 | 0 |
| `341ada5` | 2026-10-14 | fix(subagents): refuse to resume a subagent whose folder is gone (#1202) | 3 | 0 |
| `5abdee3` | 2026-10-11 | fix(cli): exit when the event loop drains after the server probe (#1174) (#1179) | 3 | 0 |
| `650d7a3` | 2026-10-09 | fix(http): apply settings' httpIdleTimeoutMs to the Web UI (#1127) | 3 | 0 |
| `6f2b4f0` | 2026-10-04 | fix(subagents): reject unsupported resume option overrides | 3 | 0 |
| `7a416ce` | 2026-10-11 | fix(audio): suspend the completion-sound context while idle (#1157) (#1178) | 4 | 0 |
| `496611c` | 2026-10-07 | fix(subagents): keep turn limits and terminal outcomes at the SDK boundary (#1093) | 4 | 0 |
| `fb6df88` | 2026-10-09 | fix(subagents): let the profile decide the spawn parameters (#1138) | 7 | 0 |
| `0368401` | 2026-10-14 | fix(subagents): size input_files by the child model's context window (#1199) | 8 | 0 |
| `ce5c08c` | 2026-10-08 | fix(sidebar): keep the drag ghost clear of the drop line | 8 | 0 |
| `c713fca` | 2026-10-15 | fix(file-viewer): keep the line-number gutter pinned and ease the code font (#1200) | 2 | 1 (1 high) |
| `3ff7e1d` | 2026-10-11 | fix(terminal): keep input alive when the phone keyboard collapses the panel (#1160) | 2 | 1 |

## Assessed and rejected (route C, first pass)

Three candidates from the table above were examined and dropped. None of them was
a matter of effort — each one fails a different applicability check, which is why
that check comes before the cherry-pick.

| upstream | why it does not apply |
|---|---|
| `1a94341` perf(sessions): rescan only the appended tail | **Depends on earlier v0.11/0.12 refactors.** 513 changed lines against a scanner whose index format was rebuilt upstream (`INDEX_FORMAT_VERSION` 1 there vs 2 here), and the resume logic assumes fields those commits added. Porting it alone yields a half-migrated index. Port the scanner series as a unit, or not at all. |
| `ac54e01` fix(files): find a changed file's own repository for its diff | **The fork's route is not upstream's.** `app/api/git/diff/route.ts` came from `6e0b9d1 feat(explorer): complete quick changes viewer`; upstream's test file never existed here (`git log --diff-filter=D` is empty), so the fix targets a different implementation. |
| `f722a5d` fix(settings): scroll the general page across the dialog's full width | **Already solved differently.** The fork's General tab is a two-column grid above 880px with `max-width: none` (app/native-theme.css), so the scrollbar is already at the dialog edge; upstream's `> * { max-width: 600px }` would squeeze each column. |
| `6742182` fix(build): keep .claude worktrees out of Tailwind's source scan | **Conditional.** The bug needs symlinked `.claude` worktrees (`next build` crashes in a webpack snapshot); this repo has no `.claude` directory, and the fix is a Tailwind `@source not` that can only live in `app/globals.css`, which must stay byte-identical here. Re-check when a `.claude` tree actually exists. |
| `bf0730c` fix(files): stop overflowing panel tabs from being clipped | **Already solved differently.** The fork styles tabs with `.file-tab-bar` in `app/native-theme.css` (100% height, hidden scrollbar) instead of upstream's inline 36px bar; re-adopting upstream's inline styles would undo the CSS extraction, and its test asserts those inline styles. |

`1a94341` was dropped in this first pass and landed later as the scanner series
(`8e602ca` + `1a94341`) — see "Candidate pool status". The row is kept as the
record of why a lone port of it was refused.

## Applicability check (run before porting)

0. **Is the sha still reachable?** `git merge-base --is-ancestor <sha>
   upstream/main`. After the 2026-11-12 rewrite most are not: locate the same
   change by subject (`git log --all --grep=`), or read it off the tag diff and
   port it file by file.
1. **Do the target files exist here, with the same provenance?**
   `git log --oneline -3 -- <path>` — a route that came from a fork commit is a
   different implementation, however similar the filename.
2. **Has the fork already solved the same problem another way?**
   Grep `app/native-theme.css` and `AGENTS.md`'s declined-UI list. A CSS-class
   refactor makes an upstream inline-style fix non-portable, and its test will
   assert the inline style.
3. **Does the commit assume an earlier refactor?**
   Read the diff for fields/constants that do not exist here. A single commit in
   the middle of a series is not portable on its own; take the series or skip it.

## Candidate pool status

After 19 ports and 7 rejections, the automated filter (files exist here, at most
two manifest hits, no high-risk file) was exhausted **on the pre-rewrite
history**. That has to be re-earned, not assumed: the filter cannot run against
`upstream/main` at all now, so the inventory has to be rebuilt from trees
(`git ls-tree -r --name-only HEAD` against the same for `v0.21.0`) rather than
from commits. The three unadopted subsystems listed under "Not ported on
purpose" are the obvious first work items — each is a feature rather than a
fix, and none of them is declined UI.

Series porting stays the working technique: the scanner pair (`8e602ca` +
`1a94341`) landed as two commits, the first of which supplies the imports and
tests the second assumes, and neither is usable alone.

Measured with the series' own bench (`lib/session-list-scanner.bench.mjs`, 2000
synthetic sessions / 137 MiB):

| mode | median |
|---|---|
| SDK full scan | 1161 ms |
| Scanner, no index | 1017 ms |
| Scanner, memory index | 53 ms |
| Scanner, persisted index (new process) | 91 ms |
| **150 MiB session, one appended line** | **2.6 ms** (862.7 ms without resume) |

That last row is the point of the series: a running session's listing used to
re-read its whole file on every append.

What remains in these tables touches the large runtime files — and as of the
2026-12-08 audit both sides have already rewritten them (this fork's
`lib/session/*`, upstream's `upstream/lib/agent-session-wrapper.ts`). So the next
step is no longer "finish the fork's wrapper split first": it is a decision
about which of the two restructurings wins, or another deliberate series read
off the tag diff.

## Not ported on purpose

- `feat` commits adding `ChatMinimap`, `SessionSearch`, the sidebar explorer pane,
  the second mobile toolbar group and the topbar quick-buttons (`AGENTS.md`,
  "Declined upstream UI stays declined").
- The `0.12.x` release commits themselves.

### Not decided yet (2026-12-08 audit)

Neither declined nor ported — these postdate the candidate tables and need a
decision:

- **Dependency generations — both level (2026-12-12).** This fork now runs
  Next **16.5.1** and pi **1.9.1**, both upstream's versions. Next came from
  upstream's own zero-code-change bump; the SDK bump forced the codemode stub
  (`on`/`getActiveTools`), the inline-budget default (0), and the Google AI
  Ultra `info`-event sign-in panel (ported from upstream's `aae0aa37`, with
  `lib/oauth-login-text.ts` localizing pi's English sign-in lines).
- **Side sessions** (upstream ADR 0007,
  `upstream/docs/agents/side-sessions.md`).
- **Web plugins** (upstream ADR 0008, `upstream/lib/web-plugins.ts`,
  `upstream/components/WebCardFrame.tsx`, `upstream/examples/pi-*`).
- **In-place text editing** (upstream ADR 0009,
  `upstream/components/FileTextEditor.tsx`, `upstream/lib/file-manage.ts`,
  `upstream/lib/text-edit*.ts`, `upstream/app/api/files/manage|upload`).
  The largest behavioural gap in the file viewer, and the only one of the three
  that changes an existing fork surface.
- **Upstream's wrapper refactor** (`upstream/lib/agent-session-wrapper.ts` +
  `upstream/lib/agent-events.ts`) against this fork's `lib/session/*` split —
  see `docs/agents/stage-c-wrapper-split.md` for the fork's own order.

## Keeping this honest

After each batch: `npm run drift` (recorded vs measured risk), `npm run drift:sdk`
(73 / 92 / 25 ratchet; raised once for lazy imports and root files), `npm run check:ownership`, `npm run check:docs`.

Before starting a batch, confirm the history has not moved again:

```bash
git fetch upstream --prune --tags
git merge-base HEAD upstream/main        # empty ⇒ rewritten again
git log -1 --format='%h %ad %s' upstream/main
git tag --sort=-v:refname | head -3      # the tag the file-level diffs use
```

If that merge-base is empty, the sha tables here are historical only and the
numbers above must be re-measured before they are quoted.
