import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const storage = new Map();
globalThis.window = {
  localStorage: {
    get length() { return storage.size; },
    key(index) { return [...storage.keys()][index] ?? null; },
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  },
};

const { setDraft } = await createJiti(import.meta.url, { tsconfigPaths: true })
  .import("./draft-store.ts");

after(() => {
  delete globalThis.window;
});

const newTab = () => createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false })
  .import("./draft-store.ts");
const afterSave = () => new Promise((resolve) => setTimeout(resolve, 300));

test("the persistence cap keeps the most recently edited drafts", async () => {
  for (let index = 0; index < 41; index++) {
    setDraft(`session-${index}`, { value: `draft-${index}`, images: [] });
  }
  setDraft("session-0", { value: "edited-most-recently", images: [] });

  await afterSave();
  assert.equal(storage.size, 40);
  const reloaded = await newTab();
  assert.equal(reloaded.getDraft("session-0")?.value, "edited-most-recently");
  assert.equal(reloaded.getDraft("session-1"), null);
});

test("tabs can save and clear different sessions without overwriting one another", async () => {
  const a = await newTab();
  const b = await newTab();
  a.getDraft("a");
  b.getDraft("b");
  a.setDraft("a", { value: "first", images: [] });
  await afterSave();
  b.setDraft("b", { value: "second", images: [] });
  await afterSave();

  const refreshed = await newTab();
  assert.equal(refreshed.getDraft("a")?.value, "first");
  assert.equal(refreshed.getDraft("b")?.value, "second");

  a.clearDraft("a");
  await afterSave();
  const remaining = await newTab();
  assert.equal(remaining.getDraft("a"), null);
  assert.equal(remaining.getDraft("b")?.value, "second");
});

test("upgrade restores old drafts and keeps a newer per-session copy", async () => {
  const existing = await newTab();
  existing.setDraft("upgraded", { value: "newer", images: [] });
  await afterSave();

  const image = { data: "YWJj", mimeType: "image/png" };
  storage.set("pi-chat-drafts-v1", JSON.stringify({
    legacy: { value: "old", images: [image] },
    upgraded: { value: "stale", images: [] },
  }));

  const tab = await newTab();
  assert.deepEqual(tab.getDraft("legacy"), { value: "old", images: [image] });
  assert.equal(tab.getDraft("upgraded")?.value, "newer");
  assert.equal(storage.has("pi-chat-drafts-v1"), false);
});

test("a failed migration leaves legacy drafts readable and retries on the next save", async (t) => {
  const raw = JSON.stringify({ retained: { value: "original", images: [] } });
  storage.set("pi-chat-drafts-v1", raw);
  const write = t.mock.method(window.localStorage, "setItem", () => {
    throw new Error("quota");
  });

  const tab = await newTab();
  assert.equal(tab.getDraft("retained")?.value, "original");
  assert.equal(storage.get("pi-chat-drafts-v1"), raw);

  write.mock.restore();
  tab.setDraft("retained", { value: "edited", images: [] });
  await afterSave();
  assert.equal(storage.has("pi-chat-drafts-v1"), false);
  assert.equal((await newTab()).getDraft("retained")?.value, "edited");
});
