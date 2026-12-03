// Coordinate ascent over the fusion weights and k, on a train/dev split of the
// mined set, with the curated set as the transfer guardrail.
//
//   node scripts/fit-fusion-weights.mjs [--limit=400] [--sweeps=2]
//
// The ranker fuses 18 signal rankings with S = Σ w_s / (k + rank_s). Uniform
// weights won a one-off comparison, but 18 weights and k are free parameters and
// the mined set is large enough to estimate them (569 tasks, ~30 samples per
// parameter). Selection is by *train* Hit@5, honest reporting on dev, and the
// curated 91-task set is only read at the end — it is the guardrail.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const { createJiti } = await import(pathToFileURL(join(ROOT, "node_modules", "jiti", "lib", "jiti.cjs")).href)
  .then((mod) => (mod.default ?? mod));
const jiti = createJiti(import.meta.url);
const url = (p) => pathToFileURL(join(ROOT, p)).href;
const { retrieveContext } = await jiti.import(url("lib/context-retrieval/retrieve.ts"));
const { parseGoldenSet } = await jiti.import(url("lib/context-retrieval/eval/golden-set.ts"));
const { candidateFeatures, FUSION_SIGNALS, FUSION_PENALTIES, FUSION_K } = await jiti.import(url("lib/context-retrieval/rank.ts"));
const { getProjectFileIndex } = await jiti.import(url("lib/project-file-index.ts"));
const { warmRepoMap } = await jiti.import(url("lib/context-retrieval/repo-map-cache.ts"));
const { warmTokenIndex } = await jiti.import(url("lib/context-retrieval/token-index-cache.ts"));

const flag = (name, fallback) => {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
  return raw === undefined ? fallback : raw;
};
const LIMIT = Number(flag("limit", "569")) || 569;
const SWEEPS = Number(flag("sweeps", "2")) || 2;
const DEV_STRIDE = Number(flag("dev-stride", "5")) || 5;
/** Per-list cap: outside the top 100 a signal contributes < 0.01, which cannot
 * decide a top-five slot. Keeps one evaluation at ~10 ms. */
const LIST_CAP = 100;
const SIGNALS = [...FUSION_SIGNALS];

const index = await getProjectFileIndex(ROOT);
for (let pass = 0; pass < 200; pass++) {
  const r = await warmRepoMap({ cwd: ROOT, files: index.files, maxScanFiles: 400, deadlineMs: 4000 });
  if (r.complete || r.scanned === 0) break;
}
for (let pass = 0; pass < 200; pass++) {
  const r = await warmTokenIndex({ cwd: ROOT, files: index.files, maxFiles: 400, deadlineMs: 20_000 });
  if (r.complete || r.indexed === 0) break;
}

const readSet = (name) => parseGoldenSet(JSON.parse(readFileSync(
  name === "curated"
    ? join(ROOT, "lib/context-retrieval/eval/golden-set.json")
    : join(ROOT, "lib/context-retrieval/eval/golden-set.generated.json"),
  "utf8",
))).set.tasks;

/** Evidence of one task, reduced to what the fusion needs. */
async function collect(tasks) {
  const collected = [];
  for (const task of tasks) {
    let evidence = [];
    await retrieveContext({ cwd: ROOT, prompt: task.prompt, onRankingEvidence: (rows) => { evidence = rows; } });
    if (evidence.length === 0) continue;
    // One entry per fused signal: candidate ordinals in rank order.
    const lists = SIGNALS.map(() => []);
    const rows = evidence.map((row, ordinal) => {
      const features = candidateFeatures(row.signals);
      return { path: row.relativePath, ordinal, features, signals: row.signals };
    });
    SIGNALS.forEach((name, position) => {
      const ordered = rows
        .filter((row) => row.features[name] > 0)
        .sort((a, b) => b.features[name] - a.features[name] || a.path.localeCompare(b.path))
        .slice(0, LIST_CAP);
      lists[position] = ordered.map((row) => row.ordinal);
    });
    const penalty = rows.map((row) => {
      const factor = (name, active) => (active ? FUSION_PENALTIES[name] : 1);
      let value = factor("testFile", row.signals.testFile === true)
        * factor("documentation", row.signals.documentation === true)
        * factor("auxiliary", row.signals.auxiliary === true);
      if (row.signals.lockfile) value *= FUSION_PENALTIES.lockfile;
      return value;
    });
    collected.push({
      id: task.id,
      keys: new Set(task.keyFiles),
      paths: rows.map((row) => row.path),
      explicit: rows.map((row) => row.signals.explicitPath === true),
      penalty,
      lists,
    });
  }
  return collected;
}

/** Mean Hit@5 under one weight vector and k (same rules as rankCandidatesFused). */
function evaluate(tasks, weights, k) {
  let hits = 0;
  for (const task of tasks) {
    const scores = new Float64Array(task.paths.length);
    for (let position = 0; position < task.lists.length; position++) {
      const weight = weights[position];
      if (weight <= 0) continue;
      const list = task.lists[position];
      for (let rank = 0; rank < list.length; rank++) {
        scores[list[rank]] += weight / (k + rank + 1);
      }
    }
    const order = [...task.paths.keys()]
      .filter((ordinal) => scores[ordinal] > 0 || task.explicit[ordinal])
      .map((ordinal) => ({ ordinal, score: scores[ordinal] * task.penalty[ordinal] }))
      .sort((a, b) => Number(task.explicit[b.ordinal]) - Number(task.explicit[a.ordinal])
        || b.score - a.score
        || task.paths[a.ordinal].localeCompare(task.paths[b.ordinal]))
      .slice(0, 5);
    if (order.some((entry) => task.keys.has(task.paths[entry.ordinal]))) hits += 1;
  }
  return hits / tasks.length;
}

const mined = readSet("mined").slice(0, LIMIT);
const SPLITS = Math.max(1, Number(flag("repeat-splits", "1")) || 1);
const GRID = [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3];
const KS = [5, 10, 15, 20, 30, 40];
const current = SIGNALS.map((name) => (name === "declaration" ? 1.5 : 1));
const percent = (value) => `${(value * 100).toFixed(1)}%`;
const mean = (values) => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

console.log(`collecting evidence: ${mined.length} mined tasks`);
const allRows = await collect(mined);
const curatedRows = await collect(readSet("curated"));

/** Coordinate ascent, selecting on the training split only. */
function selectByTrain(trainRows, startWeights, startK) {
  const weights = [...startWeights];
  let k = startK;
  let best = evaluate(trainRows, weights, k);
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    let improved = false;
    for (let position = 0; position < SIGNALS.length; position++) {
      if (SIGNALS[position] === "explicitPath") continue;
      const original = weights[position];
      let localBest = original;
      let localScore = best;
      for (const candidate of GRID) {
        if (candidate === original) continue;
        const trial = [...weights];
        trial[position] = candidate;
        const score = evaluate(trainRows, trial, k);
        if (score > localScore + 1e-9) {
          localScore = score;
          localBest = candidate;
        }
      }
      if (localBest !== original) {
        weights[position] = localBest;
        best = localScore;
        improved = true;
      }
    }
    let bestK = k;
    for (const candidate of KS) {
      const score = evaluate(trainRows, weights, candidate);
      if (score > best + 1e-9) {
        best = score;
        bestK = candidate;
      }
    }
    k = bestK;
    if (!improved) break;
  }
  return { weights, k, train: best };
}

// Repeated hold-out: with SPLITS = DEV_STRIDE each task is in exactly one dev
// set, i.e. 5-fold cross-validation over the same split size as the single run.
const baselineDev = [];
const fittedDev = [];
const found = [];
for (let split = 0; split < SPLITS; split++) {
  const isDev = allRows.map((_unused, position) => (position + split) % DEV_STRIDE === DEV_STRIDE - 1);
  const trainRows = allRows.filter((_unused, position) => !isDev[position]);
  const devRows = allRows.filter((_unused, position) => isDev[position]);
  const baselineScore = evaluate(devRows, current, FUSION_K);
  const fit = selectByTrain(trainRows, current, FUSION_K);
  const fittedScore = evaluate(devRows, fit.weights, fit.k);
  baselineDev.push(baselineScore);
  fittedDev.push(fittedScore);
  found.push(fit);
  console.log(`split ${split + 1}/${SPLITS}: dev current ${percent(baselineScore)} → fitted ${percent(fittedScore)}  k=${fit.k}`);
}

const consensus = SIGNALS.map((_unused, position) => median(found.map((fit) => fit.weights[position])));
const consensusK = median(found.map((fit) => fit.k));
const curatedCurrent = evaluate(curatedRows, current, FUSION_K);
const curatedConsensus = evaluate(curatedRows, consensus, consensusK);
console.log(`dev mean: current ${percent(mean(baselineDev))}  fitted ${percent(mean(fittedDev))}  worst fitted ${percent(Math.min(...fittedDev))}`);
console.log(`weights chosen by at least half the splits:`);
SIGNALS.forEach((name, position) => {
  const values = found.map((fit) => fit.weights[position]);
  const same = values.filter((value) => value === consensus[position]).length;
  if (consensus[position] !== 1) console.log(`  ${name.padEnd(18)} ${consensus[position]}  (${same}/${SPLITS} splits, range ${Math.min(...values)}..${Math.max(...values)})`);
});
console.log(`consensus k: ${consensusK}`);
console.log(`transfer (curated ${curatedRows.length}): current ${percent(curatedCurrent)}  consensus ${percent(curatedConsensus)}`);
const verdict = mean(fittedDev) >= mean(baselineDev) + 0.02 && curatedConsensus >= curatedCurrent - 0.02;
console.log(`verdict: ${verdict ? "STABLE" : "FRAGILE"} (needs mean dev +2 points and transfer no regression)`);
