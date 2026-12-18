/**
 * Living memory analysis: duplicates, possible conflicts and obsolescence over APPROVED facts.
 * Pure functions, no I/O, no model: the same lexical signals everywhere (doctor, proposal suggestions, context dedup).
 * Every result is a hint for the owner. Nothing here approves, merges, rewrites or deletes a fact.
 */
import { queryTerms } from './lexical.mjs';
import { evaluateFactDependencies } from './evidence.mjs';
import { findProposalConflicts } from './trust.mjs';

export const NEAR_DUPLICATE_MIN = 0.75;
export const DAY_MS = 86400000;
export const DEFAULT_STALE_DAYS = 180;
export const DEFAULT_EXPIRING_DAYS = 14;
/** Deterministic work/memory bounds for relation analysis on dense collections. Complete small sets are unaffected. */
export const RELATION_LIMITS = Object.freeze({ maxComparedPairs: 200000, maxResults: 1000, maxIndexEntries: 200000 });

const normalizedText = text => String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('it');
const NEGATIONS = new Set(['not', 'never', 'no', 'dont', 'doesnt', 'cannot', 'cant', 'wont', 'non', 'mai', 'nessun', 'nessuno', 'nessuna', 'senza', 'niente']);
const OPPOSITES = [['morning', 'evening'], ['mattino', 'sera'], ['mattina', 'sera'], ['always', 'never'], ['sempre', 'mai'], ['enable', 'disable'],
  ['enabled', 'disabled'], ['abilitare', 'disabilitare'], ['before', 'after'], ['prima', 'dopo'], ['include', 'exclude'], ['allow', 'forbid'],
  ['increase', 'decrease'], ['aumentare', 'diminuire'], ['start', 'stop'], ['inizio', 'fine']];

/** Comparable features of one fact text. Cheap enough to compute once per fact. */
export function features(text) {
  const norm = normalizedText(text);
  const words = norm.match(/[a-z0-9]+(?:'[a-z]+)?|[\p{L}\p{N}]+/gu) ?? [];
  const terms = queryTerms(text);
  const numbers = new Set(norm.match(/\d+(?:[.,:/-]\d+)*/g) ?? []);
  const wordTerms = new Set(terms.filter(t => !/^\d+$/.test(t)));
  const negated = words.some(w => NEGATIONS.has(w.replace("'", '')));
  return { norm: words.join(' '), terms: new Set(terms), wordTerms, numbers, negated, words: new Set(words) };
}
const overlap = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n; };
const jaccard = (a, b) => { const n = overlap(a, b), u = a.size + b.size - n; return u ? n / u : 0; };

/**
 * How two facts relate: 'identical' (same words), 'possible_conflict' (same topic, different value / negation / opposite word),
 * 'near_duplicate' (same words up to small changes) or null. Lexical only: paraphrases and other languages are not detected.
 */
export function relate(fa, fb) {
  if (fa.norm === fb.norm && fa.norm) return { relation: 'identical', similarity: 1, reasons: [] };
  const similarity = jaccard(fa.terms, fb.terms);
  const sharedWords = overlap(fa.wordTerms, fb.wordTerms), smaller = Math.min(fa.wordTerms.size, fb.wordTerms.size);
  const sameTopic = sharedWords >= 2 && smaller > 0 && sharedWords / smaller >= 0.5;
  if (sameTopic) {
    const reasons = [];
    const sameNumbers = fa.numbers.size === fb.numbers.size && [...fa.numbers].every(n => fb.numbers.has(n));
    if (fa.numbers.size && fb.numbers.size && !sameNumbers) {
      reasons.push(`different values (${[...fa.numbers].join(', ')} vs ${[...fb.numbers].join(', ')})`);
    }
    if (fa.negated !== fb.negated) reasons.push('one text is negated and the other is not');
    for (const [x, y] of OPPOSITES) {
      if ((fa.words.has(x) && fb.words.has(y) && !fa.words.has(y) && !fb.words.has(x)) || (fa.words.has(y) && fb.words.has(x) && !fa.words.has(x) && !fb.words.has(y))) reasons.push(`opposite words (${x} / ${y})`);
    }
    if (reasons.length) return { relation: 'possible_conflict', similarity: Math.round(similarity * 100) / 100, reasons };
  }
  if (similarity >= NEAR_DUPLICATE_MIN && fa.terms.size >= 3 && fb.terms.size >= 3) return { relation: 'near_duplicate', similarity: Math.round(similarity * 100) / 100, reasons: [] };
  return null;
}

const contentOf = row => row.payload ?? JSON.parse(row.payload_json);
const asFact = row => {
  const payload = contentOf(row);
  return { id: row.id, version: row.version, payload, recorded_at_ms: row.recorded_at_ms, features: features(payload.content) };
};

/**
 * Pairs of facts that look duplicated or contradictory. Input: canonical current-version rows.
 * Candidate generation is bounded even for dense collections (one shared common term, many identical
 * texts): identical pairs come from normalized-text groups; every other relation requires at least
 * two shared terms, so only shared-term pairs are compared. Pair comparisons, index entries and
 * returned results have strict caps; when a cap is hit the result is explicitly marked partial.
 */
export function findRelations(rows, options = {}) {
  const facts = rows.map(asFact), duplicates = [], conflicts = [];
  const positive = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
  const limits = {
    maxComparedPairs: positive(options.maxComparedPairs, RELATION_LIMITS.maxComparedPairs),
    maxResults: positive(options.maxResults, RELATION_LIMITS.maxResults),
    maxIndexEntries: positive(options.maxIndexEntries, RELATION_LIMITS.maxIndexEntries)
  };
  let comparedPairs = 0, totalResults = 0, partial = false, partialReason = null, halted = false;
  const markPartial = reason => { if (!partial) { partial = true; partialReason = reason; } };
  const n = facts.length;
  const byNorm = new Map(), postings = new Map();
  for (let i = 0; i < n; i++) {
    const f = facts[i].features;
    if (f.norm) { const list = byNorm.get(f.norm); if (list) list.push(i); else byNorm.set(f.norm, [i]); }
    for (const term of f.terms) { const list = postings.get(term); if (list) list.push(i); else postings.set(term, [i]); }
  }
  const seen = new Set();
  const compare = (i, j) => {
    if (halted) return;
    const a = Math.min(i, j), b = Math.max(i, j);
    const key = a * n + b;
    if (seen.has(key)) return;
    if (comparedPairs >= limits.maxComparedPairs) { markPartial('RELATION_PAIR_LIMIT'); halted = true; return; }
    seen.add(key); comparedPairs++;
    const found = relate(facts[a].features, facts[b].features);
    if (!found) return;
    if (totalResults >= limits.maxResults) { markPartial('RELATION_RESULT_LIMIT'); halted = true; return; }
    totalResults++;
    const item = { a: { id: facts[a].id, version: facts[a].version }, b: { id: facts[b].id, version: facts[b].version }, relation: found.relation, similarity: found.similarity, reasons: found.reasons };
    (found.relation === 'possible_conflict' ? conflicts : duplicates).push(item);
  };
  // Identical relations: equal non-empty normalized text (covers pairs with few/no shared terms).
  for (const group of byNorm.values()) {
    if (group.length < 2) continue;
    for (let x = 0; x < group.length && !halted; x++) for (let y = x + 1; y < group.length && !halted; y++) compare(group[x], group[y]);
    if (halted) break;
  }
  // Non-identical relations require at least 2 shared terms; build pair buckets only from shared terms.
  const pairBuckets = new Map();
  let indexEntries = 0, indexHalted = false;
  for (let i = 0; i < n && !indexHalted; i++) {
    const shared = [];
    for (const term of facts[i].features.terms) { const list = postings.get(term); if (list && list.length >= 2) shared.push(term); }
    if (shared.length < 2) continue;
    shared.sort();
    for (let x = 0; x < shared.length && !indexHalted; x++) for (let y = x + 1; y < shared.length; y++) {
      if (indexEntries >= limits.maxIndexEntries) { markPartial('RELATION_INDEX_LIMIT'); indexHalted = true; break; }
      indexEntries++;
      const key = `${shared[x]}\u0000${shared[y]}`;
      const list = pairBuckets.get(key);
      if (list) list.push(i); else pairBuckets.set(key, [i]);
    }
  }
  if (!halted) {
    for (const list of pairBuckets.values()) {
      if (list.length < 2) continue;
      for (let x = 0; x < list.length && !halted; x++) for (let y = x + 1; y < list.length && !halted; y++) compare(list[x], list[y]);
      if (halted) break;
    }
  }
  // Free candidate structures before sorting the bounded result.
  seen.clear(); pairBuckets.clear(); postings.clear(); byNorm.clear();
  const order = (x, y) => y.similarity - x.similarity || x.a.id.localeCompare(y.a.id) || x.b.id.localeCompare(y.b.id);
  const result = { duplicates: duplicates.sort(order), conflicts: conflicts.sort(order) };
  if (partial) {
    result.partial = true;
    result.reason = partialReason;
    result.compared_pairs = comparedPairs;
    result.limits = { max_compared_pairs: limits.maxComparedPairs, max_results: limits.maxResults, max_index_entries: limits.maxIndexEntries };
    result.note = 'Relations are incomplete: a work, index or result limit was reached. Treat empty or short lists as partial.';
  }
  return result;
}

/** Validity and age of the current version of each fact. `now` is a ms timestamp. */
export function findObsolescence(rows, { now = Date.now(), staleDays = DEFAULT_STALE_DAYS, expiringDays = DEFAULT_EXPIRING_DAYS } = {}) {
  const out = { expired: [], expiring_soon: [], not_yet_valid: [], possibly_stale: [] };
  for (const row of rows) {
    const p = contentOf(row), expires = p.expires_at ? Date.parse(p.expires_at) : null, from = Date.parse(p.valid_from);
    const base = { id: row.id, version: row.version };
    if (expires !== null && expires <= now) { out.expired.push({ ...base, expires_at: p.expires_at, days_ago: Math.floor((now - expires) / DAY_MS) }); continue; }
    if (from > now) { out.not_yet_valid.push({ ...base, valid_from: p.valid_from }); continue; }
    if (expires !== null && expires - now <= expiringDays * DAY_MS) out.expiring_soon.push({ ...base, expires_at: p.expires_at, days_left: Math.ceil((expires - now) / DAY_MS) });
    const last = Math.max(Date.parse(p.observed_at) || 0, row.recorded_at_ms ?? 0);
    const age = Math.floor((now - last) / DAY_MS);
    if (last && age >= staleDays) out.possibly_stale.push({ ...base, last_confirmed: new Date(last).toISOString(), days_old: age });
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** Read-only health report for one collection. Facts are the current heads (including expired or not yet valid ones). */
export function diagnoseCollection(collection, rows, options = {}) {
  const live = rows.filter(r => !r.deleted);
  const valid = live.filter(r => { const p = contentOf(r), now = options.now ?? Date.now(); return Date.parse(p.valid_from) <= now && (!p.expires_at || Date.parse(p.expires_at) > now); });
  const relations = findRelations(valid, options.relationLimits ?? {}), obsolescence = findObsolescence(live, options);
  const count = list => list.length;
  const report = {
    collection, facts_checked: live.length, ...relations, obsolescence,
    summary: { duplicates: count(relations.duplicates), possible_conflicts: count(relations.conflicts),
      ...(relations.partial && { relations_incomplete: 1 }),
      expired: count(obsolescence.expired),
      expiring_soon: count(obsolescence.expiring_soon), not_yet_valid: count(obsolescence.not_yet_valid), possibly_stale: count(obsolescence.possibly_stale) },
    note: 'Lexical heuristics only: paraphrases and other languages are not compared. Every item is a question for the owner, not a conclusion. Nothing was changed.'
  };
  if (relations.partial) report.note += ' Relation analysis is partial: duplicate/conflict results are incomplete.';
  // Structural evidence is added only when some fact declares links or witnesses: reports of legacy collections keep their exact shape.
  if (live.some(r => { const p = contentOf(r); return p.links !== undefined || p.witnesses !== undefined; })) {
    const evidence = evaluateFactDependencies(collection, live, options.allHeadsByCollection ?? null, { now: options.now ?? Date.now() });
    report.evidence = evidence;
    Object.assign(report.summary, { dependency_drift: evidence.summary.dependency_drift, superseded_active: evidence.summary.superseded_active,
      explicit_contradictions: evidence.summary.explicit_contradictions });
  }
  return report;
}

/** Advisory suggestions for a proposed text against the current approved facts. Never touches the proposal itself. */
export function suggestForProposal(command, currentRows, { max = 5, now = Date.now() } = {}) {
  if (command?.operation !== 'put' || typeof command.content !== 'string') return null;
  const mine = features(command.content), items = [];
  for (const row of currentRows) {
    const p = contentOf(row), found = relate(mine, features(p.content));
    if (row.id === command.fact_id) {
      if (found?.relation === 'identical') items.push({ id: row.id, version: row.version, relation: 'unchanged', similarity: 1, suggestion: 'The proposal has the same text as the current version of this fact: nothing would change.' });
      continue;
    }
    if (!found) continue;
    items.push({ id: row.id, version: row.version, relation: found.relation, similarity: found.similarity, ...(found.reasons.length && { reasons: found.reasons }),
      suggestion: found.relation === 'possible_conflict'
        ? 'Same topic but possibly different: read it with get_fact, then tell the owner which one is right. A correction should be proposed on that fact with its expected_version.'
        : 'Already covered: read it with get_fact. If it is the same fact, an update to that ID (expected_version) is better than a second fact.' });
  }
  const explicit_conflicts = findProposalConflicts(command, currentRows, { now });
  if (!items.length && !explicit_conflicts.length) return null;
  const rank = { unchanged: 0, identical: 1, possible_conflict: 2, near_duplicate: 3 };
  items.sort((x, y) => rank[x.relation] - rank[y.relation] || y.similarity - x.similarity || x.id.localeCompare(y.id));
  return {
    advisory: true, matches: items.slice(0, max),
    ...(explicit_conflicts.length && { explicit_conflicts }),
    note: 'Advisory only: the proposal is still pending and nothing was merged or approved. The owner decides. Explicit conflicts become contested only if the owner approves a version that keeps the conflicting link.'
  };
}
