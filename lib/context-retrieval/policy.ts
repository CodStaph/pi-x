import { isWindowsAbsolutePath } from "../paths";
import type {
  RetrievalBudget,
  RetrievalLimits,
  RetrievalRejectionReason,
} from "./types";

// ============================================================================
// Retrieval policy — the pure half of the safe read layer.
//
// Everything here is decidable without touching the filesystem, which is what
// makes it cheap to test exhaustively. lib/context-retrieval/safe-read.ts does
// the I/O and asks this module for every decision it can.
//
// Read the module as a list of refusals. Nothing in this file grants access:
// the workspace root handed to readRetrievalFile() is the only authority, and
// these rules can only narrow it.
// ============================================================================

/**
 * Budgets from the plan's first version. Tighten, never silently relax.
 *
 * `maxFiles` was raised from 6 to 10 deliberately, on a measurement: a turn used
 * ~5 000 of its 24 000 injected characters in six snippets, and the sixth snippet
 * was the last file the model could see at all — 80% of tasks had a key file in
 * the injection, against 90% of the top twenty candidates. Ten files cost ~3 500
 * more characters (still under a fifth of the cap) and close most of that gap.
 * `maxTotalBytes` and `maxInjectedChars` remain the limits that actually bound
 * the context a turn can produce.
 */
export const DEFAULT_RETRIEVAL_LIMITS: RetrievalLimits = {
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
  maxFiles: 10,
  deadlineMs: 800,
  maxInjectedChars: 24_000,
};

/** Longest relative path a candidate may have; anything longer is not a file. */
const MAX_RELATIVE_PATH_CHARS = 1024;

export function resolveRetrievalLimits(overrides: Partial<RetrievalLimits> = {}): RetrievalLimits {
  const limits = { ...DEFAULT_RETRIEVAL_LIMITS };
  for (const key of Object.keys(limits) as Array<keyof RetrievalLimits>) {
    const value = overrides[key];
    // A zero or negative cap is a caller bug, not a way to disable a rule.
    if (typeof value === "number" && Number.isFinite(value) && value > 0) limits[key] = value;
  }
  return limits;
}

export type PathCheck =
  | { ok: true; path: string }
  | { ok: false; reason: RetrievalRejectionReason };

const SEGMENT_SEPARATORS = /[\\/]/;

/**
 * Accept only a plain workspace-relative path.
 *
 * Absolute paths, `~`, `..` and `.` segments, empty segments (a leading or
 * doubled separator, which would make a join climb) and NUL bytes are refused.
 * Backslashes are treated as separators on every platform: a name that really
 * contains one is not worth the aliasing risk.
 */
export function normalizeRetrievalPath(input: string): PathCheck {
  if (typeof input !== "string") return { ok: false, reason: "invalid-path" };
  const candidate = input.trim();
  if (!candidate) return { ok: false, reason: "empty-path" };
  if (candidate.length > MAX_RELATIVE_PATH_CHARS) return { ok: false, reason: "invalid-path" };
  if (candidate.includes("\0")) return { ok: false, reason: "invalid-path" };
  if (candidate.startsWith("~")) return { ok: false, reason: "absolute-path" };
  if (candidate.startsWith("/") || isWindowsAbsolutePath(candidate) || /^[a-zA-Z]:/.test(candidate)) {
    return { ok: false, reason: "absolute-path" };
  }

  const segments = candidate.split(SEGMENT_SEPARATORS);
  for (const segment of segments) {
    if (segment === "..") return { ok: false, reason: "parent-segment" };
    if (segment === "" || segment === ".") return { ok: false, reason: "invalid-path" };
  }
  return { ok: true, path: segments.join("/") };
}

// ---------------------------------------------------------------------------
// Sensitive files — refused before any bytes are read.
// ---------------------------------------------------------------------------

/** Whole names that are credentials, index snapshots or agent state. */
const SENSITIVE_NAMES = new Set([
  ".netrc",
  ".pgpass",
  ".pypirc",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".git-credentials",
  ".htpasswd",
  "auth.json",
  "credentials",
  "credentials.json",
  "secrets.json",
  "secret.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "authorized_keys",
]);

/** Directory names that hold credentials by convention. */
const SENSITIVE_DIRECTORIES = new Set([".ssh", ".aws", ".gnupg", ".azure", ".kube", ".password-store"]);

/** Suffixes that are private material, certificates or binary databases. */
const SENSITIVE_SUFFIXES = [
  ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".ppk", ".gpg", ".asc", ".kdbx",
  ".db", ".sqlite", ".sqlite3", ".ldb", ".sst", ".mdb", ".realm",
];

/** `*.env` is not enough: `.env`, `.env.local`, `.env.production.local` all count. */
function isDotEnvName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.") || name.endsWith(".env");
}

/** Whether a workspace-relative path is refused as sensitive material. */
export function isSensitiveRetrievalPath(relativePath: string): boolean {
  const segments = relativePath.split(SEGMENT_SEPARATORS).filter(Boolean);
  const name = (segments[segments.length - 1] ?? "").toLowerCase();
  if (!name) return true;
  if (isDotEnvName(name)) return true;
  if (SENSITIVE_NAMES.has(name)) return true;
  if (SENSITIVE_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  if (/^id_[a-z0-9]+$/.test(name)) return true;
  return segments.slice(0, -1).some((segment) => SENSITIVE_DIRECTORIES.has(segment.toLowerCase()));
}

// ---------------------------------------------------------------------------
// Text types — an allow-list, so an unknown binary format is skipped by name
// before it is opened.
// ---------------------------------------------------------------------------

const TEXT_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "json5",
  "md", "mdx", "markdown", "txt", "rst", "adoc",
  "css", "scss", "sass", "less", "html", "htm", "svg", "vue", "svelte", "astro",
  "py", "rb", "go", "rs", "java", "kt", "kts", "swift", "cs", "fs", "php", "pl", "lua",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd",
  "sql", "graphql", "gql", "proto", "tf", "tfvars", "hcl", "nix",
  "yml", "yaml", "toml", "ini", "cfg", "conf", "properties", "xml", "plist",
  "lock", "gradle", "cmake", "mk", "dockerfile", "service", "env.example",
]);

/** Extension-less files worth reading: build/CI/docs conventions. */
const TEXT_FILE_NAMES = new Set([
  "dockerfile", "containerfile", "makefile", "gnumakefile", "cmakelists.txt",
  "license", "licence", "notice", "copying", "authors", "contributors",
  "changelog", "readme", "justfile", "procfile", "vagrantfile",
  ".gitignore", ".gitattributes", ".gitmodules", ".editorconfig", ".dockerignore",
  ".prettierignore", ".eslintignore", ".npmignore", ".nvmrc", ".node-version",
  ".python-version", ".tool-versions", "agents.md",
]);

/** Whether a workspace-relative path names a text file this layer may read. */
export function isSupportedRetrievalType(relativePath: string): boolean {
  const name = (relativePath.split(SEGMENT_SEPARATORS).pop() ?? "").toLowerCase();
  if (!name) return false;
  if (TEXT_FILE_NAMES.has(name)) return true;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return false;
  return TEXT_EXTENSIONS.has(name.slice(dot + 1));
}

// ---------------------------------------------------------------------------
// Content sniffing — the last gate before content is returned.
// ---------------------------------------------------------------------------

/**
 * A NUL byte in the first bytes is the classic binary signal; after that, a
 * strict UTF-8 decode rejects everything the allow-list let through by name
 * (a `.json` that is really a binary blob, latin-1 logs, media files).
 *
 * `TextDecoder` rather than `Buffer.toString()`: the latter replaces invalid
 * sequences silently, which would turn a binary file into plausible-looking
 * mojibake and inject it into the prompt.
 */
export function decodeRetrievalText(bytes: Uint8Array): string | null {
  const sniffLength = Math.min(bytes.length, 1024 * 8);
  for (let i = 0; i < sniffLength; i++) {
    if (bytes[i] === 0) return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-pass budget
// ---------------------------------------------------------------------------

/**
 * Accounting for one retrieval pass: file count, total bytes, injected
 * characters and the wall-clock deadline. Charging is all-or-nothing, so a
 * refused charge never leaves the counters in a state the caller did not ask
 * for.
 */
export function createRetrievalBudget(
  overrides: Partial<RetrievalLimits> = {},
  now: () => number = Date.now,
): RetrievalBudget {
  const limits = resolveRetrievalLimits(overrides);
  const deadline = now() + limits.deadlineMs;
  let fileCount = 0;
  let bytesRead = 0;
  let injectedChars = 0;

  const budget: RetrievalBudget = {
    limits,
    get fileCount() {
      return fileCount;
    },
    get bytesRead() {
      return bytesRead;
    },
    remainingMs: () => Math.max(0, deadline - now()),
    expired: () => now() >= deadline,
    chargeFile(bytes: number) {
      const size = Math.max(0, bytes);
      if (budget.expired()) return false;
      if (fileCount + 1 > limits.maxFiles) return false;
      if (bytesRead + size > limits.maxTotalBytes) return false;
      fileCount += 1;
      bytesRead += size;
      return true;
    },
    chargeInjected(chars: number) {
      const size = Math.max(0, chars);
      if (injectedChars + size > limits.maxInjectedChars) return false;
      injectedChars += size;
      return true;
    },
  };
  return budget;
}
