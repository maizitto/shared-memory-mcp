/** One screen about the local memory file. Read-only. */
import { statSync } from 'node:fs';
import { DEFAULT_COLLECTION, openLocalDb, parseOwnerCollections } from './db.mjs';
import { listPending } from './review.mjs';
import { inChatEnabled, signingAbsent } from './in-chat.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from './runtime.mjs';
import { currentRows, isCurrent, getCollectionCapacity } from '../src/memory/ledger.mjs';

export async function status(db, collectionOrList = DEFAULT_COLLECTION, { keysDir, attestationMode = 'off' } = {}) {
  const cols = parseOwnerCollections(collectionOrList);
  const owner = ownerPrincipal({ collections: cols });
  const perCol = [];
  let totalFacts = 0;
  let totalCapacity = 0;
  for (const col of cols) {
    const facts = (await currentRows(db, owner.owner_id, col)).filter(row => isCurrent(row));
    const cap = await getCollectionCapacity(db, owner.owner_id, col);
    totalFacts += facts.length;
    totalCapacity += cap;
    perCol.push({ collection: col, facts: facts.length, capacity: cap });
  }
  const pending = await listPending(db, owner);
  let bytes = null;
  if (db.path !== ':memory:') try { bytes = statSync(db.path).size; } catch { /* file vanished */ }
  return { database: db.path, bytes, collection: cols[0], collections: perCol, facts: totalFacts, capacity: totalCapacity,
    pending_proposals: pending.length, pending_blocked: pending.filter(p => p.problem).length,
    oldest_pending_expires_at: pending.length ? new Date(Math.min(...pending.map(p => p.expires_at_ms))).toISOString() : null,
    ...(inChatEnabled(db) && { in_chat_review: keysDir === undefined || signingAbsent(db, keysDir, attestationMode) ? 'on' : 'inactive' }),
    node: process.version };
}

/** Stable local-only self-test result schema. Never includes paths, environment, user data, stacks or credentials. */
export const SELF_TEST_SCHEMA = 'shared-memory-local-self-test-v1';
export const LOCAL_SELF_TEST_REQUIRED_TOOLS = Object.freeze([
  'propose_fact', 'put_fact', 'delete_fact', 'get_fact', 'list_facts', 'get_memory_changes', 'search_facts'
]);
export const LOCAL_SELF_TEST_DOES_NOT_CHECK = Object.freeze([
  'user_memory_database', 'user_keystore', 'client_connections', 'cloud_deployment'
]);
const CHECK_NAMES = Object.freeze(['node_runtime', 'sqlite_in_memory', 'local_mcp_init', 'required_tools', 'proposal_smoke']);
const SUGGESTIONS = Object.freeze({
  NODE_UNSUPPORTED: 'Install Node.js 22.16 or newer (22.x), 23.11 or newer (23.x), or 24 or newer from nodejs.org, then run shared-memory self-test again.',
  SQLITE_UNAVAILABLE: 'Node.js built-in SQLite could not be used in a temporary in-memory database. Update or reinstall Node.js to a supported version, then run shared-memory self-test again.',
  MCP_INIT_FAILED: 'The local MCP server did not start in the temporary in-memory test. Reinstall the shared-memory package from its official source, then run shared-memory self-test again.',
  REQUIRED_TOOLS_MISSING: 'Some required MCP tools were not available in the temporary test. Reinstall the shared-memory package from its official source so all tools are present, then run shared-memory self-test again.',
  UNEXPECTED_APPROVAL_TOOL: 'The temporary MCP surface exposed an unexpected approval tool. Reinstall the shared-memory package from its official source, then run shared-memory self-test again.',
  PROPOSAL_SMOKE_FAILED: 'The fictional test proposal was not kept pending as expected. Reinstall or update the package, then run shared-memory self-test again. No real memory was changed.',
  SELF_TEST_FAILED: 'The local self-test could not finish. Run it again; if it keeps failing, reinstall the shared-memory package or update Node.js to a supported version.'
});

/** Same version range as the CLI preflight: 22.16+ (22.x), 23.11+ (23.x) or 24+. */
export function nodeVersionSupported(version = process.versions.node) {
  const match = /^v?(\d+)\.(\d+)(?:\.|$)/.exec(String(version));
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]);
  return !(major < 22 || (major === 22 && minor < 16) || (major === 23 && minor < 11));
}

const check = (name, ok, code, skipped = false) => ({ name, ok: Boolean(ok), skipped, code });
const skipped = name => check(name, false, 'SKIPPED', true);

function buildResult(checks, suggestions = []) {
  const byName = new Map(checks.map(entry => [entry.name, entry]));
  const ordered = CHECK_NAMES.map(name => byName.get(name) ?? skipped(name));
  const ok = ordered.every(entry => entry.ok && !entry.skipped);
  const derived = ordered.filter(entry => !entry.ok && !entry.skipped).map(entry => SUGGESTIONS[entry.code]).filter(Boolean);
  return {
    schema: SELF_TEST_SCHEMA,
    scope: 'local-runtime-in-memory-fixture',
    ok,
    checks: ordered,
    suggestions: ok ? [] : [...new Set([...suggestions, ...derived])],
    does_not_check: [...LOCAL_SELF_TEST_DOES_NOT_CHECK],
    wrote_files: false,
    used_network: false
  };
}

export function selfTestExitCode(result) {
  return result?.ok === true ? 0 : 1;
}

export function localSelfTestText(result) {
  const lines = ['Local self-test (temporary in-memory fixture; no real memory was opened)'];
  for (const entry of result.checks) {
    const state = entry.ok ? 'ok' : entry.skipped ? `skipped (${entry.code})` : `FAILED (${entry.code})`;
    lines.push(`${entry.name}: ${state}`);
  }
  lines.push(`Result: ${result.ok ? 'PASSED' : 'FAILED'}`);
  if (result.suggestions.length) {
    lines.push('', 'What to do:');
    for (const suggestion of result.suggestions) lines.push(`- ${suggestion}`);
  }
  lines.push('', 'This does not check your memory database, keystore, client connections or cloud deployment.');
  return lines.join('\n');
}

async function runChecks({
  nodeVersion = process.versions.node,
  openDatabase = path => openLocalDb(path),
  createContext = (db, options) => createLocalContext(db, options),
  handle = (line, context, options) => handleLine(line, context, options)
} = {}) {
  if (!nodeVersionSupported(nodeVersion)) {
    return buildResult([
      check('node_runtime', false, 'NODE_UNSUPPORTED'),
      ...CHECK_NAMES.slice(1).map(skipped)
    ]);
  }
  const checks = [check('node_runtime', true, 'OK')];
  let db = null;
  let context = null;
  let sqliteUsable = false, mcpReady = false, toolsReady = false;
  try {
    try {
      db = await openDatabase(':memory:');
      if (!db || db.path !== ':memory:') throw new Error('not an in-memory database');
      const one = await db.prepare('SELECT 1 AS value').first();
      if (Number(one?.value) !== 1) throw new Error('wrong scalar result');
      await db.prepare('CREATE TABLE local_self_test_probe (value TEXT NOT NULL)').run();
      await db.prepare('INSERT INTO local_self_test_probe (value) VALUES (?)').bind('fictional').run();
      const probe = await db.prepare('SELECT value FROM local_self_test_probe').first();
      if (probe?.value !== 'fictional') throw new Error('round trip failed');
      const tables = await db.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema
        WHERE type='table' AND name IN ('memory_facts','memory_proposals','memory_receipts')`).first();
      if (Number(tables?.n) !== 3) throw new Error('schema missing');
      sqliteUsable = true;
      checks.push(check('sqlite_in_memory', true, 'OK'));
    } catch {
      checks.push(check('sqlite_in_memory', false, 'SQLITE_UNAVAILABLE'));
    }

    if (sqliteUsable) {
      try {
        context = await createContext(db, {
          client: 'self-test', collections: [DEFAULT_COLLECTION], attestationMode: 'off'
        });
        const initReply = await handle(JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shared-memory-self-test', version: '1' } }
        }), context, { recordUsage: false });
        const init = JSON.parse(initReply);
        if (init?.result?.serverInfo?.name !== 'shared-memory-mcp' || !init?.result?.capabilities?.tools) {
          throw new Error('initialize mismatch');
        }
        mcpReady = true;
        checks.push(check('local_mcp_init', true, 'OK'));
      } catch {
        checks.push(check('local_mcp_init', false, 'MCP_INIT_FAILED'));
      }
    } else {
      checks.push(skipped('local_mcp_init'));
    }

    if (mcpReady) {
      try {
        const listReply = await handle(JSON.stringify({
          jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}
        }), context, { recordUsage: false });
        const listed = JSON.parse(listReply);
        const names = Array.isArray(listed?.result?.tools) ? listed.result.tools.map(tool => tool?.name).filter(name => typeof name === 'string') : [];
        if (LOCAL_SELF_TEST_REQUIRED_TOOLS.some(name => !names.includes(name))) {
          checks.push(check('required_tools', false, 'REQUIRED_TOOLS_MISSING'));
        } else if (names.some(name => /approv/i.test(name))) {
          checks.push(check('required_tools', false, 'UNEXPECTED_APPROVAL_TOOL'));
        } else {
          toolsReady = true;
          checks.push(check('required_tools', true, 'OK'));
        }
      } catch {
        checks.push(check('required_tools', false, 'REQUIRED_TOOLS_MISSING'));
      }
    } else {
      checks.push(skipped('required_tools'));
    }

    if (toolsReady) {
      try {
        const proposeReply = await handle(JSON.stringify({
          jsonrpc: '2.0', id: 3, method: 'tools/call',
          params: { name: 'propose_fact', arguments: {
            collection: DEFAULT_COLLECTION, operation: 'put', fact_id: 'selftest.fictional', expected_version: 0,
            content: 'Fictional local self-test proposal that must stay pending and never become memory.',
            source: 'fictional local self-test', observed_at: '2020-01-01T00:00:00Z', valid_from: '2020-01-01T00:00:00Z'
          } }
        }), context, { recordUsage: false });
        const proposed = JSON.parse(proposeReply);
        const proposal = proposed?.result?.structuredContent;
        if (proposed?.result?.isError === true || proposal?.status !== 'pending' ||
            typeof proposal?.proposal_id !== 'string' || !proposal.proposal_id ||
            typeof proposal?.digest !== 'string' || !proposal.digest) {
          throw new Error('proposal was not pending');
        }
        const factsReply = await handle(JSON.stringify({
          jsonrpc: '2.0', id: 4, method: 'tools/call',
          params: { name: 'list_facts', arguments: { collection: DEFAULT_COLLECTION } }
        }), context, { recordUsage: false });
        const facts = JSON.parse(factsReply);
        if (facts?.result?.isError === true || !Array.isArray(facts?.result?.structuredContent?.facts) ||
            facts.result.structuredContent.facts.length !== 0) {
          throw new Error('a fact was written');
        }
        const putReply = await handle(JSON.stringify({
          jsonrpc: '2.0', id: 5, method: 'tools/call',
          params: { name: 'put_fact', arguments: { collection: DEFAULT_COLLECTION, proposal_id: proposal.proposal_id } }
        }), context, { recordUsage: false });
        const put = JSON.parse(putReply);
        if (put?.result?.isError !== true || put?.result?.structuredContent?.error !== 'APPROVAL_REQUIRED') {
          throw new Error('unapproved write was not refused');
        }
        const counts = await db.prepare(`SELECT
          (SELECT COUNT(*) FROM memory_facts) AS facts,
          (SELECT COUNT(*) FROM memory_receipts) AS receipts,
          (SELECT COUNT(*) FROM memory_approvals) AS approvals,
          (SELECT COUNT(*) FROM memory_proposals WHERE status='pending') AS pending`).first();
        if (Number(counts?.facts) !== 0 || Number(counts?.receipts) !== 0 ||
            Number(counts?.approvals) !== 0 || Number(counts?.pending) !== 1) {
          throw new Error('unexpected writes');
        }
        checks.push(check('proposal_smoke', true, 'OK'));
      } catch {
        checks.push(check('proposal_smoke', false, 'PROPOSAL_SMOKE_FAILED'));
      }
    } else {
      checks.push(skipped('proposal_smoke'));
    }
  } finally {
    if (db) try { db.close(); } catch { /* best effort for the temporary database */ }
  }
  return buildResult(checks);
}

/** Explicit local diagnostic: in-memory SQLite and MCP smoke only; never resolves a database or signer. */
export async function runLocalSelfTest(options = {}) {
  try {
    return await runChecks(options);
  } catch {
    return buildResult(CHECK_NAMES.map(name => check(name, false, 'SELF_TEST_FAILED')));
  }
}
