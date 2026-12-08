/** Retrieval metrics. Pure functions: result IDs in rank order and the labelled relevant IDs. */

/** 1-based rank of the first relevant result, or 0 when none is returned. */
export function firstRelevantRank(resultIds, relevant) {
  return resultIds.findIndex(id => relevant.includes(id)) + 1;
}

/** Share of the relevant facts found in the first k results. */
export function recallAt(resultIds, relevant, k) {
  if (!relevant.length) throw new Error('Recall is undefined for a no-answer query.');
  return resultIds.slice(0, k).filter(id => relevant.includes(id)).length / relevant.length;
}

function reciprocalRank(resultIds, relevant) {
  const rank = firstRelevantRank(resultIds, relevant);
  return rank ? 1 / rank : 0;
}

/** Two-sided 95% Wilson score interval for a binomial proportion. */
export function wilson95(successes, trials) {
  return wilsonScore(successes, trials, 1.959963984540054);
}

export function wilsonScore(successes, trials, z) {
  if (!Number.isSafeInteger(successes) || !Number.isSafeInteger(trials) || successes < 0 || trials < successes) {
    throw new RangeError('Wilson intervals require integer counts with 0 <= successes <= trials.');
  }
  if (!trials) return null;
  const p = successes / trials;
  const adjustment = z ** 2 / trials;
  const center = (p + adjustment / 2) / (1 + adjustment);
  const halfWidth = z * Math.sqrt((p * (1 - p) + adjustment / 4) / trials) / (1 + adjustment);
  return { lower: successes === 0 ? 0 : center - halfWidth, upper: successes === trials ? 1 : center + halfWidth };
}

/**
 * Answerable queries give recall@k and MRR within the result limit; no-answer queries count as abstained only
 * when nothing comes back. `leaked` counts results that must never appear (excluded facts or obsolete versions).
 */
export function summarize(rows, { ks = [1, 3, 5], isLeak = () => false, wilsonIntervals = false } = {}) {
  const answerable = rows.filter(r => r.relevant.length), unanswerable = rows.filter(r => !r.relevant.length);
  const mean = values => values.length ? values.reduce((s, v) => s + v, 0) / values.length : null;
  const summary = { queries: rows.length, answerable: answerable.length, unanswerable: unanswerable.length };
  for (const k of ks) summary[`recall_at_${k}`] = mean(answerable.map(r => recallAt(r.result_ids, r.relevant, k)));
  summary.mrr = mean(answerable.map(r => reciprocalRank(r.result_ids, r.relevant)));
  summary.abstained = unanswerable.filter(r => !r.result_ids.length).length;
  summary.leaked = rows.reduce((n, r) => n + r.results.filter(isLeak).length, 0);
  if (wilsonIntervals) {
    // Fractional recall on multi-fact queries is not a Bernoulli outcome.
    summary.recall_at_3_wilson_95 = answerable.every(r => r.relevant.length === 1)
      ? wilson95(answerable.filter(r => recallAt(r.result_ids, r.relevant, 3) === 1).length, answerable.length)
      : null;
    summary.abstention_wilson_95 = wilson95(summary.abstained, summary.unanswerable);
  }
  return summary;
}

/** Compare scores for the same labelled questions in the same order. Equal scores are omitted. */
export function pairedDifferences(hybrid, baseline) {
  if (hybrid.length !== baseline.length) throw new Error('Paired comparisons require the same questions.');
  return hybrid.flatMap((row, i) => {
    const other = baseline[i];
    if (row.id !== other.id || row.split !== other.split || JSON.stringify(row.relevant) !== JSON.stringify(other.relevant)) {
      throw new Error(`Paired question labels differ at ${row.id}.`);
    }
    const scores = resultIds => row.relevant.length ? {
      recall_at_1: recallAt(resultIds, row.relevant, 1),
      recall_at_3: recallAt(resultIds, row.relevant, 3),
      mrr: reciprocalRank(resultIds, row.relevant),
    } : { abstention: Number(resultIds.length === 0) };
    const a = scores(row.result_ids), b = scores(other.result_ids);
    return Object.keys(a).filter(metric => a[metric] !== b[metric]).map(metric => ({
      query: row.id, split: row.split, metric, hybrid_score: a[metric], baseline_score: b[metric],
      winner: a[metric] > b[metric] ? 'hybrid' : 'baseline',
    }));
  });
}

/** Equal weight to finding answers and to returning nothing when there is no answer. */
export const objective = s => ((s.recall_at_3 ?? 0) + (s.unanswerable ? s.abstained / s.unanswerable : 0)) / 2;

/** Highest objective, then MRR, then the stricter threshold. The grid and this order are fixed before any run. */
export function chooseThreshold(calibration) {
  return [...calibration].sort((a, b) => objective(b.development) - objective(a.development)
    || b.development.mrr - a.development.mrr || b.threshold - a.threshold)[0].threshold;
}
