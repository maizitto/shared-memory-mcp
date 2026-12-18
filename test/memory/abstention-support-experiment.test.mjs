/** Isolated support-score abstention experiment; runtime src/memory/abstention.mjs keeps its legacy policy untouched. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySupportPolicy, normalizeSupportPolicy } from '../../evals/retrieval/experiments/support-policy.mjs';

test('support-score experiment: exact IDs pass, weak margin does not veto, fuzzy coverage and relative support work', () => {
  const sem = (id, similarity, channels = ['semantic'], content = 'unrelated words') => ({ id, similarity, content, retrieval: { channels } });
  const policy = { supportThreshold: 0.55, supportSimilarityWeight: 1, supportInformativeWeight: 0.5, supportRareWeight: 0, supportLexicalWeight: 0, supportMarginWeight: 0 };
  const exact = applySupportPolicy([{ id: 'a.b', similarity: 0.01, retrieval: { channels: ['exact_id', 'semantic'] } }, sem('weak', 0.2)], { query: 'a.b', mode: 'hybrid', policy });
  assert.deepEqual(exact.candidates.map(c => c.id), ['a.b']);
  assert.equal(exact.policy_version, 'abstention-experiment-v1');
  assert.deepEqual(exact.reasons, { below_support: 1 });
  const fuzzy = applySupportPolicy([sem('f', 0.2, ['lexical', 'semantic'], 'The Halcyon ferry fares'), sem('x', 0.2, ['semantic'], 'unrelated text')],
    { query: 'Halcyon ferri fare', mode: 'hybrid', policy });
  assert.deepEqual(fuzzy.candidates.map(c => c.id), ['f']);
  const flat = applySupportPolicy([sem('a', 0.6, ['semantic'], 'harbor crane schedule'), sem('b', 0.595, ['semantic'], 'harbor crane hours')],
    { query: 'harbor crane schedule', mode: 'hybrid', policy });
  assert.deepEqual(flat.candidates.map(c => c.id), ['a', 'b']);
  const relative = { supportThreshold: 0.6, supportSimilarityWeight: 1, supportInformativeWeight: 0, supportRareWeight: 0, supportLexicalWeight: 0.2, supportMarginWeight: 0.5 };
  const rel = applySupportPolicy([sem('top', 0.62, ['lexical', 'semantic'], 'anything'), sem('low', 0.4, ['semantic'], 'anything')],
    { query: 'anything', mode: 'hybrid', policy: relative });
  assert.deepEqual(rel.candidates.map(c => c.id), ['top']);
  assert.throws(() => normalizeSupportPolicy({ supportThreshold: 1.5 }), { message: 'INVALID_ARGUMENTS' });
  assert.throws(() => normalizeSupportPolicy({ supportRareWeight: 11 }), { message: 'INVALID_ARGUMENTS' });
  assert.throws(() => normalizeSupportPolicy({ unknown: 1 }), { message: 'INVALID_ARGUMENTS' });
});
