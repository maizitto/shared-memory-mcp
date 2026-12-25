/** MCP over stdio: one JSON-RPC message per line. Output on stdout is protocol only; logs go to stderr. */
import { createInterface } from 'node:readline';
import { defaultDatabasePath, defaultKeysDir, openLocalDb } from './db.mjs';
import { openAnchorRuntime } from './anchor-operator.mjs';
import { createLocalContext, hasConfiguredAttestation, resolveLocalAttestationMode } from './runtime.mjs';
import { createInChat } from './in-chat.mjs';
import { closeSharedProviders } from './embeddings/resolve.mjs';

function anchorPathProblem(error) {
  if (error?.code === 'ANCHOR_PLATFORM_UNSUPPORTED') {
    return 'local trust anchors are not supported on this platform (process.geteuid or POSIX O_NOFOLLOW/O_DIRECTORY unavailable)';
  }
  if (error?.code === 'ANCHOR_INSECURE_PATH' && error.detail?.path && error.detail?.requirement) {
    const mode = error.detail.mode ? ` (current mode ${error.detail.mode})` : '';
    return `${error.detail.path}: ${error.detail.requirement}${mode}`;
  }
  return null;
}

export async function serveStdio({ databasePath = defaultDatabasePath(), keysDir = process.env.SHARED_MEMORY_KEYS_DIR ?? defaultKeysDir(), client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode, attestationSource = 'default', noAnchors = false, input = process.stdin, output = process.stdout, log = (...args) => console.error(...args), inChatTimeoutMs, inChatCooldownMs } = {}) {
  let db, anchorVerifier;
  if (noAnchors) {
    db = await openLocalDb(databasePath);
    log('warning: local trust anchors disabled by --no-anchors; serving without anchors (trusted_anchored will never be true)');
  } else if (databasePath === ':memory:') {
    db = await openLocalDb(databasePath);
  } else {
    try {
      ({ db, anchorVerifier } = await openAnchorRuntime({ dbPath: databasePath, keysDir, createDatabase: true }));
    } catch (error) {
      const problem = anchorPathProblem(error);
      if (!problem) throw error;
      // A hard mode refuses without opening/creating the database. For an explicit or default off
      // mode, open the database normally first so the effective default can be resolved safely.
      if (attestationMode === 'advisory' || attestationMode === 'strict') {
        log(`local trust anchors refused (${error.code}): ${problem}`);
        throw error;
      }
      const plainDb = await openLocalDb(databasePath);
      const effective = resolveLocalAttestationMode(plainDb, attestationMode);
      if (effective !== 'off') {
        plainDb.close();
        log(`local trust anchors refused (${error.code}): ${problem}`);
        throw error;
      }
      db = plainDb;
      anchorVerifier = undefined;
      log(`warning: local trust anchors not used (${problem}); attestation mode is off, serving without anchors (trusted_anchored will never be true)`);
    }
  }
  try {
    const configured = hasConfiguredAttestation(db);
    // A3: an explicit off on a database with keys/attestations is announced on stderr, never on MCP stdout.
    if (attestationMode === 'off' && configured) {
      const by = attestationSource === 'SHARED_MEMORY_ATTESTATION' ? 'SHARED_MEMORY_ATTESTATION' : '--attestation';
      log(`attestation verification disabled by ${by}`);
    }
    const context = createLocalContext(db, { databasePath, keysDir, compactTrust: true, client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode, anchorVerifier });
    // The effective mode is computed once; restart after keys init.
    log(`attestation mode: ${context.attestationMode}${attestationSource !== 'default' ? ` (${attestationSource})` : ''}${attestationSource === 'default' ? ` (default${configured ? '' : '; no keys or attestations yet'})` : ''}`);
    const lines = createInterface({ input, crlfDelay: Infinity });
    let queue = Promise.resolve();
    // A failed task is reported and never stops the next one; the queue itself never rejects, so close waits for all of it.
    // A real closed pipe still ends the process: stdout reports it as an 'error' event, which is left unhandled.
    const enqueue = task => (queue = queue.then(task).catch(error => log(`request failed: ${error?.code ?? 'error'}`)));
    const inChat = createInChat({ context, keysDir, enqueue, write: out => output.write(out + '\n'), timeoutMs: inChatTimeoutMs, cooldownMs: inChatCooldownMs });
    lines.on('line', line => {
      if (!line.trim()) return;
      const call = inChat.arrived(line);
      // Answer in order: a client may pipeline requests. Only a proposal waiting in a dialog is answered later.
      if (call) enqueue(() => inChat.handle(line, call));
    });
    await new Promise(resolve => lines.on('close', resolve));
    inChat.end();
    await inChat.drain(() => queue);
  } finally {
    await closeSharedProviders();
    db.close();
  }
}
