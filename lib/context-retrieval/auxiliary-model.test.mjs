import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./auxiliary-model.ts");
}

function candidate(id, relativePath, reasons = "path-keyword") {
  return { id, path: relativePath, reasons };
}

test("the model's order is parsed only against the ids it was given", async () => {
  const { parseAuxiliaryOrder } = await loadSubject();
  const allowed = ["c1", "c2", "c3"];
  assert.deepEqual(parseAuxiliaryOrder('{"order":["c2","c1"]}', allowed), { ids: ["c2", "c1"] });
  assert.deepEqual(parseAuxiliaryOrder('["c3"]', allowed), { ids: ["c3"] });
  assert.deepEqual(parseAuxiliaryOrder('{"order":["c2","c2","c9",42]}', allowed), { ids: ["c2"] });
});

test("a wrong or empty answer is refused instead of emptying the list", async () => {
  const { parseAuxiliaryOrder } = await loadSubject();
  const allowed = ["c1", "c2"];
  assert.deepEqual(parseAuxiliaryOrder("not json", allowed), { error: "invalid-json" });
  assert.deepEqual(parseAuxiliaryOrder('{"items":[]}', allowed), { error: "invalid-order" });
  assert.deepEqual(parseAuxiliaryOrder('{"order":[]}', allowed), { error: "empty" });
  assert.deepEqual(parseAuxiliaryOrder('{"order":["c9"]}', allowed), { error: "empty" });
});

test("applying the order keeps unlisted candidates after the listed ones", async () => {
  const { orderByAuxiliary } = await loadSubject();
  const ranked = ["a.ts", "b.ts", "c.ts", "d.ts"].map((relativePath) => ({ relativePath }));
  const ids = new Map([["a.ts", "c1"], ["b.ts", "c2"], ["c.ts", "c3"], ["d.ts", "c4"]]);
  assert.deepEqual(
    orderByAuxiliary(ranked, ids, ["c3", "c1"]).map((entry) => entry.relativePath),
    ["c.ts", "a.ts", "b.ts", "d.ts"],
  );
  assert.deepEqual(
    orderByAuxiliary(ranked, ids, ["c9"]).map((entry) => entry.relativePath),
    ["a.ts", "b.ts", "c.ts", "d.ts"],
  );
});

test("a disabled or misconfigured provider never calls a model", async () => {
  const { createOpenAiRanker } = await loadSubject();
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  };
  try {
    const base = { endpoint: "http://127.0.0.1:11434/v1", model: "", timeoutMs: 500 };
    for (const config of [
      { ...base, provider: "none", allowRemote: false },
      { ...base, provider: "remote", allowRemote: false, endpoint: "https://models.example.com/v1" },
      { ...base, provider: "local", allowRemote: false, endpoint: "https://models.example.com/v1" },
    ]) {
      const ranker = createOpenAiRanker(config);
      const result = await ranker({ prompt: "x", candidates: [candidate("c1", "a.ts"), candidate("c2", "b.ts")], timeoutMs: 500 });
      assert.equal(result.ok, false);
      assert.equal(result.reason, "disabled", JSON.stringify(config));
    }
    assert.equal(calls, 0, "no request left the process");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a valid answer becomes an id order, and only paths leave the process", async () => {
  const { createOpenAiRanker } = await loadSubject();
  let body;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"order":["c2","c1"]}' } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const ranker = createOpenAiRanker({
      provider: "local",
      endpoint: "http://127.0.0.1:11434/v1",
      model: "tiny",
      timeoutMs: 800,
      allowRemote: false,
    });
    const result = await ranker({
      prompt: "where is the widgit host?",
      candidates: [candidate("c1", "lib/a.ts"), candidate("c2", "lib/b.ts", "guide-reference")],
      timeoutMs: 800,
    });
    assert.deepEqual(result.ids, ["c2", "c1"]);
    assert.equal(result.ok, true);
    const sent = JSON.stringify(body);
    assert.ok(sent.includes("lib/b.ts"));
    assert.ok(!sent.includes("export const"), sent);
    assert.equal(body.temperature, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an HTTP failure, a hang and a broken body degrade to no order", async () => {
  const { createOpenAiRanker } = await loadSubject();
  const config = {
    provider: "local",
    endpoint: "http://127.0.0.1:11434/v1",
    model: "",
    timeoutMs: 300,
    allowRemote: false,
  };
  const input = {
    prompt: "x",
    candidates: [candidate("c1", "a.ts"), candidate("c2", "b.ts")],
    timeoutMs: 300,
  };
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("nope", { status: 500 });
    assert.equal((await createOpenAiRanker(config)(input)).reason, "http");

    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [] }), { status: 200 });
    assert.equal((await createOpenAiRanker(config)(input)).reason, "invalid-json");

    globalThis.fetch = async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    };
    assert.equal((await createOpenAiRanker(config)(input)).reason, "timeout");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the system prompt tells the model it only ranks", async () => {
  const { auxiliarySystemPrompt } = await loadSubject();
  const prompt = auxiliarySystemPrompt();
  assert.match(prompt, /JSON only/);
  assert.match(prompt, /only ids from the candidate list/i);
  assert.match(prompt, /only rank/i);
});

test("the picker accepts one known id and refuses anything else", async () => {
  const { parsePick } = await loadSubject();
  const allowed = ["c1", "c2", "c3"];
  assert.equal(parsePick('{"best":"c2"}', allowed), "c2");
  assert.equal(parsePick('{"id":"c3"}', allowed), "c3");
  assert.equal(parsePick('"c1"', allowed), "c1");
  assert.equal(parsePick('{"order":["c3","c1"]}', allowed), "c3");
  assert.equal(parsePick("I would pick c2 here", allowed), "c2", "a chatty answer still yields the id");
  assert.equal(parsePick('{"best":"c9"}', allowed), null);
  assert.equal(parsePick('{"best":42}', allowed), null);
  assert.equal(parsePick("no idea", allowed), null);
  assert.equal(parsePick("", allowed), null);
});
