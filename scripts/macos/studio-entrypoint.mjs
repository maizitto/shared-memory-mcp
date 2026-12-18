#!/usr/bin/env node
/**
 * Private entrypoint used by the Memory Studio macOS app (SwiftUI + WKWebView wrapper).
 *
 * It is NOT a replacement for `bin/shared-memory.mjs ui`: the CLI keeps its interactive-terminal requirement.
 * The app starts this file directly through Process (no shell, no Terminal) and keeps a private stdin/stdout pipe.
 * The single-use boot link (with its ephemeral token) is printed as one JSON line on stdout for each Studio
 * server session; it is never written to stderr, a log file, an argument or the database. WKWebView receives the
 * one-time link over that pipe and loads it with a non-persistent data store.
 *
 * One helper process owns the local SQLite ledger for the whole app lifetime. The HTTP Studio session can end
 * (15-minute idle timeout or /close) without exiting the helper: the parent can ask for fresh counts over the
 * private pipe (no HTTP request, so the Studio session idle timer is not extended) and can start a new ephemeral
 * Studio server/session with a new single-use token. Quitting the app closes stdin, which shuts down the server,
 * closes the database and exits this helper only; it never touches independent MCP stdio servers or other apps.
 *
 * SQLite defaults exactly like the CLI (`defaultDatabasePath()`), unless the app passes the explicit test-only
 * `--test-db <path>` option. That option accepts only a regular `fictional-*.db` file inside the user's temporary
 * directory, so tests never touch a personal database. Everything else (loopback only, single-use token, cookie,
 * Origin/CSRF, CSP, idle timeout) is the existing startStudioServer(), with browser opening disabled and the
 * native wrapper hiding the browser-only "Done (close server)" button.
 */
{
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && /SQLite/i.test(String(warning?.message ?? warning))) return;
    return emitWarning.call(process, warning, ...rest);
  };
}

// B3: never keep/inherit the deprecated passphrase env variable in this helper process either.
delete process.env.SHARED_MEMORY_KEY_PASSPHRASE;
const { basename, dirname, join, resolve, sep } = await import('node:path');
const { lstatSync, realpathSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { createHash } = await import('node:crypto');

const TEST_DB_NAME = /^fictional-[A-Za-z0-9._-]+\.db$/;
const CONTROL_LINE_MAX = 4096;

function canonicalTempDir() {
  const raw = tmpdir();
  try { return realpathSync(raw); } catch { return resolve(raw); }
}

function validateTestDb(input) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('Invalid test database path.');
  if (!input.startsWith('/')) throw new Error('Test database path must be absolute.');
  const name = basename(input);
  if (!TEST_DB_NAME.test(name)) throw new Error('Test database file must be named fictional-*.db.');
  const parentInput = dirname(resolve(input));
  let realParent;
  try { realParent = realpathSync(parentInput); } catch { throw new Error('Test database directory does not exist.'); }
  const temp = canonicalTempDir();
  if (realParent !== temp && !realParent.startsWith(temp + sep)) {
    throw new Error('Test database must be inside the temporary directory.');
  }
  const candidate = join(realParent, name);
  try {
    const info = lstatSync(candidate);
    if (info.isSymbolicLink()) throw new Error('Test database must not be a symbolic link.');
    if (!info.isFile()) throw new Error('Test database must be a regular file.');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return candidate;
}

function parseArguments(argv) {
  let testDb = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--test-db') {
      if (testDb !== null || i + 1 >= argv.length) throw new Error('Usage: studio-entrypoint.mjs [--test-db <temporary fictional-*.db>]');
      testDb = validateTestDb(argv[++i]);
    } else {
      throw new Error('Unexpected argument.');
    }
  }
  return { testDb };
}

let options;
try {
  options = parseArguments(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid arguments.');
  process.exit(1);
}

const { defaultDatabasePath, defaultKeysDir, openLocalDb, discoverCollections, LOCAL_OWNER } = await import('../../local/db.mjs');
const { startStudioServer } = await import('../../local/studio-server.mjs');
const { validateOllamaHost } = await import('../../local/ollama.mjs');
const { ownerPrincipal } = await import('../../local/runtime.mjs');
const { listPending } = await import('../../local/review.mjs');
const { collectionsModel } = await import('../../local/studio/read-model.mjs');
const { resolveSessionSigner } = await import('../../local/keys.mjs');

// Same environment variables as the CLI `ui` command; the app has no --collection/--ollama flags of its own.
const ollamaModel = process.env.SHARED_MEMORY_OLLAMA_MODEL || null;
const ollamaHost = process.env.SHARED_MEMORY_OLLAMA_HOST;
try { if (ollamaModel) validateOllamaHost(ollamaHost, { allowRemote: false }); } catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid Ollama host.');
  process.exit(1);
}

const dbPath = options.testDb ?? defaultDatabasePath();
const keysDir = process.env.SHARED_MEMORY_KEYS_DIR ?? defaultKeysDir();
let db;
let server = null;
let starting = false;
let shuttingDown = false;
let startedPpid = process.ppid;
let ppidTimer;
let session = { signer: null, configured: false, status: 'none' };
const sessionNotice = () => session.status === 'locked'
  ? `Signing is locked (${session.code ?? 'SIGNER_FAILED'}): this session can read but not change memory. Open ui from a terminal and enter the key passphrase, or use an external signer. Nothing is saved unsigned.`
  : null;
let inputBuffer = '';

function redact(text) {
  return String(text).replace(/\/open\/[A-Za-z0-9_-]+/g, '/open/[redacted]');
}

function writeLine(value) {
  if (shuttingDown) return;
  try { process.stdout.write(JSON.stringify(value) + '\n'); } catch { void shutdown(0); }
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(ppidTimer);
  // Last-resort exit so a stuck socket cannot keep an orphan alive after the parent went away.
  const force = setTimeout(() => process.exit(code), 2500);
  force.unref?.();
  try { session?.session?.dispose?.(); } catch { /* best effort release only */ }
  try { await server?.close?.(); } catch { /* already closing */ }
  server = null;
  try { db?.close?.(); } catch { /* already closed */ }
  process.exit(code);
}

async function statusSnapshot() {
  const found = await discoverCollections(db);
  const principal = ownerPrincipal({ collections: found });
  const collections = await collectionsModel(db, principal, {});
  const pending = await listPending(db, principal);
  // Opaque per-proposal keys let the native app detect genuinely new proposals without exposing IDs, text or sources.
  const pendingKeys = pending
    .map(item => createHash('sha256').update(String(item.id)).digest('hex').slice(0, 16))
    .sort();
  return {
    type: 'status',
    facts: collections.reduce((sum, item) => sum + item.facts, 0),
    pending: pending.length,
    pendingKeys
  };
}

let statusQueue = Promise.resolve();
function queueStatus() {
  statusQueue = statusQueue.then(async () => {
    if (shuttingDown || !db) return;
    try { writeLine(await statusSnapshot()); }
    catch { /* status is advisory; never log ledger content */ }
  });
}

async function startServer({ initial = false } = {}) {
  if (shuttingDown || starting || server) return;
  starting = true;
  try {
    const found = await discoverCollections(db);
    const started = await startStudioServer(db, {
      dbPath,
      collections: found,
      explicitCollections: null,
      ollamaModel,
      ollamaHost,
      allowRemoteOllama: false,
      openBrowser: false,
      log: () => {},
      handleSigint: false,
      nativeWrapper: true,
      keysDir,
      signer: session.signer ?? undefined,
      session: session.session ?? undefined,
      sessionNotice: sessionNotice()
    });
    if (shuttingDown) {
      try { await started.close(); } catch { /* shutting down */ }
      return;
    }
    server = started;
    // One private handshake line per Studio session on stdout. No token in argv, environment, stderr or on disk.
    writeLine({ origin: started.origin, openUrl: started.openUrl });
    void started.done.then(() => {
      if (server !== started) return;
      server = null;
      // The Studio session ended (idle timeout or /close). Keep the helper and ledger open for menu counts and
      // a clean restart on the next request from the app; the parent decides when to quit the helper.
      writeLine({ type: 'session', state: 'stopped' });
    });
  } catch (error) {
    if (!shuttingDown) {
      const message = error instanceof Error ? error.message : 'Memory Studio failed to start.';
      console.error(redact(message));
      if (initial) process.exit(1);
      writeLine({ type: 'error', message: 'Memory Studio could not start.' });
    }
  } finally {
    starting = false;
  }
}

function handleControlLine(line) {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== 'object') return;
  if (message.type === 'status') { queueStatus(); return; }
  if (message.type === 'start') {
    if (!server && !starting) void startServer({ initial: false });
  }
}

function handleStdinData(chunk) {
  inputBuffer += chunk.toString('utf8');
  if (inputBuffer.length > CONTROL_LINE_MAX * 4) { inputBuffer = ''; return; }
  let newline;
  while ((newline = inputBuffer.indexOf('\n')) >= 0) {
    const line = inputBuffer.slice(0, newline);
    inputBuffer = inputBuffer.slice(newline + 1);
    if (line.length <= CONTROL_LINE_MAX) handleControlLine(line);
  }
}

try {
  db = await openLocalDb(dbPath);
  // D9: no TTY in the native app: unlock unencrypted/external keys silently, otherwise stay read-only safely.
  session = await resolveSessionSigner(db, { keysDir, owner: LOCAL_OWNER });
  await startServer({ initial: true });
  // The child's stdin is held open by the parent. EOF means the parent exited or closed the pipe.
  process.stdin.on('data', handleStdinData);
  process.stdin.on('end', () => { void shutdown(0); });
  process.stdin.on('close', () => { void shutdown(0); });
  process.stdin.on('error', () => { void shutdown(0); });
  process.stdin.resume();
  process.stdout.on('error', () => { void shutdown(0); });
  process.on('SIGTERM', () => { void shutdown(0); });
  process.on('SIGINT', () => { void shutdown(0); });
  // Extra safeguard against orphans if the pipe is inherited or the parent is killed abruptly.
  ppidTimer = setInterval(() => { if (process.ppid !== startedPpid) void shutdown(0); }, 500);
} catch (error) {
  try { db?.close?.(); } catch { /* ignore */ }
  const message = error instanceof Error ? error.message : 'Memory Studio failed to start.';
  console.error(redact(message));
  process.exit(1);
}
