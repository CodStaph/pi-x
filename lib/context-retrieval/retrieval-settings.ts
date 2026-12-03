import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writePrivateFileAtomicSync } from "../atomic-file";
import { getPiWebSettingsPath } from "../artifact-settings";

// ============================================================================
// Context-retrieval settings.
//
// Phase 3/4 of docs/agents/context-retrieval.md need two switches that must
// never be on by accident:
//
//   mode      off | shadow | on   — whether retrieval runs, and whether its
//                                    result may reach a prompt at all
//   auxiliary provider/model      — whether a second model may reorder the
//                                    candidate list, and where it lives
//
// The defaults are `off` and `none`: no retrieval, no model, no data leaves the
// process. A non-loopback endpoint additionally requires `allowRemote`, because
// the request carries the user's prompt and the repository's file paths.
//
// Stored in Pi Web's own `<agentDir>/pi-web/settings.json` next to the artifact
// switch, never in pi's own settings file (the CLI and other hosts read that).
// ============================================================================

export type RetrievalMode = "off" | "shadow" | "on";
export type AuxiliaryProvider = "none" | "local" | "remote";

export interface AuxiliaryRankerSettings {
  /** `none` never calls a model; `local` is a loopback OpenAI-compatible server. */
  provider: AuxiliaryProvider;
  /** OpenAI-compatible base URL, e.g. http://127.0.0.1:11434/v1 */
  endpoint: string;
  /** Model name as the server knows it; empty means "the server's default". */
  model: string;
  /** Per-call timeout for the rerank request. */
  timeoutMs: number;
  /**
   * Explicit consent for sending prompts and file paths to a non-loopback
   * endpoint. Required for `provider: "remote"`; ignored for loopback ones.
   */
  allowRemote: boolean;
}

export interface RetrievalSettings {
  mode: RetrievalMode;
  auxiliary: AuxiliaryRankerSettings;
}

export const DEFAULT_RETRIEVAL_SETTINGS: RetrievalSettings = {
  mode: "off",
  auxiliary: {
    provider: "none",
    endpoint: "http://127.0.0.1:11434/v1",
    model: "",
    timeoutMs: 1500,
    allowRemote: false,
  },
};

const MODES: readonly RetrievalMode[] = ["off", "shadow", "on"];
const PROVIDERS: readonly AuxiliaryProvider[] = ["none", "local", "remote"];
const MIN_TIMEOUT_MS = 200;
const MAX_TIMEOUT_MS = 10_000;

type StoredSettings = Record<string, unknown> & { contextRetrieval?: unknown };

function settingsPathOrDefault(settingsPath?: string): string {
  return settingsPath ?? getPiWebSettingsPath();
}

function readStored(settingsPath: string): StoredSettings {
  if (!existsSync(settingsPath)) return {};
  const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Pi Web settings: expected an object");
  }
  return parsed as StoredSettings;
}

/** A loopback endpoint keeps the request on the machine; anything else does not. */
export function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

function sanitizeMode(value: unknown, fallback: RetrievalMode): RetrievalMode {
  return MODES.includes(value as RetrievalMode) ? (value as RetrievalMode) : fallback;
}

function sanitizeProvider(value: unknown, fallback: AuxiliaryProvider): AuxiliaryProvider {
  return PROVIDERS.includes(value as AuxiliaryProvider) ? (value as AuxiliaryProvider) : fallback;
}

function sanitizeEndpoint(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return fallback;
    return url.toString().replace(/\/$/, "");
  } catch {
    return fallback;
  }
}

function sanitizeTimeout(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(value)));
}

/**
 * Read the settings, falling back to the safe defaults on any problem.
 *
 * A malformed file must not enable retrieval or a model: the risky direction is
 * "on", so every parse or validation failure lands on "off" / "none".
 */
export function readRetrievalSettings(settingsPath?: string): RetrievalSettings {
  const path = settingsPathOrDefault(settingsPath);
  let stored: unknown;
  try {
    stored = readStored(path).contextRetrieval;
  } catch {
    return structuredClone(DEFAULT_RETRIEVAL_SETTINGS);
  }
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
    return structuredClone(DEFAULT_RETRIEVAL_SETTINGS);
  }
  const raw = stored as Record<string, unknown>;
  const rawAuxiliary = raw.auxiliary;
  const auxiliary = (rawAuxiliary !== null && typeof rawAuxiliary === "object" && !Array.isArray(rawAuxiliary)
    ? rawAuxiliary
    : {}) as Record<string, unknown>;

  const mode = sanitizeMode(raw.mode, DEFAULT_RETRIEVAL_SETTINGS.mode);
  const provider = sanitizeProvider(auxiliary.provider, DEFAULT_RETRIEVAL_SETTINGS.auxiliary.provider);
  const endpoint = sanitizeEndpoint(auxiliary.endpoint, DEFAULT_RETRIEVAL_SETTINGS.auxiliary.endpoint);
  const allowRemote = auxiliary.allowRemote === true;
  // A remote provider without explicit consent is not a remote provider.
  const effectiveProvider = provider === "remote" && !allowRemote ? "none" : provider;

  return {
    mode,
    auxiliary: {
      provider: effectiveProvider,
      endpoint,
      model: typeof auxiliary.model === "string" && auxiliary.model.trim()
        ? auxiliary.model.trim().slice(0, 200)
        : DEFAULT_RETRIEVAL_SETTINGS.auxiliary.model,
      timeoutMs: sanitizeTimeout(auxiliary.timeoutMs, DEFAULT_RETRIEVAL_SETTINGS.auxiliary.timeoutMs),
      allowRemote,
    },
  };
}

export interface RetrievalSettingsPatch {
  mode?: unknown;
  auxiliary?: {
    provider?: unknown;
    endpoint?: unknown;
    model?: unknown;
    timeoutMs?: unknown;
    allowRemote?: unknown;
  };
}

/**
 * Validate and persist a patch, returning the settings in effect afterwards.
 *
 * Invalid values keep their current setting rather than rejecting the whole
 * form; the route validates types first and answers 400 for garbage.
 */
export function writeRetrievalSettings(
  patch: RetrievalSettingsPatch,
  settingsPath?: string,
): RetrievalSettings {
  const path = settingsPathOrDefault(settingsPath);
  const current = readRetrievalSettings(path);
  const auxiliary = { ...current.auxiliary };

  if (patch.auxiliary && typeof patch.auxiliary === "object") {
    const incoming = patch.auxiliary;
    if (incoming.provider !== undefined) {
      auxiliary.provider = sanitizeProvider(incoming.provider, current.auxiliary.provider);
    }
    if (incoming.endpoint !== undefined) {
      auxiliary.endpoint = sanitizeEndpoint(incoming.endpoint, current.auxiliary.endpoint);
    }
    if (incoming.model !== undefined) {
      auxiliary.model = typeof incoming.model === "string"
        ? incoming.model.trim().slice(0, 200)
        : current.auxiliary.model;
    }
    if (incoming.timeoutMs !== undefined) {
      auxiliary.timeoutMs = sanitizeTimeout(incoming.timeoutMs, current.auxiliary.timeoutMs);
    }
    if (incoming.allowRemote !== undefined) {
      auxiliary.allowRemote = incoming.allowRemote === true;
    }
  }

  // A non-loopback endpoint is only usable with explicit consent.
  if (auxiliary.provider !== "none" && !isLoopbackEndpoint(auxiliary.endpoint) && !auxiliary.allowRemote) {
    auxiliary.provider = "none";
  }
  if (auxiliary.provider === "remote" && !auxiliary.allowRemote) auxiliary.provider = "none";

  const next: RetrievalSettings = {
    mode: sanitizeMode(patch.mode, current.mode),
    auxiliary,
  };

  const stored = readStored(path);
  mkdirSync(dirname(path), { recursive: true });
  writePrivateFileAtomicSync(
    path,
    JSON.stringify({ ...stored, version: 1, contextRetrieval: next }, null, 2),
  );
  return readRetrievalSettings(path);
}

/** Whether a second model may be consulted at all under these settings. */
export function auxiliaryConfigured(settings: RetrievalSettings): boolean {
  return settings.auxiliary.provider !== "none";
}
