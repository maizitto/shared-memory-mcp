/**
 * The process that runs the built-in embedding model, started by provider.mjs with the model folder as argument.
 * A separate process, so that all of its memory goes back to the system when it is stopped. It receives text over
 * IPC and answers with vectors: it writes nothing to stdout, stderr or disk, and it makes no network request.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MANIFEST, installedFiles } from './manifest.mjs';

process.on('disconnect', () => process.exit(0));
process.on('uncaughtException', () => process.exit(1));
process.on('unhandledRejection', () => process.exit(1));
if (!process.connected) process.exit(0);
globalThis.fetch = async () => { throw new Error('NETWORK_DISABLED'); };

const send = message => { if (process.connected) process.send(message, () => {}); };
const directory = process.argv[2];

async function load() {
  // Everything is checked before any of it runs; the data files are used from the very bytes that were checked.
  const bytes = new Map();
  for (const { name, sha256 } of installedFiles(MANIFEST)) {
    const data = await readFile(join(directory, name));
    if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('BUILTIN_FILES_INVALID');
    bytes.set(name, data);
  }
  const module = name => import(pathToFileURL(join(directory, name)).href);
  const ort = await module('ort.wasm.bundle.min.mjs');
  const { Tokenizer } = await module('tokenizers.min.mjs');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = bytes.get('ort-wasm-simd-threaded.wasm');
  const session = await ort.InferenceSession.create(bytes.get('model.onnx'), { executionProviders: ['wasm'] });
  const tokenizer = new Tokenizer(JSON.parse(bytes.get('tokenizer.json').toString('utf8')), {});
  return { ort, session, tokenizer };
}

async function embed({ ort, session, tokenizer }, text) {
  let ids = tokenizer.encode(text).ids;
  if (ids.length > MANIFEST.maxTokens) ids = [...ids.slice(0, MANIFEST.maxTokens - 1), ids.at(-1)];
  const length = ids.length;
  const tensor = values => new ort.Tensor('int64', BigInt64Array.from(values, BigInt), [1, length]);
  const out = await session.run({ input_ids: tensor(ids), attention_mask: tensor(Array(length).fill(1)), token_type_ids: tensor(Array(length).fill(0)) });
  const { data } = out.last_hidden_state, width = MANIFEST.dimensions;
  const mean = new Array(width).fill(0);
  for (let token = 0; token < length; token++) for (let i = 0; i < width; i++) mean[i] += data[token * width + i] / length;
  const norm = Math.hypot(...mean) || 1;
  return mean.map(value => value / norm);
}

const model = load();
model.then(() => send({ ready: true }), () => process.exit(1));

process.on('message', async ({ id, texts }) => {
  try {
    const loaded = await model;
    const vectors = [];
    // One text per run: a quantized model may answer differently inside a batch.
    for (const text of texts) {
      vectors.push(await embed(loaded, text));
      await new Promise(resolve => setImmediate(resolve));
    }
    send({ id, vectors });
  } catch {
    send({ id, error: 'EMBEDDING_FAILED' });
  }
});
