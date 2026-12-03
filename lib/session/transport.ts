import { useEffect, useRef } from "react";
import type { AgentEvent } from "./wrapper";
import type { AgentStateResponse } from "../pi-types";
import { EVENT_STREAM_RECONNECT_DELAY_MS, EVENT_STREAM_READY_TIMEOUT_MS } from "./state";

/**
 * Session transport layer (stage REQ-02 step 1 of
 * docs/architecture-remediation-plan.zh-CN.md): the SSE connection factory,
 * the polling reconciliation and the hook-mounted guard, with no business
 * state of their own. The hook keeps the state semantics and calls these.
 */

export interface AgentEventStreamDeps {
  sessionHookMountedRef: { current: boolean };
  sessionIdRef: { current: string | null };
  agentRunningRef: { current: boolean };
  eventStreamGraceActiveRef: { current: boolean };
  sessionPropIdRef: { current: string | null };
  handleAgentEventRef: { current: ((event: AgentEvent) => void) | null };
  onUnexpectedError: (error: unknown) => void;
}

/** The SSE connection factory the hook maintains for the session's lifetime. */
export function createAgentEventStream(deps: AgentEventStreamDeps): {
  createSource: (sid: string) => EventSource;
  onEvent: (event: AgentEvent) => void;
  shouldMaintain: (sid: string) => boolean;
  readinessTimeoutMs: number;
  reconnectDelayMs: number;
  onUnexpectedError: (error: unknown) => void;
} {
  return {
    createSource: (sid) => new EventSource(`/api/agent/${encodeURIComponent(sid)}/events`),
    onEvent: (event) => deps.handleAgentEventRef.current?.(event),
    shouldMaintain: (sid) => (
      deps.sessionHookMountedRef.current
      && deps.sessionIdRef.current === sid
      && (
        deps.agentRunningRef.current
        || deps.eventStreamGraceActiveRef.current
        || deps.sessionPropIdRef.current === sid
      )
    ),
    readinessTimeoutMs: EVENT_STREAM_READY_TIMEOUT_MS,
    reconnectDelayMs: EVENT_STREAM_RECONNECT_DELAY_MS,
    onUnexpectedError: deps.onUnexpectedError,
  };
}

export interface AgentStatePollingDeps {
  agentRunning: boolean;
  agentRunningRef: { current: boolean };
  sdkAgentActiveRef: { current: boolean };
  rpcPromptPendingRef: { current: boolean };
  sessionIdRef: { current: string | null };
  sessionGenerationRef: { current: number };
  promptRunIdRef: { current: string | null };
  syncLiveModel: (state: AgentStateResponse | undefined) => void;
  setContextUsage: (value: unknown) => void;
  setIsCompacting: (value: boolean) => void;
  setQueuedMessages: (value: unknown) => void;
  seedStreamingSnapshot: (message: unknown) => void;
  setSystemPrompt: (value: unknown) => void;
  setExtensionStatuses: (value: unknown) => void;
  setExtensionWidgets: (value: unknown) => void;
  finishPromptWithoutStream: (sid: string, runId: string | null) => Promise<void>;
}

/** Immediate reconciliation entry point (the send path calls this right after
 * submitting a prompt; the polling effect below calls it on every tick). */
export function reconcileAgentState(
  sid: string,
  deps: AgentStatePollingDeps,
): Promise<void> {
  return reconcileOnce(sid, deps);
}

/** Polling reconciliation for missed SSE events (AGENT_STATE_RECONCILE_MS). */
export function useAgentStatePolling(deps: AgentStatePollingDeps): void {
  useEffect(() => {
    if (!deps.agentRunning) return;
    const reconcile = () => {
      const sid = deps.sessionIdRef.current;
      if (sid) void reconcileAgentState(sid, deps);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(() => void reconcile(), 15_000);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", () => void reconcile());
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", () => void reconcile());
    };
  }, [deps]);
}

async function reconcileOnce(sid: string, deps: AgentStatePollingDeps): Promise<void> {
  if (!deps.agentRunningRef.current || deps.sessionIdRef.current !== sid) return;
  const sessionGeneration = deps.sessionGenerationRef.current;
  const runId = deps.promptRunIdRef.current;
  try {
    const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
    if (!res.ok) return;
    const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
    if (
      deps.sessionIdRef.current !== sid
      || deps.sessionGenerationRef.current !== sessionGeneration
      || deps.promptRunIdRef.current !== runId
    ) return;
    const state = data.state;
    deps.syncLiveModel(state);
    if (state?.contextUsage !== undefined) deps.setContextUsage(state.contextUsage ?? null);
    deps.setIsCompacting(state?.isCompacting ?? false);
    deps.setQueuedMessages(state?.queuedMessages);
    const busy = data.running && state
      && (state.isStreaming || state.isPromptRunning || state.isCompacting);
    if (busy) {
      deps.sdkAgentActiveRef.current = Boolean(state.isStreaming);
      deps.rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
      if (state.isStreaming) deps.seedStreamingSnapshot(state.streamingMessage);
      return;
    }
    if (!deps.agentRunningRef.current) return;
    if (state) {
      if (state.systemPrompt !== undefined) deps.setSystemPrompt(state.systemPrompt ?? null);
      if (state.extensionStatuses !== undefined) deps.setExtensionStatuses(state.extensionStatuses ?? []);
      if (state.extensionWidgets !== undefined) deps.setExtensionWidgets(state.extensionWidgets ?? []);
    }
    await deps.finishPromptWithoutStream(sid, runId);
  } catch {
    // Network still down — the next poll / visibility / online tick retries.
  }
}

/** The hook-mounted guard: false until the hook's effects have run. */
export function useSessionHookMounted(): { current: boolean } {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
  }, []);
  return mountedRef;
}
