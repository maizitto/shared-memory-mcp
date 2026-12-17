#!/usr/bin/env node
/**
 * shared-memory: local runtime for the shared-memory MCP service.
 * Run "shared-memory --help" for the commands.
 */
// The SQLite adapter uses StatementSync.columns(). Say so plainly instead of crashing with a stack trace.
{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 16) || (major === 23 && minor < 11)) {
    console.error(`shared-memory needs Node 22.16+ (22.x), 23.11+ (23.x) or 24+ (this is ${process.versions.node}). Install a current Node from nodejs.org.`);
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
const { openLocalDb, defaultDatabasePath, defaultKeysDir, DEFAULT_COLLECTION, parseCollections, discoverCollections, discoverReceiptCollections } = await import('../local/db.mjs');
const keysMod = await import('../local/keys.mjs');
const { serveStdio } = await import('../local/stdio.mjs');
const { ownerPrincipal, assistantPrincipal } = await import('../local/runtime.mjs');
const { listPending, describe, approve, reject, approveShown, reviseAndApprove, factHistory, setFactDirect, editWithEditor, sanitize } = await import('../local/review.mjs');
const { clientConfig, CLIENTS } = await import('../local/config.mjs');
const { instructionsText } = await import('../local/instructions.mjs');
const { importMarkdown } = await import('../local/import.mjs');
const { toMarkdown } = await import('../local/markdown.mjs');
const { status } = await import('../local/status.mjs');
const { ollamaEmbeddingProvider, sqliteVectorStore, syncLocalEmbeddings } = await import('../local/ollama.mjs');
const { runDoctor, doctorText, runChanges, changesText, runContext } = await import('../local/living.mjs');
const { parseBudget } = await import('../src/memory/context.mjs');
const { getFact, listFacts, currentRows, isCurrent, factView, getCollectionCapacity, setCollectionCapacity } = await import('../src/memory/ledger.mjs');
const { purgeFact, exportCollection } = await import('../src/memory/retention.mjs');
const { attachPurgeAttestation } = await import('../src/memory/attestation.mjs');
const { purgeUsageForFact } = await import('../local/usage.mjs');
const { evaluateFactDependencies } = await import('../src/memory/evidence.mjs');
const { evaluateCollectionWorkspaceWitnesses } = await import('../local/witnesses.mjs');
const { getFactAsOf, listFactsAsOf } = await import('../src/memory/bitemporal.mjs');
const { resolveLayeredFact, resolveLayeredFacts } = await import('../src/memory/layers.mjs');
const { exportCollectionToGitLedger, diffGitLedgerWithDb, proposeGitLedgerSync, serializeGitLedger } = await import('../local/git-ledger.mjs');
const { pullSignedDelta, pushSignedDelta } = await import('../local/sync.mjs');

const USAGE = `shared-memory: memory your assistants can read and propose to, and only you can approve.

Commands
  serve                Run the MCP server on stdio (an assistant starts this)
  config <client>      Print ready-to-paste setup: ${CLIENTS.join(', ')}
  instructions         Print a block for AGENTS.md / CLAUDE.md that teaches assistants how to use it
  review [--all]       Approve, edit or reject what assistants proposed (needs a terminal)
  review --web         Open an ephemeral local web UI on 127.0.0.1 to review and edit (needs a terminal)
  ui                   Open Memory Studio, a local browser UI on 127.0.0.1 for library, inbox, health, activity, context and settings (needs a terminal)
  set <id> <text>      Save or update a fact directly from your terminal (needs a terminal)
  history <id>         Show every saved version of a fact
  import <file.md>     Turn a markdown file into proposals to review (nothing is saved yet)
  facts                List approved facts
  search <query>       Find approved facts by ID or words (hybrid semantic + BM25 with --ollama)
  reindex              Build or refresh local vector embeddings via Ollama
  export [--format markdown|json] [--out FILE]
  status               Where the data is and how much there is
  capacity [--set <n>] [--collection <name>] [--json]
                       Show or change the capacity (1..10000 live facts) of a collection
  doctor [--json] [--workspace <dir>] [--usage] [--unused-days <n>]
                       Read-only health check: duplicates, possible conflicts, expired / expiring / stale facts,
                       structural evidence drift, workspace witnesses and local usage
  verify-evidence [--workspace <dir>] [--collection <names>] [--json]
                       Check fact links, fact_version witnesses and workspace witnesses. Exit 1 on drift
  as-of --at <ISO> [--recorded-at <ISO>] [--id <fact-id>] [--collection <name>] [--limit <n>] [--json]
                       Bitemporal read: facts valid at --at and known at --recorded-at
  layer resolve --layers <a,b,c> [--id <fact-id>] [--limit <n>] [--json]
                       Resolve overlapping facts across an ordered layer stack (lowest to highest precedence)
  git export [--out <file>] [--collection <name>]
                       Export approved facts to the deterministic team ledger JSONL (stdout without --out)
  git diff --in <file> [--collection <name>] [--json]
                       Compare a Git ledger file with approved facts in the database
  git import --in <file> [--collection <name>] [--json]
                       Propose ledger changes for owner review (never writes approved facts directly)
  changes [--since T | --cursor C] [--json]  What changed (T: 2026-12-01, 24h, 7d); text of deleted facts is never shown
  context --topic <t> [--budget N]  Print a memory block for an assistant, whole facts within ~N estimated tokens
  purge <fact-id>      Erase a fact for good (needs a terminal)
  keys init [--label <text>] [--no-passphrase]  Create an ES256 signing key for approved receipts (passphrase needs a terminal)
  keys list [--json]   Show registered keys, which one is active and whether the private half is stored here
  keys revoke <key-id> Revoke a key; receipts signed after that moment no longer verify
  verify [--collection <names>] [--strict] [--json]  Check signed receipts against the stored facts. Exit 1 if tampered;
                       with --strict also if any receipt is unsigned or only partly signed
  sync --remote <url> [--direction pull|push|both] [--since-seq <n>] [--limit <n>] [--owner-id <id>] [--token-env <var> | --token-file <file>] [--json]
                       Exchange signed receipts with a /memory/sync endpoint. Pull verifies every signature and
                       chain link before writing; conflicts become pending proposals for review (default direction: both,
                       pull then push). The bearer token is never printed

Options
  --db <path>          SQLite file (default ${defaultDatabasePath()})
  --collection <names> Collection(s), comma-separated (default ${DEFAULT_COLLECTION})
  --client <label>     Name recorded as the proposer when serving
  --source <text>      Source label for "set" (default "owner terminal")
  --set <n>            capacity: new live-facts limit for the collection (1..10000)
  --ollama <model>     Local Ollama embedding model for hybrid search / reindex (loopback by default)
  --ollama-host <url>  Ollama base URL (default http://127.0.0.1:11434)
  --allow-remote-ollama Allow non-loopback Ollama host URL
  --stale-days <n>     doctor: facts unconfirmed for n days are possibly stale (default 180)
  --expiring-days <n>  doctor: expiring within n days (default 14)
  --workspace <dir>    doctor / verify-evidence: local workspace folder for witness evaluation (default current directory)
  --usage              doctor: include local usage telemetry and dead-memory findings
  --unused-days <n>    doctor --usage: a fact unused for n days is cold (default 90)
  --at <ISO>           as-of: validity instant (ISO 8601 date or date-time)
  --recorded-at <ISO>  as-of: transaction-time instant (default now)
  --id <fact-id>       as-of / layer resolve: read a single fact id
  --layers <a,b,c>     layer resolve: ordered collections, lowest to highest precedence
  --in <file>          git diff / git import: ledger JSONL input file
  --since / --cursor / --topic / --budget / --limit / --json   see the commands above
  --remote <url>       sync: base URL of the remote Worker (https, or http only on loopback)
  --direction <mode>   sync: pull, push or both (default both: pull then push)
  --since-seq <n>      sync: start after this receipt sequence (default 0)
  --owner-id <id>      sync: owner_id used for the signed delta (default the local owner)
  --token-env <var>    sync: environment variable holding the bearer token (default SHARED_MEMORY_SYNC_TOKEN)
  --token-file <path>  sync: read the bearer token from a file (trimmed); the token is never printed
  --web                Use the local browser review UI with "review"
  --keys-dir <dir>     Keystore folder (default ${defaultKeysDir()}; env SHARED_MEMORY_KEYS_DIR)
  --label <text>       Label for "keys init"
  --no-passphrase      "keys init": store the private key unencrypted (works without a terminal)
  --attestation <mode> serve: off | advisory | strict (env SHARED_MEMORY_ATTESTATION). strict refuses tampered or unsigned facts
  --strict             verify: treat unsigned or partial chains as failure; with serve, same as --attestation strict
  --no-open            Print the local review or Studio URL without opening a browser
`;

let parsed;
try {
  parsed = parseArgs({ allowPositionals: true, options: {
    db: { type: 'string' }, collection: { type: 'string' }, client: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' },
    source: { type: 'string' }, set: { type: 'string' }, ollama: { type: 'string' }, 'ollama-host': { type: 'string' }, 'allow-remote-ollama': { type: 'boolean' },
    remote: { type: 'string' }, direction: { type: 'string' }, 'since-seq': { type: 'string' }, 'owner-id': { type: 'string' }, 'token-env': { type: 'string' }, 'token-file': { type: 'string' },
    all: { type: 'boolean' }, json: { type: 'boolean' }, since: { type: 'string' }, cursor: { type: 'string' }, topic: { type: 'string' }, budget: { type: 'string' }, limit: { type: 'string' }, 'stale-days': { type: 'string' }, 'expiring-days': { type: 'string' }, workspace: { type: 'string' }, usage: { type: 'boolean' }, 'unused-days': { type: 'string' }, at: { type: 'string' }, 'recorded-at': { type: 'string' }, id: { type: 'string' }, layers: { type: 'string' }, in: { type: 'string' }, web: { type: 'boolean' }, 'keys-dir': { type: 'string' }, label: { type: 'string' }, strict: { type: 'boolean' }, attestation: { type: 'string' }, 'no-passphrase': { type: 'boolean' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } });
} catch (error) { console.error(error.message + '\n\n' + USAGE); process.exit(1); }
const { values, positionals } = parsed;
const [command, ...rest] = positionals;
const databasePath = values.db ?? defaultDatabasePath();
const explicitCollections = values.collection ? parseCollections(values.collection) : null;
const collections = explicitCollections ?? [DEFAULT_COLLECTION];
const collection = collections[0];
const ollamaModel = values.ollama ?? process.env.SHARED_MEMORY_OLLAMA_MODEL ?? null;
const ollamaHost = values['ollama-host'] ?? process.env.SHARED_MEMORY_OLLAMA_HOST;
const allowRemoteOllama = Boolean(values['allow-remote-ollama']);
const keysDir = values['keys-dir'] ?? process.env.SHARED_MEMORY_KEYS_DIR ?? defaultKeysDir();
const attestationMode = values.attestation ?? (values.strict && command === 'serve' ? 'strict' : (process.env.SHARED_MEMORY_ATTESTATION ?? 'off'));
if (!['off', 'advisory', 'strict'].includes(attestationMode)) { console.error('--attestation is off, advisory or strict.'); process.exit(2); }
/** Signer for approvals: the active key, unlocked with SHARED_MEMORY_KEY_PASSPHRASE or an interactive prompt. Null when no key exists. */
async function approvalSigner(rl) {
  let passphrase = process.env.SHARED_MEMORY_KEY_PASSPHRASE || undefined;
  if (!passphrase && keysMod.activeKeyNeedsPassphrase(keysDir)) {
    if (!rl) { console.error('The active key is encrypted: set SHARED_MEMORY_KEY_PASSPHRASE or run in a terminal. Saving without a signature.'); return null; }
    passphrase = await rl.question('Key passphrase (empty = save unsigned) > ');
    if (!passphrase) return null;
  }
  try { return await keysMod.loadLocalSigner({ keysDir, passphrase }); }
  catch (error) { console.error(`${error.code ?? error.message}: saving without a signature.`); return null; }
}
const owner = (cols = collections) => ownerPrincipal({ collections: cols });
const singleCollection = () => {
  if (collections.length > 1) { console.error('Choose a single collection with --collection <name>.'); process.exit(2); }
  return collections[0];
};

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
  const db = await openLocalDb(databasePath);
  if (values.web) {
    try {
      const { startLocalWebReview } = await import('../local/web-review.mjs');
      await startLocalWebReview(db, { collections: explicitCollections ?? await discoverCollections(db), openBrowser: !values['no-open'], keysDir });
    } finally { db.close(); }
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const active = owner(explicitCollections ?? await discoverCollections(db));
    const signer = await approvalSigner(rl);
    const pending = await listPending(db, active);
    if (!pending.length) { console.log('Nothing to review.'); return; }
    console.log(`${pending.length} proposal(s) waiting.\n`);
    if (values.all) {
      // Everything is printed in full first; only what was printed can be approved.
      pending.forEach((proposal, i) => { console.log(`--- ${i + 1}/${pending.length} ---`); console.log(describe(proposal), '\n'); });
      const ready = pending.filter(p => !p.problem);
      if (!ready.length) { console.log('None of them can be applied.'); return; }
      if (await ask(rl, `Approve and save the ${ready.length} shown above? Type yes > `) === 'yes') console.log(report(await approveShown(db, ready, active, { signer })));
      else console.log('Nothing approved.');
      return;
    }
    let n = 0;
    for (const proposal of pending) {
      n++;
      console.log(`--- ${n}/${pending.length} ---`);
      console.log(describe(proposal), '\n');
      if (proposal.problem) { if (await ask(rl, '[r]eject, [s]kip, [q]uit > ') === 'r') console.log(await reject(db, proposal, active)); continue; }
      const canEdit = proposal.command.operation === 'put';
      const answer = await ask(rl, canEdit ? '[a]pprove and save, [e]dit, [r]eject, [s]kip, [q]uit > ' : '[a]pprove and save, [r]eject, [s]kip, [q]uit > ');
      if (answer === 'q') break;
      if (answer === 'a') console.log(await approve(db, proposal, active, { signer }));
      else if (answer === 'e' && canEdit) {
        const fromEditor = await editWithEditor(proposal.command.content);
        const edited = fromEditor !== null ? fromEditor : (await rl.question('New text (empty cancels) > ')).trim();
        if (!edited) console.log('Edit cancelled.');
        else {
          console.log('\n  | ' + sanitize(edited).replace(/\n/g, '\n  | '));
          if (await ask(rl, 'Save this edited fact? [y]es, [n]o > ') === 'y') console.log(await reviseAndApprove(db, proposal, edited, active, { signer }));
          else console.log('Edit cancelled.');
        }
      } else if (answer === 'r') console.log(await reject(db, proposal, active));
      console.log();
    }
  } finally { rl.close(); db.close(); }
}

async function ui() {
  requireTerminal('Memory Studio');
  if (ollamaModel) {
    try { const { validateOllamaHost } = await import('../local/ollama.mjs'); validateOllamaHost(ollamaHost, { allowRemote: allowRemoteOllama }); }
    catch (error) { console.error(error.message); process.exit(2); }
  }
  const db = await openLocalDb(databasePath);
  try {
    const { startStudioServer } = await import('../local/studio-server.mjs');
    const found = explicitCollections ?? await discoverCollections(db);
    const server = await startStudioServer(db, { dbPath: databasePath, collections: found, explicitCollections, ollamaModel, ollamaHost, allowRemoteOllama, openBrowser: !values['no-open'], keysDir });
    await server.done;
  } finally { db.close(); }
}

async function setDirect(id, parts) {
  const content = parts.join(' ').trim();
  if (!id || !content) { console.error('Usage: shared-memory set <fact-id> <text...>'); process.exit(2); }
  requireTerminal('Set');
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const signer = await approvalSigner(null);
    const saved = await setFactDirect(db, { collection: col, fact_id: id, content, source: values.source ?? 'owner terminal' }, owner([col]), { signer });
    console.log(`saved ${sanitize(saved.id)} (v${saved.version}, collection ${sanitize(saved.collection)})`);
  } finally { db.close(); }
}

async function history(id) {
  if (!id) { console.error('Usage: shared-memory history <fact-id>'); process.exit(2); }
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const h = await factHistory(db, { collection: col, fact_id: id }, owner([col]));
    console.log(`${sanitize(h.id)} (collection ${sanitize(h.collection)}, current v${h.current_version}${h.deleted ? ', deleted' : ''})\n`);
    for (const v of h.versions) {
      console.log(`v${v.version} [${v.operation}] ${v.recorded_at_utc} (${sanitize(v.actor)})`);
      if (v.content !== null) console.log(`${sanitize(v.content)}\n  source: ${sanitize(v.source)}\n`);
      else console.log('  (logically deleted)\n');
    }
  } finally { db.close(); }
}

async function facts() {
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    const active = owner(cols);
    let shown = 0;
    for (const col of cols) {
      const { facts: list, has_more } = await listFacts(db, active, { collection: col, limit: 50 });
      const tag = cols.length > 1 ? `[${sanitize(col)}] ` : '';
      for (const fact of list) {
        shown++;
        console.log(`${tag}${sanitize(fact.id)} (v${fact.version}, ${sanitize(fact.actor)})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}\n`);
      }
      if (has_more) console.log(`More facts exist in ${sanitize(col)} than shown. Use "export --collection ${sanitize(col)}" for all of them.`);
    }
    if (!shown) console.log('No approved facts yet.');
  } finally { db.close(); }
}

async function search(terms) {
  const query = terms.join(' ').trim();
  if (!query) { console.error('Usage: shared-memory search <query>'); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const { searchFacts } = await import('../src/memory/indexer.mjs');
    const cols = explicitCollections ?? await discoverCollections(db);
    const active = owner(cols);
    const useOllama = Boolean(ollamaModel);
    const embedding = useOllama
      ? ollamaEmbeddingProvider({ model: ollamaModel, host: ollamaHost, allowRemote: allowRemoteOllama })
      : { fingerprint: null, embed: async () => { throw new Error('no embeddings in local mode'); } };
    const vectors = useOllama ? sqliteVectorStore(db, { embedding }) : undefined;
    const hits = [];
    let degraded = false;
    for (const col of cols) {
      const res = await searchFacts(db, active, { collection: col, query, mode: useOllama ? 'hybrid' : 'lexical', limit: 10 }, {
        defaultSearchMode: useOllama ? 'hybrid' : 'lexical',
        minSimilarity: useOllama ? 0.35 : 0,
        semanticCollections: useOllama ? cols : undefined,
        lexicalIndex: false,
        embedding,
        vectors
      });
      if (res.degraded) degraded = true;
      res.candidates.forEach((fact, rank) => {
        hits.push({ fact, rank, exact: fact.retrieval.channels.includes('exact_id') });
      });
    }
    if (degraded) console.error('Semantic search unavailable for one or more collections. Using BM25 for those collections.');
    const multi = cols.length > 1;
    // BM25 scores are collection-specific. Interleave by rank, with exact IDs first.
    hits.sort((a, b) => Number(b.exact) - Number(a.exact) || a.rank - b.rank);
    let shown = 0;
    for (const { fact: candidate } of hits) {
      // A later collection's Ollama request can outlive a correction or purge.
      let fact;
      try {
        fact = await getFact(db, active, { collection: candidate.collection, id: candidate.id });
      } catch (error) {
        if (['NOT_FOUND', 'NOT_CURRENT'].includes(error.code)) continue;
        throw error;
      }
      if (fact.version !== candidate.version) continue;
      const tag = multi ? `[${sanitize(fact.collection)}] ` : '';
      console.log(`${tag}${sanitize(fact.id)} (v${fact.version}, ${sanitize(fact.actor)})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}\n`);
      if (++shown === 10) break;
    }
    if (!shown) console.log('No matching facts.');
  } finally { db.close(); }
}

async function reindex() {
  if (!ollamaModel) { console.error('Usage: shared-memory reindex --ollama <model>'); process.exit(2); }
  const embedding = ollamaEmbeddingProvider({ model: ollamaModel, host: ollamaHost, allowRemote: allowRemoteOllama });
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    const vectors = sqliteVectorStore(db);
    let indexed = 0;
    for (const col of cols) {
      const res = await syncLocalEmbeddings(db, { embedding, vectors, collections: [col], force: true });
      indexed += res.indexed;
      if (res.status !== 'ok') {
        console.error(`Indexing incomplete in ${sanitize(col)} (${res.error_code ?? 'RETRY_PENDING'}). Indexed ${indexed} fact(s).`);
        process.exitCode = 1;
        return;
      }
    }
    console.log(`Indexed ${indexed} fact(s) across ${cols.join(', ')} with ${sanitize(embedding.fingerprint)}.`);
  } finally { db.close(); }
}

const intOption = (name, fallback) => {
  const raw = values[name];
  if (raw === undefined) return fallback;
  if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1) { console.error(`--${name} needs a positive integer.`); process.exit(2); }
  return Number(raw);
};

async function doctor() {
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    const options = {
      staleDays: intOption('stale-days', undefined),
      expiringDays: intOption('expiring-days', undefined),
      ...(values.workspace ? { workspaceDir: values.workspace } : {}),
      ...(values.usage ? { includeUsage: true } : {}),
      ...(values['unused-days'] !== undefined ? { unusedDays: intOption('unused-days', 90) } : {})
    };
    const reports = await runDoctor(db, owner(cols), cols, options);
    console.log(values.json ? JSON.stringify(reports, null, 2) : doctorText(reports));
  } finally { db.close(); }
}

async function verifyEvidence() {
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    const active = owner(cols);
    const workspaceDir = values.workspace ?? process.cwd();
    const rowsByCollection = new Map();
    for (const col of cols) rowsByCollection.set(col, await currentRows(db, active.owner_id, col));
    const allHeadsByCollection = new Map(rowsByCollection);
    const now = Date.now();
    const collectionsReport = [];
    const summary = { dependency_drift: 0, superseded_active: 0, explicit_contradictions: 0, workspace_drifted: 0, workspace_unverifiable: 0, drifted_facts: 0 };
    let anyDrifted = false;
    for (const col of cols) {
      const rows = rowsByCollection.get(col);
      const evidence = evaluateFactDependencies(col, rows, allHeadsByCollection, { now });
      const workspace_evidence = await evaluateCollectionWorkspaceWitnesses(rows, { workspaceDir });
      const drifted_fact_ids = [...new Set([...(evidence.drifted_fact_ids ?? []), ...(workspace_evidence.drifted_fact_ids ?? [])])].sort();
      const drifted = drifted_fact_ids.length > 0;
      if (drifted) anyDrifted = true;
      summary.dependency_drift += evidence.summary.dependency_drift;
      summary.superseded_active += evidence.summary.superseded_active;
      summary.explicit_contradictions += evidence.summary.explicit_contradictions;
      summary.workspace_drifted += workspace_evidence.drifted;
      summary.workspace_unverifiable += workspace_evidence.unverifiable;
      summary.drifted_facts += drifted_fact_ids.length;
      collectionsReport.push({ collection: col, drifted, drifted_fact_ids, evidence, workspace_evidence });
    }
    const totalUnverifiable = summary.workspace_unverifiable;
    const report = { workspace: workspaceDir, collections: collectionsReport, summary, drifted: anyDrifted,
      complete: totalUnverifiable === 0, unverifiable_count: totalUnverifiable };
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else {
      const out = [];
      for (const c of collectionsReport) {
        const e = c.evidence, w = c.workspace_evidence;
        out.push(`collection ${sanitize(c.collection)}: ${e.summary.dependency_drift} dependency drift, ${e.summary.superseded_active} active supersedes, ${e.summary.explicit_contradictions} explicit contradiction(s); workspace ${w.checked_witnesses} witness(es) checked, ${w.drifted} drifted, ${w.unverifiable} unverifiable`);
        for (const x of e.dependency_drift ?? []) {
          const targetCollection = x.collection && x.collection !== c.collection ? ` (${sanitize(x.collection)})` : '';
          out.push(`  dependency drift ${sanitize(x.fact_id)} [${sanitize(x.kind)}] -> ${sanitize(x.target_id)}${targetCollection}: ${sanitize(x.reason)}`);
        }
        for (const x of e.superseded_active ?? []) out.push(`  active supersedes ${sanitize(x.fact_id)} -> ${sanitize(x.target_id)} (v${x.target_version ?? '?'})`);
        for (const x of e.explicit_contradictions ?? []) out.push(`  explicit contradiction ${sanitize(x.fact_id)} ~ ${sanitize(x.target_id)} (v${x.target_version ?? '?'})`);
        for (const id of w.drifted_fact_ids ?? []) out.push(`  workspace drifted ${sanitize(id)}`);
      }
      out.push('');
      if (totalUnverifiable > 0) out.push(`INCOMPLETE: ${totalUnverifiable} unverifiable witness(es)`);
      out.push(anyDrifted ? 'Evidence drift detected.' : 'No evidence drift detected.');
      console.log(out.join('\n'));
    }
    if (anyDrifted) process.exitCode = 1;
  } finally { db.close(); }
}

async function asOf() {
  if (!values.at) { console.error('Usage: shared-memory as-of --at <ISO> [--recorded-at <ISO>] [--id <fact-id>] [--collection <name>] [--limit <n>] [--json]'); process.exit(2); }
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const principal = owner([col]);
    const base = { collection: col, valid_at: values.at };
    if (values['recorded-at'] !== undefined) base.recorded_at = values['recorded-at'];
    if (values.id) {
      const fact = await getFactAsOf(db, principal, { ...base, id: values.id });
      if (values.json) console.log(JSON.stringify(fact, null, 2));
      else console.log(`${sanitize(fact.id)} (v${fact.version}, collection ${sanitize(fact.collection)}, recorded ${fact.recorded_at_utc})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}\n  as of valid ${sanitize(fact.as_of.valid_at)}, recorded ${sanitize(fact.as_of.recorded_at)}`);
    } else {
      const limit = values.limit !== undefined ? intOption('limit', undefined) : undefined;
      const result = await listFactsAsOf(db, principal, { ...base, ...(limit !== undefined && { limit }) });
      if (values.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`collection ${sanitize(result.collection)} as of valid ${sanitize(result.as_of.valid_at)}, recorded ${sanitize(result.as_of.recorded_at)}: ${result.facts.length} fact(s)${result.has_more ? ', more available' : ''}`);
        for (const fact of result.facts) console.log(`${sanitize(fact.id)} (v${fact.version})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}`);
      }
    }
  } finally { db.close(); }
}

async function layerCommand(args) {
  const [sub] = args;
  if (sub !== 'resolve') { console.error('Usage: shared-memory layer resolve --layers <a,b,c> [--id <fact-id>] [--limit <n>] [--json]'); process.exit(2); }
  if (!values.layers) { console.error('Usage: shared-memory layer resolve --layers <a,b,c> [--id <fact-id>] [--limit <n>] [--json]'); process.exit(2); }
  const layers = String(values.layers).split(',').map(part => part.trim()).filter(Boolean);
  if (!layers.length) { console.error('--layers needs at least one collection.'); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const principal = owner(layers);
    const formatFact = fact => {
      const overrides = Array.isArray(fact.overrides) && fact.overrides.length
        ? ` overrides ${fact.overrides.map(o => `${sanitize(o.layer)} v${o.version}`).join(', ')}` : '';
      return `${sanitize(fact.id)} (v${fact.version}, layer ${sanitize(fact.layer)}${overrides})\n${sanitize(fact.content)}\n  source: ${sanitize(fact.source)}`;
    };
    if (values.id) {
      const fact = await resolveLayeredFact(db, principal, { layers, id: values.id });
      if (values.json) console.log(JSON.stringify(fact, null, 2));
      else console.log(formatFact(fact));
    } else {
      const limit = values.limit !== undefined ? intOption('limit', undefined) : undefined;
      const result = await resolveLayeredFacts(db, principal, { layers, ...(limit !== undefined && { limit }) });
      if (values.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`layers ${result.layers.map(sanitize).join(' < ')}: ${result.total_facts} fact(s), ${result.override_count} overridden${result.has_more ? ', more available' : ''}`);
        for (const fact of result.facts) console.log(formatFact(fact));
      }
    }
  } finally { db.close(); }
}

async function gitCommand(args) {
  const [sub] = args;
  if (!['export', 'diff', 'import'].includes(sub)) { console.error('Usage: shared-memory git <export|diff|import> ...'); process.exit(2); }
  const col = singleCollection();
  if (sub === 'export') {
    const db = await openLocalDb(databasePath);
    try {
      if (values.out) {
        const result = await exportCollectionToGitLedger(db, owner([col]), { collection: col, filePath: values.out });
        console.error(`Wrote ${values.out} (${result.fact_count} fact(s))`);
      } else {
        const rows = (await currentRows(db, 'local-owner', col)).filter(row => isCurrent(row));
        process.stdout.write(serializeGitLedger(rows, { collection: col }));
      }
    } finally { db.close(); }
    return;
  }
  const file = values['in'];
  if (!file) { console.error(`Usage: shared-memory git ${sub} --in <file> [--collection <name>] [--json]`); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const jsonlText = await readFile(file, 'utf8');
    if (sub === 'diff') {
      const diff = await diffGitLedgerWithDb(db, owner([col]), { collection: col, jsonlText });
      if (values.json) console.log(JSON.stringify(diff, null, 2));
      else {
        const out = [`collection ${sanitize(col)}: ${diff.added.length} added, ${diff.updated.length} updated, ${diff.removed.length} removed, ${diff.unchanged.length} unchanged`];
        for (const f of diff.added) out.push(`  added ${sanitize(f.id)} (v${f.version})`);
        for (const u of diff.updated) out.push(`  updated ${sanitize(u.id)} (db v${u.db.version} -> ledger v${u.ledger.version})`);
        for (const f of diff.removed) out.push(`  removed ${sanitize(f.id)} (db v${f.version})`);
        console.log(out.join('\n'));
      }
      return;
    }
    const importer = assistantPrincipal({ client: 'git-import', collections: [col] });
    const result = await proposeGitLedgerSync(db, importer, { collection: col, jsonlText });
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`collection ${sanitize(result.collection)}: ${result.proposed.length} proposal(s) created (${result.counts.added} added, ${result.counts.updated} updated, ${result.counts.removed} removed).`);
      for (const p of result.proposed) console.log(`  ${sanitize(p.change)} ${sanitize(p.fact_id)} [${sanitize(p.operation)}, ${sanitize(p.status)}]`);
      if (result.proposed.length) console.log('Nothing is saved yet. Run "shared-memory review" within 7 days to approve or reject them.');
    }
  } finally { db.close(); }
}

async function changes() {
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    const results = await runChanges(db, owner(cols), cols, { since: values.since, cursor: values.cursor, limit: values.limit ? intOption('limit') : undefined });
    console.log(values.json ? JSON.stringify(results, null, 2) : changesText(results));
  } finally { db.close(); }
}

async function context() {
  if (!values.topic && values.topic !== undefined) { console.error('--topic needs text.'); process.exit(2); }
  let budget;
  try { budget = parseBudget(values.budget) ?? undefined; } catch { console.error('--budget is an integer from 200 to 32000 (estimated tokens).'); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    if (cols.length > 1) { console.error('Choose a single collection with --collection <name>.'); process.exit(2); }
    const useOllama = Boolean(ollamaModel);
    const out = await runContext(db, owner(cols), cols[0], { topic: values.topic ?? '', budget, ollamaModel: useOllama ? ollamaModel : undefined, ollamaHost, allowRemoteOllama });
    console.log(out.text);
    if (out.stats) console.error(`~${out.stats.estimated_tokens} of ${out.stats.budget} estimated tokens (characters/4); included ${out.stats.included.length} of ${out.stats.candidates}, omitted ${out.stats.omitted_for_budget.length}, repeated ${out.stats.deduplicated.length}.`);
  } finally { db.close(); }
}

async function purge(id) {
  if (!id) { console.error('Usage: shared-memory purge <fact-id>'); process.exit(2); }
  requireTerminal('Purge');
  const col = singleCollection();
  const db = await openLocalDb(databasePath), rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await ask(rl, `Erase "${sanitize(id)}" and all its versions for good? Type the fact ID to confirm > `);
    if (answer !== id.toLowerCase()) { console.log('Cancelled.'); return; }
    const principal = owner([col]);
    const res = await purgeFact(db, principal, { collection: col, fact_id: id });
    await db.prepare('DELETE FROM local_memory_vectors WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(principal.owner_id, col, id).run();
    try { await purgeUsageForFact(db, { owner_id: principal.owner_id, collection_id: col, fact_id: id }); } catch { /* best effort */ }
    const purgeAttested = !!(await db.prepare('SELECT 1 AS ok FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?')
      .bind(principal.owner_id, col, id).first().catch(() => null));
    if (!purgeAttested) {
      const signer = await approvalSigner(rl);
      if (signer) {
        try {
          await attachPurgeAttestation(db, { owner_id: principal.owner_id, collection_id: col, fact_id: id, key_id: signer.key_id, signer: signer.sign });
        } catch (error) {
          if (error?.code !== 'ALREADY_ATTESTED') console.error(`${error?.code ?? 'SIGNING_FAILED'}: purge saved without a signature.`);
        }
      }
    }
    console.log(JSON.stringify(res));
  } finally { rl.close(); db.close(); }
}

async function keys(args) {
  const [sub, arg] = args;
  if (!['init', 'list', 'revoke'].includes(sub)) { console.error('Usage: shared-memory keys <init|list|revoke <key-id>>'); process.exit(2); }
  if (sub === 'revoke' && !arg) { console.error('Usage: shared-memory keys revoke <key-id>'); process.exit(2); }
  let passphrase;
  if (sub === 'init' && !values['no-passphrase']) {
    requireTerminal('Creating a passphrase-protected key (or use --no-passphrase)');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      passphrase = await rl.question('New key passphrase > ');
      if (!passphrase || passphrase !== await rl.question('Repeat passphrase > ')) { console.error('Passphrases are empty or differ.'); process.exit(2); }
    } finally { rl.close(); }
  }
  const db = await openLocalDb(databasePath);
  try {
    if (sub === 'init') {
      const key = await keysMod.createLocalKey(db, { keysDir, label: values.label ?? 'local key', passphrase });
      console.log(`created ${key.key_id}${key.active ? ' (active)' : ''}, ${key.encrypted ? 'passphrase-protected' : 'NOT passphrase-protected'}\nkeystore ${keysDir}`);
    } else if (sub === 'list') {
      const list = await keysMod.listLocalKeys(db, { keysDir });
      if (values.json) console.log(JSON.stringify(list, null, 2));
      else if (!list.length) console.log('No keys yet. Run "shared-memory keys init".');
      else for (const k of list) console.log(`${k.key_id}${k.active ? ' *' : ''}  ${sanitize(k.label)}  ${k.revoked_at_ms ? 'revoked' : 'valid'}  private key ${k.has_local_private_key ? (k.encrypted ? 'here (encrypted)' : 'here') : 'not here'}`);
    } else {
      const res = await keysMod.revokeLocalKey(db, { keysDir, keyId: arg });
      console.log(res.already_revoked ? `${arg} was already revoked` : `revoked ${arg}`);
    }
  } finally { db.close(); }
}

async function verify() {
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverReceiptCollections(db);
    const result = await keysMod.verifyLocalDatabase(db, { collections: cols });
    const failed = result.status === 'tampered' || (values.strict && !result.ok);
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const c of result.collections) {
        console.log(`${sanitize(c.collection)}: ${c.status} (${c.verified_count} verified, ${c.unsigned_count} unsigned)`);
        for (const issue of c.issues.slice(0, 20)) console.log(`  ${issue.code}${issue.fact_id ? ' ' + sanitize(issue.fact_id) + (issue.version ? ' v' + issue.version : '') : ''}`);
      }
      console.log(failed ? 'FAILED' : 'ok');
    }
    if (failed) process.exitCode = 1;
  } finally { db.close(); }
}

async function syncCommand() {
  const usage = 'Usage: shared-memory sync --remote <url> [--direction pull|push|both] [--since-seq N] [--limit N] [--owner-id ID] [--token-env VAR | --token-file FILE] [--collection <name>] [--json]';
  if (!values.remote) { console.error(usage); process.exit(2); }
  const direction = values.direction ?? 'both';
  if (!['pull', 'push', 'both'].includes(direction)) { console.error('--direction is pull, push or both.'); process.exit(2); }
  let sinceSeq = 0;
  if (values['since-seq'] !== undefined) {
    if (!/^\d{1,9}$/.test(values['since-seq'])) { console.error('--since-seq needs a non-negative integer.'); process.exit(2); }
    sinceSeq = Number(values['since-seq']);
  }
  const limit = values.limit === undefined ? 100 : intOption('limit', 100);
  if (limit > 200) { console.error('--limit must be between 1 and 200.'); process.exit(2); }
  // Token from --token-file (trimmed) wins; otherwise from the named env var. Never echo it anywhere.
  const tokenEnv = values['token-env'] ?? 'SHARED_MEMORY_SYNC_TOKEN';
  let token;
  if (values['token-file']) {
    try { token = (await readFile(values['token-file'], 'utf8')).trim(); }
    catch { console.error('Cannot read --token-file.'); process.exit(2); }
    if (!token) { console.error('--token-file is empty.'); process.exit(2); }
  } else {
    token = String(process.env[tokenEnv] ?? '').trim();
    if (!token) { console.error(`No sync token: set ${tokenEnv} or use --token-file.`); process.exit(2); }
  }
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const common = { remoteUrl: values.remote, token, collection: col, sinceSeq, limit, principal: owner([col]),
      ...(values['owner-id'] !== undefined && { ownerId: values['owner-id'] }) };
    const results = {};
    if (direction === 'pull' || direction === 'both') results.pull = await pullSignedDelta(db, common);
    if (direction === 'push' || direction === 'both') results.push = await pushSignedDelta(db, common);
    if (values.json) {
      console.log(JSON.stringify(direction === 'both' ? results : results[direction], null, 2));
    } else {
      if (results.pull) console.log(`pull ${sanitize(col)}: applied ${results.pull.applied}, skipped ${results.pull.skipped}, conflicts ${results.pull.conflicts}, last_seq ${results.pull.last_seq}${results.pull.has_more ? ', more available' : ''}`);
      if (results.push) console.log(`push ${sanitize(col)}: sent ${results.push.sent}, remote applied ${results.push.remote?.applied ?? 0}, skipped ${results.push.remote?.skipped ?? 0}, conflicts ${results.push.remote?.conflicts ?? 0}, last_seq ${results.push.last_seq}${results.push.has_more ? ', more available' : ''}`);
    }
  } finally { db.close(); }
}

async function exportAll() {
  const format = values.format ?? 'json';
  if (!['json', 'markdown'].includes(format)) { console.error('--format is json or markdown'); process.exit(2); }
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const text = format === 'json'
      ? JSON.stringify(await exportCollection(db, owner([col]), { collection: col }), null, 2)
      : toMarkdown({ collection: col, facts: (await currentRows(db, 'local-owner', col)).filter(row => isCurrent(row)).map(factView) });
    if (values.out) { await writeFile(values.out, text + '\n', { mode: 0o600 }); console.error(`Wrote ${values.out}`); }
    else console.log(text);
  } finally { db.close(); }
}

async function importFile(file) {
  if (!file) { console.error('Usage: shared-memory import <file.md>'); process.exit(2); }
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const result = await importMarkdown(db, await readFile(file, 'utf8'), { name: basename(file), collection: col });
    console.log(`${result.proposed} proposal(s) created, ${result.already_known} already known.`);
    for (const skip of result.skipped) console.log(`skipped${skip.line ? ` line ${skip.line}` : ''}: ${skip.reason}`);
    if (result.proposed) console.log('Nothing is saved yet. Run "shared-memory review" within 7 days to approve or reject them.');
  } finally { db.close(); }
}

async function capacity() {
  const db = await openLocalDb(databasePath);
  try {
    if (values.set !== undefined) {
      const raw = String(values.set);
      if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 10000) { console.error('--set must be an integer from 1 to 10000.'); process.exit(2); }
      const col = singleCollection();
      const result = await setCollectionCapacity(db, owner([col]), { collection: col, capacity: Number(raw) });
      if (values.json) console.log(JSON.stringify({ collection: result.collection, capacity: result.capacity, live_facts: result.live_facts }, null, 2));
      else console.log(`collection ${sanitize(result.collection)}: capacity ${result.capacity}, live facts ${result.live_facts}`);
      return;
    }
    const cols = explicitCollections ?? await discoverCollections(db);
    const active = owner(cols);
    const entries = [];
    for (const col of cols) {
      const cap = await getCollectionCapacity(db, active.owner_id, col);
      const live = (await currentRows(db, active.owner_id, col)).filter(row => isCurrent(row)).length;
      entries.push({ collection: col, capacity: cap, live_facts: live });
    }
    if (values.json) console.log(JSON.stringify(entries.length === 1 ? entries[0] : entries, null, 2));
    else for (const entry of entries) console.log(`collection ${sanitize(entry.collection)}: capacity ${entry.capacity}, live facts ${entry.live_facts}`);
  } finally { db.close(); }
}

async function showStatus() {
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    const s = await status(db, cols);
    const colLine = s.collections.length > 1
      ? `collections   ${s.collections.map(c => `${c.collection} (${c.facts}/${c.capacity})`).join(', ')}`
      : `collection    ${s.collection}`;
    console.log(`database      ${s.database}${s.bytes === null ? '' : ` (${s.bytes} bytes)`}\n${colLine}\nfacts         ${s.facts} of ${s.capacity}\n`
      + `waiting       ${s.pending_proposals} proposal(s)${s.pending_blocked ? `, ${s.pending_blocked} that cannot be applied` : ''}${s.oldest_pending_expires_at ? `, the oldest expires ${s.oldest_pending_expires_at}` : ''}\nnode          ${s.node}`);
  } finally { db.close(); }
}

try {
  if (values.help || !command) { console.log(USAGE); process.exit(command || values.help ? 0 : 1); }
  switch (command) {
    case 'serve': await serveStdio({ databasePath, client: values.client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode }); break;
    case 'config': {
      if (!rest[0]) { console.error(`Usage: shared-memory config <${CLIENTS.join('|')}>`); process.exit(2); }
      const { title, text } = clientConfig(rest[0], {
        database: values.db,
        collection: values.collection,
        ollama: values.ollama,
        ollamaHost: values['ollama-host'],
        allowRemoteOllama
      });
      console.log(`# ${title}\n${text}`); break;
    }
    case 'instructions': process.stdout.write(instructionsText({ collections })); break;
    case 'review': await review(); break;
    case 'ui': await ui(); break;
    case 'set': await setDirect(rest[0], rest.slice(1)); break;
    case 'history': await history(rest[0]); break;
    case 'import': await importFile(rest[0]); break;
    case 'facts': await facts(); break;
    case 'search': await search(rest); break;
    case 'reindex': await reindex(); break;
    case 'export': await exportAll(); break;
    case 'status': await showStatus(); break;
    case 'capacity': await capacity(); break;
    case 'doctor': await doctor(); break;
    case 'verify-evidence': await verifyEvidence(); break;
    case 'as-of': await asOf(); break;
    case 'layer': await layerCommand(rest); break;
    case 'git': await gitCommand(rest); break;
    case 'changes': await changes(); break;
    case 'context': await context(); break;
    case 'purge': await purge(rest[0]); break;
    case 'keys': await keys(rest); break;
    case 'verify': await verify(); break;
    case 'sync': await syncCommand(); break;
    default: console.error(`Unknown command: ${command}\n\n${USAGE}`); process.exit(1);
  }
} catch (error) {
  console.error(error?.code ?? error?.message ?? 'error');
  process.exit(1);
}
