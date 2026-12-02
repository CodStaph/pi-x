import type { CommandHost } from "./host";
import type { CommandOf } from "../../pi/session-commands";

import { createProjectCommandBashOperations } from "../../project-command-env";
import { notifyRunningChange } from "../registry";
import { invalidateSessionListCache } from "../../session-reader";

/** bash command handlers (stage C2-4); send() dispatches on command.type. */

export async function handleBashCommand(host: CommandHost, command: CommandOf<"bash">): Promise<unknown> {
        if (host.pendingPromptCount > 0 || host.inner.isStreaming || host.inner.isCompacting || host.inner.isBashRunning) {
          throw new Error("Cannot run a shell command while the session is busy");
        }
        const execution = host.inner.executeBash(
          command.command as string,
          undefined,
          {
            excludeFromContext: command.excludeFromContext as boolean | undefined,
            operations: createProjectCommandBashOperations({
              shellPath: host.inner.settingsManager.getShellPath(),
            }),
          },
        );
        notifyRunningChange();
        host.advancePhase({ type: "bash-started" });
        try {
          const result = await execution;
          host.persistBashOnlySession();
          return result;
        } finally {
          host.advancePhase({ type: "bash-finished" });
          host.resetIdleTimer();
          invalidateSessionListCache();
          // executeBash emits no start/end SDK events (only output deltas);
          // keep the running-events stream in sync from the RPC boundary.
          notifyRunningChange();
        }
}

export async function handleAbortBashCommand(host: CommandHost, _command: CommandOf<"abort_bash">): Promise<unknown> {
        host.forceShutdownOnIdle = true;
        host.resetIdleTimer();
        host.inner.abortBash();
        return null;
}

