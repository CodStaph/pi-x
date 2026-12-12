# Stage C2-3 / C2-4 — splitting the session runtime

Status: **done — steps 1–4 complete.** This records what the split needed so a later
attempt does not rediscover it. `P2` of `docs/architecture-improvement-plan.zh-CN.md` asked for
`lib/session/start.ts` and `lib/session/wrapper.ts`; the dependency below had to be cleared
first, and the command switch then split into `lib/session/commands/` (the `send()`
dispatch now looks up handlers instead of carrying 31 cases).

## What is there now

| Piece | Lines | Notes |
|---|---:|---|
| `AgentSessionWrapper` class | `lib/session/wrapper.ts` | was 336–2310 of `lib/rpc-manager.ts` |
| `startRpcSession()` + controller | `lib/session/start.ts` | was 2524–2753 + the controller block |
| command switch | `lib/session/commands/*.ts` | 31 cases, `send()` is now a dispatch |
| `lib/rpc-manager.ts` total | **211** | re-export shell, setRpcSessionTools, getRpcSessionInfos |

Step 4 grouped the 31 cases by domain (`prompt/session/tools/ui/bash.ts`); handlers run
against a `CommandHost` interface that exposes exactly the internals the switch needs.
One real bug was caught by the tests and fixed along the way: dispatching with
`return handleX(this, command)` released `activeMutatingCommands` in send()'s
`finally` before the command finished — the session-replacement rejection tests
caught it; the dispatch now awaits each handler inside the `try`.

Couplings that make a plain `git mv` insufficient:

1. **A cycle.** `startRpcSession()` constructs the wrapper (`new AgentSessionWrapper(...)`),
   and the wrapper calls back into `startRpcSession()` twice:
   - `createExtensionCommandContextActions().newSession` (extension `ctx.newSession`);
   - `newSessionForExtension()` (`__ext__…` keys).
2. **Sixteen test files** construct the wrapper directly:
   `lib/rpc-manager*.test.mjs`, `lib/rpc-session-info.test.mjs`,
   `lib/session-reader-external-write.test.mjs`, and three integration suites
   (`builtin-extensions`, `mcp-host`, `mcp-read-only-policy`). Any constructor-signature
   change touches all of them.
3. **Shared module-level symbols** the class uses and other modules/tests import:
   `IDLE_RESET_EVENT_TYPES`, `SESSION_IDLE_TIMEOUT_MS`, `SESSION_SHUTDOWN_DEADLINE_MS`
   (via `resolveSessionShutdownDeadlineMs`, which has its own test),
   `MCP_WAIT_STOPPED_MESSAGE`, `PlainTextTheme`, `resolveActiveToolNames`,
   `closingRpcSessionWait`.

## The dependency that has to break first

The cycle is real, not stylistic: `start` needs the class, the class needs `start`.
Three ways out, in increasing order of blast radius:

**A. Inject the start function (recommended).** Add to `AgentSessionWrapperOptions`:

```ts
/** Starts a replacement session; supplied by lib/session/start.ts (breaks the cycle). */
startSession?: (sessionId: string, sessionFile: string, cwd: string | undefined, options?: RpcSessionStartOptions) =>
  Promise<{ session: AgentSessionWrapper; realSessionId: string }>;
```

`newSessionForExtension()` and `newSession` use it and throw a named error when it is
absent (only extension-driven replacement needs it). `startRpcSession()` passes
itself. The 16 test files keep working because the parameter is optional and only the
extension-session-actions suite exercises those two paths (that suite must pass a stub
and assert it was called).

**B. Keep both in one file.** No split; the file stays ~2750 lines. Rejected by the
plan's goal (a file small enough that a merge conflict is local), and it leaves the
whole session runtime on one upstream-owned path.

**C. Dynamic `import()` inside the wrapper.** Breaks the cycle with no signature
change, but hides the dependency from `tsc` and from a reader. Rejected.

## Execution order (when the window opens)

Each step is a separate commit; `lib/rpc-manager.ts` keeps re-exports so no call site
changes in the same step.

1. **Add `startSession` to the wrapper options (no move). — DONE (`0bfa68c`).**
   `AgentSessionWrapperOptions.startSession` exists; `newSessionForExtension()` and
   `moveToReplacementSession()` call it, `startRpcSession()` and the subagent
   controller's `registerSession` inject `startRpcSession`, and a wrapper built
   without one fails with a named error instead of silently importing the module.
   Two tests in `lib/rpc-manager-extension-session-actions.test.mjs` pin both the
   injection (arguments + `session_replaced`) and the missing-starter error.
   **The class still lives in `lib/rpc-manager.ts`; the cycle is what step 1
   removed.**
2. **Move the class to `lib/session/wrapper.ts`. — DONE.** The class, its types, its
   constants (`IDLE_RESET_EVENT_TYPES`, the two timeout resolvers,
   `MCP_WAIT_STOPPED_MESSAGE`, `PlainTextTheme`, `resolveActiveToolNames`) and the
   helpers only it uses moved; `rpc-manager.ts` keeps re-exports so no call site
   changed. Acceptance met: `rpc-manager.ts` went 2807 → ~590 lines, `tsc` passes,
   the full suite passes (3082), `npm run drift` recomputed (`rpc-manager.ts`
   structural drift 652 → 1909, recorded with a reason), `npm run drift:sdk`
   ratchet raised deliberately (the wrapper module is a new SDK-importing file;
   no new coupling). The source-sentinel tests that read `rpc-manager.ts` for
   class internals now read `lib/session/wrapper.ts`.
3. **Move `startRpcSession()` + `closingRpcSessionWait()` to `lib/session/start.ts`. — DONE.**
   The subagent controller moved with them (startRpcSession constructs and injects
   it; keeping it in rpc-manager would have cycled start → rpc-manager → start).
   `rpc-manager.ts` keeps re-exports; acceptance met: the file is now ~210 lines
   (registry re-exports, wrapper/start re-exports, setRpcSessionTools,
   getRpcSessionInfos), `tsc` passes, the full suite passes, `npm run drift`
   recomputed (rpc-manager structural drift 1909 → 2169: moving code out of an
   upstream-owned file grows its diff), `npm run drift:sdk` ratchet raised twice,
   deliberately, once per moved module (no new coupling). Source sentinels that
   read rpc-manager.ts for startup or controller internals now read start.ts.
4. **Then C2-2 (`lib/session/commands/*`).** The command switch can only move once the
   wrapper is its own module with an explicit surface; before that a handler would need
   `ctx: any` and would undo stage A's typing.

## Why it is not done yet

- **Step 1 changed a constructor signature** used by 16 test files. It landed on its
  own (0bfa68c) and kept every existing call working, because the option is optional.
  A follow-up upstream merge would conflict with it in `lib/rpc-manager.ts` — the file
  the fork already drifts 652 structural lines in — which is why the remaining steps
  still wait for a quiet window.
- **The plan says so.** Stage C's C3 requires "错开合并窗口"; `component-updates.yml`
  is `workflow_dispatch`, so there is no automated signal that a merge is not imminent.
  Moving 2000 lines immediately before one is the worst case in `fork-ownership.json`'s
  risk model ("merges cleanly while being wrong").
- **No user-visible payoff.** The split is a maintainability change; `npm test` passing
  is the only proof it worked. Doing it without a quiet window trades a small, known
  cost (a big file) for a larger, unknown one (a silent merge conflict).

## What "done" looks like

| Check | Target |
|---|---|
| `lib/rpc-manager.ts` | ≤ 400 lines (registry, re-exports, subagent controller) |
| `lib/session/wrapper.ts` | the class + its constants, no `rpc-manager` import |
| `lib/session/start.ts` | `startRpcSession()` + `closingRpcSessionWait()` |
| constructor | one optional `startSession`, one test proving it is used |
| call sites | none changed (`rpc-manager.ts` re-exports) |
| `npm run drift` / `check:ownership` | recomputed, still green |

**Files**：`lib/session/wrapper.ts`, `lib/session/start.ts`, `lib/rpc-manager.ts`
