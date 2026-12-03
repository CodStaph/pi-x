import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, SessionManager, Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager as TuiKeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { existsSync, writeFileSync } from "fs";
import { validateAgentImages } from "../image-attachments";
import { cacheSessionPath, invalidateSessionListCache, readLatestSessionEntryId } from "../session-reader";
import { getProjectTrustStatus } from "../project-trust";
import { hasActiveSessionLivenessProvider } from "../session-liveness";
import { PRODUCT_NAME } from "../branding";
import { COMMAND_META, commandTypesWith, type CommandType, type CommandOf, type SessionCommand } from "../pi/session-commands";
import { toSessionEntries } from "../pi/entries";
import { IDLE_PHASE, compareBusy, isBusy, notePhaseMismatch, phaseFromFlags, reducePhase, signalFromAgentEvent, type SessionPhase, type SessionSignal } from "./state";
import { notifyRunningChange } from "./registry";
import { detectSessionCapabilities, hasBindExtensions, sdkReportsBusy, type SessionCapabilities } from "../pi/capabilities";
import type { AgentSessionLike, ExtensionUiContextLike, NavigateTreeOptions } from "../pi-types";
import type { CacheWarmingInfo, ExtensionUiRequest, ExtensionUiResponse, ExtensionWidgetItem, RoutedModelInfo } from "../types";
import { createHeadlessCustomUiTui, DEFAULT_CUSTOM_UI_COLUMNS, type HeadlessCustomUiTui } from "../custom-ui-terminal";
import { readSubagentSessionResources, SUBAGENT_CONTROL_TOOL_NAMES } from "../subagents";
import { resolveShellTools } from "../powershell-settings";
import type { McpHost } from "../mcp-host";
import { isNestedToolExecutionEvent } from "../agent-event-wire";
import type { McpCommandCandidate } from "../mcp-command";
import { readSessionToolSelection } from "../session-tool-selection";
import { handlePromptCommand, handleSteerCommand, handleFollowUpCommand } from "./commands/prompt";
import {
  handleGetStateCommand,
  handleSetModelCommand,
  handleForkCommand,
  handleForkBranchCommand,
  handleCloneCommand,
  handleNavigateTreeCommand,
  handleAbortBranchSummaryCommand,
  handleSetThinkingLevelCommand,
  handleCompactCommand,
  handleSetSessionNameCommand,
  handleGetSessionStatsCommand,
  handleGetLastAssistantTextCommand,
  handleReloadCommand,
  handleAbortCompactionCommand,
  handleAbortCommand,
  handleAbortRetryCommand,
  handleAbortBashCommand,
  handleClearQueueCommand,
} from "./commands/session";
import {
  handleGetToolsCommand,
  handleGetCommandsCommand,
  handleSetToolsCommand,
  handleSetAutoCompactionCommand,
  handleSetAutoRetryCommand,
  handleSetSteeringModeCommand,
  handleSetFollowUpModeCommand,
} from "./commands/tools";
import { handleExtensionUiResponseCommand, handleExtensionUiInputCommand } from "./commands/ui";
import { handleBashCommand } from "./commands/bash";

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: AgentEvent) => void;
type AgentRunCompleteListener = (sessionId: string) => void;

export type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void;
  cancel: () => void;
};

type CustomUiComponent = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate?: () => void;
};

type ExtensionWidgetComponent = {
  render: (width: number) => unknown;
  dispose?: () => void;
};

type ExtensionWidgetFactory = (tui: HeadlessCustomUiTui, theme: Theme) => unknown;

type ActiveExtensionWidget = {
  key: string;
  component: ExtensionWidgetComponent;
  placement: "aboveEditor" | "belowEditor";
  generation: number;
  clearEmitted: boolean;
  rendered: boolean;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

/** An extension's `withSession()` callback; it receives the target's ReplacedSessionContext. */
type ReplacedSessionCallback = (ctx: unknown) => Promise<void>;

type ExtensionCommandContextActionsLike = {
  waitForIdle: () => Promise<void>;
  newSession: (options?: {
    parentSession?: string;
    setup?: (sessionManager: SessionManager) => Promise<void>;
    withSession?: ReplacedSessionCallback;
  }) => Promise<{ cancelled: boolean }>;
  fork: (entryId: string, options?: {
    position?: "before" | "at";
    withSession?: ReplacedSessionCallback;
  }) => Promise<{ cancelled: boolean }>;
  navigateTree: (targetId: string, options?: NavigateTreeOptions) => Promise<{ cancelled: boolean }>;
  switchSession: (sessionPath: string, options?: {
    withSession?: ReplacedSessionCallback;
  }) => Promise<{ cancelled: boolean }>;
  reload: () => Promise<void>;
};

/**
 * Starts a replacement session. Injected by `startRpcSession()` so the wrapper
 * never imports it: the wrapper calls back into the starter (an extension's
 * `ctx.newSession`), and the starter constructs the wrapper — a real cycle that a
 * dependency injection breaks without moving code (stage C2-4 step 1).
 */
type StartSession = (
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options?: RpcSessionStartOptions,
) => Promise<{ session: AgentSessionWrapper; realSessionId: string }>;

type AgentSessionWrapperOptions = {
  /** How an extension command's `ctx.newSession` starts its replacement. */
  startSession?: StartSession;
  exactSystemPrompt?: () => string;
  chatOnly?: boolean;
  onAgentRunComplete?: AgentRunCompleteListener;
  suppressCompletionNotifications?: boolean;
  /** Connects the session's MCP servers before a prompt starts a run, and lets go of them when it closes (lib/mcp-host.ts). */
  mcpHost?: Pick<McpHost, "prepareForPrompt" | "dispose">;
};

export const MCP_WAIT_STOPPED_MESSAGE = "Stopped while MCP servers were connecting; the message was not sent.";

const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "compaction_end",
  // Retry backoffs can wait minutes between events; each schedule/attempt
  // resets the idle timer so a mid-retry wrapper is never disposed.
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
]);

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Resolves the PI_WEB_IDLE_TIMEOUT_MS environment variable into a session idle
 * timeout in milliseconds. An unset/blank value returns the 10-minute default,
 * `0` disables idle shutdown, and positive values up to Node's timer limit
 * (2147483647 ms) are used as-is. Invalid or out-of-range values fall back to
 * the default with a console warning.
 * @param rawValue Value to parse; defaults to the environment variable.
 */
export function resolveSessionIdleTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_TIMEOUT_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_IDLE_TIMEOUT_MS "${rawValue}", falling back to 10 minutes`);
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

const SESSION_IDLE_TIMEOUT_MS = resolveSessionIdleTimeoutMs();

const DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS = 5_000;

/**
 * Resolves the PI_WEB_SHUTDOWN_DEADLINE_MS environment variable into the time
 * extensions get to handle `session_shutdown` before the wrapper disposes the
 * SDK session anyway. An unset/blank value returns the 5-second default, and
 * positive values up to Node's timer limit (2147483647 ms) are used as-is.
 * `0`, invalid and out-of-range values fall back to the default with a console
 * warning: shutdown always has a deadline.
 * @param rawValue Value to parse; defaults to the environment variable.
 */
export function resolveSessionShutdownDeadlineMs(
  rawValue: string | undefined = process.env.PI_WEB_SHUTDOWN_DEADLINE_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_SHUTDOWN_DEADLINE_MS "${rawValue}", falling back to 5 seconds`);
  }
  return DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS;
}

export const SESSION_SHUTDOWN_DEADLINE_MS = resolveSessionShutdownDeadlineMs();

const SESSION_REPLACEMENT_COMMAND_TYPES = commandTypesWith("replacesSession");
// pi writes a session file at the first user message, so a session with no
// conversation on disk has nothing to copy from yet.
export const UNSAVED_SESSION_FORK_ERROR =
  "This session has not been saved yet. Send a message before forking it.";
const COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT = commandTypesWith("allowedDuringReplacement");

/**
 * Whether the event-driven phase machine answers `isRunning()` (stage B switch).
 *
 * Default is shadow mode: the flags answer, the machine is compared against them.
 * Set `PI_WEB_SESSION_PHASE=phase` after `getPhaseDiagnostics().risky` has stayed
 * at 0 in real use — see docs/agents/state-authority.md for the exit condition.
 */
const PHASE_DRIVES_RUNNING = process.env.PI_WEB_SESSION_PHASE === "phase";

export interface RpcSessionStartOptions {
  toolNames?: string[];
  initialModel?: { provider: string; modelId: string };
  allowInitialModelFallback?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** Header `parentSession` of a brand-new session (ignored when opening a file). */
  parentSession?: string;
}

export const CODING_TOOL_NAMES = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
export const THINKING_LEVEL_NAMES = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Extensions require a complete Theme, while the web UI applies its own styling.
class PlainTextTheme extends Theme {
  constructor() {
    super(
      { muted: "", text: "", thinkingXhigh: "", searchMatchText: "" } as ConstructorParameters<typeof Theme>[0],
      { selectedBg: "" } as ConstructorParameters<typeof Theme>[1],
      "truecolor",
    );
  }

  override fg(...[, text]: Parameters<Theme["fg"]>): string { return text; }
  override bg(...[, text]: Parameters<Theme["bg"]>): string { return text; }
  override bold(text: string): string { return text; }
  override italic(text: string): string { return text; }
  override underline(text: string): string { return text; }
  override inverse(text: string): string { return text; }
  override strikethrough(text: string): string { return text; }
  override getFgAnsi(): string { return ""; }
  override getBgAnsi(): string { return ""; }
  override getThinkingBorderColor(): (text: string) => string {
    return (text) => text;
  }
  override getBashModeBorderColor(): (text: string) => string { return (text) => text; }
}

const PLAIN_TEXT_THEME = new PlainTextTheme();
const CUSTOM_UI_KEYBINDINGS = new TuiKeybindingsManager(TUI_KEYBINDINGS);

// Tools that belong to the session, not to a branch of it: the ones that reach other tools,
// and pi-web's subagent tools, which the built-in subagent setting switches on for the whole
// session. Navigation keeps them although the target branch was recorded without them.
export const SESSION_TOOL_NAMES = new Set<string>(["codemode", "tool_search", ...SUBAGENT_CONTROL_TOOL_NAMES]);

/**
 * The active tools for a coding tool selection. The selection replaces only the coding
 * tools: every other tool named in `carry` that is still registered and not withdrawn stays
 * active, so a tool an extension, `tool_search`, or `defaultTools` activated survives, and a
 * tool one switched off stays off. Nothing else is added: pi itself activates the extension
 * tools it registers (all of them when it builds or reloads a session, then each new one), so
 * `carry` already holds them. An empty selection is Chat only.
 */
export function resolveActiveToolNames(
  session: AgentSessionLike,
  requested: readonly string[],
  carry: readonly string[],
): string[] {
  if (requested.length === 0) return [];

  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const registered = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
  const selectedToolNames = resolveShellTools(
    requested.filter((name) => codingToolNames.has(name)),
    session.settingsManager.getDefaultTools(),
  );
  const carriedToolNames = carry.filter((name) => {
    const tool = registered.get(name);
    return tool !== undefined && !codingToolNames.has(name) && tool.exposure !== "hidden";
  });

  return [...new Set([...selectedToolNames, ...carriedToolNames])];
}

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

export class AgentSessionWrapper {
  // A Set, not an array: an SSE stream unsubscribes from inside emit() when it
  // closes on session_shutdown, and splicing an array mid-iteration made the
  // next stream miss that same event.
  private listeners = new Set<EventListener>();
  activeToolEvents = new Map<string, AgentEvent>();
  pendingUiResponses = new Map<string, PendingUiResponse>();
  pendingUiRequests = new Map<string, AgentEvent>();
  activeCustomUis = new Map<string, ActiveCustomUi>();
  extensionUiAbortController = new AbortController();
  extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private activeExtensionWidgets = new Map<string, ActiveExtensionWidget>();
  private extensionWidgetGenerations = new Map<string, number>();
  private extensionWidgetsResetting = false;
  pendingPromptCount = 0;
  pendingPromptPreview: { text: string; timestamp: number } | null = null;
  activeMutatingCommands = 0;
  sessionReplacement: "fork" | "clone" | null = null;
  agentRunNeedsCompletion = false;
  private promptAdmissionTail: Promise<void> = Promise.resolve();
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  readonly exactSystemPrompt?: () => string;
  private readonly chatOnly: boolean;
  private readonly onAgentRunComplete?: AgentRunCompleteListener;
  private readonly suppressCompletionNotifications: boolean;
  readonly mcpHost?: Pick<McpHost, "prepareForPrompt" | "dispose">;
  mcpHostDisposed = false;
  // The MCP wait of the prompt being admitted; Stop ends it.
  mcpPromptWait: { controller: AbortController; done: Promise<void> } | null = null;
  unsubscribe: (() => void) | null = null;
  idleTimer: ReturnType<typeof setTimeout> | null = null;
  private onDestroyCallback: (() => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private sessionShutdownEmitted = false;
  forceShutdownOnIdle = false;
  // The armed idle timer is the forced cleanup Stop scheduled.
  private forcedIdleTimerArmed = false;
  _alive = true;
  private resolveDisposed: () => void = () => {};
  private readonly disposed = new Promise<void>((resolve) => { this.resolveDisposed = resolve; });
  // Set when shutdown() starts. The SDK session stays usable until destroy(),
  // but lookups must treat the wrapper as gone from this point on.
  private closing = false;
  /** What this SDK build exposes; adapted in lib/pi/capabilities.ts, nowhere else. */
  private readonly capabilities: SessionCapabilities;
  private readonly startSession: StartSession | undefined;
  /**
   * Shadow activity phase (lib/session/state.ts, stage B). Nothing reads it for
   * behaviour yet: `isRunning()` still answers from the flags, and
   * `advancePhase()` compares the two so a missing transition is visible.
   */
  private phase: SessionPhase = IDLE_PHASE;
  private phaseMismatches = { risky: 0, conservative: 0 };

  constructor(
    public readonly inner: AgentSessionLike,
    options: AgentSessionWrapperOptions = {},
  ) {
    this.exactSystemPrompt = options.exactSystemPrompt;
    this.chatOnly = options.chatOnly ?? false;
    this.onAgentRunComplete = options.onAgentRunComplete;
    this.suppressCompletionNotifications = options.suppressCompletionNotifications ?? false;
    this.mcpHost = options.mcpHost;
    this.capabilities = detectSessionCapabilities(inner);
    this.startSession = options.startSession;
  }

  /** The injected starter, or a clear failure when the wrapper was built without one. */
  private replacementStarter(): StartSession {
    if (!this.startSession) {
      throw new Error("Session replacement is unavailable: this wrapper was built without startSession()");
    }
    return this.startSession;
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    return this.inner.sessionManager.getCwd();
  }

  get streamingMessage() {
    return this.inner.agent.state?.streamingMessage;
  }

  get isStreaming(): boolean {
    return this.inner.isStreaming;
  }

  /**
   * False from the moment shutdown() or destroy() begins, not only once the SDK
   * session is disposed: extensions may take up to the shutdown deadline to
   * handle session_shutdown, and a prompt routed here meanwhile would be lost.
   */
  isAlive(): boolean {
    return this._alive && !this.closing;
  }

  isRunning(): boolean {
    if (!this._alive) return false;
    // Once the phase machine has proven itself (PI_WEB_SESSION_PHASE=phase), it is
    // the single answer; the flags only seeded it (phaseFromCurrentFlags()).
    if (PHASE_DRIVES_RUNNING) return isBusy(this.phase);
    // Default: the flags answer. `isIdle` (pi ≥ 0.86) spans the whole post-run
    // pipeline — auto-retry backoff, branch summaries, queued continuations —
    // which the four flags below cannot see (an agent_end with willRetry=false on
    // the flags looks idle until the next agent_start). The capability decides
    // whether the SDK reports it at all; builds without it fall back to the flags.
    return (
      this.pendingPromptCount > 0
      || this.inner.isStreaming
      || this.inner.isCompacting
      || this.inner.isBashRunning
      || sdkReportsBusy(this.inner, this.capabilities)
    );
  }

  /**
   * Drop this idle wrapper when the on-disk JSONL has an entry the in-memory
   * index never saw (another pi process appended). Rechecks isRunning() so a
   * prompt that started during the probe cannot be disposed.
   */
  evictIfDiskAhead(): boolean {
    if (!this.isAlive() || this.isRunning()) return false;
    const diskLatestId = readLatestSessionEntryId(this.sessionFile);
    if (!diskLatestId || this.inner.sessionManager.getEntry(diskLatestId)) return false;
    if (this.isRunning()) return false;
    this.destroy();
    invalidateSessionListCache();
    return true;
  }

  getPendingPromptPreview() {
    return this.pendingPromptPreview;
  }

  isChatOnly(): boolean {
    return this.chatOnly;
  }

  hasSuppressedCompletionNotifications(): boolean {
    return this.suppressCompletionNotifications;
  }


  start(): void {
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      // Shadow activity machine first, so its phase matches the event that just
      // arrived (the flags below are read live and may move again by the time a
      // listener runs).
      const phaseSignal = signalFromAgentEvent(event);
      if (phaseSignal) this.advancePhase(phaseSignal);
      if (event.type === "agent_start") {
        this.agentRunNeedsCompletion = true;
        // Cross-window liveness: idle → running must reach other windows'
        // sidebars through the running-events stream, not just this one's SSE.
        notifyRunningChange();
      }
      if (event.type === "agent_end") {
        invalidateSessionListCache();
        notifyRunningChange();
        // Every tool call of the run has finished; nothing is left to replay.
        this.activeToolEvents.clear();
      }
      // Renames (this window, another window, or an extension) bump the list
      // version so every sidebar refetches titles. The running-events frame is
      // the delivery channel for the version, so broadcast even though the
      // running set itself is unchanged.
      if (event.type === "session_info_changed") {
        invalidateSessionListCache();
        notifyRunningChange();
      }
      this.trackActiveToolEvent(event);
      if (IDLE_RESET_EVENT_TYPES.has(event.type)) this.resetIdleTimer();
      this.emit(event);
      // `agent_end` fires before the post-run pipeline (compaction, branch
      // summaries, queued continuations) completes, so the running set can
      // only shrink at `agent_settled` — or when the RPC prompt itself
      // settles (see finishPrompt). Compaction also flips `isCompacting`
      // outside any run (manual compact).
      if (
        event.type === "agent_settled"
        || event.type === "compaction_start"
        || event.type === "compaction_end"
      ) {
        notifyRunningChange();
      }
      if (event.type === "agent_settled") this.notifyAgentRunCompleteIfIdle();
    });
    this.resetIdleTimer();
    // A reopened wrapper may already be running (restored mid-run): seed the
    // shadow phase from the flags so its first signal is not compared with a
    // stale `idle`, then make connected sidebars reconcile.
    // Seed from the flags directly: in phase mode `isRunning()` reads the phase,
    // so asking it here would leave a mid-run reopen permanently idle.
    const seeded = this.phaseFromCurrentFlags();
    if (seeded.kind !== "idle") this.phase = seeded;
    notifyRunningChange();
  }

  /** The shadow activity phase; diagnostics and the stage-B tests only. */
  getActivityPhase(): SessionPhase {
    return this.phase;
  }

  /** How often the shadow machine disagreed with the flags, by direction. */
  getPhaseMismatches(): { risky: number; conservative: number } {
    return { ...this.phaseMismatches };
  }

  /** Which implementation answers `isRunning()` (diagnostics only). */
  static phaseDrivesRunning(): boolean {
    return PHASE_DRIVES_RUNNING;
  }

  private phaseFromCurrentFlags(): SessionPhase {
    return phaseFromFlags({
      streaming: this.inner.isStreaming,
      compacting: this.inner.isCompacting,
      bashRunning: this.inner.isBashRunning,
      sdkBusy: sdkReportsBusy(this.inner, this.capabilities),
      pendingPrompts: this.pendingPromptCount,
    });
  }

  /**
   * Fold one activity signal into the shadow machine and compare it with the
   * flag-based answer.
   *
   * Only "flags busy, phase idle" is a warning: that is the direction that
   * evicts or shuts a wrapper mid-run. The conservative direction is counted,
   * because `agent_end` deliberately keeps the phase busy until the SDK settles
   * and the flags may already read idle.
   */
  advancePhase(signal: SessionSignal): void {
    if (!this._alive) return;
    // Compare against the flags, not against `isRunning()`: in phase mode that
    // would compare the machine with itself and the diagnostic would go quiet.
    const flagsSayBusy = isBusy(this.phaseFromCurrentFlags());
    this.phase = reducePhase(this.phase, signal);
    const mismatch = compareBusy(flagsSayBusy, this.phase);
    if (!mismatch) return;
    this.phaseMismatches[mismatch] += 1;
    notePhaseMismatch(mismatch, this.sessionId);
    if (mismatch === "conservative" || this.phaseMismatches.risky > 1) return;
    if (process.env.NODE_ENV === "production") return;
    console.warn(
      `[pi-web] the shadow session phase reported idle after "${signal.type}" while the flags still report busy;`
        + " lib/session/state.ts is missing a transition for that signal.",
    );
  }

  /**
   * Keep the latest start or update of each running tool call for onEvent() to
   * replay. Calls a tool makes itself (a codemode script's, which carry
   * `parentToolCallId`) are left out: a reconnecting client would show each as a
   * top-level tool, and the parent's own update already reports them. A nested
   * end can still arrive after its parent's, and is ignored like the rest.
   */
  private trackActiveToolEvent(event: AgentEvent): void {
    const toolCallId = event.toolCallId;
    if (typeof toolCallId !== "string" || isNestedToolExecutionEvent(event)) return;
    if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
      this.activeToolEvents.set(toolCallId, event);
    } else if (event.type === "tool_execution_end") {
      this.activeToolEvents.delete(toolCallId);
      const nestedPrefix = `${toolCallId}/`;
      for (const id of this.activeToolEvents.keys()) {
        if (id.startsWith(nestedPrefix)) this.activeToolEvents.delete(id);
      }
    }
  }

  notifyAgentRunCompleteIfIdle(): void {
    if (!this.agentRunNeedsCompletion || this.isRunning()) return;
    this.agentRunNeedsCompletion = false;
    if (this.suppressCompletionNotifications) return;
    try {
      this.onAgentRunComplete?.(this.sessionId);
    } catch (error) {
      console.error("[pi-web] completion listener failed:", error instanceof Error ? error.message : error);
    }
  }

  beginExtensionBinding(): void {
    void this.ensureExtensionsBound().catch((err) => {
      console.error("[pi-web] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
  }

  private ensureExtensionsBound(): Promise<void> {
    if (this.extensionsBound) return Promise.resolve();
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
      const uiContext = this.createExtensionUiContext();
      if (hasBindExtensions(this.inner)) {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: "rpc";
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHhandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          mode: "rpc",
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHhandler: () => this.emit({
            type: "extension_ui_request",
            id: randomUUID(),
            method: "notify",
            notifyType: "warning",
            message: `Extension requested shutdown, but shutdown is not supported in ${PRODUCT_NAME}.`,
          } as ExtensionUiRequest as AgentEvent),
          onError: (error) => this.emit({
            type: "extension_error",
            extensionPath: error.extensionPath,
            event: error.event,
            error: error.error,
          }),
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, "rpc");
      }
      this.extensionsBound = true;
      console.log(`[pi-web] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })().catch((err) => {
      this.extensionBindingError = err;
      throw err;
    });

    return this.extensionBindingPromise;
  }

  async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  /** The session's extension commands as pi looks them up: by invocation name, with the extension's path. */
  extensionCommandCandidates(): McpCommandCandidate[] {
    try {
      return this.inner.extensionRunner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        sourceInfo: command.sourceInfo,
      }));
    } catch {
      // Unreadable: treat the prompt as one that may start a run, as before.
      return [];
    }
  }

  shouldWaitForExtensions(type: CommandType): boolean {
    return COMMAND_META[type].waitsForExtensions === true;
  }

  async withFinalIdleReset<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.resetIdleTimer();
      // Abort/compact settle outside the run broadcasts above when the
      // session was idle beforehand (nothing to abort, compact finished
      // without touching a run).
      notifyRunningChange();
    }
  }

  /** Apply a coding tool selection; `carry` defaults to the tools active now. */
  setActiveToolSelection(toolNames: string[], carry: readonly string[] = this.inner.getActiveToolNames()): void {
    this.inner.setActiveToolsByName(resolveActiveToolNames(this.inner, toolNames, carry));
  }

  /**
   * pi restores the target branch's loadout from its transcript when it navigates the tree,
   * which can bring back coding tools the pinned preset leaves out and drop codemode, so a
   * normal session applies its selection again. Chat only declares no tools, and a
   * subagent's tools are fixed by its profile; both keep what pi restored.
   */
  async navigateTreeKeepingToolSelection(
    targetId: string,
    options: NavigateTreeOptions,
  ): Promise<{ cancelled: boolean; aborted?: boolean }> {
    const activeBefore = this.inner.getActiveToolNames();
    const result = await this.inner.navigateTree(targetId, options);
    if (result.cancelled || this.chatOnly) {
      return { cancelled: result.cancelled, ...(result.aborted ? { aborted: true } : {}) };
    }

    const entries = toSessionEntries(this.inner.sessionManager.getEntries());
    if (!readSubagentSessionResources(entries)) {
      const activeAfter = this.inner.getActiveToolNames();
      this.setActiveToolSelection(
        readSessionToolSelection(entries) ?? activeAfter,
        [...activeAfter, ...activeBefore.filter((name) => SESSION_TOOL_NAMES.has(name))],
      );
    }
    return { cancelled: false };
  }

  emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error(
          `[pi-web] failed to deliver ${event.type} event:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  async acquirePromptAdmission(): Promise<() => void> {
    const previous = this.promptAdmissionTail;
    let release!: () => void;
    this.promptAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  resetIdleTimer(): void {
    if (!this._alive) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      return;
    }
    if (!this.isRunning()) this.forceShutdownOnIdle = false;
    // A stuck user reloads, reopens the session or presses Stop again, and
    // each of those commands lands here. Moving the forced deadline for them
    // would keep a run that Stop cannot unwind alive indefinitely.
    if (this.forceShutdownOnIdle && this.forcedIdleTimerArmed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // A resolved timeout of 0 disables idle shutdown, but a run that Stop could
    // not unwind is still reaped after the default delay; otherwise it stays
    // running until the server restarts (#656).
    const timeoutMs = SESSION_IDLE_TIMEOUT_MS
      || (this.forceShutdownOnIdle ? DEFAULT_SESSION_IDLE_TIMEOUT_MS : 0);
    this.forcedIdleTimerArmed = timeoutMs !== 0 && this.forceShutdownOnIdle;
    if (timeoutMs === 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.forceShutdownOnIdle && (this.isRunning() || hasActiveSessionLivenessProvider({
        sessionId: this.sessionId,
        sessionFile: this.sessionFile || undefined,
      }))) {
        this.resetIdleTimer();
        return;
      }
      void this.shutdown().catch((error) => {
        console.error("[pi-web] failed to shut down idle session:", error instanceof Error ? error.message : error);
      });
    }, timeoutMs);
  }

  persistBashOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // Pi delays the first flush until a user or assistant message exists.
    // A leading shell command is neither, so mark this SDK manager as
    // flushed after writing its own generated entries.
    (manager as unknown as { flushed: boolean }).flushed = true;
    cacheSessionPath(this.inner.sessionId, sessionFile);
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    for (const event of this.pendingUiRequests.values()) listener(event);
    for (const event of this.activeToolEvents.values()) listener(event);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  /**
   * Resolves `true` once the SDK session is disposed, or `false` after `timeoutMs`:
   * shutdown() waits for extension binding without a deadline.
   */
  waitUntilDisposed(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([this.disposed.then(() => true), timedOut]).finally(() => clearTimeout(timer));
  }

  async withSessionReplacement<T>(
    replacement: "fork" | "clone",
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.sessionReplacement) throw new Error("Session is already being copied");
    this.sessionReplacement = replacement;
    this.advancePhase({ type: "replacement-started", replacement });
    try {
      return await operation();
    } finally {
      if (this._alive) this.sessionReplacement = null;
      this.advancePhase({ type: "replacement-finished" });
    }
  }

  isSessionRunningForReplacement(): boolean {
    return this.inner.isBashRunning
      || this.inner.isStreaming
      || this.inner.isCompacting
      || this.pendingPromptCount > 0;
  }

  async shutdownAfterSessionReplacement(replacement: "fork" | "clone"): Promise<void> {
    try {
      await this.shutdown();
    } catch (error) {
      console.error(
        `[pi-web] ${replacement} succeeded, but source session shutdown failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  async send(command: SessionCommand): Promise<unknown> {
    const type = command.type;
    const allowedDuringReplacement = COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT.has(type);
    if (this.sessionReplacement && !allowedDuringReplacement) {
      throw new Error("Session is being copied to a new session");
    }
    if (SESSION_REPLACEMENT_COMMAND_TYPES.has(type) && this.activeMutatingCommands > 0) {
      throw new Error(`Cannot ${type} while another session command is running`);
    }

    const tracksMutation = !allowedDuringReplacement;
    if (tracksMutation) this.activeMutatingCommands += 1;

    try {
      // Status reconciliation must not postpone forced cleanup after Stop.
      if (type !== "get_state") this.resetIdleTimer();
      if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();
      if (this.sessionReplacement && !allowedDuringReplacement) {
        throw new Error("Session is being copied to a new session");
      }

      let result: unknown;
    if (type === "prompt" || type === "steer" || type === "follow_up") {
        const imageError = validateAgentImages(command.images);
        if (imageError) throw new Error(imageError);
      }

      switch (type) {
    case "prompt": result = await handlePromptCommand(this, command as CommandOf<"prompt">); break;
    case "steer": result = await handleSteerCommand(this, command as CommandOf<"steer">); break;
    case "follow_up": result = await handleFollowUpCommand(this, command as CommandOf<"follow_up">); break;
    case "get_state": result = await handleGetStateCommand(this, command as CommandOf<"get_state">); break;
    case "set_model": result = await handleSetModelCommand(this, command as CommandOf<"set_model">); break;
    case "fork": result = await handleForkCommand(this, command as CommandOf<"fork">); break;
    case "fork_branch": result = await handleForkBranchCommand(this, command as CommandOf<"fork_branch">); break;
    case "clone": result = await handleCloneCommand(this, command as CommandOf<"clone">); break;
    case "navigate_tree": result = await handleNavigateTreeCommand(this, command as CommandOf<"navigate_tree">); break;
    case "abort_branch_summary": result = await handleAbortBranchSummaryCommand(this, command as CommandOf<"abort_branch_summary">); break;
    case "set_thinking_level": result = await handleSetThinkingLevelCommand(this, command as CommandOf<"set_thinking_level">); break;
    case "compact": result = await handleCompactCommand(this, command as CommandOf<"compact">); break;
    case "set_session_name": result = await handleSetSessionNameCommand(this, command as CommandOf<"set_session_name">); break;
    case "get_session_stats": result = await handleGetSessionStatsCommand(this, command as CommandOf<"get_session_stats">); break;
    case "get_last_assistant_text": result = await handleGetLastAssistantTextCommand(this, command as CommandOf<"get_last_assistant_text">); break;
    case "reload": result = await handleReloadCommand(this, command as CommandOf<"reload">); break;
    case "abort_compaction": result = await handleAbortCompactionCommand(this, command as CommandOf<"abort_compaction">); break;
    case "abort": result = await handleAbortCommand(this, command as CommandOf<"abort">); break;
    case "abort_retry": result = await handleAbortRetryCommand(this, command as CommandOf<"abort_retry">); break;
    case "abort_bash": result = await handleAbortBashCommand(this, command as CommandOf<"abort_bash">); break;
    case "clear_queue": result = await handleClearQueueCommand(this, command as CommandOf<"clear_queue">); break;
    case "get_tools": result = await handleGetToolsCommand(this, command as CommandOf<"get_tools">); break;
    case "get_commands": result = await handleGetCommandsCommand(this, command as CommandOf<"get_commands">); break;
    case "set_tools": result = await handleSetToolsCommand(this, command as CommandOf<"set_tools">); break;
    case "set_auto_compaction": result = await handleSetAutoCompactionCommand(this, command as CommandOf<"set_auto_compaction">); break;
    case "set_auto_retry": result = await handleSetAutoRetryCommand(this, command as CommandOf<"set_auto_retry">); break;
    case "set_steering_mode": result = await handleSetSteeringModeCommand(this, command as CommandOf<"set_steering_mode">); break;
    case "set_follow_up_mode": result = await handleSetFollowUpModeCommand(this, command as CommandOf<"set_follow_up_mode">); break;
    case "extension_ui_response": result = await handleExtensionUiResponseCommand(this, command as CommandOf<"extension_ui_response">); break;
    case "extension_ui_input": result = await handleExtensionUiInputCommand(this, command as CommandOf<"extension_ui_input">); break;
    case "bash": result = await handleBashCommand(this, command as CommandOf<"bash">); break;
    case "abort_bash": result = await handleAbortBashCommand(this, command as CommandOf<"abort_bash">); break;
      }
      return result;
    } finally {
      if (tracksMutation) this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);
    }
  }

  /**
   * Once, as closing starts and before extensions hear session_shutdown: the
   * MCP host's own handler runs after every other extension's, and one that
   * never returns would leave its records behind (lib/mcp-host.ts).
   */
  disposeMcpHost(): void {
    if (this.mcpHostDisposed) return;
    this.mcpHostDisposed = true;
    try {
      this.mcpHost?.dispose();
    } catch (error) {
      console.error("[pi-web] MCP host dispose failed:", error instanceof Error ? error.message : error);
    }
  }

  destroy(): void {
    if (!this._alive) return;
    this._alive = false;
    this.disposeMcpHost();
    // Tell attached SSE listeners to drop this instance so the browser
    // EventSource errors and reconnects instead of staying OPEN on a dead wrapper.
    this.emit({ type: "session_shutdown" });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.inner.isBashRunning) this.inner.abortBash();
    this.unsubscribe?.();
    for (const pending of this.pendingUiResponses.values()) pending.cancel();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    this.activeToolEvents.clear();
    this.clearExtensionWidgets(false);

    const finishDispose = () => {
      try {
        this.inner.dispose();
      } finally {
        this.onDestroyCallback?.();
        this.resolveDisposed();
      }
    };

    // Always emit session_shutdown before dispose, even when callers skip
    // shutdown() (process exit, direct destroy). Await when possible so
    // extension MCP children can reap before the runner is invalidated.
    if (this.sessionShutdownEmitted) {
      finishDispose();
      return;
    }

    this.sessionShutdownEmitted = true;
    const emit = this.inner.extensionRunner?.emit;
    if (typeof emit !== "function") {
      finishDispose();
      return;
    }

    void this.emitSessionShutdown(emit)
      .catch((error) => {
        console.error(
          "[pi-web] session_shutdown before dispose failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(finishDispose);
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this._alive) return;
    // Closing starts before the first await, so a request that arrives while
    // extensions shut down starts a fresh wrapper instead of prompting this one.
    this.closing = true;

    this.shutdownPromise = (async () => {
      try {
        try {
          await this.waitForExtensionsBound();
        } catch (error) {
          console.error(
            "[pi-web] extension binding failed before session shutdown:",
            error instanceof Error ? error.message : error,
          );
        }
        // After binding, so the host's session_start has run and finds nothing to record later.
        this.disposeMcpHost();
        if (!this.sessionShutdownEmitted) {
          this.sessionShutdownEmitted = true;
          const emit = this.inner.extensionRunner?.emit;
          if (typeof emit === "function") await this.emitSessionShutdown(emit);
        }
      } finally {
        this.destroy();
      }
    })();
    return this.shutdownPromise;
  }

  /**
   * Gives extensions at most SESSION_SHUTDOWN_DEADLINE_MS to handle
   * session_shutdown, then returns so the SDK session is disposed and
   * unregistered anyway. Closing an MCP connection has no upper bound: it waits
   * for a token refresh in flight and for a stdio child whose daemonized
   * grandchild may never close stdout.
   */
  private async emitSessionShutdown(
    emit: NonNullable<AgentSessionLike["extensionRunner"]["emit"]>,
  ): Promise<void> {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      deadlineTimer = setTimeout(() => resolve("timeout"), SESSION_SHUTDOWN_DEADLINE_MS);
      // A quitting process must not wait for an extension's cleanup.
      deadlineTimer.unref?.();
    });
    // A synchronous throw becomes a rejection, and a rejection that arrives
    // after the deadline is still handled by the race below.
    const handled = (async () => {
      await emit.call(this.inner.extensionRunner, { type: "session_shutdown", reason: "quit" });
      return "handled" as const;
    })();
    try {
      if (await Promise.race([handled, deadline]) === "timeout") {
        console.warn(
          `[pi-web] extensions did not finish session_shutdown for session ${this.sessionId} within ${SESSION_SHUTDOWN_DEADLINE_MS} ms; disposing it anyway`,
        );
      }
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  resolveExtensionUiResponse(response: ExtensionUiResponse): void {
    const pending = this.pendingUiResponses.get(response.id);
    if (!pending) return;
    pending.resolve(response);
  }

  getRoutedModel(): RoutedModelInfo | undefined {
    const routed = this.inner.routedModel;
    if (!routed) return undefined;
    return {
      provider: routed.model.provider,
      id: routed.model.id,
      ...(routed.thinkingLevel ? { thinkingLevel: routed.thinkingLevel } : {}),
    };
  }

  getCacheWarming(): CacheWarmingInfo | undefined {
    // Structural fakes and pre-0.86 sessions have no cache warming to report.
    const mode = this.inner.settingsManager?.getCacheWarmingMode?.();
    if (!mode) return undefined;
    const status = this.inner.cacheWarmingStatus;
    return {
      mode,
      ...(status ? { status: structuredClone(status) } : {}),
    };
  }

  getExtensionStatuses(): Array<{ key: string; text: string }> {
    return Array.from(this.extensionStatuses, ([key, text]) => ({ key, text }));
  }

  getExtensionWidgets(): ExtensionWidgetItem[] {
    return Array.from(this.extensionWidgets.values());
  }

  private nextExtensionWidgetGeneration(key: string): number {
    const generation = (this.extensionWidgetGenerations.get(key) ?? 0) + 1;
    this.extensionWidgetGenerations.set(key, generation);
    return generation;
  }

  private disposeExtensionWidgetComponent(component: unknown): void {
    if (!component || (typeof component !== "object" && typeof component !== "function")) return;
    const dispose = (component as { dispose?: unknown }).dispose;
    if (typeof dispose !== "function") return;
    try {
      dispose.call(component);
    } catch {
      // Ignore dispose errors from extension widgets.
    }
  }

  private emitExtensionWidgetClear(key: string): void {
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: key,
      widgetLines: undefined,
      widgetPlacement: undefined,
    } as ExtensionUiRequest as AgentEvent);
  }

  private clearExtensionWidget(key: string, emitClear = true): number {
    const generation = this.nextExtensionWidgetGeneration(key);

    const active = this.activeExtensionWidgets.get(key);
    this.activeExtensionWidgets.delete(key);
    this.extensionWidgets.delete(key);
    if (active) this.disposeExtensionWidgetComponent(active.component);
    if (this.extensionWidgetGenerations.get(key) !== generation) return generation;
    if (emitClear) this.emitExtensionWidgetClear(key);
    return generation;
  }

  clearExtensionWidgets(emitClear: boolean): void {
    const keys = new Set([
      ...this.extensionWidgets.keys(),
      ...this.activeExtensionWidgets.keys(),
    ]);
    for (const key of keys) this.clearExtensionWidget(key, emitClear);
  }

  resetExtensionWidgetsForReload(): void {
    this.extensionWidgetsResetting = true;
    try {
      const factoryKeys = [...this.activeExtensionWidgets.keys()];
      for (const key of factoryKeys) this.clearExtensionWidget(key);
      // Keep the existing array-widget reload behavior: snapshots are reset and
      // the next extension session_start repopulates them.
      this.extensionWidgets.clear();
    } finally {
      this.extensionWidgetsResetting = false;
    }
  }

  private emitExtensionWidgetError(key: string, error: unknown): void {
    this.emit({
      type: "extension_error",
      extensionPath: `extension-widget:${key}`,
      event: "setWidget",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private failExtensionWidget(
    key: string,
    generation: number,
    error: unknown,
    clearEmitted: boolean,
    component?: unknown,
  ): void {
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }

    const active = this.activeExtensionWidgets.get(key);
    let shouldEmitClear = !clearEmitted;
    if (active?.generation === generation) {
      shouldEmitClear = active.rendered || !active.clearEmitted;
      this.activeExtensionWidgets.delete(key);
      this.disposeExtensionWidgetComponent(active.component);
    } else {
      this.disposeExtensionWidgetComponent(component);
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.emitExtensionWidgetError(key, error);
      return;
    }
    this.extensionWidgets.delete(key);
    if (shouldEmitClear) this.emitExtensionWidgetClear(key);
    this.emitExtensionWidgetError(key, error);
  }

  private renderExtensionWidget(active: ActiveExtensionWidget): void {
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    let lines: unknown;
    try {
      lines = active.component.render(DEFAULT_CUSTOM_UI_COLUMNS);
    } catch (error) {
      this.failExtensionWidget(active.key, active.generation, error, active.clearEmitted);
      return;
    }
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string")) {
      this.failExtensionWidget(
        active.key,
        active.generation,
        new Error("Extension widget render must return string[]"),
        active.clearEmitted,
      );
      return;
    }
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    const widgetLines = lines as string[];
    this.extensionWidgets.set(active.key, {
      key: active.key,
      lines: widgetLines,
      placement: active.placement,
    });
    active.rendered = true;
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: active.key,
      widgetLines,
      widgetPlacement: active.placement,
    } as ExtensionUiRequest as AgentEvent);
  }

  private setExtensionWidgetFactory(
    key: string,
    factory: ExtensionWidgetFactory,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void {
    const hadPrevious = this.extensionWidgets.has(key) || this.activeExtensionWidgets.has(key);
    const generation = this.clearExtensionWidget(key, hadPrevious);
    if (this.extensionWidgetGenerations.get(key) !== generation) return;
    const tui = createHeadlessCustomUiTui(() => {
      const active = this.activeExtensionWidgets.get(key);
      if (active?.generation === generation) this.renderExtensionWidget(active);
    }, DEFAULT_CUSTOM_UI_COLUMNS);

    let component: unknown;
    try {
      component = factory(tui, PLAIN_TEXT_THEME);
    } catch (error) {
      this.failExtensionWidget(key, generation, error, hadPrevious);
      return;
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }
    if (
      !component
      || (typeof component !== "object" && typeof component !== "function")
      || typeof (component as { render?: unknown }).render !== "function"
    ) {
      this.failExtensionWidget(
        key,
        generation,
        new Error("Extension widget factory must return a component with render(width)"),
        hadPrevious,
        component,
      );
      return;
    }

    const active: ActiveExtensionWidget = {
      key,
      component: component as ExtensionWidgetComponent,
      placement: options?.placement ?? "aboveEditor",
      generation,
      clearEmitted: hadPrevious,
      rendered: false,
    };
    this.activeExtensionWidgets.set(key, active);
    this.renderExtensionWidget(active);
  }

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width)
      ? Math.max(40, Math.min(140, Math.round(width)))
      : 92;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: string[];
    try {
      lines = custom.component.render(custom.width);
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // Ignore dispose errors from extension UI components.
    }
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    custom.resolve(value);
  }

  handleExtensionUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || typeof data !== "string") return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(
    factory: unknown,
    options?: unknown,
  ): Promise<T> {
    if (typeof factory !== "function") return Promise.resolve(undefined as T);

    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve, reject) => {
      let completed = false;
      const tui = createHeadlessCustomUiTui(
        () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
        width,
      );
      const finish = (value: T) => {
        if (completed) return;
        completed = true;
        stopSignal.removeEventListener("abort", onStop);
        if (stopSignal.aborted) reject(stopSignal.reason);
        else resolve(value);
      };
      const done = (value: T) => {
        if (this.activeCustomUis.has(id)) {
          this.closeCustomUi(id, value);
        } else {
          finish(value);
        }
      };
      const onStop = () => done(undefined as T);
      stopSignal.addEventListener("abort", onStop, { once: true });

      Promise.resolve()
        .then(() => completed ? undefined : factory(tui, PLAIN_TEXT_THEME, CUSTOM_UI_KEYBINDINGS, done))
        .then((component) => {
          if (completed) {
            try {
              (component as CustomUiComponent | undefined)?.dispose?.();
            } catch {
              // Ignore dispose errors from a component completed before mounting.
            }
            return;
          }
          if (!component || typeof component !== "object" || typeof (component as CustomUiComponent).render !== "function") {
            finish(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => finish(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
        })
        .catch((error) => {
          if (completed) return;
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          finish(undefined as T);
        });
    });
  }

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve(defaultValue);
    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);
    const abortSignal = signal ? AbortSignal.any([signal, stopSignal]) : stopSignal;

    const id = randomUUID();
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: Date.now() + timeout } : {}),
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        abortSignal.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(id);
        this.pendingUiResponses.delete(id);
        this.emit({ type: "extension_ui_closed", id });
      };
      const settle = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (stopSignal.aborted) reject(stopSignal.reason);
        else resolve(value);
      };
      const onAbort = () => settle(defaultValue);

      if (timeout) timeoutId = setTimeout(() => settle(defaultValue), timeout);
      abortSignal.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(id, fullRequest as AgentEvent);
      this.pendingUiResponses.set(id, {
        resolve: (response) => settle(parseResponse(response)),
        cancel: () => settle(defaultValue),
      });
      this.emit(fullRequest as AgentEvent);
    });
  }

  createExtensionUiContext(): ExtensionUiContextLike {
    return {
      select: (title, options, opts) => this.requestExtensionUi(
        { method: "select", title, options, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      confirm: (title, message, opts) => this.requestExtensionUi(
        { method: "confirm", title, message, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        false,
        (response) => "confirmed" in response ? response.confirmed : false,
        opts?.timeout,
        opts?.signal,
      ),
      input: (title, placeholder, opts) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      editor: (title, prefill, opts) => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      notify: (message, type) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message,
          notifyType: type,
        } as ExtensionUiRequest as AgentEvent);
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => {
        if (text === undefined) this.extensionStatuses.delete(key);
        else this.extensionStatuses.set(key, text);
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setStatus",
          statusKey: key,
          statusText: text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content, options) => {
        if (!this._alive || this.extensionWidgetsResetting) return;
        if (typeof content === "function") {
          this.setExtensionWidgetFactory(
            key,
            content as unknown as ExtensionWidgetFactory,
            options,
          );
          return;
        }
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.clearExtensionWidget(key);
          return;
        }
        const generation = this.activeExtensionWidgets.has(key)
          ? this.clearExtensionWidget(key)
          : this.nextExtensionWidgetGeneration(key);
        if (this.extensionWidgetGenerations.get(key) !== generation) return;
        this.extensionWidgets.set(key, {
          key,
          lines: content,
          placement: options?.placement ?? "aboveEditor",
        });
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
        } as ExtensionUiRequest as AgentEvent);
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setTitle",
          title,
        } as ExtensionUiRequest as AgentEvent);
      },
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.requestExtensionCustomUi<T>(factory, options),
      pasteToEditor: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setEditorText: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return PLAIN_TEXT_THEME; },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: `Theme switching is not supported in ${PRODUCT_NAME} extension UI yet` }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  /**
   * Copies the active path up to `targetLeafId` into a new session file, or creates an empty
   * session linked to this one when there is nothing before the fork point.
   */
  writeForkedSession(targetLeafId: string | null): { newSessionId: string; newSessionFile: string } {
    const sessionManager = this.inner.sessionManager;
    const currentSessionFile = this.inner.sessionFile;
    if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
    const sessionDir = sessionManager.getSessionDir();
    let newSessionFile: string;
    let forkedManager: SessionManager;

    if (!targetLeafId) {
      // Fork before the first message: create an empty session linked to this one
      forkedManager = SessionManager.create(sessionManager.getCwd(), sessionDir, {
        parentSession: currentSessionFile,
      });
      newSessionFile = forkedManager.getSessionFile() as string;
    } else {
      // Fork after some history: copy path up to and including the target leaf
      if (!existsSync(currentSessionFile)) throw new Error(UNSAVED_SESSION_FORK_ERROR);
      forkedManager = SessionManager.open(currentSessionFile, sessionDir);
      const forkedPath = forkedManager.createBranchedSession(targetLeafId);
      if (!forkedPath) throw new Error("Failed to create forked session");
      newSessionFile = forkedPath;
    }

    if (!existsSync(newSessionFile)) {
      const header = forkedManager.getHeader();
      if (!header) throw new Error("Forked session is missing a session header");
      const content = [header, ...forkedManager.getEntries()]
        .map((forkedEntry) => JSON.stringify(forkedEntry))
        .join("\n") + "\n";
      writeFileSync(newSessionFile, content, { encoding: "utf8", flag: "wx" });
    }

    const newSessionId = forkedManager.getSessionId();
    cacheSessionPath(newSessionId, newSessionFile);
    invalidateSessionListCache();
    return { newSessionId, newSessionFile };
  }

  /*
   * ctx.newSession / ctx.fork / ctx.switchSession from an extension command. The pi CLI
   * replaces its single session in place (AgentSessionRuntime); Pi Web hosts many, so the
   * target gets its own wrapper, this one finishes the command that asked for the move, and
   * the browser follows a `session_replaced` event. `session_before_switch` and
   * `session_before_fork` handlers can cancel, as in the CLI.
   */

  private async cancelledBySessionReplacementHook(
    event: Exclude<Parameters<NonNullable<AgentSessionLike["extensionRunner"]["emit"]>>[0], { type: "session_shutdown" }>,
  ): Promise<boolean> {
    const runner = this.inner.extensionRunner;
    if (!runner.emit || runner.hasHandlers?.(event.type) === false) return false;
    const result = await runner.emit.call(runner, event) as { cancel?: boolean } | undefined;
    return result?.cancel === true;
  }

  private async moveToReplacementSession(
    sessionId: string,
    sessionFile: string,
    withSession: ReplacedSessionCallback | undefined,
    started?: AgentSessionWrapper,
  ): Promise<{ cancelled: boolean }> {
    this.emit({ type: "session_replaced", sessionId } as unknown as AgentEvent);
    if (withSession) {
      const target = started ?? (await this.replacementStarter()(sessionId, sessionFile, undefined)).session;
      const ctx = target.inner.createReplacedSessionContext?.();
      if (!ctx) throw new Error("This pi version cannot hand the new session to the extension");
      await withSession(ctx);
    }
    return { cancelled: false };
  }

  private async newSessionForExtension(options?: Parameters<ExtensionCommandContextActionsLike["newSession"]>[0]) {
    if (await this.cancelledBySessionReplacementHook({ type: "session_before_switch", reason: "new" })) {
      return { cancelled: true };
    }
    // Unlike the CLI's /new, the browser keeps showing the model and tools picked for this
    // session, so the new one starts with the same selection.
    const entries = toSessionEntries(this.inner.sessionManager.getEntries());
    const toolNames = readSessionToolSelection(entries);
    const model = this.inner.model;
    const thinkingLevel = this.inner.agent.state?.thinkingLevel;
    const { session, realSessionId } = await this.replacementStarter()(`__ext__${randomUUID()}`, "", this.cwd, {
      ...(toolNames !== undefined ? { toolNames } : {}),
      ...(model ? { initialModel: { provider: model.provider, modelId: model.id }, allowInitialModelFallback: true } : {}),
      ...(thinkingLevel && THINKING_LEVEL_NAMES.has(thinkingLevel as ThinkingLevel)
        ? { thinkingLevel: thinkingLevel as ThinkingLevel }
        : {}),
      ...(options?.parentSession ? { parentSession: options.parentSession } : {}),
    });
    if (options?.setup) {
      await options.setup(session.inner.sessionManager);
      session.inner.refreshContext?.();
    }
    invalidateSessionListCache();
    return this.moveToReplacementSession(realSessionId, "", options?.withSession, session);
  }

  private async forkForExtension(
    entryId: string,
    options?: Parameters<ExtensionCommandContextActionsLike["fork"]>[1],
  ) {
    const position = options?.position ?? "before";
    if (await this.cancelledBySessionReplacementHook({ type: "session_before_fork", entryId, position })) {
      return { cancelled: true };
    }
    const entry = this.inner.sessionManager.getEntry(entryId);
    if (!entry) throw new Error("Invalid entry ID for forking");
    let targetLeafId: string | null;
    if (position === "at") {
      targetLeafId = entry.id;
    } else {
      if (entry.type !== "message" || entry.message.role !== "user") throw new Error("Invalid entry ID for forking");
      targetLeafId = entry.parentId ?? null;
    }
    if (!this.inner.sessionManager.isPersisted()) return { cancelled: true };
    const { newSessionId, newSessionFile } = this.writeForkedSession(targetLeafId);
    return this.moveToReplacementSession(newSessionId, newSessionFile, options?.withSession);
  }

  private async switchSessionForExtension(
    sessionPath: string,
    options?: Parameters<ExtensionCommandContextActionsLike["switchSession"]>[1],
  ) {
    if (!existsSync(sessionPath)) throw new Error(`Session file not found: ${sessionPath}`);
    if (await this.cancelledBySessionReplacementHook({
      type: "session_before_switch",
      reason: "resume",
      targetSessionFile: sessionPath,
    })) {
      return { cancelled: true };
    }
    const sessionId = SessionManager.open(sessionPath, undefined).getSessionId();
    cacheSessionPath(sessionId, sessionPath);
    return this.moveToReplacementSession(sessionId, sessionPath, options?.withSession);
  }

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession: (options) => this.newSessionForExtension(options),
      fork: (entryId, options) => this.forkForExtension(entryId, options),
      navigateTree: (targetId, options) => this.navigateTreeKeepingToolSelection(targetId, options ?? {}),
      switchSession: (sessionPath, options) => this.switchSessionForExtension(sessionPath, options),
      reload: async () => {
        this.extensionStatuses.clear();
        this.resetExtensionWidgetsForReload();
        this.syncProjectTrust();
        await this.inner.reload({
          beforeSessionStart: () => {
            this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), "rpc");
          },
        });
      },
    };
  }

  syncProjectTrust(): void {
    const status = getProjectTrustStatus(this.cwd, getAgentDir());
    this.inner.settingsManager.setProjectTrusted(status.trusted);
  }
}