/** First run: runnable review command, npx launcher, partial search, compact trust, session-start context and help. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine, ownerPrincipal } from '../../local/runtime.mjs';
import { setFactDirect, listPending, approve } from '../../local/review.mjs';
import { CLIENTS, NPX_SPEC, windowsQuote, clientConfig, reviewCommand, claudeCodeHookConfig } from '../../local/config.mjs';
import { instructionsText } from '../../local/instructions.mjs';
import { searchFacts } from '../../src/memory/search.mjs';
import { DEFAULT_ABSTENTION_POLICY as abstentionPolicy } from '../../src/memory/abstention.mjs';

const CLI = fileURLToPath(new URL('../../bin/shared-memory.mjs', import.meta.url));
let dir, path, db, context;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'first run ')); path = join(dir, 'memory.db'); db = await openLocalDb(path); context = createLocalContext(db, { compactTrust: true }); });
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

const rpc = async (method, params, ctx = context) => JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), ctx)).result;
const tool = async (name, args, ctx) => (await rpc('tools/call', { name, arguments: args }, ctx)).structuredContent;
const save = (fact_id, content, extra = {}, collection = 'shared') => setFactDirect(db, { collection, fact_id, content, source: 'fictional test', ...extra }, ownerPrincipal({ collections: [collection] }), { unsigned: true });
const search = (query, extra = {}, ctx) => tool('search_facts', { collection: 'shared', query, ...extra }, ctx);
const cli = (args, env = {}) => spawnSync(process.execPath, ['--experimental-sqlite', CLI, ...args], { encoding: 'utf8', cwd: dir, env: { ...process.env, HOME: join(dir, 'home'), SHARED_MEMORY_HOME: join(dir, 'home memory'), SHARED_MEMORY_DB: '', ...env } });

test('review command is absolute, quoted and carries only non-default options', () => {
  const base = { platform: 'linux', execPath: '/opt/fictional node/bin/node', binPath: '/opt/fictional app/bin/shared-memory.mjs' };
  assert.equal(reviewCommand({ ...base, database: join(homedir(), '.shared-memory-mcp', 'memory.db'), collection: ['shared'] }),
    "'/opt/fictional node/bin/node' '/opt/fictional app/bin/shared-memory.mjs' review");
  const custom = reviewCommand({ ...base, database: relative(process.cwd(), path), collection: 'shared,aurora' });
  assert.ok(custom.endsWith(`review --db '${resolve(path)}' --collection 'shared,aurora'`) || custom.endsWith(`review --db '${resolve(path)}' --collection shared,aurora`), custom);
});

test('every assistant-facing approval text shows a runnable command and keeps approval with the owner', async () => {
  const relativeContext = createLocalContext(db, { databasePath: relative(process.cwd(), path), collections: ['shared', 'aurora'] });
  const proposal = await tool('propose_fact', { collection: 'shared', fact_id: 'aurora.note', operation: 'put', expected_version: 0, content: 'Fictional note.', source: 'fictional' }, relativeContext);
  const init = await rpc('initialize', {}, relativeContext);
  const described = (await rpc('tools/list', {}, relativeContext)).tools.find(t => t.name === 'propose_fact').description;
  const refused = await tool('put_fact', { collection: 'shared', proposal_id: proposal.proposal_id }, relativeContext);
  for (const text of [proposal.next_step, init.instructions, described, refused.hint, instructionsText({ database: path, collections: ['shared', 'aurora'] })]) {
    assert.ok(text.includes(CLI) && /--db ['"]/.test(text) && text.includes(resolve(path)), text);
    assert.ok(text.includes('Never run the review, set, confirm or ui commands yourself: approval belongs to the owner.'), text);
  }
  assert.match(instructionsText(), /next_step/);
  assert.ok(!instructionsText({ collections: ['aurora'] }).includes(CLI), 'no command for an unknown database');
});

test('an npx cache copy is never printed, in any client format', () => {
  const options = { execPath: '/opt/fictional/node', binPath: '/home/fictional/.npm/_npx/abc123/node_modules/@maizitto/shared-memory-mcp/bin/shared-memory.mjs', database: path };
  const texts = [...CLIENTS.map(kind => clientConfig(kind, options).text), reviewCommand(options), claudeCodeHookConfig(options).text];
  for (const text of texts) {
    assert.doesNotMatch(text, /_npx/);
    assert.ok(text.includes(NPX_SPEC) && text.includes('-y'), text);
  }
  assert.match(reviewCommand(options), /^npx -y github:maizitto\/shared-memory-mcp review --db /);
  const parsed = JSON.parse(clientConfig('json', options).text).mcpServers['shared-memory'];
  assert.deepEqual(parsed, { command: 'npx', args: ['-y', NPX_SPEC, 'serve', '--client', 'my-assistant', '--db', path] });
});

test('local search falls back to marked partial matches only when strict search is empty', async () => {
  await save('aurora.package-manager', 'Aurora uses pnpm.');
  for (const query of ['How do I run Aurora\'s tests?', 'What does Aurora use']) {
    const found = await search(query);
    assert.deepEqual(found.candidates.map(c => c.id), ['aurora.package-manager'], query);
    assert.equal(found.match, 'partial'); assert.equal(found.evidence, 'partial_matches');
    assert.equal(found.candidates[0].retrieval.match, 'partial');
    assert.match(found.note, /only some words.*unrelated/);
    assert.equal(found.source, 'local-sqlite'); assert.doesNotMatch(found.note, /D1/);
  }
  const strict = await search('Aurora pnpm');
  assert.equal(strict.match, undefined); assert.equal(strict.candidates[0].retrieval.match, undefined);
  for (const query of ['What is the capital of France?', 'come si chiama il mio']) {
    const empty = await search(query);
    assert.deepEqual(empty.candidates, [], query); assert.equal(empty.evidence, 'no_candidates'); assert.match(empty.hint, /keywords.*list_facts/);
  }
});

test('partial matches are capped and never surface deleted, expired or other-collection facts', async () => {
  for (const n of [1, 2, 3, 4, 5]) await save(`borealis.item${n}`, `Borealis fictional item number ${n}.`);
  await tool('propose_fact', { collection: 'shared', fact_id: 'zephyr.expired', operation: 'put', expected_version: 0, content: 'Zephyr was retired.', source: 'fictional',
    observed_at: '2020-01-01', expires_at: '2020-02-01' });
  await save('zephyr.other', 'Zephyr belongs elsewhere.', {}, 'aurora');
  await save('zephyr.deleted', 'Zephyr will be deleted.');
  await tool('propose_fact', { collection: 'shared', fact_id: 'zephyr.deleted', operation: 'delete', expected_version: 1 });
  const owner = ownerPrincipal();
  for (const pending of await listPending(db, owner)) await approve(db, pending, owner, { unsigned: true });
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM memory_facts WHERE id IN ('zephyr.expired','zephyr.deleted')").get().n, 2);
  assert.equal((await search('borealis schedule tomorrow evening')).candidates.length, 3);
  assert.equal((await search('borealis schedule tomorrow evening', { limit: 2 })).candidates.length, 2);
  assert.deepEqual((await search('zephyr deployment schedule tomorrow')).candidates, []);
  assert.equal((await tool('search_facts', { collection: 'aurora', query: 'zephyr' })).error, 'FORBIDDEN');
});

test('cloud-style search and calibrated abstention are unchanged', async () => {
  await save('aurora.package-manager', 'Aurora uses pnpm.');
  const principal = context.principal, args = { collection: 'shared', query: 'What does Aurora use' };
  const plain = await searchFacts(db, principal, args, { defaultSearchMode: 'lexical' });
  assert.deepEqual(plain.candidates, []); assert.equal(plain.source, 'D1'); assert.equal(plain.hint, undefined); assert.equal(plain.match, undefined);
  const gated = await searchFacts(db, principal, { ...args, mode: 'hybrid' }, { partialFallback: true, abstentionPolicy,
    embedding: { fingerprint: 'fictional', embed: async () => [1] }, vectors: { query: async () => ({ matches: [] }) } });
  assert.deepEqual(gated.candidates, []); assert.equal(gated.match, undefined);
  const ungated = await searchFacts(db, principal, { ...args, mode: 'hybrid' }, { partialFallback: true,
    embedding: { fingerprint: 'fictional', embed: async () => [1] }, vectors: { query: async () => ({ matches: [] }) } });
  assert.equal(ungated.match, 'partial');
  const strict = await search('What does Aurora use', {}, createLocalContext(db, { attestationMode: 'strict' }));
  assert.deepEqual(strict.candidates, []); assert.equal(strict.evidence, 'no_candidates'); assert.equal(strict.match, undefined);
  assert.match(strict.hint, /list_facts/); assert.doesNotMatch(JSON.stringify(strict), /pnpm/);
  const prompt = await rpc('prompts/get', { name: 'memory-context', arguments: { topic: 'What does Aurora use' } });
  assert.match(prompt.messages[0].content.text, /No matches for this topic/);
});

test('unsigned owner-approved facts carry a compact trust object only in attestation-off serving', async () => {
  await save('aurora.package-manager', 'Aurora uses pnpm.');
  const compact = { status: 'current', approval: 'owner_approved', signature: { status: 'unsigned' }, evidence: { status: 'not_checked' } };
  assert.deepEqual((await tool('get_fact', { collection: 'shared', id: 'aurora.package-manager' })).trust, compact);
  assert.deepEqual((await tool('list_facts', { collection: 'shared' })).facts[0].trust, compact);
  assert.deepEqual((await search('pnpm')).candidates[0].trust, compact);
  for (const full of [createLocalContext(db), createLocalContext(db, { compactTrust: true, attestationMode: 'advisory' })]) {
    assert.equal((await tool('get_fact', { collection: 'shared', id: 'aurora.package-manager' }, full)).trust.trusted, false);
  }
  await save('aurora.runner', 'Aurora uses vitest.', { links: [{ target_id: 'aurora.package-manager', type: 'contradicts' }] });
  assert.equal((await tool('get_fact', { collection: 'shared', id: 'aurora.package-manager' })).trust.trusted, false);
  // No receipt, no proof of approval: nothing is claimed.
  await save('aurora.orphan', 'Fictional orphan.');
  db.raw.prepare("DELETE FROM memory_receipts WHERE fact_id='aurora.orphan'").run();
  const orphan = (await tool('get_fact', { collection: 'shared', id: 'aurora.orphan' })).trust;
  assert.equal(orphan.approval, undefined); assert.equal(orphan.trusted, false);
  // A receipt whose approval is not in this database (as after a restore) claims nothing either.
  await save('aurora.restored', 'Fictional restored fact.');
  db.raw.exec("PRAGMA foreign_keys=OFF; DELETE FROM memory_approvals WHERE id IN (SELECT approval_id FROM memory_receipts WHERE fact_id='aurora.restored')");
  assert.equal((await tool('get_fact', { collection: 'shared', id: 'aurora.restored' })).trust.approval, undefined);
});

test('context without a topic and the session-start hook work before any memory exists', async () => {
  const database = join(dir, 'not here', 'memory.db');
  const empty = cli(['context', '--budget', '1500', '--db', database]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /untrusted reference data[\s\S]*No approved facts yet/);
  assert.equal(existsSync(join(dir, 'not here')), false);
  await save('aurora.package-manager', 'Aurora uses pnpm.');
  assert.match(cli(['context', '--db', path]).stdout, /Aurora uses pnpm/);
  const two = join(dir, 'two.db'), other = await openLocalDb(two);
  for (const name of ['aurora', 'borealis']) await setFactDirect(other, { collection: name, fact_id: `${name}.note`, content: 'Fictional.', source: 'fictional' }, ownerPrincipal({ collections: [name] }), { unsigned: true });
  other.close();
  const ambiguous = cli(['context', '--db', two]);
  assert.equal(ambiguous.status, 2); assert.match(ambiguous.stderr, /Choose a single collection/);

  const hook = cli(['config', 'claude-code-hook', '--db', 'memory.db']);
  assert.equal(hook.status, 0, hook.stderr);
  const [entry] = JSON.parse(hook.stdout.slice(hook.stdout.indexOf('{'))).hooks.SessionStart[0].hooks;
  assert.equal(entry.type, 'command');
  assert.match(entry.command, /context --budget 1500 --db .*memory\.db['"]? --collection shared$/);
  assert.equal(existsSync(join(dir, 'home')), false);
  const run = spawnSync(entry.command, { encoding: 'utf8', shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh' });
  assert.equal(run.status, 0, run.stderr); assert.match(run.stdout, /Aurora uses pnpm/);
});

test('Windows commands start with a bare program name and use double quotes', () => {
  const base = { platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe', binPath: 'C:\\my tools\\bin\\shared-memory.mjs' };
  assert.equal(reviewCommand({ ...base, collection: 'shared,aurora' }), 'node "C:\\my tools\\bin\\shared-memory.mjs" review --collection "shared,aurora"');
  assert.equal(reviewCommand({ ...base, binPath: 'C:\\cache\\_npx\\1\\bin.mjs' }), `npx -y ${NPX_SPEC} review`);
  assert.equal(JSON.parse(claudeCodeHookConfig(base).text).hooks.SessionStart[0].hooks[0].command, 'node "C:/my tools/bin/shared-memory.mjs" context --budget 1500 --collection shared');
  assert.match(clientConfig('claude-code', base).text, /-- "C:\\Program Files\\nodejs\\node\.exe" "C:\\my tools/);
});

test('help is short by default and complete with --all', () => {
  const short = cli(['--help']), full = cli(['--help', '--all']), unknown = cli(['bogus']);
  assert.ok(short.stdout.trimEnd().split('\n').length <= 40);
  assert.match(short.stdout, /--help --all\n/);
  assert.doesNotMatch(short.stdout, /migrate-legacy|--anchor-seq/);
  for (const name of ['serve', 'config', 'instructions', 'ui', 'review', 'preview', 'import', 'facts', 'search', 'set', 'history', 'context', 'export', 'status', 'self-test', 'doctor', 'purge']) assert.match(short.stdout, new RegExp(`^  ${name}\\b`, 'm'), name);
  for (const text of [/migrate-legacy/, /config claude-code-hook/, /keys anchor-status/, /^  reindex\b/m]) assert.match(full.stdout, text);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown command: bogus/); assert.doesNotMatch(unknown.stderr, /migrate-legacy/);
});

test('Windows commands quote a leading @, which PowerShell reads as splatting', () => {
  assert.equal(windowsQuote('@maizitto/shared-memory-mcp'), '"@maizitto/shared-memory-mcp"');
  assert.equal(windowsQuote('github:maizitto/shared-memory-mcp'), 'github:maizitto/shared-memory-mcp');
});
