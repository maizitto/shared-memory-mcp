/** Offline check of the recorded built-in model run and of the documents that quote it. No model, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkReport, checkQuotedNumbers, readDocs } from '../../evals/retrieval/v3/local-builtin.mjs';

const stored = () => JSON.parse(readFileSync(new URL('../../evals/retrieval/v3/local-builtin.json', import.meta.url), 'utf8'));

test('the recorded built-in model results give the stored metrics and the quoted numbers', () => {
  const result = checkReport();
  checkQuotedNumbers(readDocs(), result);
  assert.equal(result.summary['holdout-v3'].leaked, 0);
  assert.equal(result.summary['v2-holdout'].leaked, 0);
});

test('a changed input, fingerprint, result or quoted number is rejected', () => {
  assert.throws(() => checkReport({ ...stored(), model_fingerprint: 'builtin:other' }), /Run --write again/);
  const otherCorpus = stored();
  otherCorpus.inputs.corpus_v3_sha256 = '0'.repeat(64);
  assert.throws(() => checkReport(otherCorpus), /corpus changed/);
  const edited = stored();
  const row = edited.observed.v3.find(r => r.result_ids.length);
  row.result_ids = []; row.results = [];
  assert.throws(() => checkReport(edited), /do not follow/);
  const docs = readDocs();
  docs['README.it.md'] = docs['README.it.md'].replace(/passato da 0,\d\d a 0,\d\d/, 'passato da 0,76 a 0,99');
  assert.throws(() => checkQuotedNumbers(docs, checkReport()), /README\.it\.md/);
});
