/**
 * Calibrated abstention for semantic and hybrid retrieval.
 * Pure module (no I/O, no model, no Node built-in imports): Worker-safe. Opt-in only: a null policy changes nothing.
 *
 * The gate looks at deterministic signals already present in a candidate list:
 *  - exact_id candidates always pass (the asker named the fact);
 *  - a similarity floor, higher for semantic-only candidates than for candidates the lexical channel also found;
 *  - optional lexical support: a semantic-only candidate that shares no query term must clear a higher similarity,
 *    so strong cross-lingual matches survive;
 *  - optional margin gating: when the top similarity barely exceeds the median of the first K, the list is a flat
 *    cluster of topical near misses and the similarity-bearing candidates are withheld.
 * An empty result still never proves that the source lacks an answer: it only declines to present weak candidates.
 */
import { MemoryError } from './ledger.mjs';
import { queryTerms } from './lexical.mjs';

export const ABSTENTION_POLICY_VERSION = 'abstention-v1';
/** Starting point only. Production values come from calibrateAbstentionPolicy on a development split. */
export const DEFAULT_ABSTENTION_POLICY = Object.freeze({
 hybridFloor: 0.5, semanticOnlyFloor: 0.55, lexicalOnly: 'keep',
 minLexicalOverlap: 0, lexicalWaiverSimilarity: 1, minMargin: 0, marginK: 5, marginExemptSimilarity: 1,
});
const KEYS = Object.keys(DEFAULT_ABSTENTION_POLICY);
const fail = () => { throw new MemoryError('INVALID_ARGUMENTS'); };
const unit = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

/** Fill defaults and refuse unknown or out-of-range values. */
export function normalizeAbstentionPolicy(policy) {
 if (!policy || typeof policy !== 'object' || Array.isArray(policy)) fail();
 if (Object.keys(policy).some(k => !KEYS.includes(k))) fail();
 const p = { ...DEFAULT_ABSTENTION_POLICY, ...policy };
 if (![p.hybridFloor, p.semanticOnlyFloor, p.lexicalWaiverSimilarity, p.minMargin, p.marginExemptSimilarity].every(unit)) fail();
 if (!['keep', 'drop'].includes(p.lexicalOnly)) fail();
 if (!Number.isInteger(p.minLexicalOverlap) || p.minLexicalOverlap < 0 || p.minLexicalOverlap > 20) fail();
 if (!Number.isInteger(p.marginK) || p.marginK < 2 || p.marginK > 10) fail();
 return p;
}

const median = values => {
 const s = [...values].sort((a, b) => a - b), n = s.length;
 return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const isExact = c => c?.retrieval?.channels?.includes('exact_id');
const hasLexical = c => !!c?.retrieval?.channels?.includes('lexical');
const similarityOf = c => typeof c?.similarity === 'number' ? c.similarity : null;

/**
 * candidates: ranked list as returned by searchFacts (similarity, retrieval.channels, content).
 * Returns { candidates, dropped, reasons, abstained }. Lexical and exact modes pass through untouched.
 */
export function applyAbstentionGate(candidates, { query = '', mode = 'hybrid', policy } = {}) {
 const list = Array.isArray(candidates) ? candidates : [];
 if (!['hybrid', 'semantic'].includes(mode)) return { candidates: list, dropped: 0, reasons: {}, abstained: false };
 const p = normalizeAbstentionPolicy(policy ?? DEFAULT_ABSTENTION_POLICY);
 const reasons = {}, drop = (reason) => { reasons[reason] = (reasons[reason] ?? 0) + 1; };
 const terms = p.minLexicalOverlap > 0 ? new Set(queryTerms(query)) : null;
 let kept = [];
 for (const c of list) {
  if (isExact(c)) { kept.push(c); continue; }
  const sim = similarityOf(c);
  if (sim === null) { if (p.lexicalOnly === 'keep') kept.push(c); else drop('lexical_only'); continue; }
  const confirmed = hasLexical(c);
  if (sim < (confirmed ? p.hybridFloor : p.semanticOnlyFloor)) { drop('below_floor'); continue; }
  if (terms && !confirmed && sim < p.lexicalWaiverSimilarity) {
   const own = new Set(queryTerms(c.content ?? ''));
   let overlap = 0;
   for (const t of terms) if (own.has(t)) overlap++;
   if (overlap < p.minLexicalOverlap) { drop('no_lexical_support'); continue; }
  }
  kept.push(c);
 }
 if (p.minMargin > 0) {
  const sims = kept.filter(c => !isExact(c)).map(similarityOf).filter(s => s !== null).slice(0, p.marginK);
  // A flat list is only suspicious at moderate similarity: a very high top similarity is a real match with siblings.
  if (sims.length >= 2 && Math.max(...sims) < p.marginExemptSimilarity && Math.max(...sims) - median(sims) < p.minMargin) {
   kept = kept.filter(c => isExact(c) || similarityOf(c) === null ? true : (drop('flat_cluster'), false));
  }
 }
 const dropped = list.length - kept.length;
 return { candidates: kept, dropped, reasons, abstained: list.length > 0 && kept.length === 0 };
}

/** Extra response fields describing an applied gate. Counts only: no text, no dropped IDs. */
export function gateResponseFields(gate) {
 return { abstention: { applied: true, policy_version: ABSTENTION_POLICY_VERSION, dropped: gate.dropped, reasons: gate.reasons } };
}

const recallAt3 = (ids, relevant) => ids.slice(0, 3).filter(id => relevant.includes(id)).length / relevant.length;
const reciprocal = (ids, relevant) => { const i = ids.findIndex(id => relevant.includes(id)); return i < 0 ? 0 : 1 / (i + 1); };

/** Metrics of one policy over rows { query, relevant, candidates } (candidates = raw, ungated, ranked). */
export function scorePolicy(rows, policy, mode = 'hybrid') {
 let recall = 0, mrr = 0, answerable = 0, unanswerable = 0, abstained = 0;
 for (const r of rows) {
  const ids = (policy ? applyAbstentionGate(r.candidates, { query: r.query, mode, policy }).candidates : r.candidates).map(c => c.id);
  if (r.relevant.length) { answerable++; recall += recallAt3(ids, r.relevant); mrr += reciprocal(ids, r.relevant); }
  else { unanswerable++; if (!ids.length) abstained++; }
 }
 return { answerable, unanswerable, recall_at_3: answerable ? recall / answerable : null, mrr: answerable ? mrr / answerable : null,
  abstained, abstention_rate: unanswerable ? abstained / unanswerable : null };
}

export const DEFAULT_CALIBRATION_GRID = Object.freeze({
 hybridFloor: [0.5, 0.55, 0.6],
 semanticOnlyFloor: [0.5, 0.55, 0.6, 0.65, 0.7],
 lexicalOnly: ['keep', 'drop'],
 minLexicalOverlap: [0, 1],
 lexicalWaiverSimilarity: [0.65, 0.75],
 minMargin: [0, 0.02, 0.04, 0.06, 0.08, 0.1],
 marginK: [3, 5],
 marginExemptSimilarity: [0.7, 0.75, 0.8, 1],
});

function* combinations(grid) {
 const names = Object.keys(grid);
 const walk = function* (i, acc) {
  if (i === names.length) { yield { ...acc }; return; }
  for (const v of grid[names[i]]) yield* walk(i + 1, { ...acc, [names[i]]: v });
 };
 yield* walk(0, {});
}
const restrictiveness = p => p.hybridFloor + p.semanticOnlyFloor + 2 * p.minMargin + (p.lexicalOnly === 'drop' ? 1 : 0) + (p.minLexicalOverlap > 0 ? 0.5 : 0);

const EPS = 1e-12;
/** Strict total order on calibration entries: higher is better for score, recall, MRR; lower for restrictiveness. */
function beats(a, b) {
 for (const [x, y] of [[a.score, b.score], [a.metrics.recall_at_3 ?? 0, b.metrics.recall_at_3 ?? 0], [a.metrics.mrr ?? 0, b.metrics.mrr ?? 0]]) {
  if (Math.abs(x - y) > EPS) return x > y;
 }
 if (Math.abs(a.restrict - b.restrict) > EPS) return a.restrict < b.restrict;
 return JSON.stringify(a.policy) < JSON.stringify(b.policy);
}

/**
 * Choose policy parameters on DEVELOPMENT rows only. Never pass holdout rows.
 * Maximizes (recall@3 + abstention rate) / 2 subject to recall@3 >= ungated recall@3 - maxRecallLoss (default 0: no loss), then recall@3,
 * then MRR, then the least restrictive policy, then the policy's JSON, so the choice is fully deterministic.
 */
export function calibrateAbstentionPolicy(devRows, grid = DEFAULT_CALIBRATION_GRID, { maxRecallLoss = 0, mode = 'hybrid' } = {}) {
 if (!Array.isArray(devRows) || !devRows.length) fail();
 const ungated = scorePolicy(devRows, null, mode), floor = (ungated.recall_at_3 ?? 0) - maxRecallLoss - 1e-9;
 let best = null, evaluated = 0;
 for (const candidate of combinations({ ...DEFAULT_CALIBRATION_GRID, ...grid })) {
  const policy = normalizeAbstentionPolicy(candidate);
  const m = scorePolicy(devRows, policy, mode);
  evaluated++;
  if ((m.recall_at_3 ?? 1) < floor) continue;
  const score = ((m.recall_at_3 ?? 0) + (m.abstention_rate ?? 0)) / (m.answerable && m.unanswerable ? 2 : 1);
  const entry = { policy, metrics: m, score, restrict: restrictiveness(policy) };
  if (!best || beats(entry, best)) best = entry;
 }
 if (!best) fail();
 return { policy: best.policy, development: best.metrics, ungated_development: ungated, objective: best.score, evaluated };
}
