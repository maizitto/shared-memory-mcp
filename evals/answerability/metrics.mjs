/** Rigorous aggregate metrics for the Answerability benchmark. Pure functions, no I/O. */
import { seededPrng } from './lib.mjs';

export function recallAt(resultIds, relevant, k) {
  if (!relevant.length) throw new Error('Recall is undefined without relevant facts.');
  return resultIds.slice(0, k).filter(id => relevant.includes(id)).length / relevant.length;
}

export function wilsonScore(successes, trials, z = 1.959963984540054) {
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
export const wilson95 = (successes, trials) => wilsonScore(successes, trials);

const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const fraction = (numerator, denominator) => denominator ? numerator / denominator : null;
const round = value => typeof value === 'number' && !Number.isInteger(value) ? Math.round(value * 1e6) / 1e6 : value;

function factVersion(fact) { return (fact.history?.length ?? 0) + 1; }

export function classifyLeak(candidate, query, factById) {
  if (!candidate || typeof candidate.id !== 'string') return 'invalid_candidate';
  if ((query.excluded_fact_ids ?? []).includes(candidate.id)) {
    const fact = factById.get(candidate.id);
    return fact ? `excluded_${fact.state}` : 'excluded_unknown';
  }
  const fact = factById.get(candidate.id);
  if (!fact) return 'unknown_fact';
  if (fact.state !== 'current') return fact.state;
  if (candidate.version !== undefined && candidate.version !== factVersion(fact)) return 'obsolete_version';
  return null;
}

function rowForQuery(query, result, factById) {
  const status = result?.status;
  if (!['supported', 'uncertain', 'abstained'].includes(status)) throw new Error(`Invalid result status for ${query.id}.`);
  const candidates = Array.isArray(result.candidates) ? result.candidates : [];
  const candidateIds = status === 'supported' ? candidates.map(c => c.id) : [];
  const required = query.required_fact_ids ?? [];
  const leaks = [];
  for (const candidate of candidates) {
    const leak = classifyLeak(candidate, query, factById);
    if (leak) leaks.push({ query: query.id, group_id: query.group_id, category: query.category, language: query.language, kind: leak });
  }
  const expected = query.expected_status;
  const recall = expected === 'supported' ? (status === 'supported' ? recallAt(candidateIds, required, 3) : 0) : null;
  const anyRequired = expected === 'supported' ? (status === 'supported' && recallAt(candidateIds, required, 3) > 0) : null;
  const allRequired = expected === 'supported' ? (status === 'supported' && recallAt(candidateIds, required, 3) === 1) : null;
  return {
    query,
    result,
    status,
    candidateIds,
    leaks,
    recall,
    anyRequired,
    allRequired,
    supported: status === 'supported',
    abstained: status === 'abstained',
    uncertain: status === 'uncertain',
  };
}

function metricCore(rows) {
  const answerable = rows.filter(r => r.query.expected_status === 'supported');
  const unanswerable = rows.filter(r => r.query.expected_status === 'abstained');
  const expectedUncertain = rows.filter(r => r.query.expected_status === 'uncertain');
  const recallValues = answerable.map(r => r.recall);
  const allRequiredCount = answerable.filter(r => r.allRequired).length;
  const anyRequiredCount = answerable.filter(r => r.anyRequired).length;
  const supportedAnswerable = answerable.filter(r => r.supported).length;
  const correctAbstention = unanswerable.filter(r => r.abstained).length;
  const falsePositives = unanswerable.filter(r => r.supported).length;
  const leaks = rows.flatMap(r => r.leaks);
  const leakBreakdown = {};
  for (const leak of leaks) leakBreakdown[leak.kind] = (leakBreakdown[leak.kind] ?? 0) + 1;
  const fractional = answerable.some(r => (r.query.required_fact_ids ?? []).length !== 1);
  let recallWilson;
  if (!answerable.length) recallWilson = null;
  else if (!fractional) recallWilson = wilson95(allRequiredCount, answerable.length);
  else {
    const z975 = 2.241402727604947;
    const anyBand = wilsonScore(anyRequiredCount, answerable.length, z975);
    const allBand = wilsonScore(allRequiredCount, answerable.length, z975);
    recallWilson = { lower: round((anyBand.lower + allBand.lower) / 2), upper: round((anyBand.upper + allBand.upper) / 2), joint: true, method: 'bonferroni_any_all_97.5' };
  }
  return {
    queries: rows.length,
    answerable: answerable.length,
    unanswerable: unanswerable.length,
    expected_uncertain: expectedUncertain.length,
    effective_supported_recall_at_3: round(mean(recallValues)),
    any_required_rate: round(fraction(anyRequiredCount, answerable.length)),
    all_required_rate: round(fraction(allRequiredCount, answerable.length)),
    supported_recall_at_3_wilson_95: recallWilson,
    supported_coverage: round(fraction(supportedAnswerable, answerable.length)),
    supported_coverage_wilson_95: wilson95(supportedAnswerable, answerable.length),
    false_negatives: answerable.length - allRequiredCount,
    false_negative_rate: round(fraction(answerable.length - allRequiredCount, answerable.length)),
    uncertain_answerable: answerable.filter(r => r.uncertain).length,
    answerable_supported: supportedAnswerable,
    answerable_uncertain: answerable.filter(r => r.uncertain).length,
    answerable_abstained: answerable.filter(r => r.abstained).length,
    correct_abstention: correctAbstention,
    abstention_rate: round(fraction(correctAbstention, unanswerable.length)),
    abstention_wilson_95: wilson95(correctAbstention, unanswerable.length),
    false_positives: falsePositives,
    false_positive_rate: round(fraction(falsePositives, unanswerable.length)),
    uncertain_unanswerable: unanswerable.filter(r => r.uncertain).length,
    unanswerable_supported: falsePositives,
    unanswerable_uncertain: unanswerable.filter(r => r.uncertain).length,
    unanswerable_abstained: correctAbstention,
    expected_uncertain_supported: expectedUncertain.filter(r => r.supported).length,
    expected_uncertain_uncertain: expectedUncertain.filter(r => r.uncertain).length,
    expected_uncertain_abstained: expectedUncertain.filter(r => r.abstained).length,
    uncertain_total: rows.filter(r => r.uncertain).length,
    leaks: leaks.length,
    leak_breakdown: leakBreakdown,
    leak_breakdown_by_state: groupLeaks(leaks),
  };
}

function groupLeaks(leaks) {
  const out = {};
  for (const leak of leaks) {
    out[leak.kind] ??= {};
    out[leak.kind][leak.category] ??= {};
    out[leak.kind][leak.category][leak.language] = (out[leak.kind][leak.category][leak.language] ?? 0) + 1;
  }
  return out;
}

function bootstrapCluster(rows, { resamples = 1000, seed = 'shared-memory-answerability-benchmark-bootstrap-v1' } = {}) {
  const groups = [...new Set(rows.map(r => r.query.group_id))].sort();
  const byGroup = new Map(groups.map(group => [group, rows.filter(r => r.query.group_id === group)]));
  if (!groups.length) return null;
  const rand = seededPrng(seed);
  const metricPool = sampleRows => {
    const answerable = sampleRows.filter(r => r.query.expected_status === 'supported');
    const unanswerable = sampleRows.filter(r => r.query.expected_status === 'abstained');
    const macroGroups = [...new Set(sampleRows.map(r => r.query.group_id))].map(g => sampleRows.filter(r => r.query.group_id === g));
    const macroRecall = macroGroups.map(list => {
      const ans = list.filter(r => r.query.expected_status === 'supported');
      return ans.length ? mean(ans.map(r => r.recall)) : null;
    }).filter(value => value !== null);
    const macroAbstention = macroGroups.map(list => {
      const neg = list.filter(r => r.query.expected_status === 'abstained');
      return neg.length ? neg.filter(r => r.abstained).length / neg.length : null;
    }).filter(value => value !== null);
    return {
      recall: mean(answerable.map(r => r.recall)),
      abstention: fraction(unanswerable.filter(r => r.abstained).length, unanswerable.length),
      macroRecall: mean(macroRecall),
      macroAbstention: mean(macroAbstention),
    };
  };
  const samples = { recall: [], abstention: [], macroRecall: [], macroAbstention: [] };
  for (let i = 0; i < resamples; i++) {
    const picked = [];
    for (let j = 0; j < groups.length; j++) picked.push(...byGroup.get(groups[Math.floor(rand() * groups.length)]));
    const metrics = metricPool(picked);
    for (const key of Object.keys(samples)) if (metrics[key] !== null && Number.isFinite(metrics[key])) samples[key].push(metrics[key]);
  }
  const interval = values => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const at = p => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
    return { lower: round(at(0.025)), upper: round(at(0.975)) };
  };
  return {
    unit: 'group_cluster', resamples, seed,
    effective_supported_recall_at_3: interval(samples.recall),
    abstention_rate: interval(samples.abstention),
    macro_group_recall_at_3: interval(samples.macroRecall),
    macro_group_abstention_rate: interval(samples.macroAbstention),
  };
}

/**
 * Summarize a split. `results` must align by query_id (Map or array of objects
 * with query_id/status/candidates). Uncertain is never counted as abstention
 * or as a supported answer. Latency/memory live in runner resources.
 */
export function summarizeSplit(dataset, results, { bootstrap = 1000, bootstrapSeed } = {}) {
  const resultByQuery = results instanceof Map ? results : new Map(results.map(r => [r.query_id, r]));
  const factById = new Map(dataset.facts.map(f => [f.id, f]));
  const rows = dataset.queries.map(query => {
    const result = resultByQuery.get(query.id);
    if (!result) throw new Error(`Missing result for query ${query.id}.`);
    return rowForQuery(query, result, factById);
  });
  const core = metricCore(rows);
  const groupIds = [...new Set(rows.map(r => r.query.group_id))].sort();
  const byCategory = {}, byLanguage = {}, byGroup = {};
  for (const category of [...new Set(dataset.queries.map(q => q.category))].sort()) {
    const subset = rows.filter(r => r.query.category === category);
    byCategory[category] = { ...metricCore(subset), groups: new Set(subset.map(r => r.query.group_id)).size };
  }
  for (const language of [...new Set(dataset.queries.map(q => q.language))].sort()) {
    byLanguage[language] = metricCore(rows.filter(r => r.query.language === language));
  }
  for (const group of groupIds) {
    const subset = rows.filter(r => r.query.group_id === group);
    const c = metricCore(subset);
    byGroup[group] = {
      queries: c.queries, answerable: c.answerable, unanswerable: c.unanswerable, expected_uncertain: c.expected_uncertain,
      effective_supported_recall_at_3: c.effective_supported_recall_at_3, abstention_rate: c.abstention_rate,
      correct_abstention: c.correct_abstention, false_positives: c.false_positives, false_negatives: c.false_negatives,
      uncertain_total: c.uncertain_total, leaks: c.leaks,
    };
  }
  const eligibilityByState = {};
  for (const q of dataset.queries.filter(q => q.expected_status === 'abstained' && q.category === 'eligibility')) {
    const excluded = (q.excluded_fact_ids ?? []).map(id => factById.get(id)).filter(Boolean);
    const state = excluded[0]?.state ?? 'unknown';
    const row = rows.find(r => r.query.id === q.id);
    eligibilityByState[state] ??= { queries: 0, abstained: 0, uncertain: 0, false_positives: 0, leaks: 0 };
    eligibilityByState[state].queries++;
    if (row.abstained) eligibilityByState[state].abstained++;
    if (row.uncertain) eligibilityByState[state].uncertain++;
    if (row.supported) eligibilityByState[state].false_positives++;
    eligibilityByState[state].leaks += row.leaks.length;
  }
  return {
    ...core,
    groups: groupIds.length,
    cluster_bootstrap: bootstrap ? bootstrapCluster(rows, { resamples: bootstrap, ...(bootstrapSeed ? { seed: bootstrapSeed } : {}) }) : null,
    eligibility_by_state: eligibilityByState,
    by_category: byCategory,
    by_language: byLanguage,
    by_group: byGroup,
  };
}

export function summarizeTiming(samples) {
  if (!Array.isArray(samples) || !samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const at = p => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  const total = samples.reduce((a, b) => a + b, 0);
  return {
    samples: samples.length,
    total_ms: round(total), mean_ms: round(total / samples.length), p50_ms: round(at(0.5)),
    p95_ms: round(at(0.95)), max_ms: round(sorted.at(-1)),
  };
}

export function combineSplits(splits) {
  const counts = { queries: 0, answerable: 0, unanswerable: 0, expected_uncertain: 0, false_negatives: 0, false_positives: 0, correct_abstention: 0, leaks: 0 };
  let recallSum = 0, anySum = 0, allSum = 0, supportedAnswerable = 0;
  for (const split of Object.values(splits)) {
    counts.queries += split.queries;
    counts.answerable += split.answerable;
    counts.unanswerable += split.unanswerable;
    counts.expected_uncertain += split.expected_uncertain;
    counts.false_negatives += split.false_negatives;
    counts.false_positives += split.false_positives;
    counts.correct_abstention += split.correct_abstention;
    counts.leaks += split.leaks;
    recallSum += (split.effective_supported_recall_at_3 ?? 0) * split.answerable;
    anySum += (split.any_required_rate ?? 0) * split.answerable;
    allSum += (split.all_required_rate ?? 0) * split.answerable;
    supportedAnswerable += split.answerable_supported;
  }
  return {
    ...counts,
    effective_supported_recall_at_3: round(fraction(recallSum, counts.answerable)),
    any_required_rate: round(fraction(anySum, counts.answerable)),
    all_required_rate: round(fraction(allSum, counts.answerable)),
    supported_coverage: round(fraction(supportedAnswerable, counts.answerable)),
    abstention_rate: round(fraction(counts.correct_abstention, counts.unanswerable)),
    false_positive_rate: round(fraction(counts.false_positives, counts.unanswerable)),
  };
}
