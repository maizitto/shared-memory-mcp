/** Pure text, hashing and canonicalization helpers for the Answerability benchmark. */
import { createHash } from 'node:crypto';

export const sha256Hex = data => createHash('sha256').update(data).digest('hex');

export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`;
}

export function benchmarkPayload(doc) {
  return { format: doc.format, version: doc.version, facts: doc.facts, queries: doc.queries };
}

export function payloadSha256(doc) {
  return sha256Hex(canonicalStringify(benchmarkPayload(doc)));
}

export function normalizeText(text) {
  return String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’']/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function tokens(text) {
  const normalized = normalizeText(text);
  return normalized ? normalized.split(' ').filter(Boolean) : [];
}

const STOPWORDS = new Set(`
a an the and or but of to for from in on at by with without into onto as is are was were be been being am
do does did can could may might must should will would shall have has had i you he she it we they me my your our
their his her its this that these those there here what which who whom whose where when why how much many long
often kind name tell hey please about over under between after before during each every per
un una uno di del della delle degli dei da dal dalla dalle in con su per tra fra e ed o ma che chi come dove
quando quanto quanti quante quale quali cosa si il lo la i gli le al alla ai nel nella nelle non piu anche
le les des du de et ou mais qui quoi comment combien quand ou pourquoi est sont avec pour dans sur sous
el los las unos unas del en con por para que quien como cuanto cuanta cuantos cuantas cuando donde
der die das den dem des ein eine einen einem einer und oder aber wie viel viele was wer wo wann warum
mit fur von zu im am auf
`.split(/\s+/).filter(Boolean));

export function contentTokens(text) {
  return tokens(text).filter(token => token.length >= 2 && !STOPWORDS.has(token));
}

export function ngrams(list, n) {
  const set = new Set();
  if (list.length < n) {
    if (list.length) set.add(list.join(' '));
    return set;
  }
  for (let i = 0; i + n <= list.length; i++) set.add(list.slice(i, i + n).join(' '));
  return set;
}

export function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const value of a) if (b.has(value)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

export function shingles(text, n = 4) {
  return ngrams(contentTokens(text), n);
}

export function textSimilarity(a, b, n = 4) {
  return jaccard(shingles(a, n), shingles(b, n));
}

export function editDistanceAtMostOne(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length === b.length) { i++; j++; } else if (a.length > b.length) i++; else j++;
  }
  if (i < a.length || j < b.length) edits++;
  return edits <= 1;
}

/** Deterministic 32-bit PRNG for seeded shuffles and cluster bootstraps. */
export function seededPrng(seedText) {
  const digest = createHash('sha256').update(String(seedText)).digest();
  let state = digest.readUInt32LE(0) || 0x9e3779b9;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x100000000;
  };
}

export function shuffleDeterministic(list, seedText) {
  const out = [...list];
  const rand = seededPrng(seedText);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function includesAllTokens(haystackText, needleValue) {
  const hayTokens = new Set(tokens(haystackText));
  const needle = tokens(needleValue);
  if (!needle.length) return false;
  return needle.every(token => hayTokens.has(token));
}

export function includesAnyCue(text, cues) {
  const normalized = ` ${normalizeText(text)} `;
  return cues.some(cue => normalized.includes(` ${normalizeText(cue)} `) || normalized.includes(normalizeText(cue)));
}
