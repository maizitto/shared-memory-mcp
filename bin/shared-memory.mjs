#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * shared-memory: local runtime for the shared-memory MCP service.
 *   serve    MCP over stdio (one process per assistant, all sharing one SQLite file)
 *   review   approve or reject what assistants proposed (interactive terminal only)
 *   facts    list approved facts
 *   purge    erase a fact for good (interactive terminal only)
 *   export   print a collection as JSON
 */
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { openLocalDb, defaultDatabasePath, DEFAULT_COLLECTION } from '../local/db.mjs';
import { serveStdio } from '../local/stdio.mjs';
import { ownerPrincipal } from '../local/runtime.mjs';
import { listPending, describe, approve, reject, sanitize } from '../local/review.mjs';
import { listFacts } from '../src/memory/ledger.mjs';
import { purgeFact, exportCollection } from '../src/memory/retention.mjs';

const USAGE = `Usage: shared-memory <command> [options]

  serve    Run the MCP server on stdio. Options: --client <label>
  review   Approve or reject proposals (needs a terminal)
  facts    List approved facts
  purge <fact-id>   Erase a fact permanently (needs a terminal)
  export   Print the collection as JSON

Common options:
  --db <path>          SQLite file (default ${defaultDatabasePath()})
  --collection <name>  Collection (default ${DEFAULT_COLLECTION})
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { db: { type: 'string' }, collection: { type: 'string' }, client: { type: 'string' }, help: { type: 'boolean', short: 'h' } }
});
const [command, ...rest] = positionals;
const databasePath = values.db ?? defaultDatabasePath();
const collection = values.collection ?? DEFAULT_COLLECTION;

function requireTerminal(action) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`${action} needs an interactive terminal. It is a step for the owner, not for an assistant.`);
    process.exit(2);
  }
}
async function ask(rl, question) { return (await rl.question(question)).trim().toLowerCase(); }

async function review() {
  requireTerminal('Review');
  const db = await openLocalDb(databasePath), owner = ownerPrincipal({ collections: [collection] });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const pending = await listPending(db, owner);
    if (!pending.length) { console.log('Nothing to review.'); return; }
    console.log(`${pending.length} proposal(s) waiting.\n`);
    let n = 0;
    for (const proposal of pending) {
      n++;
      console.log(`--- ${n}/${pending.length} ---`);
      console.log(describe(proposal), '\n');
      if (proposal.problem) { if (await ask(rl, '[r]eject, [s]kip, [q]uit > ') === 'r') console.log(await reject(db, proposal, owner)); continue; }
      const answer = await ask(rl, '[a]pprove and save, [r]eject, [s]kip, [q]uit > ');
      if (answer === 'q') break;
      if (answer === 'a') console.log(await approve(db, proposal, owner));
      else if (answer === 'r') console.log(await reject(db, proposal, owner));
      console.log();
    }
  } finally { rl.close(); db.close(); }
}

async function facts() {
  const db = await openLocalDb(databasePath);
  try {
    const { facts: list, has_more } = await listFacts(db, ownerPrincipal({ collections: [collection] }), { collection, limit: 50 });
    if (!list.length) console.log('No approved facts yet.');
    for (const fact of list) console.log(`${sanitize(fact.id)} (v${fact.version}, ${sanitize(fact.actor)})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}\n`);
    if (has_more) console.log('More facts exist than shown.');
  } finally { db.close(); }
}

async function purge(id) {
  if (!id) { console.error('Usage: shared-memory purge <fact-id>'); process.exit(2); }
  requireTerminal('Purge');
  const db = await openLocalDb(databasePath), rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await ask(rl, `Erase "${sanitize(id)}" and all its versions for good? Type the fact ID to confirm > `);
    if (answer !== id.toLowerCase()) { console.log('Cancelled.'); return; }
    console.log(JSON.stringify(await purgeFact(db, ownerPrincipal({ collections: [collection] }), { collection, fact_id: id })));
  } finally { rl.close(); db.close(); }
}

async function exportAll() {
  const db = await openLocalDb(databasePath);
  try { console.log(JSON.stringify(await exportCollection(db, ownerPrincipal({ collections: [collection] }), { collection }), null, 2)); }
  finally { db.close(); }
}

try {
  if (values.help || !command) { console.log(USAGE); process.exit(command ? 0 : 1); }
  switch (command) {
    case 'serve': await serveStdio({ databasePath, client: values.client, collections: [collection] }); break;
    case 'review': await review(); break;
    case 'facts': await facts(); break;
    case 'purge': await purge(rest[0]); break;
    case 'export': await exportAll(); break;
    default: console.error(`Unknown command: ${command}\n\n${USAGE}`); process.exit(1);
  }
} catch (error) {
  console.error(error?.code ?? error?.message ?? 'error');
  process.exit(1);
}
