import type { PiAgentMessage } from "../pi-types";
import type { ToolResultMessage } from "../types";
import { CODEMODE_TOOL_NAME, getCodemodeProgress } from "../codemode-view";
import { getToolExecutionProgress } from "../tool-execution-progress";

/**
 * Client session state machine (stage REQ-02 steps 2-3 of
 * docs/architecture-remediation-plan.zh-CN.md): the pure-function reducer half
 * of hooks/useAgentSession.ts. The transport layer (lib/session/transport.ts)
 * feeds events here; the hook renders the resulting state. Side effects
 * (notices, extension UI dialogs, session loads) stay in the hook and call the
 * reducer for the state slice they mutate.
 */

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string; progress?: string }[] }
  | null;

export interface RetryInfo {
  attempt: number;
  maxAttempts: number;
  errorMessage?: string;
}

export interface SummarizationRetry {
  attempt: number;
  maxAttempts: number;
}

export interface PendingBashState {
  command: string;
  excludeFromContext: boolean;
  output: string;
}

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

export interface ExtensionUiRequest {
  id: string;
  [key: string]: unknown;
}

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface ClientSessionState {
  agentRunning: boolean;
  sdkAgentActive: boolean;
  agentPhase: AgentPhase;
  retryInfo: RetryInfo | null;
  isCompacting: boolean;
  compactError: string | null;
  compactNotice: string | null;
  compactResult: CompactResultInfo | null;
  summarizationRetry: SummarizationRetry | null;
  pendingBash: PendingBashState | null;
  liveThinkingLevel: string | null;
  queuedMessages: QueuedMessages;
  extensionDialogs: ExtensionUiRequest[];
  extensionCustomUis: ExtensionUiRequest[];
  activeToolResults: Map<string, ToolResultMessage>;
  messages: PiAgentMessage[];
  rpcPromptPending: boolean;
  optimisticUserMessageKey: string | null;
}

export const PENDING_BASH_OUTPUT_CAP = 16_000;

export const INITIAL_CLIENT_STATE: ClientSessionState = {
  agentRunning: false,
  sdkAgentActive: false,
  agentPhase: null,
  retryInfo: null,
  isCompacting: false,
  compactError: null,
  compactNotice: null,
  compactResult: null,
  summarizationRetry: null,
  pendingBash: null,
  liveThinkingLevel: null,
  queuedMessages: { steering: [], followUp: [] },
  extensionDialogs: [],
  extensionCustomUis: [],
  activeToolResults: new Map(),
  messages: [],
  rpcPromptPending: false,
  optimisticUserMessageKey: null,
};

export type ClientEvent = Record<string, unknown> & { type: string };

/** Pure reducer: one event in, next state out. Never touches React or the DOM. */
export function reduceClientEvent(state: ClientSessionState, event: ClientEvent): ClientSessionState {
  switch (event.type) {
    case "connected": {
      const next: ClientSessionState = { ...state };
      if (event.isStreaming === true) {
        next.sdkAgentActive = true;
        next.agentRunning = true;
        next.agentPhase = { kind: "waiting_model" };
      }
      return next;
    }
    case "agent_start": {
      return {
        ...state,
        sdkAgentActive: true,
        agentRunning: true,
        agentPhase: { kind: "waiting_model" },
        retryInfo: null,
      };
    }
    case "agent_end": {
      // One logical prompt can emit multiple agent_end events; the phase and
      // retry info clear here, the transcript refresh stays in the hook.
      if (!state.agentRunning) return state;
      return { ...state, agentPhase: null, retryInfo: null };
    }
    case "agent_settled": {
      return { ...state, sdkAgentActive: false, isCompacting: false };
    }
    case "prompt_done": {
      return { ...state, rpcPromptPending: false, optimisticUserMessageKey: null };
    }
    case "message_start":
    case "message_update": {
      // The streaming reducer owns the partial; this slice only clears the
      // phase so a live reply shows instead of the wait placeholder.
      if (!state.agentRunning) return state;
      return { ...state, agentPhase: null };
    }
    case "message_end": {
      if (!state.agentRunning) return state;
      return { ...state, agentPhase: { kind: "waiting_model" } };
    }
    case "tool_execution_start": {
      const id = String(event.toolCallId ?? "");
      const name = String(event.toolName ?? "");
      const prevTools = state.agentPhase?.kind === "running_tools" ? state.agentPhase.tools : [];
      const tools = prevTools.some((t) => t.id === id) ? prevTools : [...prevTools, { id, name }];
      return { ...state, agentPhase: { kind: "running_tools", tools } };
    }
    case "tool_execution_update": {
      const id = String(event.toolCallId ?? "");
      const name = String(event.toolName ?? "");
      const partialResult = event.partialResult as
        | { content?: unknown; isError?: boolean; details?: unknown }
        | undefined;
      const nextResults = new Map(state.activeToolResults);
      if ((name === "bash" || name === "powershell" || name === CODEMODE_TOOL_NAME) && Array.isArray(partialResult?.content)) {
        nextResults.set(id, {
          role: "toolResult",
          toolCallId: id,
          toolName: name,
          content: partialResult.content,
          isError: partialResult.isError,
          details: partialResult.details,
        });
      }
      const tools = state.agentPhase?.kind === "running_tools" ? state.agentPhase.tools : [];
      const existing = tools.find((tool) => tool.id === id);
      const progress = name === CODEMODE_TOOL_NAME
        ? getCodemodeProgress(partialResult)
        : getToolExecutionProgress(partialResult);
      const updated = {
        id,
        name: name || existing?.name || "tool",
        progress: progress ?? existing?.progress,
      };
      return {
        ...state,
        activeToolResults: nextResults,
        agentPhase: { kind: "running_tools", tools: [...tools.filter((tool) => tool.id !== id), updated] },
      };
    }
    case "tool_execution_end": {
      const id = String(event.toolCallId ?? "");
      const nextResults = new Map(state.activeToolResults);
      nextResults.delete(id);
      const prevTools = state.agentPhase?.kind === "running_tools" ? state.agentPhase.tools : [];
      const tools = prevTools.filter((t) => t.id !== id);
      return {
        ...state,
        activeToolResults: nextResults,
        agentPhase: tools.length === 0 ? { kind: "waiting_model" } : { kind: "running_tools", tools },
      };
    }
    case "queue_update": {
      return {
        ...state,
        queuedMessages: {
          steering: [...((event.steering as string[] | undefined) ?? [])],
          followUp: [...((event.followUp as string[] | undefined) ?? [])],
        },
      };
    }
    case "auto_retry_start": {
      return {
        ...state,
        retryInfo: {
          attempt: Number(event.attempt ?? 0),
          maxAttempts: Number(event.maxAttempts ?? 0),
          errorMessage: event.errorMessage as string | undefined,
        },
      };
    }
    case "auto_retry_end":
      return { ...state, retryInfo: null };
    case "compaction_start":
      return { ...state, isCompacting: true, compactError: null, compactNotice: null, compactResult: null };
    case "compaction_end": {
      const next: ClientSessionState = { ...state, isCompacting: false };
      const result = event.result as { tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
      if (!event.errorMessage && !event.aborted && result
        && typeof result.tokensBefore === "number" && typeof result.estimatedTokensAfter === "number") {
        next.compactResult = {
          reason: (event.reason as string) ?? "auto",
          tokensBefore: result.tokensBefore,
          estimatedTokensAfter: result.estimatedTokensAfter,
        };
      }
      if (!event.willRetry) next.summarizationRetry = null;
      return next;
    }
    case "summarization_retry_scheduled":
      return {
        ...state,
        summarizationRetry: {
          attempt: Number(event.attempt ?? 0),
          maxAttempts: Number(event.maxAttempts ?? 0),
        },
      };
    case "summarization_retry_finished":
      return { ...state, summarizationRetry: null };
    case "bash_execution_update": {
      if (!state.pendingBash) return state;
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (!delta) return state;
      return {
        ...state,
        pendingBash: {
          ...state.pendingBash,
          output: (state.pendingBash.output + delta).slice(-PENDING_BASH_OUTPUT_CAP),
        },
      };
    }
    case "thinking_level_changed":
      return { ...state, liveThinkingLevel: (event.level as string) ?? null };
    case "extension_ui_closed": {
      const id = String(event.id ?? "");
      return {
        ...state,
        extensionDialogs: state.extensionDialogs.filter((q) => q.id !== id),
        extensionCustomUis: state.extensionCustomUis.filter((q) => q.id !== id),
      };
    }
    case "entry_appended":
      // The throttled transcript refresh is a side effect; no state changes.
      return state;
    // Handled by the hook with no state change: notices, extension UI
    // requests, session-info bumps and the retry-attempt no-op.
    case "prompt_error":
    case "extension_error":
    case "extension_ui_request":
    case "session_info_changed":
    case "summarization_retry_attempt_start":
    case "session_replaced":
      return state;
    default:
      return state;
  }
}