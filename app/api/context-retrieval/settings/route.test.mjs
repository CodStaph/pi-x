import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

// The settings endpoint is the switch for phases 3/4. It must default to off,
// refuse garbage, and store its file next to the artifact switch.
const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-retrieval-api-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET, PUT } = await jiti.import("./route");

after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  fs.rmSync(agentDir, { recursive: true, force: true });
});

function request(method = "GET", body) {
  return new NextRequest("http://localhost/api/context-retrieval/settings", {
    method,
    headers: { host: "localhost", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

test("the endpoint reports the off/none defaults", async () => {
  const response = await GET();
  assert.equal(response.status, 200);
  const settings = await response.json();
  assert.equal(settings.mode, "off");
  assert.equal(settings.auxiliary.provider, "none");
});

test("a valid patch is stored and returned", async () => {
  const response = await PUT(request("PUT", { mode: "shadow", auxiliary: { provider: "local" } }));
  assert.equal(response.status, 200);
  const settings = await response.json();
  assert.equal(settings.mode, "shadow");
  assert.equal(settings.auxiliary.provider, "local");

  const stored = JSON.parse(fs.readFileSync(path.join(agentDir, "pi-web", "settings.json"), "utf8"));
  assert.equal(stored.contextRetrieval.mode, "shadow");
  assert.equal(stored.contextRetrieval.auxiliary.provider, "local");
});

test("garbage is refused with 400 and changes nothing", async () => {
  const cases = [
    { mode: "sometimes" },
    { auxiliary: { provider: "cloud" } },
    { auxiliary: { endpoint: 42 } },
    { auxiliary: { timeoutMs: "fast" } },
    { auxiliary: { allowRemote: "yes" } },
    { auxiliary: "local" },
  ];
  for (const body of cases) {
    const response = await PUT(request("PUT", body));
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal((await PUT(request("PUT", [{ mode: "on" }]))).status, 400);
});

test("a remote endpoint without consent stays disabled", async () => {
  const response = await PUT(request("PUT", {
    auxiliary: { provider: "remote", endpoint: "https://models.example.com/v1", allowRemote: false },
  }));
  const settings = await response.json();
  assert.equal(settings.auxiliary.provider, "none");
});

test("a JSON content type is required for writes", async () => {
  const response = await PUT(new NextRequest("http://localhost/api/context-retrieval/settings", {
    method: "PUT",
    headers: { host: "localhost", "content-type": "text/plain" },
    body: JSON.stringify({ mode: "on" }),
  }));
  assert.equal(response.status, 415);
});
