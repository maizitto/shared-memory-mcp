/**
 * Optional local offline cross-encoder adapter. It is never imported by the
 * runtime and adds no npm dependency: it verifies a user-supplied local model
 * manifest and file hashes, then invokes an optional Python helper with
 * onnxruntime/tokenizers already installed locally. No download, no network,
 * no simulated inference. If no verified model is supplied, callers receive
 * CROSS_ENCODER_* errors and must report the method as not run.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('./cross-encoder-helper.py', import.meta.url));
const HEX64 = /^[0-9a-f]{64}$/;
const fail = (code, detail) => { const error = new Error(detail ? `${code}: ${detail}` : code); error.code = code; throw error; };

async function sha256File(path) {
  const bytes = await readFile(path);
  return createHash('sha256').update(bytes).digest('hex');
}

export async function verifyCrossEncoderModel({ modelDir, manifestPath }) {
  if (!modelDir || !manifestPath) fail('CROSS_ENCODER_UNAVAILABLE', 'model directory and manifest are required');
  let manifest;
  try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')); }
  catch { fail('CROSS_ENCODER_MANIFEST_INVALID', 'manifest is not readable JSON'); }
  if (manifest?.format !== 'shared-memory-cross-encoder-model-v1') fail('CROSS_ENCODER_MANIFEST_INVALID', 'format');
  if (manifest.multilingual !== true) fail('CROSS_ENCODER_NOT_MULTILINGUAL', 'manifest must declare multilingual: true');
  for (const language of ['en', 'it', 'fr', 'es', 'de']) {
    if (!Array.isArray(manifest.languages) || !manifest.languages.includes(language)) fail('CROSS_ENCODER_NOT_MULTILINGUAL', `missing language ${language}`);
  }
  if (!Number.isInteger(manifest.max_length) || manifest.max_length < 8 || manifest.max_length > 512) fail('CROSS_ENCODER_MANIFEST_INVALID', 'max_length');
  if (!['identity', 'sigmoid'].includes(manifest.activation)) fail('CROSS_ENCODER_MANIFEST_INVALID', 'activation');
  if (typeof manifest.score_threshold !== 'number' || !Number.isFinite(manifest.score_threshold)) fail('CROSS_ENCODER_MANIFEST_INVALID', 'score_threshold');
  if (manifest.batch_size !== undefined && (!Number.isInteger(manifest.batch_size) || manifest.batch_size < 1 || manifest.batch_size > 256)) fail('CROSS_ENCODER_MANIFEST_INVALID', 'batch_size');
  if (!manifest.files || typeof manifest.files !== 'object' || !manifest.files['model.onnx'] || !manifest.files['tokenizer.json']) fail('CROSS_ENCODER_MANIFEST_INVALID', 'files');
  for (const [name, digest] of Object.entries(manifest.files)) {
    if (!HEX64.test(digest)) fail('CROSS_ENCODER_MANIFEST_INVALID', `hash ${name}`);
    const path = `${modelDir.replace(/\/+$/, '')}/${name}`;
    let info;
    try { info = await stat(path); } catch { fail('CROSS_ENCODER_UNAVAILABLE', `missing local model file ${name}`); }
    if (!info.isFile()) fail('CROSS_ENCODER_UNAVAILABLE', `not a regular file ${name}`);
    const actual = await sha256File(path);
    if (actual !== digest) fail('CROSS_ENCODER_HASH_MISMATCH', name);
  }
  return { manifest, modelDir, manifestPath, helper: HELPER };
}

function validateScores(scores, expectedLength) {
  if (!Array.isArray(scores) || scores.length !== expectedLength
    || scores.some(score => typeof score !== 'number' || !Number.isFinite(score))) {
    fail('CROSS_ENCODER_FAILED', 'helper returned invalid scores');
  }
  return scores;
}

export async function createCrossEncoder({ modelDir, manifestPath, python } = {}) {
  const verified = await verifyCrossEncoderModel({ modelDir, manifestPath });
  const pythonBin = python ?? verified.manifest.python ?? process.env.CROSS_ENCODER_PYTHON ?? 'python3';
  async function invoke(payload) {
    const stdout = await new Promise((resolve, reject) => {
      const child = spawn(pythonBin, ['-u', verified.helper, '--model-dir', verified.modelDir, '--manifest', verified.manifestPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '', err = '', tooLarge = false, timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 600000);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { out += chunk; if (out.length > 128 * 1024 * 1024) { tooLarge = true; child.kill('SIGKILL'); } });
      child.stderr.on('data', chunk => { if (err.length < 1024 * 1024) err += chunk; });
      child.on('error', error => { clearTimeout(timer); reject(Object.assign(new Error(`CROSS_ENCODER_FAILED: ${error?.code || 'spawn failed'}`), { code: 'CROSS_ENCODER_FAILED' })); });
      child.on('close', code => {
        clearTimeout(timer);
        if (timedOut) return reject(Object.assign(new Error('CROSS_ENCODER_FAILED: timeout'), { code: 'CROSS_ENCODER_FAILED' }));
        if (tooLarge) return reject(Object.assign(new Error('CROSS_ENCODER_FAILED: output too large'), { code: 'CROSS_ENCODER_FAILED' }));
        if (code !== 0) {
          const last = err.trim().split('\n').at(-1) || `exit ${code}`;
          return reject(Object.assign(new Error(`CROSS_ENCODER_FAILED: ${last}`), { code: 'CROSS_ENCODER_FAILED' }));
        }
        resolve(out);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(payload));
    });
    let parsed;
    try { parsed = JSON.parse(stdout); } catch { fail('CROSS_ENCODER_FAILED', 'invalid helper output'); }
    return parsed;
  }
  return {
    info: {
      format: verified.manifest.format,
      model: verified.manifest.model ?? null,
      repository: verified.manifest.repository ?? null,
      revision: verified.manifest.revision ?? null,
      files: verified.manifest.files,
      activation: verified.manifest.activation,
      max_length: verified.manifest.max_length,
      batch_size: verified.manifest.batch_size ?? 32,
      score_threshold: verified.manifest.score_threshold,
      multilingual: true,
      local_offline: true,
      no_download: true,
    },
    async scorePairs(pairs) {
      if (!Array.isArray(pairs) || pairs.some(pair => typeof pair?.query !== 'string' || typeof pair?.passage !== 'string')) {
        fail('CROSS_ENCODER_INVALID_INPUT', 'pairs must contain query and passage strings');
      }
      if (!pairs.length) return [];
      const parsed = await invoke(pairs);
      return validateScores(parsed.scores ?? (Array.isArray(parsed) ? parsed : undefined), pairs.length);
    },
    async scoreBatch(pairs, { batchSize } = {}) {
      if (!Array.isArray(pairs) || pairs.some(pair => typeof pair?.query !== 'string' || typeof pair?.passage !== 'string')) {
        fail('CROSS_ENCODER_INVALID_INPUT', 'pairs must contain query and passage strings');
      }
      const size = batchSize ?? verified.manifest.batch_size ?? 32;
      if (!Number.isInteger(size) || size < 1 || size > 256) fail('CROSS_ENCODER_INVALID_INPUT', 'batchSize');
      if (!pairs.length) return { scores: [], timing: { mode: 'batch', pairs: 0, batches: 0, total_ms: 0, tokenize_ms: 0, inference_ms: 0 }, peak_rss_bytes: null };
      const parsed = await invoke({ pairs, scoring_mode: 'batch', batch_size: size });
      return {
        scores: validateScores(parsed.scores, pairs.length),
        timing: parsed.timing ?? null,
        peak_rss_bytes: typeof parsed.peak_rss_bytes === 'number' ? parsed.peak_rss_bytes : null,
      };
    },
    async scoreOnline(pairs, groups) {
      if (!Array.isArray(pairs) || pairs.some(pair => typeof pair?.query !== 'string' || typeof pair?.passage !== 'string')) {
        fail('CROSS_ENCODER_INVALID_INPUT', 'pairs must contain query and passage strings');
      }
      if (!Array.isArray(groups) || groups.some(group => !Array.isArray(group))) fail('CROSS_ENCODER_INVALID_INPUT', 'groups must be index arrays');
      const seen = new Set();
      for (const group of groups) for (const index of group) {
        if (!Number.isInteger(index) || index < 0 || index >= pairs.length || seen.has(index)) fail('CROSS_ENCODER_INVALID_INPUT', 'groups must partition pair indices exactly once');
        seen.add(index);
      }
      if (seen.size !== pairs.length) fail('CROSS_ENCODER_INVALID_INPUT', 'groups must partition pair indices exactly once');
      if (!pairs.length) return { scores: [], timing: { mode: 'online', pairs: 0, batches: 0, total_ms: 0, tokenize_ms: 0, inference_ms: 0, online_groups_ms: [], online_groups: groups.length }, peak_rss_bytes: null };
      const parsed = await invoke({ pairs, scoring_mode: 'online', online_groups: groups });
      return {
        scores: validateScores(parsed.scores, pairs.length),
        timing: parsed.timing ?? null,
        peak_rss_bytes: typeof parsed.peak_rss_bytes === 'number' ? parsed.peak_rss_bytes : null,
      };
    },
  };
}
