/** Pre-registered development-only recall-first threshold selection (pure, no model). */
export const THRESHOLD_GRID = Object.freeze(Array.from({ length: 321 }, (_, index) => Math.round((-40 + index * 0.25) * 100) / 100));
export const CANDIDATE_THRESHOLDS = Object.freeze([-1e9, ...THRESHOLD_GRID, 1e9]);
export const CRITERION = Object.freeze({
  name: 'recall_first_then_abstention_then_stricter',
  description: 'On development only, evaluate hybrid_cross_encoder at every fixed threshold; keep zero-leak thresholds; maximize effective supported Recall@3; break ties by highest correct abstention rate; break remaining ties by the higher (stricter) threshold. Record whether protocol recall target > 0.95 is reachable. Freeze before validation; no validation-time reselection.',
  primary_method: 'hybrid_cross_encoder',
  recall_target_strict_gt: 0.95,
  threshold_grid: { min: -40, max: 40, step: 0.25, points: THRESHOLD_GRID.length, extremes: [-1e9, 1e9], scale: 'raw logit, identity activation' },
});

export function selectThreshold(evaluations, recallTarget = CRITERION.recall_target_strict_gt) {
  if (!Array.isArray(evaluations) || !evaluations.length) throw new Error('No threshold evaluations');
  const zeroLeak = evaluations.filter(entry => entry.leaks === 0);
  if (!zeroLeak.length) throw new Error('No zero-leak threshold');
  const better = (candidate, incumbent) => {
    const cr = candidate.effective_supported_recall_at_3 ?? 0;
    const ir = incumbent.effective_supported_recall_at_3 ?? 0;
    if (cr !== ir) return cr > ir;
    const ca = candidate.abstention_rate ?? 0;
    const ia = incumbent.abstention_rate ?? 0;
    if (ca !== ia) return ca > ia;
    return candidate.threshold > incumbent.threshold;
  };
  let selected = zeroLeak[0];
  for (const entry of zeroLeak.slice(1)) if (better(entry, selected)) selected = entry;
  const maxRecall = Math.max(...zeroLeak.map(entry => entry.effective_supported_recall_at_3 ?? 0));
  return {
    selected_threshold: selected.threshold,
    selected_evaluation: selected,
    max_effective_supported_recall_at_3: maxRecall,
    recall_target_strict_gt: recallTarget,
    recall_target_reachable: maxRecall > recallTarget,
  };
}
