/** CLI evolution end-to-end: verify-evidence, doctor workspace/usage, as-of, layer resolve, git ledger, evidence eval. Fictional data only. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, assistantPrincipal, ownerPrincipal } from '../../local/runtime.mjs';
import { proposeFact, approveAndWrite } from '../../src/memory/ledger.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
const EVIDENCE_EVAL = fileURLToPath(new URL('../../evals/evidence/run.mjs', import.meta.url));

let dir, dbPath, workspace, db;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cli-evolution-'));
  dbPath = join(dir, 'memory.db');
  workspace = join(dir, 'workspace');
  await mkdir(workspace, { recursive: true });
  db = await openLocalDb(dbPath);
});
afterEach(async () => {
  try { db.close(); } catch { /* already closed */ }
  await rm(dir, { recursive: true, force: true });
});

const cli = (...args) => spawnSync(process.execPath, ['--experimental-sqlite', CLI, ...args, '--db', dbPath], {
  encoding: 'utf8',
  env: { ...process.env, SHARED_MEMORY_HOME: join(dir, 'home'), SHARED_MEMORY_KEY_PASSPHRASE: '' }
});

async function putFact({
  collection = 'shared', id, content, links, witnesses,
  observed_at = '2020-01-01T00:00:00Z', valid_from = '2020-01-01T00:00:00Z',
  expected_version = 0, source = 'fictional cli test'
}) {
  const writer = assistantPrincipal({ collections: [collection] });
  const owner = ownerPrincipal({ collections: [collection] });
  const proposal = await proposeFact(db, writer, {
    collection, fact_id: id, operation: 'put', expected_version, content, source, observed_at, valid_from,
    ...(links !== undefined && { links }),
    ...(witnesses !== undefined && { witnesses })
  });
  const result = await approveAndWrite(db, owner, { collection, items: [{ proposal_id: proposal.proposal_id, expected_digest: proposal.digest }] });
  assert.ok(result.written.includes(proposal.proposal_id), `approved ${id}`);
  return proposal;
}

test('verify-evidence: exit 0 with clean workspace, exit 1 and reports drift after the file changes', async () => {
  await mkdir(join(workspace, 'config'), { recursive: true });
  const stationsPath = join(workspace, 'config', 'stations.json');
  await writeFile(stationsPath, JSON.stringify({ active_station: 'north-ridge' }));

  await putFact({ id: 'station.base', content: 'Fictional Aurora base station rule.' });
  await putFact({
    id: 'station.rule',
    content: 'Fictional Aurora station rule follows the config.',
    links: [{ type: 'depends_on', target_id: 'station.base' }],
    witnesses: [
      { kind: 'file_exists', path: 'config/stations.json' },
      { kind: 'json_path', path: 'config/stations.json', pointer: '/active_station', expected: 'north-ridge' }
    ]
  });

  const clean = cli('verify-evidence', '--workspace', workspace, '--json');
  assert.equal(clean.status, 0, clean.stderr);
  const cleanReport = JSON.parse(clean.stdout);
  assert.equal(cleanReport.drifted, false);
  assert.equal(cleanReport.summary.workspace_drifted, 0);
  assert.equal(cleanReport.summary.dependency_drift, 0);
  assert.equal(cleanReport.collections[0].workspace_evidence.checked_witnesses, 2);
  assert.equal(cleanReport.collections[0].workspace_evidence.drifted_fact_ids.length, 0);

  await writeFile(stationsPath, JSON.stringify({ active_station: 'lake-echo' }));
  const drifted = cli('verify-evidence', '--workspace', workspace, '--json');
  assert.equal(drifted.status, 1, drifted.stderr);
  const driftedReport = JSON.parse(drifted.stdout);
  assert.equal(driftedReport.drifted, true);
  assert.equal(driftedReport.summary.workspace_drifted, 1);
  assert.ok(driftedReport.collections[0].drifted_fact_ids.includes('station.rule'));
  assert.deepEqual(driftedReport.collections[0].workspace_evidence.drifted_fact_ids, ['station.rule']);

  const text = cli('verify-evidence', '--workspace', workspace);
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stdout, /workspace drifted station\.rule/);
  assert.match(text.stdout, /Evidence drift detected/);
});

test('doctor --workspace --usage --json reports usage tracked by handleLine and workspace evidence', async () => {
  await mkdir(join(workspace, 'docs'), { recursive: true });
  await writeFile(join(workspace, 'docs', 'note.txt'), 'fictional workspace note\n');
  await putFact({ id: 'fact.read', content: 'Fictional Aurora read fact.' });
  await putFact({ id: 'fact.search', content: 'Fictional Aurora search fact mentions the lighthouse.' });
  await putFact({
    id: 'ws.fact',
    content: 'Fictional Aurora workspace fact.',
    witnesses: [{ kind: 'file_exists', path: 'docs/note.txt' }]
  });

  const context = createLocalContext(db, { collections: ['shared'] });
  const read = JSON.parse(await handleLine(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_fact', arguments: { collection: 'shared', id: 'fact.read' } }
  }), context));
  assert.equal(read.result.isError, false);
  const searched = JSON.parse(await handleLine(JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_facts', arguments: { collection: 'shared', query: 'lighthouse' } }
  }), context));
  assert.equal(searched.result.isError, false);
  assert.notEqual(searched.result.structuredContent.candidates.length, 0);

  const run = cli('doctor', '--workspace', workspace, '--usage', '--json');
  assert.equal(run.status, 0, run.stderr);
  const reports = JSON.parse(run.stdout);
  const report = reports.find(item => item.collection === 'shared');
  assert.ok(report);
  assert.ok(report.workspace_evidence);
  assert.equal(report.workspace_evidence.checked_witnesses, 1);
  assert.equal(report.workspace_evidence.drifted, 0);
  assert.equal(report.summary.workspace_drifted, 0);
  assert.equal(report.summary.workspace_unverifiable, 0);
  assert.ok(report.usage);
  assert.equal(report.usage.total_facts, 3);
  assert.equal(report.usage.accessed_facts, 2);
  assert.deepEqual(report.usage.never_accessed, ['ws.fact']);
  assert.equal(report.summary.never_accessed, 1);
  assert.equal(report.summary.cold_facts, report.usage.cold_facts.length);
  const top = new Map(report.usage.top_accessed.map(item => [item.fact_id, item]));
  assert.ok((top.get('fact.read')?.read_count ?? 0) >= 1);
  assert.ok((top.get('fact.search')?.search_hit_count ?? 0) >= 1);

  const legacy = cli('doctor', '--json');
  assert.equal(legacy.status, 0, legacy.stderr);
  const legacyReport = JSON.parse(legacy.stdout).find(item => item.collection === 'shared');
  assert.equal('workspace_evidence' in legacyReport, false);
  assert.equal('usage' in legacyReport, false);
  assert.equal('never_accessed' in legacyReport.summary, false);

  const human = cli('doctor', '--workspace', workspace, '--usage');
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /workspace evidence/);
  assert.match(human.stdout, /never accessed ws\.fact/);
  assert.match(human.stdout, /usage:/);
});

test('as-of reads a single fact and a list at a recorded time', async () => {
  await putFact({ id: 'asof.fact', content: 'Fictional Aurora as-of v1.' });
  await putFact({ id: 'asof.fact', content: 'Fictional Aurora as-of v2.', expected_version: 1 });
  const T1 = Date.UTC(2025, 0, 1), T2 = Date.UTC(2025, 0, 2);
  const stamp = (version, ms) => db.raw.prepare(
    "UPDATE memory_versions SET recorded_at_ms=? WHERE owner_id='local-owner' AND collection_id='shared' AND fact_id='asof.fact' AND version=?"
  ).run(ms, version);
  stamp(1, T1);
  stamp(2, T2);

  const single = cli('as-of', '--at', '2020-06-01T00:00:00Z', '--recorded-at', new Date(T1).toISOString(), '--id', 'asof.fact', '--json');
  assert.equal(single.status, 0, single.stderr);
  const fact = JSON.parse(single.stdout);
  assert.equal(fact.id, 'asof.fact');
  assert.equal(fact.version, 1);
  assert.equal(fact.content, 'Fictional Aurora as-of v1.');
  assert.equal(fact.as_of.recorded_at, new Date(T1).toISOString());

  const list = cli('as-of', '--at', '2020-06-01T00:00:00Z', '--recorded-at', new Date(T2).toISOString(), '--json');
  assert.equal(list.status, 0, list.stderr);
  const listed = JSON.parse(list.stdout);
  assert.equal(listed.collection, 'shared');
  assert.equal(listed.facts.length, 1);
  assert.equal(listed.facts[0].version, 2);
  assert.equal(listed.facts[0].content, 'Fictional Aurora as-of v2.');
});

test('layer resolve applies precedence and reports override provenance', async () => {
  await putFact({ collection: 'base', id: 'policy.note', content: 'Fictional Aurora base policy.' });
  await putFact({ collection: 'base', id: 'base.only', content: 'Fictional Aurora base only note.' });
  await putFact({ collection: 'override', id: 'policy.note', content: 'Fictional Aurora override policy.' });

  const run = cli('layer', 'resolve', '--layers', 'base,override', '--json');
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.layers, ['base', 'override']);
  assert.equal(result.total_facts, 2);
  assert.equal(result.override_count, 1);
  const winner = result.facts.find(fact => fact.id === 'policy.note');
  assert.equal(winner.layer, 'override');
  assert.equal(winner.content, 'Fictional Aurora override policy.');
  assert.deepEqual(winner.overrides, [{ layer: 'base', version: 1 }]);
  const baseOnly = result.facts.find(fact => fact.id === 'base.only');
  assert.equal(baseOnly.layer, 'base');
  assert.equal(Object.hasOwn(baseOnly, 'overrides'), false);

  const single = cli('layer', 'resolve', '--layers', 'base,override', '--id', 'policy.note', '--json');
  assert.equal(single.status, 0, single.stderr);
  const one = JSON.parse(single.stdout);
  assert.equal(one.layer, 'override');
  assert.deepEqual(one.overrides, [{ layer: 'base', version: 1 }]);
});

test('git export, diff and import: import creates only pending proposals', async () => {
  await putFact({ id: 'git.a', content: 'Fictional Aurora git alpha.' });
  await putFact({ id: 'git.b', content: 'Fictional Aurora git beta.' });
  const ledgerPath = join(dir, 'ledger.jsonl');
  const exported = cli('git', 'export', '--out', ledgerPath, '--collection', 'shared');
  assert.equal(exported.status, 0, exported.stderr);
  assert.match(exported.stderr, /Wrote/);
  const exportedText = await readFile(ledgerPath, 'utf8');
  const lines = exportedText.trim().split('\n');
  assert.equal(JSON.parse(lines[0]).fact_count, 2);

  const stdoutExport = cli('git', 'export', '--collection', 'shared');
  assert.equal(stdoutExport.status, 0, stdoutExport.stderr);
  assert.equal(JSON.parse(stdoutExport.stdout.trim().split('\n')[0]).fact_count, 2);

  await putFact({ id: 'git.c', content: 'Fictional Aurora git gamma.' });

  const header = JSON.parse(lines[0]);
  const facts = lines.slice(1).map(line => JSON.parse(line));
  const changed = facts
    .filter(fact => fact.id !== 'git.b')
    .map(fact => fact.id === 'git.a' ? { ...fact, content: 'Fictional Aurora git alpha edited in ledger.' } : fact);
  changed.push({
    id: 'git.d', version: 1, content: 'Fictional Aurora git delta added in ledger.',
    source: 'fictional cli test', observed_at: '2020-01-01T00:00:00.000Z', valid_from: '2020-01-01T00:00:00.000Z', expires_at: null
  });
  changed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  await writeFile(ledgerPath, [JSON.stringify({ ...header, fact_count: changed.length }), ...changed.map(fact => JSON.stringify(fact))].join('\n') + '\n');

  const diffRun = cli('git', 'diff', '--in', ledgerPath, '--collection', 'shared', '--json');
  assert.equal(diffRun.status, 0, diffRun.stderr);
  const diff = JSON.parse(diffRun.stdout);
  assert.deepEqual(diff.added.map(item => item.id), ['git.d']);
  assert.deepEqual(diff.updated.map(item => item.id), ['git.a']);
  assert.deepEqual(diff.removed.map(item => item.id).sort(), ['git.b', 'git.c']);

  const importRun = cli('git', 'import', '--in', ledgerPath, '--collection', 'shared', '--json');
  assert.equal(importRun.status, 0, importRun.stderr);
  const imported = JSON.parse(importRun.stdout);
  assert.deepEqual(imported.counts, { added: 1, updated: 1, removed: 2 });
  assert.equal(imported.proposed.length, 4);
  assert.ok(imported.proposed.every(item => item.status === 'pending'));

  const alpha = db.raw.prepare("SELECT payload_json FROM memory_versions WHERE owner_id='local-owner' AND collection_id='shared' AND fact_id='git.a' AND version=1").get();
  assert.equal(JSON.parse(alpha.payload_json).content, 'Fictional Aurora git alpha.');
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM memory_facts WHERE owner_id='local-owner' AND collection_id='shared' AND id='git.d'").get().n, 0);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE owner_id='local-owner' AND collection_id='shared' AND status='pending'").get().n, 4);
});

test('capacity command shows default 200, stores --set 350 and status reflects it', () => {
  const initial = cli('capacity');
  assert.equal(initial.status, 0, initial.stderr);
  assert.match(initial.stdout, /capacity 200/);

  const updated = cli('capacity', '--set', '350');
  assert.equal(updated.status, 0, updated.stderr);
  assert.match(updated.stdout, /capacity 350/);

  const json = cli('capacity', '--json');
  assert.equal(json.status, 0, json.stderr);
  const state = JSON.parse(json.stdout);
  assert.equal(state.collection, 'shared');
  assert.equal(state.capacity, 350);
  assert.equal(state.live_facts, 0);
  assert.equal(state.valid_facts, 0);

  const shown = cli('status');
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /facts +0 of 350/);

  const invalid = cli('capacity', '--set', '0');
  assert.equal(invalid.status, 2);
});

test('eval:evidence --check passes with frozen labels', () => {
  const run = spawnSync(process.execPath, ['--experimental-sqlite', EVIDENCE_EVAL, '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /evidence eval matches the frozen labels/);
});
