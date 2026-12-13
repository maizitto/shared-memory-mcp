#!/usr/bin/env node
/**
 * shared-memory: local runtime for the shared-memory MCP service.
 * Run "shared-memory --help" for the commands.
 */
// node:sqlite needs Node 22.13 or newer. Say so plainly instead of crashing with a stack trace.
{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`shared-memory needs Node 22.13 or newer (this is ${process.versions.node}). Install a current Node from nodejs.org.`);
    process.exit(1);
  }
}

// Node prints an experimental-feature notice for node:sqlite. Hide only that one, before anything imports it:
// assistants start this program and show its stderr.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(String(warning?.message ?? warning))) return;
  return emitWarning.call(process, warning, ...rest);
};

const { createInterface } = await import('node:readline/promises');
const { readFile, writeFile } = await import('node:fs/promises');
const { basename } = await import('node:path');
const { parseArgs } = await import('node:util');
const { openLocalDb, defaultDatabasePath, DEFAULT_COLLECTION } = await import('../local/db.mjs');
const { serveStdio } = await import('../local/stdio.mjs');
const { ownerPrincipal } = await import('../local/runtime.mjs');
const { listPending, describe, approve, reject, approveShown, reviseAndApprove, sanitize } = await import('../local/review.mjs');
const { clientConfig, CLIENTS } = await import('../local/config.mjs');
const { instructionsText } = await import('../local/instructions.mjs');
const { importMarkdown } = await import('../local/import.mjs');
const { toMarkdown } = await import('../local/markdown.mjs');
const { status } = await import('../local/status.mjs');
const { listFacts, currentRows, isCurrent, factView } = await import('../src/memory/ledger.mjs');
const { purgeFact, exportCollection } = await import('../src/memory/retention.mjs');

const USAGE = `shared-memory: memory your assistants can read and propose to, and only you can approve.

Commands
  serve                Run the MCP server on stdio (an assistant starts this)
  config <client>      Print ready-to-paste setup: ${CLIENTS.join(', ')}
  instructions         Print a block for AGENTS.md / CLAUDE.md that teaches assistants how to use it
  review [--all]       Approve, edit or reject what assistants proposed (needs a terminal)
  import <file.md>     Turn a markdown file into proposals to review (nothing is saved yet)
  facts                List approved facts
  search <query>       Find approved facts by ID or words (BM25)
  export [--format markdown|json] [--out FILE]
  status               Where the data is and how much there is
  purge <fact-id>      Erase a fact for good (needs a terminal)

Options
  --db <path>          SQLite file (default ${defaultDatabasePath()})
  --collection <name>  Collection (default ${DEFAULT_COLLECTION})
  --client <label>     Name recorded as the proposer when serving
`;

let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, options: {
    db: { type: 'string' }, collection: { type: 'string' }, client: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' },
    all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } });
} catch (error) { console.error(error.message + '\n\n' + USAGE); process.exit(1); }
const { values, positionals } = parsed;
const [command, ...rest] = positionals;
const databasePath = values.db ?? defaultDatabasePath();
const collection = values.collection ?? DEFAULT_COLLECTION;
const owner = () => ownerPrincipal({ collections: [collection] });

function requireTerminal(action) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`${action} needs an interactive terminal. It is a step for the owner, not for an assistant.`);
    process.exit(2);
  }
}
const ask = async (rl, question) => (await rl.question(question)).trim().toLowerCase();
const report = result => `saved ${result.written.length}` + (result.approved_not_written.length ? `, approved but not written ${result.approved_not_written.length}` : '')
  + (result.skipped.length ? `, skipped ${result.skipped.length}` : '');

async function review() {
  requireTerminal('Review');
  const db = await openLocalDb(databasePath), rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const pending = await listPending(db, owner());
    if (!pending.length) { console.log('Nothing to review.'); return; }
    console.log(`${pending.length} proposal(s) waiting.\n`);
    if (values.all) {
      // Everything is printed in full first; only what was printed can be approved.
      pending.forEach((proposal, i) => { console.log(`--- ${i + 1}/${pending.length} ---`); console.log(describe(proposal), '\n'); });
      const ready = pending.filter(p => !p.problem);
      if (!ready.length) { console.log('None of them can be applied.'); return; }
      if (await ask(rl, `Approve and save the ${ready.length} shown above? Type yes > `) === 'yes') console.log(report(await approveShown(db, ready, owner())));
      else console.log('Nothing approved.');
      return;
    }
    let n = 0;
    for (const proposal of pending) {
      n++;
      console.log(`--- ${n}/${pending.length} ---`);
      console.log(describe(proposal), '\n');
      if (proposal.problem) { if (await ask(rl, '[r]eject, [s]kip, [q]uit > ') === 'r') console.log(await reject(db, proposal, owner())); continue; }
      const canEdit = proposal.command.operation === 'put';
      const answer = await ask(rl, canEdit ? '[a]pprove and save, [e]dit, [r]eject, [s]kip, [q]uit > ' : '[a]pprove and save, [r]eject, [s]kip, [q]uit > ');
      if (answer === 'q') break;
      if (answer === 'a') console.log(await approve(db, proposal, owner()));
      else if (answer === 'e' && canEdit) {
        const edited = (await rl.question('New text (empty cancels) > ')).trim();
        if (!edited) console.log('Edit cancelled.');
        else {
          console.log('\n  | ' + sanitize(edited));
          if (await ask(rl, 'Save this edited fact? [y]es, [n]o > ') === 'y') console.log(await reviseAndApprove(db, proposal, edited, owner()));
          else console.log('Edit cancelled.');
        }
      } else if (answer === 'r') console.log(await reject(db, proposal, owner()));
      console.log();
    }
  } finally { rl.close(); db.close(); }
}

async function facts() {
  const db = await openLocalDb(databasePath);
  try {
    const { facts: list, has_more } = await listFacts(db, owner(), { collection, limit: 50 });
    if (!list.length) console.log('No approved facts yet.');
    for (const fact of list) console.log(`${sanitize(fact.id)} (v${fact.version}, ${sanitize(fact.actor)})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}\n`);
    if (has_more) console.log('More facts exist than shown. Use "export" for all of them.');
  } finally { db.close(); }
}

async function search(terms) {
  const query = terms.join(' ').trim();
  if (!query) { console.error('Usage: shared-memory search <query>'); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const { searchFacts } = await import('../src/memory/indexer.mjs');
    const { candidates } = await searchFacts(db, owner(), { collection, query, mode: 'lexical', limit: 10 }, {
      defaultSearchMode: 'lexical', lexicalIndex: false,
      embedding: { fingerprint: null, embed: async () => { throw new Error('no embeddings in local mode'); } }
    });
    if (!candidates.length) { console.log('No matching facts.'); return; }
    for (const fact of candidates) console.log(`${sanitize(fact.id)} (v${fact.version}, ${sanitize(fact.actor)})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}\n`);
  } finally { db.close(); }
}

async function purge(id) {
  if (!id) { console.error('Usage: shared-memory purge <fact-id>'); process.exit(2); }
  requireTerminal('Purge');
  const db = await openLocalDb(databasePath), rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await ask(rl, `Erase "${sanitize(id)}" and all its versions for good? Type the fact ID to confirm > `);
    if (answer !== id.toLowerCase()) { console.log('Cancelled.'); return; }
    console.log(JSON.stringify(await purgeFact(db, owner(), { collection, fact_id: id })));
  } finally { rl.close(); db.close(); }
}

async function exportAll() {
  const format = values.format ?? 'json';
  if (!['json', 'markdown'].includes(format)) { console.error('--format is json or markdown'); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const text = format === 'json'
      ? JSON.stringify(await exportCollection(db, owner(), { collection }), null, 2)
      : toMarkdown({ collection, facts: (await currentRows(db, 'local-owner', collection)).filter(row => isCurrent(row)).map(factView) });
    if (values.out) { await writeFile(values.out, text + '\n', { mode: 0o600 }); console.error(`Wrote ${values.out}`); }
    else console.log(text);
  } finally { db.close(); }
}

async function importFile(file) {
  if (!file) { console.error('Usage: shared-memory import <file.md>'); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const result = await importMarkdown(db, await readFile(file, 'utf8'), { name: basename(file), collection });
    console.log(`${result.proposed} proposal(s) created, ${result.already_known} already known.`);
    for (const skip of result.skipped) console.log(`skipped${skip.line ? ` line ${skip.line}` : ''}: ${skip.reason}`);
    if (result.proposed) console.log('Nothing is saved yet. Run "shared-memory review" within 24 hours to approve or reject them.');
  } finally { db.close(); }
}

async function showStatus() {
  const db = await openLocalDb(databasePath);
  try {
    const s = await status(db, collection);
    console.log(`database      ${s.database}${s.bytes === null ? '' : ` (${s.bytes} bytes)`}\ncollection    ${s.collection}\nfacts         ${s.facts} of ${s.capacity}\n`
      + `waiting       ${s.pending_proposals} proposal(s)${s.pending_blocked ? `, ${s.pending_blocked} that cannot be applied` : ''}${s.oldest_pending_expires_at ? `, the oldest expires ${s.oldest_pending_expires_at}` : ''}\nnode          ${s.node}`);
  } finally { db.close(); }
}

try {
  if (values.help || !command) { console.log(USAGE); process.exit(command || values.help ? 0 : 1); }
  switch (command) {
    case 'serve': await serveStdio({ databasePath, client: values.client, collections: [collection] }); break;
    case 'config': {
      if (!rest[0]) { console.error(`Usage: shared-memory config <${CLIENTS.join('|')}>`); process.exit(2); }
      const { title, text } = clientConfig(rest[0], { database: values.db, collection: values.collection });
      console.log(`# ${title}\n${text}`); break;
    }
    case 'instructions': process.stdout.write(instructionsText({ collection })); break;
    case 'review': await review(); break;
    case 'import': await importFile(rest[0]); break;
    case 'facts': await facts(); break;
    case 'search': await search(rest); break;
    case 'export': await exportAll(); break;
    case 'status': await showStatus(); break;
    case 'purge': await purge(rest[0]); break;
    default: console.error(`Unknown command: ${command}\n\n${USAGE}`); process.exit(1);
  }
} catch (error) {
  console.error(error?.code ?? error?.message ?? 'error');
  process.exit(1);
}
