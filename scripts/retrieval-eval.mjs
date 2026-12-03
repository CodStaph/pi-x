#!/usr/bin/env node
/**
 * Golden-set evaluation for the deterministic retriever (phase 2 of
 * docs/agents/context-retrieval-security-plan.md).
 *
 * Runs lib/context-retrieval/retrieve.ts over every task in a golden set and
 * reports Hit@5 plus latency, split by task kind.
 *
 *   node scripts/retrieval-eval.mjs                       # curated 50-task set
 *   node scripts/retrieval-eval.mjs --set=git-history     # ~600 mined tasks
 *   node scripts/retrieval-eval.mjs --set=path/to/set.json
 *   node scripts/retrieval-eval.mjs --repeat=3            # median of three runs per task
 *   node scripts/retrieval-eval.mjs --json                # machine-readable
 *   node scripts/retrieval-eval.mjs --verbose             # every task's top 5
 *
 * The curated set is the historical number every note in
 * docs/agents/context-retrieval.md quotes; the git-history set is the one with a
 * confidence interval narrow enough to accept or reject a change. It is built by
 * `npm run build:retrieval-set`.
 *
 * Nothing is injected into a prompt here: this is a measurement, not a feature.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const K = 5;
/** The curve reported beside the gate: how far down the answer sits. */
const CURVE = [1, 3, 5, 10, 20];
const GATE = 0.8;

const { createJiti } = await import(pathToFileURL(join(ROOT, "node_modules", "jiti", "lib", "jiti.cjs")).href)
  .then((mod) => (mod.default ?? mod));
const jiti = createJiti(import.meta.url);
const moduleUrl = (relativePath) => pathToFileURL(join(ROOT, relativePath)).href;
const { retrieveContext } = await jiti.import(moduleUrl("lib/context-retrieval/retrieve.ts"));
const { parseGoldenSet, recallAtK, hitAtK } = await jiti.import(moduleUrl("lib/context-retrieval/eval/golden-set.ts"));
const { declarationMatches } = await jiti.import(moduleUrl("lib/context-retrieval/text-evidence.ts"));
const { extractDeclarationLines } = await jiti.import(moduleUrl("lib/context-retrieval/repo-map.ts"));
const { parseRetrievalQuery } = await jiti.import(moduleUrl("lib/context-retrieval/query-terms.ts"));

const verbose = process.argv.includes("--verbose");
const json = process.argv.includes("--json");
const setArg = process.argv.find((arg) => arg.startsWith("--set="))?.split("=").slice(1).join("=") ?? "curated";
const repeatArg = process.argv.find((arg) => arg.startsWith("--repeat="));
/** Runs per task; the deadline makes a single run jittery by a few points. */
const REPEAT = Math.max(1, Number.parseInt(repeatArg?.split("=")[1] ?? "1", 10) || 1);

// --compare measures the auxiliary rerank beside the deterministic order, so a
// local model can be judged before anything is injected into a prompt.
const flag = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const COMPARE = process.argv.includes("--compare");
const AUX_ENDPOINT = flag("aux-endpoint") ?? process.env.PI_RETRIEVAL_AUX_ENDPOINT;
const AUX_MODEL = flag("aux-model") ?? process.env.PI_RETRIEVAL_AUX_MODEL ?? "";
const AUX_TIMEOUT = Number.parseInt(flag("aux-timeout") ?? "2000", 10) || 2000;
/** `order` asks the model to rank the shortlist; `promote` asks it to pick one. */
const AUX_STRATEGY = flag("aux-strategy") ?? "order";
/** Sending code is a larger consent than sending paths; opt in explicitly. */
const AUX_EXCERPTS = process.argv.includes("--aux-excerpts");
const AUX_EXCERPT_COUNT = Number.parseInt(flag("aux-excerpt-count") ?? "12", 10) || 12;
const AUX_EXCERPT_CHARS = Number.parseInt(flag("aux-excerpt-chars") ?? "600", 10) || 600;
let attachCandidateExcerpts = null;

let auxiliaryRanker = null;
let auxiliarySetup = "deterministic only";
let toAuxiliaryCandidates = null;
let orderByAuxiliary = null;
if (COMPARE) {
  if (!AUX_ENDPOINT) {
    auxiliarySetup = "skipped: --compare needs --aux-endpoint=http://127.0.0.1:PORT/v1";
  } else {
    const { createOpenAiRanker, createOpenAiPicker } = await jiti.import(moduleUrl("lib/context-retrieval/auxiliary-model.ts"));
    const { isLoopbackEndpoint } = await jiti.import(moduleUrl("lib/context-retrieval/retrieval-settings.ts"));
    const allowRemote = process.argv.includes("--allow-remote");
    const loopback = isLoopbackEndpoint(AUX_ENDPOINT);
    const createRanker = AUX_STRATEGY === "promote" ? createOpenAiPicker : createOpenAiRanker;
    auxiliaryRanker = createRanker({
      provider: loopback || allowRemote ? "local" : "remote",
      endpoint: AUX_ENDPOINT,
      model: AUX_MODEL,
      timeoutMs: AUX_TIMEOUT,
      allowRemote,
    });
    const shadow = await jiti.import(moduleUrl("lib/context-retrieval/shadow.ts"));
    toAuxiliaryCandidates = shadow.toAuxiliaryCandidates;
    attachCandidateExcerpts = shadow.attachCandidateExcerpts;
    orderByAuxiliary = (await jiti.import(moduleUrl("lib/context-retrieval/auxiliary-model.ts"))).orderByAuxiliary;
    auxiliarySetup = `${AUX_ENDPOINT}${AUX_MODEL ? ` · ${AUX_MODEL}` : ""} · ${AUX_STRATEGY}${AUX_EXCERPTS ? " · excerpts" : ""}`;
  }
}

const { warmRepoMap } = await jiti.import(moduleUrl("lib/context-retrieval/repo-map-cache.ts"));
const { warmTokenIndex } = await jiti.import(moduleUrl("lib/context-retrieval/token-index-cache.ts"));
const { getProjectFileIndex } = await jiti.import(moduleUrl("lib/project-file-index.ts"));
{
  // Build both indexes in bounded slices until they cover the listing (or give
  // up). The measurement must not depend on how far a background pass got.
  const index = await getProjectFileIndex(ROOT);
  const files = index.files;
  for (let pass = 0; pass < 200; pass++) {
    const result = await warmRepoMap({ cwd: ROOT, files, maxScanFiles: 400, deadlineMs: 4000 });
    if (result.complete || result.scanned === 0) {
      if (!process.argv.includes("--json")) {
        console.log(`repo map: ${result.complete ? "complete" : "partial"} (${files.length} files listed)`);
      }
      break;
    }
  }
  for (let pass = 0; pass < 200; pass++) {
    const result = await warmTokenIndex({ cwd: ROOT, files, maxFiles: 400, deadlineMs: 20_000 });
    if (result.complete) {
      if (!process.argv.includes("--json")) console.log(`token index: complete (${files.length} files listed)`);
      break;
    }
    if (result.indexed === 0) {
      if (!process.argv.includes("--json")) console.log("token index: gave up (no files indexed)");
      break;
    }
  }
}

/**
 * `curated` is the hand-written 50-task set; `git-history` is the generated one
 * (`npm run build:retrieval-set`); anything else is a path to a set file.
 */
function readSetFile() {
  if (setArg === "curated") return join(ROOT, "lib", "context-retrieval", "eval", "golden-set.json");
  if (setArg === "git-history") {
    return join(ROOT, "lib", "context-retrieval", "eval", "golden-set.generated.json");
  }
  return setArg;
}
const setPath = readSetFile();
let setSource;
try {
  setSource = readFileSync(setPath, "utf8");
} catch {
  console.error(`cannot read the set at ${setPath}${setArg === "git-history" ? "\nbuild it first: npm run build:retrieval-set" : ""}`);
  process.exit(2);
}
const validation = parseGoldenSet(JSON.parse(setSource));
if (!validation.ok) {
  console.error(`golden set is invalid (${setPath}):\n` + validation.errors.join("\n"));
  process.exit(2);
}

const runs = [];
for (const task of validation.set.tasks) {
  // Take the median run for each task so one slow grep does not decide the
  // measurement; the metrics are booleans, so a median over repeats is a
  // majority vote.
  const attempts = [];
  for (let attempt = 0; attempt < REPEAT; attempt++) {
    const startedAt = performance.now();
    const result = await retrieveContext({ cwd: ROOT, prompt: task.prompt, candidateLimit: 20 });
    attempts.push({ result, elapsed: performance.now() - startedAt });
  }
  attempts.sort((a, b) => a.elapsed - b.elapsed);
  const { result, elapsed } = attempts[Math.floor(attempts.length / 2)];
  const rankedPaths = result.candidates.map((candidate) => candidate.relativePath);
  const curve = Object.fromEntries(CURVE.map((k) => [k, hitAtK(rankedPaths, task.keyFiles, k)]));
  const snippetPaths = [...new Set(result.snippets.map((snippet) => snippet.relativePath))];
  // Snippet order is injection order: the model reads the first one first.
  const snippetCurve = Object.fromEntries(CURVE.map((k) => [k, hitAtK(snippetPaths, task.keyFiles, k)]));

  // Optional auxiliary pass over the same candidates: it only reorders, it can
  // never add a path the deterministic run did not produce.
  let auxiliary = null;
  if (auxiliaryRanker) {
    const candidates = AUX_EXCERPTS
      ? await attachCandidateExcerpts({ cwd: ROOT, candidates: toAuxiliaryCandidates(result), maxCandidates: AUX_EXCERPT_COUNT, excerptChars: AUX_EXCERPT_CHARS })
      : toAuxiliaryCandidates(result);
    const answer = await auxiliaryRanker({ prompt: task.prompt, candidates, timeoutMs: AUX_TIMEOUT });
    const ordered = answer.ok
      ? orderByAuxiliary(result.candidates, new Map(candidates.map((c) => [c.path, c.id])), answer.ids)
        .map((entry) => entry.relativePath)
      : null;
    auxiliary = { ok: answer.ok, reason: answer.reason, durationMs: answer.durationMs, ordered };
  }
  // Does the snippet show the *declaration* the request is about, not just the
  // file? The anchor is the same one the pipeline would use; the metric is
  // measured independently of the pipeline's own window choice.
  const declaration = declarationCoverage(task, result.snippets);
  runs.push({
    id: task.id,
    declaration,
    id_for_debug: task.id,
    kind: task.kind,
    hit: hitAtK(rankedPaths, task.keyFiles, K),
    curve,
    recall: recallAtK(rankedPaths, task.keyFiles, K),
    snippetHit: hitAtK(snippetPaths, task.keyFiles, K),
    snippetCurve,
    injectedChars: result.stats.injectedChars,
    snippets: result.snippets.length,
    missing: task.keyFiles.filter((keyFile) => !rankedPaths.slice(0, K).includes(keyFile)),
    top: rankedPaths.slice(0, K),
    candidates: result.candidates.length,
    contentSource: result.stats.contentSource,
    snippets: result.snippets.length,
    ms: elapsed,
    timedOut: result.stats.timedOut,
    auxiliaryHit: auxiliary?.ordered ? hitAtK(auxiliary.ordered, task.keyFiles, K) : null,
    auxiliaryTop: auxiliary?.ordered ? auxiliary.ordered.slice(0, K) : [],
    auxiliaryOk: auxiliary?.ok ?? null,
    auxiliaryReason: auxiliary?.reason ?? null,
    auxiliaryMs: auxiliary?.durationMs ?? 0,
    truncated: result.stats.truncated,
  });
}

const mean = (values) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);
/**
 * Whether the injected snippets contain the declaration a key file declares for
 * this request, and whether they contain the file at all.
 *
 * `relevant` is false when no key file declares anything matching the request —
 * those tasks cannot be judged this way and are left out of the denominator.
 */
function declarationCoverage(task, snippets) {
  for (const keyFile of task.keyFiles) {
    let content;
    try {
      content = readFileSync(join(ROOT, keyFile), "utf8");
    } catch {
      continue;
    }
    // The request's *parsed* terms — the words a reader would say the request is
    // about — not the raw prompt, which also contains "half", "typed" and other
    // fragments that match nothing a human would call the answer.
    const query = parseRetrievalQuery(task.prompt);
    const [best] = declarationMatches(content, [
      ...query.keywords, ...query.symbols, ...query.filenames, ...query.paths,
    ]);
    if (!best) continue;
    const fileSnippets = snippets.filter((snippet) => snippet.relativePath === keyFile);
    const covered = fileSnippets.some((snippet) => snippet.startLine <= best.line && best.line <= snippet.endLine);
    // How much of the declaration's own *body* is inside the injection: from the
    // declaration line to the next declaration (or 60 lines), i.e. "does the model
    // see the function, or only its first line".
    const declarations = extractDeclarationLines(content);
    const next = declarations.map((entry) => entry.line).filter((line) => line > best.line).sort((a, b) => a - b)[0];
    const totalLines = content.split(String.fromCharCode(10)).length;
    const regionEnd = Math.min(next ? next - 1 : best.line + 59, best.line + 59, totalLines);
    const region = Math.max(1, regionEnd - best.line + 1);
    let inside = 0;
    for (let line = best.line; line <= regionEnd; line++) {
      if (fileSnippets.some((snippet) => snippet.startLine <= line && line <= snippet.endLine)) inside += 1;
    }
    return { relevant: true, inFile: fileSnippets.length > 0, covered, line: best.line, regionCoverage: inside / region };
  }
  return { relevant: false, inFile: false, covered: false, line: 0, regionCoverage: 0 };
}

/**
 * 95% Wilson interval for a proportion. The golden set is small, so the honest
 * way to report a pass rate is with the interval it was measured with: at 50
 * tasks one task is two points, and a raw percentage hides that.
 */
const wilson = (proportion, n, z = 1.96) => {
  if (n === 0) return { low: 0, high: 0, halfWidth: 0 };
  const denominator = 1 + (z * z) / n;
  const centre = (proportion + (z * z) / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((proportion * (1 - proportion)) / n + (z * z) / (4 * n * n))) / denominator;
  return { low: Math.max(0, centre - margin), high: Math.min(1, centre + margin), halfWidth: margin };
};
const quantile = (values, q) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
};

/**
 * Compare the deterministic order with the auxiliary one.
 *
 * `agreementAt5` is how much of the deterministic top five the model kept in its
 * own top five; the two hit rates say which order actually found the annotated
 * file. A model that agrees every time adds latency and nothing else.
 */
function summarizeAuxiliary(taskRuns) {
  const answered = taskRuns.filter((run) => run.auxiliaryOk === true);
  const failures = {};
  for (const run of taskRuns) {
    if (run.auxiliaryOk !== false) continue;
    const reason = run.auxiliaryReason ?? "unknown";
    failures[reason] = (failures[reason] ?? 0) + 1;
  }
  const agreement = answered.map((run) =>
    run.auxiliaryTop.filter((line) => run.top.includes(line)).length / K);
  const subset = answered.length === 0
    ? null
    : {
      tasks: answered.length,
      deterministicHitAt5: mean(answered.map((run) => run.hit)),
      auxiliaryHitAt5: mean(answered.map((run) => run.auxiliaryHit ?? 0)),
    };
  return {
    configured: Boolean(auxiliaryRanker),
    setup: auxiliarySetup,
    tasks: taskRuns.length,
    answered: answered.length,
    hitAt5: answered.length === 0 ? null : mean(answered.map((run) => run.auxiliaryHit ?? 0)),
    agreementAt5: answered.length === 0 ? null : mean(agreement),
    meanMs: answered.length === 0 ? null : mean(answered.map((run) => run.auxiliaryMs)),
    subset,
    failures,
  };
}

const byKind = new Map();
for (const run of runs) {
  const bucket = byKind.get(run.kind) ?? [];
  bucket.push(run);
  byKind.set(run.kind, bucket);
}

const hitRate = mean(runs.map((run) => run.hit));
const interval = wilson(hitRate, runs.length);
const report = {
  set: setArg,
  setPath,
  /** Which content path answered, per task (index / grep / walk / none). */
  contentSources: runs.reduce((counts, run) => {
    counts[run.contentSource] = (counts[run.contentSource] ?? 0) + 1;
    return counts;
  }, {}),
  tasks: runs.length,
  hitAt5: hitRate,
  hitAt5Confidence: { low: interval.low, high: interval.high, halfWidth: interval.halfWidth },
  /** One task's weight in the score, so readers can judge a difference. */
  pointsPerTask: runs.length > 0 ? 100 / runs.length : 0,
  /** Hit@k for k in CURVE: the ranking curve, not just the gate. */
  hitCurve: Object.fromEntries(CURVE.map((k) => [k, mean(runs.map((run) => run.curve[k]))])),
  recallAt5: mean(runs.map((run) => run.recall)),
  snippetHitAt5: mean(runs.map((run) => run.snippetHit)),
  /** Of the tasks whose key file declares something matching the request: */
  declaration: (() => {
    const relevant = runs.filter((run) => run.declaration.relevant);
    const fileIn = relevant.filter((run) => run.declaration.inFile);
    return {
      tasks: relevant.length,
      inInjection: fileIn.length,
      covered: fileIn.filter((run) => run.declaration.covered).length,
      /** Mean share of the declaration's body lines that are inside the injection. */
      regionCoverage: fileIn.length === 0
        ? 0
        : fileIn.reduce((sum, run) => sum + run.declaration.regionCoverage, 0) / fileIn.length,
      /** Share of relevant tasks whose snippet shows the declaration. */
      coveredShare: relevant.length === 0 ? 0 : fileIn.filter((run) => run.declaration.covered).length / relevant.length,
    };
  })(),
  /** The same curve over *what actually reaches the prompt* (snippet order). */
  snippetCurve: Object.fromEntries(CURVE.map((k) => [k, mean(runs.map((run) => run.snippetCurve[k]))])),
  /** How much of the 24 000-character injection budget one turn uses. */
  injectedChars: {
    mean: mean(runs.map((run) => run.injectedChars)),
    p95: quantile(runs.map((run) => run.injectedChars), 0.95),
    max: Math.max(0, ...runs.map((run) => run.injectedChars)),
    snippetsMean: mean(runs.map((run) => run.snippets)),
  },
  gate: GATE,
  passes: hitRate >= GATE,
  latencyMs: {
    p50: quantile(runs.map((run) => run.ms), 0.5),
    p95: quantile(runs.map((run) => run.ms), 0.95),
    max: Math.max(...runs.map((run) => run.ms)),
  },
  byKind: [...byKind].map(([kind, bucket]) => ({
    kind,
    tasks: bucket.length,
    hitAt5: mean(bucket.map((run) => run.hit)),
    p95Ms: quantile(bucket.map((run) => run.ms), 0.95),
  })),
  timedOut: runs.filter((run) => run.timedOut).map((run) => run.id),
  auxiliary: summarizeAuxiliary(runs),
  /** Tasks that were ranked but produced no snippet at all (deadline or budget). */
  zeroSnippetTasks: runs.filter((run) => run.snippets === 0).map((run) => run.id),
  failures: runs.filter((run) => run.hit < 1).map((run) => ({
    id: run.id,
    missing: run.missing,
    top: run.top,
  })),
};

if (json) {
  console.log(JSON.stringify({ ...report, runs }, null, 2));
} else {
  console.log(`set: ${report.set} (${report.tasks} tasks)`);
  console.log(`Hit@${K}:      ${(report.hitAt5 * 100).toFixed(1)}%  (gate ${(GATE * 100).toFixed(0)}%) ${report.passes ? "PASS" : "FAIL"}`);
  console.log(`  95% interval ${(report.hitAt5Confidence.low * 100).toFixed(1)}–${(report.hitAt5Confidence.high * 100).toFixed(1)}%  ·  1 task = ${report.pointsPerTask.toFixed(1)} points`);
  console.log(`Hit curve:  ${CURVE.map((k) => `@${k} ${(report.hitCurve[k] * 100).toFixed(1)}%`).join("  ")}`);
  console.log(`Recall@${K}:   ${(report.recallAt5 * 100).toFixed(1)}%  (informational)`);
  console.log(`snippet H@${K}: ${(report.snippetHitAt5 * 100).toFixed(1)}%  (informational)`);
  console.log(`  snippet curve: ${CURVE.map((k) => `@${k} ${(report.snippetCurve[k] * 100).toFixed(1)}%`).join("  ")}`);
  console.log(`  declaration: ${report.declaration.covered}/${report.declaration.tasks} relevant tasks show it (${(report.declaration.coveredShare * 100).toFixed(1)}%), body ${(report.declaration.regionCoverage * 100).toFixed(1)}% inside, key file injected in ${report.declaration.inInjection}`);
  console.log(`  injected: mean ${report.injectedChars.mean.toFixed(0)} chars in ${report.injectedChars.snippetsMean.toFixed(1)} snippets  (p95 ${report.injectedChars.p95.toFixed(0)}, max ${report.injectedChars.max.toFixed(0)})`);
  console.log(`latency:    p50 ${report.latencyMs.p50.toFixed(0)}ms  p95 ${report.latencyMs.p95.toFixed(0)}ms  max ${report.latencyMs.max.toFixed(0)}ms`);
  for (const kind of report.byKind) {
    console.log(`  ${kind.kind.padEnd(9)} ${kind.tasks.toString().padStart(2)} tasks  Hit@${K} ${(kind.hitAt5 * 100).toFixed(1)}%  p95 ${kind.p95Ms.toFixed(0)}ms`);
  }
  if (report.timedOut.length > 0) console.log(`timed out: ${report.timedOut.join(", ")}`);
  if (report.zeroSnippetTasks.length > 0) console.log(`no snippets: ${report.zeroSnippetTasks.join(", ")}`);
  console.log(`content: ${Object.entries(report.contentSources).map(([source, count]) => `${source} ${count}`).join(", ")}`);
  const aux = report.auxiliary;
  if (aux.configured) {
    console.log(`aux ranker: ${aux.setup}`);
    if (aux.answered === 0) {
      console.log(`  no answers (${JSON.stringify(aux.failures)}); deterministic order stands`);
    } else {
      console.log(`  Hit@${K}: ${((aux.hitAt5 ?? 0) * 100).toFixed(1)}%  (deterministic ${(report.hitAt5 * 100).toFixed(1)}%)`);
      console.log(`  agreement@${K}: ${((aux.agreementAt5 ?? 0) * 100).toFixed(1)}%  mean ${(aux.meanMs ?? 0).toFixed(0)} ms  answered ${aux.answered}/${aux.tasks}`);
      if (aux.subset) {
        console.log(`  same ${aux.subset.tasks} tasks: deterministic ${(aux.subset.deterministicHitAt5 * 100).toFixed(1)}%  auxiliary ${(aux.subset.auxiliaryHitAt5 * 100).toFixed(1)}%`);
      }
      if (Object.keys(aux.failures).length > 0) console.log(`  failures: ${JSON.stringify(aux.failures)}`);
    }
  } else if (COMPARE) {
    console.log(`aux ranker: ${auxiliarySetup}`);
  }
  if (verbose) {
    for (const run of runs) {
      console.log(`\n${run.id} [${run.kind}] R@${K}=${run.recall.toFixed(2)} ${run.snippets} snippets ${run.ms.toFixed(0)}ms`);
      for (const line of run.top) console.log(`  hit  ${line}`);
      for (const line of run.missing) console.log(`  miss ${line}`);
    }
  } else if (report.failures.length > 0) {
    console.log(`\n${report.failures.length} task(s) with no key file in the top ${K}:`);
    for (const failure of report.failures) {
      console.log(`  ${failure.id} missing: ${failure.missing.join(", ")}`);
    }
  }
}
process.exit(report.passes ? 0 : 1);
