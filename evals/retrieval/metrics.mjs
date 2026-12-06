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

/**
 * Answerable queries give recall@k and MRR within the result limit; no-answer queries count as abstained only
 * when nothing comes back. `leaked` counts results that must never appear (excluded facts or obsolete versions).
 */
export function summarize(rows, { ks = [1, 3, 5], isLeak = () => false } = {}) {
  const answerable = rows.filter(r => r.relevant.length), unanswerable = rows.filter(r => !r.relevant.length);
  const mean = values => values.length ? values.reduce((s, v) => s + v, 0) / values.length : null;
  const summary = { queries: rows.length, answerable: answerable.length, unanswerable: unanswerable.length };
  for (const k of ks) summary[`recall_at_${k}`] = mean(answerable.map(r => recallAt(r.result_ids, r.relevant, k)));
  summary.mrr = mean(answerable.map(r => { const rank = firstRelevantRank(r.result_ids, r.relevant); return rank ? 1 / rank : 0; }));
  summary.abstained = unanswerable.filter(r => !r.result_ids.length).length;
  summary.leaked = rows.reduce((n, r) => n + r.results.filter(isLeak).length, 0);
  return summary;
}

/** Equal weight to finding answers and to returning nothing when there is no answer. */
export const objective = s => ((s.recall_at_3 ?? 0) + (s.unanswerable ? s.abstained / s.unanswerable : 0)) / 2;

/** Highest objective, then MRR, then the stricter threshold. The grid and this order are fixed before any run. */
export function chooseThreshold(calibration) {
  return [...calibration].sort((a, b) => objective(b.development) - objective(a.development)
    || b.development.mrr - a.development.mrr || b.threshold - a.threshold)[0].threshold;
}
