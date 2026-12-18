import { evaluateAnswerability } from '../../retrieval/experiments/answerability-engine.mjs';

const words = text => [...text.matchAll(/[\p{L}\p{N}]+/gu)].map(match => match[0]);
const fold = text => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const tokens = text => words(fold(text));
const mean = xs => xs.reduce((sum, x) => sum + x, 0) / (xs.length || 1);
const max = xs => xs.length ? Math.max(...xs) : 0;
const asNum = value => Number(Boolean(value));
const reasons = ['missing_entity', 'missing_attribute', 'missing_modifier', 'missing_relation',
  'temporal_conflict', 'low_keyword_coverage', 'ambiguous_value', 'partial_coverage', 'unclassified_question'];
// Broad time-reference cues, not phrases copied from the benchmark. These are
// continuous-model inputs, not prohibitions on past questions.
const past = /\b(?:was|were|formerly|previously|ago|earlier|used to|prima|precedentemente|era|erano|autrefois|auparavant|etait|etaient|antes|anteriormente|solia|fruher|damals|zuvor|war|waren)\b/u;

function oneEdit(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length >= b.length) i++;
    if (a.length <= b.length) j++;
  }
  return edits + a.length - i + b.length - j <= 1;
}

export function extractSignals(query, candidates, scores, policy) {
  if (scores.length !== candidates.length || !scores.every(Number.isFinite)) throw new Error('Unaligned CE scores');
  // The only special case is retrieval's existing exact-ID passthrough. No
  // fact/query identifiers, annotation fields or source metadata are features.
  if (!candidates.length || candidates.some(c => c.retrieval?.channels?.includes('exact_id'))) return null;
  const q = [...new Set(tokens(query))];
  const anchors = [...new Set(words(query).slice(1).filter(w => /^\p{Lu}/u.test(w)).map(fold))];
  const full = evaluateAnswerability(query, candidates, { policy });
  const rank = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  const docs = candidates.map(c => new Set(tokens(c.content)));
  const pair = candidates.map((c, i) => {
    const isolated = evaluateAnswerability(query, [c], { policy });
    const doc = docs[i];
    const exact = word => asNum(doc.has(word));
    const fuzzy = word => asNum(doc.has(word) || (word.length >= 5
      && [...doc].some(token => token.length >= 5 && oneEdit(word, token))));
    const weightedHit = q.map(word => exact(word) / Math.max(1, docs.filter(d => d.has(word)).length));
    const queryPast = asNum(past.test(fold(query)));
    const docPast = asNum(past.test(fold(c.content)));
    return {
      core: [scores[i], asNum(isolated.status === 'supported'), asNum(isolated.status === 'uncertain'),
        ...reasons.map(reason => isolated.diagnostics.reasons[reason] ?? 0)],
      generic: [c.similarity ?? 0, asNum(c.similarity !== undefined),
        Math.log1p(c.retrieval?.lexical_score ?? 0), 1 / (1 + i), mean(q.map(exact)),
        mean(q.map(fuzzy)), mean(weightedHit), mean(anchors.map(exact)), mean(anchors.map(fuzzy)),
        queryPast, docPast, queryPast * (1 - docPast)],
    };
  });
  const second = rank[1] ?? rank[0];
  const aggregate = key => pair[0][key].flatMap((_, j) => [
    pair[rank[0]][key][j], max(pair.map(p => p[key][j])),
  ]);
  return {
    rank,
    pair,
    query: {
      core: [scores[rank[0]] - scores[second], mean(scores), scores.length,
        asNum(full.status === 'supported'), asNum(full.status === 'uncertain'),
        ...reasons.map(reason => (full.diagnostics.reasons[reason] ?? 0) / scores.length),
        ...aggregate('core')],
      generic: [Math.log1p(q.length), anchors.length > 0 ? 1 : 0, ...aggregate('generic')],
    },
  };
}

export function features(signal, family) {
  return family === 'core' ? signal.core : [...signal.core, ...signal.generic];
}
