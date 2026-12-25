/**
 * The only list of what the built-in embeddings download, keep and run. Every file is pinned by size and SHA-256;
 * the .mjs and .wasm files are executed code. Changing any pin changes the fingerprint, so vectors are rebuilt.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

const MODEL = 'paraphrase-multilingual-MiniLM-L12-v2';
const REVISION = 'e8f8c211226b894fcb81acc59f3b34ba3efd5f42';
const ORT = '1.31.1';
const TOKENIZERS = '0.3.0';
const HUB = `https://huggingface.co/sentence-transformers/${MODEL}/resolve/${REVISION}`;

const file = (name, bytes, sha256) => ({ name, bytes, sha256 });

export const MANIFEST = Object.freeze({
  model: MODEL,
  directory: `${MODEL}-${REVISION.slice(0, 8)}`,
  fingerprint: `builtin:${MODEL}@${REVISION.slice(0, 8)}/ort-web-${ORT}/tokenizers-${TOKENIZERS}`,
  dimensions: 384,
  maxTokens: 128,
  downloads: [
    { url: `https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-${ORT}.tgz`, bytes: 34586352,
      sha256: 'bdccdb9fbb9ab537247c0c734e9b1d2b1b338b4f2a09faa58f0dc1cfa27c312c', license: 'MIT',
      extract: [
        { member: 'package/dist/ort.wasm.bundle.min.mjs', ...file('ort.wasm.bundle.min.mjs', 77024, '51bd7168175767324ab0acfcfc4ca94a096a3826e3ebac9ccc4f195eb865f8dd') },
        { member: 'package/dist/ort-wasm-simd-threaded.wasm', ...file('ort-wasm-simd-threaded.wasm', 14848852, '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d') }
      ] },
    { url: `https://registry.npmjs.org/@huggingface/tokenizers/-/tokenizers-${TOKENIZERS}.tgz`, bytes: 127299,
      sha256: '08fde32ed64ff57513db74dfd7e16ee251b6b10f6ee5de0bccee7138c3221cca', license: 'Apache-2.0',
      extract: [{ member: 'package/dist/tokenizers.min.mjs', ...file('tokenizers.min.mjs', 55337, '4878884d45fb48400e0cdb3c9ba1af906ea737260c7beda874aaae3b3490edd6') }] },
    { url: `${HUB}/onnx/model_qint8_arm64.onnx`, license: 'Apache-2.0',
      ...file('model.onnx', 118412398, '783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672') },
    { url: `${HUB}/tokenizer.json`, license: 'Apache-2.0',
      ...file('tokenizer.json', 9081518, '2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8') }
  ]
});

/** The files kept on disk after installing. */
export const installedFiles = (manifest = MANIFEST) => manifest.downloads.flatMap(d => d.extract ?? [d]);

/** `modelsDir` is the folder that holds one subfolder per model revision. */
export function defaultModelsDir(env = process.env) {
  return join(env.SHARED_MEMORY_HOME ?? join(homedir(), '.shared-memory-mcp'), 'models');
}

export const modelDirectory = (modelsDir = defaultModelsDir(), manifest = MANIFEST) => join(modelsDir, manifest.directory);
