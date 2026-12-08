import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  getSessionFavoritesPath,
  readSessionFavorites,
  removeSessionFavorites,
  setSessionFavorite,
} = await jiti.import("./session-favorites.ts");

test("round-trips favorites through a temp agent dir", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-favorites-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.deepEqual([...readSessionFavorites(dir)], []);

  setSessionFavorite("session-a", true, dir);
  setSessionFavorite("session-b", true, dir);
  assert.deepEqual([...readSessionFavorites(dir)].sort(), ["session-a", "session-b"]);

  setSessionFavorite("session-a", false, dir);
  assert.deepEqual([...readSessionFavorites(dir)], ["session-b"]);

  // Toggling the same value twice is idempotent.
  setSessionFavorite("session-b", true, dir);
  setSessionFavorite("session-b", true, dir);
  assert.deepEqual([...readSessionFavorites(dir)], ["session-b"]);

  removeSessionFavorites(["session-b", "gone"], dir);
  assert.deepEqual([...readSessionFavorites(dir)], []);

  // The store is a plain id array on disk.
  assert.deepEqual(JSON.parse(await readFile(getSessionFavoritesPath(dir), "utf8")), []);
});

test("a malformed file reads as empty and a later write repairs it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-favorites-bad-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, "desktop"), { recursive: true });
  await writeFile(getSessionFavoritesPath(dir), "not json");
  assert.deepEqual([...readSessionFavorites(dir)], []);

  // Non-array files are malformed too: the writer only ever produces arrays,
  // so a different shape is not silently reinterpreted.
  await writeFile(getSessionFavoritesPath(dir), JSON.stringify({ ids: ["ok", 7, null] }));
  assert.deepEqual([...readSessionFavorites(dir)], []);
  // Inside an array, non-string entries are dropped rather than trusted.
  await writeFile(getSessionFavoritesPath(dir), JSON.stringify(["ok", 7, null]));
  assert.deepEqual([...readSessionFavorites(dir)], ["ok"]);

  setSessionFavorite("repaired", true, dir);
  assert.deepEqual([...readSessionFavorites(dir)], ["ok", "repaired"]);
});

test("setSessionFavorite requires a session id", () => {
  assert.throws(() => setSessionFavorite("", true));
});
