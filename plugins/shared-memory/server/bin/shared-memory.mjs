#!/usr/bin/env node
/**
 * shared-memory: local runtime for the shared-memory MCP service.
 * Run "shared-memory --help" for the commands.
 */
// Self-test result helpers and option-table command detection are intentionally built-in-only:
// the diagnostic must work before application modules (and node:sqlite) are imported.
const SELF_TEST_SCHEMA = 'shared-memory-local-self-test-v1';
const SELF_TEST_SCOPE = 'local-runtime-in-memory-fixture';
const SELF_TEST_CHECK_NAMES = Object.freeze(['node_runtime', 'sqlite_in_memory', 'local_mcp_init', 'required_tools', 'proposal_smoke']);
const SELF_TEST_DOES_NOT_CHECK = Object.freeze(['user_memory_database', 'user_keystore', 'client_connections', 'cloud_deployment']);
const SELF_TEST_SUGGESTIONS = Object.freeze({
  NODE_UNSUPPORTED: 'Install Node.js 22.16 or newer (22.x), 23.11 or newer (23.x), or 24 or newer from nodejs.org, then run shared-memory self-test again.',
  SQLITE_UNAVAILABLE: 'Node.js built-in SQLite could not be used in a temporary in-memory database. Update or reinstall Node.js to a supported version, then run shared-memory self-test again.',
  MCP_INIT_FAILED: 'The local MCP server did not start in the temporary in-memory test. Reinstall the shared-memory package from its official source, then run shared-memory self-test again.',
  REQUIRED_TOOLS_MISSING: 'Some required MCP tools were not available in the temporary test. Reinstall the shared-memory package from its official source so all tools are present, then run shared-memory self-test again.',
  UNEXPECTED_APPROVAL_TOOL: 'The temporary MCP surface exposed an unexpected approval tool. Reinstall the shared-memory package from its official source, then run shared-memory self-test again.',
  PROPOSAL_SMOKE_FAILED: 'The fictional test proposal was not kept pending as expected. Reinstall or update the package, then run shared-memory self-test again. No real memory was changed.',
  SELF_TEST_FAILED: 'The local self-test could not finish. Run it again; if it keeps failing, reinstall the shared-memory package or update Node.js to a supported version.'
});
const selfTestCheck = (name, ok, code, skipped = false) => ({ name, ok: Boolean(ok), skipped, code });
const selfTestSkipped = name => selfTestCheck(name, false, 'SKIPPED', true);
function selfTestResult(checks, suggestions = []) {
  const byName = new Map(checks.map(entry => [entry.name, entry]));
  const ordered = SELF_TEST_CHECK_NAMES.map(name => byName.get(name) ?? selfTestSkipped(name));
  const ok = ordered.every(entry => entry.ok && !entry.skipped);
  const derived = ordered.filter(entry => !entry.ok && !entry.skipped).map(entry => SELF_TEST_SUGGESTIONS[entry.code]).filter(Boolean);
  return {
    schema: SELF_TEST_SCHEMA, scope: SELF_TEST_SCOPE, ok, checks: ordered,
    suggestions: ok ? [] : [...new Set([...suggestions, ...derived])],
    does_not_check: [...SELF_TEST_DOES_NOT_CHECK], wrote_files: false, used_network: false
  };
}
function selfTestText(result) {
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
function selfTestFailureForImport(error) {
  const code = String(error?.code ?? '');
  const message = String(error?.message ?? '');
  const sqliteMissing = (code === 'ERR_UNKNOWN_BUILTIN_MODULE' && /node:sqlite/i.test(message))
    || /no such built-in module:\s*node:sqlite/i.test(message)
    || (/node:sqlite/i.test(message) && /disabled/i.test(message));
  return sqliteMissing
    ? selfTestResult([
      selfTestCheck('node_runtime', true, 'OK'),
      selfTestCheck('sqlite_in_memory', false, 'SQLITE_UNAVAILABLE'),
      ...SELF_TEST_CHECK_NAMES.slice(2).map(selfTestSkipped)
    ])
    : selfTestResult([
      selfTestCheck('node_runtime', true, 'OK'),
      selfTestSkipped('sqlite_in_memory'),
      selfTestCheck('local_mcp_init', false, 'MCP_INIT_FAILED'),
      ...SELF_TEST_CHECK_NAMES.slice(3).map(selfTestSkipped)
    ]);
}
const CLI_OPTIONS = {
  db: { type: 'string' }, collection: { type: 'string' }, client: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' },
  source: { type: 'string' }, expires: { type: 'string' }, links: { type: 'string' }, set: { type: 'string' }, ollama: { type: 'string' }, 'ollama-host': { type: 'string' }, 'allow-remote-ollama': { type: 'boolean' },
  remote: { type: 'string' }, direction: { type: 'string' }, 'since-seq': { type: 'string' }, 'owner-id': { type: 'string' }, 'token-env': { type: 'string' }, 'token-file': { type: 'string' },
  'public-key': { type: 'string' }, fingerprint: { type: 'string' }, checkpoint: { type: 'string' }, 'anchor-seq': { type: 'string' }, 'anchor-hash': { type: 'string' },
  'trusted-key': { type: 'string' }, approve: { type: 'boolean' }, manifest: { type: 'string' }, target: { type: 'string' },
  'revocation-manifest': { type: 'string' }, 'revocation-trusted-key': { type: 'string' }, 'revocation-fingerprint': { type: 'string' }, 'allow-unverified-revocations': { type: 'boolean' },
  'delete-files': { type: 'boolean' }, preview: { type: 'boolean' }, 'review-digest': { type: 'string' }, 'no-anchors': { type: 'boolean' }, demo: { type: 'boolean' },
  'request-id': { type: 'string' }, proposal: { type: 'string' }, 'proposal-id': { type: 'string' }, fact: { type: 'string' }, version: { type: 'string' },
  unsigned: { type: 'boolean' }, 'allow-env-passphrase': { type: 'boolean' },
  all: { type: 'boolean' }, json: { type: 'boolean' }, since: { type: 'string' }, cursor: { type: 'string' }, topic: { type: 'string' }, budget: { type: 'string' }, hook: { type: 'string' }, limit: { type: 'string' }, 'stale-days': { type: 'string' }, 'expiring-days': { type: 'string' }, workspace: { type: 'string' }, usage: { type: 'boolean' }, 'unused-days': { type: 'string' }, at: { type: 'string' }, 'recorded-at': { type: 'string' }, id: { type: 'string' }, layers: { type: 'string' }, in: { type: 'string' }, web: { type: 'boolean' }, 'keys-dir': { type: 'string' }, label: { type: 'string' }, strict: { type: 'boolean' }, attestation: { type: 'string' }, 'no-passphrase': { type: 'boolean' }, 'no-open': { type: 'boolean' }, 'session-idle-minutes': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  model: { type: 'string' }, yes: { type: 'boolean' }, 'preview-model': { type: 'string' }, 'in-chat': { type: 'string' }
};
const VALUE_OPTIONS = new Set(Object.entries(CLI_OPTIONS).filter(([, spec]) => spec.type === 'string').map(([name]) => name));
const SHORT_OPTIONS = new Map(Object.entries(CLI_OPTIONS).filter(([, spec]) => spec.short).map(([name, spec]) => [spec.short, { name, ...spec }]));
/** First positional command, skipping option values so "--db self-test" is never mistaken for the command. */
function commandHint(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') return argv[i + 1] ?? null;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (eq === -1 && VALUE_OPTIONS.has(name)) i++;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const spec = SHORT_OPTIONS.get(arg.slice(1));
      if (spec?.type === 'string' && arg.length === 2) i++;
      continue;
    }
    return arg;
  }
  return null;
}
// The SQLite adapter uses StatementSync.columns(). Say so plainly instead of crashing with a stack trace.
{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 16) || (major === 23 && minor < 11)) {
    if (commandHint(process.argv.slice(2)) === 'self-test') {
      const result = selfTestResult([
        selfTestCheck('node_runtime', false, 'NODE_UNSUPPORTED'),
        ...SELF_TEST_CHECK_NAMES.slice(1).map(selfTestSkipped)
      ]);
      const text = process.argv.slice(2).includes('--json') ? JSON.stringify(result, null, 2) + '\n' : selfTestText(result) + '\n';
      const { writeSync } = await import('node:fs');
      writeSync(1, text);
      process.exit(1);
    }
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

// Built-in imports only: self-test must dispatch before application modules (and node:sqlite) load.
const { createInterface } = await import('node:readline/promises');
const { readFile, writeFile, mkdtemp, mkdir, rm } = await import('node:fs/promises');
const { existsSync, writeSync } = await import('node:fs');
const { createHash } = await import('node:crypto');
const { basename, resolve, join } = await import('node:path');
const { tmpdir } = await import('node:os');
const { parseArgs } = await import('node:util');

const SELF_TEST_USAGE = `Usage: shared-memory self-test [--json]

Checks only the local runtime with a temporary in-memory fixture:
  - supported Node.js version
  - built-in SQLite usable in memory
  - local MCP startup and required tools
  - a fictional proposal stays pending and cannot be written without approval

It never opens or creates your memory database or keystore, ignores personal
settings, reads no configuration files and contacts no services. It does not
check your database contents, client connections or cloud deployment.

Options
  --json    Print a stable machine-readable result
  --help    Show this help

Exit status: 0 when all checks pass, 1 when a check fails, 2 for refused overrides.
`;

let parsed, parseError = null;
try {
  parsed = parseArgs({ allowPositionals: true, options: CLI_OPTIONS });
} catch (error) {
  parseError = error;
}
const rawCommand = commandHint(process.argv.slice(2));
if (parseError && rawCommand === 'self-test') {
  console.error('Invalid self-test options. Use "shared-memory self-test --help" for the allowed options.');
  process.exit(2);
}
if (!parseError && parsed.positionals[0] === 'self-test') {
  const earlyValues = parsed.values;
  const earlyRest = parsed.positionals.slice(1);
  const allowed = new Set(['json', 'help']);
  if (earlyRest.length || Object.keys(earlyValues).some(key => !allowed.has(key))) {
    console.error('self-test accepts only --json (and --help); database, keystore, collection, network and other overrides are refused. It never opens your memory database or keystore.');
    process.exit(2);
  }
  if (earlyValues.help) {
    writeSync(1, SELF_TEST_USAGE + '\n');
    process.exit(0);
  }
  let result;
  let statusMod;
  try {
    statusMod = await import('../local/status.mjs');
  } catch (error) {
    result = selfTestFailureForImport(error);
  }
  if (!result) {
    try {
      result = await statusMod.runLocalSelfTest();
    } catch {
      result = selfTestResult(SELF_TEST_CHECK_NAMES.map(name => selfTestCheck(name, false, 'SELF_TEST_FAILED')));
    }
  }
  writeSync(1, (earlyValues.json ? JSON.stringify(result, null, 2) : selfTestText(result)) + '\n');
  process.exit(result.ok === true ? 0 : 1);
}

// B3/D6: capture the deprecated passphrase once and remove it from process.env before any child process can
// inherit it, even when it will be ignored (no --allow-env-passphrase). It is never forwarded or persisted.
const ENV_KEY_PASSPHRASE = process.env.SHARED_MEMORY_KEY_PASSPHRASE;
delete process.env.SHARED_MEMORY_KEY_PASSPHRASE;

const { openLocalDb, defaultDatabasePath, defaultKeysDir, DEFAULT_COLLECTION, LOCAL_OWNER, parseCollections, discoverCollections, discoverReceiptCollections } = await import('../local/db.mjs');
const keysMod = await import('../local/keys.mjs');
const { serveStdio } = await import('../local/stdio.mjs');
const { ownerPrincipal, assistantPrincipal, resolveLocalAttestationMode } = await import('../local/runtime.mjs');
const { listPending, describe, approve, reject, approveShown, reviseAndApprove, factHistory, setFactDirect, confirmFactDirect, editWithEditor, sanitize } = await import('../local/review.mjs');
const { clientConfig, claudeCodeHookConfig, antigravityHookConfig, codexHookConfig, reviewCommand, CLIENTS } = await import('../local/config.mjs');
const { instructionsText, sessionRuleText, OWNER_ONLY_RULE } = await import('../local/instructions.mjs');
const { importMarkdown } = await import('../local/import.mjs');
const { toMarkdown } = await import('../local/markdown.mjs');
const { status } = await import('../local/status.mjs');
const { semanticMode, sharedProvider, closeSharedProviders } = await import('../local/embeddings/resolve.mjs');
const { ollamaEmbeddingProvider, sqliteVectorStore, syncLocalEmbeddings } = await import('../local/ollama.mjs');
const { runDoctor, doctorText, runChanges, changesText, runContext } = await import('../local/living.mjs');
const { parseBudget } = await import('../src/memory/context.mjs');
const { MemoryError, identifier, getFact, listFacts, currentRows, isCurrent, factView, getCollectionCapacity, setCollectionCapacity } = await import('../src/memory/ledger.mjs');
const { HINTS } = await import('../src/memory/mcp.mjs');
const { purgeFact, discardProposal, exportCollection } = await import('../src/memory/retention.mjs');
const { attachPurgeAttestation } = await import('../src/memory/attestation.mjs');
const { recordSigningFailure } = await import('../local/signing-trace.mjs');
const { purgeUsageForFact } = await import('../local/usage.mjs');
const { MAX_REASON, purgeOutcomesForFact } = await import('../local/proposal-outcomes.mjs');
const { evaluateFactDependencies } = await import('../src/memory/evidence.mjs');
const { evaluateCollectionWorkspaceWitnesses } = await import('../local/witnesses.mjs');
const { getFactAsOf, listFactsAsOf } = await import('../src/memory/bitemporal.mjs');
const { resolveLayeredFact, resolveLayeredFacts } = await import('../src/memory/layers.mjs');
const { exportCollectionToGitLedger, diffGitLedgerWithDb, proposeGitLedgerSync, serializeGitLedger } = await import('../local/git-ledger.mjs');
const { pullSignedDelta, pullVerifiedToAnchor, pushSignedDelta, normalizeAnchor, SYNC_CHECKPOINT_FORMAT } = await import('../local/sync.mjs');
const signNowMod = await import('../local/sign-now.mjs');

const shortUsageText = () => `shared-memory: memory your assistants can read and propose to, and you review.

Commands
  serve                Run the MCP server on stdio (an assistant starts this)
  config <client>      Setup to paste: ${CLIENTS.join(', ')}
  config claude-code-hook  Snippet that loads approved facts when a Claude Code session starts
  config antigravity-hook  Snippet that loads approved facts when an Antigravity session starts
  config codex-hook    Snippet that loads approved facts when a Codex CLI session starts
  instructions         Block for AGENTS.md / CLAUDE.md that teaches assistants how to use it
  ui [--no-open]       Memory Studio, a local browser UI (needs a terminal)
  review [--all|--web] Approve, edit or reject what assistants proposed (needs a terminal)
  preview <id>         Experimental: how answers would change if a proposal were approved
  import <file.md> [--workspace <dir>]  Turn markdown into proposals to review (nothing saved yet)
  facts                List approved facts
  search <query>       Find approved facts by ID or words
  set <id> <text> [--source <text>] [--expires <date|never>] [--links <json>]  Save or update a fact (needs a terminal)
  confirm <fact-id> [--collection <name>]  Confirm a current fact is still true (needs a terminal)
  history <id>         Show every saved version of a fact
  context [--topic <t>] [--budget N] [--workspace <dir>]  Print a memory block for an assistant
  export [--format markdown|json] [--out FILE]
  embeddings on|off|status  Meaning-based search with a model on this computer
  status               Where the data is and how much there is
  self-test [--json]   Local preflight in memory; never opens your data
  doctor [--json] [--workspace <dir>] [--usage] [--unused-days <n>]  Read-only health check
  purge <fact-id>      Erase a fact for good (needs a terminal)

Options
  --db <path>          SQLite file (default ${defaultDatabasePath()})
  --collection <names> Collection(s), comma-separated (default ${DEFAULT_COLLECTION})

All commands and options (keys anchor-status, verify, sync, git, ...): shared-memory --help --all
`;
const usageText = () => `shared-memory: memory your assistants can read and propose to, and you review.

Commands
  serve                Run the MCP server on stdio (an assistant starts this)
  config <client>      Print ready-to-paste setup: ${CLIENTS.join(', ')}
  config claude-code-hook  Print a Claude Code settings.json SessionStart hook that runs context (never edits settings)
  config antigravity-hook  Print an Antigravity hooks.json SessionStart hook that runs context --hook antigravity (never edits hooks.json)
  config codex-hook    Print a Codex CLI hooks.json SessionStart hook that runs context --hook codex (never edits hooks.json)
  instructions         Print a block for AGENTS.md / CLAUDE.md that teaches assistants how to use it
  review [--all]       Approve, edit or reject what assistants proposed (needs a terminal)
  review --web         Open an ephemeral local web UI on 127.0.0.1 to review and edit (needs a terminal)
  review --in-chat on|off
                       Let the MCP client ask you about short proposals in a dialog (off by default, needs a terminal)
  preview <proposal-id> [--model <model>] [--yes] [--json]
                       Experimental: how an assistant's answers would change if a pending proposal were approved.
                       Sends approved notes and the proposal to a model through the "claude" command, after
                       confirmation (--yes without a terminal). Writes nothing. Without an id, lists pending IDs
  ui                   Open Memory Studio, a local browser UI on 127.0.0.1 for library, inbox, health, activity, context and settings (needs a terminal)
  set <id> <text>      Save or update a fact directly from your terminal (needs a terminal)
  confirm <fact-id>    Confirm that a current fact is still true, saving a new version with today's date (needs a terminal)
  history <id>         Show every saved version of a fact
  import <file.md> [--workspace <dir>]
                       Turn a markdown file into proposals to review (nothing is saved yet); with --workspace,
                       attach file_exists evidence from lockfiles and backticked files that exist there
  facts                List approved facts
  search <query>       Find approved facts by ID or words (also by meaning with "embeddings on" or --ollama)
  reindex              Build or refresh local vector embeddings (built-in model, or Ollama with --ollama)
  embeddings on [--yes]
                       Meaning-based search with a model on this computer: downloads about 162 MB once (asks first;
                       --yes without a terminal), then indexes approved facts. Needs no account, Ollama or npm package
  embeddings off [--delete-files]
                       Switch it off and remove its vectors; --delete-files also removes the downloaded model
  embeddings status    Setting, state of the model files and number of vectors
  export [--format markdown|json] [--out FILE]
  status               Where the data is and how much there is
  self-test [--json]   Local preflight with a temporary in-memory fixture: Node version, SQLite, local MCP
                       startup and required tools, and a fictional pending proposal. Never opens your
                       database or keystore, never contacts services; does not check connections or cloud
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
  context [--topic <t>] [--budget N] [--workspace <dir>] [--hook antigravity|codex]  Print a memory block for an assistant, whole facts within
                       ~N estimated tokens; without --topic, the approved facts; with --workspace, warn about
                       evidence that no longer holds there (advisory)
  purge <fact-id>      Erase a fact for good (needs a terminal)
  sign-now <request-id> | --fact <fact-id> --version <n> | --proposal <proposal-id> [--collection <name>]
                       Attest ONE existing committed non-attested receipt with a local file key (interactive terminal
                       only, hidden passphrase prompt, no env passphrase/unsigned/batch/MCP/web). Shows full content,
                       provenance, links/witnesses and digest; asks for the full digest. Creates no new version/receipt.
  keys init [--label <text>] [--no-passphrase]  Create an ES256 signing key for approved receipts (passphrase needs a terminal)
  keys list [--json]   Show registered keys, which one is active and whether the private half is stored here
  keys revoke <key-id> Revoke a key; links after the chain position recorded at revocation no longer verify
  keys export-public [<key-id>] [--out <file>]  Write or print a public peer-onboarding record (never private material)
  keys trust --public-key <file> --fingerprint <sha256> [--owner-id <id>] [--label <text>] [--json]
                       Register a peer public key only after matching the independently supplied full SHA-256 fingerprint
  keys anchor <key-id> --fingerprint <sha256> [--owner-id <id>] [--json]
                       Pin a registered key for this local DB after typing the full operation digest in a TTY (not hardware presence)
  keys anchor-status <key-id> [--owner-id <id>] [--json]
                       Inspect the local pin and the key's separate revocation mode without adding trust
  verify [--collection <names>] [--strict] [--json]  Check signed receipts against the stored facts. Exit 1 if tampered;
                       with --strict also if any receipt is unsigned or only partly signed
  migrate-legacy --in <archive.json> --trusted-key <file> --fingerprint <sha256> --owner-id <id> --collection <name> [--preview] [--json]
                       Offline N5 preview (no writes): verify legacy hash-only/compact-v2 provenance and show exact contents,
                       provenance and review_digest; then re-run with --target <new.sqlite> --review-digest <sha256> --keys-dir <dir>
                       [--manifest <file>] to perform explicit owner-approved migration into a new current-v2 chain
  sync --remote <url> [--direction pull|push|both] [--since-seq <n>] [--limit <n>] [--owner-id <id>] [--token-env <var> | --token-file <file>] [--json]
                       Exchange signed receipts with a /memory/sync endpoint. Pull verifies every signature and
                       chain link before writing; conflicts become pending proposals for review (default direction: both,
                       pull then push). The bearer token is never printed

Options
  --all                with --help: show this full text
  --db <path>          SQLite file (default ${defaultDatabasePath()})
  --collection <names> Collection(s), comma-separated (default ${DEFAULT_COLLECTION})
  --client <label>     Name recorded as the proposer when serving
  --source <text>      Source label for "set" (default "owner terminal")
  --expires <val>      set: expiry date (YYYY-MM-DD or ISO 8601), or "never" for no expiry (keeps a future expiry by default)
  --set <n>            capacity: new live-facts limit for the collection (1..10000)
  --ollama <model>     Local Ollama embedding model for hybrid search / reindex (loopback by default)
  --ollama-host <url>  Ollama base URL (default http://127.0.0.1:11434)
  --allow-remote-ollama Allow non-loopback Ollama host URL
                       (--ollama, or SHARED_MEMORY_OLLAMA_MODEL, takes precedence over "embeddings on")
  --stale-days <n>     doctor: facts unconfirmed for n days are possibly stale (default 180)
  --expiring-days <n>  doctor: expiring within n days (default 14)
  --workspace <dir>    doctor / verify-evidence: local workspace folder for witness evaluation (default current directory)
                       import / context / config claude-code-hook / config antigravity-hook / config codex-hook: the project folder, opt-in (no default)
  --hook <client>      context: format stdout for a client hook (antigravity, codex)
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
  --checkpoint <file>  sync: trusted checkpoint JSON {format:'shared-memory-sync-checkpoint-v1', owner_id, collection, seq, chain_hash}
  --anchor-seq <n> / --anchor-hash <sha256>  sync: trusted tip seq/hash bound to --collection and effective owner
  --public-key <file>  keys trust: public peer record exported by keys export-public
  --fingerprint <sha256> keys trust / anchor: independently verified full SHA-256 fingerprint of the public JWK
  --web                Use the local browser review UI with "review"
  --in-chat on|off     review: switch in-chat approval on or off for this database. The client can answer
                       without a person; not available when signing is configured
  --keys-dir <dir>     Keystore folder (default ${defaultKeysDir()}; env SHARED_MEMORY_KEYS_DIR)
  --label <text>       Label for "keys init"
  --links <json>       set: replace this fact's links with the JSON array ([] clears them, resolving an explicit conflict)
  --no-passphrase      "keys init": store the private key unencrypted (works without a terminal)
  --attestation <mode> serve / ui: off | advisory | strict (env SHARED_MEMORY_ATTESTATION).
                       serve strict refuses or withholds unsigned and tampered MCP reads.
                       ui strict filters Inspector and Overview recent facts; standalone Context is disabled.
                       Library, Activity, Health and exports are owner audit views, not strict-filtered MCP responses.
  --preview            ui only: experimental "Preview effect" button in the Inbox (off by default)
  --preview-model <m>  ui --preview: model for the preview (default claude-sonnet-5-6)
  --model <model>      preview: model (default claude-sonnet-5-6)
  --yes                preview: send without asking
  --demo               ui only: fresh temporary database and keystore, fictional unsigned demo, no Ollama;
                       ignores inherited memory settings, prints the URL without opening a browser
  --no-anchors         serve: start without local trust anchors in any attestation mode (warns on stderr; trusted_anchored is never true)
  --strict             verify: treat unsigned or partial chains as failure; with serve, same as --attestation strict
  --unsigned           terminal review, set, confirm and purge only: intentionally save without a signature and record that in the receipt (never web/Studio/MCP)
  --allow-env-passphrase  Allow the deprecated SHARED_MEMORY_KEY_PASSPHRASE for this command (warns on stderr)
  --no-open            Print the local review or Studio URL without opening a browser
  --session-idle-minutes <n>  ui / review --web: lock the in-memory file signer after n minutes without an actual signature (1..60, default 10; absolute limit 60)
`;

if (parseError) {
  console.error(parseError.message + '\n\n' + shortUsageText());
  process.exit(1);
}
const { values, positionals } = parsed;
const [command, ...rest] = positionals;
const demo = Boolean(values.demo);
if (demo && (command !== 'ui' || rest.length || Object.keys(values).some(key => !['demo', 'no-open', 'help'].includes(key)))) {
  console.error('--demo is only accepted by ui with no database, keystore or other overrides (optional --no-open).');
  process.exit(2);
}
const databasePath = demo ? null : values.db ?? defaultDatabasePath();
const explicitCollections = values.collection ? parseCollections(values.collection) : null;
const collections = explicitCollections ?? [DEFAULT_COLLECTION];
const collection = collections[0];
const ollamaModel = demo ? null : values.ollama ?? process.env.SHARED_MEMORY_OLLAMA_MODEL ?? null;
const ollamaHost = demo ? undefined : values['ollama-host'] ?? process.env.SHARED_MEMORY_OLLAMA_HOST;
const allowRemoteOllama = Boolean(values['allow-remote-ollama']);
const keysDir = demo ? null : values['keys-dir'] ?? process.env.SHARED_MEMORY_KEYS_DIR ?? defaultKeysDir();
let sessionIdleMinutes = 10;
if (values['session-idle-minutes'] !== undefined) {
  if (!/^\d{1,2}$/.test(values['session-idle-minutes']) || Number(values['session-idle-minutes']) < 1 || Number(values['session-idle-minutes']) > 60) {
    console.error('--session-idle-minutes must be an integer from 1 to 60.');
    process.exit(2);
  }
  sessionIdleMinutes = Number(values['session-idle-minutes']);
}
let attestationMode, attestationSource;
if (demo) { attestationMode = 'off'; attestationSource = '--demo'; }
else if (values.strict && command === 'serve') { attestationMode = 'strict'; attestationSource = '--strict'; }
else if (values.attestation !== undefined) { attestationMode = values.attestation; attestationSource = '--attestation'; }
else if (process.env.SHARED_MEMORY_ATTESTATION !== undefined) { attestationMode = process.env.SHARED_MEMORY_ATTESTATION; attestationSource = 'SHARED_MEMORY_ATTESTATION'; }
else { attestationMode = undefined; attestationSource = 'default'; }
if (attestationMode !== undefined && !['off', 'advisory', 'strict'].includes(attestationMode)) { console.error('--attestation is off, advisory or strict.'); process.exit(2); }
if (values.unsigned && (values.web || !['review', 'set', 'confirm', 'purge'].includes(command))) {
  console.error('--unsigned is only accepted by terminal review, set, confirm and purge');
  process.exit(2);
}
if (values['in-chat'] !== undefined && (command !== 'review' || rest.length || !['on', 'off'].includes(values['in-chat']) || values.all || values.web || values.unsigned)) {
  console.error('Usage: shared-memory review --in-chat on|off (not combined with --all, --web or --unsigned)');
  process.exit(2);
}
if (values['delete-files'] && !(command === 'embeddings' && rest[0] === 'off')) {
  console.error('--delete-files is only accepted by embeddings off');
  process.exit(2);
}
if (values['no-anchors'] && command !== 'serve') {
  console.error('--no-anchors is only accepted by serve');
  process.exit(2);
}
/** M09: read a secret from a terminal without echoing it (no plaintext in scrollback or logs). */
function promptHidden(question, rl = null) {
  // Ctrl+C at the prompt also closes `rl`, and from Node 24 pause() and resume() throw on a closed interface.
  if (rl && !rl.closed) rl.pause();
  return new Promise(resolve => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let value = '', escape = false;
    const finish = cancelled => {
      stdin.removeListener('data', onData);
      try { stdin.setRawMode(!!wasRaw); } catch { /* terminal closed */ }
      if (rl && !rl.closed) rl.resume(); else stdin.pause();
      process.stdout.write('\n');
      resolve(cancelled ? null : value);
    };
    const onData = chunk => {
      for (const ch of String(chunk)) {
        if (escape) { escape = false; continue; }
        if (ch === '\u001b') { escape = true; continue; }
        if (ch === '\r' || ch === '\n') return finish(false);
        if (ch === '\u0003') return finish(true);
        if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue; }
        if (ch >= ' ') value += ch;
      }
    };
    // Enter raw/no-echo mode before printing the prompt so input cannot race the terminal mode.
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
    process.stdout.write(question);
  });
}

/**
 * D5(a) + D6 approval signer. When a local signing key is configured, a usable signer is mandatory: locked,
 * revoked, missing or failed keys fail before any mutation. Only the explicit CLI --unsigned bypasses signing,
 * and that is recorded in the receipt actor. SHARED_MEMORY_KEY_PASSPHRASE is deprecated: ignored (with a
 * stderr warning) unless --allow-env-passphrase is given. No key configured => null (legacy unsigned approvals).
 */
function allowedEnvPassphrase() {
  if (typeof ENV_KEY_PASSPHRASE !== 'string' || ENV_KEY_PASSPHRASE.length === 0) return undefined;
  if (values['allow-env-passphrase']) {
    console.error('Warning: SHARED_MEMORY_KEY_PASSPHRASE is deprecated and insecure; accepted for this command because --allow-env-passphrase was given.');
    return ENV_KEY_PASSPHRASE;
  }
  console.error('SHARED_MEMORY_KEY_PASSPHRASE is ignored without --allow-env-passphrase; use the interactive prompt instead.');
  return undefined;
}

async function approvalSigner(rl, db) {
  if (values.unsigned) {
    console.error('Approval is intentionally unsigned (--unsigned): the receipt records that no signature was added.');
    return null;
  }
  if (!keysMod.localSigningConfigured(keysDir)) return null;
  const passphrase = allowedEnvPassphrase();
  const load = value => keysMod.resolveSigner(db, { keysDir, owner: LOCAL_OWNER, passphrase: value, allowUnsigned: false });
  try { return await load(passphrase); }
  catch (error) {
    if (error?.code === 'PASSPHRASE_REQUIRED' && process.stdin.isTTY) {
      const entered = await promptHidden('Key passphrase > ', rl);
      if (!entered) {
        const cancelled = new Error('PASSPHRASE_REQUIRED');
        cancelled.code = 'PASSPHRASE_REQUIRED';
        throw cancelled;
      }
      return load(entered);
    }
    throw error;
  }
}

/**
 * D9: unlock a session signer for ui / review --web in the terminal. The signer stays in memory for this process
 * only. If there is no TTY or the prompt is cancelled/unlocks fail, the UI starts in read-only-safe mode with an
 * honest notice; writes still fail closed and are never saved unsigned.
 */
async function sessionSigner(rl, db) {
  if (!keysMod.localSigningConfigured(keysDir)) return { signer: null, configured: false, status: 'none' };
  const passphrase = allowedEnvPassphrase();
  const result = await keysMod.resolveSessionSigner(db, {
    keysDir, owner: LOCAL_OWNER, passphrase,
    inactivityMs: sessionIdleMinutes * 60 * 1000,
    promptPassphrase: async () => {
      if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
      return promptHidden('Key passphrase > ', rl);
    }
  });
  if (result.status === 'locked') console.error(`Signing is locked (${result.code}): this session can read, but changes are refused; nothing is saved unsigned.`);
  return result;
}
const sessionNoticeFor = result => result.status === 'locked'
  ? `Signing is locked (${sanitize(result.code ?? 'SIGNER_FAILED')}): this session can read but not change memory. Restart from a terminal and enter the key passphrase, or approve in the terminal. Nothing is saved unsigned.`
  : null;
const nothingSavedText = col => `Nothing is saved yet. Within 7 days, run this yourself to approve or reject them (assistants must not run it):\n${reviewCommand({ database: databasePath, keysDir, collection: col })}`;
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

async function rejectWithReason(rl, db, proposal, active) {
  let reason;
  let onClose;
  try {
    reason = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      // In Node readline/promises, closing the interface may reject the pending question or leave it unsettled.
      onClose = () => done(resolve, null);
      if (rl.closed) return onClose();
      rl.once('close', onClose);
      rl.question('Reason for the assistants (optional, Enter to skip) > ')
        .then(value => done(resolve, value), error => done(reject, error));
    });
  } catch {
    reason = null;
  } finally {
    if (onClose) rl.removeListener('close', onClose);
  }
  if (reason === null) {
    console.log('\nInterrupted. Proposal left waiting.');
    return true;
  }
  try { console.log(await reject(db, proposal, active, { reason })); }
  catch (error) {
    if (error?.code === 'INVALID_REASON') {
      console.log(`Reason not valid (max ${MAX_REASON} characters). Proposal left waiting.`);
      return false;
    }
    throw error;
  }
  return false;
}

const IN_CHAT_EXPLANATION = `In-chat review: when an assistant proposes a short fact, your MCP client may show a dialog where
you approve or reject it, without opening a terminal. It applies to this database, for every collection.

Limits:
- Any program running as you, including an assistant with shell access, can also start this server and
  answer its own dialog, so while this is on, short facts can be saved without you.
- The client draws the dialog. A client, or a hook configured in it (Claude Code has an Elicitation
  hook), can answer without a person. An approval in chat records that the client reported a choice,
  not proof that you read the text. For stronger evidence set up signing keys, which turn this off.
- In a window narrower than about 76 columns the client may hide part of the message.
- Only short, plain facts get a dialog. Everything else is reviewed as before.
`;

async function inChatSetting(db, on) {
  const { setInChat, signingAbsent } = await import('../local/in-chat.mjs');
  const refused = () => {
    if (signingAbsent(db, keysDir, resolveLocalAttestationMode(db, attestationMode))) return false;
    console.error('In-chat review stays off: signing is configured for this database or keys directory (or that could not be ruled out). Review with "shared-memory review".');
    process.exitCode = 1;
    return true;
  };
  if (on) {
    if (refused()) return;
    console.log(IN_CHAT_EXPLANATION);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer;
    try { answer = await ask(rl, 'Switch it on? Type yes > '); } finally { rl.close(); }
    if (answer !== 'yes') { console.log('In-chat review not changed.'); return; }
    // Keys may have appeared while the question was open.
    if (refused()) return;
  }
  await setInChat(db, on);
  console.log(on ? 'In-chat review is on. Switch it off with: shared-memory review --in-chat off' : 'In-chat review is off.');
}

async function review() {
  requireTerminal('Review');
  const db = await openLocalDb(databasePath);
  if (values['in-chat'] !== undefined) {
    try { await inChatSetting(db, values['in-chat'] === 'on'); } finally { db.close(); }
    return;
  }
  if (values.web) {
    try {
      const session = await sessionSigner(null, db);
      const { startLocalWebReview } = await import('../local/web-review.mjs');
      try {
        await startLocalWebReview(db, { collections: explicitCollections ?? await discoverCollections(db), openBrowser: !values['no-open'], keysDir,
          signer: session.signer ?? undefined, session: session.session ?? undefined, sessionNotice: sessionNoticeFor(session) });
      } finally { session.session?.dispose?.(); }
    } finally { db.close(); }
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const active = owner(explicitCollections ?? await discoverCollections(db));
    const signer = await approvalSigner(rl, db);
    const approval = { signer, unsigned: Boolean(values.unsigned), keysDir };
    const pending = await listPending(db, active);
    if (!pending.length) { console.log('Nothing to review.'); return; }
    console.log(`${pending.length} proposal(s) waiting.\n`);
    if (values.all) {
      // Everything is printed in full first; only what was printed can be approved.
      pending.forEach((proposal, i) => { console.log(`--- ${i + 1}/${pending.length} ---`); console.log(describe(proposal), '\n'); });
      const ready = pending.filter(p => !p.problem);
      if (!ready.length) { console.log('None of them can be applied.'); return; }
      if (await ask(rl, `Approve and save the ${ready.length} shown above? Type yes > `) === 'yes') console.log(report(await approveShown(db, ready, active, approval)));
      else console.log('Nothing approved.');
      return;
    }
    let n = 0;
    for (const proposal of pending) {
      n++;
      console.log(`--- ${n}/${pending.length} ---`);
      console.log(describe(proposal), '\n');
      if (proposal.problem) { if (await ask(rl, '[r]eject, [s]kip, [q]uit > ') === 'r' && await rejectWithReason(rl, db, proposal, active)) break; continue; }
      const canEdit = proposal.command.operation === 'put';
      const answer = await ask(rl, canEdit ? '[a]pprove and save, [e]dit, [r]eject, [s]kip, [q]uit > ' : '[a]pprove and save, [r]eject, [s]kip, [q]uit > ');
      if (answer === 'q') break;
      if (answer === 'a') console.log(await approve(db, proposal, active, approval));
      else if (answer === 'e' && canEdit) {
        const fromEditor = await editWithEditor(proposal.command.content);
        const edited = fromEditor !== null ? fromEditor : (await rl.question('New text (empty cancels) > ')).trim();
        if (!edited) console.log('Edit cancelled.');
        else {
          console.log('\n  | ' + sanitize(edited).replace(/\n/g, '\n  | '));
          if (await ask(rl, 'Save this edited fact? [y]es, [n]o > ') === 'y') console.log(await reviseAndApprove(db, proposal, edited, active, approval));
          else console.log('Edit cancelled.');
        }
      } else if (answer === 'r' && await rejectWithReason(rl, db, proposal, active)) break;
      console.log();
    }
  } finally { rl.close(); db.close(); }
}

/** EXPERIMENTAL: what would an assistant answer differently if this proposal were approved? Writes nothing. */
async function previewCommand(id) {
  const { DEFAULT_PREVIEW_MODEL, MODEL_NAME, isStale, planPreview, runPreview } = await import('../local/preview-service.mjs');
  const { claudeCliProvider } = await import('../local/preview.mjs');
  const { messageFor } = await import('../local/studio/errors.mjs');
  const model = values.model ?? DEFAULT_PREVIEW_MODEL;
  if (!MODEL_NAME.test(model)) { console.error('--model needs a model name.'); process.exitCode = 2; return; }
  const say = values.json ? console.error : console.log;
  const db = await openLocalDb(databasePath);
  try {
    if (attestationMode === 'strict') throw Object.assign(new Error(), { code: 'PREVIEW_STRICT' });
    const principal = owner(explicitCollections ?? await discoverCollections(db));
    const pending = await listPending(db, principal);
    const proposal = pending.find(p => p.id === id);
    if (!proposal) {
      console.error(id ? 'No pending proposal has that ID.' : 'Usage: shared-memory preview <proposal-id> [--model <model>] [--yes] [--json]');
      for (const p of pending) console.error(`  ${p.id}  ${p.command.operation} ${sanitize(p.command.fact_id)} (collection ${sanitize(p.collection)})`);
      process.exitCode = id ? 1 : 2;
      return;
    }
    const request = { collection: proposal.collection, proposal_id: proposal.id, expected_digest: proposal.digest };
    const plan = await planPreview(db, principal, request);
    say(`${describe(proposal)}

Preview (experimental). This sends to the model ${model}, through the "claude" command on this computer:
  - the text of ${plan.facts_sent} approved note(s) from the collection ${sanitize(plan.collection)}${plan.truncated ? ` (of ${plan.facts_total}: the newest first)` : ''}
  - the proposal above, which is also used to write a few questions about it
It goes to the provider that command is signed in to and uses your account.
Model calls: normally ${plan.calls}, at most ${plan.max_calls}. It takes a minute or more. Nothing is approved or saved.`);
    if (plan.generic_questions) say('There are no approved notes yet, so a small fixed list of generic questions is used, plus questions written for this note.');
    if (plan.assumes_in_force) say('This note is not valid yet. The preview assumes it is already in force.');
    if (!values.yes) {
      const output = values.json ? process.stderr : process.stdout;
      if (!process.stdin.isTTY || !output.isTTY) { console.error('Nothing was sent. Without a terminal, add --yes to confirm.'); process.exitCode = 2; return; }
      const rl = createInterface({ input: process.stdin, output });
      try { if (await ask(rl, 'Send it? Type yes > ') !== 'yes') { say('Cancelled. Nothing was sent.'); return; } }
      finally { rl.close(); }
    }
    // Read again: the memory may have changed while the question was waiting.
    const confirmed = await planPreview(db, principal, { ...request, expected_state: plan.state_hash });
    const result = await runPreview(confirmed, { provider: claudeCliProvider({ model, maxCalls: confirmed.max_calls }) });
    if (await isStale(result, db, principal)) throw Object.assign(new Error(), { code: 'MEMORY_CHANGED' });
    if (!result.note_questions) console.error('Warning: no question could be written for this note. A change on its topic is likely to be missed.');
    if (values.json) { console.log(JSON.stringify(result, null, 2)); return; }
    console.log(result.changes.length
      ? `\nChanges in ${result.changes.length} of ${result.questions} questions`
      : `\nNo change seen in ${result.questions} questions. This does not mean the note is safe.`);
    for (const c of result.changes) {
      console.log(`\n${sanitize(c.question)}${c.for_note ? ' (written for this note)' : ''}\n  ${sanitize(c.summary)}\n  before (one of ${result.runs}): ${sanitize(c.before)}\n  after (one of ${result.runs}):  ${sanitize(c.after)}`);
    }
    console.log(`\nQuestions asked (${result.questions}, ${result.note_questions} written for this note, marked *):`);
    for (const q of result.asked) console.log(`  ${q.for_note ? '*' : ' '} ${sanitize(q.question)}`);
    console.log('\nGenerated by a model. It can miss changes or report false ones.');
  } catch (error) {
    if (!error?.code) throw error;
    console.error(`${error.code}: ${messageFor(error.code)}`);
    process.exitCode = 1;
  } finally { db.close(); }
}

async function ui() {
  requireTerminal('Memory Studio');
  if (values['preview-model'] !== undefined) {
    const { MODEL_NAME } = await import('../local/preview-service.mjs');
    if (!values.preview || !MODEL_NAME.test(values['preview-model'])) { console.error('--preview-model needs --preview and a model name.'); process.exit(2); }
  }
  if (ollamaModel) {
    try { const { validateOllamaHost } = await import('../local/ollama.mjs'); validateOllamaHost(ollamaHost, { allowRemote: allowRemoteOllama }); }
    catch (error) { console.error(error.message); process.exit(2); }
  }
  const demoDir = demo ? await mkdtemp(join(tmpdir(), 'shared-memory-demo-')) : null;
  try {
    const uiPath = demo ? join(demoDir, 'memory.db') : databasePath;
    const uiKeysDir = demo ? join(demoDir, 'keys') : keysDir;
    if (demo) await mkdir(uiKeysDir, { mode: 0o700 });
    const db = await openLocalDb(uiPath);
    try {
      const session = demo ? { status: 'none' } : await sessionSigner(null, db);
      const { startStudioServer } = await import('../local/studio-server.mjs');
      const selected = demo ? [DEFAULT_COLLECTION] : explicitCollections;
      const found = selected ?? await discoverCollections(db);
      try {
        const server = await startStudioServer(db, { demo, dbPath: uiPath, collections: found, explicitCollections: selected, ollamaModel, ollamaHost, allowRemoteOllama, openBrowser: !demo && !values['no-open'], keysDir: uiKeysDir,
          attestationMode, signer: session.signer ?? undefined, session: session.session ?? undefined, sessionNotice: sessionNoticeFor(session),
          preview: values.preview ? { model: values['preview-model'] } : undefined });
        await server.done;
      } finally { session.session?.dispose?.(); }
    } finally { db.close(); }
  } finally { if (demoDir) await rm(demoDir, { recursive: true, force: true }); }
}

async function setDirect(id, parts) {
  let content = parts.join(' ').trim();
  let links;
  if (values.links !== undefined) {
    try { links = JSON.parse(values.links); }
    catch { console.error('--links must be a JSON array of {target_id, type}.'); process.exit(2); }
  }
  let expiresArg;
  if (values.expires !== undefined) {
    const raw = values.expires.trim();
    expiresArg = raw.toLowerCase() === 'never' ? null : raw;
  }
  if (!id || (!content && links === undefined)) { console.error('Usage: shared-memory set <fact-id> <text...> [--links <json>] [--expires <date|never>]'); process.exit(2); }
  requireTerminal('Set');
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const active = owner([col]);
    let previousExpiresAt = null;
    const head = await db.prepare(`SELECT f.version,f.deleted,v.payload_json FROM memory_facts f
      LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
      WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(active.owner_id, col, id).first();
    if (head && !head.deleted && head.payload_json) {
      const existing = JSON.parse(head.payload_json);
      if (typeof existing.expires_at === 'string') previousExpiresAt = existing.expires_at;
    }
    let source = values.source;
    if (!content) {
      // Owner convenience for resolving links without retyping the fact: start from the current version.
      const current = await getFact(db, active, { collection: col, id });
      content = current.content;
      source ??= current.source;
    }
    const signer = await approvalSigner(null, db);
    try {
      const saved = await setFactDirect(db, {
        collection: col,
        fact_id: id,
        content,
        source: source ?? 'owner terminal',
        ...(expiresArg !== undefined && { expires_at: expiresArg }),
        ...(links !== undefined && { links })
      }, active, { signer, unsigned: Boolean(values.unsigned), keysDir });
      console.log(`saved ${sanitize(saved.id)} (v${saved.version}, collection ${sanitize(saved.collection)})`);
      if (saved.expires_at) console.log(`expires ${saved.expires_at.slice(0, 10)}`);
      else if (expiresArg === undefined && previousExpiresAt) console.log(`the previous expiry (${previousExpiresAt.slice(0, 10)}) was not kept: it is already past`);
    } catch (error) {
      if (error instanceof MemoryError && (error.code === 'INVALID_TIME' || error.code === 'INVALID_VALIDITY')) {
        console.error(`${error.code}: ${HINTS[error.code]}`);
        process.exitCode = 1;
        return;
      }
      throw error;
    }
  } finally { db.close(); }
}

function askOrCancel(rl, question) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      rl.removeListener('close', onCancel);
      rl.removeListener('SIGINT', onCancel);
      resolve(value);
    };
    const onCancel = () => done(null);
    if (rl.closed) return onCancel();
    rl.once('close', onCancel);
    rl.once('SIGINT', onCancel);
    rl.question(question).then(answer => done(answer.trim().toLowerCase()), () => done(null));
  });
}

async function confirmDirect(id, extra = []) {
  if (!id || extra.length) { console.error('Usage: shared-memory confirm <fact-id> [--collection <name>]'); process.exit(2); }
  requireTerminal('Confirm');
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  const notCurrentMessage = () => `NOT_CURRENT: ${sanitize(id)} is expired or not yet valid and cannot be confirmed. Use "shared-memory set ${sanitize(id)} <text> --expires <date>" to save a current version.`;
  let rl = null;
  try {
    const active = owner([col]);
    identifier(id);
    const head = await db.prepare(`SELECT f.version,f.deleted,v.payload_json FROM memory_facts f
      LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
      WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(active.owner_id, col, id).first();
    if (!head || !head.payload_json) throw new MemoryError('NOT_FOUND');
    if (head.deleted) throw new MemoryError('DELETED_ID');
    if (!isCurrent(head)) {
      console.error(notCurrentMessage());
      process.exitCode = 1;
      return;
    }
    const current = JSON.parse(head.payload_json);
    const lastConfirmed = typeof current.observed_at === 'string' ? current.observed_at.slice(0, 10) : 'unknown';
    const expiry = typeof current.expires_at === 'string' ? current.expires_at.slice(0, 10) : 'none';
    console.log(`${sanitize(id)} (v${head.version}, collection ${sanitize(col)})`);
    console.log(`source: ${sanitize(current.source)}`);
    console.log(`last confirmed: ${sanitize(lastConfirmed)}`);
    console.log(`expires: ${sanitize(expiry)}`);
    console.log('');
    for (const line of sanitize(current.content).split('\n')) console.log('  | ' + line);
    console.log('');
    rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await askOrCancel(rl, 'Still true? [y]es, [n]o > ');
    if (answer === null) { console.log('\nCancelled. Nothing saved.'); return; }
    if (answer !== 'y') { console.log('Nothing saved.'); return; }
    const todayUtc = new Date().toISOString().slice(0, 10);
    const parsedObserved = current.observed_at ? Date.parse(current.observed_at) : NaN;
    const alreadyToday = Number.isFinite(parsedObserved) && new Date(parsedObserved).toISOString().slice(0, 10) === todayUtc;
    const signer = alreadyToday ? null : await approvalSigner(rl, db);
    try {
      const saved = await confirmFactDirect(db, {
        collection: col,
        fact_id: id,
        expected_version: head.version
      }, active, { signer, unsigned: Boolean(values.unsigned), keysDir });
      if (saved.unchanged) console.log('already confirmed today, nothing saved');
      else console.log(`confirmed ${sanitize(saved.id)} (v${saved.version}, collection ${sanitize(saved.collection)})`);
    } catch (error) {
      if (error instanceof MemoryError && error.code === 'NOT_CURRENT') {
        console.error(notCurrentMessage());
        process.exitCode = 1;
        return;
      }
      throw error;
    }
  } finally { rl?.close(); db.close(); }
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
    let mode = semanticMode(db, { ollamaModel });
    if (mode === 'unavailable') console.error(MODEL_MISSING);
    // An ID found in one collection must not start the built-in model just because another does not have it.
    if (mode === 'builtin' && await hasFact(db, active, cols, query)) mode = 'off';
    const semantic = mode === 'ollama' || mode === 'builtin';
    const embedding = mode === 'ollama'
      ? ollamaEmbeddingProvider({ model: ollamaModel, host: ollamaHost, allowRemote: allowRemoteOllama, refreshBeforeEmbed: true })
      : mode === 'builtin' ? sharedProvider()
      : { fingerprint: null, embed: async () => { throw new Error('no embeddings in local mode'); } };
    const vectors = semantic ? sqliteVectorStore(db, { embedding }) : undefined;
    const hits = [], partialHits = [];
    let degraded = false;
    for (const col of cols) {
      const res = await searchFacts(db, active, { collection: col, query, mode: semantic ? 'hybrid' : 'lexical', limit: 10 }, {
        defaultSearchMode: semantic ? 'hybrid' : 'lexical',
        minSimilarity: semantic ? 0.35 : 0,
        semanticCollections: semantic ? cols : undefined,
        lexicalIndex: false,
        embedding,
        vectors,
        partialFallback: true
      });
      if (res.degraded) degraded = true;
      res.candidates.forEach((fact, rank) => {
        (res.match === 'partial' ? partialHits : hits).push({ fact, rank, exact: fact.retrieval.channels.includes('exact_id') });
      });
    }
    if (degraded) console.error('Semantic search unavailable for one or more collections. Using BM25 for those collections.');
    const multi = cols.length > 1;
    // Partial matches are shown only when no collection has a real one.
    if (!hits.length && partialHits.length) {
      hits.push(...partialHits);
      console.log('Partial matches: these matched only some words and may be unrelated.\n');
    }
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
    if (!shown) console.log('No matching facts. Retry with one or two keywords, or list everything with the "facts" command.');
  } finally { db.close(); }
}

const MODEL_MISSING = 'The built-in model is on, but its files are missing or invalid: search uses words. Run "shared-memory embeddings on".';

async function hasFact(db, principal, cols, id) {
  for (const collection of cols) {
    try { await getFact(db, principal, { collection, id }); return true; }
    catch (error) { if (!(error instanceof MemoryError)) throw error; }
  }
  return false;
}

async function embeddings(args) {
  if (args.length !== 1 || !['on', 'off', 'status'].includes(args[0])) {
    console.error('Usage: shared-memory embeddings on [--yes] | off [--delete-files] | status');
    process.exit(2);
  }
  const { embeddingsCommand } = await import('../local/embeddings/command.mjs');
  const tty = process.stdin.isTTY && process.stdout.isTTY;
  let open = false;
  const progress = text => {
    if (process.stderr.isTTY) process.stderr.write(text === null ? (open ? '\n' : '') : `\r\x1b[K${text}`);
    else if (text !== null) console.error(text);
    open = text !== null;
  };
  const confirm = async question => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return ['y', 'yes'].includes(await askOrCancel(rl, question)); }
    finally { rl.close(); }
  };
  process.exitCode = await embeddingsCommand(args[0], { databasePath, collections: explicitCollections, yes: Boolean(values.yes), deleteFiles: Boolean(values['delete-files']),
    ollamaModel, progress, confirm: tty ? confirm : null, out: text => console.log(text), err: text => console.error(text) });
}

async function reindex() {
  const db = await openLocalDb(databasePath);
  try {
    const mode = semanticMode(db, { ollamaModel });
    if (mode === 'unavailable') { console.error(MODEL_MISSING); process.exitCode = 1; return; }
    if (mode === 'off') { console.error('Usage: shared-memory reindex --ollama <model> (or switch on the built-in model first: shared-memory embeddings on)'); process.exitCode = 2; return; }
    const embedding = mode === 'ollama'
      ? ollamaEmbeddingProvider({ model: ollamaModel, host: ollamaHost, allowRemote: allowRemoteOllama })
      : sharedProvider();
    const cols = explicitCollections ?? await discoverCollections(db);
    const vectors = sqliteVectorStore(db);
    let indexed = 0;
    const incomplete = [];
    for (const col of cols) {
      const res = await syncLocalEmbeddings(db, { embedding, vectors, collections: [col], force: true });
      indexed += res.indexed;
      if (res.status !== 'ok') incomplete.push(`${sanitize(col)} (${res.error_code ?? 'RETRY_PENDING'})`);
      if (res.unavailable) break;
    }
    if (incomplete.length) {
      console.error(`Indexing incomplete in ${incomplete.join(', ')}. Indexed ${indexed} fact(s); search keeps using those.`);
      process.exitCode = 1;
      return;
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
    const reports = await runDoctor(db, owner(cols), cols, { ...options, attestationMode });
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
      if (result.proposed.length) console.log(nothingSavedText(col));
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
  if (values.hook !== undefined && !['antigravity', 'codex'].includes(values.hook)) {
    console.error(`Unknown --hook value "${values.hook}". Supported: antigravity, codex.`);
    process.exit(2);
  }
  if (!values.topic && values.topic !== undefined) { console.error('--topic needs text.'); process.exit(2); }
  let budget;
  try { budget = parseBudget(values.budget) ?? undefined; } catch { console.error('--budget is an integer from 200 to 32000 (estimated tokens).'); process.exit(2); }
  // Without a topic (the session-start hook) a missing database is just an empty memory: create nothing.
  const db = await openLocalDb(!values.topic && !existsSync(databasePath) ? ':memory:' : databasePath);
  try {
    let cols = explicitCollections ?? await discoverCollections(db);
    if (!values.topic && !cols.length) cols = [DEFAULT_COLLECTION];
    if (cols.length > 1) { console.error('Choose a single collection with --collection <name>.'); process.exit(2); }
    const out = await runContext(db, owner(cols), cols[0], { topic: values.topic ?? '', budget, workspaceDir: values.workspace, ollamaModel: ollamaModel ?? undefined, ollamaHost, allowRemoteOllama });
    // Like the reminder below, outside the --budget estimate.
    let text = values.topic ? out.text : `${sessionRuleText(sanitize(cols[0]))}\n\n${out.text}`;
    const pending = await db.prepare(`SELECT COUNT(*) AS n, MIN(expires_at_ms) AS oldest
      FROM memory_proposals WHERE owner_id=? AND collection_id=? AND status='pending' AND expires_at_ms>?`)
      .bind(LOCAL_OWNER, cols[0], Date.now()).first();
    if (pending?.n > 0) {
      const oldest = new Date(pending.oldest).toISOString().slice(0, 10);
      const cmd = reviewCommand({ database: databasePath, keysDir, collection: cols });
      text += `\n\nPending review: ${pending.n} proposal(s) waiting in "${sanitize(cols[0])}" (oldest expires ${oldest}). Remind the owner to review them:\n${cmd}\n${OWNER_ONLY_RULE}`;
    }
    if (values.hook === 'antigravity') console.log(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }));
    else if (values.hook === 'codex') console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
    else console.log(text);
    if (out.stats) console.error(`~${out.stats.estimated_tokens} of ${out.stats.budget} estimated tokens (characters/4); included ${out.stats.included.length} of ${out.stats.candidates}, omitted ${out.stats.omitted_for_budget.length}, repeated ${out.stats.deduplicated.length}.`);
  } finally { db.close(); }
}

/**
 * For an ID with no saved fact. Every proposal not yet written holds its text, so expired and approved ones go too.
 * No rejection is recorded. Returns false when there was nothing to erase.
 */
async function eraseNeverSaved(db, principal, collection, id) {
  const rows = (await db.prepare("SELECT id FROM memory_proposals WHERE owner_id=? AND collection_id=? AND fact_id=? AND status!='consumed'")
    .bind(principal.owner_id, collection, id).all()).results ?? [];
  let erased = 0;
  for (const row of rows) {
    // One decided by another process meanwhile is already gone: carry on with the others.
    try { await discardProposal(db, principal, { collection, proposal_id: row.id }); erased++; }
    catch (error) { if (error?.code !== 'PROPOSAL_UNAVAILABLE') throw error; }
  }
  const outcomes = await purgeOutcomesForFact(db, { owner_id: principal.owner_id, collection_id: collection, fact_id: id });
  if (await db.prepare('SELECT 1 AS ok FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?').bind(principal.owner_id, collection, id).first()) {
    console.error(`"${sanitize(id)}" was saved while purge was running, so it is NOT erased (waiting proposals erased: ${erased}). Run purge again to erase the saved fact.`);
    process.exitCode = 1;
    return true;
  }
  if (!erased && !outcomes.deleted) return false;
  console.log(JSON.stringify(erased
    ? { status: 'waiting_proposals_erased', collection, id, count: erased, rejection_record_erased: outcomes.deleted }
    : { status: 'rejection_record_erased', collection, id }));
  return true;
}

async function purge(id) {
  if (!id) { console.error('Usage: shared-memory purge <fact-id>'); process.exit(2); }
  requireTerminal('Purge');
  const col = singleCollection();
  const db = await openLocalDb(databasePath), rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await ask(rl, `Erase "${sanitize(id)}" for good, with any saved versions, waiting proposals and rejection records? Type the fact ID to confirm > `);
    if (answer !== id.toLowerCase()) { console.log('Cancelled.'); return; }
    const principal = owner([col]);
    const factExists = !!(await db.prepare('SELECT 1 AS ok FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?')
      .bind(principal.owner_id, col, id).first());
    if (!factExists) {
      identifier(id);
      if (await eraseNeverSaved(db, principal, col, id)) return;
      throw new MemoryError('NOT_FOUND');
    }
    const alreadyAttested = !!(await db.prepare('SELECT 1 AS ok FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?')
      .bind(principal.owner_id, col, id).first().catch(() => null));
    // D5(a): resolve the required signer before the irreversible purge; locked/revoked/failed keys write nothing.
    const signer = alreadyAttested ? null : await approvalSigner(rl, db);
    const activePrincipal = values.unsigned && !signer ? { ...principal, subject: `${principal.subject}:unsigned` } : principal;
    let res;
    try {
      res = await purgeFact(db, activePrincipal, { collection: col, fact_id: id });
    } catch (error) {
      if (error?.code === 'NOT_FOUND' && await eraseNeverSaved(db, principal, col, id)) return;
      throw error;
    }
    await db.prepare('DELETE FROM local_memory_vectors WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(principal.owner_id, col, id).run();
    try { await purgeUsageForFact(db, { owner_id: principal.owner_id, collection_id: col, fact_id: id }); } catch { /* best effort */ }
    try { await purgeOutcomesForFact(db, { owner_id: principal.owner_id, collection_id: col, fact_id: id }); } catch { /* best effort */ }
    if (!alreadyAttested && signer) {
      try {
        await attachPurgeAttestation(db, { owner_id: principal.owner_id, collection_id: col, fact_id: id, key_id: signer.key_id, signer: signer.sign });
      } catch (error) {
        if (error?.code !== 'ALREADY_ATTESTED') {
          await recordSigningFailure(db, { owner_id: principal.owner_id, collection_id: col, kind: 'purge', reference: id, reason_code: error?.code ?? 'SIGNING_FAILED' });
          console.error(`${error?.code ?? 'SIGNING_FAILED'}: purge saved, but its signature failed; the purge event is unsigned and the fact is erased. Re-running the purge signs the existing event.`);
          process.exitCode = 1;
        }
      }
    }
    console.log(JSON.stringify(res));
  } finally { rl.close(); db.close(); }
}

function parseSignNowVersion(raw) {
  if (!/^\d{1,10}$/.test(String(raw ?? ''))) { console.error('--version must be a positive integer.'); process.exit(2); }
  const version = Number(raw);
  if (!Number.isSafeInteger(version) || version < 1 || version > 1000000001) { console.error('--version must be a positive integer.'); process.exit(2); }
  return version;
}

function signNowSelector(rest) {
  const usage = 'Usage: shared-memory sign-now (<request-id> | --request-id <id> | --proposal <proposal-id> | --fact <fact-id> --version <n>) [--collection <name>]';
  const hasRequest = values['request-id'] !== undefined;
  const hasProposal = values.proposal !== undefined || values['proposal-id'] !== undefined;
  if (values.proposal !== undefined && values['proposal-id'] !== undefined && values.proposal !== values['proposal-id']) { console.error(usage); process.exit(2); }
  const proposal = values.proposal ?? values['proposal-id'];
  const hasFact = values.fact !== undefined;
  const hasVersion = values.version !== undefined;
  if (hasRequest) {
    if (hasProposal || hasFact || hasVersion || rest.length) { console.error(usage); process.exit(2); }
    if (!values['request-id']) { console.error(usage); process.exit(2); }
    return { request_id: values['request-id'] };
  }
  if (hasProposal) {
    if (hasFact || hasVersion || rest.length || !proposal) { console.error(usage); process.exit(2); }
    return { proposal_id: proposal };
  }
  if (hasFact) {
    if (hasVersion === false || rest.length || !values.fact) { console.error(usage); process.exit(2); }
    return { fact_id: values.fact, version: parseSignNowVersion(values.version) };
  }
  if (hasVersion) {
    if (rest.length !== 1 || !rest[0]) { console.error(usage); process.exit(2); }
    return { fact_id: rest[0], version: parseSignNowVersion(values.version) };
  }
  if (rest.length === 1 && rest[0]) return { target: rest[0] };
  console.error(usage);
  process.exit(2);
}

async function signNowCommand(rest) {
  if (values['allow-env-passphrase']) {
    console.error('sign-now never accepts an environment passphrase; use only the hidden interactive TTY prompt.');
    process.exit(2);
  }
  const selector = signNowSelector(rest);
  requireTerminal('Sign now');
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  let rl = null;
  try {
    const principal = owner([col]);
    const request = { collection: col, ...selector };
    const preflight = await signNowMod.buildSignNowPlan(db, principal, request);
    if (preflight.already_attested) { console.log(JSON.stringify(preflight.existing_result)); return; }
    // Unlock first with the same hidden no-echo TTY prompt as review, without an active readline interface
    // (so the passphrase can never be echoed); the visible digest confirmation then uses readline.
    const signer = await signNowMod.resolveSignNowSigner(db, { keysDir, owner: principal.owner_id,
      promptPassphrase: () => promptHidden('Key passphrase > ', null) });
    rl = createInterface({ input: process.stdin, output: process.stdout });
    // Nothing was shown yet: build the plan after the unlock await, then show it and bind confirmation to its digest.
    const plan = await signNowMod.buildSignNowPlan(db, principal, request);
    if (plan.already_attested) { console.log(JSON.stringify(plan.existing_result)); return; }
    console.log(signNowMod.formatSignNowPreview(plan, { now: Date.now() }));
    const answer = await rl.question('Type the full digest to attest this existing receipt now > ');
    signNowMod.assertSignNowConfirmation(answer, plan.digest);
    const result = await signNowMod.commitSignNow(db, { principal, selector: request, expectedSnapshot: plan.snapshot,
      expectedDigest: plan.digest, signer });
    console.log(JSON.stringify(result));
  } finally { rl?.close(); db.close(); }
}

async function keys(args) {
  const [sub, arg] = args;
  if (sub === 'anchor' || sub === 'anchor-status') {
    const write = sub === 'anchor';
    const allowed = ['db', 'keys-dir', 'owner-id', 'json', ...(write ? ['fingerprint'] : [])];
    if (args.length !== 2 || !/^k-[0-9a-f]{24}$/.test(arg) || arg.length !== 26 ||
        Object.keys(values).some(option => !allowed.includes(option)) ||
        (write && (!values.fingerprint || values.fingerprint.length !== 64 || !/^[0-9a-f]{64}$/.test(values.fingerprint)))) {
      console.error(`Usage: shared-memory keys ${sub} <key-id>${write ? ' --fingerprint <64 lowercase hex from an independent source>' : ''} [--owner-id <id>] [--db <path>] [--keys-dir <dir>] [--json]`);
      process.exitCode = 2;
      return;
    }
    if (write && (!process.stdin.isTTY || !process.stderr.isTTY)) {
      console.error('ANCHOR_TTY_REQUIRED');
      process.exitCode = 2;
      return;
    }
    const { openAnchorRuntime } = await import('../local/anchor-operator.mjs');
    const binding = await openAnchorRuntime({ dbPath: databasePath, keysDir, readOnly: !write });
    try {
      const request = { ownerId: values['owner-id'] ?? LOCAL_OWNER, keyId: arg };
      const result = write
        ? await binding.anchorKeyFromTerminal({ ...request, expectedFingerprint: values.fingerprint })
        : await binding.anchorStatus(request);
      if (values.json) console.log(JSON.stringify(result));
      else if (write) console.log(`${result.status}: ${result.key_id} (${result.confirmation})`);
      else console.log(`${result.status}: ${result.key_id}${result.revocation_mode ? ` (revocation: ${result.revocation_mode})` : ''}`);
      if (result.status === 'error' || result.status === 'key_missing') process.exitCode = 1;
    } finally { binding.db.close(); }
    return;
  }
  if (!['init', 'list', 'revoke', 'export-public', 'trust'].includes(sub)) {
    console.error('Usage: shared-memory keys <init|list|revoke|export-public|trust|anchor|anchor-status>'); process.exit(2);
  }
  if (sub === 'revoke' && !arg) { console.error('Usage: shared-memory keys revoke <key-id>'); process.exit(2); }
  if (sub === 'trust' && (!values['public-key'] || !values.fingerprint)) {
    console.error('Usage: shared-memory keys trust --public-key <file> --fingerprint <sha256> [--owner-id <id>] [--label <text>] [--json]'); process.exit(2);
  }
  const ownerId = values['owner-id'] ?? LOCAL_OWNER;
  const keyPrincipal = { owner_id: ownerId, subject: 'local-owner:keys', scopes: ['memory:read', 'memory:approve', 'memory:purge'], collections: [DEFAULT_COLLECTION] };
  let passphrase;
  if (sub === 'init' && !values['no-passphrase']) {
    requireTerminal('Creating a passphrase-protected key (or use --no-passphrase)');
    passphrase = await promptHidden('New key passphrase > ');
    const repeated = passphrase ? await promptHidden('Repeat passphrase > ') : null;
    if (!passphrase || passphrase !== repeated) { console.error('Passphrases are empty or differ.'); process.exit(2); }
  }
  const db = await openLocalDb(databasePath);
  try {
    if (sub === 'init') {
      const key = await keysMod.createLocalKey(db, { keysDir, label: values.label ?? 'local key', passphrase, principal: keyPrincipal });
      console.log(`created ${key.key_id}${key.active ? ' (active)' : ''}, ${key.encrypted ? 'passphrase-protected' : 'NOT passphrase-protected'}\nkeystore ${keysDir}`);
      console.error('Note: already running "serve" MCP clients must be restarted to pick up the new attestation verification mode.');
    } else if (sub === 'list') {
      const list = await keysMod.listLocalKeys(db, { keysDir, owner: ownerId });
      if (values.json) console.log(JSON.stringify(list, null, 2));
      else if (!list.length) console.log('No keys yet. Run "shared-memory keys init".');
      else for (const k of list) console.log(`${k.key_id}${k.active ? ' *' : ''}  ${sanitize(k.label)}  ${k.revocation_mode === 'sequence' ? 'revoked (sequence)' : k.revoked_at_ms ? 'revoked (legacy time)' : 'valid'}  private key ${k.has_local_private_key ? (k.encrypted ? 'here (encrypted)' : 'here') : 'not here'}`);
    } else if (sub === 'export-public') {
      const keyId = arg ?? keysMod.getActiveKeyId(keysDir) ?? undefined;
      const record = await keysMod.exportLocalPublicKey(db, { owner: ownerId, keyId });
      const text = JSON.stringify(record, null, 2) + '\n';
      if (values.out) {
        await writeFile(values.out, text, { mode: 0o600, flag: 'wx' });
        console.log(`wrote ${values.out}`);
      } else console.log(text.trim());
    } else if (sub === 'trust') {
      let record;
      try {
        const raw = await readFile(values['public-key'], 'utf8');
        if (raw.length > 16384) throw new Error('too large');
        record = JSON.parse(raw);
      } catch { console.error('Cannot read a valid public key file.'); process.exit(2); }
      const res = await keysMod.trustPeerPublicKey(db, { owner: ownerId, record, fingerprint: String(values.fingerprint).toLowerCase(), label: values.label });
      if (values.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`${res.already_registered ? 'already trusted' : 'trusted'} ${res.key_id} fingerprint ${res.fingerprint} owner ${sanitize(res.owner_id)}${res.revoked_at_ms ? ' (revoked)' : ''}`);
    } else {
      const res = await keysMod.revokeLocalKey(db, { keysDir, keyId: arg, principal: keyPrincipal });
      console.log(values.json ? JSON.stringify(res, null, 2) : (res.already_revoked ? `${arg} was already revoked (${res.revocation_mode})` : `revoked ${arg} (${res.revocation_mode}, ${res.thresholds?.length ?? 0} collection threshold(s))`));
    }
  } finally { db.close(); }
}

async function migrateLegacyCommand() {
  const usage = 'Usage: shared-memory migrate-legacy --in <archive.json> --trusted-key <file> --fingerprint <sha256> --owner-id <id> --collection <name> [--revocation-manifest <file> --revocation-trusted-key <file> --revocation-fingerprint <sha256> | --allow-unverified-revocations] (--preview [--json] | --target <new.sqlite> --review-digest <sha256> [--keys-dir <dir>] [--manifest <file>] [--json])';
  if (!values.in || !values['trusted-key'] || !values.fingerprint) { console.error(usage); process.exit(2); }
  if (values.approve) { console.error('--approve is not accepted: run --preview, review exact contents/provenance, then pass --review-digest <sha256>.'); process.exit(2); }
  const col = singleCollection();
  const ownerId = values['owner-id'] ?? LOCAL_OWNER;
  let archiveText, archive, trustedKey;
  try {
    archiveText = await readFile(values.in, 'utf8');
    if (archiveText.length > 32 * 1024 * 1024) throw new Error('too large');
    archive = JSON.parse(archiveText);
  } catch { console.error('Cannot read a valid legacy archive JSON file.'); process.exit(2); }
  try { trustedKey = JSON.parse(await readFile(values['trusted-key'], 'utf8')); }
  catch { console.error('Cannot read a valid trusted public key JSON file.'); process.exit(2); }
  const { previewLegacyMigration, migrateLegacyArchive } = await import('../src/memory/recovery/legacy-migration.mjs');
  const readPrincipal = { owner_id: ownerId, subject: 'offline-migration-owner', collections: [col], scopes: ['memory:read'] };
  const fingerprint = String(values.fingerprint).toLowerCase();
  const evidenceOptions = { allowUnverifiedRevocations: values['allow-unverified-revocations'] === true };
  const proofArgs = ['revocation-manifest', 'revocation-trusted-key', 'revocation-fingerprint'];
  if (proofArgs.some(k => values[k] !== undefined)) {
    if (!proofArgs.every(k => values[k])) { console.error('All revocation proof options are required.'); process.exit(2); }
    try {
      const readProof = async path => { const text = await readFile(path, 'utf8'); if (text.length > 1024 * 1024) throw new Error('too large'); return JSON.parse(text); };
      evidenceOptions.revocationManifest = await readProof(values['revocation-manifest']);
      evidenceOptions.revocationTrustedKey = await readProof(values['revocation-trusted-key']);
      evidenceOptions.revocationFingerprint = String(values['revocation-fingerprint']).toLowerCase();
    } catch { console.error('Cannot read valid revocation proof JSON files.'); process.exit(2); }
  }
  const previewOptions = { trustedKey, expectedFingerprint: fingerprint, ...evidenceOptions };
  if (values.preview) {
    const preview = await previewLegacyMigration(readPrincipal, archive, previewOptions);
    // Keep the existing preview envelope and digest unchanged; this is a display warning only.
    const revocationWarning = 'Warning: trusting the source key does not establish the provenance or authenticity of revocation metadata in the archive. Confirm that metadata independently before relying on it.';
    if (values.json) {
      console.error(revocationWarning);
      console.log(JSON.stringify(preview, null, 2));
    }
    else {
      console.log(`PREVIEW owner ${sanitize(preview.owner_id)} collection ${sanitize(preview.collection)}`);
      console.log(`source canonical_sha256 ${preview.source.canonical_sha256} archive_sha256 ${preview.source.archive_sha256}`);
      console.log(`trusted key ${preview.trusted_key.key_id} fingerprint ${preview.trusted_key.fingerprint}`);
      console.log(revocationWarning);
      console.log(`revocation evidence ${preview.revocation_evidence.status}; explicit unverified recovery ${preview.allow_unverified_revocations}; this is new content approval, never legacy authentication`);
      console.log(`provenance legacy_hash_only=${preview.source_provenance.legacy_hash_only} legacy_v2_compact=${preview.source_provenance.legacy_v2_compact} current_v2=${preview.source_provenance.current_v2} unsigned_receipts=${preview.source_provenance.unsigned_receipts}`);
      for (const e of preview.entries) console.log(`--- ${e.fact_id} v${e.version} ${e.operation} request ${e.request_id}\nprovenance ${e.old_provenance} (verified=${e.old_verified}) requires_new_owner_approval=${e.requires_new_owner_approval}\nproposal_digest ${e.proposal_digest}\ncontent:\n${e.content === null ? '(delete: no content)' : sanitize(e.content)}`);
      for (const p of preview.purged_preserved) console.log(`purged preserved (content unavailable): ${p.fact_id} v${p.last_version}`);
      console.log(`review_digest ${preview.review_digest}`);
    }
    return;
  }
  if (!values.target || !values['review-digest']) { console.error(usage); process.exit(2); }
  const targetPath = resolve(values.target);
  const manifestPath = resolve(values.manifest ?? `${values.target}.migration.json`);
  if (existsSync(targetPath)) { console.error('migrate-legacy target already exists.'); process.exit(2); }
  if (existsSync(manifestPath)) { console.error('migrate-legacy manifest already exists.'); process.exit(2); }
  // Verify the supplied review digest against a fresh preview BEFORE creating target files or keys.
  const preview = await previewLegacyMigration(readPrincipal, archive, previewOptions);
  const reviewDigest = String(values['review-digest']).toLowerCase();
  if (reviewDigest !== preview.review_digest) { console.error('REVIEW_DIGEST_MISMATCH'); process.exit(1); }
  if (!preview.revocation_evidence.authenticated && !preview.allow_unverified_revocations) { console.error('LEGACY_REVOCATION_PROOF_REQUIRED'); process.exit(1); }
  const db = await openLocalDb(targetPath);
  try {
    const migrationPrincipal = { owner_id: ownerId, subject: 'offline-migration-owner', scopes: ['memory:read', 'memory:write', 'memory:approve', 'memory:export', 'memory:purge'], collections: [col] };
    const key = await keysMod.createLocalKey(db, { keysDir, label: 'offline migration key', principal: migrationPrincipal });
    const signer = await keysMod.loadLocalSigner({ keysDir, keyId: key.key_id });
    const manifest = await migrateLegacyArchive(db, migrationPrincipal, { archive, ...previewOptions, signer, reviewDigest: preview.review_digest });
    manifest.source.archive_file_sha256 = createHash('sha256').update(archiveText).digest('hex');
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    const summary = { source_provenance: manifest.source_provenance, revocation_evidence: manifest.revocation_evidence, allow_unverified_revocations: manifest.allow_unverified_revocations, owner_approval: manifest.owner_approval, review: manifest.review, new_chain: manifest.target.new_chain };
    if (values.json) console.log(JSON.stringify({ status: 'migrated', target: targetPath, manifest: manifestPath, target_key_id: key.key_id, ...summary }, null, 2));
    else console.log(`migrated ${sanitize(col)} into ${targetPath}; ${manifest.coverage.length} version(s) re-approved by owner for review_digest ${manifest.review.review_digest}; chain ${manifest.target.new_chain.status}; manifest ${manifestPath}`);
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
  const effectiveOwner = values['owner-id'] ?? owner([col]).owner_id;
  let anchor = null;
  const hasAnchorFlags = values['anchor-seq'] !== undefined || values['anchor-hash'] !== undefined;
  if (values.checkpoint && hasAnchorFlags) { console.error('Use either --checkpoint or --anchor-seq/--anchor-hash, not both.'); process.exit(2); }
  if (values.checkpoint) {
    let parsedCheckpoint;
    try {
      const raw = await readFile(values.checkpoint, 'utf8');
      if (raw.length > 16384) throw new Error('too large');
      parsedCheckpoint = JSON.parse(raw);
    } catch { console.error('Cannot read a valid checkpoint JSON file.'); process.exit(2); }
    if (!parsedCheckpoint || parsedCheckpoint.format !== SYNC_CHECKPOINT_FORMAT) { console.error(`Checkpoint format must be ${SYNC_CHECKPOINT_FORMAT}.`); process.exit(2); }
    try { anchor = normalizeAnchor(parsedCheckpoint, { owner: effectiveOwner, collection: col }); }
    catch { console.error('Checkpoint is not bound to this owner/collection or has an invalid seq/hash.'); process.exit(2); }
  } else if (hasAnchorFlags) {
    if (!values['anchor-seq'] || !values['anchor-hash']) { console.error('Both --anchor-seq and --anchor-hash are required.'); process.exit(2); }
    if (!/^\d{1,9}$/.test(values['anchor-seq'])) { console.error('--anchor-seq needs a non-negative integer.'); process.exit(2); }
    try { anchor = normalizeAnchor({ owner_id: effectiveOwner, collection: col, seq: Number(values['anchor-seq']), chain_hash: String(values['anchor-hash']).toLowerCase() }); }
    catch { console.error('Invalid anchor seq/hash.'); process.exit(2); }
  }
  if (anchor && direction === 'push') { console.error('--checkpoint/--anchor requires --direction pull or both.'); process.exit(2); }
  const db = await openLocalDb(databasePath);
  try {
    const common = { remoteUrl: values.remote, token, collection: col, sinceSeq, limit, principal: owner([col]),
      ...(values['owner-id'] !== undefined && { ownerId: values['owner-id'] }) };
    const results = {};
    if (direction === 'pull' || direction === 'both') results.pull = anchor ? await pullVerifiedToAnchor(db, { ...common, anchor }) : await pullSignedDelta(db, common);
    const pullComplete = !anchor || results.pull?.completeness?.status === 'verified_to_anchor';
    if ((direction === 'push' || direction === 'both') && pullComplete) results.push = await pushSignedDelta(db, common);
    if (values.json) {
      console.log(JSON.stringify(direction === 'both' ? results : results[direction], null, 2));
    } else {
      if (results.pull) {
        const c = results.pull.completeness;
        console.log(`pull ${sanitize(col)}: applied ${results.pull.applied}, skipped ${results.pull.skipped}, conflicts ${results.pull.conflicts}, last_seq ${results.pull.last_seq}${results.pull.has_more ? ', more available' : ''}, completeness ${c?.status ?? 'not_verified'}${c?.reason ? ` (${c.reason})` : ''}`);
      }
      if (results.push) console.log(`push ${sanitize(col)}: sent ${results.push.sent}, remote applied ${results.push.remote?.applied ?? 0}, skipped ${results.push.remote?.skipped ?? 0}, conflicts ${results.push.remote?.conflicts ?? 0}, last_seq ${results.push.last_seq}${results.push.has_more ? ', more available' : ''}`);
      if (anchor && !pullComplete) console.log('Completeness was not verified against the trusted checkpoint; push skipped when requested.');
    }
    if (anchor && !pullComplete) process.exitCode = 1;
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
  if (!file) { console.error('Usage: shared-memory import <file.md> [--workspace <dir>]'); process.exit(2); }
  const col = singleCollection();
  const db = await openLocalDb(databasePath);
  try {
    const result = await importMarkdown(db, await readFile(file, 'utf8'), { name: basename(file), collection: col, workspaceDir: values.workspace });
    console.log(`${result.proposed} proposal(s) created, ${result.already_known} already known.`);
    if (result.with_evidence !== undefined) console.log(`${result.with_evidence} proposal(s) carry workspace evidence.`);
    for (const note of result.notes ?? []) console.log(`not proposed ${note.fact_id} (${note.source}): ${note.reason}`);
    for (const skip of result.skipped) console.log(`skipped${skip.line ? ` line ${skip.line}` : ''}: ${skip.reason}`);
    if (result.proposed) console.log(nothingSavedText(col));
  } finally { db.close(); }
}

async function capacityCounts(db, ownerId, col) {
  const rows = await currentRows(db, ownerId, col);
  // live_facts is capacity occupancy (all non-deleted heads the SQL guard counts); valid_facts is active now.
  return { live_facts: rows.length, valid_facts: rows.filter(row => isCurrent(row)).length };
}

async function capacity() {
  const db = await openLocalDb(databasePath);
  try {
    if (values.set !== undefined) {
      const raw = String(values.set);
      if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1 || Number(raw) > 10000) { console.error('--set must be an integer from 1 to 10000.'); process.exit(2); }
      const col = singleCollection();
      const active = owner([col]);
      const result = await setCollectionCapacity(db, active, { collection: col, capacity: Number(raw) });
      const counts = await capacityCounts(db, active.owner_id, col);
      const entry = { collection: result.collection, capacity: result.capacity, live_facts: counts.live_facts, valid_facts: counts.valid_facts };
      if (values.json) console.log(JSON.stringify(entry, null, 2));
      else console.log(`collection ${sanitize(entry.collection)}: capacity ${entry.capacity}, live facts ${entry.live_facts} (valid ${entry.valid_facts})`);
      return;
    }
    const cols = explicitCollections ?? await discoverCollections(db);
    const active = owner(cols);
    const entries = [];
    for (const col of cols) {
      const cap = await getCollectionCapacity(db, active.owner_id, col);
      const counts = await capacityCounts(db, active.owner_id, col);
      entries.push({ collection: col, capacity: cap, ...counts });
    }
    if (values.json) console.log(JSON.stringify(entries.length === 1 ? entries[0] : entries, null, 2));
    else for (const entry of entries) console.log(`collection ${sanitize(entry.collection)}: capacity ${entry.capacity}, live facts ${entry.live_facts} (valid ${entry.valid_facts})`);
  } finally { db.close(); }
}

async function showStatus() {
  const db = await openLocalDb(databasePath);
  try {
    const cols = explicitCollections ?? await discoverCollections(db);
    const s = await status(db, cols, { keysDir, attestationMode: resolveLocalAttestationMode(db, attestationMode) });
    const colLine = s.collections.length > 1
      ? `collections   ${s.collections.map(c => `${c.collection} (${c.facts}/${c.capacity})`).join(', ')}`
      : `collection    ${s.collection}`;
    const described = { ollama: `meaning and words, Ollama model ${sanitize(ollamaModel ?? '')}`, builtin: 'meaning and words, built-in model',
      unavailable: 'words only: the built-in model is on but its files are missing or invalid (run "shared-memory embeddings on")',
      off: 'words and exact IDs (for search by meaning: "shared-memory embeddings on")' };
    let mode = semanticMode(db, { ollamaModel });
    if (ollamaModel === '') described.off = 'words and exact IDs (search by meaning is switched off: --ollama or SHARED_MEMORY_OLLAMA_MODEL is empty)';
    // Searching only looks at file sizes; status reads them all, so that damage is reported.
    if (mode === 'builtin') {
      const { verifyFiles } = await import('../local/embeddings/install.mjs');
      if (await verifyFiles() !== 'ready') mode = 'unavailable';
    }
    console.log(`database      ${s.database}${s.bytes === null ? '' : ` (${s.bytes} bytes)`}\n${colLine}\nfacts         ${s.facts} of ${s.capacity}\n`
      + `waiting       ${s.pending_proposals} proposal(s)${s.pending_blocked ? `, ${s.pending_blocked} that cannot be applied` : ''}${s.oldest_pending_expires_at ? `, the oldest expires ${s.oldest_pending_expires_at}` : ''}\n`
      + `${s.in_chat_review === 'inactive' ? 'in chat       on, but inactive: signing is configured (or attestation is not off)\n'
        : s.in_chat_review ? 'in chat       on (a client dialog may approve or reject short proposals)\n' : ''}search        ${described[mode]}\nnode          ${s.node}`);
  } finally { db.close(); }
}

try {
  if (values.help || !command) { console.log(values.help && values.all ? usageText() : shortUsageText()); process.exit(command || values.help ? 0 : 1); }
  switch (command) {
    case 'serve': await serveStdio({ databasePath, keysDir, client: values.client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode, attestationSource, noAnchors: Boolean(values['no-anchors']) }); break;
    case 'config': {
      if (!rest[0]) { console.error(`Usage: shared-memory config <${[...CLIENTS, 'claude-code-hook', 'antigravity-hook', 'codex-hook'].join('|')}>`); process.exit(2); }
      const hookConfig = { 'claude-code-hook': claudeCodeHookConfig, 'antigravity-hook': antigravityHookConfig, 'codex-hook': codexHookConfig };
      if (Object.hasOwn(hookConfig, rest[0])) {
        const hook = hookConfig[rest[0]]({ database: values.db, collection: values.collection, workspace: values.workspace });
        // stderr, so that stdout stays the snippet.
        if (values.workspace && !values.collection) console.error(`Note: evidence paths belong to one project, so a shared collection holding several projects gives false warnings. Use a collection for this project: add --collection <name> here and to "import".`);
        console.log(`# ${hook.title}\n${hook.text}`); break;
      }
      const { title, text } = clientConfig(rest[0], {
        database: values.db,
        collection: values.collection,
        ollama: values.ollama,
        ollamaHost: values['ollama-host'],
        allowRemoteOllama
      });
      console.log(`# ${title}\n${text}`); break;
    }
    case 'instructions': process.stdout.write(instructionsText({ collections, database: databasePath, keysDir })); break;
    case 'review': await review(); break;
    case 'preview': await previewCommand(rest[0]); break;
    case 'ui': await ui(); break;
    case 'set': await setDirect(rest[0], rest.slice(1)); break;
    case 'confirm': await confirmDirect(rest[0], rest.slice(1)); break;
    case 'history': await history(rest[0]); break;
    case 'import': await importFile(rest[0]); break;
    case 'facts': await facts(); break;
    case 'search': await search(rest); break;
    case 'reindex': await reindex(); break;
    case 'embeddings': await embeddings(rest); break;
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
    case 'sign-now': await signNowCommand(rest); break;
    case 'keys': await keys(rest); break;
    case 'verify': await verify(); break;
    case 'migrate-legacy': await migrateLegacyCommand(); break;
    case 'sync': await syncCommand(); break;
    default: console.error(`Unknown command: ${command}\n\n${shortUsageText()}`); process.exit(1);
  }
  await closeSharedProviders();
} catch (error) {
  if (error?.saved) console.error(`${error?.code ?? 'SIGNING_FAILED'}: the change was saved, but its signature failed; the record is unsigned and is not a pending proposal.`);
  else console.error(error?.code ?? error?.message ?? 'error');
  process.exit(1);
}
