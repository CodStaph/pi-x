import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Script, createContext } from "node:vm";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { reduceClientEvent, INITIAL_CLIENT_STATE } = await jiti.import("../lib/session/client-state.ts");

const source = ts.createSourceFile("useAgentSession.ts", await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const nodes = [];
function visit(node) { nodes.push(node); ts.forEachChild(node, visit); }
visit(source);

// The event handler's cases for one run that fails, waits and retries.
const cases = ["agent_end", "auto_retry_start", "agent_start", "auto_retry_end"].map((type) => {
  const clause = nodes.find((node) => ts.isCaseClause(node) && node.expression.getText(source) === `"${type}"`);
  assert.ok(clause, `missing case ${type}`);
  return clause.getText(source);
});
const handler = new Script(ts.transpileModule(`((event) => { switch (event.type) { ${cases.join("\n")} } })`, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText);

function setup() {
  const banner = { current: null };
  const clientStateRef = { current: INITIAL_CLIENT_STATE };
  const context = createContext({
    agentRunningRef: { current: true }, sdkAgentActiveRef: { current: true }, sessionIdRef: { current: null },
    // The fork's agent_end case captures these to keep a slow refresh from
    // resurrecting an older session's state (upstream's case has no such guards).
    sessionGenerationRef: { current: 0 }, promptRunIdRef: { current: 0 },
    clientStateRef,
    reduceClientEvent,
    setRetryInfo: (value) => { banner.current = value; },
    cancelEventStreamGrace() {}, setAgentRunning() {}, setAgentPhase() {}, dispatch() {},
  });
  // The hook's applyClientState helper (stage REQ-02 step 2) mirrors the
  // reducer slice onto the setStates; the banner test only tracks retryInfo.
  context.applyClientState = (next) => {
    clientStateRef.current = next;
    context.setRetryInfo(next.retryInfo);
  };
  return { handle: handler.runInContext(context), banner };
}

test("the retry banner shows while a retry waits and goes once the retried run starts", () => {
  const { handle, banner } = setup();
  handle({ type: "agent_end", willRetry: true });
  handle({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "overloaded" });
  assert.deepEqual({ ...banner.current }, { attempt: 1, maxAttempts: 3, errorMessage: "overloaded" });
  // pi emits the successful auto_retry_end only after the retry's first complete reply.
  handle({ type: "agent_start" });
  assert.equal(banner.current, null);
  handle({ type: "auto_retry_end", success: true, attempt: 1 });
  assert.equal(banner.current, null);
});
