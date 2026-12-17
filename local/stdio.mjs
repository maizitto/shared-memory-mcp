/** MCP over stdio: one JSON-RPC message per line. Output on stdout is protocol only; logs go to stderr. */
import { createInterface } from 'node:readline';
import { openLocalDb } from './db.mjs';
import { createLocalContext, handleLine } from './runtime.mjs';

export async function serveStdio({ databasePath, client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode, input = process.stdin, output = process.stdout } = {}) {
  const db = await openLocalDb(databasePath);
  const context = createLocalContext(db, { client, collections, ollamaModel, ollamaHost, allowRemoteOllama, attestationMode });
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
  db.close();
}
