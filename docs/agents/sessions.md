# Sessions, branching and live events

## AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id in `globalThis.__piSessions` (`globalThis` survives Next.js hot reload; a module-level Map does not). Concurrent `startRpcSession()` calls share one start Promise (`globalThis.__piStartLocks`). Idle timeout: 10 minutes (`PI_WEB_IDLE_TIMEOUT_MS`, `0` disables).
- Stop cannot cancel a run awaiting a promise that ignores the abort signal (a third-party extension handler or tool): `inner.abort()` never returns. So Stop (`abort`, `abort_bash`) sets `forceShutdownOnIdle` and arms the idle timer, shutting the wrapper down one idle timeout after the first Stop even while it runs. Later commands (a reload's `get_tools`, Stop again) must not push that deadline back; with `PI_WEB_IDLE_TIMEOUT_MS=0` it still arms, at 10 minutes.
- **A wrapper is closing from the moment `shutdown()` or `destroy()` starts**: `isAlive()` turns false at once, so routes stop sending it commands, but `startRpcSession()` builds the replacement only once it has disposed (`closingRpcSessionWait()`, at most the shutdown deadline plus 1 s). Until then it owns the session: an extension's `session_shutdown` may append to the file, and `dispose()` releases provider resources (a Codex websocket) by session id. `setRpcSessionTools()` waits likewise for a closing wrapper or a start under way, then applies the selection to the resulting wrapper, never through a second `SessionManager`. A stuck run counts as busy (`isRunning()`) until disposal.
- The closing wrapper stays in `__piSessions` until disposed or replaced; its `onDestroy` removes the entry only while it still points at that wrapper, or a late cleanup would unregister the replacement. `registerRpcWrapper()` clears the callback of the entry it replaces (a pre-hot-reload wrapper still deletes by id).
- Extensions get `PI_WEB_SHUTDOWN_DEADLINE_MS` (5 s; `0` or invalid keeps the default) for `session_shutdown`, then the wrapper logs once and disposes anyway: closing an MCP connection has no upper bound. Extension binding is awaited first, without a deadline.

## Fork never touches the running AgentSession
Never fork through `AgentSession.fork()` / `AgentSessionRuntime.fork()`: they replace the session in place (`inner.sessionId` becomes the new id; the current run is aborted first), so a wrapper registered under the old id would serve the forked state and corrupt the `parentSession` chain.

`send("fork")` / `send("fork_branch")` open a separate `SessionManager` on the source file and `createBranchedSession()` from it. So forking works **while the source runs** (only a running `!` shell command refuses): pi appends each finished entry synchronously in this process, and the in-flight assistant message lands after the fork point. A source with no file yet is refused with the upstream "has not been saved yet" wording. After a `fork` (never `fork_branch`) an idle source is shut down, since the browser moves to the child; a running one keeps its run and its running row. `clone` refuses a running session: it copies the current branch, which is the run in progress.

## In-session branching waits for the run
pi's `navigateTree()` refuses while streaming or compacting: the file has one leaf pointer that the run appends under, and navigating swaps the agent's context. So "Edit from here" is hidden while busy, the BranchNavigator renders read-only (`locked`) with a note, and `handleLeafChange` refuses (switching only the view would show the live run under another branch). To branch from a running session, fork it.

## Two kinds of branching — don't confuse them
- **Fork** ("New session" on a user message): a new `.jsonl` file, shown as a child in the sidebar via the `parentSession` header field.
- **In-session branch** ("Edit from here" / BranchNavigator): `navigate_tree` within one file; entries share a `parentId`. Switching calls `/api/sessions/[id]/context?leafId=`.

## Session files can be fully rewritten
`parentSession` in the header is **display metadata only**, so rewriting the whole file with `writeFileSync` is safe (pi does it in migrations); cascade-reparenting children on delete relies on this.

## ToolCall field normalization
Pi stores `{type:"toolCall", id, name, arguments}`; `ToolCallContent` uses `{toolCallId, toolName, input}`. `normalizeToolCalls()` (`lib/normalize.ts`) converts in both `session-reader.ts` (file load) and `handleAgentEvent` (`hooks/useAgentSession.ts`, streaming).

## Provider signatures in browser messages

Browser display copies omit content-block `thinkingSignature`, `textSignature`, and `thoughtSignature` through `lib/message-signatures.ts`. OpenAI reasoning signatures can contain `encrypted_content` needed for model continuation. `entryToUiMessage()` covers history and context pages; `projectTreeForResponse()` covers full navigation trees; `toClientAgentEvent()` covers assistant starts/ends and standalone tool calls. Reconnect snapshots pass through that event projection, while snapshot deduplication compares the original SDK message reference. The projection copies signed assistant messages and blocks, preserving visible content, display flags, and nested tool arguments. SDK state, persisted sessions, forks, and the raw entries embedded in HTML/JSONL exports retain their provider signatures for restoration and continuation.

## SSE reconnect on page refresh mid-stream
On mount `useAgentSession` loads the history, then `GET /api/sessions/[id]/state` (`loadSession(…, includeState)`): `state.isStreaming` or `state.isPromptRunning` resumes the run in the UI, and `thinkingLevel` / `isCompacting` sync from it. No reconnect is needed: the selected session's stream stays open whether or not it runs (`maintainEventsConnected()`, warm-session effect), and its `connected` event carries `isStreaming`.

## Loading older history (`components/ChatWindow.tsx`)
The chat renders the last `visibleCount` rows, kept at least the loaded message count, with a sentinel above them while rows are hidden or the server has older entries (`hasEarlierMessages`, paged with `loadContext(…, before)`). Rows are not messages: a turn's answer and its thinking render as two, so loaded rows can outnumber the window; with nothing older on the server, reaching the sentinel widens the window (`getNextVisibleCount()`). The sentinel element is state (a callback ref), so the observer attaches whenever it appears, and the observer is renewed when the window grows: IntersectionObserver reports only changes, so a sentinel still in view would wait for the user to scroll away and back.

## Compaction SSE events
`handleAgentEvent` accepts `compaction_start` / `compaction_end` and the older `auto_compaction_*` pair to keep `isCompacting` in sync. Manual compact is a blocking POST: `isCompacting` holds until it returns, the button meanwhile Stop compaction (`abort_compaction`).

## Streaming token rate
The streaming reply's `t/s` counts estimated tokens from when its first ones showed. That start lives in `lib/stream-token-rate.ts`, keyed by the reply (provider, model and request `timestamp`), not in `MessageView`: switching sessions remounts the chat, and a start taken at the remount divided every token streamed so far by a fraction of a second. A reply joined with no record (a reload) counts only the tokens that follow.

## Auto-retry banner
`auto_retry_start` shows "Retrying (n/max)…" above the composer for the backoff wait. The retried run's `agent_start` clears it, as pi's TUI replaces its retry indicator at that run's `turn_start`: pi emits a successful `auto_retry_end` only with the retry's first complete assistant message, minutes into a long reply. `auto_retry_end`, `agent_end` and settling clear it too.

## Tool execution events on the SSE stream
- Calls made through `ctx.executeTool()` (a codemode script's) emit `tool_execution_*` with `parentToolCallId` and ids `<parent>/<n>`. `toClientAgentEvent()` sends their start and end slim and drops their updates; test for nesting *before* rebuilding an update, which keeps only `toolCallId`, `toolName` and `partialResult` (a nested update would reach the browser as a top-level tool). `handleAgentEvent` keeps them out of the running-tools phase; `AgentSessionWrapper` never records them for replay, a parent's end forgets every id under `<parent>/`, and `agent_end` clears the replay set.
- `tool_execution_end` never carries `result` (up to 1 MiB of bash output): the browser renders the tool result message that follows. `entry_appended` is omitted. A codemode update's `details.calls` keeps the newest 200, `omittedCalls` counting the rest.
- `createAgentEventStream()` coalesces `tool_execution_update` per `toolCallId` (latest wins, `TOOL_UPDATE_COALESCE_MS`) and discards that id's pending update before forwarding its `tool_execution_end` (`agent_end` discards all), or the tool would read as running again. Everything else goes at once, so a pending update can arrive after unrelated events.
- A codemode card shows the script in the box any tool's input uses (plain text) and its `details.calls` as rows, never as cards: those calls never reach the model as tool calls. `handleAgentEvent` keeps a running script's progress snapshot in `activeToolResults`, as for shell output, so calls list while they run.

## Transcript system messages, usage entries and context edits (pi >= 0.86)
- A new session's first request persists a `message` entry with `role: "system"` (prompt sections, tool declarations); prompt or tool changes append more, announced with `message_start` / `message_end`. They are provider input, never conversation: `toClientAgentEvent()` drops them (they carry every tool schema), `handleAgentEvent` skips strays, `entryToUiMessage()` returns null, and `BranchNavigator` / `lib/project-tree.ts` never label or preview a branch with one. They still count toward `messageCount` and `totalMessages`, as in the SDK.
- `usage` entries (`kind: "cache_warm"`): billed prompt-cache warming outside model context; `computeSessionStats()` adds them like compaction usage so counters match the TUI's `/session`.
- `context_edit` entries omit or replace an earlier entry's model context without changing raw history; the UI ignores them. A retain-none compaction stores its own id in `firstKeptEntryId`.
- `listSessionsIncremental()` must keep `SessionManager.listAll()`'s order: newest mtime first, then reverse filename, stable for equal activity time.

## Running state polling + reconciliation
- The sidebar polls `/api/agent/running` every 2.5 s while the tab is visible; the session-list response is the initial fallback.
- `invalidateSessionListCache()` bumps the generation but **keeps** the previous scan, fresh only while its generation matches. Callers needing only metadata (search hits to sidebar rows) pass `listAllSessions({ allowStale: true })` to read it while it rebuilds in the background, accepting that a seconds-old session is missing.
- `useAgentSession` treats per-session SSE as primary and opens it before each prompt. `prompt_done` completes the UI stage and notification at once, but the stream stays open for the next prompt: the selected session's while selected (`scheduleEventStreamClose()` skips it), any other's for a 30-second grace window. `agent_start` cancels the close timer; `agent_settled` finishes extension-injected runs that have no wrapper-level `prompt_done` and starts a fresh grace window. Never close on the first `agent_end`: retries, compaction and extension-queued messages continue the same logical prompt.
- While a run is active, `useAgentSession` polls `GET /api/agent/[id]` and reconciles on `visibilitychange` / `online`, for terminal events missed by background tabs or half-open connections.
- Reconciliation syncs `contextUsage` before the busy return so the ring and stats panel advance during long tool loops. `/session` also syncs the returned usage; both paths discard responses from an older session generation or prompt run.
- Prompt runs carry a monotonic run id; late SSE or reconciliation answers from an old run must be ignored, or they resurrect stale streaming bubbles.
- Every SSE (re)connection is gated on `sessionHookMountedRef`. Under React Strict Mode (`next dev`) the mount-only effect's cleanup clears it and restores it only after the warm-session effect re-runs, so that effect must re-assert it before `maintainEventsConnected()`, or a dev tab never opens its stream.

## Exported session HTML
- `/api/sessions/[id]/export` delegates to pi's export helper (CLI `--export`, falling back to `dist/core/export-html`). The generated HTML is returned as is: since pi 1.5.0 the template walks the session tree iteratively, so the fork's old string patch was removed with the 1.8.0 upgrade (re-adding it makes every export fail with `sortChildren expected 1 match, found 0`).

## Session read path — five layers and invalidation

A session list read crosses five layers, each with its own cache and its own invalidation condition. Understanding which layer a change invalidates is what keeps cross-window views coherent (REQ-06).

```
disk (.jsonl files)
  │  written by pi (this process) or the pi CLI (another process)
  ▼
[1] scanner — lib/session-reader.ts loadAllSessions()
    │  reads each file's header + counts; the SDK's SessionManager is the
    │  fallback for files it cannot parse
  ▼
[2] reader cache — globalThis.__piSessionListCache { data, ts, generation }
    │  keyed on generation; TTL 30 s (SESSION_LIST_CACHE_TTL_MS)
    │  coalescing: __piSessionListPromise shares one in-flight scan
    ▼
[3] data cache — lib/session-data-cache.ts (per session id)
    │  full message data for one session; prefetch on sidebar hover
    ▼
[4] view cache — client SessionSidebar.tsx fetch state
    │  cwd-guarded (a stale response for another project is dropped);
    │  once a polled snapshot arrives it is the source of truth
    ▼
[5] revision — sessionListVersion counter (bumped per mutation)
    │  polled by the client; a bump tells every window to refetch
    ▼
browser sidebar rows
```

**Invalidation conditions per layer:**

| Layer | Invalidated when | Mechanism |
|---|---|---|
| [1] scanner | a file's mtime+size changes, or a new/deleted file | `loadAllSessions()` re-stats every file; `invalidateSessionManagerCache(filePath)` drops one file's SDK parse cache (delete/rename) |
| [2] reader cache | any mutation in this process (rpc-manager turns, session start/delete), or TTL expiry, or `force` | `invalidateSessionListCache()` bumps `__piSessionListGeneration`; stale-generation results are discarded, not served |
| [3] data cache | the session's file is rewritten (in-place rewrite keeps mtime) | keyed per session id; a rewrite invalidates through the reader's generation bump — the client refetches and overwrites |
| [4] view cache | the client's own fetch resolves, or `sessionListVersion` differs from the last polled value | refetch on version bump; cwd guard drops cross-project staleness |
| [5] revision | every mutation that changes the list (create/delete/rename/turn) | counter read by `/api/sessions`; cross-window: a file another process writes bumps it through the membership check (`checkSessionMembership` polls the sessions dir) |

**Cross-process notes:**

- Files another process (the pi CLI) writes are invisible to this process's caches: the reader cache is generation-keyed to this process's mutations only. The membership check (`checkSessionMembership`, 5 s cadence) is what bumps the revision for foreign writes — that is the cross-window signal, and it is why `/api/sessions` gains a row written by another server within one poll without any push.
- The deleted scanner (an earlier incremental reader with its own per-file mtime+size cache, removed with REQ-06 after proving it had zero production callers — its own test exercised it, nothing read its output) had the same role; the reader layer above absorbed it. Removing it changed no behavior.

**Files**：`lib/rpc-manager.ts`, `lib/session-reader.ts`, `lib/normalize.ts`, `hooks/useAgentSession.ts`, `app/api/agent`, `app/api/sessions`, `components/BranchNavigator.tsx`, `components/MessageView.tsx`, `lib/project-tree.ts`, `lib/stream-token-rate.ts`, `lib/message-signatures.ts`
**状态**：implemented（活文档，随实现更新）
