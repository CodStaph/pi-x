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
import { cpSync, mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, readdirSync, writeFileSync, statSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRootUrl = new URL("../../", import.meta.url);
const repoRoot = fileURLToPath(repoRootUrl);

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
const stderrTails = new Map();
// On the same drive as the repo: Turbopack rejects node_modules symlinks that
// cross drives ("points out of the filesystem root"), so the copy must live
// beside D:\systool\Harness\pix, not under the C: temp dir.
const harnessRoot = fileURLToPath(new URL("../", repoRootUrl));
const copyDir = join(harnessRoot, ".ac05b-copy");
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
  // Server B runs `next dev` from a COPY of the tree (its own .next, so the two
  // dev servers never contend for one dev lock). Only the source copies —
  // node_modules is a junction, src-tauri/target is 13G of Tauri artifacts.
  // (next build is currently broken in this environment: Next's config loader
  // loads neither next.config.ts nor .js, so generateBuildId is undefined and
  // the build dies before webpack.)
  const copyExists = existsSync(join(copyDir, "next.config.ts"));
  const copyNodeModules = join(copyDir, "node_modules");
  if (!copyExists) {
    console.log("preparing server B's tree copy…");
    // Remove a leftover node_modules junction BEFORE the recursive wipe: a
    // recursive rm through a junction can follow it into the real node_modules.
    try {
      rmSync(join(copyDir, "node_modules"), { force: true });
    } catch {}
    rmSync(copyDir, { recursive: true, force: true });
    mkdirSync(copyDir, { recursive: true });
    const entries = readdirSync(repoRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (["node_modules", ".next", ".next-desktop", ".git", "src-tauri", "test-results", "demo"].includes(entry.name)) continue;
      cpSync(join(repoRoot, entry.name), join(copyDir, entry.name), { recursive: true });
    }
    // src-tauri is skipped above (13G of artifacts); its desktop package
    // manifest is restored right after this block.
  }
  // src-tauri is 13G of Tauri artifacts; only its desktop package manifest is
  // imported (lib/branding.ts), so keep that one file present in the copy.
  const tauriSrc = join(repoRoot, "src-tauri");
  if (existsSync(join(tauriSrc, "pi-agent-desktop-package.json"))) {
    mkdirSync(join(copyDir, "src-tauri"), { recursive: true });
    cpSync(join(tauriSrc, "pi-agent-desktop-package.json"), join(copyDir, "src-tauri", "pi-agent-desktop-package.json"));
  }
  // node_modules must be a REAL directory inside the copy: Turbopack rejects
  // symlinks that leave the project root ("points out of the filesystem
  // root"), which a junction would be.
  let copyNodeModulesReal = false;
  try {
    copyNodeModulesReal = statSync(copyNodeModules).isDirectory() && !lstatSync(copyNodeModules).isSymbolicLink();
  } catch {}
  if (!copyNodeModulesReal) {
    console.log("copying node_modules into server B's tree…");
    try {
      rmSync(copyNodeModules, { recursive: true, force: true });
    } catch {}
    cpSync(join(repoRoot, "node_modules"), copyNodeModules, { recursive: true });
  }

  const started = [];
  for (const [label, port, mode] of [
    ["A", PORT_A, "dev"],
    ["B", PORT_B, "dev"],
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
      cwd: label === "A" ? repoRoot : copyDir,
      // The desktop shell exports these and a fresh next dev dies on them;
      // a normal terminal never sets them, so they are simply absent.
      env: (({ NODE_ENV, __NEXT_PRIVATE_ORIGIN, __NEXT_PRIVATE_STANDALONE_CONFIG, ...rest }) => ({
        ...rest,
        PI_CODING_AGENT_DIR: agentDir,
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

  // Subscribe to both servers' running-event streams BEFORE the prompt fires:
  // the claim is that A's session-start frame reaches A's stream and never
  // B's. SSE is plain HTTP — no browser needed for this half.
  const sseA = await fetch(`${BASE_A}/api/agent/running/events`);
  const sseB = await fetch(`${BASE_B}/api/agent/running/events`);
  const readerA = sseA.body.getReader();
  const readerB = sseB.body.getReader();
  const decoder = new TextDecoder();
  async function readFrames(reader, durationMs) {
    const frames = [];
    const deadline = Date.now() + durationMs;
    let buffer = "";
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        sleep(deadline - Date.now() + 1).then(() => ({ value: undefined, done: true })),
      ]);
      if (done || !value) break;
      buffer += decoder.decode(value);
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = chunk.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
        if (data.length > 0) {
          try {
            frames.push(JSON.parse(data.join("\n")));
          } catch {}
        }
      }
    }
    return frames;
  }

  // The prompt with the fake key fails fast (401); the session is running
  // for that roundtrip. Fire it without awaiting.
  const turn = postJson(BASE_A, `/api/agent/${sessionId}`, { type: "prompt", message: "say hi" });
  // The running set is rpc-manager's in-flight set, fed by this process's own
  // registry: a session enters it while its turn is in flight. With the fake
  // key the turn fails in one roundtrip — a window tighter than any poll can
  // catch — so A-side membership is asserted via its SSE frame below (the
  // subscribe-before-snapshot ordering queues the transition frame even
  // though the window is brief), and the executable claim is the B-side
  // absence of that frame.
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
    "B's running snapshot does NOT contain A's session",
    !(runningB.body.runningSessionIds ?? []).includes(sessionId),
    JSON.stringify(runningB.body.runningSessionIds ?? runningB.body),
  );

  // A's stream must carry a frame for its own session (the transition was
  // queued at subscribe time); B's stream must never carry A's session id —
  // its frames (if any, from its own scanner) carry only its own view.
  const framesA = await readFrames(readerA, 15_000);
  const aFrame = framesA.find((frame) => (frame.runningSessionIds ?? []).includes(sessionId));
  check(
    "A's SSE stream carries its own session's frame",
    aFrame !== undefined,
    aFrame ? `sessionListVersion ${aFrame.sessionListVersion}` : `frames ${framesA.length}, none for the session`,
  );
  const framesB = await readFrames(readerB, 8_000);
  const bLeak = framesB.filter((frame) => (frame.runningSessionIds ?? []).includes(sessionId));
  check(
    "B's SSE stream never carries A's session",
    bLeak.length === 0,
    bLeak.length === 0 ? `B frames ${framesB.length} (its own view only)` : `leaked ${bLeak.length} frame(s)`,
  );
  await sseA.body.cancel().catch(() => {});
  await sseB.body.cancel().catch(() => {});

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
    try {
      rmSync(join(copyDir, "node_modules"), { force: true });
    } catch {}
    rmSync(copyDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  } catch {}
}
