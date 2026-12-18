import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAnswerShape, ANSWER_FRAMES } from '../../evals/retrieval/experiments/answer-shape.mjs';

const policy = { frames: ANSWER_FRAMES, matchModifier: true };
const candidate = (content, channel = 'semantic') => ({ content, retrieval: { channels: [channel] } });

test('answer shape needs a currency/fee value and a matching modifier in the same clause', () => {
  const missing = [candidate('Transit costs $6; parking opens at 10:00.')];
  assert.deepEqual(applyAnswerShape(missing, 'How much is parking?', policy), []);
  const present = [...missing, candidate('Parking costs 2.50 euros.')];
  assert.equal(applyAnswerShape(present, 'How much is parking?', policy), present);
  assert.equal(applyAnswerShape(present, '¿Cuánto cuesta?', policy), present);
});

test('answer shape matches a requested relation, including explicit negative evidence', () => {
  const unrelated = [candidate('The co-op sells fruit. Members enjoy honey at breakfast.')];
  assert.deepEqual(applyAnswerShape(unrelated, 'Does the co-op sell honey?', policy), []);
  const evidence = [...unrelated, candidate('The co-op does not sell honey.')];
  assert.equal(applyAnswerShape(evidence, 'Does the co-op sell honey?', policy), evidence);
  assert.deepEqual(applyAnswerShape([candidate('The depot has 30 trucks.')], 'How many buses does the depot have?', policy), []);
});

test('answer shape cannot change exact IDs, reorder results, or veto unclassified questions', () => {
  const mixed = [candidate('No suitable value.'), candidate('A plain note.', 'exact_id')];
  assert.equal(applyAnswerShape(mixed, 'What is the email address?', policy), mixed);
  const unknown = [candidate('A plain note.')];
  assert.equal(applyAnswerShape(unknown, 'Could you elaborate?', policy), unknown);
  assert.equal(applyAnswerShape(unknown, 'When and where do we meet?', policy), unknown);
  assert.deepEqual(applyAnswerShape([], 'What is the email address?', policy), []);
});
