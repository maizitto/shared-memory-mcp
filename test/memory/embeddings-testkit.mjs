/** A tiny fictional manifest, an in-memory "network" and a ustar writer for the built-in embeddings tests. */
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, ftruncateSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { installedFiles, modelDirectory } from '../../local/embeddings/manifest.mjs';

export const sha256 = data => createHash('sha256').update(data).digest('hex');

export function tar(entries) {
  const blocks = [];
  for (const { name, data = Buffer.alloc(0), type = '0', prefix = '' } of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write(type, 156);
    header.write('ustar\0', 257);
    header.write(prefix, 345, 155);
    header.fill(' ', 148, 156);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

export function fakeRelease() {
  const code = Buffer.from('export const fictional = 1;\n'), model = Buffer.alloc(3000, 7), words = Buffer.from('{"fictional":true}');
  const archive = gzipSync(tar([{ name: 'package/README.md', data: Buffer.from('fictional') }, { name: 'package/dist/code.mjs', data: code }]));
  const pinned = data => ({ bytes: data.length, sha256: sha256(data) });
  const manifest = {
    model: 'fictional-model', directory: 'fictional-model-00000000', fingerprint: 'builtin:fictional@1', dimensions: 4,
    downloads: [
      { url: 'https://registry.invalid/code.tgz', ...pinned(archive), extract: [{ member: 'package/dist/code.mjs', name: 'code.mjs', ...pinned(code) }] },
      { url: 'https://hub.invalid/model.bin', name: 'model.bin', ...pinned(model) },
      { url: 'https://hub.invalid/words.json', name: 'words.json', ...pinned(words) }
    ]
  };
  const bodies = new Map([['https://registry.invalid/code.tgz', archive], ['https://hub.invalid/model.bin', model], ['https://hub.invalid/words.json', words]]);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const body = bodies.get(url);
    return body ? new Response(body) : new Response('missing', { status: 404 });
  };
  return { manifest, bodies, requests, fetchImpl };
}

/** Files with the real names and sizes but empty contents: they look installed and fail the model process's check. */
export function hollowModel(modelsDir) {
  mkdirSync(modelDirectory(modelsDir), { recursive: true });
  for (const { name, bytes } of installedFiles()) {
    const file = openSync(join(modelDirectory(modelsDir), name), 'w');
    ftruncateSync(file, bytes);
    closeSync(file);
  }
}
