/** Grouped OOF selection, ridge logistic models and strict metrics for Structured CE. */
import { classifyLeak, recallAt } from '../metrics.mjs';
import { sha256Hex } from '../lib.mjs';
import { logistic } from '../soft-ce/selection.mjs';
import { STRUCTURED_FAMILIES, STRUCTURED_FAMILY_COMPONENTS, pairVector, queryVector } from './features.mjs';

export const RECALL_TARGET = 0.95;
export const ABSTENTION_TARGET = 0.80;
const sum = xs => xs.reduce((a, b) => a + b, 0);

export const configs = Object.freeze(STRUCTURED_FAMILIES.flatMap(family =>
  [0.01, 0.05, 0.20].flatMap(ridge =>
    ['query', 'pair', 'mean'].map(gate => ({ family, ridge, gate, rank: 'ce' })))));

export function vectorsFor(row, family) {
  if (!row.signal) return null;
  if (!row.vectorCache) row.vectorCache = new Map();
  if (!row.vectorCache.has(family)) {
    row.vectorCache.set(family, {
      query: queryVector(row.signal, family),
      pairs: row.candidates.map((_, i) => pairVector(row.signal, i, family)),
    });
  }
  return row.vectorCache.get(family);
}

export function fit(rows, { family, ridge }) {
  const train = rows.filter(row => row.signal && row.gold.expected_status !== 'uncertain');
  const queryExamples = [];
  const pairExamples = [];
  for (const row of train) {
    const vectors = vectorsFor(row, family);
    queryExamples.push({ x: vectors.query, y: Number(row.gold.expected_status === 'supported') });
    const required = new Set(row.gold.required_fact_ids ?? []);
    row.candidates.forEach((candidate, index) => {
      pairExamples.push({ x: vectors.pairs[index], y: Number(required.has(candidate.id)) });
    });
  }
  if (!queryExamples.length || !pairExamples.length) throw new Error('No training rows for Structured CE model');
  return {
    family,
    query: logistic(queryExamples, ridge),
    pair: logistic(pairExamples, ridge),
    feature_lengths: { query: queryExamples[0].x.length, pair: pairExamples[0].x.length },
  };
}

function logit({ mean, scale, weights }, xs) {
  if (xs.length + 1 !== weights.length) throw new Error(`Model feature length mismatch: ${xs.length} vs ${weights.length - 1}`);
  const z = weights[0] + sum(xs.map((x, i) => weights[i + 1] * (x - mean[i]) / scale[i]));
  if (!Number.isFinite(z)) throw new Error('Non-finite model prediction');
  return z;
}

export function predict(row, config, model) {
  if (!row.signal) {
    return { score: row.candidates.length ? Infinity : -Infinity, ordered: row.candidates, conflict: false, family: config.family };
  }
  const vectors = vectorsFor(row, config.family);
  if (vectors.query.length + 1 !== model.query.weights.length || vectors.pairs[0].length + 1 !== model.pair.weights.length) {
    throw new Error('Model feature dimensions do not match extracted features');
  }
  const pairLogits = vectors.pairs.map(x => logit(model.pair, x));
  const queryLogit = logit(model.query, vectors.query);
  const best = pairLogits.length ? Math.max(...pairLogits) : -Infinity;
  const score = config.gate === 'pair' ? best : config.gate === 'query' ? queryLogit : (queryLogit + best) / 2;
  const order = row.signal.base.rank;
  const conflict = Boolean(row.signal.analysis.conflict && STRUCTURED_FAMILY_COMPONENTS[config.family].includes('conflict'));
  return {
    score, ordered: order.map(i => row.candidates[i]), conflict,
    family: config.family, queryLogit, pairLogits,
  };
}

const numeric = threshold => threshold === 'all' ? -Infinity : threshold === 'none' ? Infinity : threshold;

export function decide(pred, threshold) {
  if (pred.conflict) return { status: 'uncertain', candidates: [] };
  const cutoff = numeric(threshold);
  const candidates = pred.ordered.length && pred.score >= cutoff ? pred.ordered : [];
  return { status: candidates.length ? 'supported' : 'abstained', candidates };
}

export function groupFolds(rows, k, salt) {
  const groups = [...new Set(rows.map(row => row.gold.group_id))]
    .map(group => [group, sha256Hex(`${salt}:${group}`)]).sort((a, b) => a[1].localeCompare(b[1]));
  if (groups.length < k) throw new Error('Not enough groups for requested folds');
  const foldOf = new Map(groups.map(([group], i) => [group, i % k]));
  return Array.from({ length: k }, (_, fold) => rows.filter(row => foldOf.get(row.gold.group_id) === fold));
}

export function measure(rows, results, factById) {
  let answerable = 0, unanswerable = 0, expectedUncertain = 0;
  let recallUnits = 0, abstained = 0, leaks = 0;
  let supportedAnswerable = 0, allRequired = 0, anyRequired = 0, falseNegatives = 0;
  let falsePositives = 0, uncertainRecognized = 0;
  let uncertainAnswerable = 0, uncertainUnanswerable = 0, uncertainSupported = 0, uncertainAbstained = 0;
  for (const [i, row] of rows.entries()) {
    const { gold } = row;
    const { status, candidates } = results[i];
    leaks += candidates.filter(candidate => classifyLeak(candidate, gold, factById)).length;
    if (gold.expected_status === 'supported') {
      answerable++;
      if (status === 'supported') {
        supportedAnswerable++;
        const recall = recallAt(candidates.map(candidate => candidate.id), gold.required_fact_ids, 3);
        recallUnits += recall;
        if (recall > 0) anyRequired++;
        if (recall === 1) allRequired++;
      }
      if (status === 'uncertain') uncertainAnswerable++;
      if (!(status === 'supported' && recallAt(candidates.map(candidate => candidate.id), gold.required_fact_ids, 3) === 1)) falseNegatives++;
    } else if (gold.expected_status === 'abstained') {
      unanswerable++;
      if (status === 'abstained') abstained++;
      else if (status === 'supported') falsePositives++;
      else if (status === 'uncertain') uncertainUnanswerable++;
    } else if (gold.expected_status === 'uncertain') {
      expectedUncertain++;
      if (status === 'uncertain') uncertainRecognized++;
      else if (status === 'supported') uncertainSupported++;
      else if (status === 'abstained') uncertainAbstained++;
    }
  }
  return {
    recall: answerable ? recallUnits / answerable : 0,
    abstention: unanswerable ? abstained / unanswerable : 0,
    recall_units: recallUnits, answerable, abstained, unanswerable, leaks,
    expected_uncertain: expectedUncertain,
    uncertain_recognized: uncertainRecognized,
    uncertain_rate: expectedUncertain ? uncertainRecognized / expectedUncertain : 0,
    supported_answerable: supportedAnswerable,
    all_required: allRequired,
    any_required: anyRequired,
    false_negatives: falseNegatives,
    false_positives: falsePositives,
    uncertain_answerable: uncertainAnswerable,
    uncertain_unanswerable: uncertainUnanswerable,
    uncertain_supported: uncertainSupported,
    uncertain_abstained: uncertainAbstained,
  };
}

export function metric(rows, predictions, threshold, factById) {
  return measure(rows, predictions.map(prediction => decide(prediction, threshold)), factById);
}

export function sweep(rows, predictions, factById) {
  const cuts = new Set();
  for (const prediction of predictions) if (Number.isFinite(prediction.score)) cuts.add(prediction.score);
  return ['all', ...[...cuts].sort((a, b) => a - b), 'none'].map(threshold => ({
    threshold, ...metric(rows, predictions, threshold, factById),
  }));
}

export function landmarks(points) {
  const safe = points.filter(point => point.leaks === 0);
  const byRecall = (a, b) => b.recall - a.recall || b.abstention - a.abstention || numeric(b.threshold) - numeric(a.threshold);
  const byAbstention = (a, b) => b.abstention - a.abstention || byRecall(a, b);
  const highRecall = safe.filter(point => point.recall > RECALL_TARGET).sort(byAbstention)[0] ?? null;
  const highAbstention = safe.filter(point => point.abstention > ABSTENTION_TARGET).sort(byRecall)[0] ?? null;
  const maxRecall = [...safe].sort(byRecall)[0] ?? null;
  return { highRecall, highAbstention, maxRecall };
}

export function pareto(points) {
  const sorted = points.filter(point => point.leaks === 0).sort((a, b) =>
    b.recall - a.recall || b.abstention - a.abstention || numeric(b.threshold) - numeric(a.threshold));
  let best = -1;
  return sorted.filter(point => {
    if (point.abstention <= best) return false;
    best = point.abstention;
    return true;
  });
}

export function selectFamilyPoint(familySummary) {
  const { highRecall, maxRecall } = landmarks(familySummary.points);
  return highRecall ?? maxRecall ?? null;
}
