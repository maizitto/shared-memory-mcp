#!/usr/bin/env node
/**
 * Private GTK helper, invoked with the bundled Node binary and two private
 * pipes. stdout: one single-use bootstrap URL, then PENDING <count> (initial
 * snapshot and changes). stdin carries no commands; EOF ends the session.
 */
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const checkout = basename(here) === 'linux' && basename(dirname(here)) === 'scripts';
const runtime = new URL(checkout ? '../../' : './runtime/', import.meta.url);
const load = path => import(new URL(path, runtime).href);

// No GUI unlock prompt and no deprecated passphrase inherited by a child.
delete process.env.SHARED_MEMORY_KEY_PASSPHRASE;

const stop = Promise.withResolvers();
let stopping = false;
let deadline;
function requestStop() {
  if (stopping) return;
  stopping = true;
  stop.resolve();
  // Normally the shared server drains its sockets, then we close SQLite.
  // Bound shutdown even if an asynchronous startup or request gets stuck.
  deadline = setTimeout(() => process.exit(process.exitCode ?? 0), 3000);
}

// Install these before any runtime imports or other asynchronous startup.
for (const event of ['end', 'close', 'error']) process.stdin.on(event, requestStop);
process.stdin.resume();
process.stdout.on('error', requestStop);
process.on('SIGINT', requestStop);
process.on('SIGTERM', requestStop);

let db, session, server, pendingTimer;
async function run() {
  if (process.argv.length !== 2) throw new Error('Unexpected argument');
  const [
    { defaultDatabasePath, defaultKeysDir, discoverCollections, LOCAL_OWNER, openLocalDb },
    { resolveSessionSigner }, { validateOllamaHost }, { startStudioServer }
  ] = await Promise.all(['local/db.mjs', 'local/keys.mjs', 'local/ollama.mjs', 'local/studio-server.mjs'].map(load));
  if (stopping) return;

  const dbPath = defaultDatabasePath();
  const keysDir = process.env.SHARED_MEMORY_KEYS_DIR ?? defaultKeysDir();
  const ollamaModel = process.env.SHARED_MEMORY_OLLAMA_MODEL || null;
  const ollamaHost = process.env.SHARED_MEMORY_OLLAMA_HOST;
  if (ollamaModel) validateOllamaHost(ollamaHost, { allowRemote: false });

  db = await openLocalDb(dbPath);
  if (stopping) return;
  session = await resolveSessionSigner(db, { keysDir, owner: LOCAL_OWNER });
  if (stopping) return;
  const collections = await discoverCollections(db);
  if (stopping) return;
  // Keep the shared Studio router in read-only mode even if the unavailable
  // key is removed or replaced on disk during this GUI session.
  const signingSession = session.status === 'locked'
    ? { status: () => ({ status: 'locked', code: 'SESSION_LOCKED' }) }
    : session.session;
  server = await startStudioServer(db, {
    dbPath, keysDir, collections, ollamaModel, ollamaHost, allowRemoteOllama: false,
    openBrowser: false, log: () => {}, handleSigint: false, nativeWrapper: true,
    signer: session.signer, session: signingSession
  });
  // If EOF arrived while listen() was pending, close the late server without
  // printing a bootstrap URL. The finally block owns every acquired resource.
  if (stopping) return;
  process.stdout.write(`${server.openUrl}\n`);

  // Same owner/pending/expiry predicates as Studio's discovered Inbox, but
  // count all rows without loading any proposal text or applying its UI limit.
  const pending = db.prepare(`SELECT COUNT(*) AS count FROM memory_proposals
    WHERE owner_id=? AND status='pending' AND expires_at_ms>?`);
  let lastCount, polling = false;
  async function reportPending() {
    if (stopping || polling || process.stdout.writableNeedDrain) return;
    polling = true;
    try {
      const { count } = await pending.bind(LOCAL_OWNER, Date.now()).first();
      if (!stopping && Number.isSafeInteger(count) && count >= 0 && count !== lastCount) {
        process.stdout.write(`PENDING ${count}\n`);
        lastCount = count;
      }
    } catch { /* advisory snapshot; retry without exposing ledger details */ }
    finally { polling = false; }
  }
  void reportPending();
  pendingTimer = setInterval(reportPending, 2000);
  // Let the wrapper relaunch after server idle expiry (a fresh token/process).
  await Promise.race([stop.promise, server.done]);
}

try {
  await run();
} catch {
  if (!stopping) {
    // Runtime errors may contain local paths, configuration or capabilities.
    process.stderr.write('Memory Studio could not start or continue.\n');
    process.exitCode = 1;
  }
} finally {
  requestStop();
  clearInterval(pendingTimer);
  process.stdin.destroy();
  try { session?.session?.dispose(); } catch { /* still close HTTP and SQLite */ }
  try { await server?.close(); } catch { /* still close SQLite */ }
  try { db?.close(); } catch { /* process exit releases the handle */ }
  deadline.unref();
}
