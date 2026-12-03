import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./retrieval-settings.ts");
}

function tempSettings(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-retrieval-settings-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "pi-web", "settings.json");
}

test("the defaults are off and model-free", async () => {
  const { readRetrievalSettings, DEFAULT_RETRIEVAL_SETTINGS } = await loadSubject();
  const settings = readRetrievalSettings(path.join(os.tmpdir(), "does-not-exist", "settings.json"));
  assert.deepEqual(settings, DEFAULT_RETRIEVAL_SETTINGS);
  assert.equal(settings.mode, "off");
  assert.equal(settings.auxiliary.provider, "none");
});

test("a malformed settings file cannot turn retrieval or a model on", async (t) => {
  const { readRetrievalSettings } = await loadSubject();
  const file = tempSettings(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const contents of ["{", "[]", JSON.stringify({ contextRetrieval: "on" }), JSON.stringify({ contextRetrieval: { mode: "yes" } })]) {
    fs.writeFileSync(file, contents);
    const settings = readRetrievalSettings(file);
    assert.equal(settings.mode, "off", contents);
    assert.equal(settings.auxiliary.provider, "none", contents);
  }
});

test("a patch round-trips and keeps unrelated keys", async (t) => {
  const { readRetrievalSettings, writeRetrievalSettings } = await loadSubject();
  const file = tempSettings(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, artifactsPrompt: false }));

  const written = writeRetrievalSettings({ mode: "shadow" }, file);
  assert.equal(written.mode, "shadow");

  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(stored.artifactsPrompt, false, "the artifact switch survives");
  assert.equal(stored.contextRetrieval.mode, "shadow");
  assert.equal(readRetrievalSettings(file).mode, "shadow");
});

test("a non-loopback endpoint without consent is refused", async (t) => {
  const { writeRetrievalSettings } = await loadSubject();
  const file = tempSettings(t);

  const remote = writeRetrievalSettings(
    { auxiliary: { provider: "remote", endpoint: "https://models.example.com/v1", allowRemote: false } },
    file,
  );
  assert.equal(remote.auxiliary.provider, "none", "no consent, no remote model");

  const consented = writeRetrievalSettings(
    { auxiliary: { provider: "remote", allowRemote: true } },
    file,
  );
  assert.equal(consented.auxiliary.provider, "remote");

  const revoked = writeRetrievalSettings({ auxiliary: { allowRemote: false } }, file);
  assert.equal(revoked.auxiliary.provider, "none", "revoking consent disables the provider");

  const local = writeRetrievalSettings({ auxiliary: { provider: "local", endpoint: "https://models.example.com/v1" } }, file);
  assert.equal(local.auxiliary.provider, "none", "a local provider must be loopback");
});

test("isLoopbackEndpoint is strict about what counts as local", async () => {
  const { isLoopbackEndpoint } = await loadSubject();
  assert.equal(isLoopbackEndpoint("http://127.0.0.1:11434/v1"), true);
  assert.equal(isLoopbackEndpoint("http://localhost:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("http://[::1]:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("https://models.example.com/v1"), false);
  assert.equal(isLoopbackEndpoint("file:///tmp/x"), false);
  assert.equal(isLoopbackEndpoint("not a url"), false);
});

test("invalid values fall back instead of being stored", async (t) => {
  const { writeRetrievalSettings } = await loadSubject();
  const file = tempSettings(t);
  writeRetrievalSettings({ mode: "shadow", auxiliary: { provider: "local", timeoutMs: 900 } }, file);
  const settings = writeRetrievalSettings(
    { mode: "bogus", auxiliary: { provider: "bogus", endpoint: "javascript:alert(1)", timeoutMs: 99_999 } },
    file,
  );
  assert.equal(settings.mode, "shadow", "the previous mode is kept");
  assert.equal(settings.auxiliary.provider, "local");
  assert.equal(settings.auxiliary.endpoint, "http://127.0.0.1:11434/v1");
  assert.equal(settings.auxiliary.timeoutMs, 10_000, "the timeout is clamped");
});
