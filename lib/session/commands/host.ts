import type { AgentEvent } from "../wrapper";
import type { AgentSessionLike, ExtensionUiContextLike } from "../../pi-types";
import type { McpCommandCandidate } from "../../mcp-command";
import type { CacheWarmingInfo, ExtensionUiResponse, ExtensionWidgetItem, RoutedModelInfo } from "../../types";
import type { PendingUiResponse } from "../wrapper";
import type { NavigateTreeOptions } from "../../pi-types";
import type { SessionSignal } from "../state";

/**
 * The surface `lib/session/commands/*` handlers run against. `AgentSessionWrapper`
 * implements it; the members are the session runtime's internals the command
 * switch needs (stage C2-4). They are public on the class for the handlers and
 * nothing else — the RPC surface stays the send() dispatch and the getters.
 */
export interface CommandHost {
  inner: AgentSessionLike;
  _alive: boolean;
  activeMutatingCommands: number;
  agentRunNeedsCompletion: boolean;
  activeToolEvents: Map<string, AgentEvent>;
  pendingUiResponses: Map<string, PendingUiResponse>;
  pendingUiRequests: Map<string, AgentEvent>;
  pendingPromptCount: number;
  pendingPromptPreview: { text: string; timestamp: number } | null;
  sessionReplacement: "fork" | "clone" | null;
  mcpHost?: { prepareForPrompt: (signal: AbortSignal, options: { wait: boolean }) => Promise<void>; dispose: () => void };
  mcpHostDisposed: boolean;
  mcpPromptWait: { controller: AbortController; done: Promise<void> } | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  extensionUiAbortController: AbortController;
  extensionStatuses: Map<string, string>;
  activeCustomUis: Map<string, { component: unknown; width: number; resolve: (value: unknown) => void; settled: boolean }>;
  forceShutdownOnIdle: boolean;
  unsubscribe: (() => void) | null;

  exactSystemPrompt?: () => string;

  emit(event: AgentEvent): void;
  isRunning(): boolean;
  advancePhase(signal: SessionSignal): void;
  resetIdleTimer(): void;
  notifyAgentRunCompleteIfIdle(): void;
  acquirePromptAdmission(): Promise<() => void>;
  waitForExtensionsBound(): Promise<void>;
  shouldWaitForExtensions(type: string): boolean;
  isSessionRunningForReplacement(): boolean;
  shutdownAfterSessionReplacement(replacement: "fork" | "clone"): Promise<void>;
  withSessionReplacement<T>(replacement: "fork" | "clone", operation: () => Promise<T>): Promise<T>;
  withFinalIdleReset<T>(operation: () => Promise<T>): Promise<T>;
  setActiveToolSelection(toolNames: string[], carry?: readonly string[]): void;
  navigateTreeKeepingToolSelection(targetId: string, options?: NavigateTreeOptions): Promise<{ cancelled: boolean; aborted?: boolean }>;
  getCacheWarming(): CacheWarmingInfo | undefined;
  getRoutedModel(): RoutedModelInfo | undefined;
  getExtensionStatuses(): Array<{ key: string; text: string }>;
  getExtensionWidgets(): ExtensionWidgetItem[];
  extensionCommandCandidates(): McpCommandCandidate[];
  resolveExtensionUiResponse(response: ExtensionUiResponse): void;
  handleExtensionUiInput(id: string, data: string): void;
  closeCustomUi(id: string, value: unknown): void;
  createExtensionUiContext(): ExtensionUiContextLike;
  clearExtensionWidgets(emitClear: boolean): void;
  resetExtensionWidgetsForReload(): void;
  persistBashOnlySession(): void;
  disposeMcpHost(): void;
  syncProjectTrust(): void;
  writeForkedSession(targetLeafId: string | null): { newSessionId: string; newSessionFile: string };
}
