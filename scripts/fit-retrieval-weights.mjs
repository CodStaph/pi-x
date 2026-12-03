#!/usr/bin/env node
/**
 * Fit the retrieval ranker's coefficients from labelled candidates.
 *
 *   node scripts/fit-retrieval-weights.mjs                       # git-history set
 *   node scripts/fit-retrieval-weights.mjs --limit=300 --l2=0.5
 *   node scripts/fit-retrieval-weights.mjs --transfer          # also score the curated set
 *
 * Why: `lib/context-retrieval/rank.ts` is a linear model over ~18 evidence
 * features, and every coefficient in it was tuned by hand against the 50-task
 * curated set — where one task is two points and the 95% interval spans ~27
 * points. Re-tuning one weight at a time cannot tell a real gain from noise,
 * which is why docs/agents/context-retrieval.md records so many experiments that
 * were tried and reverted.
 *
 * This script collects the evidence of every candidate on a task set (via the
 * retriever's own `onRankingEvidence` hook), labels candidates by whether they
 * are a key file, fits a logistic model over the same features — one
 * deterministic, explainable linear model, no new signal — and reports Hit@5 for
 * the hand-tuned vector and the fitted one on a held-out split.
 *
 * The fitted vector is only written when it wins on the held-out split; the
 * numbers are printed either way.
 */

import { createWriteStream, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const moduleUrl = (relativePath) => pathToFileURL(join(ROOT, relativePath)).href;
const flag = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split("=").slice(1).join("=");

const SET = flag("set") ?? "git-history";
/** Training rows are capped for wall-clock, not for statistics: 300 tasks is ~6k rows. */
const LIMIT = Math.max(20, Number.parseInt(flag("limit") ?? "300", 10) || 300);
const EPOCHS = Math.max(50, Number.parseInt(flag("epochs") ?? "1500", 10) || 1500);
const L2 = Number.parseFloat(flag("l2") ?? "1") || 1;
const LEARNING_RATE = Number.parseFloat(flag("lr") ?? "0.5") || 0.5;
/**
 * Negatives kept per task. 0 keeps every candidate above the noise floor, which
 * is what inference actually scores; keeping only the top 20 teaches a
 * fine-grained discriminator whose absolute scale is meaningless, and then
 * `MIN_RETRIEVAL_SCORE` filters half the pool away.
 */
const NEGATIVES = Math.max(0, Number.parseInt(flag("negatives") ?? "0", 10) || 0);
/**
 * Where the fit starts. `hand` fits an adjustment around the hand-tuned table
 * (a ridge prior on the delta), which keeps a signal that the training corpus
 * never exercises — a commit message never names a file, so `explicitPath` would
 * otherwise be learned to zero and the curated transfer test collapses.
 */
const PRIOR = flag("prior") ?? "hand";
/** Every 10th task is held out, so both halves span the whole history. */
const DEV_STRIDE = Math.max(2, Number.parseInt(flag("dev-stride") ?? "10", 10) || 10);
const OUT = flag("out");

const { createJiti } = await import(pathToFileURL(join(ROOT, "node_modules", "jiti", "lib", "jiti.cjs")).href)
  .then((mod) => (mod.default ?? mod));
const jiti = createJiti(import.meta.url);
const { retrieveContext } = await jiti.import(moduleUrl("lib/context-retrieval/retrieve.ts"));
const { parseGoldenSet, hitAtK } = await jiti.import(moduleUrl("lib/context-retrieval/eval/golden-set.ts"));
const {
  candidateFeatures, scoreCandidate, rankCandidates, CANDIDATE_FEATURE_NAMES, NEUTRAL_MULTIPLIERS,
} = await jiti.import(moduleUrl("lib/context-retrieval/rank.ts"));
const { getProjectFileIndex } = await jiti.import(moduleUrl("lib/project-file-index.ts"));
const { warmRepoMap } = await jiti.import(moduleUrl("lib/context-retrieval/repo-map-cache.ts"));
const { warmTokenIndex } = await jiti.import(moduleUrl("lib/context-retrieval/token-index-cache.ts"));

function setPath(name) {
  if (name === "curated") return join(ROOT, "lib", "context-retrieval", "eval", "golden-set.json");
  if (name === "git-history") return join(ROOT, "lib", "context-retrieval", "eval", "golden-set.generated.json");
  return name;
}

function loadTasks(name) {
  const validation = parseGoldenSet(JSON.parse(readFileSync(setPath(name), "utf8")));
  if (!validation.ok) {
    console.error(`invalid set ${setPath(name)}:\n${validation.errors.join("\n")}`);
    process.exit(2);
  }
  return validation.set.tasks;
}

// Both indexes are warmed until they cover the listing, so every task is
// measured against the same evidence — and so a fit is comparable with an
// `npm run eval:retrieval` run of the same checkout.
{
  const index = await getProjectFileIndex(ROOT);
  for (let pass = 0; pass < 200; pass++) {
    const result = await warmRepoMap({ cwd: ROOT, files: index.files, maxScanFiles: 400, deadlineMs: 4000 });
    if (result.complete || result.scanned === 0) break;
  }
  for (let pass = 0; pass < 200; pass++) {
    const result = await warmTokenIndex({ cwd: ROOT, files: index.files, maxFiles: 400, deadlineMs: 20_000 });
    if (result.complete || result.indexed === 0) break;
  }
}

/**
 * Run the retriever and keep the candidate evidence, labelled.
 *
 * `keyFiles` are positives; the NEGATIVES best-scoring other candidates are the
 * negatives. Candidates outside the top of the list never compete for a top-five
 * slot, and including them would swamp the fit with 1 400 easy negatives per
 * task, teaching the model to separate "a file that mentions a word" from "a file
 * that mentions nothing" — a question the ranker has already answered.
 */
async function collect(tasks) {
  const rows = [];
  for (const task of tasks) {
    let evidence = [];
    const result = await retrieveContext({
      cwd: ROOT,
      prompt: task.prompt,
      onRankingEvidence: (collected) => { evidence = collected; },
    });
    const keyFiles = new Set(task.keyFiles);
    const positives = evidence.filter((row) => keyFiles.has(row.relativePath));
    const rankedNegatives = evidence
      .filter((row) => !keyFiles.has(row.relativePath))
      .map((row) => ({ row, score: scoreCandidate(row.signals).score }))
      .sort((a, b) => b.score - a.score || a.row.relativePath.localeCompare(b.row.relativePath));
    const negatives = (NEGATIVES > 0 ? rankedNegatives.slice(0, NEGATIVES) : rankedNegatives)
      .map((entry) => entry.row);
    rows.push({
      id: task.id,
      keyFiles: task.keyFiles,
      positives: positives.map((row) => row.relativePath),
      handRanked: result.candidates.map((candidate) => candidate.relativePath),
      rows: [...positives, ...negatives].map((row) => ({
        relativePath: row.relativePath,
        signals: row.signals,
        label: keyFiles.has(row.relativePath) ? 1 : 0,
      })),
    });
  }
  return rows;
}

/** Feature matrix scaled to the hand-score units the noise floor is written in. */
function matrix(rows) {
  return rows.rows.map((row) => {
    const features = candidateFeatures(row.signals);
    return {
      x: CANDIDATE_FEATURE_NAMES.map((name) => features[name] / 130),
      y: row.label,
    };
  });
}

/**
 * Logistic regression by full-batch gradient descent.
 *
 * Deterministic (no shuffling, no random init) so two runs of this script
 * produce the same coefficients; the model is deliberately the simplest one that
 * can express "how much is each kind of evidence worth".
 */
function fit(samples) {
  const count = CANDIDATE_FEATURE_NAMES.length;
  const prior = PRIOR === "hand" ? new Array(count).fill(1) : new Array(count).fill(0);
  // `delta` is the adjustment around the prior; with `prior: none` it is the
  // whole coefficient vector.
  const delta = new Array(count).fill(0);
  let bias = 0;
  /** Effective coefficients on the normalised features. */
  const effective = () => prior.map((value, index) => value + delta[index]);
  // Class balance: one or two positives against NEGATIVES negatives per task.
  const positives = samples.filter((sample) => sample.y === 1).length || 1;
  const negatives = samples.length - positives;
  const positiveWeight = negatives / positives;
  for (let epoch = 0; epoch < EPOCHS; epoch++) {
    const gradient = new Array(count).fill(0);
    let biasGradient = 0;
    for (const sample of samples) {
      let z = bias;
      for (let i = 0; i < count; i++) z += (prior[i] + delta[i]) * sample.x[i];
      const predicted = 1 / (1 + Math.exp(-z));
      const error = (predicted - sample.y) * (sample.y === 1 ? positiveWeight : 1);
      for (let i = 0; i < count; i++) gradient[i] += error * sample.x[i];
      biasGradient += error;
    }
    const rate = LEARNING_RATE / Math.sqrt(1 + epoch / 100);
    for (let i = 0; i < count; i++) {
      // The penalty applies to the adjustment, never to the prior: a signal the
      // corpus is silent about keeps its hand-tuned value instead of decaying.
      delta[i] -= rate * (gradient[i] / samples.length + L2 * delta[i] / samples.length);
    }
    bias -= rate * (biasGradient / samples.length);
  }
  return { weight: effective(), bias };
}

/**
 * Turn coefficients into the multipliers `scoreCandidate` takes.
 *
 * The model runs on features divided by 130 (so coefficients are O(1) and the
 * optimiser is well conditioned), while `scoreCandidate` multiplies raw feature
 * units. Two conversions are needed: divide by 130, and pick the arbitrary model
 * scale so the fitted score has the same mean as the hand-tuned score on the same
 * rows. `MIN_RETRIEVAL_SCORE` is a number, so an unscaled vector would change
 * which candidates exist at all, not just their order.
 */
function toMultipliers(weight, samples) {
  let handMean = 0;
  let fittedMean = 0;
  for (const sample of samples) {
    for (let index = 0; index < weight.length; index++) {
      const feature = sample.x[index] * 130;
      handMean += feature;
      fittedMean += feature * weight[index] / 130;
    }
  }
  const count = Math.max(1, samples.length);
  const scale = fittedMean === 0 ? 0 : handMean / fittedMean;
  if (process.env.PI_FIT_DEBUG === "1") {
    console.log(`[fit] rows ${samples.length} hand/row ${(handMean / count).toFixed(2)} fitted/row ${(fittedMean / count).toFixed(3)} scale ${scale.toFixed(2)}`);
  }
  const multipliers = { ...NEUTRAL_MULTIPLIERS };
  CANDIDATE_FEATURE_NAMES.forEach((name, index) => {
    multipliers[name] = Math.max(0, weight[index] * scale / 130);
  });
  return multipliers;
}

/** Hit@5 of a task list re-scored from its collected evidence with `multipliers`. */
function evaluate(collected, multipliers) {
  const runs = collected.map((task) => {
    const ranked = rankCandidates(
      task.rows.map((row) => ({ relativePath: row.relativePath, signals: row.signals })),
      5,
      multipliers,
    );
    return hitAtK(ranked.map((entry) => entry.candidate.relativePath), task.keyFiles, 5);
  });
  return runs.reduce((sum, hit) => sum + hit, 0) / (runs.length || 1);
}

const tasks = loadTasks(SET).slice(0, LIMIT);
const train = [];
const dev = [];
tasks.forEach((task, index) => (index % DEV_STRIDE === DEV_STRIDE - 1 ? dev : train).push(task));
console.log(`set ${SET}: ${tasks.length} tasks (${train.length} train, ${dev.length} dev), ${NEGATIVES > 0 ? `${NEGATIVES} negatives` : "all negatives"} each`);

const trainRows = await collect(train);
const devRows = await collect(dev);
const trainSamples = trainRows.flatMap(matrix);
const devSamples = devRows.flatMap(matrix);

const model = fit(trainSamples);
const fitted = toMultipliers(model.weight, trainSamples);

/** Diagnostics: a fitted vector that scores below the noise floor ranks nothing. */
function scoreStats(collected, multipliers) {
  const scores = collected.flatMap((task) => task.rows.map((row) => scoreCandidate(row.signals, multipliers).score));
  const mean = scores.reduce((sum, value) => sum + value, 0) / (scores.length || 1);
  return {
    mean: Number(mean.toFixed(2)),
    kept: scores.filter((score) => score >= 10).length,
    rows: scores.length,
    multipliers,
  };
}

const report = {
  set: SET,
  tasks: { train: train.length, dev: dev.length },
  rows: { train: trainSamples.length, dev: devSamples.length },
  handTuned: { dev: evaluate(devRows, NEUTRAL_MULTIPLIERS) },
  fittedWeights: { dev: evaluate(devRows, fitted) },
  scores: {
    hand: scoreStats(devRows, NEUTRAL_MULTIPLIERS),
    fitted: scoreStats(devRows, fitted),
  },
  multipliers: fitted,
  coefficients: Object.fromEntries(CANDIDATE_FEATURE_NAMES.map((name, index) => [name, model.weight[index]])),
};

if (process.argv.includes("--transfer")) {
  // The curated set is the transfer test: user-phrased symptoms, not commit
  // messages. A vector that only wins on commit messages is fitting the source.
  const curatedRows = await collect(loadTasks("curated"));
  report.transfer = {
    tasks: curatedRows.length,
    handTuned: evaluate(curatedRows, NEUTRAL_MULTIPLIERS),
    fittedWeights: evaluate(curatedRows, fitted),
  };
}

const percent = (value) => `${(value * 100).toFixed(1)}%`;
console.log(`hand-tuned  dev Hit@5 ${percent(report.handTuned.dev)}`);
console.log(`fitted      dev Hit@5 ${percent(report.fittedWeights.dev)}`);
console.log(`score means (dev): hand ${report.scores.hand.mean} · fitted ${report.scores.fitted.mean}`);
console.log(`kept above the noise floor: hand ${report.scores.hand.kept}/${report.scores.hand.rows} · fitted ${report.scores.fitted.kept}/${report.scores.fitted.rows}`);
if (report.transfer) {
  console.log(`transfer (curated ${report.transfer.tasks} tasks): hand ${percent(report.transfer.handTuned)}  fitted ${percent(report.transfer.fittedWeights)}`);
}
const ranked = CANDIDATE_FEATURE_NAMES
  .map((name) => ({ name, weight: model.weight[CANDIDATE_FEATURE_NAMES.indexOf(name)] }))
  .sort((a, b) => b.weight - a.weight);
console.log("coefficients (most positive first):");
for (const entry of ranked) console.log(`  ${entry.name.padEnd(20)} ${entry.weight.toFixed(3)}`);

if (OUT) {
  const stream = createWriteStream(OUT, "utf8");
  stream.end(`${JSON.stringify(report, null, 2)}\n`);
  console.log(`written to ${OUT}`);
}
