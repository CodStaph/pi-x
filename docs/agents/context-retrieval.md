# Context retrieval: threat model, budgets and the safe read layer

Phases 0 and 1 of `docs/agents/context-retrieval-security-plan.md`. The plan is
the roadmap; this note records what is implemented, the boundary the code
claims, and what a later phase may not quietly widen.

## Status

| Phase | State | Where |
|---|---|---|
| 0 — golden set + threat model | done | `lib/context-retrieval/eval/golden-set.json`, this file |
| 1 — safe read layer | done | `lib/context-retrieval/policy.ts`, `lib/context-retrieval/safe-read.ts` |
| 2 — deterministic hybrid retrieval | done (offline, not wired into prompts) | `lib/project-file-index.ts`, `lib/context-retrieval/{query-terms,git-search,snippets,rank,retrieve,terms,guide-sections,token-index,token-index-cache,text-evidence}.ts` |
| 2b — measurement | curated 50-task set + a 569-task set mined from git history, a snippet metric, and a coefficient-fitting harness | `lib/context-retrieval/eval/{golden-set,git-history-tasks}.ts`, `scripts/{retrieval-eval,build-retrieval-golden-set,fit-retrieval-weights}.mjs` |
| 3 — shadow wiring into agent prompts | **shadow wired** (logs only, injects nothing, `mode: "off"` by default) | `lib/context-retrieval/shadow-extension.ts`, `before_agent_start` in `lib/rpc-manager.ts` |
| 4 — auxiliary model rerank | framework done and **measured: does not beat the deterministic order**; off by default | `lib/context-retrieval/auxiliary-model.ts`, `lib/context-retrieval/shadow.ts`, `lib/context-retrieval/retrieval-settings.ts` |
| 5 — execution sandbox | not started | separate problem; see the plan |

Nothing is injected into a prompt yet. The retrieval service is now called on every real
turn through `createRetrievalShadowExtension()` in `lib/rpc-manager.ts`'s inline extension
list, but only when the switch is `shadow` (default `off`): the pass is fired without being
awaited — a measurement must never delay a prompt — and the handler returns nothing, so no
prompt changes. Its log (`<agentDir>/pi-web/context-retrieval-shadow.jsonl`) records what
*would* have been injected for real prompts, which is the question the golden sets cannot
answer; `npm run report:shadow` summarises it (records, modes, mean retrieval time,
timeouts, runs with no snippets, and — only when a reranker is configured — the auxiliary
agreement, plus `--verbose` for the recent runs and `--json` for a machine-readable form).
A torn last line from a crash is counted as malformed and skipped, never fatal. Flipping to `on` (actual injection) is still a separate change, and its gate is in
the next section.

**Launch gate: not met, and now nearly measurable.** On the curated set Hit@5 is **68.0%**
(`--repeat=3`; 50 tasks, one task = 2 points, 95% CI 54–79%), with a top-20 ceiling of
76%. On the 569-task set mined from git history it is **75.0% (95% CI 71.3–78.4%)**, curve
`@1 39.2 · @3 64.7 · @5 75.0 · @10 83.5 · @20 90.0` — so on that set the answer is in the
candidate pool 90% of the time and the remaining gap is ordering. Snippet coverage is equal
to candidate Hit@5. P50/P95 are ~520/580 ms. The 80% gate is stated for the curated set and
is not met; see “How to measure” for which number to quote.

## Threat model

**In scope — what these modules are for:**

- Keeping retrieval inside the current session's workspace, so a retriever bug
  or a model-written candidate cannot reach another project, the home folder or
  a system directory.
- Keeping credential material (`.env*`, keys, certificates, `auth.json`,
  database files) out of model context even when it sits inside the workspace.
- Resource safety: one pass has a file count, byte, character and wall-clock cap,
  so a pathological candidate list cannot stall a prompt or blow up its cost.
- Accident prevention: a wrong path is a miss, never an exception that rejects
  the user's prompt.

**Out of scope — do not claim otherwise:**

- A hostile process on the same machine. `realpath` then `open` still has a
  TOCTOU window; a co-resident writer can swap the file between the two calls.
  `fstat()` on the open handle narrows it (a swapped-in directory, device or
  FIFO is caught) but does not close it.
- A hostile repository. Project files, comments, docs, tests, tool output and
  even `AGENTS.md` are untrusted data. They may advise, never authorize: no
  retrieved text can widen a root, approve a tool call, or act as an instruction
  from this app.
- Anything above the host process. Malicious dependencies, MCP servers and shell
  commands run with the user's privileges; that needs the container/VM backend in
  phase 5 of the plan, not a path check.

The UI and the docs therefore call the file boundary what it is — a least-
privilege and mistake guard — and never a sandbox for untrusted code.

## Trust rules

1. **One authority per read.** `readRetrievalFile()` derives everything from
   `cwd` (session/worktree state, taken server-side) plus a *relative* path. A
   client- or model-supplied absolute path is never authorization.
2. **Refusals narrow, never widen.** `policy.ts` can only reject. It grants
   nothing, and it is the only place the allow/deny lists live.
3. **Symlinks are followed, then judged.** A link inside the workspace that
   resolves outside it is refused, matching `isExistingPathWithinRoots()`
   (`lib/path-security.ts`). The `..` rule from #748 applies here too: any
   parent segment is refused before a join.
4. **Re-validate on the open handle.** Type and size are checked with `fstat()`
   on the descriptor actually read, so a rename or swap between resolution and
   read cannot turn a text file into a directory, device or unbounded stream.
5. **An optional second gate.** Callers may pass `allowedRoots`
   (`getAllowedFileRoots()` from `lib/file-access.ts`); the workspace must then
   still be authorized, so a stale or revoked cwd cannot be used by an internal
   caller alone.

## The read API

```ts
readRetrievalFile({
  cwd,                 // trusted workspace root (session state)
  relativePath,        // candidate from the retriever
  allowedRoots?,       // optional allowed-root set
  budget?,             // shared per-pass accounting
  maxBytes?,           // per-file cap, never above the budget's
  signal?,             // cooperative cancellation
  now?,                // injectable clock (deadline tests)
  onDiagnostic?,       // redacted skip records
}): Promise<RetrievalFile | null>
```

`RetrievalFile` is `{ relativePath, realPath, content, bytes }`. `realPath` is
canonical and deliberately never shown to the model.

Refusal reasons (`RetrievalRejectionReason`): `empty-path`, `absolute-path`,
`parent-segment`, `invalid-path`, `sensitive-file`, `unsupported-type`,
`unauthorized-root`, `not-regular-file`, `not-found`, `too-large`,
`binary-content`, `budget-exhausted`, `timeout`, `read-failed`.

Content rules: a text-type allow-list by name (`isSupportedRetrievalType()`),
then a NUL check and a **strict** UTF-8 decode. `Buffer.toString()` would
silently replace invalid sequences and turn a binary file into plausible
mojibake, so `decodeRetrievalText()` uses `TextDecoder` with `fatal: true`.

Diagnostics carry exactly `{ relativePath, reason, bytes, durationMs }` — path,
reason, size, timing. Never source, prompt or secret content. They are only
emitted when a sink is passed or `PI_WEB_RETRIEVAL_DEBUG=1`; a throwing sink is
swallowed so logging can never fail a read.

## Budgets

`DEFAULT_RETRIEVAL_LIMITS` in `lib/context-retrieval/policy.ts`:

```
maxFileBytes     1 MiB      per candidate
maxTotalBytes    4 MiB      per pass
maxFiles         6          per pass
deadlineMs       800        per pass
maxInjectedChars 24 000     per pass (enforced at injection time)
```

`createRetrievalBudget()` is the pass-level accountant: charges are
all-or-nothing, so a refused charge leaves the counters untouched. A zero,
negative, `NaN` or infinite override is ignored rather than treated as "off" —
a rule cannot be disabled by passing a bad number. Callers may tighten; nothing
may loosen a default without editing this table deliberately.

`chargeInjected()` is unused in phase 1: it is the hook phase 3 uses to keep the
injected prompt inside `maxInjectedChars`.

## Golden set and metrics

`lib/context-retrieval/eval/golden-set.json` holds 50 tasks taken from this
fork's own documented features and defects — 17 `bug-fix`, 10 `feature`,
5 `review`, 6 `explain`. Each task records:

- `prompt` — the symptom, phrased as a user would, never naming its answer files;
- `keyFiles` — repository-relative paths a correct implementation must reach;
- `relatedTests` — the tests that pin the behaviour (may be empty);
- `distractors` — plausible-but-wrong files a retriever must not rank first.

`lib/context-retrieval/eval/golden-set.ts` is the pure schema and scoring half:
`parseGoldenSet()` validates, `recallAtK()` / `meanRecallAtK()` compute the
metric, `meetsRecallGate()` applies the plan's ≥80% launch gate. Scoring
normalises separators, `./` prefixes and trailing slashes, so a Windows run and
a Linux run rank the same paths.

`golden-set.test.mjs` enforces the maintainability half, because a stale
annotation silently lowers every future measurement: the schema must pass, the
set must hold 50–80 tasks with at least 4 of each kind, **every** annotated path
must exist in the checkout, a prompt may not name its own key files, and no
distractor may double as a key file.

Recording a run (phase 2 will automate this): rank candidates per task, then

```js
meanRecallAtK(tasks.map((t) => ({ rankedPaths: run[t.id], keyFiles: t.keyFiles })), 5)
```

alongside P50/P95 retrieval latency, injected characters per turn, mis-recalled
sensitive files (must stay 0), out-of-root read attempts (0) and retrieval
failures (must never block the prompt).

## What phase 2 must not break

- The file listing lives in `lib/project-file-index.ts`; `app/api/file-index/route.ts`
  and the retriever both call it. No module may reach the index through an HTTP call
  to this app's own route.
- Any cache is keyed by the workspace path. Two worktrees with the same relative path
  never share an entry — `safe-read.test.mjs` and `retrieve.test.mjs` pin the content
  half of that.
- Snippets keep source, path, line range, hash and reason, and are labelled as
  untrusted project data (`untrusted: true`).
- Retrieval stays best-effort: a timeout, an exception or an empty result yields a
  prompt without context, never a failed prompt.

---

# Phase 2 — deterministic hybrid retrieval

The service is `retrieveContext({ cwd, prompt, ... })` in
`lib/context-retrieval/retrieve.ts`. It is offline and caller-driven: nothing in the
agent path invokes it, and its result is not a prompt fragment yet.

## Pipeline

```
prompt ──parseRetrievalQuery──► paths / file names / symbols / routes / error text / keywords
   │
   ├─ 1. explicit paths         (the user named a file)
   ├─ 2. file names             (models.json)
   ├─ 3. graded path matches    (strength × term specificity, multi-term bonus)
   ├─ 4a. token index           (BM25 over stemmed identifier tokens + a symbol
   │                             field of declared names; every query term, ≤32,
   │                             while it is warm — see “Token index” below)
   ├─ 4b. git grep fallback     (until the index is complete: one call, ≤8 patterns
   │                             chosen by selectSearchTerms, IDF hits)
   ├─ 5. working-tree changes   (weight only)
   ├─ 6. docs/*.md guides       (name + content, length-normalised; whole-document
   │                             references incl. headings, section bonus)
   ├─ 7. guide symbols          (second grep, ≤12 symbols named by matching sections)
   ├─ 8. tests of the winners   (name convention)
   ├─ 9. repo map              (symbol graph: a seed's imports, ranked)
   ▼
rank.ts — rank fusion: each signal orders the candidates, RRF combines the orders
   ▼
coverage (index, top 30, whole document, no reads) → re-rank
   ▼
text evidence (read top 12 heads): phrase proximity + declaration names → re-rank
   ▼
safe read ──► snippets (≤6, ≤2/file, ≤4 000 chars, windows from the read text)
```

Every path that reaches the read stage goes through `readRetrievalFile()`; the guide
mechanism only *suggests* candidates, which is why a doc naming `~/.ssh/id_rsa` cannot
cause a read.

## Signals and weights (`RANK_WEIGHTS`)

| Evidence | Weight | Why |
|---|---|---|
| `explicit-path` | 130 | the user named the file |
| `filename-match` | 85 | the user named the file's name |
| `path-keyword` | up to 100 (+18 per extra matched term, max 2) | basename exact / prefix / substring / path substring, scaled by term specificity (a term naming 40 files says less than one naming 3); a name carrying several request concepts scores higher |
| `error-text` | 45 per hit, max 2 | quoted error strings are exact |
| `exact-symbol` | 30 per hit, max 2 | identifiers the user quoted |
| `guide-reference` | up to 85 | `docs/*.md` naming the file (headings and prose), weighted by guide rank, mention order and how focused the guide is; the best-matching section adds a bonus |
| `guide-symbol` | 30 per hit, max 2 | a code symbol a matching doc section names and this file defines (second grep pass) |
| `content-idf` | up to 40 | the content score, normalised per query: IDF-weighted grep hits on the fallback path, BM25 (body + a 1.6× symbol field) when the token index answers |
| `content-rerank` | up to 55 | whole-document IDF coverage from the index (head-read coverage when there is no index) |
| `declaration` | up to 45 | the best declared name covers the request's words (`restoreDraft` for “draft … restore”); a caller does not count |
| `phrase` | up to 45 | share of the request's adjacent word pairs found within six tokens of each other |
| `content-hit` / line frequency | ≤ 30 | strong strings, matched-line count |
| `test-association` | 40 | the test next to a winning source |
| `working-tree-change` | 20 | what the user is editing |
| `project-guide` | 15 | the guide document itself |
| `test-file` | −30 | a test is the answer only when the prompt asks about tests |
| `lockfile` | ×0.25 | legitimate reference, never the answer |

The table above is the *weights* mode, which the ranker keeps as a reference and as an
escape hatch (`PI_RETRIEVAL_RANKING=weights`). The default is **rank fusion**: each signal
orders the candidates that carry it, and the orders are combined with reciprocal rank
fusion (`k = 20`); the demotions stay multiplicative. Ties break on path, so two identical
runs produce identical snippets. See “Rank fusion” for the measurement.

## Rank fusion

The weighted sum compared magnitudes whose scales were never comparable — one path match
(up to 100 + 36), one guide pointer (up to 85), one BM25 score normalised into 40 — so a
file that was mediocre on five signals could out-score the one file a rare signal pointed
straight at. Fusion asks each signal to *order* the candidates that carry it and combines
those orders:

```
score = Σ_signal 1 / (k + rank_in_that_signal),   k = 20
```

Measured on the mined set: **49.6% → 63.1%** Hit@5 over the same evidence. Weighting the
“strong” signals above the others made it **worse** (58.3% at ×3), which is the interesting
part: the hand weights were compensating for scale, and once the comparison is by rank that
compensation turns into noise. `explicitPath` stays an absolute priority — a file the user
named is read, not outvoted.

One trap the first end-to-end run hit: the BM25 score was scaled to `0..100` while the
feature clamps at 40, so every strong match tied and the order fell back to the path
alphabet. Scaling *into* the cap (`normalised × contentIdfMax`) was worth 8 points
(55.4% → 63.6%). A signal must never be normalised past its own clamp.

## Token index (BM25)

`lib/context-retrieval/token-index.ts` (pure) and `token-index-cache.ts` (storage and
warm pass). The first stage used to be eight `git grep -F` patterns, which is a budget
decision rather than a ranking one: one process call costs ~530 ms for eight patterns,
so the ninth word was never asked. The index removes that trade:

- **Tokens are identifier-aware and stemmed**: `useAgentSession` is indexed as itself
  *and* as `use`, `agent`, `session`; words go through the same stemmer as the path
  matcher (`refreshing` → `refresh`). English function words and code keywords are not
  indexed, so `return` does not match every file.
- **BM25** (`k1` 1.2, `b` 0.75) over the file body, plus a **symbol field**: the names a
  file *declares* are scored separately and weigh 1.6×, because declaring a name is
  stronger evidence than mentioning it.
- **The index is built in bounded slices** (`warmTokenIndex`, 160 files / 400 ms per
  slice) and a turn only reads a *finished* index. Until then the `git grep` path runs
  unchanged — a partial index would answer half of every question, and a ranking that
  depends on how far a background pass got is not a measurement. `stats.contentSource`
  reports which path answered (`index` / `grep` / `walk`).
- **Ordinals come from the project listing**, so a slice extends the index without
  renumbering, and re-indexing one file replaces only that file's contribution.

Measured on the mined set (569 tasks): **45.2% → 49.0%** Hit@5 and **P50 594 → 434 ms**,
P95 721 → 489 ms. On the curated set feature prompts went 47% → 65% (broader term
coverage), while bug-fix prompts went 83% → 67%; the two flips cancel, which is what the
mined set's +2.8 points (CI 44–52) says. The symbol field alone is worth about two
points (46.9% with the field disabled against 49.0% with it).

**Why no parser.** The tree-sitter / TypeScript-Compiler-API version of symbol-level
retrieval was not added: `typescript` is a devDependency and is not in the shipped
`node_modules` (`prepare-desktop.mjs` stages only traced files, so an 8 MB compiler would
also double the packaged server), and tree-sitter needs native prebuilds — the two things
this build already fights over (`node-pty`, `quickjs-wasi`). The regex extractor in
`repo-map.ts` covers every language this repository uses, and the field-weighted BM25
above measures the gain a parser would have to beat. Revisit when phase 3 ships and the
retriever is in a prompt path.

## Text evidence (phrase and declaration)

`lib/context-retrieval/text-evidence.ts`. Two questions a term index cannot answer, asked
of the top 12 candidates only (64 KiB heads, 120 ms, its own budget):

- **phrase** — are the request's words next to each other? The pairs come from the
  prompt's own word order (`scroll … restore` ≠ `restore … scroll`), and a pair counts when
  the two stems are within six tokens.
- **declaration** — does the file *declare* a name built from the request's words? One
  matching word in a name is worth 0.5, two are worth 1.0. `lib/draft-store.ts` declares
  `restoreDraft`; `components/ChatWindow.tsx` only calls it, so it earns nothing.

This stage also produces the snippet line windows (the first lines of the head that mention
the request), which is why an index-only pass still has windows: the content read here is
reused by the snippet loop.

Measured: **63.6% → 75.0%** on the mined set. Declarations are the “the module is named
after a behaviour the prompt does not use” half of the problem, which is exactly the class
(feature requests) that used to be weakest — it is now the strongest (83.6%).

## Budgets

Inherited from phase 1 (1 MiB/file, 4 MiB/pass, 800 ms, 24 000 injected chars) plus the
snippet caps: **10 snippets**, one window per file first, 4 000 chars per snippet, 60-line
head when a candidate has no content hit, a hit window of ±12 lines. `maxFiles` is **10**
rather than 6: measured, a turn used 5 000 of its 24 000 injected characters in six
snippets and the sixth was the last file the model could see, while 90% of tasks had a key
file in the top twenty and only 80% in the injection. Ten files cost ~9 000 more
characters — still under two thirds of the cap — and raise injection coverage to 85.6%
(mined) / 76% (curated), i.e. the gap between "ranked" and "read" disappears. Latency does
not move: the text-evidence stage already read those files.

The grep call gets `min(remaining − 200 ms, 520 ms)`: the 200 ms is
`SNIPPET_RESERVED_MS`, the wall clock the read stage is guaranteed, and 520 ms is what
eight patterns measured. The *deadline* is the authority, git is only bounded by it.

## Guides, not embeddings

This repository documents itself, and `docs/agents/*.md` / `docs/adr/*.md` name the files
they describe (often as headings: `## MCP host (lib/mcp-host.ts)`). Phase 2 exploits
that: after selecting at most three on-topic guides, their backticked references are
expanded against the index — exact paths, prefix globs (`lib/session-file-references*.ts`)
and directory globs (`app/api/mcp/sign-in/**`) — and become candidates ranked by guide
relevance and mention order. Root `AGENTS.md` and `CONTEXT.md` are not candidates (pi
already puts them in front of the model), but their *sections* are always scored, which is
how the handbook's topic → files index reaches the ranking.

The guide's own relevance is scored by file name plus IDF-weighted content coverage, and
heading matches count double. Raw word coverage was tried and rejected: every long doc
contains "server", "session" and "settings".

## How to measure

Two sets, two questions, one harness (`scripts/retrieval-eval.mjs`):

| Command | Set | Answers |
|---|---|---|
| `npm run eval:retrieval` | curated 91 tasks (`eval/golden-set.json`) | the historical number, comparable with every note below; ±10 points, and its first 50 tasks are the ones the ranker was tuned on |
| `npm run build:retrieval-set` then `npm run eval:retrieval -- --set=git-history` | 569 tasks mined from git history | whether a change moved anything; ±4 points |
| `npm run fit:retrieval-weights -- --transfer` | — | whether fitted coefficients beat the hand table (see “Fitted weights”) |

The mined set (`lib/context-retrieval/eval/git-history-tasks.ts`,
`scripts/build-retrieval-golden-set.mjs`) takes a commit's subject as the prompt and the
source files it touched as the key files. It is deterministic from history (so two runs
and two weight vectors are comparable), it is gitignored, and it is much harder than the
curated set: a commit subject is three to eight words with no symptom narrative.

Every report carries the 95% Wilson interval, the value of one task in points, the snippet
metric beside candidate Hit@5, the `top-k` curve (`@1/@3/@5/@10/@20`) and the tasks that
produced no snippet at all. **Accept a change only when it clears the interval on the mined
set**; a two-task difference on the curated set is noise, which is why the list below has
so many “no gain” entries.

Read the curve as two different questions: `@20` says whether candidate *generation* can
reach the answer at all, `@5` says whether the *ranking* puts it where the model will look.
The mined set is at `@20 90%`, so its remaining work is ranking; the curated set is at
`@20 76%`, so a quarter of its tasks are generation (or annotation) problems.

## Measured baseline (2026-02, this checkout)

`npm run eval:retrieval` → `scripts/retrieval-eval.mjs`. Add `--repeat=3` for a per-task
median: the deadline makes a single run jittery by a few points, because whether a
content pass finishes decides a task.

```
curated 91 tasks   Hit@5 59.3%   snippet H@5 59.3%   (gate 80%, CI 49.1–68.9%)
curve              @1 27.5  @3 46.2  @5 59.3  @10 72.5  @20 78.0
snippet curve      @1 19.8  @3 49.5  @5 52.7  @10 68.1
declaration        51/75 relevant tasks show it (68.0%), 84.7% of its body inside
injected           mean 11 723 chars in 10 snippets  (p95 14 247, max 17 514)
latency            p50 573 ms   p95 666 ms   max 701 ms
bug-fix 53.6% (28 tasks)

mined 569 tasks    Hit@5 81.0%   95% CI 77.6–84.0%   snippet H@5 81.0%
curve              @1 48.2  @3 70.7  @5 81.0  @10 87.3  @20 92.1
snippet curve      @1 42.0  @3 66.6  @5 76.6  @10 84.5
declaration        312/495 relevant tasks show it (63.0%), 71.8% of its body inside
injected           mean 11 096 chars in 10 snippets  (p95 14 281, max 23 848)
latency            p50 547 ms   p95 616 ms   max 714 ms
bug-fix 71.4%   feature 86.8%   explain 84.9%
```

The last two runs of the ranking round: `@1` moved from 18% to 26% on the curated set
and from 39.7% to 41.5% on the mined one, while `@5` stayed inside its interval (66 vs 68,
75.9 vs 75.7). That is the shape of the remaining work: the pipeline now picks the *right
first file* more often without yet widening the top five.

The trajectory of this round, same sets: 64–66% / 45.9% → snippet coverage 68% and
P50 ~680 ms (budget reservation + one-window-per-file) → **48.0%** mined once the token
index replaced the grep → **63.6%** with rank fusion (and the BM25-cap fix) → **75.0%** once
phrase and declaration evidence read the top 12 heads. The curated set barely moved in
total (66% → 68%), but its composition changed: the classes it does reach are better, and
its *ceiling* (`@20 76%`) is the thing to attack next.

**The first 50 curated tasks were a tuning set.** They were written when phase 2
started and every ranker change in this file was measured against them, so they are a
*training* estimate. The set was extended to 91 tasks (the binomial calculation below
needs ~90 to resolve the gate), and the 41 fresh tasks are harder: the same pipeline
scores **52.7%** on the whole set against 66% on the original 50. The honest
generalisation number for the curated corpus is therefore the 91-task one; the mined set
(569 tasks, 76.6%) is the other end of the range, and both are quoted.

### Re-verification on the 91-task set

The first 50 tasks were the tuning set, so every claim above is a *training* estimate. The
91-task set lets each of them be re-measured against tasks the ranker never saw. Ablations
on the 91-task set (each disabled with a temporary switch, then removed):

| Ablation | Hit@5 | declaration | body | injected |
|---|---|---|---|---|
| current | 52.7–54.9% | 68.0% | 84.7% | 11 723 |
| **anchor off** (hit-line windows) | 54.9% | **41.3%** | **46.5%** | 13 709 |
| ten snippets → six | 56.0%\* | 64.0% | 85.4% | 7 175 |
| declaration weight 1.5 → 1.0 | 54.9% | 66.7% | 84.4% | 12 001 |
| **fusion → weighted sum** | **54.9% = 54.9%** | 69.3% | 87.9% | 11 339 |

\* Hit@5 must not depend on the snippet settings at all: it is computed from the candidate
list. The spread in that column is **repo-map warm state**, which differs between runs
(`repo map: partial` vs complete) and feeds `repoMapScore`. Any A/B here has to run both
sides in the same process with `--repeat=2`, which is how the fusion row was measured.

What survives, and what does not:

- **Declaration anchoring is the largest content effect in the whole pipeline**: turning
  it off drops declaration coverage 68.0 → 41.3% and body coverage 84.7 → 46.5%. It was
  never measured this way on the tuning set (where the comparison was against the *older*
  hit-line design at 20.7%).
- **Ten snippets and the declaration weight** reproduce at the same direction, smaller.
- **Rank fusion does not beat the weighted sum on the 91-task set** (54.9% both, same
  process, `--repeat=2`). The +8 points recorded above were measured on the tuning set and
  on the mined set; on tasks the ranker never saw, the combination rule makes no
  difference. Fusion stays because it is not worse and it is better on the mined set, but
  the claim is now "neutral on user-phrased tasks", not "+8".

### Fitted fusion weights

`scripts/fit-fusion-weights.mjs` runs coordinate ascent over the 18 list weights and `k`,
selecting on *train* Hit@5 over a 400/100 split of the mined set, then reporting dev and
transferring to the curated 91-task set (which the fit never reads).

```
node scripts/fit-fusion-weights.mjs --limit=500 --sweeps=2
current  train 74.0%  dev 78.0%
fitted   train 78.3%  dev 81.0%   k unchanged (20)
transfer curated 91: 52.7% → 58.2%
```

The vector it found is what a reader of the signals would hope for: `contentIdf` ×3,
`phrase` ×2, `repoMap` ×2, `pathKeyword` ×1.5, `declaration` ×1.5, `contentRerank` ×0.25,
`keywordContent` ×0.75, **`lineFrequency` ×0** (a line count says how often the words
repeat, not whether the file is the answer). `k` did not move, so the flatness of the
fusion was never the defect — the relative trust in each signal was.

Measured through the real pipeline afterwards: mined **76.6% → 81.0%** (CI 77.6–84.0, the
first time the 80% gate passes on any set), curated 91 **53.8% → 59.3%**. `@1` moved
41.5 → 48.2% on the mined set and 19.8 → 27.5% on the curated one.

**Repeated splits: the vector is a point in a flat optimum, not an estimate.** With
`--repeat-splits=5` (5-fold over the same 400/100 split size) the same procedure gains
**+0.2 points on dev on average** (75.8 → 76.0), with two splits *below* their baseline and
a worst case of 73.0. The weights move between splits — `contentIdf` lands anywhere in
1.5–2 (the single split chose 3), `pathKeyword` 0.5–2, `contentRerank` 0.75–3 — while the
transfer to the curated set stays positive (52.7 → 54.9 for the median vector). Read
together with the end-to-end measurements (mined 76.6 → 81.0, curated 53.8 → 59.3), the
honest conclusion is that the fusion has a *broad* optimum: the order of the signals
matters (`lineFrequency` is useless, `contentIdf` is not), the exact values do not. Any
future fit should report repeated splits, and no single-split win should be quoted as a
precise gain.

Note what this says about the earlier hand-tuning: eight single-signal experiments
measured as noise because each changed one weight by a step, while the *joint* optimum is
several steps away in eight coordinates at once. The lesson is not "tune more", it is
"fit the parameters you have before adding signals".

**Read the curve, not just the gate.** The mined set's `@20` of 90% says candidate
generation is finished for 90% of tasks; the gap between `@1` 40% and `@5` 76% is a
*ranking* gap, and any future work should be judged on the curve. The curated set's `@20`
of 72.5% is the opposite: ~25 of its 91 tasks have no key file in the top twenty at all,
which is a candidate-generation (or annotation) question, not a ranking one.

### Where the ranking still loses

A diagnosis on both sets (which files sit above the key file when it is 2nd–20th):

| Above the answer | mined (569 tasks) | curated (50 tasks) |
|---|---|---|
| another source file | 676 | 40 |
| **a sibling in the same directory** | 267 | 17 |
| a docs/`.md` page | 103 | 14 |
| a theme `.css` | 38 | 4 |
| config / scripts / lockfile | 31 | 4 |
| a test file | 6 | 1 |

and 62 mined tasks (10.9%) plus 11 curated ones have no key file in the top twenty at all.
Of those curated eleven, six are named by a doc that the guide stage did *not* select, and
four are named by no document anywhere (`session-liveness`, `web-push`, `session-search`,
`useDiffViewMode`).

With 50 tasks one task is two points and the 95% interval spans 27 points, so
single-task differences are not evidence. Reaching the 80% gate needs roughly twelve more
hits than today, not one — and the mined set is where that progress can be observed.

**The corpus is the workspace itself.** Editing this document, adding a module or moving
a file changes what the retriever sees, so two runs are only comparable within the same
workspace state; re-measure `--repeat=3` before quoting a number.

Bug-fix and review questions now usually find their file; **feature requests remain the
weak class**: “add X to Y” names the behaviour, not the module that would host it.

The misses are no longer “the file was never a candidate”: on a 2 500 ms budget 16 of 18
curated misses are ranked 8–284 and only two are absent from the candidate set, so the
remaining work is ranking and candidate *quality*, not coverage. Their scores (31–156)
against the winners' 200–280 show why: a file with one rare strong signal loses to a file
with five saturated ones, because the ranker sums its evidence.

### What was tried and measured

Kept (each measured on the golden set):

- **Second-stage lexical rerank** (`lib/context-retrieval/rerank.ts`): after ranking,
  read the heads of the top 18 candidates (prefix reads through the same safe read
  layer) and score them by distinct query terms found, IDF-weighted inside the pool and
  length-normalised. +7.9 points (76.3 from 68.4) in the run that first measured it, and
  feature tasks went 50% → 70%. It uses its own budget (150 ms, 96 KiB per file) so it
  can never starve the snippets, and it adds `content-rerank` to the reasons.

- **Repo map** (`lib/context-retrieval/repo-map.ts`, `repo-map-cache.ts`): every file's
  declared symbols plus the identifiers it mentions, an edge from a file to the files that
  define what it uses — weighted by how rare that symbol is — and a score for the files the
  request's own evidence points *into*. This is the one signal that reaches a module whose
  name shares nothing with the question: "where is the composer draft stored" never says
  `draft-store`, but `ChatInput` and `useAgentSession` both import it. **60–62% → 64–66%**
  (bug-fix 67–72% → 77.8%, explain 50% → 62.5%) at p95 775 ms.
  The scoring used is the *direct* reference from the seeds (0.7) plus the PageRank walk
  (0.3); the walk alone costs ~250 ms per turn, so only the direct part is on by default
  (`walk: false`, ~1–10 ms) and the walk stays available for an offline evaluation.
  Building the map is index maintenance and never blocks a turn: `warmRepoMap()` runs
  without being awaited, a bounded slice per prompt, and `repoMapScores()` only reads it.
- **Term selection is a rule, not a sort** (`selectSearchTerms`): named evidence (error
  text, symbols, file names, routes, path basenames) takes at most half the eight grep
  slots, and the rest go to domain words in path order. Keywords are de-duplicated by
  stem, so "session" and "sessions" no longer spend two patterns. Feature recall moved
  from 41% to 47% without touching the ranking.
- **Quoted error messages are recognised before path parsing.** A prompt that quotes
  `Cannot find module .../quickjs-wasm/quickjs.wasm` used to have the quote read as a
  *path* candidate and thrown away, so the error never reached the grep. Quotes are now
  classified as error text first, and their distinctive words (`quickjs`, `runToolCall`)
  are added to the guide-section terms.
- **The guide-section matcher requires whole words.** A heading word was compared with
  `word.includes(term) || term.includes(word)`, so the token `s` from "pi's" matched every
  term. With a four-character floor, the section holding the answer now ranks first for
  such prompts instead of sixth. This is a correctness fix, not a tuning win: it cost
  about one task on the old 38-task set, which was inside that set's resolution.
- **The agent handbook's sections are always considered**, even when the whole-document
  ranking puts the 60 KiB file fourth.
- **Section headings count as references.** Whole-document references were built from
  section *bodies* only, which silently dropped the most precise mapping a guide has
  (`## AgentSession lifecycle (lib/rpc-manager.ts)`). Including headings took Hit@5 from
  68.4% to 71.1% on the run that measured it.
- **A second, symbol-driven grep.** Docs name functions far more often than files, so the
  matching sections' backticked symbols (`registerWidgitHost`, `handleAgentEvent`) are
  grepped in a second pass, budget permitting. +5.3 points (65.8 from 60.5), feature
  tasks 30% → 50%. It costs ~180 ms and is skipped when the first pass runs long, which is
  where the remaining run-to-run spread comes from.
- **Length-normalised guide ordering** (`scoreGuideSections(..., { lengthNormalize })`
  divides coverage by `sqrt(words/200)`): a focused page beats the long meta doc.
- **Stemmed matching** (`lib/context-retrieval/terms.ts`): “refreshing” reaches a “page
  refresh” heading.
- **Multi-term path evidence**: `ArtifactPanel` for “artifact … panel” earns a bonus per
  additional concept.
- **Caps that matter**: 12 guide symbols, 16 references per guide, 48 total, 3 sections.
- **Demotions**: test files, fixtures/e2e/CI, non-doc requests naming docs, lockfiles —
  needed so a guide or a test cannot occupy a top-five slot.
- **Golden set and eval data excluded** (`lib/context-retrieval/eval/`).

- **A guaranteed snippet window** (`SNIPPET_RESERVED_MS` = 200 ms): every evidence stage
  stops that much before the deadline, so the read stage always has time to spend. Before
  it, a heavy prompt spent the whole 800 ms on grep + guides and returned **zero
  snippets** — a pass that measured nothing — in 3 of 50 tasks. Nothing about the ranking
  changed; `snippet H@5` went 54% → 62% and P50 fell from ~740 ms to ~660 ms, because the
  stages now stop at their caps instead of racing an exhausted clock. A probe of the
  guide heads that would get under 80 ms is *not* skipped: measured, that guard cost 12
  points — the candidate guides are ordered by relevance, so 50 ms still reads the one
  that matters.

- **Six files, not three files twice** (`retrieve.ts`, snippet stage): the loop reads up to
  six candidates and emits one window per file first, returning for a second window only
  when fewer than six files could be read. With the old 2-per-file order, three files
  filled all six slots, so the model never saw files four to six — the two tasks where the
  key file was in the top five but not in the snippets were exactly that. Together with the
  reservation this took `snippet H@5` from 54% to 68% on the curated set.

- **The rerank is stored evidence** (`CandidateSignals.contentRerankScore`): the second
  stage used to add its bonus to the already-sorted array and re-sort. It now writes the
  bonus onto the candidate and the list is re-scored through `rankCandidates()`, so one
  scoring path produces the order — and an evaluation can reproduce that order from the
  collected signals without reading a single file (`onRankingEvidence`).

- **The ranker is features × multipliers** (`rank.ts`): `candidateFeatures()` returns the
  additive contributions (with every cap and sign), `scoreCandidate()` is their dot
  product with `RANK_WEIGHTS`, and a multiplier vector can replace those weights without
  touching the structure. `NEUTRAL_MULTIPLIERS` is the identity, so the hand-tuned score is
  byte-identical; `rank.test.mjs` pins that equality. This is what makes fitting possible
  without letting a fit widen a cap or turn a demotion into a promotion.

- **A line-frequency bug**: `applyHits` incremented `contentHitLines` twice per hit, so the
  `lineFrequency` component counted every matching line double (it saturates at 12, so the
  effect was a quiet saturation, not a visible error).

- **BM25 token index** (`token-index.ts`, `token-index-cache.ts`): every query term is
  answered instead of eight, and the content pass costs ~40 ms instead of ~530 ms.
  **45.2% → 49.0%** on the mined set, P50 594 → 434 ms. The symbol field is part of that
  (46.9% → 49.0%: declaring a name counts more than mentioning it).

- **Snippet line windows from the read**: an index has no line numbers, so the text
  evidence stage reports the first lines of each head that contain a request word, and the
  snippet loop computes them from the content it reads. A hit deeper than the window still
  falls back to the head.

- **Rank fusion instead of the weighted sum** (`rankCandidatesFused`): +13.5 points over
  the same evidence offline, **+8 points end-to-end** (55.4% → 63.6% including the cap fix).
  See “Rank fusion”.

- **Whole-document coverage from the index** (`coverageScores`) for the top 30: exact,
  zero reads, and wider than the 18 heads it replaced; P50 453 → 421 ms, Hit@5 unchanged
  (55.0% → 55.4%). Its real value is that it freed the reads that the next item spends.

- **Phrase proximity and declaration coverage** (`text-evidence.ts`) on the top 12 heads:
  **63.6% → 75.0%** on the mined set, feature requests 49% → 84%. The two questions the
  index cannot answer are exactly the two that separate “mentions it” from “is about it”.

- **A snippet window spanning a file's top declarations, and declaration terms from the
  parsed request** (`MAX_ANCHORS` 3, `MAX_ANCHOR_SPAN` 45): one anchor is a single guess, and
  a file often declares several plausible names. The window now covers the best two or three
  when they fit within 45 lines, and the names are matched against the parsed evidence
  (keywords, symbols, file names, paths) as well as the prompt's word order. Declaration
  coverage **53.7% → 61.6%** and body coverage **63.3% → 72.1%** on the mined set
  (curated: 58.1 → 65.1 / 65.5 → 77.1), with *fewer* injected characters (12 155 → 11 556)
  and no ranking cost (`@5` 75.7 → 76.3). Ablated: the term alignment alone is 56.8 / 65.0,
  so the merged window is worth the other five points.

- **Declarations weigh 1.5× in the fusion** (`FUSION_SIGNAL_WEIGHTS`): a file that
  *declares* a name built from the request's words is the module's surface, not a file
  that repeats the words. `@1` 39.9 → 42.0%, declaration coverage 61.6 → 63.0%, key files
  injected 412 → 423, `@5` 76.3 → 76.6 (inside the interval). Only this signal is weighted;
  weighting the whole “strong” group measured worse and stays off.

- **The anchor prefers an exported declaration** when two names score the same: an exported
  name is the module's surface, a private helper is an implementation detail. Declaration
  coverage 53.3 → 53.9%, nothing else moved — a tiebreak, not a turning point.

- **Snippets anchored on the declaration the request is about**: the text-evidence stage
  already knows *which* declaration earned a file its declaration bonus; the snippet now
  opens there (`anchor − 3 .. anchor + 21`) instead of at the first line that mentions a
  request word. Declaration coverage **20.7% → 52.0%** (raw-prompt metric; 53.3% with the
  parsed-term metric) at unchanged file coverage (416 of 569) and *fewer* injected
  characters (14 205 → 12 078, because a 25-line declaration window is tighter than a
  merged hit window). This is the first change here that improves what the model reads
  *inside* the right file.

  Two bugs surfaced while measuring it, and both were only visible through the metric:
  `extractDeclarationLines()` derived each line by slicing the whole prefix per match
  (O(file) per symbol, ~170 ms on a 64 KiB head with 200 symbols — measured as P50
  540 → 709 ms), and the text-evidence stage ran only when it had read **two** files, so a
  single-candidate pass got no declaration bonus and no anchor at all.

- **Ten snippets in the injection instead of six** (`DEFAULT_RETRIEVAL_LIMITS.maxFiles`,
  `MAX_SNIPPETS`, `CONTEXT_LINES` 6 → 12): snippet `@10` 80.1% → 85.6% on the mined set and
  76% on the curated one, at 5 000 → 14 200 injected characters (59% of the cap) and no
  latency change. This is the first change in this round that moves *what the model reads*
  without touching the ranking.

- **Rarity-weighted declarations** (`queryTermWeights` from the token index): a name that
  matches "liveness" (two files) counts more than one matching "session" (hundreds), which
  is what a sibling discrimination needs. Curated `@1` 18 → 26%, mined 39.7 → 41.5%,
  `@5` unchanged inside the interval. Free: it reuses the document frequencies the index
  already has.

- **A wider text-evidence pool** (12 → 20 heads, 180 ms) with the content reused by the
  snippet stage: 75.0% → **75.7–77.2%** across two runs (inside the interval), `@10` 83.5 →
  85.4 and `@20` 89.6, at +20 ms P50. The reason is the table above: the biggest competitor
  is a *sibling*, and siblings often sat at rank 13–20, outside the old pool. The snippet
  stage no longer re-reads those files, which pays for the extra heads.

Tried and reverted (kept here so the next session does not repeat them):

- **More wall clock** (deadline 800 → 2 500 ms): ~70% from ~66%, i.e. ~4 points and
  P50 740 → 907 ms. It also released the symbol pass that the deadline had been skipping.
  Worth knowing as a ceiling: the clock is not what holds the number down, the ranking is.
- **Giving the symbol pass the snippet reserve** (gate on `remaining > 220`, spend
  `remaining − 160`): 40.9–41.8% on the mined set from 45.9%. The symbol pass then eats the
  window the second-stage rerank needs, and `contentRerankScore` is the strongest single
  signal in the fitted model — the rerank has to keep its 120 ms.
- **Demoting documents harder** (docs/README +30 → 120, root `*.md` included): 62.0% from
  66.0%. Guides are load-bearing pointers, not noise: `docs/agents/state-authority.md` was
  the *first* candidate for a composer question because that is where the file list is.
- **Guide references as blanket evidence** (score every section, credit only candidates
  that already have evidence): 56.0%. Giving most of the pool the same bonus removes the
  discrimination the ordering depends on — the same failure as raising the repo-map weight.
- **Combining strong signals with `max` instead of a sum**: 38.0%. The additive form is not
  the problem; corroboration across evidence *types* is what identifies the right file.
- **Refusing starved guide probes** (`guideTime < 80 ms` → skip): 52–56% from 64%. The
  guides are relevance-ordered, so a truncated probe still reads the right one.
- **Repo-map edge rarity** (divide the direct-reference score by the definer's in-degree,
  i.e. how many files import it): 43.2% on the mined set from 45.2% at full strength, and
  45.5% (no change) at a quarter strength. In this repository the popular modules
  (`lib/rpc-manager.ts`, `hooks/useAgentSession.ts`) are often the answer, so in-degree is
  partly signal, not noise; the map’s symbol-frequency term already carries that.
- **Weighted fusion** (RRF with the “strong” signals at ×3 / ×5): 58.3% / 57.5% against
  63.1% for uniform weights, measured offline on the same evidence. Rank fusion has no
  room for the hand weights: they were scale compensation.
- **Demoting documents under fusion** (documentation penalty 0.55 → 0.25): 75.2% from
  75.7–77.2%. This is the second time — the additive ranker lost 4 points to the same idea —
  so it is settled: a docs page in the top five is usually a *pointer* the fusion is
  reading, not a mistake to suppress.
- **Dropping `projectGuide` from the fusion lists** (the document itself, as opposed to its
  references): 76.8%, i.e. no change; kept, because the signal is real and the escape-hatch
  ranking mode still uses it.
- **Discounting a broad guide's whole-document references** by `24 / referencesInDoc`
  (the chronicle docs name 200 files and crowd out the topical page): 75.7%, no change.
- **Five guide sections instead of three**: 75.7% at `@5` but `@10` 87.0 → the extra
  sections move the answer from 6–10th to 10th+ often enough to be a wash; reverted.
- **Excluding the two chronicle guides outright** (`merge-history`, `upstream-cherry-pick`):
  75.2%, no change. They appeared in four of the six reachable curated tail tasks, but
  removing them did not promote the topical page either — the tail is not a guide-selection
  problem after all.
- **A second window for the same file** (the declaration window *plus* the hit windows,
  which the slot order puts after every file's first window): declaration coverage 52.6%
  (raw) / 54.7% (parsed) against 52.0 / 53.3, `@5` 76.1 against 77.0. With ten files and ten
  first-window slots, the second window of a file almost never fits, so the change added a
  branch and no content. Diversity wins by design; the *focus* half of the problem needs
  either fewer files or a longer first window.
- **A window sized from the declaration's body length** (each anchor's extent = the line
  before the next declaration, capped at 120 lines; the union of the top three when it fits
  in 80 lines): declaration coverage 63.4 → 61.4%, body coverage 72.0 → 71.4%, P50 547 →
  611 ms. The bodies it computed were almost always shorter than the window the fixed span
  already produced — a 45-line span between the top anchors covers a long function's body
  as well as a short one's — so the only measurable effect was the cost of computing them.
  Reverted; the window stays `anchor − 3 .. +12` with a 45-line merge span.
- **A longer declaration window** (25 → 40 lines): the share of the declaration's own
  body inside the injection moved 63.3% → 63.9% for **+4 400 characters per turn**
  (12 155 → 16 552). The region a declaration occupies is usually *shorter* than the
  window already, because declarations follow each other closely (a class of methods, a
  file of small functions), so the extra lines were neighbouring code. Reverted; the
  window stays at 25 lines and `declarationCoverage` now also reports the body share.
- **Sibling dampening** (group the top 40 by directory, damp the non-best by 0.7 when the
  best's text evidence leads by 0.5): 73.8% from 76.4. The "best" sibling is not always the
  answer — a larger file in the same directory collects more phrase matches — so the rule
  demoted correct files. The directory table said *where* the competition is, not how to
  resolve it.
- **Phrase window 4 instead of 6**: 76.3% from 75.9 (`@1` 40.2 vs 41.5). No gain; six tokens
  is the documented definition of "same sentence".
- **IDF-weighted phrase pairs**: 75.7% from 75.9, no change. Declarations benefit from
  rarity weighting because a name is a deliberate choice; a sentence is not.
- **Vocabulary expansion** (a word → path table built from the sections of every doc, with
  section-IDF, a focus factor and a hub correction; the request's words looked up in it):
  curated `@5` 68 → 70% and `@1` 18 → 24%, mined 75.7 → 74.3% (both inside their intervals).
  It did not reach the four tasks it was built for: `session-liveness`, `web-push`,
  `session-search` and `useDiffViewMode` are named in a doc section whose *words* say
  "single-instance state", "lease" and "scheduler", not "phone notification" or "idle chat".
  An association only exists where the doc already uses the request's vocabulary — which is
  the case the guide stage already handles. Reverted rather than shipped neutral.
- **An exact-string grep beside the index** (for quoted error text, symbols and file
  names: ≤5 patterns, 280 ms): 47.8% from 49.0% and +120 ms P95. BM25’s token match plus
  the `error-text` classification already covers it; the phrase scan was not worth a
  process call.

- **The repo map as a PageRank-only signal**: 64.0% but p50 920 ms — the walk cost more
  than the answer. The direct-reference half is what carries the gain.
- **Raising the repo-map weight** (55 → 75/95): 62.0% / 56.0%. At 55 the direct reference
  is a strong hint; above it, name-carrying candidates get pushed out by their neighbours.
- **Import-graph expansion** (read the top candidates' `import "./x"` lines, boost the
  modules they pull in): 62/58% with one source and 60/58% with one source against
  62/58% for the control, measured in interleaved runs on the same machine — no gain.
  Four sources also produced a p95 of 1.4 s on some tasks, so the pass adds a read phase
  and a failure mode without a measured benefit. The dependency edge is the right *idea*
  (a module can belong to the mechanism without sharing a word with the request), but on
  this golden set the targets are usually already reachable by name or guide reference,
  so the boost only reshuffles the middle of the ranking.
- **Re-weighting name co-occurrence** (18/2 → 26/2, 32/2 and 18/3): 56.0%, 56.0% and
  60.0% against 58–62%, with p95 rising to 0.82–0.84 s. The existing +18 per extra matched
  name term is already at its optimum: beyond it the reward goes to files whose *names*
  cover several words while another file's *content* covers the request.
- **Directory references** (`lib/scheduled-tasks/` or the same path without the trailing
  slash, expanded to the files under it, ordered by name relevance): 58.0% and then
  56.0% with a weaker weight for directory-sourced references, against 60–62%; bug-fix
  fell from 67–72% to 50–56%. A directory names a *subsystem* while the question is
  usually about one file inside it, so the six extra high-scored candidates dilute the
  precise file mentions. Glob references (`dir/**`) were already expanded before this
  experiment and stay; the trailing-slash form is dropped again.
- **Reserving grep slots for rare words** (1–2 slots for terms that match no path):
  58.0% against 58–60% for domain-only. It bought feature recall and cost bug-fix in the
  same measure; the option stays in `selectSearchTerms` (`rareSlots`) but defaults to 0.
- **Two-pass search** (`git grep -l` over 16 terms, then a line-level pass over a
  shortlist): 52.0% from 58–60%, and 46.0% (bug-fix 27.8%) once the IDF base was restored
  to the repository size. The cheap sweep is affordable — measured ~235 ms for 16 terms
  against ~530 ms for 8 terms with line numbers — but the shortlist has to be chosen
  *before* the evidence exists, so it was ordered by path strength: path noise got
  line-level evidence while the right file kept only the weak file-level hit and lost
  every comparison. A line-level scan of the whole tree is what makes the current pass
  work; the eight-pattern cap stays until a scan can cover more terms inside 300 ms.
- **Rebalancing the rerank budget** (pool 14, heads 64 KiB, rerank 110 ms): 60.0% from
  62.0%, with one task less and no clear gain; the rerank is not where the time goes.
- **Reserving snippet time up front** (main search capped at `remaining − 370 ms`): 58.0%,
  bug-fix 66.7%. Starving the main search costs more recall than the snippets are worth.
  Known consequence, kept deliberately: one heavy prompt (`cost-by-model-breakdown`) can
  end at the deadline with zero snippets. Hit@5 is measured on candidates, so the gate is
  unaffected, but a phase-3 caller must treat an empty snippet list as "no context" —
  which is what the design requires anyway.
- **Raising the guide-reference weight** (85 → 120/150) to surface files that only a guide
  names: 65.8/68.4%, and explain fell to 33%. Guide references are pointers; making them
  dominate costs the tasks where content evidence is right.
- **A +60 bonus for references from the agent handbook**: 65.8%, and the target file still
  did not enter the top five — its competitors had accumulated content, symbol and path
  evidence the pointer could not outrank.
- **Running the symbol search and the rerank concurrently** (`Promise.all`): 68.4% from
  73.7%. The rerank pool is then frozen before the symbol evidence exists, so a file the
  symbols would have lifted never enters the pool that decides the bonuses. The two passes
  have to stay ordered: evidence first, then the rerank over that ranking.
- **The guide's code symbols as extra rerank terms**: 65.8%. Function names almost never
  appear in prose, so they only diluted the coverage score.
- **Rerank pool 18 → 24**: 65.8%. The extra candidates are low-evidence files whose
  presence flattens the in-pool IDF that makes the bonuses meaningful.
- **Splitting the main grep into two concurrent halves** (measured 526 ms → 338 ms of
  wall clock): 65.8% from 73.7%, bug-fix 82.4% → 64.7%. Concurrency changed which hits
  survived the per-call caps, and the ranking lost real evidence. The saving was not
  worth it; the sequential symbol pass already fits.
- **A speculative symbol pass from name-matched guides** (to run both greps at once):
  68.4% from 76.3%. The symbols that matter come from the *content*-matched guides, which
  only exist after the first search.
- **Word-level stem path matching** (identifier words in addition to the substring
  ladder): 63.2% from 71.1%. It made every `session-*` / `model-*` file equal again.
- **Sections from every read guide** instead of the three chosen ones: 63.2%. The extra
  guides are read for a reason — they are the whole-document survivors.
- **Section-only references** (no whole-document refs): 28.9–44.7%.
- **Symbols from all sections of the chosen guides**: 68.4%; the matching sections are the
  signal, the rest is vocabulary.
- **Five sections instead of three**: 65.8%.
- **A heading-only reference tier above 100**: no change (the tier was already saturated).
- **Demoting “chronicling” docs** (history, cherry-pick, plan): 55.3% at the time — they
  name files from many areas, which vaguer prompts need.
- **Endpoint-glue penalty** for `route.ts`/`page.tsx`: no gain, removed.
- **Guide reference weights** 50/55/65/100, **4–5 guides**, **64 references**: no run beat
  the current values.

These are ranker problems, not safety problems: the suite pins that sensitive and
out-of-root candidates are refused (`lib/context-retrieval/safe-read.test.mjs`,
`lib/context-retrieval/retrieve.test.mjs`), and the latency and injection caps hold in
the eval run.

## Phase 4 — auxiliary rerank, built in shadow mode

The framework exists; a model does not ship with it. Nothing calls it on a normal turn and
nothing is injected: `runShadowRetrieval()` retrieves, asks a configured local model to
reorder the shortlist, logs the comparison, and returns. Turning it on is a settings change.

| Piece | File |
|---|---|
| Switch + model config | `lib/context-retrieval/retrieval-settings.ts`, `app/api/context-retrieval/settings/route.ts` |
| OpenAI-compatible adapter + response validation | `lib/context-retrieval/auxiliary-model.ts` |
| Shadow pass, JSONL log, aggregate report | `lib/context-retrieval/shadow.ts` |
| Side-by-side evaluation on the golden set | `scripts/retrieval-eval.mjs --compare` |

### The switch

Stored in Pi Web's own `<agentDir>/pi-web/settings.json` under `contextRetrieval`, beside
the artifact switch (never in pi's own settings file).

```ts
mode: "off" | "shadow" | "on"        // default "off"
auxiliary: {
  provider: "none" | "local" | "remote",   // default "none"
  endpoint: "http://127.0.0.1:11434/v1",     // OpenAI-compatible base URL
  model: "",                                 // empty = the server's default
  timeoutMs: 1500,
  allowRemote: false,                        // explicit consent, default off
}
```

`GET`/`PUT /api/context-retrieval/settings` read and write it. A malformed file, an invalid
mode or a bad endpoint all land on `off` / `none`: the risky direction is "on", so every
failure falls closed. A non-loopback endpoint is refused as `local`, and
`provider: "remote"` is refused without `allowRemote: true` — the request carries the user's
prompt and the repository's file paths, so sending them anywhere else is a separate
decision. Revoking `allowRemote` disables the provider in the same write.

### The contract the adapter enforces

`createOpenAiRanker()` talks to an OpenAI-compatible `/chat/completions`. What leaves the
process is the prompt, the candidate **paths** and the deterministic reasons — never file
contents, never tool output. What comes back is validated by `parseAuxiliaryOrder()`: JSON
only, only ids that were sent, deduplicated, capped; a wrong answer is refused rather than
trusted, so it cannot empty the candidate list. A timeout, an HTTP error, invalid JSON or an
empty order returns `ok: false` with a code (`timeout`, `http`, `invalid-json`,
`invalid-order`, `empty`) and the caller keeps the deterministic order. The model never
resolves a path, reads a file, runs a command or approves anything.

Sending file *content* would be a different, larger consent — a change to this module, not
a flag.

### The log

`runShadowRetrieval()` appends one JSON line per pass to
`<agentDir>/pi-web/context-retrieval-shadow.jsonl` (rotated at 2 MiB, one generation): mode,
provider, candidate count, both top-fives, agreement@5, the model's duration and failure
code, and the retrieval's duration/timed-out/injected-chars/snippet count. No prompt text,
no file content, no model prose: a shadow log runs on every turn of every session and must
never become a second copy of the conversation. `summarizeShadowRecords()` aggregates a log
into answer rate, mean agreement, mean latency and failure codes.

### Judging a model before using it

```bash
# deterministic only (the gate number)
npm run eval:retrieval -- --repeat=3

# deterministic vs. a local model, same candidates, both orders measured
npm run eval:retrieval -- --repeat=1 --compare   --aux-endpoint=http://127.0.0.1:11434/v1 --aux-model=qwen2.5:3b
```

`--compare` reports the auxiliary Hit@5 next to the deterministic one, agreement@5, mean
latency and failure codes; a non-loopback endpoint additionally needs `--allow-remote`.
Smoke-tested end to end against a throwaway local server that reverses the order: 6.0%
versus the deterministic 62.0%, i.e. the comparison measures both sides and a bad model
cannot hide behind agreement.

Only a `--compare` run above the gate justifies flipping `mode` to `shadow` (log real
turns) and later `on` (phase 3's injection switch).

### Measured: the auxiliary rerank does not help here

Run on the golden set with the local llama.cpp models on this machine
(`llama-server`, loopback, no API key, `--compare --repeat=1`):

| Model | Task asked of it | Candidates | Aux Hit@5 | Deterministic | Cost |
|---|---|---|---|---|---|
| qwen2.5-3b-instruct q4_k_m | rank 24 files | paths + reasons | 56.0% | 60.0% | 2.8 s/call |
| qwen2.5-3b-instruct q4_k_m | pick the best of 24 | paths + reasons | 52.0% | 60.0% | 3.1 s/call |
| qwen2.5-coder-7b q4_k_m | pick the best of 24 | paths + reasons | 56.3% | 62.0% | 4.5 s/call, 48/50 answered |
| qwen2.5-coder-7b q4_k_m | pick the best of 24 | paths + reasons + 600-char heads | 63.0% | 60.0% | 6.1 s/call, **27/50 answered** |
| qwen2.5-3b-instruct q4_k_m | pick the best of 24 | paths + reasons + 6×400-char heads | 53.1% | **61.2% on the same 49 tasks** | 11.7 s/call |

Reading: every configuration that answered the whole set ranked it *worse* than the
deterministic pipeline, including the one that saw code excerpts (53.1% against 61.2% on
the same tasks). The single row that looks better (7B + excerpts, 63.0%) answered only 27
of 50 tasks — the easy, short ones — before hitting a 30 s timeout, so it is not a
comparable number. Agreement@5 was 73–90% throughout: the model usually keeps the
deterministic order and makes it worse exactly when it intervenes.

Why this is not surprising in hindsight: the deterministic order already combines path,
guide-reference, symbol and content evidence that the model does not see, and a 3–7B
model on CPU needs 3–12 s per turn — four to sixteen times the whole retrieval budget.
The plan's own rule is to measure before enabling, and the measurement says no.

**Consequence:** `mode` stays `off`; the framework remains for a future model that can be
measured the same way (`--compare`), and for an explicit user choice. The launch gate is
still not met, so phase 3's injection stays blocked.

## Fitted weights (`scripts/fit-retrieval-weights.mjs`)

The ranker is a linear model over 19 evidence features whose coefficients were all tuned
by hand. The harness now fits them instead: it collects every candidate's evidence with
`onRankingEvidence`, labels it by the golden set, and runs a deterministic logistic
regression over the same features. Two variants are supported — from zero, and (default)
as an adjustment around the hand table with a ridge prior, so a signal the training corpus
never exercises keeps its hand-tuned value.

```
npm run fit:retrieval-weights -- --limit=300 --negatives=60 --transfer
```

**Measured: it does not transfer, and the harness proves it.** On 60 held-out mined tasks
the fit is +5 to +7 points over the hand table (41.7% → 50.0%). On the curated 50 tasks —
user-phrased symptoms, the thing the retriever is for — it *loses* 18 points (64.0% →
46.0%), with or without the prior.

The coefficients say why: commit subjects never name a file, quote an error or mention a
function, so `explicitPath`, `filenameMatch` and `errorText` get fitted towards zero, and
`guideReference` even goes negative because within the hard-negative pool the guides are
anti-correlated with the answer. A vector that wins on commit messages has learned the
shape of commit messages.

**Decision:** the hand table stays the default. The tool is the deliverable, and its
precondition is a training set of *user-phrased* tasks; when one exists, the same command
decides whether to adopt its vector, and `--transfer` is the guard that a corpus-specific
fit cannot quietly win.

## Next steps before phase 3

The remaining misses are ranked 8–284 rather than absent (see “Measured baseline”), so the
next gains are not coverage. In order of expected value:

1. **Close the `@1 → @5` gap** (39% → 75%): the answer is in the pool and usually in the
   ten; the remaining ranking work is about which of the top ten is first. The phrase
   stage is the newest and least tuned part (window 6, one bonus per pair); a second
   opinion from the *whole* document rather than the head, and a section-level score (which
   function of the file covers the request) are the two candidates.
2. **Candidate generation for the curated tail**: 10 of 50 curated tasks have no key file in
   the top twenty, and four of those are named by no document anywhere (`session-liveness`,
   `web-push`, `session-search`, `useDiffViewMode`). Every guide-side idea has now been
   measured and none moved the number (see the reverted list), so the next attempt is
   *vocabulary*: a co-occurrence table from the docs corpus (words of a section → the files
   that section names) used to expand a request's words into candidate paths. That is the
   only mechanism left that can reach a module whose name shares nothing with the request.
3. **A user-phrased training set.** Mining real session prompts (with the user's consent)
   would make the fitting path usable — and now that the ranker is a fusion model, what it
   should fit is the *list weights*, not eighteen score coefficients.
4. **Fill the index from the repo-map warm pass.** Both passes read the same files once;
   sharing that read is the obvious remaining optimisation.
5. **A real parser for the symbol field** (TypeScript Compiler API or tree-sitter) — it now
   has a real target: the declaration score, which is one of the two signals behind the
   last 11 points. The cost is still a runtime dependency this build does not ship.

The phase-4 framework is ready but unmeasured for anything but the local models above.
`npm run eval:retrieval -- --set=git-history` is now the number that decides whether a
ranker change is real; the curated `--repeat=3` run stays the number that is comparable
with everything recorded in this file.

**Files**：`lib/context-retrieval/policy.ts`, `lib/context-retrieval/safe-read.ts`, `lib/context-retrieval/retrieve.ts`, `lib/context-retrieval/rank.ts`, `lib/context-retrieval/terms.ts`, `lib/context-retrieval/query-terms.ts`, `lib/context-retrieval/git-search.ts`, `lib/context-retrieval/snippets.ts`, `lib/context-retrieval/guide-sections.ts`, `lib/context-retrieval/rerank.ts`, `lib/context-retrieval/repo-map.ts`, `lib/context-retrieval/repo-map-cache.ts`, `lib/context-retrieval/token-index.ts`, `lib/context-retrieval/token-index-cache.ts`, `lib/context-retrieval/text-evidence.ts`, `lib/context-retrieval/auxiliary-model.ts`, `lib/context-retrieval/shadow.ts`, `lib/context-retrieval/retrieval-settings.ts`, `lib/project-file-index.ts`, `lib/context-retrieval/eval/golden-set.ts`, `lib/context-retrieval/eval/git-history-tasks.ts`, `scripts/retrieval-eval.mjs`, `scripts/build-retrieval-golden-set.mjs`, `scripts/fit-retrieval-weights.mjs`
