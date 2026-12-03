import type { CommandHost } from "./host";
import type { CommandOf } from "../../pi/session-commands";

import { existsSync } from "fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { cacheSessionPath, invalidateSessionListCache } from "../../session-reader";
import { invalidateModelsCache } from "../../models-cache";
import { toSessionEntries } from "../../pi/entries";
import { abortRetry, abortBranchSummary, replayStateSystemPrompt, hasBindExtensions } from "../../pi/capabilities";
import { getUsageCostBreakdown } from "../../usage-breakdown";
import { UNSAVED_SESSION_FORK_ERROR } from "../wrapper";
/** session command handlers (stage C2-4); send() dispatches on command.type. */

export async function handleGetStateCommand(host: CommandHost, _command: CommandOf<"get_state">): Promise<unknown> {
        const model = host.inner.model;
        const contextUsage = host.inner.getContextUsage();
        return {
          sessionId: host.inner.sessionId,
          sessionFile: host.inner.sessionFile ?? "",
          isStreaming: host.inner.isStreaming,
          streamingMessage: host.inner.agent.state?.streamingMessage,
          isPromptRunning: host.pendingPromptCount > 0,
          isBashRunning: host.inner.isBashRunning,
          isCompacting: host.inner.isCompacting,
          autoCompactionEnabled: host.inner.autoCompactionEnabled,
          autoRetryEnabled: host.inner.autoRetryEnabled,
          steeringMode: host.inner.steeringMode,
          followUpMode: host.inner.followUpMode,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: host.inner.pendingMessageCount,
          queuedMessages: {
            steering: [...host.inner.getSteeringMessages()],
            followUp: [...host.inner.getFollowUpMessages()],
          },
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
          // An exact prompt is projected onto each run by the inline extension. Every other
          // session reports `agent.state.systemPrompt`, which replays the transcript: that is
          // what the model actually saw, including sections a `before_agent_start` handler
          // changed for the run. It stays empty until the first run persists a system message,
          // so a session that has not sent anything yet falls back to the session getter, which
          // renders the prompt from the current options. The getter alone would drop those
          // per-run changes again once the run ends.
          systemPrompt: host.exactSystemPrompt?.() ?? (replayStateSystemPrompt(host.inner) || host.inner.systemPrompt || ""),
          thinkingLevel: host.inner.agent.state?.thinkingLevel ?? "off",
          extensionStatuses: host.getExtensionStatuses(),
          extensionWidgets: host.getExtensionWidgets(),
          routedModel: host.getRoutedModel(),
          cacheWarming: host.getCacheWarming(),
        };
}

export async function handleSetModelCommand(host: CommandHost, command: CommandOf<"set_model">): Promise<unknown> {
        const { provider, modelId } = command as { provider: string; modelId: string };
        let model = host.inner.modelRuntime.getModel(provider, modelId);
        if (!model) {
          await host.inner.modelRuntime.refresh({ allowNetwork: false });
          model = host.inner.modelRuntime.getModel(provider, modelId);
        }
        if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
        await host.inner.setModel(model);
        invalidateModelsCache();
        invalidateSessionListCache();
        return { id: model.id, provider: model.provider };
}

export async function handleForkCommand(host: CommandHost, command: CommandOf<"fork">): Promise<unknown> {
        if (host.inner.isBashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        // Forking copies finished entries from disk into a new file and never
        // touches this AgentSession, so a running source keeps its run. Only an
        // idle source is shut down, because the browser moves to the child.
        const keepSource = host.isSessionRunningForReplacement();
        return host.withSessionReplacement("fork", async () => {
          const entryId = command.entryId as string;
          const sessionManager = host.inner.sessionManager;
          const currentSessionFile = host.inner.sessionFile;

          if (!sessionManager.isPersisted()) return { cancelled: true };
          if (!currentSessionFile) throw new Error("Persisted session is missing a session file");

          const entry = sessionManager.getEntry(entryId);
          if (!entry) throw new Error("Invalid entry ID for forking");

          const { newSessionId } = host.writeForkedSession(entry.parentId ?? null);
          if (!keepSource) await host.shutdownAfterSessionReplacement("fork");
          return { cancelled: false, newSessionId };
        });
}

export async function handleForkBranchCommand(host: CommandHost, command: CommandOf<"fork_branch">): Promise<unknown> {
        if (host.inner.isBashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        const entryId = command.entryId as string;
        const sessionManager = host.inner.sessionManager;
        const currentSessionFile = host.inner.sessionFile;
        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
        if (!sessionManager.getEntry(entryId)) throw new Error("Invalid entry ID for forking");
        if (!existsSync(currentSessionFile)) throw new Error(UNSAVED_SESSION_FORK_ERROR);

        const sessionDir = sessionManager.getSessionDir();
        const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
        const forkedPath = sourceManager.createBranchedSession(entryId);
        if (!forkedPath) throw new Error("Failed to create forked session");

        const newSessionId = SessionManager.open(forkedPath, sessionDir).getSessionId();
        cacheSessionPath(newSessionId, forkedPath);
        invalidateSessionListCache();
        return { cancelled: false, newSessionId };
}

export async function handleCloneCommand(host: CommandHost, command: CommandOf<"clone">): Promise<unknown> {
        if (host.isSessionRunningForReplacement()) {
          throw new Error("Cannot clone while the session is running");
        }
        const sessionManager = host.inner.sessionManager;
        const currentSessionFile = host.inner.sessionFile;
        const leafId = typeof command.leafId === "string" ? command.leafId : sessionManager.getLeafId();
        const branchHasAssistant = leafId && sessionManager.getBranch(leafId).some(
          (entry) => entry.type === "message" && entry.message.role === "assistant",
        );

        if (!currentSessionFile || !existsSync(currentSessionFile)) return { cancelled: true };
        if (!leafId || !branchHasAssistant) return { cancelled: true };

        return host.withSessionReplacement("clone", async () => {
          const sessionDir = sessionManager.getSessionDir();
          const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
          const clonedPath = sourceManager.createBranchedSession(leafId);
          if (!clonedPath || !existsSync(clonedPath)) throw new Error("Failed to clone current session branch");

          const newSessionId = SessionManager.open(clonedPath, sessionDir).getSessionId();
          cacheSessionPath(newSessionId, clonedPath);
          invalidateSessionListCache();
          await host.shutdownAfterSessionReplacement("clone");
          return { cancelled: false, newSessionId };
        });
}

export async function handleNavigateTreeCommand(host: CommandHost, command: CommandOf<"navigate_tree">): Promise<unknown> {
        if (host.inner.isBashRunning) {
          throw new Error("Cannot navigate while a shell command is running");
        }
        // `summarize` asks pi to summarize the branch being left onto the target (pi's
        // "Summarize branch?" in /tree); the request blocks until the summary is written,
        // and abort_branch_summary answers it with { cancelled: true, aborted: true }.
        const summarize = command.summarize === true;
        if (summarize) host.advancePhase({ type: "branch-summary-started" });
        try {
          return await host.navigateTreeKeepingToolSelection(command.targetId as string, {
            ...(summarize ? { summarize: true } : {}),
            ...(typeof command.customInstructions === "string" && command.customInstructions.trim()
              ? { customInstructions: command.customInstructions.trim() }
              : {}),
          });
        } finally {
          if (summarize) host.advancePhase({ type: "branch-summary-finished" });
        }
}

export async function handleAbortBranchSummaryCommand(host: CommandHost, _command: CommandOf<"abort_branch_summary">): Promise<unknown> {
        abortBranchSummary(host.inner);
        return null;
}

export async function handleSetThinkingLevelCommand(host: CommandHost, command: CommandOf<"set_thinking_level">): Promise<unknown> {
        // 0.86: setThinkingLevel clamps to getAvailableThinkingLevels() and
        // DeepSeek-compat models include their mapped levels in that list —
        // no manual state force-back needed anymore.
        host.inner.setThinkingLevel(command.level as string);
        invalidateSessionListCache();
        return null;
}

export async function handleCompactCommand(host: CommandHost, command: CommandOf<"compact">): Promise<unknown> {
        try {
          return await host.withFinalIdleReset(() =>
            host.inner.compact(command.customInstructions as string | undefined)
          );
        } finally {
          invalidateSessionListCache();
        }
}

export async function handleSetSessionNameCommand(host: CommandHost, command: CommandOf<"set_session_name">): Promise<unknown> {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        host.inner.setSessionName(name);
        invalidateSessionListCache();
        return null;
}

export async function handleGetSessionStatsCommand(host: CommandHost, _command: CommandOf<"get_session_stats">): Promise<unknown> {
        return {
          ...host.inner.getSessionStats(),
          sessionName: host.inner.sessionManager.getSessionName(),
          costBreakdown: getUsageCostBreakdown(toSessionEntries(host.inner.sessionManager.getEntries())),
          cacheWarming: host.getCacheWarming(),
        };
}

export async function handleGetLastAssistantTextCommand(host: CommandHost, _command: CommandOf<"get_last_assistant_text">): Promise<unknown> {
        return { text: host.inner.getLastAssistantText() ?? "" };
}

export async function handleReloadCommand(host: CommandHost, _command: CommandOf<"reload">): Promise<unknown> {
        if (host.extensionUiAbortController.signal.aborted) {
          host.extensionUiAbortController = new AbortController();
        }
        const activeToolNames = host.inner.getActiveToolNames();
        await host.waitForExtensionsBound();
        host.extensionStatuses.clear();
        host.resetExtensionWidgetsForReload();
        host.syncProjectTrust();
        await host.inner.reload();
        // pi rebuilds from the tools active before, then extensions adjust them as they start
        // again; carry that result so a tool one switched off during reload stays off.
        host.setActiveToolSelection(activeToolNames);
        if (!hasBindExtensions(host.inner)) {
          host.inner.extensionRunner.setUIContext?.(host.createExtensionUiContext(), "rpc");
        }
        invalidateModelsCache();
        return { success: true };
}

export async function handleAbortCompactionCommand(host: CommandHost, _command: CommandOf<"abort_compaction">): Promise<unknown> {
        host.inner.abortCompaction();
        return null;
}

export async function handleAbortCommand(host: CommandHost, _command: CommandOf<"abort">): Promise<unknown> {
        host.forceShutdownOnIdle = true;
        // Arm the forced cleanup now: the reset above ran before this flag,
        // and the final reset only runs once the SDK run has unwound.
        host.resetIdleTimer();
        // Stop must unwind extension commands that have not started the agent yet.
        host.extensionUiAbortController.abort(new DOMException("Extension UI cancelled by Stop", "AbortError"));
        // A prompt still waiting for MCP servers is withdrawn before it starts a run.
        if (host.mcpPromptWait) {
          const wait = host.mcpPromptWait;
          wait.controller.abort();
          await wait.done;
        }
        try {
          await host.withFinalIdleReset(() => host.inner.abort());
          return null;
        } finally {
          if (!host.isRunning()) host.forceShutdownOnIdle = false;
        }
}

export async function handleAbortRetryCommand(host: CommandHost, _command: CommandOf<"abort_retry">): Promise<unknown> {
        // Cancel an in-flight auto-retry backoff without aborting the whole run.
        abortRetry(host.inner);
        return null;
}

export async function handleAbortBashCommand(host: CommandHost, _command: CommandOf<"abort_bash">): Promise<unknown> {
        host.forceShutdownOnIdle = true;
        host.resetIdleTimer();
        host.inner.abortBash();
        return null;
}

export async function handleClearQueueCommand(host: CommandHost, _command: CommandOf<"clear_queue">): Promise<unknown> {
        // Full clear only: pi has no single-item dequeue, and clear+requeue
        // races against the agent loop pulling messages mid-flight.
        return host.inner.clearQueue();
}

