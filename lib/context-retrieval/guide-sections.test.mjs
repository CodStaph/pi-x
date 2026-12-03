import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./guide-sections.ts");
}

const GUIDE = [
  "# Sessions",
  "",
  "Preamble about the session list.",
  "",
  "## AgentSession lifecycle (`lib/rpc-manager.ts`)",
  "",
  "One wrapper per session id; see `lib/rpc-manager.ts` and `lib/session-reader.ts`.",
  "",
  "## Running state polling",
  "",
  "The sidebar subscribes to `/api/agent/running/events`; `hooks/useAgentSession.ts` reconciles.",
  "",
  "### Nested detail",
  "",
  "`lib/session-liveness.ts` decides liveness.",
].join("\n");

test("splitGuideSections keeps headings with their bodies", async () => {
  const { splitGuideSections } = await loadSubject();
  const sections = splitGuideSections("docs/agents/sessions.md", GUIDE);
  assert.equal(sections[0].heading, "Sessions");
  assert.ok(sections[0].body.includes("Preamble"));
  const lifecycle = sections.find((section) => section.heading.startsWith("AgentSession lifecycle"));
  assert.ok(lifecycle);
  assert.ok(lifecycle.body.includes("One wrapper per session id"));
  assert.equal(lifecycle.line, 5);
  const nested = sections.find((section) => section.heading === "Nested detail");
  assert.ok(nested?.body.includes("session-liveness"));
});

test("splitGuideSections normalises CRLF", async () => {
  const { splitGuideSections } = await loadSubject();
  const sections = splitGuideSections("g.md", "# A\r\n## B\r\nbody\r\n");
  assert.deepEqual(sections.map((section) => section.heading), ["A", "B"]);
});

test("scoreGuideSections prefers the heading that matches the request", async () => {
  const { splitGuideSections, scoreGuideSections } = await loadSubject();
  const sections = splitGuideSections("docs/agents/sessions.md", GUIDE);
  const running = scoreGuideSections(sections, ["running", "sidebar", "state"]);
  assert.equal(running[0].heading, "Running state polling");

  const lifecycle = scoreGuideSections(sections, ["lifecycle", "wrapper"]);
  assert.equal(lifecycle[0].heading, "AgentSession lifecycle (`lib/rpc-manager.ts`)");
});

test("scoreGuideSections matches inflected words", async () => {
  const { splitGuideSections, scoreGuideSections } = await loadSubject();
  const sections = splitGuideSections("g.md", "# Page refresh\n\n## Other\n\nnothing here\n");
  const scored = scoreGuideSections(sections, ["refreshing"]);
  assert.equal(scored[0].heading, "Page refresh");
});

test("scoreGuideSections weights rare terms above ubiquitous ones", async () => {
  const { splitGuideSections, scoreGuideSections } = await loadSubject();
  const sections = splitGuideSections(
    "g.md",
    [
      "# Notes",
      "",
      "## Ubiquitous",
      "",
      "session session session",
      "",
      "## Rare",
      "",
      "session liveness",
      "",
      "## Other",
      "",
      "nothing relevant here",
    ].join("\n"),
  );
  // Both bodies say "session"; only one says "liveness".
  const scored = scoreGuideSections(sections, ["session", "liveness"]);
  assert.equal(scored[0].heading, "Rare");
});

test("scoreGuideSections length normalisation keeps a focused doc ahead of a long one", async () => {
  const { splitGuideSections, scoreGuideSections } = await loadSubject();
  const focused = splitGuideSections("focused.md", "# Notes\n\nsession rendering and the details of it\n");
  const sprawling = splitGuideSections(
    "long.md",
    `# Notes\n\nsession rendering details ${Array.from({ length: 400 }, () => "unrelated filler text").join(" ")}\n`,
  );
  const other = splitGuideSections("other.md", "# Notes\n\nunrelated text about something else\n");
  const sections = [...focused, ...sprawling, ...other];
  // Both sections match the same three terms, so only the length normalisation
  // separates them: without it the sprawling one ties and wins on order.
  const normalized = scoreGuideSections(sections, ["session", "rendering", "details"], new Map(), { lengthNormalize: true });
  assert.equal(normalized[0].guide, "focused.md", "normalised coverage favours the focused one");
});

test("scoreGuideSections returns nothing without matching terms", async () => {
  const { splitGuideSections, scoreGuideSections } = await loadSubject();
  const sections = splitGuideSections("g.md", GUIDE);
  assert.deepEqual(scoreGuideSections(sections, []), []);
  assert.deepEqual(scoreGuideSections(sections, ["kubernetes"]), []);
});

test("expandGuideReference resolves exact paths, prefix globs and directory globs", async () => {
  const { expandGuideReference } = await loadSubject();
  const files = [
    "app/api/mcp/route.ts",
    "app/api/mcp/sign-in/[flowId]/route.ts",
    "lib/mcp-config-file.ts",
    "lib/mcp-config-file.test.mjs",
    "lib/mcp-sign-in.ts",
    "lib/rpc-manager.ts",
  ];
  const byLower = new Map(files.map((file) => [file.toLowerCase(), file]));
  assert.deepEqual(expandGuideReference("lib/rpc-manager.ts", files, byLower), ["lib/rpc-manager.ts"]);
  assert.deepEqual(
    expandGuideReference("lib/mcp-config-file*", files, byLower).sort(),
    ["lib/mcp-config-file.test.mjs", "lib/mcp-config-file.ts"],
  );
  assert.deepEqual(
    expandGuideReference("app/api/mcp/**", files, byLower),
    ["app/api/mcp/route.ts", "app/api/mcp/sign-in/[flowId]/route.ts"],
  );
});

test("expandGuideReference refuses what it cannot verify", async () => {
  const { expandGuideReference } = await loadSubject();
  const files = ["lib/rpc-manager.ts"];
  const byLower = new Map(files.map((file) => [file.toLowerCase(), file]));
  for (const reference of [
    "../outside.ts",
    "/etc/passwd",
    "~/.ssh/id_rsa",
    "lib/does-not-exist.ts",
    "readRetrievalFile",
    "",
  ]) {
    assert.deepEqual(expandGuideReference(reference, files, byLower), [], reference);
  }
});

test("expandGuideReference caps expanded directory globs", async () => {
  const { expandGuideReference } = await loadSubject();
  const files = Array.from({ length: 20 }, (_, index) => `lib/area/file${index}.ts`);
  const byLower = new Map(files.map((file) => [file.toLowerCase(), file]));
  assert.equal(expandGuideReference("lib/area/**", files, byLower, 5).length, 5);
});

test("a short word in a heading cannot match a long term as a substring", async () => {
  const { splitGuideSections, scoreGuideSections } = await loadSubject();
  const sections = splitGuideSections(
    "g.md",
    [
      "# Notes",
      "",
      "## pi's summary",
      "",
      "unrelated",
      "",
      "## Widgit host",
      "",
      "the widgit host lives here",
      "",
      "## Other",
      "",
      "nothing",
    ].join("\n"),
  );
  // "pi's" tokenises to "s"; without a length guard, "sessions" would match it.
  const scored = scoreGuideSections(sections, ["sessions", "widgit"]);
  assert.equal(scored[0].heading, "Widgit host");
});
