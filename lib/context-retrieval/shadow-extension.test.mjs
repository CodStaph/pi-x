import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./shadow-extension.ts");
}

/** Run the extension's before_agent_start handler once. */
function fire(extension, event) {
  const seen = [];
  const pi = { on: (name, handler) => { if (name === "before_agent_start") seen.push(handler); } };
  extension.factory(pi);
  return seen[0](event);
}

const userEvent = { type: "before_agent_start", messageType: "user", prompt: "Where is the draft stored?", systemPrompt: "", systemPromptOptions: { sections: {} } };

test("the shadow pass is off by default and injects nothing", async () => {
  const { createRetrievalShadowExtension } = await loadSubject();
  const runs = [];
  const extension = createRetrievalShadowExtension({
    cwd: "/tmp/repo",
    readSettings: () => ({ mode: "off" }),
    run: (options) => { runs.push(options); return Promise.resolve({}); },
  });
  const result = fire(extension, userEvent);
  assert.equal(result, undefined, "shadow mode never returns a prompt change");
  assert.equal(runs.length, 0, "nothing runs while the switch is off");
});

test("shadow mode retrieves without awaiting and still injects nothing", async () => {
  const { createRetrievalShadowExtension } = await loadSubject();
  const runs = [];
  const extension = createRetrievalShadowExtension({
    cwd: "/tmp/repo",
    readSettings: () => ({ mode: "shadow" }),
    run: (options) => new Promise(() => { runs.push(options); }),
  });
  const result = fire(extension, userEvent);
  assert.equal(result, undefined);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].cwd, "/tmp/repo");
  assert.equal(runs[0].prompt, "Where is the draft stored?");
});

test("a custom (extension-injected) run is not measured", async () => {
  const { createRetrievalShadowExtension } = await loadSubject();
  const runs = [];
  const extension = createRetrievalShadowExtension({
    cwd: "/tmp/repo",
    readSettings: () => ({ mode: "shadow" }),
    run: (options) => { runs.push(options); return Promise.resolve({}); },
  });
  fire(extension, { ...userEvent, messageType: "custom", prompt: "" });
  assert.equal(runs.length, 0);
});

test("a failing settings read cannot fail the turn", async () => {
  const { createRetrievalShadowExtension } = await loadSubject();
  const extension = createRetrievalShadowExtension({
    cwd: "/tmp/repo",
    readSettings: () => { throw new Error("corrupt settings"); },
    run: () => Promise.resolve({}),
  });
  assert.equal(fire(extension, userEvent), undefined);
});
