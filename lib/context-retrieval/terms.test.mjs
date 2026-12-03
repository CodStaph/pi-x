import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./terms.ts");
}

test("stemTerm reduces inflections without eating short words", async () => {
  const { stemTerm } = await loadSubject();
  assert.equal(stemTerm("refreshing"), "refresh");
  assert.equal(stemTerm("refresh"), "refresh");
  assert.equal(stemTerm("scheduled"), "schedul");
  assert.equal(stemTerm("scheduler"), "schedul");
  assert.equal(stemTerm("sessions"), "session");
  assert.equal(stemTerm("mentions"), "mention");
  // Short words stay intact: stemming "api" or "id" would match everything.
  assert.equal(stemTerm("api"), "api");
  assert.equal(stemTerm("id"), "id");
  assert.equal(stemTerm("uses"), "uses");
});

test("identifierWords splits names into the words a user would type", async () => {
  const { identifierWords } = await loadSubject();
  assert.deepEqual(identifierWords("useAgentSession"), ["use", "agent", "session"]);
  assert.deepEqual(identifierWords("mcp-config-file"), ["mcp", "config", "file"]);
  assert.deepEqual(identifierWords("HTTPServer"), ["http", "server"]);
  assert.deepEqual(identifierWords("app_theme"), ["app", "theme"]);
  assert.deepEqual(identifierWords("会话记录"), ["会话记录"]);
});

test("tokenizeTermText keeps CJK runs whole", async () => {
  const { tokenizeTermText } = await loadSubject();
  assert.deepEqual(tokenizeTermText("The SSE reconnect, on page refresh."), [
    "the", "sse", "reconnect", "on", "page", "refresh",
  ]);
  assert.deepEqual(tokenizeTermText("为什么新的会话"), ["为什么新的会话"]);
});

test("termMatches bridges the words a prompt and a heading actually use", async () => {
  const { termMatches } = await loadSubject();
  assert.equal(termMatches("refreshing", "refresh"), true);
  assert.equal(termMatches("scheduled", "scheduler"), true);
  assert.equal(termMatches("session", "sessions"), true);
  assert.equal(termMatches("manager", "manage"), true);
  assert.equal(termMatches("window", "windows"), true);
  // Unrelated short words must not collapse into each other.
  assert.equal(termMatches("run", "route"), false);
  assert.equal(termMatches("api", "app"), false);
});

test("anyTermMatches and stemSet", async () => {
  const { anyTermMatches, stemSet } = await loadSubject();
  const stems = stemSet(["sessions", "readers"]);
  assert.equal(stems.has("session"), true);
  assert.equal(anyTermMatches("session", ["sidebar", "sessions"]), true);
  assert.equal(anyTermMatches("worktree", ["sidebar", "sessions"]), false);
});
