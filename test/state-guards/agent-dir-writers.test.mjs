import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Repository-level guard (docs/architecture-remediation-plan.zh-CN.md REQ-05,
 * AC-05a): every write into `~/.pi/agent/**` is either registered in the writer
 * inventory below or goes through one of ADR 0008's three sanctioned classes.
 *
 * ADR 0008 ("One pi-web process owns an agent directory") admits a second
 * pi-web process against the same agent dir, so shared-file writes must never
 * leave a file half-written and must be documented:
 *
 *   class 1  locked read-modify-write  (proper-lockfile)  settings/auth/mcp
 *   class 2  atomic replace, LWW      temp+rename 0600    models/agents/desktop
 *   class 3  append only              one line per record   sessions/runs
 *
 * The scan below finds *self-identifying* writers: files that reference the
 * agent directory (through the `lib/agent-dir.ts` facade) and touch a raw write
 * primitive. Files whose agent-dir linkage is threaded through parameters
 * (mcp-config-file.ts) are invisible to the scan and live in the inventory by
 * hand — the inventory is the documented complete list, the scan is the
 * escape detector for the next writer that forgets to register.
 *
 * The negative case this catches: a new route writes `getAgentDir()/foo.json`
 * with a bare `writeFileSync`, the merge/review reads clean, and a concurrent
 * process's update is lost or the file is left half-written.
 */

const WRITE_ROOTS = ["lib", "app"];

/** Raw fs write primitives. Anything else (mkdir, readFile, stat) is not a
 *  content write; writePrivateFileAtomicSync is the sanctioned class-2 helper
 *  and is recognised separately below. */
const RAW_WRITE_RE = /writeFileSync|writeFile\(|appendFileSync|appendFile\(|renameSync|rename\(|rmSync|unlinkSync/;

/** The agent-dir facade (REQ-03): the one import that names the directory. */
const AGENT_DIR_RE = /getAgentDir|CONFIG_DIR_NAME|\.\/agent-dir|\.\.\/agent-dir/;

/** Sanctioned class-1/2 mechanisms: a file whose writes go through these is
 *  compliant by construction, no inventory entry needed. */
const SANCTIONED_RE = /writePrivateFileAtomicSync|proper-lockfile|lockfile/;

function sourceFiles(directory) {
  const absolute = join(repoRoot, directory);
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relativePath = join(directory, entry.name).split(sep).join("/");
    if (entry.isDirectory()) {
      if (["node_modules", ".next", "demo"].includes(entry.name)) return [];
      return sourceFiles(relativePath);
    }
    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [relativePath] : [];
  });
}

function readSource(relativePath) {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

/** Self-identifying writer candidates: agent-dir reference + raw write. */
function scanWriterCandidates() {
  return WRITE_ROOTS.flatMap(sourceFiles).filter((file) => {
    if (file.includes(".test.")) return false;
    const source = readSource(file);
    return AGENT_DIR_RE.test(source) && RAW_WRITE_RE.test(source);
  });
}

/**
 * The writer inventory: the documented complete list of modules that write
 * into the agent directory, each with its ADR 0008 class. Files here that also
 * match SANCTIONED_RE are double-covered (their helper usage is checked by the
 * compliance test anyway).
 */
const WRITER_INVENTORY = [
  {
    file: "lib/global-settings-file.ts",
    class: "locked",
    target: "settings.json",
    reason: "class 1: proper-lockfile around the whole update (the reference implementation).",
  },
  {
    file: "lib/provider-credential-store.ts",
    class: "locked",
    target: "auth.json",
    reason: "class 1: proper-lockfile, same lock pi's own auth storage uses.",
  },
  {
    file: "lib/mcp-config-file.ts",
    class: "locked",
    target: "mcp.json",
    reason: "class 1: proper-lockfile; agent-dir linkage is threaded via parameter, so the scan cannot see it — registered by hand.",
  },
  {
    file: "lib/models-config-store.ts",
    class: "atomic",
    target: "models.json",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/subagent-settings.ts",
    class: "atomic",
    target: "agents/settings.json",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/subagents.ts",
    class: "atomic",
    target: "agents/*.md",
    reason: "class 2: writePrivateFileAtomicSync; agent- and project-scoped profiles.",
  },
  {
    file: "lib/cost-currency-settings.ts",
    class: "atomic",
    target: "desktop/cost-currency.json",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/artifact-settings.ts",
    class: "atomic",
    target: "pi-web/settings.json",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/localized-output.ts",
    class: "atomic",
    target: "APPEND_SYSTEM.md",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/context-retrieval/retrieval-settings.ts",
    class: "atomic",
    target: "desktop/context-retrieval.json",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/web-push.ts",
    class: "atomic",
    target: "desktop/web-push.json",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/session-list-scanner.ts",
    class: "atomic",
    target: "scan index under the agent dir",
    reason: "class 2: writePrivateFileAtomicSync for the persisted index.",
  },
  {
    file: "lib/migrations/index.ts",
    class: "atomic",
    target: "migration ledger",
    reason: "class 2: writePrivateFileAtomicSync.",
  },
  {
    file: "lib/scheduled-tasks/store.ts",
    class: "atomic+append",
    target: "scheduled-tasks.json + runs/*.jsonl",
    reason: "class 2 for the task file (writePrivateFileAtomicSync), class 3 for the run log (appendFileSync).",
  },
  {
    file: "lib/session/wrapper.ts",
    class: "append",
    target: "sessions/**/*.jsonl",
    reason: "class 3: exclusive-create (flag \"wx\") for bash-only sessions; the SDK appends the rest. Never rewrites an existing session file.",
  },
  {
    file: "app/api/skills/route.ts",
    class: "surgical",
    target: "SKILL.md (agent or project skills dir)",
    reason: "single-key frontmatter edit (disable-model-invocation); documented in AGENTS.md — a whole-file rewrite would destroy user formatting, and the target is often a project file this route owns outright.",
  },
  {
    file: "app/api/custom-css/route.ts",
    class: "create-once",
    target: "desktop/custom.css",
    reason: "writes the starter file only when it does not exist yet; the update path goes through the settings store.",
  },
  {
    file: "app/api/updates/route.ts",
    class: "atomic-inline",
    target: "desktop update state",
    reason: "temp+rename 0600 like class 2, implemented inline rather than through the shared helper — migrate to writePrivateFileAtomicSync when touched.",
  },
];

test("every self-identifying writer is registered or sanctioned", () => {
  const inventoryFiles = new Set(WRITER_INVENTORY.map((entry) => entry.file));
  const offenders = scanWriterCandidates().filter(
    (file) => !inventoryFiles.has(file) && !SANCTIONED_RE.test(readSource(file)),
  );
  assert.deepEqual(
    offenders,
    [],
    `unregistered agent-dir write point(s):\n${offenders
      .map((file) => `  ${file}`)
      .join("\n")}\n\nEither route the write through writePrivateFileAtomicSync\n(atomic) or proper-lockfile (locked RMW), or add the file to WRITER_INVENTORY\nabove with its ADR 0008 class and why it does not fit classes 1-3.`,
  );
});

test("every inventory entry still writes", () => {
  // The inventory rots silently otherwise: an entry whose file stopped
  // writing (through any mechanism) keeps telling the next reader a write
  // path exists that does not. Agent-dir linkage is not checked here:
  // mcp-config-file threads it through parameters by design.
  const stale = WRITER_INVENTORY.filter((entry) => {
    const source = readSource(entry.file);
    return !(RAW_WRITE_RE.test(source) || SANCTIONED_RE.test(source));
  });
  assert.deepEqual(stale, [], `stale inventory entry(s): ${stale.map((e) => e.file).join(", ")}`);
});

test("the scan sees the writers it claims to scan", () => {
  // Guards the guard: an empty candidate list would make the compliance test
  // pass vacuously. The known self-identifying writers number in the ones.
  const candidates = scanWriterCandidates();
  assert.ok(
    candidates.length >= 8,
    `writer scan found only ${candidates.length} candidates — the scan is probably broken`,
  );
  for (const file of candidates) {
    assert.ok(
      WRITER_INVENTORY.some((entry) => entry.file === file) || SANCTIONED_RE.test(readSource(file)),
      `${file} appeared in the scan but is neither registered nor sanctioned`,
    );
  }
});
