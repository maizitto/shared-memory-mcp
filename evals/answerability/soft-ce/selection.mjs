import { classifyLeak, recallAt } from '../metrics.mjs';
import { sha256Hex } from '../lib.mjs';
import { features } from './features.mjs';

export const RECALL_TARGET = 0.95;
export const ABSTENTION_TARGET = 0.80;
const sum = xs => xs.reduce((a, b) => a + b, 0);
const sigmoid = x => 1 / (1 + Math.exp(-x));

// Standardized ridge logistic regression, deterministic Newton steps with
// backtracking. Both feature scaling and weights are fitted on training only.
export function logistic(examples, ridge) {
  const n = examples.length;
  const d = examples[0].x.length;
  const mean = Array.from({ length: d }, (_, i) => sum(examples.map(e => e.x[i])) / n);
  const scale = mean.map((mu, i) => Math.max(1e-6, Math.sqrt(sum(examples.map(e => (e.x[i] - mu) ** 2)) / n)));
  const data = examples.map(({ x, y }) => ({ x: [1, ...x.map((v, i) => (v - mean[i]) / scale[i])], y }));
  let weights = new Array(d + 1).fill(0);
  const dot = (a, b) => sum(a.map((x, i) => x * b[i]));
  const loss = w => sum(data.map(({ x, y }) => {
    const z = (1 - 2 * y) * dot(x, w);
    return Math.max(z, 0) + Math.log1p(Math.exp(-Math.abs(z)));
  })) / n + ridge * sum(w.slice(1).map(v => v ** 2)) / 2;
  for (let iter = 0; iter < 30; iter++) {
    const grad = weights.map((w, i) => i ? w * ridge : 0);
    const h = weights.map((_, i) => weights.map((__, j) => i === j ? (i ? ridge : 1e-9) : 0));
    for (const { x, y } of data) {
      const p = sigmoid(dot(x, weights));
      for (let i = 0; i <= d; i++) {
        grad[i] += x[i] * (p - y) / n;
        for (let j = 0; j <= i; j++) h[i][j] += x[i] * x[j] * p * (1 - p) / n;
      }
    }
    if (Math.max(...grad.map(Math.abs)) < 1e-8) break;
    for (let i = 0; i <= d; i++) for (let j = 0; j < i; j++) h[j][i] = h[i][j];
    // Cholesky solve of the positive-definite ridge Hessian.
    for (let i = 0; i <= d; i++) for (let j = 0; j <= i; j++) {
      let v = h[i][j];
      for (let k = 0; k < j; k++) v -= h[i][k] * h[j][k];
      h[i][j] = i === j ? Math.sqrt(v) : v / h[j][j];
    }
    const step = [...grad];
    for (let i = 0; i <= d; i++) {
      for (let j = 0; j < i; j++) step[i] -= h[i][j] * step[j];
      step[i] /= h[i][i];
    }
    for (let i = d; i >= 0; i--) {
      for (let j = i + 1; j <= d; j++) step[i] -= h[j][i] * step[j];
      step[i] /= h[i][i];
    }
    const prior = loss(weights);
    for (let alpha = 1; alpha >= 1 / 1024; alpha /= 2) {
      const next = weights.map((v, i) => v - alpha * step[i]);
      if (loss(next) < prior) { weights = next; break; }
    }
  }
  return { mean, scale, weights };
}

function logit({ mean, scale, weights }, xs) {
  const z = weights[0] + sum(xs.map((x, i) => weights[i + 1] * (x - mean[i]) / scale[i]));
  if (!Number.isFinite(z)) throw new Error('Non-finite model prediction');
  return z;
}

export const configs = [
  { family: 'ce', ridge: null, gate: 'ce', rank: 'ce' },
  ...['core', 'generic'].flatMap(family => [0.01, 0.05, 0.20].flatMap(ridge =>
    ['ce', 'blend', 'pair'].flatMap(rank => ['query', 'pair', 'mean'].map(gate => ({ family, ridge, gate, rank }))))),
];

export function fit(rows, { family, ridge }) {
  if (family === 'ce') return null;
  const train = rows.filter(r => r.signal && r.gold.expected_status !== 'uncertain');
  return {
    query: logistic(train.map(r => ({ x: features(r.signal.query, family), y: Number(r.gold.expected_status === 'supported') })), ridge),
    pair: logistic(train.flatMap(r => r.signal.pair.map((p, i) => ({
      x: features(p, family), y: Number((r.gold.required_fact_ids ?? []).includes(r.candidates[i].id)),
    }))), ridge),
  };
}

export function predict({ signal, candidates, scores }, config, model) {
  if (!signal) return { score: candidates.length ? Infinity : -Infinity, ordered: candidates, filterScores: null };
  const ce = () => ({ score: scores[signal.rank[0]], ordered: signal.rank.map(i => candidates[i]), filterScores: signal.rank.map(i => scores[i]) });
  if (config.family === 'ce') return ce();
  const pair = signal.pair.map(p => logit(model.pair, features(p, config.family)));
  const query = logit(model.query, features(signal.query, config.family));
  const best = Math.max(...pair);
  const score = config.gate === 'pair' ? best : config.gate === 'query' ? query : (query + best) / 2;
  const combined = pair.map((p, i) => p + (scores[i] - model.pair.mean[0]) / model.pair.scale[0]);
  const order = config.rank === 'ce' ? signal.rank : [...signal.rank].sort((a, b) =>
    (config.rank === 'pair' ? pair[b] - pair[a] : combined[b] - combined[a]));
  // Only a soft query gate for learned variants: no Engine veto or filtering.
  return { score, ordered: order.map(i => candidates[i]), filterScores: null };
}

// Immutable gates use >=, with string endpoints for serializable infinities.
const numeric = threshold => threshold === 'all' ? -Infinity : threshold === 'none' ? Infinity : threshold;
export function decide({ score, ordered, filterScores }, threshold) {
  const cutoff = numeric(threshold);
  const candidates = ordered.length && score >= cutoff
    ? ordered.filter((_, i) => !filterScores || filterScores[i] >= cutoff) : [];
  return { status: candidates.length ? 'supported' : 'abstained', candidates };
}

export function groupFolds(rows, k, salt) {
  const groups = [...new Set(rows.map(r => r.gold.group_id))]
    .map(g => [g, sha256Hex(`${salt}:${g}`)]).sort((a, b) => a[1].localeCompare(b[1]));
  const foldOf = new Map(groups.map(([group], i) => [group, i % k]));
  return Array.from({ length: k }, (_, fold) => rows.filter(r => foldOf.get(r.gold.group_id) === fold));
}

export function metric(rows, predictions, threshold, factById) {
  return measure(rows, predictions.map(p => decide(p, threshold)), factById);
}

export function measure(rows, results, factById) {
  let answerable = 0, unanswerable = 0, recallUnits = 0, abstained = 0, leaks = 0;
  for (const [i, { gold }] of rows.entries()) {
    const { candidates, status } = results[i];
    leaks += candidates.filter(c => classifyLeak(c, gold, factById)).length;
    if (gold.expected_status === 'supported') {
      answerable++;
      recallUnits += status === 'supported' ? recallAt(candidates.map(c => c.id), gold.required_fact_ids, 3) : 0;
    } else if (gold.expected_status === 'abstained') {
      unanswerable++;
      abstained += Number(status === 'abstained');
    }
  }
  return { recall: recallUnits / answerable, abstention: abstained / unanswerable,
    recall_units: recallUnits, answerable, abstained, unanswerable, leaks };
}

export function sweep(rows, predictions, factById) {
  const cuts = new Set();
  for (const p of predictions) {
    if (Number.isFinite(p.score)) cuts.add(p.score);
    for (const score of p.filterScores ?? []) cuts.add(score);
  }
  return ['all', ...[...cuts].sort((a, b) => a - b), 'none'].map(threshold => ({
    threshold, ...metric(rows, predictions, threshold, factById),
  }));
}

export function landmarks(points) {
  const safe = points.filter(p => p.leaks === 0);
  const byRecall = (a, b) => b.recall - a.recall || b.abstention - a.abstention || numeric(b.threshold) - numeric(a.threshold);
  const byAbstention = (a, b) => b.abstention - a.abstention || byRecall(a, b);
  const highRecall = safe.filter(p => p.recall > RECALL_TARGET).sort(byAbstention)[0] ?? null;
  const highAbstention = safe.filter(p => p.abstention > ABSTENTION_TARGET).sort(byRecall)[0] ?? null;
  const maxRecall = [...safe].sort(byRecall)[0] ?? null;
  return { highRecall, highAbstention, maxRecall };
}

export function pareto(points) {
  const sorted = points.filter(p => p.leaks === 0).sort((a, b) =>
    b.recall - a.recall || b.abstention - a.abstention || numeric(b.threshold) - numeric(a.threshold));
  let best = -1;
  return sorted.filter(p => {
    if (p.abstention <= best) return false;
    best = p.abstention;
    return true;
  });
}
