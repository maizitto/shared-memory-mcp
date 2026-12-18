// A6. Standalone, offline benchmark; no dependencies beyond Node and the local service.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { openAnchorRuntime } from '../../local/anchor-operator.mjs';
import { LOCAL_OWNER } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { attachReceiptAttestation, generateOwnerKeyPair, importPrivateKey, registerOwnerKey, signChainHash } from '../../src/memory/attestation.mjs';
import { approveAndWrite, normalizeCommand, setCollectionCapacity } from '../../src/memory/ledger.mjs';

const script = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
const N = 10_000, trials = 20, warmups = 2, repeats = 4;
const MiB = 1024 ** 2, collection = 'a6-fictional';
const wallMs = 180_000, seedMs = 60_000, childMs = 10_000, heapMiB = 256;
const budget = {
  list_facts: { firstP95Ms: 300, steadyP95Ms: 200, steadyDeltaP95Ms: 100, maxStatements: { off: 4, advisory: 620 } },
  search_facts: { firstP95Ms: 250, steadyP95Ms: 180, steadyDeltaP95Ms: 50, maxStatements: { off: 16, advisory: 150 } },
  maxMeasurementRssMiB: 256
};
const sha = value => createHash('sha256').update(value).digest('hex');
const id = n => `a6.fact.${String(n).padStart(5, '0')}`;
const sector = n => `sector${String.fromCharCode(97 + (n % trials))}`;
const rssPeakMiB = () => process.resourceUsage().maxRSS / 1024; // Node reports KiB
const open = (dir, createDatabase) => openAnchorRuntime({
  dbPath: join(dir, 'memory.sqlite'), keysDir: join(dir, 'keys'), createDatabase
});

async function seed(dir) {
  const start = performance.now();
  assert.ok(!existsSync(join(dir, 'memory.sqlite')));
  const { db } = await open(dir, true);
  try {
    const owner = ownerPrincipal({ collections: [collection] });
    await setCollectionCapacity(db, owner, { collection, capacity: N });
    const now = Date.now();
    // Fixture-only bulk proposals; real approval, capacity and receipt triggers create every head.
    for (let offset = 0; offset < N; offset += 40) {
      const batch = [], items = [];
      for (let n = offset; n < offset + 40; n++) {
        const proposal_id = `a6.proposal.${n}`;
        const command = normalizeCommand({
          collection, request_id: `a6.request.${n}`, fact_id: id(n), operation: 'put', expected_version: 0,
          content: `Fictional ${sector(n)} relay inspection. Simulated observatory station ${n} reports clear signal.`,
          source: 'synthetic A6 fixture', observed_at: '2020-01-01', valid_from: '2020-01-01'
        });
        const expected_digest = sha(JSON.stringify({ owner_id: LOCAL_OWNER, ...command }));
        items.push({ proposal_id, expected_digest });
        batch.push(db.prepare(`INSERT INTO memory_proposals(
          id,owner_id,collection_id,request_id,digest,payload_json,fact_id,operation,expected_version,creator,created_at_ms,expires_at_ms
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
          proposal_id, LOCAL_OWNER, collection, command.request_id, expected_digest, JSON.stringify(command),
          command.fact_id, 'put', 0, 'connection:a6-fixture', now, now + 3_600_000
        ));
      }
      await db.batch(batch);
      assert.equal((await approveAndWrite(db, owner, { collection, items })).written.length, items.length);
    }

    const { key_id, public_jwk, private_jwk } = await generateOwnerKeyPair();
    const signerKey = await importPrivateKey(private_jwk);
    await registerOwnerKey(db, owner, { key_id, public_jwk, label: 'ephemeral A6 software key' });
    for (let n = 0; n < N; n++) {
      const a = await attachReceiptAttestation(db, {
        owner_id: LOCAL_OWNER, collection_id: collection, request_id: `a6.request.${n}`, key_id,
        signer: digest => signChainHash(signerKey, digest)
      });
      assert.equal(a.seq, n + 1);
    }

    const counts = {};
    for (const [label, table, where] of [
      ['active', 'memory_facts', 'WHERE deleted=0'],
      ['receipts', 'memory_receipts', ''],
      ['attestations', 'memory_receipt_attestations', ''],
      ['local_completed_jobs', 'memory_index_jobs', "WHERE state='done'"],
      ['derived_lexical_docs', 'memory_lexical_docs', ''],
      ['vectors', 'local_memory_vectors', ''],
      ['usage_rows', 'memory_local_usage', '']
    ]) {
      counts[label] = db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get().n;
    }
    assert.deepEqual(counts, {
      active: N, receipts: N, attestations: N, local_completed_jobs: N,
      derived_lexical_docs: 0, vectors: 0, usage_rows: 0
    });
    return { counts, sqlite: db.raw.prepare('SELECT sqlite_version() AS v').get().v, setupMs: performance.now() - start, setupPeakRssMiB: rssPeakMiB() };
  } finally { db.close(); }
}

// Instrument the underlying connection once, including raw anchor snapshot queries
// and telemetry writes. No change to queries, return values, or verifier behavior.
function meters(raw) {
  let sample;
  const prepare = raw.prepare.bind(raw), exec = raw.exec.bind(raw);
  raw.prepare = sql => {
    if (!sample) return prepare(sql);
    const start = performance.now();
    const stmt = prepare(sql);
    sample.sqlMs += performance.now() - start;
    for (const method of ['all', 'get', 'run']) {
      const call = stmt[method].bind(stmt);
      stmt[method] = (...args) => {
        const start = performance.now();
        const out = call(...args);
        sample.sqlMs += performance.now() - start;
        sample[method === 'run' ? 'writes' : 'reads']++;
        if (method === 'all') sample.rows += out.length;
        if (method === 'get' && out !== undefined) sample.rows++;
        return out;
      };
    }
    return stmt;
  };
  raw.exec = sql => {
    if (!sample) return exec(sql);
    const start = performance.now();
    const out = exec(sql);
    sample.sqlMs += performance.now() - start;
    sample.tx++;
    return out;
  };
  const subtle = globalThis.crypto.subtle;
  const verify = subtle.verify;
  subtle.verify = async function (...args) {
    const active = sample;
    if (active) active.verifyCalls++;
    const ok = await Reflect.apply(verify, this, args);
    if (active && ok) active.verifyTrue++;
    return ok;
  };
  return {
    start() { sample = { sqlMs: 0, reads: 0, writes: 0, tx: 0, rows: 0, verifyCalls: 0, verifyTrue: 0 }; },
    stop() { const out = sample; sample = null; return out; },
    restore() { delete raw.prepare; delete raw.exec; delete subtle.verify; }
  };
}

async function measure(dir, tool, mode, trial) {
  assert.ok(Object.hasOwn(budget, tool) && ['off', 'advisory'].includes(mode));
  assert.ok(Number.isInteger(trial) && trial >= 0 && trial < trials);
  const { db, anchorVerifier } = await open(dir, false);
  try {
    // Avoid a mode/order bias from inserting versus updating usage rows on first search.
    db.raw.exec('DELETE FROM memory_local_usage');
    const context = createLocalContext(db, { attestationMode: mode, collections: [collection], anchorVerifier });
    assert.equal(context.lexicalIndex, false);
    assert.equal(context.embedding.fingerprint, null);
    const isList = tool === 'list_facts', limit = isList ? 50 : 10;
    const meter = meters(db.raw);
    const samples = [];
    try {
      for (let i = 0; i < 1 + warmups + repeats; i++) {
        const group = (trial + i * 7) % trials;
        const args = { collection, limit, ...(isList ? {} : { mode: 'lexical', query: `${sector(group)} relay` }) };
        const line = JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: tool, arguments: args } });
        meter.start();
        const start = performance.now();
        const text = await handleLine(line, context);
        const ms = performance.now() - start;
        const sql = meter.stop();
        const { rss, heapUsed } = process.memoryUsage();
        const body = JSON.parse(text), data = body.result?.structuredContent;
        assert.ok(!body.error && body.result?.isError === false, text);
        const facts = isList ? data.facts : data.candidates;
        assert.equal(facts.length, limit);
        if (isList) assert.equal(data.has_more, true);
        else assert.equal(data.method, 'lexical');
        const expectedIds = Array.from({ length: limit }, (_, n) => id(isList ? n : group + n * trials));
        assert.deepEqual(facts.map(f => f.id), expectedIds);
        const expectedVerified = mode === 'advisory' ? limit : 0;
        for (const f of facts) {
          assert.equal(f.index_status, 'indexed'); // local commit marker, not a derived search index
          assert.equal(f.trust.signature.status, mode === 'advisory' ? 'verified' : 'not_checked');
          assert.equal(f.attestation?.status, mode === 'advisory' ? 'verified' : undefined);
          if (mode === 'advisory') assert.equal(f.trust.anchor_status, 'absent');
        }
        assert.equal(sql.verifyCalls, expectedVerified);
        assert.equal(sql.verifyTrue, expectedVerified);
        if (i === 0 || i > warmups) samples.push({
          ms, ...sql, statements: sql.reads + sql.writes + sql.tx,
          rssMiB: rss / MiB, heapMiB: heapUsed / MiB, returned: facts.length
        });
      }
    } finally { meter.restore(); }
    return { samples, peakRssMiB: rssPeakMiB() };
  } finally { db.close(); }
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
}

function describe(rows) {
  const summary = { n: rows.length };
  for (const field of ['ms', 'sqlMs', 'statements', 'reads', 'writes', 'tx', 'rows', 'rssMiB', 'heapMiB']) {
    summary[field] = stats(rows.map(r => r[field]));
  }
  const total = field => rows.reduce((sum, r) => sum + r[field], 0);
  return { ...summary, returned: total('returned'), verifyCalls: total('verifyCalls'), verifyTrue: total('verifyTrue') };
}

function sourceFingerprint() {
  const files = ['local', 'src/memory'].flatMap(dir => readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs')).map(entry => join(entry.parentPath, entry.name)));
  const chunks = [...files, script].sort().map(path => `${path.slice(root.length)}\0${sha(readFileSync(path))}\n`);
  return sha(chunks.join(''));
}

function main() {
  const start = performance.now();
  const sourceSha256 = sourceFingerprint();
  console.error(JSON.stringify({ budget, N, trials, warmups, repeats, wallMs, seedMs, childMs, heapMiB, sourceSha256 }));
  const dir = mkdtempSync(join(tmpdir(), 'shared-memory-a6-'));
  try {
    const launch = (timeout, ...args) => {
      const remaining = Math.floor(wallMs - (performance.now() - start));
      assert.ok(remaining > 0, 'A6 total time limit reached');
      const child = spawnSync(process.execPath, [`--max-old-space-size=${heapMiB}`, '--experimental-sqlite', script, '--child', dir, ...args], {
        encoding: 'utf8', env: { TZ: 'UTC', PATH: '' }, timeout: Math.min(timeout, remaining),
        killSignal: 'SIGKILL', maxBuffer: MiB
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, child.stderr || `child terminated: ${child.signal}`);
      return JSON.parse(child.stdout);
    };
    const fixture = launch(seedMs, 'seed');
    fixture.dbMiB = statSync(join(dir, 'memory.sqlite')).size / MiB;
    const cases = Object.keys(budget).filter(tool => tool !== 'maxMeasurementRssMiB')
      .flatMap(tool => ['off', 'advisory'].map(mode => ({ tool, mode, runs: [] })));
    for (let trial = 0; trial < trials; trial++) {
      // Rotate the starting case; each gets each of the four positions equally.
      for (let j = 0; j < cases.length; j++) {
        const c = cases[(trial + j) % cases.length];
        c.runs.push(launch(childMs, 'measure', c.tool, c.mode, String(trial)));
      }
    }
    assert.equal(sourceFingerprint(), sourceSha256, 'Source changed during run; discard this run');
    const results = cases.map(({ tool, mode, runs }) => ({
      tool, mode,
      first: describe(runs.map(r => r.samples[0])),
      steady: describe(runs.flatMap(r => r.samples.slice(1))),
      peakRssMiB: Math.max(...runs.map(r => r.peakRssMiB))
    }));
    const paired = Object.fromEntries(['list_facts', 'search_facts'].map(tool => {
      const [off, advisory] = cases.filter(c => c.tool === tool);
      const deltas = advisory.runs.map((r, trial) => r.samples.map((s, i) => s.ms - off.runs[trial].samples[i].ms));
      return [tool, { firstMs: stats(deltas.map(row => row[0])), steadyMs: stats(deltas.flatMap(row => row.slice(1))) }];
    }));
    const exceeded = [];
    function check(label, observed, ceiling) { if (observed > ceiling) exceeded.push({ label, observed, ceiling }); }
    for (const { tool, mode, first, steady, peakRssMiB } of results) {
      const limits = budget[tool], key = `${tool}/${mode}`;
      check(`${key}/firstP95Ms`, first.ms.p95, limits.firstP95Ms);
      check(`${key}/steadyP95Ms`, steady.ms.p95, limits.steadyP95Ms);
      check(`${key}/maxStatements`, Math.max(first.statements.max, steady.statements.max), limits.maxStatements[mode]);
      check(`${key}/peakRssMiB`, peakRssMiB, budget.maxMeasurementRssMiB);
    }
    for (const [tool, delta] of Object.entries(paired)) check(`${tool}/steadyDeltaP95Ms`, delta.steadyMs.p95, budget[tool].steadyDeltaP95Ms);
    console.log(JSON.stringify({
      environment: { node: process.version, platform: process.platform, arch: process.arch, release: release(), sourceSha256 },
      fixture, budget, trials, warmups, repeats, results, paired, exceeded, totalMs: performance.now() - start
    }, null, 2));
    if (exceeded.length) process.exitCode = 1;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const [command, dir, action, tool, mode, trial] = process.argv.slice(2);
if (command === undefined) main();
else if (command === '--child' && process.env.PATH === '' && basename(dir ?? '').startsWith('shared-memory-a6-')) {
  assert.ok(action === 'seed' || action === 'measure');
  console.log(JSON.stringify(action === 'seed' ? await seed(dir) : await measure(dir, tool, mode, Number(trial))));
} else throw new Error('Run without arguments; the benchmark creates its own temporary SQLite fixture.');
