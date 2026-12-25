/**
 * On-disk embedding cache around a provider: float32 vectors keyed by the SHA-256 of the text, one
 * directory per model fingerprint and size. Each process appends to its own file and reads the others'.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, openSync, closeSync, readSync, writeSync, fstatSync } from 'node:fs';
import { join } from 'node:path';

const sha = text => createHash('sha256').update(text).digest();

export function cachedProvider(inner, dir) {
  const { fingerprint, dimensions } = inner;
  if (!fingerprint || !Number.isInteger(dimensions) || dimensions < 1) throw new Error('Invalid embedding provider');
  const space = join(dir, sha(`${fingerprint}\0${dimensions}`).toString('hex').slice(0, 16));
  mkdirSync(space, { recursive: true });
  const vectorBytes = dimensions * 4, recordBytes = 32 + vectorBytes;
  const index = new Map(), files = new Map(), stats = { hits: 0, misses: 0 };
  let own;
  const refresh = () => {
    for (const name of readdirSync(space)) {
      if (!name.endsWith('.bin')) continue;
      let file = files.get(name);
      if (!file) files.set(name, file = { fd: openSync(join(space, name), 'r'), read: 0 });
      const size = fstatSync(file.fd).size;
      // A record still being written is shorter than recordBytes and is left for later.
      for (const key = Buffer.alloc(32); file.read + recordBytes <= size; file.read += recordBytes) {
        readSync(file.fd, key, 0, 32, file.read);
        index.set(key.toString('hex'), { fd: file.fd, at: file.read + 32 });
      }
    }
  };
  const load = ({ fd, at }) => {
    const bytes = new Uint8Array(vectorBytes);
    readSync(fd, bytes, 0, vectorBytes, at);
    return Array.from(new Float32Array(bytes.buffer));
  };
  const store = (key, values) => {
    own ??= openSync(join(space, `${process.pid}-${randomUUID()}.bin`), 'ax');
    const vector = Float32Array.from(values);
    if (vector.length !== dimensions) throw new Error('Invalid embedding response');
    writeSync(own, Buffer.concat([key, Buffer.from(vector.buffer)]));
    return Array.from(vector);
  };
  const embedMany = async texts => {
    const keys = texts.map(sha), out = new Array(texts.length), missing = [];
    keys.forEach((key, i) => {
      const found = index.get(key.toString('hex'));
      if (found) { out[i] = load(found); stats.hits += 1; } else missing.push(i);
    });
    for (let start = 0; start < missing.length; start += 32) {
      const part = missing.slice(start, start + 32);
      const values = part.length === 1 ? [await inner.embed(texts[part[0]])] : await inner.embedMany(part.map(i => texts[i]));
      part.forEach((i, n) => { out[i] = store(keys[i], values[n]); stats.misses += 1; });
    }
    if (missing.length) refresh();
    return out;
  };
  refresh();
  return {
    fingerprint, dimensions, stats, refresh, embedMany,
    async embed(text) { return (await embedMany([text]))[0]; },
    async close() {
      for (const { fd } of files.values()) closeSync(fd);
      if (own !== undefined) closeSync(own);
      files.clear(); index.clear(); own = undefined;
      await inner.close?.();
    }
  };
}
