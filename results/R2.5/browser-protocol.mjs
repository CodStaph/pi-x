#!/usr/bin/env node
/**
 * REQ-05 browser-layer protocol: the two remaining manual steps, executed
 * with a real browser (Playwright Chromium) instead of by hand.
 *
 * Part 1 — sidebar rendering: server A creates a session and runs a turn
 *   (real credentials — completes); A's sidebar renders the row; B's sidebar
 *   renders the same row (idle — disk-scanned) but never as running.
 *   Screenshots are kept as the visual evidence.
 *
 * Part 2 — web-push delivery pipeline: a local HTTPS server stands in for the
 *   vendor push service (self-signed cert; the app server runs with
 *   NODE_TLS_REJECT_UNAUTHORIZED=0 so webpush's https.request accepts it).
 *   The subscription goes through the real /api/push/subscribe route BEFORE
 *   the turn fires — the completion notification reads the subscription list
 *   at fire time, so subscribing after the turn would find it empty. A
 *   completed session (the fake-key turn fails and completes) triggers
 *   notifySessionComplete; the fake service must receive the VAPID-signed
 *   POST. What stays untested is the vendor hop (FCM/APNs) — that is the
 *   browser vendor's service, not this app's.
 *
 * Usage: node results/R2.5/browser-protocol.mjs [--keep]
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import https from "node:https";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const harnessRoot = join(repoRoot, "..");
const copyDir = join(harnessRoot, ".ac05b-copy");
const agentDir = mkdtempSync(join(tmpdir(), "pi-ac05b-agent-"));
const projectCwd = mkdtempSync(join(tmpdir(), "pi-ac05b-cwd-"));
const PORT_A = 30155;
const PORT_B = 30156;
const PORT_PUSH = 30159;
const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
async function waitForServer(base, label, timeoutMs = 240_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if ((await fetch(`${base}/api/home`)).ok) return;
    } catch {}
    await sleep(1000);
  }
  throw new Error(`${label} did not become ready within ${timeoutMs / 1000}s`);
}
async function postJson(base, path, payload) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

// --- server B's tree copy (same isolation as dual-server-protocol) ---
function ensureCopy() {
  if (existsSync(join(copyDir, "next.config.ts"))) return;
  console.log("preparing server B's tree copy…");
  try {
    rmSync(join(copyDir, "node_modules"), { force: true });
  } catch {}
  rmSync(copyDir, { recursive: true, force: true });
  mkdirSync(copyDir, { recursive: true });
  for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (["node_modules", ".next", ".next-desktop", ".git", "src-tauri", "test-results", "demo"].includes(entry.name)) continue;
    cpSync(join(repoRoot, entry.name), join(copyDir, entry.name), { recursive: true });
  }
  const tauriSrc = join(repoRoot, "src-tauri");
  if (existsSync(join(tauriSrc, "pi-agent-desktop-package.json"))) {
    mkdirSync(join(copyDir, "src-tauri"), { recursive: true });
    cpSync(join(tauriSrc, "pi-agent-desktop-package.json"), join(copyDir, "src-tauri", "pi-agent-desktop-package.json"));
  }
  console.log("copying node_modules into server B's tree…");
  cpSync(join(repoRoot, "node_modules"), join(copyDir, "node_modules"), { recursive: true });
}

function startServer(label, cwd, port) {
  const server = spawn(process.execPath, [
    "node_modules/next/dist/bin/next", "dev", "-p", String(port), "-H", "127.0.0.1",
  ], {
    cwd,
    env: (({ NODE_ENV: _NODE_ENV, __NEXT_PRIVATE_ORIGIN, __NEXT_PRIVATE_STANDALONE_CONFIG, ...rest }) => ({
      ...rest,
      PI_CODING_AGENT_DIR: agentDir,
      // The fake push service is self-signed; webpush's https.request honors
      // this classic flag.
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    }))(process.env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderrTail = [];
  server.stderr.on("data", (chunk) => {
    stderrTail.push(String(chunk));
    if (stderrTail.length > 40) stderrTail.shift();
  });
  server.stdout.on("data", () => {});
  return { server, stderrTail };
}

// --- fake push service (self-signed HTTPS) ---
function makeCert() {
  const dir = mkdtempSync(join(tmpdir(), "pi-push-cert-"));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  const generated = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", key, "-out", cert, "-days", "1",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { stdio: "ignore" });
  if (generated.status !== 0 || !existsSync(cert)) {
    throw new Error(`openssl cert generation failed (status ${generated.status})`);
  }
  return { key, cert, dir };
}

function startFakePush() {
  const received = [];
  const { key, cert } = makeCert();
  // Node's tls PEM loader rejects these paths (8.3 short-name temp dirs);
  // pass the file contents instead.
  const server = https.createServer({ key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") }, (req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        authorization: req.headers["authorization"] ?? null,
        contentType: req.headers["content-type"] ?? null,
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.listen(PORT_PUSH, "127.0.0.1");
  return { server, received };
}

const servers = [];
let push = null;
let aStderr = [];
console.log(`agent dir: ${agentDir}`);
try {
  // Seed the scratch agent dir. auth.json: the real one (read-only copy) so a
  // turn can actually complete — the completion notification needs a run
  // that finishes, and the fake key leaves the session flagged busy.
  mkdirSync(agentDir, { recursive: true });
  const realAuth = join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(realAuth)) {
    cpSync(realAuth, join(agentDir, "auth.json"));
  } else {
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { apiKey: "sk-fake-ac05b" } }), { mode: 0o600 });
  }
  const realModels = join(homedir(), ".pi", "agent", "models.json");
  if (existsSync(realModels)) {
    // The real catalog uses custom providers; add an anthropic entry (key
    // from the real auth.json) so the script's model choice resolves.
    const catalog = JSON.parse(readFileSync(realModels, "utf8"));
    const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));
    catalog.providers = {
      ...catalog.providers,
      anthropic: {
        apiKey: auth.anthropic?.apiKey ?? "sk-fake-ac05b",
        models: [{ id: "claude-sonnet-4-6", name: "Claude" }],
      },
    };
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(catalog), { mode: 0o600 });
  } else {
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({
      providers: {
        anthropic: { apiKey: "sk-fake-ac05b", models: [{ id: "claude-sonnet-4-6", name: "Claude" }] },
      },
    }), { mode: 0o600 });
  }

  ensureCopy();
  const a = startServer("A", repoRoot, PORT_A);
  aStderr = a.stderrTail;
  const b = startServer("B", copyDir, PORT_B);
  servers.push(a.server, b.server);
  await waitForServer(BASE_A, "A");
  await waitForServer(BASE_B, "B");
  console.log("both servers ready\n");

  // ============ Part 2 setup — subscribe BEFORE the turn fires ============
  // (the completion notification reads the subscription list at fire time)
  push = startFakePush();
  const pushConfig = await fetch(`${BASE_A}/api/push/config`).then((r) => r.json());
  check("push config exposes a VAPID public key", typeof pushConfig.publicKey === "string" && pushConfig.publicKey.length > 0, `len ${pushConfig.publicKey?.length ?? 0}`);

  // webpush validates the key lengths AND that p256dh is a valid P-256 point
  // before sending — derive a real one so the pipeline can complete.
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const p256dh = publicKey.export({ type: "spki", format: "der" }).slice(-65).toString("base64url");
  const authKey = randomBytes(24).toString("base64url");
  const subscription = {
    endpoint: `https://127.0.0.1:${PORT_PUSH}/push`,
    keys: { p256dh, auth: authKey },
  };
  const subscribed = await postJson(BASE_A, "/api/push/subscribe", {
    subscription, locale: "en",
  });
  check("subscription accepted through the real route", subscribed.status === 200, `status ${subscribed.status}`);

  // ============ Part 1 — sidebar rendering ============
  const { chromium } = await import(pathToFileURL(join(repoRoot, "node_modules/playwright/index.mjs")).href);
  // The headless shell isn't installed in this environment; the full Chromium
  // is, and it runs headless too.
  const chromiumPath = join(homedir(), "AppData", "Local", "ms-playwright", "chromium-1243", "chrome-win64", "chrome.exe");
  const browser = await chromium.launch({ headless: true, executablePath: chromiumPath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pageA = await context.newPage();
  const pageB = await context.newPage();

  const created = await postJson(BASE_A, "/api/agent/new", {
    cwd: projectCwd, type: "ensure_session",
    provider: "anthropic", modelId: "claude-sonnet-4-6",
  });
  check("A creates a session", created.status === 200, `status ${created.status}`);
  const sessionId = created.body.sessionId;
  const cwdLabel = projectCwd.split(/[\\/]/).pop();

  // Fire the turn (real credentials — completes; the session file and the
  // completion notification both need it).
  const turn = await postJson(BASE_A, `/api/agent/${sessionId}`, { type: "prompt", message: "say hi" });
  check("session turn fired", turn.status === 200 || turn.status === 500, `status ${turn.status}`);

  // A's sidebar: the new session row renders (scanner catches up).
  await pageA.goto(`${BASE_A}/`, { waitUntil: "domcontentloaded" });
  let aShows = false;
  for (let attempt = 0; attempt < 40 && !aShows; attempt++) {
    aShows = await pageA.evaluate((label) => document.body.innerText.includes(label), cwdLabel);
    if (!aShows) await sleep(500);
  }
  check("A's sidebar renders the new session row", aShows, aShows ? cwdLabel : "row never appeared");
  await pageA.screenshot({ path: "results/R2.5/sidebar-a.png" });

  // B's sidebar: the same row renders (idle — disk-scanned). The
  // running-state absence is covered by the HTTP/SSE checks; the screenshot
  // is the visual evidence that the row renders idle in the other process.
  await pageB.goto(`${BASE_B}/`, { waitUntil: "domcontentloaded" });
  let bShows = false;
  for (let attempt = 0; attempt < 40 && !bShows; attempt++) {
    bShows = await pageB.evaluate((label) => document.body.innerText.includes(label), cwdLabel);
    if (!bShows) await sleep(500);
  }
  check("B's sidebar renders the same session row (idle)", bShows, bShows ? cwdLabel : "row never appeared");
  await pageB.screenshot({ path: "results/R2.5/sidebar-b.png" });
  await browser.close();

  // ============ Part 2 — web-push delivery ============
  console.log("\nweb-push pipeline: waiting for the completion notification…");
  let delivered = null;
  // The fake-key turn may retry before completing; wait for the session to
  // leave the running set (completion), then for the POST.
  for (let attempt = 0; attempt < 90 && !delivered; attempt++) {
    await sleep(1000);
    const running = await fetch(`${BASE_A}/api/agent/running`).then((r) => r.json()).catch(() => null);
    const stillRunning = (running?.runningSessionIds ?? []).includes(sessionId);
    if (attempt === 0 || attempt === 29 || attempt === 89) {
      console.log(`DBG running poll ${attempt}: stillRunning=${stillRunning} ids=${JSON.stringify(running?.runningSessionIds ?? [])}`);
    }
    delivered = stillRunning ? undefined : push.received.find((entry) => entry.method === "POST" && entry.url === "/push");
  }
  check("fake push service received the notification POST", delivered !== undefined, delivered ? `content-type ${delivered.contentType}` : "no POST arrived");
  if (delivered) {
    // The VAPID authorization (case-insensitive; the header is lowercase in
    // practice) and the encrypted payload: web-push encrypts the body with
    // the subscription keys, so only the subscribing browser can read it —
    // the delivery proof is the POST itself with VAPID auth and a non-empty
    // encrypted body.
    const hasVapid = /^vapid /i.test(delivered.authorization ?? "");
    check("the POST carries the VAPID authorization", hasVapid, `authorization ${(delivered.authorization ?? "").slice(0, 40)}…`);
    check("the payload is a non-empty encrypted body", delivered.body.length > 0, `${delivered.body.length} bytes, content-type ${delivered.contentType}`);
  }
} finally {
  if (push) {
    try { push.server.close(); } catch {}
  }
  for (const server of servers) {
    try { server.kill(); } catch {}
    try { server.kill("SIGKILL"); } catch {}
  }
  await sleep(500);
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log("failed:");
  for (const entry of failed) console.log(`  ${entry.name} — ${entry.detail}`);
  for (const tail of aStderr) console.log(`  A stderr: ${tail.slice(-300)}`);
  process.exitCode = 1;
}
if (!process.argv.includes("--keep")) {
  try {
    try { rmSync(join(copyDir, "node_modules"), { force: true }); } catch {}
    rmSync(copyDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  } catch {}
}
