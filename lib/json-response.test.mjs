import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { jsonResponse } = await jiti.import("./json-response");

test("serves plain JSON so Next's compression stays the only encoding layer", async () => {
  // Next 16.5.1 re-compresses a response that already carries
  // Content-Encoding (16.3.8 skipped already-encoded responses), which
  // double-gzips the body while the header declares one layer. Every client
  // then decodes once and hands JSON.parse the remaining gzip bytes, which
  // broke the sidebar's session list ("Could not load conversations").
  const response = jsonResponse(
    { value: "large payload ".repeat(200) },
    { headers: { "Cache-Control": "no-store" } },
  );

  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.deepEqual(await response.json(), { value: "large payload ".repeat(200) });
});
