/** MCP over stdio: one JSON-RPC message per line. Output on stdout is protocol only; logs go to stderr. */
import { createInterface } from 'node:readline';
import { defaultDatabasePath, defaultKeysDir, openLocalDb } from './db.mjs';
import { openAnchorRuntime } from './anchor-operator.mjs';
import { createLocalContext, handleLine, hasConfiguredAttestation } from './runtime.mjs';

export async function serveStdio({ databasePath = defaultDatabasePath(), keysDir = process.env.SHARED_MEMORY_KEYS_DIR ?? defaultKeysDir(), client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode, attestationSource = 'default', input = process.stdin, output = process.stdout, log = (...args) => console.error(...args) } = {}) {
  const { db, anchorVerifier } = databasePath === ':memory:'
    ? { db: await openLocalDb(databasePath) }
    : await openAnchorRuntime({ dbPath: databasePath, keysDir, createDatabase: true });
  try {
    const configured = hasConfiguredAttestation(db);
    // A3: an explicit off on a database with keys/attestations is announced on stderr, never on MCP stdout.
    if (attestationMode === 'off' && configured) {
      const by = attestationSource === 'SHARED_MEMORY_ATTESTATION' ? 'SHARED_MEMORY_ATTESTATION' : '--attestation';
      log(`attestation verification disabled by ${by}`);
    }
    const context = createLocalContext(db, { client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode, anchorVerifier });
    // The effective mode is computed once; restart after keys init.
    log(`attestation mode: ${context.attestationMode}${attestationSource !== 'default' ? ` (${attestationSource})` : ''}${attestationSource === 'default' ? ` (default${configured ? '' : '; no keys or attestations yet'})` : ''}`);
    const lines = createInterface({ input, crlfDelay: Infinity });
    let queue = Promise.resolve();
    lines.on('line', line => {
      if (!line.trim()) return;
      // Answer in order: a client may pipeline requests.
      queue = queue.then(async () => {
        const out = await handleLine(line, context).catch(() => null);
        if (out) output.write(out + '\n');
      });
    });
    await new Promise(resolve => lines.on('close', resolve));
    await queue;
  } finally { db.close(); }
}
