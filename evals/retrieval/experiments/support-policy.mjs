/**
 * Isolated experiment for a support-score abstention policy (not imported by the Worker/runtime).
 * Pure deterministic JS: exact/fuzzy query-term coverage, candidate-set IDF-weighted informational coverage,
 * relative semantic support (similarity and similarity above the query's median), and relative lexical support.
 * No weak-margin veto: every non-exact candidate is scored independently and protected when above threshold.
 * Exact-ID candidates always pass.
 */
import { queryTerms } from '../../../src/memory/lexical.mjs';

export const SUPPORT_POLICY_VERSION = 'abstention-experiment-v1';
export const DEFAULT_SUPPORT_POLICY = Object.freeze({
 supportThreshold: 0, supportSimilarityWeight: 1, supportInformativeWeight: 0, supportRareWeight: 0,
 supportLexicalWeight: 0, supportMarginWeight: 0,
});
const KEYS = Object.keys(DEFAULT_SUPPORT_POLICY);
const fail = () => { throw new Error('INVALID_ARGUMENTS'); };
const unit = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const weight = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10;
export function normalizeSupportPolicy(policy) {
 if (!policy || typeof policy !== 'object' || Array.isArray(policy)) fail();
 if (Object.keys(policy).some(k => !KEYS.includes(k))) fail();
 const p = { ...DEFAULT_SUPPORT_POLICY, ...policy };
 if (!unit(p.supportThreshold)) fail();
 for (const k of KEYS.slice(1)) if (!weight(p[k])) fail();
 return p;
}
const isExact = c => c?.retrieval?.channels?.includes('exact_id');
const hasLexical = c => !!c?.retrieval?.channels?.includes('lexical');
const similarityOf = c => typeof c?.similarity === 'number' ? c.similarity : null;
const median = values => {
 const s = [...values].sort((a, b) => a - b), n = s.length;
 return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
function withinOneEdit(a, b) {
 if (Math.abs(a.length - b.length) > 1) return false;
 if (a === b) return true;
 let i = 0, j = 0, edits = 0;
 while (i < a.length && j < b.length) {
  if (a[i] === b[j]) { i++; j++; continue; }
  if (++edits > 1) return false;
  if (a.length === b.length) { i++; j++; } else if (a.length > b.length) i++; else j++;
 }
 if (i < a.length || j < b.length) edits++;
 return edits <= 1;
}
const termMatches = (term, own) => {
 if (own.has(term)) return true;
 if (term.length < 5) return false;
 for (const word of own) if (word.length >= 5 && withinOneEdit(term, word)) return true;
 return false;
};
export function applySupportPolicy(candidates, { query = '', mode = 'hybrid', policy } = {}) {
 const list = Array.isArray(candidates) ? candidates : [];
 if (!['hybrid', 'semantic'].includes(mode)) return { candidates: list, dropped: 0, reasons: {}, abstained: false, policy_version: SUPPORT_POLICY_VERSION };
 const p = normalizeSupportPolicy(policy ?? DEFAULT_SUPPORT_POLICY);
 const terms = queryTerms(query);
 const rest = list.filter(c => !isExact(c));
 const own = rest.map(c => new Set(queryTerms(`${c?.id ?? ''} ${c?.content ?? ''}`)));
 const df = terms.map(t => own.filter(set => termMatches(t, set)).length);
 const idf = df.map(d => Math.log((rest.length + 1) / (d + 1)) + 0.1);
 const idfTotal = idf.reduce((a, b) => a + b, 0) || 1;
 const lengthTotal = terms.reduce((a, t) => a + t.length, 0) || 1;
 const sims = rest.map(similarityOf).filter(s => s !== null).sort((a, b) => a - b);
 const medianS = sims.length ? median(sims) : 0;
 const lexScores = rest.map(c => typeof c?.retrieval?.lexical_score === 'number' ? c.retrieval.lexical_score : 0);
 const maxLex = Math.max(0, ...lexScores);
 const scoreOf = new Map();
 rest.forEach((c, idx) => {
  const set = own[idx];
  const matched = terms.filter(t => termMatches(t, set));
  const matchedIndexes = terms.map((t, ti) => termMatches(t, set) ? ti : -1).filter(i => i >= 0);
  const informative = matched.length ? matched.reduce((a, t) => a + t.length, 0) / lengthTotal : 0;
  const rare = matched.length ? matchedIndexes.reduce((a, i) => a + idf[i], 0) / idfTotal : 0;
  const sim = similarityOf(c) ?? 0;
  const sDelta = similarityOf(c) !== null && sims.length ? sim - medianS : 0;
  const lexRatio = hasLexical(c) && maxLex > 0 ? (c.retrieval?.lexical_score ?? 0) / maxLex : 0;
  const score = p.supportSimilarityWeight * sim + p.supportInformativeWeight * informative + p.supportRareWeight * rare
   + p.supportLexicalWeight * lexRatio + p.supportMarginWeight * sDelta;
  scoreOf.set(c, score);
 });
 const kept = [], reasons = {};
 for (const c of list) {
  if (isExact(c) || scoreOf.get(c) >= p.supportThreshold) kept.push(c);
  else reasons.below_support = (reasons.below_support ?? 0) + 1;
 }
 return { candidates: kept, dropped: list.length - kept.length, reasons, abstained: list.length > 0 && kept.length === 0, policy_version: SUPPORT_POLICY_VERSION };
}
