/** Emit the exact corpus input to both embedding scripts on stdout. */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { distractors } from '../distractors.mjs';
const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url)));
export const original = read('../corpus.json');
export const fresh = { ...read('../corpus-v3.json'), queries: read('../holdout-v3.json').queries };
export const extra = distractors();
export const embeddingInput = JSON.stringify({ facts: [...fresh.facts, ...extra], excluded: [], queries: fresh.queries }) + '\n';
export function inputHashes() {
  const sha = data => createHash('sha256').update(data).digest('hex');
  return {
    original: sha(JSON.stringify(original)),
    approved: sha(JSON.stringify(fresh)),
    distractors: sha(JSON.stringify(extra)),
    vectors: Object.fromEntries(['../vectors.bge-m3.json','../vectors.minilm.json','./bge-m3.json','./minilm.json']
      .map(path => [path, sha(readFileSync(new URL(path, import.meta.url)))])),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(embeddingInput);
