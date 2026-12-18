/**
 * Isolated deterministic Answerability Engine prototype contract. Runtime
 * search/MCP/Worker paths are intentionally not wired to this module yet.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ANSWERABILITY_ENGINE_VERSION, ANSWERABILITY_STATUSES,
  DEFAULT_ANSWERABILITY_POLICY, evaluateAnswerability, normalizeAnswerabilityPolicy,
} from '../../evals/retrieval/experiments/answerability-engine.mjs';

const fixture = JSON.parse(await readFile(new URL('../../evals/retrieval/experiments/answerability-regressions.json', import.meta.url), 'utf8'));

test('answerability engine: hard fictional multilingual regressions cover supported/uncertain/abstained', () => {
  assert.deepEqual(ANSWERABILITY_STATUSES, ['supported', 'uncertain', 'abstained']);
  for (const c of fixture.cases) {
    const out = evaluateAnswerability(c.query, c.candidates);
    assert.equal(out.status, c.expected_status, c.id);
    assert.deepEqual(out.candidates.map(x => x.id), c.expected_ids, c.id);
    if (out.status !== 'supported') assert.deepEqual(out.candidates, [], c.id);
    assert.deepEqual(out.candidates, c.candidates.filter(x => c.expected_ids.includes(x.id)), c.id);
    if (c.expect_exact_passthrough) {
      assert.deepEqual(out.candidates, c.candidates, c.id);
      assert.equal(out.candidates[0], c.candidates[0], c.id);
      assert.equal(out.candidates[1], c.candidates[1], c.id);
    }
    assert.equal(out.diagnostics.format, 'shared-memory-answerability-result-v1');
    assert.equal(out.diagnostics.version, ANSWERABILITY_ENGINE_VERSION);
    assert.equal(out.diagnostics.examined, c.candidates.length);
  }
});

test('uncertain is neither supported nor a correct abstention and exposes no rejected metadata', () => {
  const ambiguous = fixture.cases.find(c => c.id === 'reg.ambiguity.conflicting-values');
  const out = evaluateAnswerability(ambiguous.query, ambiguous.candidates);
  assert.equal(out.status, 'uncertain');
  assert.deepEqual(out.candidates, []);
  assert.equal(out.diagnostics.reasons.ambiguous_value, 1);
  const temporal = fixture.cases.find(c => c.id === 'reg.temporal.conflict-now-vs-formerly');
  assert.equal(evaluateAnswerability(temporal.query, temporal.candidates).status, 'uncertain');
  const rejected = [{ id: 'secret.excluded.42', content: 'SECRET_EXCLUDED_TEXT', retrieval: { channels: ['semantic'] } }];
  const hidden = evaluateAnswerability('What is the Wi-Fi password for the Kestrel lighthouse?', rejected);
  assert.equal(hidden.status, 'abstained');
  assert.deepEqual(hidden.candidates, []);
  const serialized = JSON.stringify(hidden);
  assert.equal(serialized.includes('secret.excluded.42'), false);
  assert.equal(serialized.includes('SECRET_EXCLUDED_TEXT'), false);
  assert.equal(serialized.includes('Kestrel lighthouse'), false);
  assert.deepEqual(evaluateAnswerability('What is the fare?', []).status, 'abstained');
});

test('answerability engine is pure, Worker-safe and isolated from user/runtime paths', async () => {
  const engine = await readFile(new URL('../../evals/retrieval/experiments/answerability-engine.mjs', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s/m.test(engine), false);
  assert.equal(/node:sqlite|node:fs|node:child_process|fetch\s*\(/.test(engine), false);
  for (const path of ['../../src/memory/search.mjs', '../../src/memory/indexer.mjs', '../../src/memory/mcp.mjs']) {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.equal(/answerability/i.test(source), false, path);
  }
  assert.throws(() => normalizeAnswerabilityPolicy({ unknown: 1 }), { code: 'INVALID_ARGUMENTS' });
  assert.throws(() => normalizeAnswerabilityPolicy({ minKeywordCoverage: 2 }), { code: 'INVALID_ARGUMENTS' });
  assert.throws(() => evaluateAnswerability('x', [{ content: 'a' }]), { code: 'INVALID_QUERY' });
  assert.throws(() => evaluateAnswerability('What is the fare?', 'not-array'), { code: 'INVALID_CANDIDATES' });
  assert.equal(normalizeAnswerabilityPolicy(null), DEFAULT_ANSWERABILITY_POLICY);
});
