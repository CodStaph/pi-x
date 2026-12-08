import { useEffect, useRef } from "react";
import type { AgentEvent } from "./wrapper";
import type { AgentStateResponse } from "../pi/session-commands";
import type { ExtensionStatusItem, ExtensionWidgetItem } from "../types";
import type { QueuedMessages } from "./client-state";

/** Transport tuning (was hook-local until stage REQ-02 moved it here). */
export const EVENT_STREAM_READY_TIMEOUT_MS = 60_000;
export const AGENT_STATE_RECONCILE_MS = 15_000;
export const BASH_STATE_RECONCILE_MS = 1_000;
export const EVENT_STREAM_RECONNECT_DELAY_MS = 1_000;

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
  sessionIdRef: { current: unknown };
  sessionGenerationRef: { current: unknown };
  promptRunIdRef: { current: unknown };
  syncLiveModel: (state: AgentStateResponse | undefined) => void;
  setContextUsage: (value: NonNullable<AgentStateResponse["contextUsage"]> | null) => void;
  setIsCompacting: (value: boolean) => void;
  setQueuedMessages: (value: QueuedMessages) => void;
  seedStreamingSnapshot: (message: unknown) => void;
  setSystemPrompt: (value: string | null) => void;
  setExtensionStatuses: (value: ExtensionStatusItem[]) => void;
  setExtensionWidgets: (value: ExtensionWidgetItem[]) => void;
  finishPromptWithoutStream: (sid?: string | null, runId?: number) => Promise<void>;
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
      if (sid) void reconcileAgentState(sid as string, deps);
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
    const res = await fetch(`/api/agent/${encodeURIComponent(String(sid))}`);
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
    // A missing `state` (a dormant session answers `{ running: false }`) must
    // not touch the queue: the setter takes values, so an absent one used to
    // be stored as `undefined` behind the `any` that used to type it here.
    if (state) {
      deps.setQueuedMessages({
        steering: state.queuedMessages?.steering ?? [],
        followUp: state.queuedMessages?.followUp ?? [],
      });
    }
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
    await deps.finishPromptWithoutStream(sid, runId as number | undefined);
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
