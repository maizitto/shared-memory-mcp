/** Checks the local-default v3 measurement against a fresh run and guards the seven original v2 rows. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateLocalDefault } from '../../evals/retrieval/v3/local-default.mjs';
import { keys as originalKeys } from '../../evals/retrieval/v3/report.mjs';

const round = (_, v) => typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 1e4) / 1e4 : v;

test('recorded evals/retrieval/v3/local-default.json matches a fresh lexical run', async () => {
  const recorded = readFileSync(new URL('../../evals/retrieval/v3/local-default.json', import.meta.url), 'utf8');
  const fresh = await evaluateLocalDefault();
  assert.equal(JSON.stringify(fresh, round, 2) + '\n', recorded);
  assert.equal(fresh.control_matches_published_fallback, true);
  assert.equal(fresh.summary.control.abstained, 44);
  assert.equal(fresh.summary['local-default'].abstained, 4);
  assert.equal(fresh.summary['local-default'].leaked, 0);
});

test('results.json keeps all seven original rows with the same keys plus local-default', () => {
  const results = JSON.parse(readFileSync(new URL('../../evals/retrieval/results.json', import.meta.url), 'utf8'));
  const keys = results.rows.map(r => r.key);
  assert.deepEqual(keys.slice(0, originalKeys.length), originalKeys);
  assert.ok(keys.includes('local-default'));
  for (const key of originalKeys) assert.ok(Object.hasOwn(results.observed, key), key);
  assert.ok(Object.hasOwn(results.observed, 'local-default'));
});
