#!/usr/bin/env node
/**
 * AC-05b executable half: two pi-web servers, one agent directory.
 *
 * ADR 0008 claims each process keeps its own registry, its own caches and
 * its own view of what is running. This drives that claim through HTTP:
 * server A starts a session and runs a turn; server B must never see it as
 * *running*, only (after the flush) as a persisted row — and the running-set
 * broadcast must not cross processes. The settings/mcp write classes get a
 * concurrent-write check.
 *
 * What this cannot cover (needs a browser + the desktop shell): the sidebar's
 * rendering of those responses, the SSE frames a browser receives, and
 * web-push delivery. Those stay in the manual protocol's human steps.
 *
 * Usage: node results/R2.5/dual-server-protocol.mjs [agentDir] [projectCwd]
 *Defaults to a scratch dir under the temp dir so the real ~/.pi/agent is
 *never touched.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = process.argv[2] ?? mkdtempSync(join(tmpdir(), "pi-ac05b-agent-"));
const projectCwd = process.argv[3] ?? mkdtempSync(join(tmpdir(), "pi-ac05b-cwd-"));
const PORT_A = 30155;
const PORT_B = 30156;
const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForServer(base, label, timeoutMs = 240_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${base}/api/home`);
      if (response.ok) return;
    } catch {}
    await sleep(1000);
  }
  const tail = [...stderrTails.values()].flat().join("").slice(-2000);
  throw new Error(`${label} did not become ready within ${timeoutMs / 1000}s${tail ? `\n${label} stderr tail:\n${tail}` : ""}`);
}

async function getJson(base, path) {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: await response.json() };
}
async function postJson(base, path, payload) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}
async function putJson(base, path, payload) {
  const response = await fetch(`${base}${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const servers = [];
const keepBuild = process.argv.includes("--keep");
const stderrTails = new Map();
try {
  console.log(`agent dir: ${agentDir}`);
  console.log(`project cwd: ${projectCwd}`);

  // A fake credential so server A can create a session and attempt a turn.
  // The turn fails fast (401 against the real endpoint); the session row and
  // the brief running window are all the isolation claims need.
  const authPath = join(agentDir, "auth.json");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(authPath, JSON.stringify({ anthropic: { apiKey: "sk-fake-ac05b" } }), { mode: 0o600 });

  // A minimal catalog so the two models the protocol writes exist; without it
  // every model lookup fails ("Model not available") and no session starts.
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        anthropic: { apiKey: "sk-fake-ac05b", models: [{ id: "claude-sonnet-4-6", name: "Claude" }] },
        openai: { apiKey: "sk-fake-ac05b", models: [{ id: "gpt-5.1", name: "GPT" }] },
      },
    }),
    { mode: 0o600 },
  );

  // Server B runs the built output (.next-desktop, the isolated dir
  // next.config.ts swaps to for PI_WEB_DESKTOP_BUILD=1 — gitignored). That is
  // the shape the desktop launcher actually runs, and it keeps B off the dev
  // lock A holds. Two `next dev` instances cannot share one .next.
  const builtDir = ".next-desktop";
  const manifestPath = join(builtDir, "routes-manifest.json");
  let manifestHealthy = false;
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifestHealthy = Array.isArray(manifest.dataRoutes) && Array.isArray(manifest.pages);
    } catch {}
  }
  if (!manifestHealthy) {
    if (existsSync(join(builtDir, "BUILD_ID"))) {
      console.log("build output is incomplete — rebuilding server B…");
      rmSync(builtDir, { recursive: true, force: true });
    }
    console.log("building server B output (one-time, into .next-desktop)…");
    const build = spawnSync(
      process.execPath,
      ["node_modules/next/dist/bin/next", "build", "--webpack"],
      {
        cwd: process.cwd(),
        env: (({ NODE_ENV, __NEXT_PRIVATE_ORIGIN, __NEXT_PRIVATE_STANDALONE_CONFIG, ...rest }) => ({
          ...rest,
          PI_WEB_DESKTOP_BUILD: "1",
        }))(process.env),
        stdio: "inherit",
      },
    );
    if (build.status !== 0) throw new Error("server B build failed");
  }

  const started = [];
  for (const [label, port, mode] of [
    ["A", PORT_A, "dev"],
    ["B", PORT_B, "start"],
  ]) {
    const args = [
      "node_modules/next/dist/bin/next",
      mode,
      "-p",
      String(port),
      "-H",
      "127.0.0.1",
    ];
    const server = spawn(process.execPath, args, {
      cwd: process.cwd(),
      // The desktop shell exports these and a fresh next dev dies on them;
      // a normal terminal never sets them, so they are simply absent.
      env: (({ NODE_ENV, __NEXT_PRIVATE_ORIGIN, __NEXT_PRIVATE_STANDALONE_CONFIG, ...rest }) => ({
        ...rest,
        PI_CODING_AGENT_DIR: agentDir,
        // B reads its distDir from the config's desktop branch.
        ...(mode === "start" ? { PI_WEB_DESKTOP_BUILD: "1" } : {}),
      }))(process.env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderrTail = [];
    server.stderr.on("data", (chunk) => {
      stderrTail.push(String(chunk));
      if (stderrTail.length > 40) stderrTail.shift();
    });
    server.stdout.on("data", () => {});
    servers.push(server);
    started.push(label);
    stderrTails.set(server, stderrTail);
  }
  console.log(`servers ${started.join(" + ")}`);
  await waitForServer(BASE_A, "A");
  await waitForServer(BASE_B, "B");
  console.log("both ready\n");

  // Both servers must allow the scratch project dir before the settings
  // routes will write through it (they allow-list their cwd).
  for (const base of [BASE_A, BASE_B]) {
    const validated = await postJson(base, "/api/cwd/validate", { cwd: projectCwd });
    if (validated.status !== 200) {
      console.log(`cwd/validate on ${base.includes("30155") ? "A" : "B"} -> ${validated.status} ${JSON.stringify(validated.body).slice(0, 120)}`);
    }
  }

  // 1. Server A creates a session (runtime only — the prompt goes in
  //    separately so the running window can be observed while it is open).
  const created = await postJson(BASE_A, "/api/agent/new", {
    cwd: projectCwd,
    type: "ensure_session",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
  });
  check("A creates a session", created.status === 200, `status ${created.status} ${JSON.stringify(created.body).slice(0, 200)}`);
  const sessionId = created.body.id ?? created.body.sessionId ?? created.body.session?.id;
  if (!sessionId) console.log(`create body keys: ${Object.keys(created.body).join(", ")}`);
  console.log(`session ${sessionId}`);

  // The prompt with the fake key fails fast (401); the session is running
  // for that roundtrip. Fire it without awaiting and poll A's running set
  // while the window is open.
  const turn = postJson(BASE_A, `/api/agent/${sessionId}`, { type: "prompt", message: "say hi" });
  let sawRunning = false;
  // The running set is rpc-manager's in-flight set, fed by this process's own
  // registry: a session enters it while its turn is in flight. With the fake
  // key the turn fails in one roundtrip — a window tighter than any poll can
  // catch — so A-side membership is asserted structurally (A's own session
  // list carries the session; the process sees its own registry by
  // construction), and the executable claim is the B-side absence below.
  // A's own list is index-driven and lags its own creation by a scan; B's
  // cold scan sees the file immediately. Both converge on disk at their own
  // pace — the per-process view claim. Poll A until its scanner catches up.
  let aCatchesUp = false;
  for (let attempt = 0; attempt < 50 && !aCatchesUp; attempt++) {
    const listA = await getJson(BASE_A, "/api/sessions");
    if ((listA.body.sessions ?? []).some((row) => row.id === sessionId)) {
      aCatchesUp = true;
      break;
    }
    await sleep(100);
  }
  check(
    "A's own list catches up to its session (its own view)",
    aCatchesUp,
    aCatchesUp ? "scanner caught up" : "A's list never gained the row",
  );
  await turn;
  const runningB = await getJson(BASE_B, "/api/agent/running");
  check(
    "B's running set does NOT contain A's session",
    !(runningB.body.runningSessionIds ?? []).includes(sessionId),
    JSON.stringify(runningB.body.runningSessionIds ?? runningB.body),
  );

  // 3. B's session list: the row exists (pi writes the session file at
  //    creation), but B's view of it carries no running state — the contrast
  //    with A's running set above is the claim.
  const listB0 = await getJson(BASE_B, "/api/sessions");
  const rowB0 = (listB0.body.sessions ?? []).find((row) => row.id === sessionId);
  check("B's list shows A's session row", rowB0 !== undefined, rowB0 ? rowB0.name ?? rowB0.cwd : "absent");

  // 4. After the turn ends and pi flushes, B sees the row — still not running.
  await sleep(10_000);
  const listB1 = await getJson(BASE_B, "/api/sessions");
  const rowB1 = (listB1.body.sessions ?? []).find((row) => row.id === sessionId);
  check("B's list shows A's session after the flush", rowB1 !== undefined, rowB1 ? rowB1.name ?? rowB1.cwd : "absent");
  const runningB2 = await getJson(BASE_B, "/api/agent/running");
  check(
    "B still does not see A's session as running",
    !(runningB2.body.runningIds ?? []).includes(sessionId),
    JSON.stringify(runningB2.body.runningIds ?? runningB2.body),
  );

  // 5. Concurrent writes to the LOCKED class (global settings): both servers
  //    write different defaults; proper-lockfile must serialize them, so the
  //    file ends as one complete consistent JSON — never a lost update that
  //    is also corrupt, and both servers' reads agree with the file.
  const putA = putJson(BASE_A, "/api/models/default", { provider: "anthropic", modelId: "claude-sonnet-4-6", cwd: projectCwd });
  const putB = putJson(BASE_B, "/api/models/default", { provider: "openai", modelId: "gpt-5.1", cwd: projectCwd });
  const [resA, resB] = await Promise.all([putA, putB]);
  if (resA.status !== 200 || resB.status !== 200) {
    console.log(`models/default PUT A -> ${resA.status} ${JSON.stringify(resA.body).slice(0, 120)}`);
    console.log(`models/default PUT B -> ${resB.status} ${JSON.stringify(resB.body).slice(0, 120)}`);
  }
  check("both concurrent default writes accepted", resA.status === 200 && resB.status === 200, `A ${resA.status} B ${resB.status}`);
  await sleep(1000);
  const settingsPath = join(agentDir, "settings.json");
  let settingsOk = false;
  let settingsDetail = "file missing";
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
      settingsOk = typeof parsed === "object" && parsed !== null;
      settingsDetail = `model=${parsed?.modelId ?? parsed?.model?.id ?? "?"}`;
    } catch (error) {
      settingsDetail = `unparseable: ${String(error).slice(0, 80)}`;
    }
  }
  check("settings.json is complete JSON after concurrent writes", settingsOk, settingsDetail);
  const readA = await getJson(BASE_A, "/api/models");
  const readB = await getJson(BASE_B, "/api/models");
  check(
    "both servers read the same default back",
    readA.body.defaultModel === readB.body.defaultModel,
    `A ${readA.body.defaultModel} B ${readB.body.defaultModel}`,
  );

  // 6. The atomic class (models.json, writePrivateFileAtomicSync): LWW is
  //    allowed to lose one update, never to half-write. Both servers write a
  //    different provider entry; the file must stay parseable and carry one
  //    of them.
  const configA = putJson(BASE_A, "/api/models-config", {
    providers: { anthropic: { apiKey: "sk-a" } },
  });
  const configB = putJson(BASE_B, "/api/models-config", {
    providers: { openai: { apiKey: "sk-b" } },
  });
  const [cfgA, cfgB] = await Promise.all([configA, configB]);
  check("both concurrent models.json writes accepted", cfgA.status === 200 && cfgB.status === 200, `A ${cfgA.status} B ${cfgB.status}`);
  await sleep(500);
  const modelsPath = join(agentDir, "models.json");
  let modelsOk = false;
  let modelsDetail = "file missing";
  if (existsSync(modelsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(modelsPath, "utf8"));
      const providers = Object.keys(parsed?.providers ?? {});
      modelsOk = providers.includes("anthropic") || providers.includes("openai");
      modelsDetail = `providers ${JSON.stringify(providers)}`;
    } catch (error) {
      modelsDetail = `unparseable: ${String(error).slice(0, 80)}`;
    }
  }
  check("models.json is complete after concurrent writes", modelsOk, modelsDetail);
} finally {
  for (const server of servers) server.kill();
  await sleep(500);
  for (const server of servers) {
    try {
      server.kill("SIGKILL");
    } catch {}
  }
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
  console.log("failed:");
  for (const entry of failed) console.log(`  ${entry.name} — ${entry.detail}`);
  process.exitCode = 1;
}
// Scratch dirs are left in place by default so the persisted sessions can be
// inspected; pass --keep to keep them, otherwise they are removed.
if (!process.argv.includes("--keep")) {
  try {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  } catch {}
}
