import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./policy.ts");
}

test("normalizeRetrievalPath keeps a plain relative path", async () => {
  const { normalizeRetrievalPath } = await loadSubject();
  assert.deepEqual(normalizeRetrievalPath("src/app.ts"), { ok: true, path: "src/app.ts" });
  assert.deepEqual(normalizeRetrievalPath("  docs/notes.md  "), { ok: true, path: "docs/notes.md" });
  // Backslashes are separators on every platform: the slash form is the key.
  assert.deepEqual(normalizeRetrievalPath("src\\app.ts"), { ok: true, path: "src/app.ts" });
});

test("normalizeRetrievalPath refuses anything that could re-anchor a join", async () => {
  const { normalizeRetrievalPath } = await loadSubject();
  const cases = [
    ["", "empty-path"],
    ["   ", "empty-path"],
    ["/etc/passwd", "absolute-path"],
    ["C:\\Windows\\win.ini", "absolute-path"],
    ["c:relative", "absolute-path"],
    ["\\\\host\\share\\x", "absolute-path"],
    ["~/.ssh/id_rsa", "absolute-path"],
    ["../escape.ts", "parent-segment"],
    ["src/../../escape.ts", "parent-segment"],
    ["src\\..\\x.ts", "parent-segment"],
    ["./src/app.ts", "invalid-path"],
    ["src//app.ts", "invalid-path"],
    ["src/\0/app.ts", "invalid-path"],
    ["x".repeat(2000), "invalid-path"],
  ];
  for (const [candidate, reason] of cases) {
    const check = normalizeRetrievalPath(candidate);
    assert.equal(check.ok, false, candidate);
    assert.equal(check.reason, reason, candidate);
  }
  assert.equal(normalizeRetrievalPath(undefined).ok, false);
});

test("isSensitiveRetrievalPath refuses credentials, keys and databases", async () => {
  const { isSensitiveRetrievalPath } = await loadSubject();
  const refused = [
    ".env", ".env.local", "packages/api/.env.production", "config/.env.example",
    ".npmrc", ".netrc", ".git-credentials", ".htpasswd",
    "auth.json", "credentials.json", "secrets.json",
    "id_rsa", "id_ed25519", "keys/deploy.pem", "certs/client.p12", "store.jks",
    ".ssh/config", ".aws/credentials", "data/app.sqlite", "data/app.db",
    "notes/private.key",
  ];
  for (const candidate of refused) {
    assert.equal(isSensitiveRetrievalPath(candidate), true, candidate);
  }
  const allowed = [
    "src/app.ts", "docs/agents/files-and-access.md", "AGENTS.md",
    "packages/api/server.ts", "environment.md", "keyboard.ts", "auth.ts",
  ];
  for (const candidate of allowed) {
    assert.equal(isSensitiveRetrievalPath(candidate), false, candidate);
  }
});

test("isSupportedRetrievalType is an allow-list of text types", async () => {
  const { isSupportedRetrievalType } = await loadSubject();
  const allowed = [
    "src/app.ts", "src/page.tsx", "package.json", "README.md", "docs/x.mdx",
    "app/native-theme.css", "public/icon.svg", "Dockerfile", "LICENSE",
    "Makefile", ".gitignore", "AGENTS.md", "scripts/build.mjs", "package-lock.json",
    "Cargo.lock", "infra/main.tf", "ci/build.yml",
  ];
  for (const candidate of allowed) {
    assert.equal(isSupportedRetrievalType(candidate), true, candidate);
  }
  const refused = [
    "assets/logo.png", "media/clip.mp4", "archive.zip", "no-extension",
    "build/out.bin", "src/app.", "src/.ts",
  ];
  for (const candidate of refused) {
    assert.equal(isSupportedRetrievalType(candidate), false, candidate);
  }
});

test("decodeRetrievalText rejects NUL bytes and invalid UTF-8", async () => {
  const { decodeRetrievalText } = await loadSubject();
  assert.equal(decodeRetrievalText(Buffer.from("plain text\n")), "plain text\n");
  assert.equal(decodeRetrievalText(Buffer.from("中文注释\n", "utf8")), "中文注释\n");
  assert.equal(decodeRetrievalText(Buffer.from([0x61, 0x00, 0x62])), null);
  assert.equal(decodeRetrievalText(Buffer.from([0x61, 0xff, 0x62])), null);
  // A NUL past the sniff window is not a binary signal; the format gate already
  // refused anything that could plausibly carry one.
  assert.equal(decodeRetrievalText(Buffer.from("text")), "text");
});

test("resolveRetrievalLimits ignores caps that would disable a rule", async () => {
  const { DEFAULT_RETRIEVAL_LIMITS, resolveRetrievalLimits } = await loadSubject();
  assert.deepEqual(resolveRetrievalLimits(), DEFAULT_RETRIEVAL_LIMITS);
  const tightened = resolveRetrievalLimits({ maxFiles: 2, deadlineMs: 100 });
  assert.equal(tightened.maxFiles, 2);
  assert.equal(tightened.deadlineMs, 100);
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
    const limits = resolveRetrievalLimits({ maxFiles: bad });
    assert.equal(limits.maxFiles, DEFAULT_RETRIEVAL_LIMITS.maxFiles, String(bad));
  }
});

test("the pass budget charges files all-or-nothing", async () => {
  const { createRetrievalBudget } = await loadSubject();
  const budget = createRetrievalBudget({ maxFiles: 2, maxTotalBytes: 100 });
  assert.equal(budget.chargeFile(60), true);
  assert.equal(budget.chargeFile(60), false);
  assert.equal(budget.bytesRead, 60, "a refused charge leaves the counters alone");
  assert.equal(budget.chargeFile(40), true);
  assert.equal(budget.fileCount, 2);
  assert.equal(budget.chargeFile(0), false, "the file cap still applies");
});

test("the pass budget caps injected characters separately", async () => {
  const { createRetrievalBudget } = await loadSubject();
  const budget = createRetrievalBudget({ maxInjectedChars: 100 });
  assert.equal(budget.chargeInjected(80), true);
  assert.equal(budget.chargeInjected(30), false);
  assert.equal(budget.chargeInjected(20), true);
});

test("the pass budget expires on its own clock", async () => {
  const { createRetrievalBudget } = await loadSubject();
  let clock = 1000;
  const budget = createRetrievalBudget({ deadlineMs: 50 }, () => clock);
  assert.equal(budget.expired(), false);
  assert.equal(budget.remainingMs(), 50);
  clock = 1060;
  assert.equal(budget.expired(), true);
  assert.equal(budget.remainingMs(), 0);
  assert.equal(budget.chargeFile(1), false);
});
