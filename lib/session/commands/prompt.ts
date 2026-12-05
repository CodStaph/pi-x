import type { CommandHost } from "./host";
import type { CommandOf } from "../../pi/session-commands";

import { mcpPromptPreparation } from "../../mcp-command";
import { notifyRunningChange } from "../registry";
import { invalidateSessionListCache } from "../../session-reader";
import { MCP_WAIT_STOPPED_MESSAGE } from "../wrapper";

/** prompt command handlers (stage C2-4); send() dispatches on command.type. */

export async function handlePromptCommand(host: CommandHost, command: CommandOf<"prompt">): Promise<unknown> {
        // Serialize only admission. Once the preceding prompt has either
        // passed or failed preflight, the SDK can atomically decide whether
        // this submission starts a run or joins its streaming queue.
        const releaseAdmission = await host.acquirePromptAdmission();
        try {
          if (host.inner.isBashRunning) {
            throw new Error("Cannot send a prompt while a shell command is running");
          }
          if (host.extensionUiAbortController.signal.aborted) {
            host.extensionUiAbortController = new AbortController();
          }
          const promptImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
          const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
          let preflightAccepted = false;
          let preflightSettled = false;
          let promptSettled = false;
          let acceptPreflight!: () => void;
          let rejectPreflight!: (error: unknown) => void;
          const preflight = new Promise<void>((resolve, reject) => {
            acceptPreflight = () => {
              preflightAccepted = true;
              host.agentRunNeedsCompletion = true;
              if (preflightSettled) return;
              preflightSettled = true;
              resolve();
            };
            rejectPreflight = (error) => {
              if (preflightSettled) return;
              preflightSettled = true;
              reject(error);
            };
          });
          const finishPrompt = () => {
            if (promptSettled) return;
            promptSettled = true;
            host.pendingPromptCount = Math.max(0, host.pendingPromptCount - 1);
            if (host.pendingPromptCount === 0) {
              host.pendingPromptPreview = null;
              invalidateSessionListCache();
              host.advancePhase({ type: "prompt-settled" });
            }
            host.resetIdleTimer();
            // The prompt promise settles AFTER agent_end/agent_settled were
            // broadcast (the SDK resolves it only once the run is fully idle),
            // and pendingPromptCount kept isRunning() true until now. Without
            // this broadcast the last frame on the running-events stream still
            // contains the session id and the sidebar spinner never stops.
            notifyRunningChange();
            host.notifyAgentRunCompleteIfIdle();
          };

          host.pendingPromptCount += 1;
          // Admission onto an idle session names the admitted phase; onto a
          // running one the prompt queues behind the turn (the concurrency
          // dimension, REQ-07). A racing agent_start that has not flipped the
          // flags yet still lands on prompting via the agent-start signal.
          host.advancePhase(host.isRunning() ? { type: "prompt-queued" } : { type: "prompt-admitted" });
          // A submitted prompt belongs in the list before MCP/preflight or the
          // SDK's first message. Composer warm-up never enters this path.
          host.pendingPromptPreview ??= {
            text: typeof command.message === "string" ? command.message : "",
            timestamp: Date.now(),
          };
          invalidateSessionListCache();
          // Admission already makes isRunning() true; the SDK's agent_start
          // (and its broadcast) may lag behind preflight by a beat.
          notifyRunningChange();
          // A prompt that may start a run first connects the session's MCP servers and
          // waits for the ones still connecting. The SDK runs before_agent_start before a
          // run has an abort signal, so Stop is honoured here: it ends the wait, and the
          // message is rejected unsent, which returns it to the composer. pi runs an
          // extension command before anything else and starts no run for it: another
          // extension's command skips this, and the built-in `/mcp`, which acts on the
          // registered servers, registers them without waiting (`mcpPromptPreparation()`).
          const mcpPreparation = host.mcpHost && !host.inner.isStreaming
            ? mcpPromptPreparation(typeof command.message === "string" ? command.message : "", host.extensionCommandCandidates())
            : "none";
          if (host.mcpHost && mcpPreparation !== "none") {
            const controller = new AbortController();
            const waited = host.mcpHost.prepareForPrompt(controller.signal, { wait: mcpPreparation === "wait" })
              .catch((error: unknown) => {
                console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
              })
              .then(() => {
                if (!controller.signal.aborted) return;
                finishPrompt();
                throw new Error(MCP_WAIT_STOPPED_MESSAGE);
              });
            const wait = { controller, done: waited.then(() => undefined, () => undefined) };
            host.mcpPromptWait = wait;
            try {
              await waited;
            } finally {
              if (host.mcpPromptWait === wait) host.mcpPromptWait = null;
            }
          }
          let prompt: Promise<void>;
          try {
            prompt = host.inner.prompt(command.message as string, {
              ...(promptImages?.length ? { images: promptImages } : {}),
              ...(streamingBehavior ? { streamingBehavior } : {}),
              source: "rpc",
              // Match pi's RPC contract: acknowledge only after synchronous prompt
              // validation and extension preflight have accepted the submission.
              // Every disposition (handled, queued, started) is an acceptance; a
              // rejected prompt never calls this and rejects `prompt` instead.
              preflightResult: () => acceptPreflight(),
            });
          } catch (error) {
            finishPrompt();
            throw error;
          }

          void prompt.then(() => {
            // Compatibility fallback if a future SDK resolves without invoking
            // the internal callback. This waits for the run, but never acks early.
            acceptPreflight();
            finishPrompt();
            if (!streamingBehavior) host.emit({ type: "prompt_done" });
          }, (error) => {
            rejectPreflight(error);
            finishPrompt();
            invalidateSessionListCache();
            // A preflight rejection is returned by the POST itself. Only an
            // unexpected failure after acceptance needs the asynchronous event.
            if (preflightAccepted) {
              host.emit({
                type: "prompt_error",
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              if (!streamingBehavior) host.emit({ type: "prompt_done" });
            }
          }).catch((error) => {
            console.error(
              "[pi-web] prompt completion handler failed:",
              error instanceof Error ? error.message : error,
            );
          });

          await preflight;
          return null;
        } finally {
          releaseAdmission();
        }
}

export async function handleSteerCommand(host: CommandHost, command: CommandOf<"steer">): Promise<unknown> {
        const steerImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await host.inner.steer(command.message as string, steerImages?.length ? steerImages : undefined);
        return null;
}

export async function handleFollowUpCommand(host: CommandHost, command: CommandOf<"follow_up">): Promise<unknown> {
        const followImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await host.inner.followUp(command.message as string, followImages?.length ? followImages : undefined);
        return null;
}

