/**
 * Optional operator action: compute BGE-M3 vectors for the fictional eval corpus with Cloudflare Workers AI, the model
 * the cloud deployment uses (src/memory/search-runtime.mjs). The eval then adds BGE-M3 rows automatically.
 *
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node evals/retrieval/embed-workers-ai.mjs --confirm
 *
 * It sends only the corpus texts and questions in corpus.json (about 100 short fictional strings) to your own account,
 * using Workers AI inference allowance. The token needs only Workers AI read/run permission; it is never written.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const MODEL = '@cf/baai/bge-m3', DIMENSIONS = 1024, BATCH = 32;
const CHUNK_SIZE = 320; // src/memory/chunks.mjs: a text this short is indexed as one chunk

export function corpusTexts(corpus) {
  const contents = [...corpus.facts, ...corpus.excluded].flatMap(f => [...f.history ?? [], f.content]);
  if (contents.some(c => [...c].length > CHUNK_SIZE)) throw new Error('Corpus texts must fit one chunk; extend this script for longer facts.');
  return [...new Set([...contents, ...corpus.queries.map(q => q.query)])];
}

/** Same response checks as the Worker's embedding adapter: exact count, exact dimensions, finite, not all zero. */
export async function embedTexts(texts, { account, token, fetch = globalThis.fetch }) {
  if (!/^[0-9a-f]{32}$/.test(account ?? '') || !token) throw new Error('Set CLOUDFLARE_ACCOUNT_ID (32 hex characters) and CLOUDFLARE_API_TOKEN.');
  const vectors = {};
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${MODEL}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: batch }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.success) throw new Error(`Workers AI request failed with HTTP ${response.status}.`);
    const rows = body.result?.data;
    if (!Array.isArray(rows) || rows.length !== batch.length) throw new Error('Unexpected Workers AI response shape.');
    rows.forEach((values, j) => {
      if (!Array.isArray(values) || values.length !== DIMENSIONS || values.some(v => typeof v !== 'number' || !Number.isFinite(v)) || values.every(v => v === 0))
        throw new Error('Invalid embedding in Workers AI response.');
      vectors[batch[j]] = values.map(v => Math.round(v * 1e7) / 1e7);
    });
  }
  return vectors;
}

async function main() {
  if (!process.argv.includes('--confirm')) throw new Error('This sends the fictional corpus to Workers AI in your account. Re-run with --confirm.');
  const here = new URL('./', import.meta.url), bytes = await readFile(new URL('corpus.json', here));
  const vectors = await embedTexts(corpusTexts(JSON.parse(bytes)), { account: process.env.CLOUDFLARE_ACCOUNT_ID, token: process.env.CLOUDFLARE_API_TOKEN });
  const output = { label: 'BGE-M3 Workers AI', model: MODEL, provider: 'Cloudflare Workers AI', dimensions: DIMENSIONS, pooling: 'model default (dense)',
    corpus_sha256: createHash('sha256').update(bytes).digest('hex'), vectors };
  await writeFile(new URL('vectors.bge-m3-workers-ai.json', here), JSON.stringify(output) + '\n');
  console.log(JSON.stringify({ texts: Object.keys(vectors).length, dimensions: DIMENSIONS, written: 'evals/retrieval/vectors.bge-m3-workers-ai.json', next: 'npm run eval -- --write' }));
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
