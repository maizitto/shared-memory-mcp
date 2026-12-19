#!/usr/bin/env node
// Opt-in local-only correctness rehearsal: node scripts/soak-local.mjs --cycles 100
// Each run owns its temporary HOME and SQLite file. No caller-supplied paths.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openLocalDb } from '../local/db.mjs';
import { ownerPrincipal } from '../local/runtime.mjs';
import { approveProposal } from '../src/memory/ledger.mjs';

const cli = fileURLToPath(new URL('../bin/shared-memory.mjs', import.meta.url));

function options(args) {
  const result = { cycles: 100, timeoutMs: 180000 };
  const seen = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!['--cycles', '--timeout-ms'].includes(key) || seen.has(key) || !/^[0-9]+$/.test(value ?? ''))
      throw new Error('Invalid options; use --cycles N --timeout-ms N.');
    seen.add(key);
    result[key === '--cycles' ? 'cycles' : 'timeoutMs'] = Number(value);
  }
  // Without an explicit --timeout-ms, scale the run budget with the cycle count (60 ms per
  // cycle, at least 180 s): 10,000 cycles took 195-260 s on local machines, above a flat 180 s.
  if (!seen.has('--timeout-ms')) result.timeoutMs = Math.max(180000, result.cycles * 60);
  if (!Number.isSafeInteger(result.cycles) || result.cycles < 1 || result.cycles > 10000 ||
      !Number.isSafeInteger(result.timeoutMs) || result.timeoutMs < 1000 || result.timeoutMs > 3600000)
    throw new Error('Options outside permitted bounds.');
  return result;
}

function session(path, home, collection, label, requestTimeout) {
  const child = spawn(process.execPath, [cli, 'serve', '--db', path, '--client', label,
    '--collection', collection, '--no-anchors'], {
    env: { HOME: home, SHARED_MEMORY_HOME: home, PATH: '/usr/bin:/bin', LANG: 'C' },
    stdio: ['pipe', 'pipe', 'ignore']
  });
  let buffer = '', id = 0, exited = false;
  const pending = new Map();
  const fail = () => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('MCP session failed')); }
    pending.clear();
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise(resolve => child.on('close', () => { exited = true; fail(); resolve(); }));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let n; (n = buffer.indexOf('\n')) !== -1;) {
      const line = buffer.slice(0, n); buffer = buffer.slice(n + 1);
      let packet;
      try { packet = JSON.parse(line); } catch { fail(); child.kill(); return; }
      const p = pending.get(packet.id);
      if (p) { pending.delete(packet.id); clearTimeout(p.timer); p.resolve(packet); }
    }
  });
  function request(method, params) {
    if (exited) return Promise.reject(new Error('MCP session closed'));
    return new Promise((resolve, reject) => {
      const next = ++id;
      const timer = setTimeout(() => {
        pending.delete(next); reject(new Error('MCP request timeout')); child.kill();
      }, requestTimeout);
      pending.set(next, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
    });
  }
  return {
    request,
    async call(name, args) {
      const packet = await request('tools/call', { name, arguments: args });
      assert.ok(packet.result && !packet.error, 'MCP response');
      return { ...packet.result.structuredContent, isError: packet.result.isError };
    },
    kill() { child.kill('SIGKILL'); },
    async close() {
      if (!exited) child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      try { await closed; } finally { clearTimeout(timer); }
    }
  };
}

async function main() {
  const { cycles, timeoutMs } = options(process.argv.slice(2));
  const start = performance.now();
  const dir = await mkdtemp(join(tmpdir(), 'shared-memory-soak-'));
  const home = join(dir, 'home'), path = join(dir, 'fictional.sqlite');
  const sessions = [];
  let ownerDb, timedOut = false, report;
  const deadline = setTimeout(() => { timedOut = true; for (const s of sessions) s.kill(); }, timeoutMs);
  const counts = { cycles: 0, proposals: 0, approvals: 0, winners: 0, conflicts: 0,
    replays: 0, reads: 0, forbidden: 0, deletions: 0 };
  try {
    await mkdir(home, { mode: 0o700 });
    process.env.HOME = home;
    process.env.SHARED_MEMORY_HOME = home;
    ownerDb = await openLocalDb(path);
    const owner = ownerPrincipal({ collections: ['alpha', 'beta'] });
    for (const col of ['alpha', 'beta']) for (let n = 0; n < 2; n++)
      sessions.push(session(path, home, col, `fictional-${col}-${n}`, Math.min(timeoutMs, 15000)));
    await Promise.all(sessions.map(s => s.request('initialize', { protocolVersion: '2025-06-18' })));

    async function propose(s, col, version, request, operation = 'put') {
      const p = await s.call('propose_fact', {
        collection: col, fact_id: 'fictional.dome', operation, expected_version: version,
        request_id: request, ...(operation === 'put' ? {
          content: `Fictional observatory dome ${request}.`, source: 'fictional soak',
          observed_at: '2020-01-01'
        } : {})
      });
      assert.equal(p.status, 'pending'); counts.proposals++; return p;
    }
    async function approve(col, p) {
      await approveProposal(ownerDb, owner, { collection: col, proposal_id: p.proposal_id, expected_digest: p.digest });
      counts.approvals++;
    }
    const versions = [0, 0];
    for (let i = 0; i < cycles; i++) {
      if (timedOut) throw new Error('Run timeout');
      const index = i % 2, col = index ? 'beta' : 'alpha', other = index ? 'alpha' : 'beta';
      const [a, b] = sessions.slice(index * 2, index * 2 + 2);
      const [p, q] = await Promise.all([
        propose(a, col, versions[index], `cycle-${i}-a`),
        propose(b, col, versions[index], `cycle-${i}-b`)
      ]);
      await approve(col, p); await approve(col, q);
      const results = await Promise.all([a.call('put_fact', { collection: col, proposal_id: p.proposal_id }),
        b.call('put_fact', { collection: col, proposal_id: q.proposal_id })]);
      assert.equal(results.filter(r => r.status === 'stored' && !r.replayed).length, 1);
      assert.equal(results.filter(r => r.isError && r.error === 'VERSION_CONFLICT').length, 1);
      counts.winners++; counts.conflicts++; versions[index]++;
      const winner = results[0].status === 'stored' ? p : q;
      const replay = await a.call('put_fact', { collection: col, proposal_id: winner.proposal_id });
      assert.equal(replay.status, 'stored'); assert.equal(replay.replayed, true);
      assert.equal(replay.fact.version, versions[index]); counts.replays++;
      const [get, list, search, denied, deniedList, deniedSearch, deniedWrite] = await Promise.all([
        a.call('get_fact', { collection: col, id: 'fictional.dome' }),
        b.call('list_facts', { collection: col }),
        a.call('search_facts', { collection: col, query: 'observatory', mode: 'lexical' }),
        a.call('get_fact', { collection: other, id: 'fictional.dome' }),
        a.call('list_facts', { collection: other }),
        a.call('search_facts', { collection: other, query: 'observatory', mode: 'lexical' }),
        a.call('propose_fact', { collection: other, fact_id: 'fictional.dome', operation: 'put',
          expected_version: 0, content: 'Fictional unauthorized proposal.', source: 'fictional soak' })
      ]);
      assert.equal(get.version, versions[index]);
      assert.equal(list.facts.find(f => f.id === 'fictional.dome')?.version, versions[index]);
      assert.equal(search.candidates.find(f => f.id === 'fictional.dome')?.version, versions[index]);
      for (const result of [denied, deniedList, deniedSearch, deniedWrite]) {
        assert.equal(result.error, 'FORBIDDEN'); assert.equal(result.isError, true);
        assert.equal(result.content, undefined); assert.equal(result.facts, undefined);
        assert.equal(result.candidates, undefined);
      }
      counts.reads += 3; counts.forbidden += 4; counts.cycles++;
    }
    for (let index = 0; index < 2; index++) {
      if (!versions[index]) continue;
      const col = index ? 'beta' : 'alpha', s = sessions[index * 2];
      const p = await propose(s, col, versions[index], `delete-${index}`, 'delete');
      await approve(col, p);
      assert.equal((await s.call('delete_fact', { collection: col, proposal_id: p.proposal_id })).status, 'deleted');
      assert.equal((await s.call('get_fact', { collection: col, id: 'fictional.dome' })).error, 'NOT_FOUND');
      assert.equal((await s.call('list_facts', { collection: col })).facts.length, 0);
      assert.equal((await s.call('search_facts', { collection: col, query: 'observatory', mode: 'lexical' })).candidates.length, 0);
      counts.deletions++;
    }
    await Promise.all(sessions.map(s => s.close()));
    ownerDb.close(); ownerDb = null;
    const reopened = await openLocalDb(path);
    try {
      assert.equal(reopened.raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.equal(reopened.raw.prepare('SELECT COUNT(*) AS n FROM memory_facts WHERE deleted=1').get().n, counts.deletions);
      assert.equal(reopened.raw.prepare('SELECT COUNT(*) AS n FROM memory_receipts').get().n, counts.winners + counts.deletions);
    } finally { reopened.close(); }
    if (timedOut) throw new Error('Run timeout');
    report = { kind: 'local-sqlite-mcp-soak', counts,
      duration_ms: Math.round(performance.now() - start), parent_rss_bytes: process.memoryUsage().rss,
      integrity_check: 'ok' };
  } finally {
    clearTimeout(deadline);
    try {
      await Promise.all(sessions.map(s => s.close()));
    } finally {
      try { if (ownerDb) ownerDb.close(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  }
  console.log(JSON.stringify(report));
}

main().catch(() => { console.error('Local soak failed or timed out; inspect execution and temporary resources.'); process.exitCode = 1; });
