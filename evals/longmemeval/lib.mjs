/**
 * LongMemEval-S retrieval protocol: corpus items, labels and metrics. Pure functions, no product code.
 * The metrics are a port of src/retrieval/eval_utils.py and the labelling of run_retrieval.py in the
 * official LongMemEval repository (MIT), including its unusual DCG.
 */

/** Items ranked first and second both have discount 1. */
export function dcg(relevances, k) {
  const list = relevances.slice(0, k);
  let total = 0;
  for (let i = 0; i < list.length; i++) total += i === 0 ? list[0] : list[i] / Math.log2(i + 1);
  return total;
}

export function ndcg(rankings, correctDocs, corpusIds, k = 10) {
  const correct = new Set(correctDocs);
  const relevances = corpusIds.map(id => Number(correct.has(id)));
  const ideal = dcg([...relevances].sort((a, b) => b - a), k);
  return ideal === 0 ? 0 : dcg(rankings.slice(0, k).map(i => relevances[i]), k) / ideal;
}

export function evaluateRetrieval(rankings, correctDocs, corpusIds, k = 10) {
  const recalled = new Set(rankings.slice(0, k).map(i => corpusIds[i]));
  return {
    recall_any: Number(correctDocs.some(doc => recalled.has(doc))),
    recall_all: Number(correctDocs.every(doc => recalled.has(doc))),
    ndcg_any: ndcg(rankings, correctDocs, corpusIds, k)
  };
}

const stripTurnId = id => id.split('_').slice(0, -1).join('_');

export function evaluateTurn2Session(rankings, correctDocs, corpusIds, k = 10) {
  const correct = [...new Set(correctDocs.map(stripTurnId))];
  const sessions = corpusIds.map(stripTurnId);
  let effective = k;
  const unique = () => new Set(rankings.slice(0, effective).map(i => sessions[i])).size;
  while (effective <= sessions.length && unique() < k) effective += 1;
  return evaluateRetrieval(rankings, correct, sessions, effective);
}

export const isAbstention = entry => entry.question_id.includes('_abs');
export const hasUserEvidence = entry => entry.haystack_sessions.some(s => s.some(t => t.role === 'user' && t.has_answer));
export const isScored = entry => !isAbstention(entry) && hasUserEvidence(entry);

/** `2023/05/20 (Sat) 02:21`, read as UTC. */
export function parseSessionDate(text) {
  const m = /^(\d{4})\/(\d\d)\/(\d\d) \(\w{3}\) (\d\d):(\d\d)$/.exec(text);
  if (!m) throw new Error('Unrecognized session date');
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00.000Z`;
}

/**
 * The official corpus of one question. `corpusIds` and `correctDocs` are labels: they stay outside the
 * database. `items[i]` is the text behind `corpusIds[i]`; session IDs repeat in a few haystacks, so
 * everything is addressed by position.
 */
export function buildCorpus(entry, granularity) {
  if (!['turn', 'session'].includes(granularity)) throw new Error('Unknown granularity');
  const corpusIds = [], items = [];
  entry.haystack_sessions.forEach((turns, s) => {
    const sessionId = entry.haystack_session_ids[s], date = parseSessionDate(entry.haystack_dates[s]);
    const evidence = sessionId.includes('answer');
    if (granularity === 'session') {
      const user = turns.filter(t => t.role === 'user');
      items.push({ text: user.map(t => t.content).join(' '), date });
      corpusIds.push(evidence && user.every(t => !t.has_answer) ? sessionId.replaceAll('answer', 'noans') : sessionId);
      return;
    }
    turns.forEach((turn, t) => {
      if (turn.role !== 'user') return;
      items.push({ text: turn.content, date });
      const id = `${sessionId}_${t + 1}`;
      corpusIds.push(evidence && !turn.has_answer ? id.replaceAll('answer', 'noans') : id);
    });
  });
  return { items, corpusIds, correctDocs: [...new Set(corpusIds.filter(id => id.includes('answer')))] };
}

/** Consecutive pieces of at most `max` UTF-16 units that never cut a surrogate pair; blank pieces are dropped. */
export function splitText(text, max) {
  const pieces = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + max, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces.filter(p => p.trim());
}

/** Seeded sample that keeps the share of each question type (largest remainder). */
export function stratifiedSample(entries, size, seed) {
  if (size >= entries.length) return entries;
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const groups = new Map();
  for (const entry of entries) groups.set(entry.question_type, [...groups.get(entry.question_type) ?? [], entry]);
  const quotas = [...groups.keys()].sort().map(type => {
    const exact = size * groups.get(type).length / entries.length;
    return { type, take: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = size - quotas.reduce((n, q) => n + q.take, 0);
  for (const quota of [...quotas].sort((a, b) => b.rest - a.rest)) if (left-- > 0) quota.take += 1;
  const chosen = new Set();
  for (const { type, take } of quotas) {
    const pool = [...groups.get(type)];
    for (let i = 0; i < take; i++) chosen.add(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  }
  return entries.filter(entry => chosen.has(entry));
}
