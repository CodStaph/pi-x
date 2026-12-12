// AC-02a: reducer table-driven tests (idle→prompt→agent_end, retry busy, Stop→idle).
import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { INITIAL_CLIENT_STATE, reduceClientEvent } = await jiti.import("./client-state.ts");

const event = (type, extra = {}) => ({ type, ...extra });

test("idle goes busy on agent_start and settles back on agent_end", () => {
  const busy = reduceClientEvent(INITIAL_CLIENT_STATE, event("agent_start"));
  assert.equal(busy.agentRunning, true);
  assert.equal(busy.sdkAgentActive, true);
  assert.deepEqual(busy.agentPhase, { kind: "waiting_model" });

  // A second agent_end before any run started is a no-op.
  assert.deepEqual(reduceClientEvent(INITIAL_CLIENT_STATE, event("agent_end")), INITIAL_CLIENT_STATE);

  const settled = reduceClientEvent(busy, event("agent_end"));
  assert.equal(settled.agentRunning, true); // the stream stays open until settled
  assert.equal(settled.agentPhase, null);
  assert.equal(settled.retryInfo, null);
});

test("a retry's backoff window keeps the run busy", () => {
  const busy = reduceClientEvent(INITIAL_CLIENT_STATE, event("agent_start"));
  const retrying = reduceClientEvent(busy, event("auto_retry_start", { attempt: 1, maxAttempts: 3, errorMessage: "rate limited" }));
  assert.deepEqual(retrying.retryInfo, { attempt: 1, maxAttempts: 3, errorMessage: "rate limited" });
  assert.equal(retrying.agentRunning, true, "backoff must not read as idle");

  const recovered = reduceClientEvent(retrying, event("auto_retry_end"));
  assert.equal(recovered.retryInfo, null);
});

test("Stop settles the session immediately", () => {
  const busy = reduceClientEvent(
    reduceClientEvent(INITIAL_CLIENT_STATE, event("agent_start")),
    event("tool_execution_start", { toolCallId: "t1", toolName: "read" }),
  );
  assert.deepEqual(busy.agentPhase, { kind: "running_tools", tools: [{ id: "t1", name: "read" }] });

  const stopped = reduceClientEvent(busy, event("agent_settled"));
  assert.equal(stopped.sdkAgentActive, false);
  assert.equal(stopped.isCompacting, false);
});

test("streaming events clear the wait phase so a live reply shows", () => {
  const busy = reduceClientEvent(INITIAL_CLIENT_STATE, event("agent_start"));
  const streaming = reduceClientEvent(busy, event("message_update"));
  assert.equal(streaming.agentPhase, null);
  const done = reduceClientEvent(streaming, event("message_end"));
  assert.deepEqual(done.agentPhase, { kind: "waiting_model" });
});

test("compaction drives its own slice and the retry countdown", () => {
  const compacting = reduceClientEvent(INITIAL_CLIENT_STATE, event("compaction_start"));
  assert.equal(compacting.isCompacting, true);

  const scheduled = reduceClientEvent(compacting, event("summarization_retry_scheduled", { attempt: 1, maxAttempts: 2 }));
  assert.deepEqual(scheduled.summarizationRetry, { attempt: 1, maxAttempts: 2 });

  const finished = reduceClientEvent(scheduled, event("summarization_retry_finished"));
  assert.equal(finished.summarizationRetry, null);
});

test("unhandled-payload events are no-ops and never mutate the input", () => {
  const snapshot = structuredClone(INITIAL_CLIENT_STATE);
  const result = reduceClientEvent(INITIAL_CLIENT_STATE, event("prompt_error", { errorMessage: "boom" }));
  assert.deepEqual(result, INITIAL_CLIENT_STATE);
  assert.deepEqual(INITIAL_CLIENT_STATE, snapshot, "the reducer must be pure");
});

test("tool results track their call ids", () => {
  const withResult = reduceClientEvent(INITIAL_CLIENT_STATE, event("tool_execution_start", { toolCallId: "t1", toolName: "bash" }));
  const ended = reduceClientEvent(withResult, event("tool_execution_end", { toolCallId: "t1" }));
  assert.deepEqual(ended.agentPhase, { kind: "waiting_model" });
});
