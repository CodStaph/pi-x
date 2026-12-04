import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Repository-level guard (docs/architecture-remediation-plan.zh-CN.md REQ-05):
 * every globalThis state key in the app source is registered here.
 *
 * ADR 0008 ("One pi-web process owns an agent directory") rests on in-process
 * state living on globalThis (it survives Next.js hot reload, which a
 * module-level Map does not). That state is invisible to every other process,
 * so the keys are a contract: a new one must be registered — in this manifest,
 * and in ADR 0008's table when it is cross-process visible (caches others
 * read, registries the running broadcast feeds).
 *
 * The negative case this catches: someone adds `globalThis.__piSomethingNew`
 * (or a `Symbol.for("pi-web:...")` key) without registering it, and the state
 * silently becomes invisible to the next reader of ADR 0008.
 */

const SOURCE_ROOTS = ["lib", "app", "components", "hooks"];

/** Files whose `__pi*` references are generated sandbox code or doc comments,
 *  not process state: the preview runtime's bootstrap strings run inside the
 *  sandboxed iframe's own globalThis. */
const GENERATED_CODE_FILES = new Set(["lib/html-preview.ts"]);

function sourceFiles(directory) {
  const absolute = join(repoRoot, directory);
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relativePath = join(directory, entry.name).split(sep).join("/");
    if (entry.isDirectory()) {
      // .next is build output; demo/ is a separate Next project with its own
      // state; node_modules is not ours.
      if (["node_modules", ".next", "demo"].includes(entry.name)) return [];
      return sourceFiles(relativePath);
    }
    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [relativePath] : [];
  });
}

function readSource(relativePath) {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

/** Distinct `globalThis.__pi*` property names across the app source. */
function scanStringKeys() {
  const found = new Map();
  for (const root of SOURCE_ROOTS) {
    for (const file of sourceFiles(root)) {
      if (GENERATED_CODE_FILES.has(file)) continue;
      for (const match of readSource(file).matchAll(/globalThis\.__pi[A-Za-z0-9_]+/g)) {
        found.set(match[0].slice("globalThis.".length), file);
      }
    }
  }
  return found;
}

/** Distinct Symbol.for key literals across the app source: in-process state
 *  keys ("pi-web:…"/"pi-web.…") plus the cross-process protocol keys
 *  ("@agegr/pi-web/…", held in exported constants by session-liveness and
 *  passed to Symbol.for as variables, so their literals are scanned as
 *  standalone strings). */
function scanSymbolKeys() {
  const found = new Map();
  const register = (key, file) => {
    if (!found.has(key)) found.set(key, file);
  };
  for (const root of SOURCE_ROOTS) {
    for (const file of sourceFiles(root)) {
      const source = readSource(file);
      for (const match of source.matchAll(/Symbol\.for\("(?:pi-web[.:])[^"]+"\)/g)) {
        register(match[0].slice("Symbol.for(\"".length, -2), file);
      }
      for (const match of source.matchAll(/"@agegr\/pi-web\/[^"]+"/g)) {
        register(match[0].slice(1, -1), file);
      }
    }
  }
  return found;
}

// --- The manifest -----------------------------------------------------------
// One entry per key, with the module that owns it. Adding a key to the source
// without adding it here fails the test below.

const STRING_KEYS = {
  // lib/allowed-roots.ts, lib/file-access.ts
  __piAdditionalAllowedRoots: "allowed-roots",
  __piAllowedRootsCache: "allowed-roots, file-access",
  // lib/context-retrieval/repo-map-cache.ts
  __piRepoMapParsed: "repo-map-cache",
  __piRepoMapGitState: "repo-map-cache",
  __piRepoMapWarming: "repo-map-cache",
  // lib/context-retrieval/token-index-cache.ts
  __piTokenIndexStates: "token-index-cache",
  __piTokenIndexWarming: "token-index-cache",
  // lib/migrations/index.ts
  __piWebMigrationFailure: "migrations",
  // lib/model-catalog-refresh.ts
  __piModelCatalogRefreshPasses: "model-catalog-refresh",
  // lib/models-cache.ts
  __piModelsCacheState: "models-cache",
  // lib/project-file-index.ts
  __piFileIndexCache: "project-file-index",
  // lib/session/registry.ts
  __piSessions: "session registry",
  __piStartLocks: "session registry",
  __piStartingSessionCwds: "session registry",
  __piRunningListeners: "session registry",
  // lib/session/state.ts (shadow phase machine diagnostics)
  __piWebPhaseMismatches: "session/state",
  // lib/session-list-scanner.ts
  __piWebScanIndex: "session-list-scanner",
  __piWebScanIndexLoaded: "session-list-scanner",
  __piWebScanIndexSave: "session-list-scanner",
  __piSessionMembership: "session-list-scanner",
  __piSessionMembershipCheck: "session-list-scanner",
  // lib/session-reader.ts
  __piSessionListCache: "session-reader",
  __piSessionListGeneration: "session-reader",
  __piSessionListPromise: "session-reader",
  __piSessionListPromiseGeneration: "session-reader",
  __piSessionPathCache: "session-reader",
  __piPathToSessionIdCache: "session-reader",
  __piSmCache: "session-reader",
  // lib/session-scan.ts (test utility only; nothing reads its cache)
  __piSessionScanCache: "session-scan",
  // lib/session-view-cache.ts
  __piSessionViewCache: "session-view-cache",
  // lib/subagent-runtime.ts
  __piSubagentRuns: "subagent-runtime",
  __piSubagentQueue: "subagent-runtime",
  __piSubagentConsumedResults: "subagent-runtime",
  // lib/terminal-manager.ts
  __piWebTerminals: "terminal-manager",
  // lib/web-push.ts
  __piWebPushNotifier: "web-push",
  // lib/worktree.ts
  __piProjectCache: "worktree",
  __piProjectCacheGeneration: "worktree",
  __piProjectRefresh: "worktree",
  // app/api/auth/login/[provider]/route.ts
  __piLoginCallbacks: "auth login route",
  // app/api/models-config/catalog/route.ts
  __piModelsDevCatalogCache: "models-config catalog route",
  // app/api/updates/route.ts
  __piWebAppUpdateCheck: "updates route",
};

// Symbol-keyed state (Symbol.for so it survives hot reload across module
// graphs). Keys use either ":" or "." as the separator historically; both are
// matched by the scan and listed here.
const SYMBOL_KEYS = {
  "pi-web.agentEventStreamClosers": "agent-event-stream",
  "pi-web.codemodeSandbox": "builtin-extensions",
  "pi-web.mcpOffWarned": "builtin-extensions",
  "pi-web.piSdkInternals": "pi-sdk-internals",
  "pi-web:fresh-folder-trust-locks": "project-trust",
  "pi-web:mcp-config-errors-logged": "mcp-host",
  "pi-web:mcp-config-key-secret": "mcp-config-key",
  "pi-web:mcp-config-write-error": "mcp-config-file",
  "pi-web:mcp-config-write-queue": "mcp-config-file",
  "pi-web:mcp-inactive-hosts": "mcp-status",
  "pi-web:mcp-sign-in": "mcp-sign-in (also read by mcp-sign-out)",
  "pi-web:mcp-sign-outs": "mcp-sign-out",
  "pi-web:mcp-status:by-config": "mcp-status",
  "pi-web:mcp-test-command-queue": "mcp-test",
  "pi-web:mcp-test-flights": "mcp-test",
  "pi-web:mcp-undo": "mcp-undo",
  "pi-web:project-trust-read-warnings": "project-trust",
  "pi-web:scheduled-run-index": "scheduled-tasks/run-index",
  "pi-web:scheduled-task-listeners": "scheduled-tasks/events",
  "pi-web:scheduler": "scheduled-tasks/index",
};

// Cross-process protocol keys (session liveness): exported constants other
// processes read from the shared liveness file, not hot-reload state. Listed
// so the scan of Symbol.for literals stays closed.
const PROTOCOL_KEYS = {
  "@agegr/pi-web/session-liveness/v1": "session-liveness registry",
  "@agegr/pi-web/session-liveness-leases/v1": "session-liveness leases",
};

test("every globalThis string key is registered", () => {
  const found = scanStringKeys();
  const unregistered = [...found.keys()].filter((key) => !(key in STRING_KEYS));
  assert.deepEqual(
    unregistered,
    [],
    `unregistered globalThis string key(s):\n${unregistered
      .map((key) => `  ${key}  (${found.get(key)})`)
      .join("\n")}\n\nAdd the key to STRING_KEYS above (with its owning module) —\nand to ADR 0008's table when the state is cross-process visible.`,
  );
});

test("every Symbol.for state or protocol key is registered", () => {
  const found = scanSymbolKeys();
  const unregistered = [...found.keys()].filter(
    (key) => !(key in SYMBOL_KEYS) && !(key in PROTOCOL_KEYS),
  );
  assert.deepEqual(
    unregistered,
    [],
    `unregistered Symbol.for key(s):\n${unregistered
      .map((key) => `  ${key}  (${found.get(key)})`)
      .join("\n")}\n\nAdd the key to SYMBOL_KEYS (or PROTOCOL_KEYS for a\ncross-process protocol constant) above — and to ADR 0008's table when the\nstate is cross-process visible.`,
  );
});

test("no globalThis key is registered but no longer exists", () => {
  // The manifest rots silently otherwise: a key deleted from the source stays
  // listed, and the next reader trusts a state that is gone.
  const source = SOURCE_ROOTS.flatMap(sourceFiles).map(readSource).join("\n");
  const staleStrings = Object.keys(STRING_KEYS).filter(
    (key) => !source.includes(`globalThis.${key}`),
  );
  const staleSymbols = Object.keys(SYMBOL_KEYS).filter((key) => {
    // Keys historically use either ":" or "." as the separator; a manifest
    // entry is fresh when either literal still exists.
    const swapped = key.replace(/[.:]/, (c) => (c === ":" ? "." : ":"));
    return !source.includes(`Symbol.for("${key}")`) && !source.includes(`Symbol.for("${swapped}")`);
  });
  // session-liveness holds its keys in exported constants and passes them as
  // variables, so the literal `Symbol.for("…")` never appears; the key string
  // itself does.
  const staleProtocol = Object.keys(PROTOCOL_KEYS).filter(
    (key) => !source.includes(key),
  );
  assert.deepEqual(
    { staleStrings, staleSymbols, staleProtocol },
    { staleStrings: [], staleSymbols: [], staleProtocol: [] },
    `stale manifest entry(ies):\n  string: ${staleStrings.join(", ")}\n  symbol: ${staleSymbols.join(", ")}\n  protocol: ${staleProtocol.join(", ")}\n\nRemove them from the manifest.`,
  );
});

test("the scan sees the files it claims to scan", () => {
  // Guards the guard: if the roots or extensions above ever stop matching
  // real files, both scans would pass vacuously. A source tree this size
  // always yields keys; an empty scan means the scan is broken.
  assert.ok(scanStringKeys().size >= 30, `string-key scan found only ${scanStringKeys().size} keys`);
  assert.ok(scanSymbolKeys().size >= 15, `symbol-key scan found only ${scanSymbolKeys().size} keys`);
  for (const root of SOURCE_ROOTS) {
    assert.ok(statSync(join(repoRoot, root)).isDirectory(), `${root} is missing`);
  }
});
