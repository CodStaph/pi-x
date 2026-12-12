#!/usr/bin/env node
/**
 * AC coverage check (R2.43 of docs/agents/sdd-plus-adoption.md).
 *
 * The spec layer declares acceptance conditions as backticked `AC-xx` tokens
 * (docs/agents/*.md topic notes, the remediation plan's REQ table). Tests
 * reference them in comments or code. This script enforces the bijection
 * between the two sets:
 *
 *   - declared but never referenced by a test  -> block (unless the AC is in
 *     the one-time baseline allowlist, scripts/ac-coverage-baseline.json —
 *    存量 exemptions registered at R2.43, 只减不增);
 *   - referenced by a test but not declared  -> block (fail-closed, no
 *     allowlist in this direction: a test citing an AC the spec never
 *     declared is a broken promise either way);
 *   - a malformed AC token (matches `AC-` but not
 *     `AC-[series letter]<digits><letter>(/<letter>)*`)
 *     -> hard error: the parser refuses to guess what a broken token meant.
 *
 * Usage:
 *   node scripts/check-ac-coverage.mjs
 *   node scripts/check-ac-coverage.mjs --json
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BASELINE_FILE = "scripts/ac-coverage-baseline.json";

/** Spec-layer documents that declare ACs: the topic notes plus the plan doc. */
const SPEC_FILES = [
  ...listDir("docs/agents", ".md"),
  "docs/architecture-remediation-plan.zh-CN.md",
];

/** Well-formed AC token: optional series letter, digits, a letter, /letter list. */
const AC_TOKEN = /^AC-[A-Z]?\d+[a-z](?:\/[a-z])*$/;

/** Expand `AC-01a/b/c/d` into its members; anything else passes through. */
function expandToken(token) {
  if (!token.includes("/")) return [token];
  const head = token.split("/")[0];
  const base = head.replace(/[a-z]$/, "");
  const letters = token.slice(head.length).split("/").filter(Boolean);
  return [head, ...letters.map((letter) => base + letter)];
}

/**
 * Every AC token in a source, plus malformed near-misses. The spec layer
 * declares ACs in tables and prose (backticked or bare); tests reference them
 * in comments. Both forms count, so one extractor serves both callers.
 */
export function extractAcs(source) {
  const declared = new Set();
  const malformed = [];
  for (const match of source.matchAll(/AC-[A-Z]?\d+[a-z](?:\/[a-z])*(?![a-z])|AC-\S+/g)) {
    const token = match[0];
    if (AC_TOKEN.test(token)) {
      for (const part of expandToken(token)) declared.add(part);
    } else {
      malformed.push(token);
    }
  }
  return { declared, malformed };
}

/** Test files: every *.test.mjs in the repo plus everything under test/. */
export function testFiles(rootDir = ROOT) {
  const found = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".test.mjs")) found.add(path);
    }
  };
  walk(join(rootDir, "test"));
  walk(rootDir);
  return [...found].map((path) => relative(rootDir, path).split("\\").join("/"));
}

export function readBaseline(rootDir = ROOT) {
  const path = join(rootDir, BASELINE_FILE);
  if (!existsSync(path)) return { acs: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return { acs: parsed?.acs ?? [] };
  } catch (error) {
    throw new Error(`${BASELINE_FILE} is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * The coverage diff. `ok: false` means a declared AC has no test reference
 * (outside the baseline) or a test cites an AC no spec declares.
 */
export function checkAcCoverage({ rootDir = ROOT, baseline } = {}) {
  const allowed = new Set((baseline ?? readBaseline(rootDir)).acs);

  const declared = new Set();
  const malformed = [];
  for (const file of SPEC_FILES) {
    const source = readFileSync(join(rootDir, file), "utf8");
    const { declared: fileDeclared, malformed: fileMalformed } = extractAcs(source);
    for (const token of fileMalformed) malformed.push({ file, token });
    for (const ac of fileDeclared) declared.add(ac);
  }

  const referenced = new Set();
  for (const file of testFiles(rootDir)) {
    const source = readFileSync(join(rootDir, file), "utf8");
    const { declared: fileDeclared } = extractAcs(source);
    for (const ac of fileDeclared) referenced.add(ac);
  }

  const uncovered = [...declared].filter((ac) => !referenced.has(ac) && !allowed.has(ac));
  const undeclared = [...referenced].filter((ac) => !declared.has(ac));

  return { declared: declared.size, referenced: referenced.size, uncovered, undeclared, malformed };
}

function listDir(dir, suffix) {
  const base = join(ROOT, dir);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(suffix))
    .map((e) => `${dir}/${e.name}`);
}

function main(argv) {
  const json = argv.includes("--json");
  const { declared, referenced, uncovered, undeclared, malformed } = checkAcCoverage();

  if (malformed.length > 0) {
    // Fail-closed: a token that looks like an AC but does not parse is a spec
    // bug, not a coverage gap. Refuse to report anything until it is fixed.
    console.error(`check-ac: ${malformed.length} malformed AC token(s)\n`);
    for (const { file, token } of malformed) console.error(`- ${file}  ${token}`);
    console.error("Fix the token (AC-[series letter]<digits><letter>[/<letter>]...), or remove the backticks.");
    return 1;
  }

  const blocked = uncovered.length + undeclared.length;
  if (json) {
    process.stdout.write(JSON.stringify({ declared, referenced, uncovered, undeclared }, null, 2) + "\n");
    return blocked === 0 ? 0 : 1;
  }

  if (blocked === 0) {
    console.log(`check-ac: ${declared} declared, ${referenced} referenced by tests, coverage complete.`);
    return 0;
  }

  if (uncovered.length > 0) {
    console.error(`check-ac: ${uncovered.length} declared AC(s) no test references\n`);
    for (const ac of uncovered) console.error(`- ${ac}`);
    console.error("Either a test references the AC, or the AC joins the baseline allowlist with a reason.");
  }
  if (undeclared.length > 0) {
    console.error(`\ncheck-ac: ${undeclared.length} test-referenced AC(s) no spec declares\n`);
    for (const ac of undeclared) console.error(`- ${ac}`);
    console.error("The test cites an AC the spec layer never declared; fix one side.");
  }
  return 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
