/** Getting started HTTP tests: read-only guide, real links, reuses existing setup/CLI, grants, XSS and no mutations. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS, ORIGIN } from './studio-testkit.mjs';
import * as start from '../../local/studio/pages/start.mjs';
import * as overview from '../../local/studio/pages/overview.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import * as inspector from '../../local/studio/pages/inspector.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });

async function snapshotAll(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).results;
  const out = {};
  for (const { name } of tables) out[name] = (await db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()).results;
  return JSON.stringify(out);
}

test('GET is a read-only guide with real links, copyable minimal examples, isolated demo and no writes', async () => {
  const t = await studio({ pages: [start], ollamaModel: 'embed-test', fetchImpl: async () => { throw new Error('no network allowed'); } });
  try {
    await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'existing.fact', content: 'Existing fictional fact.', expected_version: 0 });
    const before = await snapshotAll(t.db);
    const proposalsBefore = (await t.db.prepare('SELECT COUNT(*) AS n FROM memory_proposals').first()).n;
    const unauth = await t.app(new Request(`${ORIGIN}/start`));
    assert.equal(unauth.status, 403);
    const res = await t.get('/start');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const html = await res.text();
    assert.match(html, /aria-current="page">Start/);
    assert.match(html, /<h1>Getting started<\/h1>/);
    assert.match(html, /\(00\) Getting started/);
    assert.match(html, /Read-only guide/);
    assert.match(html, /never inserts facts/);
    assert.match(html, /cannot detect whether a client is connected; no connected state is simulated/);
    assert.match(html, /Current Studio database/);
    assert.ok(html.includes(t.db.path), 'current database is identified');
    const whereSection = /<section class="panel" aria-labelledby="where-h">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
    assert.match(whereSection.split('<details')[0], /treat any fact you approve there as real memory\./, 'warning stays visible outside details');
    const demoDetails = /<details><summary>Try it with fictional data first<\/summary>([\s\S]*?)<\/details>/.exec(whereSection)?.[1] ?? '';
    assert.match(demoDetails, /Isolated demo:/);
    assert.match(demoDetails, /node bin\/shared-memory\.mjs ui --demo --no-open/);
    assert.match(demoDetails, /Prerequisites:/);
    assert.doesNotMatch(whereSection, /<details[^>]*\bopen\b[^>]*><summary>Try it with fictional data first/);
    assert.match(html, /Isolated demo/);
    assert.match(html, /Collections this Studio can read<\/dt><dd>shared, aurora/);
    assert.match(html, /Collections in setup examples<\/dt><dd>shared, aurora/);
    assert.match(html, /node bin\/shared-memory\.mjs ui --demo --no-open/);
    assert.doesNotMatch(html, /&lt;new-demo-file|new-demo-file/);
    assert.match(html, /Prerequisites:/);
    assert.match(html, /repository root in an interactive terminal/);
    assert.match(html, /ignores inherited database, keystore, attestation and Ollama settings/);
    assert.match(html, /<a href="\/inbox">Open Inbox<\/a>/);
    assert.match(html, /<a href="\/inspector">Open Inspector<\/a>/);
    assert.match(html, /<a href="\/trust">Open Trust Center<\/a>/);
    assert.match(html, /<a href="\/settings">Open Settings<\/a>/);
    // Minimal client setup reuses existing clientConfig output; no Ollama flag in the minimal examples.
    assert.match(html, /claude mcp add --scope user shared-memory/);
    assert.match(html, /start-cfg-claude-code/);
    assert.match(html, /start-cfg-opencode/);
    assert.match(html, /start-instructions/);
    assert.match(html, /<details><summary>Assistant instructions<\/summary>[\s\S]*data-copy-target="start-instructions"[\s\S]*<pre id="start-instructions"/);
    assert.match(html, /shared-memory MCP server/);
    assert.doesNotMatch(html, /--ollama/);
    assert.match(html, /onboarding\.preference/);
    assert.match(html, /In the fictional demo, I prefer morning training\./);
    assert.match(html, /expected_version 0/);
    assert.match(html, /proposal will stay pending/);
    assert.doesNotMatch(html, /nothing is saved|not saved until/i);
    assert.match(html, /start-example-prompt/);
    assert.match(html, /data-copy-target="start-example-prompt"/);
    assert.doesNotMatch(html, /<form[^>]*action="\/start"/);
    assert.equal(await snapshotAll(t.db), before, 'reading the guide changes nothing');
    assert.equal((await t.db.prepare('SELECT COUNT(*) AS n FROM memory_facts').first()).n, 1);
    assert.equal((await t.db.prepare('SELECT COUNT(*) AS n FROM memory_proposals').first()).n, proposalsBefore);
    assert.equal((await t.db.prepare('SELECT COUNT(*) AS n FROM memory_local_usage').first()).n, 0);
    assert.equal((await t.post('/start', {})).status, 405);
    assert.equal(await snapshotAll(t.db), before);
  } finally { await t.cleanup(); }
});

test('empty Overview links to Getting started and the guide is reachable again from navigation', async () => {
  const t = await studio({ pages: [start, overview] });
  try {
    const empty = await (await t.get('/')).text();
    assert.match(empty, /Nothing here yet/);
    assert.match(empty, /<a href="\/start">Getting started<\/a>/);
    const startPage = await (await t.get('/start')).text();
    assert.match(startPage, /<a href="\/start" aria-current="page">Start<\/a>/);
    assert.match(startPage, /<a href="\/">Overview<\/a>/);
  } finally { await t.cleanup(); }
});

test('reduced grant does not widen setup collections; multi-collection session passes only its configured collections', async () => {
  const reduced = await studio({ pages: [start], collections: ['shared'] });
  try {
    await saveFactDirect(reduced.db, owner, { collection: 'aurora', fact_id: 'aurora.secret', content: 'Aurora secret fictional text.', expected_version: 0 });
    const html = await (await reduced.get('/start')).text();
    assert.doesNotMatch(html, /aurora/);
    assert.doesNotMatch(html, /--collection shared,aurora/);
    assert.doesNotMatch(html, /Aurora secret fictional text/);
  } finally { await reduced.cleanup(); }
  const multi = await studio({ pages: [start], collections: ['shared', 'aurora'] });
  try {
    const html = await (await multi.get('/start')).text();
    assert.match(html, /--collection &#39;shared,aurora&#39;/);
    assert.match(html, /Authorized collections: &#34;shared&#34;, &#34;aurora&#34;/);
  } finally { await multi.cleanup(); }
});

test('automatic mode aligns snippets, instructions and example to authorized shared only; no shared means no snippet or prompt', async () => {
  const auto = await studio({ pages: [start], collections: ['shared', 'aurora'], explicitCollections: null });
  try {
    await saveFactDirect(auto.db, owner, { collection: 'shared', fact_id: 'auto.shared', content: 'Fictional automatic shared fact.', expected_version: 0 });
    await saveFactDirect(auto.db, owner, { collection: 'aurora', fact_id: 'auto.aurora', content: 'Fictional automatic aurora fact.', expected_version: 0 });
    const html = await (await auto.get('/start')).text();
    assert.match(html, /Collections this Studio can read<\/dt><dd>shared, aurora/);
    assert.match(html, /Collections in setup examples<\/dt><dd>shared<\/dd>/);
    assert.match(html, /Setup scope<\/dt><dd>automatic CLI default: only <span class="mono">shared<\/span>, when authorized/);
    const instructions = /<pre id="start-instructions"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? '';
    const example = /<pre id="start-example-prompt"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? '';
    const claude = /<pre id="start-cfg-claude-code"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? '';
    assert.ok(instructions && example && claude);
    assert.match(example, /collection &#34;shared&#34;/);
    assert.match(example, /expected_version 0/);
    assert.ok(!instructions.includes('aurora'), 'instructions mention only shared');
    assert.ok(!example.includes('aurora'));
    assert.ok(!claude.includes('aurora'));
    assert.ok(!claude.includes('--collection'));
  } finally { await auto.cleanup(); }
  const absent = await studio({ pages: [start], collections: ['shared', 'aurora'], explicitCollections: null });
  try {
    await saveFactDirect(absent.db, owner, { collection: 'aurora', fact_id: 'only.aurora', content: 'Fictional only aurora fact.', expected_version: 0 });
    const html = await (await absent.get('/start')).text();
    assert.match(html, /Collections this Studio can read<\/dt><dd>aurora<\/dd>/);
    assert.match(html, /Collections in setup examples<\/dt><dd>none<\/dd>/);
    assert.match(html, /No setup snippet or proposal example is shown/);
    assert.match(html, /Automatic mode connects an assistant only to the CLI default collection/);
    assert.doesNotMatch(html, /start-cfg-|start-instructions|start-example-prompt|claude mcp add/);
  } finally { await absent.cleanup(); }
});

test('end-to-end fictional journey: MCP proposal, Inbox approval via Studio handler, then Inspector retrieval', async () => {
  const t = await studio({ pages: [start, inbox, inspector] });
  try {
    const proposal = await t.call('propose_fact', {
      collection: 'shared', fact_id: 'onboarding.preference', operation: 'put', expected_version: 0,
      content: 'In the fictional demo, I prefer morning training.', source: 'fictional getting-started example'
    });
    assert.equal(proposal.status, 'pending');
    const inboxHtml = await (await t.get('/inbox')).text();
    assert.match(inboxHtml, /onboarding\.preference/);
    assert.match(inboxHtml, /In the fictional demo, I prefer morning training\./);
    assert.match(inboxHtml, new RegExp(proposal.digest));
    const before = await t.post('/inspector', { collection: 'shared', q: 'morning training', mode: 'lexical', budget: '2000' });
    assert.equal(before.status, 200);
    const beforeHtml = await before.text();
    assert.match(beforeHtml, /No candidates returned/);
    assert.doesNotMatch(beforeHtml, /In the fictional demo, I prefer morning training\./);
    assert.equal((await t.call('get_fact', { collection: 'shared', id: 'onboarding.preference' })).error, 'NOT_FOUND');
    const approved = await t.post('/inbox/approve', { collection: 'shared', proposal_id: proposal.proposal_id, expected_digest: proposal.digest });
    assert.equal(approved.status, 303);
    assert.equal(new URL(approved.headers.get('location'), ORIGIN).searchParams.get('notice'), 'approved');
    assert.equal((await t.call('get_fact', { collection: 'shared', id: 'onboarding.preference' })).content, 'In the fictional demo, I prefer morning training.');
    const after = await t.post('/inspector', { collection: 'shared', q: 'morning training', mode: 'lexical', budget: '2000' });
    assert.equal(after.status, 200);
    const afterHtml = await after.text();
    assert.match(afterHtml, /onboarding\.preference/);
    assert.match(afterHtml, /In the fictional demo, I prefer morning training\./);
    assert.match(afterHtml, /context-text|inspector-context/);
  } finally { await t.cleanup(); }
});

test('hostile database path and text are escaped; no keystore is read; examples stay safe', async () => {
  const t = await studio({ pages: [start], dbPath: `/tmp/fictional ${XSS}`, keysDir: '/nonexistent/fictional-keystore-should-not-be-read' });
  try {
    const before = await snapshotAll(t.db);
    const html = await (await t.get('/start')).text();
    assertNoRawXss(assert, html);
    assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
    assert.doesNotMatch(html, /<\/shared_memory_data>/);
    assert.equal(await snapshotAll(t.db), before);
  } finally { await t.cleanup(); }
});

function visibleItalianText(html) {
  const main = /<main[\s\S]*<\/main>/.exec(html)?.[0] ?? html;
  return main
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/g, ' ')
    .replace(/<code\b[^>]*>[\s\S]*?<\/code>/g, ' ')
    .replace(/<span\b[^>]*\blang="en"[^>]*>[\s\S]*?<\/span>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/--[a-z][a-z-]*/g, ' ')
    .replace(/\s+/g, ' ');
}

const LEFTOVER_ENGLISH = /\b(?:the|and|with|this|that|your|from|only|when|until|before|after|approved|pending|proposal|collection|collections|assistant|manual|explicit|automatic|nothing|cannot|never|journey|setup|snippets|review|search|inspect|connected|signing|locked|refuses|instead|settings|library|none|prerequisites|isolated|instructions|compatibility|matrix|example|message|showing|shown|tracking|tracked)\b/i;

test('Italian Start has intact notices, no leftover English prose, and unchanged English output', async () => {
  const itHeaders = t => ({ headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
  const t = await studio({ pages: [start], collections: ['shared', 'aurora'] });
  try {
    const enHtml = await (await t.get('/start')).text();
    const itHtml = await (await t.get('/start', itHeaders(t))).text();
    assert.doesNotMatch(itHtml, /nonice/i);
    assert.match(itHtml, /<p class="notice" role="note">/);
    assert.match(itHtml, /<span class="status-pill">manuale<\/span>/);
    assert.match(itHtml, /<span lang="en">[\s\S]*?In the fictional demo, I prefer morning training\./);
    assert.match(itHtml, /<p class="muted small"><span lang="en">/);
    assert.match(itHtml, /3\. Esaminala in Inbox/);
    assert.match(itHtml, /4\. Trovala in Inspector/);
    assert.match(itHtml, /<a href="\/trust">Apri Trust Center<\/a>/);
    assert.match(itHtml, /<a href="\/settings">Apri Impostazioni<\/a>/);
    const prose = visibleItalianText(itHtml);
    assert.doesNotMatch(prose, LEFTOVER_ENGLISH, `leftover English in Italian Start: ${prose.match(LEFTOVER_ENGLISH)?.[0]}`);
    assert.match(enHtml, /<h1>Getting started<\/h1>/);
    assert.match(enHtml, /<p class="notice" role="note"><strong>Read-only guide\.<\/strong>/);
    assert.match(enHtml, /No proposal message is shown|Fictional text only:/);
    assert.doesNotMatch(enHtml, /Per iniziare|Guida in sola lettura/);
    assert.deepEqual(
      [...itHtml.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)].map(m => m[1]),
      [...enHtml.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)].map(m => m[1])
    );
  } finally { await t.cleanup(); }

  const noSetup = await studio({ pages: [start], collections: ['shared', 'aurora'], explicitCollections: null });
  try {
    await saveFactDirect(noSetup.db, owner, { collection: 'aurora', fact_id: 'only.aurora', content: 'Fictional only aurora fact.', expected_version: 0 });
    const enHtml = await (await noSetup.get('/start')).text();
    const itHtml = await (await noSetup.get('/start', itHeaders(noSetup))).text();
    assert.doesNotMatch(itHtml, /nonice/i);
    assert.match(itHtml, /<p class="notice notice-warn" role="note">/);
    assert.match(itHtml, /Collezioni negli esempi di configurazione<\/dt><dd>nessuna<\/dd>/);
    assert.match(itHtml, /Non viene mostrato alcun messaggio di proposta/);
    const prose = visibleItalianText(itHtml);
    assert.doesNotMatch(prose, LEFTOVER_ENGLISH, `leftover English in Italian no-setup Start: ${prose.match(LEFTOVER_ENGLISH)?.[0]}`);
    assert.match(enHtml, /No setup snippet or proposal example is shown\./);
    assert.match(enHtml, /No proposal message is shown because this session has no authorized assistant setup subset\./);
  } finally { await noSetup.cleanup(); }

  const demo = await studio({ pages: [start], demo: true });
  try {
    const itHtml = await (await demo.get('/start', itHeaders(demo))).text();
    assert.doesNotMatch(itHtml, /nonice/i);
    const prose = visibleItalianText(itHtml);
    assert.doesNotMatch(prose, LEFTOVER_ENGLISH, `leftover English in Italian demo Start: ${prose.match(LEFTOVER_ENGLISH)?.[0]}`);
  } finally { await demo.cleanup(); }
});
