// End-to-end behavioral coverage for the RPC session startup orchestration
// (REQ-08): these drive the real startRpcSession — services, model scope
// resolution, session creation, wrapper construction, registry registration —
// against a temp agent dir whose models.json registers a local provider, so
// no SDK factory is intercepted in-process. What used to be source-matching
// sentinels in rpc-manager.test.mjs ("startup preloads providers before
// restoring models", "resolves and passes the enabled model scope", "treats
// only sessions with messages as continuing", "opens an existing file only
// once and trusts its cwd", "only normal sessions load the built-ins",
// "restore persisted tool selections before loading resources") is asserted
// here through observable state instead. The subagent spawn (R2.20) rides
// the same fixture: the real controller writes the child file before and
// after the model turn, so its writes are observable without a working
// provider.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

// createAgentSessionServices builds its ModelRuntime from the agent dir
// (getAgentDir honors PI_CODING_AGENT_DIR), so one temp dir supplies the
// provider catalog, the credentials a saved model needs to restore, and the
// default model an out-of-scope request falls back to.
const agentDir = await mkdtemp(join(tmpdir(), "pi-web-startup-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";

const PROVIDER = "faux-test";
const OTHER_PROVIDER = "saved-test";
const MODEL = "faux-model";
const SAVED_MODEL = "saved-model";
const FALLBACK_MODEL = "fallback-model";

await writeFile(
  join(agentDir, "models.json"),
  JSON.stringify({
    providers: {
      [PROVIDER]: {
        name: "Faux Test",
        baseUrl: "http://127.0.0.1:1",
        api: "openai-completions",
        models: [
          {
            id: MODEL,
            name: "Faux Model",
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 2048,
          },
          {
            id: FALLBACK_MODEL,
            name: "Fallback Model",
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 2048,
          },
        ],
      },
      [OTHER_PROVIDER]: {
        name: "Saved Test",
        baseUrl: "http://127.0.0.1:1",
        api: "openai-completions",
        models: [
          {
            id: SAVED_MODEL,
            name: "Saved Model",
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 2048,
          },
        ],
      },
    },
  }),
  "utf8",
);
await writeFile(
  join(agentDir, "auth.json"),
  JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test" }, [OTHER_PROVIDER]: { type: "api_key", key: "test" } }),
  "utf8",
);
await writeFile(
  join(agentDir, "settings.json"),
  JSON.stringify({ defaultProvider: PROVIDER, defaultModel: FALLBACK_MODEL }),
  "utf8",
);

const cwd = await mkdtemp(join(tmpdir(), "pi-web-startup-cwd-"));

const { startRpcSession } = await jiti.import("./session/start");
const { getRegistry } = await jiti.import("./session/registry");
const { AgentSessionWrapper } = await jiti.import("./session/wrapper");
const { createSubagentController } = await jiti.import("./subagent-runtime");
const { appendSessionToolSelection, readSessionToolSelection } = await jiti.import("./session-tool-selection");
const { invalidateSessionListCache, resolveSessionPath } = await jiti.import("./session-reader");
const { toSessionEntries } = await jiti.import("./pi/entries");

/** A real session file in `cwd`, with the given entries appended. */
async function newSessionFile(entries = []) {
  const manager = SessionManager.create(cwd, undefined);
  for (const entry of entries) {
    if (entry === "message") manager.appendMessage({ role: "user", content: "startup probe", timestamp: Date.now() });
    if (entry === "saved-model") manager.appendModelChange(OTHER_PROVIDER, SAVED_MODEL);
  }
  return { manager, file: manager.getSessionFile(), id: manager.getSessionId() };
}

async function startSession(id, file, options) {
  const { session } = await startRpcSession(id, file, undefined, options);
  return session;
}

async function modelOf(session) {
  const state = await session.send({ type: "get_state" });
  return state.model;
}

async function activeToolNames(session) {
  const tools = await session.send({ type: "get_tools" });
  return tools.filter((tool) => tool.active).map((tool) => tool.name).sort();
}

test("startup resolves the model scope before creating the session and passes the selected model at construction", async (t) => {
  // Positive: a requested model inside the scope is the session's model.
  const inScope = await newSessionFile();
  const session = await startSession(inScope.id, inScope.file, {
    initialModel: { provider: PROVIDER, modelId: MODEL },
  });
  t.after(() => session.destroy());
  assert.deepEqual(await modelOf(session), { id: MODEL, provider: PROVIDER });

  // Negative: a requested model outside the scope is refused rather than
  // silently applied.
  const outOfScope = await newSessionFile();
  await assert.rejects(
    startSession(outOfScope.id, outOfScope.file, {
      initialModel: { provider: PROVIDER, modelId: "no-such-model" },
    }),
    /not available in the enabled scope/,
  );

  // With the fallback flag the request yields to the configured default.
  const fallback = await startSession(outOfScope.id, outOfScope.file, {
    initialModel: { provider: PROVIDER, modelId: "no-such-model" },
    allowInitialModelFallback: true,
  });
  t.after(() => fallback.destroy());
  assert.deepEqual(await modelOf(fallback), { id: FALLBACK_MODEL, provider: PROVIDER });
});

test("an existing session restores its saved model only when it has conversation messages", async (t) => {
  // Positive: a session with messages keeps the model its transcript chose,
  // even when the request names another one.
  const withMessages = await newSessionFile(["saved-model", "message"]);
  const kept = await startSession(withMessages.id, withMessages.file, {
    initialModel: { provider: PROVIDER, modelId: MODEL },
  });
  t.after(() => kept.destroy());
  assert.deepEqual(await modelOf(kept), { id: SAVED_MODEL, provider: OTHER_PROVIDER });

  // Negative: a file with a saved model but no user message is a fresh
  // continuation — the requested model applies.
  const settingsOnly = await newSessionFile(["saved-model"]);
  const fresh = await startSession(settingsOnly.id, settingsOnly.file, {
    initialModel: { provider: PROVIDER, modelId: MODEL },
  });
  t.after(() => fresh.destroy());
  assert.deepEqual(await modelOf(fresh), { id: MODEL, provider: PROVIDER });
});

test("startup trusts the session file's cwd and reuses one wrapper per session id", async (t) => {
  const otherCwd = await mkdtemp(join(tmpdir(), "pi-web-startup-cwd-other-"));
  t.after(() => rm(otherCwd, { recursive: true, force: true }));
  const file = await newSessionFile(["message"]);

  // The cwd argument is not consulted when a file is opened.
  const session = await startSession(file.id, file.file, { cwd: otherCwd });
  t.after(() => session.destroy());
  assert.equal(session.cwd, cwd, "the file's cwd wins over the argument");

  // A second start for the same id returns the same wrapper (the file is
  // opened once; the registry owns it from then on).
  const again = await startSession(file.id, file.file, {});
  assert.equal(again, session);
});

test("normal sessions load the built-in extensions; chat-only and subagent sessions do not", async (t) => {
  // Positive: codemode, tool-search and the subagent extension register for
  // a normal session (declared to the model, inactive until named).
  const normal = await newSessionFile(["message"]);
  const session = await startSession(normal.id, normal.file, {});
  t.after(() => session.destroy());
  const declared = (await session.send({ type: "get_tools" })).map((tool) => tool.name);
  assert.ok(declared.includes("codemode"), "codemode is loaded");
  assert.ok(declared.includes("tool_search"), "tool-search is loaded");

  // Chat-only loads no tools at all.
  const chatOnly = await newSessionFile(["message"]);
  const chat = await startSession(chatOnly.id, chatOnly.file, { toolNames: [] });
  t.after(() => chat.destroy());
  assert.deepEqual(await activeToolNames(chat), []);

  // A subagent session's tool scope is its persisted resourceSnapshot.
  const subagentFile = await newSessionFile(["message"]);
  subagentFile.manager.appendCustomEntry("pi-web:subagent", {
    version: 1,
    parentSessionId: subagentFile.id,
    parentSessionPath: subagentFile.file,
    parentToolCallId: "tool-call",
    profile: "general-purpose",
    description: "d",
    task: "t",
    runInBackground: false,
    resourceSnapshot: {
      version: 1,
      appendSystemPrompt: ["extra section"],
      tools: ["read"],
      loadSkills: false,
      loadExtensions: false,
    },
  });
  const subagent = await startSession(subagentFile.id, subagentFile.file, {});
  t.after(() => subagent.destroy());
  assert.deepEqual(await activeToolNames(subagent), ["read"],
    "the snapshot's tools are the active set");
  const subagentDeclared = (await subagent.send({ type: "get_tools" })).map((tool) => tool.name);
  assert.ok(
    !subagentDeclared.some((name) => ["codemode", "tool_search"].includes(name)),
    "the built-in extensions do not load for a subagent session",
  );
});

test("a persisted tool selection narrows the session; a requested one is written back to the file", async (t) => {
  // Positive: the selection persisted in the file is honored with no
  // toolNames passed.
  const persisted = await newSessionFile(["message"]);
  appendSessionToolSelection(persisted.manager, ["read", "grep"]);
  const session = await startSession(persisted.id, persisted.file, {});
  t.after(() => session.destroy());
  assert.deepEqual(await activeToolNames(session), ["grep", "read"]);

  // A requested selection round-trips through the file.
  const requested = await newSessionFile(["message"]);
  const writing = await startSession(requested.id, requested.file, { toolNames: ["read"] });
  t.after(() => writing.destroy());
  assert.deepEqual(await activeToolNames(writing), ["read"]);
  const reopened = SessionManager.open(requested.file, undefined);
  assert.deepEqual(
    readSessionToolSelection(toSessionEntries(reopened.getEntries())),
    ["read"],
    "the requested selection is persisted for later startups",
  );
});

test("a subagent spawn writes the parent link, the resource snapshot and the result entry to the child file", async (t) => {
  // The spawn's file writes used to be source checks ("appendCustomEntry(
  // SUBAGENT_META_TYPE/RESULT" in rpc-manager.test.mjs). The child session
  // is created and registered through the real path, so the writes are
  // observable: the model turn itself fails against the unreachable provider,
  // but the meta entry precedes it and the result entry follows it in the
  // finally block.
  const parentFile = await newSessionFile(["message"]);
  const { session: parent } = await startRpcSession(parentFile.id, parentFile.file, undefined, {
    initialModel: { provider: PROVIDER, modelId: MODEL },
  });
  t.after(() => parent.destroy());

  const controller = createSubagentController({
    getSession: (sessionId) => getRegistry().get(sessionId),
    registerSession: (inner, options) => {
      const wrapper = new AgentSessionWrapper(inner, {
        startSession: startRpcSession,
        ...(options?.exactSystemPrompt !== undefined ? { exactSystemPrompt: () => options.exactSystemPrompt } : {}),
        chatOnly: options?.chatOnly,
        suppressCompletionNotifications: true,
      });
      getRegistry().set(wrapper.sessionId, wrapper);
    },
    reopenSession: async (sessionId, sessionFile) => (await startRpcSession(sessionId, sessionFile, undefined)).session,
    resolveSessionPath,
    invalidateSessionList: invalidateSessionListCache,
    isBuiltInSubagentsEnabled: () => true,
  });

  const execution = await controller.extensionRuntime.start({
    parentContext: { sessionManager: parent.inner.sessionManager },
    parentToolCallId: "tool-call",
    profile: "general-purpose",
    description: "Probe the spawn writes",
    task: "Summarize this repository",
  });
  t.after(() => getRegistry().get(execution.run.sessionId)?.destroy());

  const run = await execution.completion;
  const entries = (await readFile(run.sessionPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

  // The child file is a child of the parent's file.
  assert.equal(entries[0].parentSession, parentFile.file, "the child links its parent");
  // The resource snapshot the startup of a resumed subagent reads back.
  const meta = entries.find((entry) => entry.type === "custom" && entry.customType === "pi-web:subagent");
  assert.ok(meta, "the meta entry is written before the model turn");
  assert.deepEqual(meta.data.resourceSnapshot, {
    version: 1,
    appendSystemPrompt: ["Work autonomously on the delegated task. Keep the final answer concise and include important files, decisions, and remaining risks."],
    tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    loadSkills: false,
    loadExtensions: false,
  });
  // The result entry is written once the run settles, whatever the outcome.
  const result = entries.find((entry) => entry.type === "custom" && entry.customType === "pi-web:subagent-result");
  assert.ok(result, "the result entry follows the run");
  assert.equal(result.data.version, 1);
  assert.ok(["completed", "failed", "aborted"].includes(result.data.status),
    `the run settles into a terminal status (saw ${result.data.status})`);
  // The spawned session is registered, so a later get_subagent_result finds it.
  assert.ok(getRegistry().get(run.sessionId), "the child wrapper is registered");
});
