import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

// /api/file-index lists a workspace for the @ menu. The listing moved into
// lib/project-file-index.ts (the retriever shares it), so this test keeps the
// route's own contract — validation, authorization, response shape — pinned.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-index-route-")));
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET } = await jiti.import("./route");
const { allowFileRoot } = await jiti.import("../../../lib/file-access");
const { clearProjectFileIndex } = await jiti.import("../../../lib/project-file-index");

function write(relativePath, content = "x\n") {
  const target = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

write("src/app.ts", "export const a = 1;\n");
write("src/nested/deep.ts", "export const b = 2;\n");
write("docs/guide.md", "# Guide\n");
write("node_modules/pkg/index.js", "ignored\n");
allowFileRoot(root);
clearProjectFileIndex();

after(() => {
  clearProjectFileIndex();
  fs.rmSync(root, { recursive: true, force: true });
});

function request(query) {
  return new NextRequest(`http://localhost/api/file-index?${query}`, { headers: { host: "localhost" } });
}

test("returns the workspace listing relative to cwd", async () => {
  const response = await GET(request(`cwd=${encodeURIComponent(root)}`));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.files.includes("src/app.ts"));
  assert.ok(body.files.includes("docs/guide.md"));
  assert.ok(!body.files.some((file) => file.startsWith("node_modules/")));
  assert.equal(body.truncated, false);
});

test("ranks a query against the full listing", async () => {
  const response = await GET(request(`cwd=${encodeURIComponent(root)}&q=nested%2Fdeep`));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.matches.some((match) => match.path === "src/nested/deep.ts"));
  assert.ok(body.matches.every((match) => typeof match.isDir === "boolean"));
});

test("clamps the match limit", async () => {
  const response = await GET(request(`cwd=${encodeURIComponent(root)}&q=ts&limit=1`));
  const body = await response.json();
  assert.equal(body.matches.length, 1);
});

test("refuses a relative or empty cwd", async () => {
  for (const query of ["", "cwd=", "cwd=relative%2Fpath"]) {
    const response = await GET(request(query));
    assert.equal(response.status, 400, query);
  }
});

test("refuses a directory outside the allowed roots", async () => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-index-outside-")));
  try {
    fs.writeFileSync(path.join(outside, "secret.ts"), "x");
    const response = await GET(request(`cwd=${encodeURIComponent(outside)}`));
    assert.equal(response.status, 403);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("reports a missing directory and a file as errors", async () => {
  const missing = path.join(root, "gone");
  assert.equal((await GET(request(`cwd=${encodeURIComponent(missing)}`))).status, 404);
  const file = path.join(root, "src", "app.ts");
  assert.equal((await GET(request(`cwd=${encodeURIComponent(file)}`))).status, 400);
});
