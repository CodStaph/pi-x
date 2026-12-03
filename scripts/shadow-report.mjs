#!/usr/bin/env node
/**
 * Summarise the phase-3 shadow log.
 *
 *   node scripts/shadow-report.mjs                  # the log on this machine
 *   node scripts/shadow-report.mjs --path=other.jsonl
 *   node scripts/shadow-report.mjs --json           # machine-readable
 *   node scripts/shadow-report.mjs --verbose        # recent runs, one line each
 *
 * The log is written by `createRetrievalShadowExtension()` while the switch in
 * Settings › General says "shadow": retrieval runs on every real prompt, the
 * prompt is untouched, and one line records what *would* have been injected.
 * That is the only source of evidence about real prompts — the golden sets are
 * a proxy for them — so this script reports the two numbers that decide whether
 * `on` is worth flipping:
 *
 * - how often the deterministic top five was produced at all (empty snippets,
 *   timeouts, and the retrieval time it cost), and
 * - how often the auxiliary rerank agreed with it (only meaningful when a model
 *   is configured; `provider: none` is the default).
 *
 * No prompt text and no file content is in the log: a path, a mode, counts and
 * timings. This script prints the same.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const { createJiti } = await import(pathToFileURL(join(ROOT, "node_modules", "jiti", "lib", "jiti.cjs")).href)
  .then((module) => (module.default ?? module));
const jiti = createJiti(import.meta.url);
const { shadowLogPath, summarizeShadowRecords } = await jiti
  .import(pathToFileURL(join(ROOT, "lib/context-retrieval/shadow.ts")).href);

const flag = (name, fallback = "") =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=") ?? fallback;
const json = process.argv.includes("--json");
const verbose = process.argv.includes("--verbose");
const limit = Math.max(1, Number.parseInt(flag("limit", "20"), 10) || 20);
const logPath = flag("path") || shadowLogPath();

if (!existsSync(logPath)) {
  console.error(`no shadow log at ${logPath}`);
  console.error("turn the switch to \"shadow\" in Settings › General, then use the app for a while");
  process.exit(1);
}

const records = [];
let malformed = 0;
for (const line of readFileSync(logPath, "utf8").split("\n")) {
  const trimmed = line.trim();
  if (trimmed === "") continue;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && parsed.retrieval) records.push(parsed);
    else malformed += 1;
  } catch {
    // A torn last line is what a crash mid-write looks like; count it, never fail.
    malformed += 1;
  }
}

if (records.length === 0) {
  console.error(`no usable records in ${logPath} (${malformed} malformed)`);
  process.exit(1);
}

const summary = summarizeShadowRecords(records);
const modes = records.reduce((counts, record) => {
  counts[record.mode] = (counts[record.mode] ?? 0) + 1;
  return counts;
}, {});
const providers = records.reduce((counts, record) => {
  const provider = record.provider ?? "none";
  counts[provider] = (counts[provider] ?? 0) + 1;
  return counts;
}, {});
const percent = (value) => `${(value * 100).toFixed(1)}%`;
const mean = (value) => (Number.isFinite(value) ? value.toFixed(0) : "0");

const report = {
  path: logPath,
  ...summary,
  malformed,
  modes,
  providers,
  /** Share of runs whose retrieval produced no snippet at all. */
  emptySnippetShare: summary.emptySnippets / summary.records,
  first: records[0]?.at ?? null,
  last: records[records.length - 1]?.at ?? null,
};

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`shadow log: ${logPath}`);
  console.log(`records: ${report.records}${malformed > 0 ? ` (${malformed} malformed lines skipped)` : ""}  modes ${JSON.stringify(modes)}  providers ${JSON.stringify(providers)}`);
  console.log(`window: ${report.first} … ${report.last}`);
  console.log(`retrieval: mean ${mean(summary.meanRetrievalMs)} ms, timed out ${summary.timedOut}, no snippets ${summary.emptySnippets} (${percent(report.emptySnippetShare)})`);
  if (summary.answered === 0) {
    console.log("auxiliary rerank: never answered (expected while provider is none)");
    if (Object.keys(summary.modelFailures).length > 0) console.log(`  failures: ${JSON.stringify(summary.modelFailures)}`);
  } else {
    console.log(`auxiliary rerank: answered ${summary.answered}/${summary.records}, agreement@5 ${percent(summary.meanAgreementAt5)}, mean ${mean(summary.meanAuxiliaryMs)} ms`);
    if (Object.keys(summary.modelFailures).length > 0) console.log(`  failures: ${JSON.stringify(summary.modelFailures)}`);
  }
  if (verbose) {
    console.log("\nrecent runs:");
    for (const record of records.slice(-limit)) {
      const where = record.deterministicTop?.[0] ?? "(nothing)";
      console.log(`  ${record.at}  ${mean(record.retrieval.durationMs)}ms  ${record.retrieval.snippets} snippets  ${record.retrieval.injectedChars} chars  top=${where}`);
    }
  }
}
