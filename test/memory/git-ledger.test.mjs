/** Git-backed team ledger: deterministic JSONL export/parse, diff and proposal-only sync. Native SQLite, fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDb } from '../../local/db.mjs';
import { proposeFact, approveProposal, commitProposal, getFact, MemoryError } from '../../src/memory/ledger.mjs';
import {
  GIT_LEDGER_FORMAT, serializeGitLedger, parseGitLedger,
  exportCollectionToGitLedger, diffGitLedgerWithDb, proposeGitLedgerSync,
} from '../../local/git-ledger.mjs';

const OWNER = 'owner-demo', COL = 'shared';
const error = code => e => e instanceof MemoryError && e.code === code;
const WRITER = { owner_id: OWNER, subject: 'client-writer', collections: [COL], scopes: ['memory:read', 'memory:write'] };
const REVIEWER = { owner_id: OWNER, subject: 'owner-review', collections: [COL], scopes: ['memory:approve', 'memory:read'] };

let db, seq = 0, tmp;
beforeEach(async () => {
  db = await new LocalDb(':memory:').init();
  seq = 0;
  tmp = await mkdtemp(join(tmpdir(), 'sm-git-ledger-'));
});
afterEach(async () => {
  db.close();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

async function putFact({ fact_id, content, expected_version = 0 }) {
  seq++;
  const command = {
    collection: COL, request_id: `git-req-${seq}`, fact_id, operation: 'put', expected_version: expected_version === 0 ? 0 : expected_version,
    content, source: 'fictional-git-source', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z',
  };
  const p = await proposeFact(db, WRITER, command);
  await approveProposal(db, REVIEWER, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, WRITER, { collection: COL, proposal_id: p.proposal_id }, 'put');
}

const ledgerFact = (id, version, content) => ({
  id, version, content, source: 'fictional-git-source',
  observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z', expires_at: null,
});

test('serialize/parse round-trip is deterministic byte-for-byte and ordered by id', async () => {
  await putFact({ fact_id: 'fact-b', content: 'Fictional beta.' });
  await putFact({ fact_id: 'fact-a', content: 'Fictional alpha.' });
  await putFact({ fact_id: 'fact-a', content: 'Fictional alpha revised.', expected_version: 1 });

  const f1 = join(tmp, 'ledger-1.jsonl'), f2 = join(tmp, 'ledger-2.jsonl');
  const e1 = await exportCollectionToGitLedger(db, WRITER, { collection: COL, filePath: f1 });
  const e2 = await exportCollectionToGitLedger(db, WRITER, { collection: COL, filePath: f2 });
  assert.equal(e1.fact_count, 2);
  assert.equal(e2.fact_count, 2);
  const t1 = await readFile(f1, 'utf8'), t2 = await readFile(f2, 'utf8');
  assert.equal(t1, t2);

  const lines = t1.trim().split('\n');
  assert.equal(lines.length, 3);
  const header = JSON.parse(lines[0]);
  assert.equal(header.format, GIT_LEDGER_FORMAT);
  assert.equal(header.collection, COL);
  assert.equal(header.fact_count, 2);
  assert.deepEqual(Object.keys(JSON.parse(lines[1])), ['id', 'version', 'content', 'source', 'observed_at', 'valid_from', 'expires_at']);
  assert.equal(JSON.parse(lines[1]).id, 'fact-a');
  assert.equal(JSON.parse(lines[2]).id, 'fact-b');

  const parsed = parseGitLedger(t1);
  assert.equal(parsed.format, GIT_LEDGER_FORMAT);
  assert.equal(parsed.collection, COL);
  assert.deepEqual(parsed.facts.map(f => [f.id, f.version, f.content]), [
    ['fact-a', 2, 'Fictional alpha revised.'],
    ['fact-b', 1, 'Fictional beta.'],
  ]);
  const direct = serializeGitLedger([ledgerFact('fact-z', 1, 'Z'), ledgerFact('fact-a', 1, 'A')], { collection: COL });
  assert.equal(JSON.parse(direct.split('\n')[1]).id, 'fact-a');
});

test('diff reports added, updated, removed and unchanged facts', async () => {
  await putFact({ fact_id: 'fact-a', content: 'Fictional alpha.' });
  await putFact({ fact_id: 'fact-a', content: 'Fictional alpha v2.', expected_version: 1 });
  await putFact({ fact_id: 'fact-b', content: 'Fictional beta.' });
  await putFact({ fact_id: 'fact-c', content: 'Fictional gamma.' });

  const ledger = serializeGitLedger([
    ledgerFact('fact-a', 2, 'Fictional alpha from git.'),
    ledgerFact('fact-c', 1, 'Fictional gamma.'),
    ledgerFact('fact-d', 1, 'Fictional delta from git.'),
  ], { collection: COL });

  const diff = await diffGitLedgerWithDb(db, WRITER, { collection: COL, jsonlText: ledger });
  assert.deepEqual(diff.added.map(f => f.id), ['fact-d']);
  assert.deepEqual(diff.updated.map(u => u.id), ['fact-a']);
  assert.equal(diff.updated[0].db.content, 'Fictional alpha v2.');
  assert.equal(diff.updated[0].ledger.content, 'Fictional alpha from git.');
  assert.deepEqual(diff.removed.map(f => f.id), ['fact-b']);
  assert.deepEqual(diff.unchanged.map(f => f.id), ['fact-c']);
});

test('M06: inactive (expired/future) heads are compared and proposed against their actual version', async () => {
  seq++;
  const expiredCommand = {
    collection: COL, request_id: `git-req-${seq}`, fact_id: 'fact-expired', operation: 'put', expected_version: 0,
    content: 'Fictional expired fact.', source: 'fictional-git-source',
    observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z', expires_at: '2021-01-01T00:00:00Z'
  };
  const p = await proposeFact(db, WRITER, expiredCommand);
  await approveProposal(db, REVIEWER, { collection: COL, proposal_id: p.proposal_id, expected_digest: p.digest });
  await commitProposal(db, WRITER, { collection: COL, proposal_id: p.proposal_id }, 'put');

  const same = serializeGitLedger([{ ...ledgerFact('fact-expired', 1, 'Fictional expired fact.'), expires_at: '2021-01-01T00:00:00Z' }], { collection: COL });
  const unchanged = await diffGitLedgerWithDb(db, WRITER, { collection: COL, jsonlText: same });
  assert.deepEqual(unchanged.unchanged.map(f => f.id), ['fact-expired']);
  assert.deepEqual(unchanged.added, []);

  const changed = serializeGitLedger([{ ...ledgerFact('fact-expired', 1, 'Fictional expired fact revised.'), expires_at: '2021-01-01T00:00:00Z' }], { collection: COL });
  const result = await proposeGitLedgerSync(db, WRITER, { collection: COL, jsonlText: changed });
  assert.deepEqual(result.counts, { added: 0, updated: 1, removed: 0 });
  assert.equal(result.proposed[0].expected_version, 1);
  assert.equal(result.proposed[0].change, 'updated');
});

test('proposeGitLedgerSync creates only pending proposals and never mutates approved facts', async () => {
  await putFact({ fact_id: 'fact-a', content: 'Fictional alpha.' });
  await putFact({ fact_id: 'fact-a', content: 'Fictional alpha v2.', expected_version: 1 });
  await putFact({ fact_id: 'fact-b', content: 'Fictional beta.' });
  await putFact({ fact_id: 'fact-c', content: 'Fictional gamma.' });

  const ledger = serializeGitLedger([
    ledgerFact('fact-a', 2, 'Fictional alpha from git.'),
    ledgerFact('fact-c', 1, 'Fictional gamma.'),
    ledgerFact('fact-d', 1, 'Fictional delta from git.'),
  ], { collection: COL });

  const beforeFacts = db.raw.prepare('SELECT COUNT(*) AS n FROM memory_facts').get().n;
  const result = await proposeGitLedgerSync(db, WRITER, { collection: COL, jsonlText: ledger });
  assert.deepEqual(result.counts, { added: 1, updated: 1, removed: 1 });
  assert.equal(result.proposed.length, 3);
  assert.ok(result.proposed.every(p => p.status === 'pending'));

  const byChange = Object.fromEntries(result.proposed.map(p => [p.change, p]));
  assert.equal(byChange.added.fact_id, 'fact-d');
  assert.equal(byChange.added.operation, 'put');
  assert.equal(byChange.added.expected_version, 0);
  assert.equal(byChange.updated.fact_id, 'fact-a');
  assert.equal(byChange.updated.operation, 'put');
  assert.equal(byChange.updated.expected_version, 2);
  assert.equal(byChange.removed.fact_id, 'fact-b');
  assert.equal(byChange.removed.operation, 'delete');
  assert.equal(byChange.removed.expected_version, 1);

  // Approved facts untouched.
  const alpha = await getFact(db, WRITER, { collection: COL, id: 'fact-a' });
  assert.equal(alpha.content, 'Fictional alpha v2.');
  assert.equal((await getFact(db, WRITER, { collection: COL, id: 'fact-b' })).content, 'Fictional beta.');
  await assert.rejects(getFact(db, WRITER, { collection: COL, id: 'fact-d' }), error('NOT_FOUND'));
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM memory_facts').get().n, beforeFacts);
  const pending = db.raw.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status='pending'").get().n;
  assert.equal(pending, 3);
});

test('malformed JSONL, wrong format, schema drift and duplicate IDs are rejected', () => {
  const good = serializeGitLedger([ledgerFact('fact-a', 1, 'A')], { collection: COL });
  parseGitLedger(good);
  const factLine = good.trim().split('\n')[1];
  const header = JSON.stringify({ format: GIT_LEDGER_FORMAT, collection: COL, fact_count: 2 });
  const bad = [
    '', 'not json', '\n',
    JSON.stringify({ format: 'wrong', collection: COL, fact_count: 0 }),
    JSON.stringify({ format: GIT_LEDGER_FORMAT, collection: 'bad id!', fact_count: 0 }),
    `${header}\n${factLine}\n${factLine}\n`,
    `${JSON.stringify({ format: GIT_LEDGER_FORMAT, collection: COL, fact_count: 1 })}\nnot json\n`,
    `${JSON.stringify({ format: GIT_LEDGER_FORMAT, collection: COL, fact_count: 1 })}\n${JSON.stringify({ id: 'fact-a' })}\n`,
    `${JSON.stringify({ format: GIT_LEDGER_FORMAT, collection: COL, fact_count: 1 })}\n${JSON.stringify({ ...ledgerFact('fact-a', 1, 'A'), extra: 1 })}\n`,
    `${JSON.stringify({ format: GIT_LEDGER_FORMAT, collection: COL, fact_count: 0 })}\nextra\n`,
  ];
  for (const text of bad) assert.throws(() => parseGitLedger(text), error('INVALID_GIT_LEDGER'), text);
  assert.throws(() => serializeGitLedger([ledgerFact('fact-a', 1, 'A'), ledgerFact('fact-a', 2, 'B')], { collection: COL }), error('INVALID_GIT_LEDGER'));
});
