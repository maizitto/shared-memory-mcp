/**
 * Pure hybrid answerability helpers (offline experiment code, not imported by
 * runtime paths). Grants, canonical hydration and exact-ID lookup stay in the
 * existing searchFacts path; these functions only post-process canonical
 * candidates. No model is called here; an optional verified cross-encoder
 * scorer may be injected by the benchmark runner.
 */
import { evaluateAnswerability } from '../../retrieval/experiments/answerability-engine.mjs';

export function hybridAnswerability(query, candidates, { policy } = {}) {
  return evaluateAnswerability(query, candidates, { policy });
}

/**
 * Optional cross-encoder reranker. `scores` must be real scores aligned with
 * `candidates` (one finite number per candidate). Exact-ID candidates are
 * protected and pass the complete original list unchanged, matching the
 * answerability contract. No score is invented or defaulted.
 */
export function rerankWithCrossEncoder(query, candidates, { scores, threshold } = {}) {
  if (typeof query !== 'string') throw Object.assign(new Error('INVALID_QUERY'), { code: 'INVALID_QUERY' });
  if (!Array.isArray(candidates)) throw Object.assign(new Error('INVALID_CANDIDATES'), { code: 'INVALID_CANDIDATES' });
  if (!Array.isArray(scores) || scores.length !== candidates.length
    || scores.some(score => typeof score !== 'number' || !Number.isFinite(score))) {
    throw Object.assign(new Error('INVALID_SCORES'), { code: 'INVALID_SCORES' });
  }
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) throw Object.assign(new Error('INVALID_THRESHOLD'), { code: 'INVALID_THRESHOLD' });
  if (!candidates.length) return { status: 'abstained', candidates: [], scores: [] };
  if (candidates.some(candidate => candidate?.retrieval?.channels?.includes('exact_id'))) {
    return { status: 'supported', candidates: [...candidates], scores: [...scores], exact_id_passthrough: true };
  }
  const ranked = candidates.map((candidate, index) => ({ candidate, score: scores[index], index }))
    .sort((a, b) => b.score - a.score || (a.candidate.id ?? '').localeCompare(b.candidate.id ?? '') || a.index - b.index);
  const kept = ranked.filter(item => item.score >= threshold).map(item => item.candidate);
  return { status: kept.length ? 'supported' : 'abstained', candidates: kept, scores: ranked.map(item => item.score) };
}

/**
 * Pipeline variant: canonical hybrid candidates are gated/reranked by the
 * cross-encoder scores, then the deterministic Answerability Engine verifies
 * the kept canonical evidence. Exact-ID candidates keep their protected
 * passthrough through both stages. No extra facts are fetched.
 */
export function hybridCrossEncoderAnswerability(query, candidates, { scores, threshold, policy } = {}) {
  const gated = rerankWithCrossEncoder(query, candidates, { scores, threshold });
  if (!gated.candidates.length) return { status: 'abstained', candidates: [] };
  return evaluateAnswerability(query, gated.candidates, { policy });
}

export const HYBRID_ADAPTER_FORMAT = 'shared-memory-answerability-hybrid-adapter-v1';
