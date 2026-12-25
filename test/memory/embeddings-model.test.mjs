/**
 * Opt-in, with the real model: SHARED_MEMORY_TEST_MODEL_DIR is a models folder filled by "shared-memory embeddings on".
 * Skipped otherwise, so that "npm test" needs no model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builtinEmbeddingProvider } from '../../local/embeddings/provider.mjs';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';

const modelsDir = process.env.SHARED_MEMORY_TEST_MODEL_DIR;

test('the real model finds a paraphrase in another language', { skip: !modelsDir && 'SHARED_MEMORY_TEST_MODEL_DIR is not set' }, async t => {
  const embedding = builtinEmbeddingProvider({ modelsDir });
  t.after(() => embedding.close());
  const db = await openLocalDb(':memory:');
  t.after(() => db.close());
  for (const [fact_id, content] of [['pet.food', 'The fictional dog Biscotto eats only salmon kibble.'], ['office.plant', 'The office fern must be watered twice a week.']]) {
    await setFactDirect(db, { collection: 'shared', fact_id, content, source: 'fixture' }, ownerPrincipal(), { unsigned: true });
  }
  const out = JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'search_facts', arguments: { collection: 'shared', query: 'Cosa mangia il cane?' } } }), createLocalContext(db, { embedding })));
  const { method, candidates } = out.result.structuredContent;
  assert.equal(method, 'hybrid');
  assert.equal(candidates[0].id, 'pet.food');
  assert.ok(candidates[0].similarity >= 0.35);
});
