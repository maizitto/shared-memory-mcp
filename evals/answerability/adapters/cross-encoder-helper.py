"""Local offline ONNX cross-encoder scoring helper.

Verifies the manifest file hashes before loading, then runs real local
onnxruntime CPU inference. No download, network, fallback or simulated score.

Scoring strategy: the pinned quantized ONNX artifact was observed to produce
batch-composition-dependent logits (even equal-length rows interact through
dynamic quantization), so every pair is evaluated by a single-row session run
(inference batch size 1) inside one loaded process. Bulk tokenization/all-pairs
one-process mode ("batch") and per-query group mode ("online") therefore give
identical item-independent scores; only loop/tokenization overhead differs.

Input on stdin:
  - JSON array of {"query": "...", "passage": "..."} pairs -> one-process bulk
    mode: pre-tokenize all pairs, then deterministic single-row inference;
  - JSON object {"pairs": [...], "scoring_mode": "online",
    "online_groups": [[index, ...], ...]} -> scores each query group as its own
    online call (still single-row inference per pair).

Output on stdout: {"scores": [...], "timing": {...}, "peak_rss_bytes": N}.
Requires onnxruntime, tokenizers and numpy installed locally by the operator.
"""
import argparse
import hashlib
import json
import resource
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def peak_rss_bytes():
    raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return int(raw if sys.platform == 'darwin' else raw * 1024)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--model-dir', required=True, type=Path)
    parser.add_argument('--manifest', required=True, type=Path)
    parser.add_argument('--batch-size', type=int, default=None)
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding='utf-8'))
    if manifest.get('format') != 'shared-memory-cross-encoder-model-v1':
        raise SystemExit('Invalid cross-encoder manifest format')
    files = manifest.get('files') or {}
    if 'model.onnx' not in files or 'tokenizer.json' not in files:
        raise SystemExit('Manifest must pin model.onnx and tokenizer.json')
    for name, expected in files.items():
        target = args.model_dir / name
        if not target.is_file():
            raise SystemExit(f'Missing model file: {name}')
        actual = digest(target)
        if actual != expected:
            raise SystemExit(f'Model hash mismatch: {name}')
    payload = json.loads(sys.stdin.read() or '[]')
    if isinstance(payload, list):
        pairs = payload
        scoring_mode = 'batch'
        online_groups = None
    elif isinstance(payload, dict):
        pairs = payload.get('pairs')
        scoring_mode = payload.get('scoring_mode', 'batch')
        online_groups = payload.get('online_groups')
        if payload.get('batch_size') is not None:
            args.batch_size = int(payload['batch_size'])
    else:
        raise SystemExit('Input must be a JSON array or object')
    if not isinstance(pairs, list):
        raise SystemExit('Input must contain a pair list')
    batch_size = int(args.batch_size or manifest.get('batch_size') or 32)
    if batch_size < 1:
        raise SystemExit('batch_size must be positive')
    if not pairs:
        print(json.dumps({'scores': [], 'timing': {'mode': scoring_mode, 'pairs': 0, 'batches': 0, 'total_ms': 0.0,
                                                   'tokenize_ms': 0.0, 'inference_ms': 0.0}, 'peak_rss_bytes': peak_rss_bytes()}))
        return
    tokenizer = Tokenizer.from_file(str(args.model_dir / 'tokenizer.json'))
    tokenizer.enable_truncation(max_length=int(manifest['max_length']))
    session = ort.InferenceSession(str(args.model_dir / 'model.onnx'), providers=['CPUExecutionProvider'])
    names = {item.name for item in session.get_inputs()}
    activation = manifest.get('activation', 'identity')
    if activation not in ('identity', 'sigmoid'):
        raise SystemExit(f'Unsupported activation: {activation}')

    def encode_pair(pair):
        if not isinstance(pair, dict) or not isinstance(pair.get('query'), str) or not isinstance(pair.get('passage'), str):
            raise SystemExit('Each pair needs query and passage strings')
        return tokenizer.encode(pair['query'], pair['passage'])

    def score_encodings(encodings):
        # One row per session.run: this quantized artifact's logits depend on
        # batch composition, so fixed inference batch size 1 is required for
        # item-independent scores and threshold portability.
        values = [0.0] * len(encodings)
        inference_calls = 0
        inference_ms = 0.0
        for row, encoding in enumerate(encodings):
            ids = np.array([encoding.ids], dtype=np.int64)
            mask = np.array([encoding.attention_mask], dtype=np.int64)
            feed = {'input_ids': ids, 'attention_mask': mask}
            if 'token_type_ids' in names:
                feed['token_type_ids'] = np.zeros_like(ids)
            infer_started = time.perf_counter()
            outputs = session.run(None, {key: value for key, value in feed.items() if key in names})
            inference_ms += (time.perf_counter() - infer_started) * 1000.0
            logits = np.asarray(outputs[0], dtype=np.float32)
            if logits.ndim == 1:
                logits = logits.reshape(-1, 1)
            if logits.shape[1] == 1:
                raw = logits[0, 0]
            elif logits.shape[1] == 2:
                raw = logits[0, 1] - logits[0, 0]
            else:
                raise SystemExit(f'Unsupported cross-encoder output shape: {logits.shape}')
            score = 1.0 / (1.0 + np.exp(-raw)) if activation == 'sigmoid' else raw
            values[row] = float(score)
            inference_calls += 1
        return values, inference_calls, inference_ms

    scores = [0.0] * len(pairs)
    timing = {'mode': scoring_mode, 'pairs': len(pairs), 'batches': 0, 'total_ms': 0.0, 'tokenize_ms': 0.0, 'inference_ms': 0.0}
    if scoring_mode == 'online':
        if not isinstance(online_groups, list):
            raise SystemExit('online_groups must be a list of index arrays')
        seen = set()
        group_times = []
        for group in online_groups:
            if not isinstance(group, list):
                raise SystemExit('online_groups entries must be index arrays')
            for index in group:
                if not isinstance(index, int) or isinstance(index, bool) or index < 0 or index >= len(pairs) or index in seen:
                    raise SystemExit('online_groups must partition pair indices exactly once')
                seen.add(index)
            if not group:
                group_times.append(0.0)
                continue
            started = time.perf_counter()
            tokenize_started = time.perf_counter()
            encodings = [encode_pair(pairs[index]) for index in group]
            tok_ms = (time.perf_counter() - tokenize_started) * 1000.0
            values, calls, inf_ms = score_encodings(encodings)
            total_ms = (time.perf_counter() - started) * 1000.0
            for index, value in zip(group, values):
                scores[index] = value
            timing['batches'] += calls
            timing['tokenize_ms'] += tok_ms
            timing['inference_ms'] += inf_ms
            timing['total_ms'] += total_ms
            group_times.append(total_ms)
        if len(seen) != len(pairs):
            raise SystemExit('online_groups must partition pair indices exactly once')
        timing['online_groups_ms'] = [round(value, 4) for value in group_times]
        timing['online_groups'] = len(group_times)
    else:
        started = time.perf_counter()
        tokenize_started = time.perf_counter()
        encodings = [encode_pair(pair) for pair in pairs]
        tokenize_ms = (time.perf_counter() - tokenize_started) * 1000.0
        values, calls, inference_ms = score_encodings(encodings)
        scores = values
        timing['batches'] = calls
        timing['tokenize_ms'] = tokenize_ms
        timing['inference_ms'] = inference_ms
        timing['total_ms'] = (time.perf_counter() - started) * 1000.0
        timing['inference_batch_size'] = 1
        timing['configured_batch_size_ignored_for_artifact_consistency'] = batch_size
    print(json.dumps({
        'scores': scores,
        'timing': {key: round(value, 4) if isinstance(value, float) else value for key, value in timing.items()
                   if key != 'online_groups_ms'} | ({'online_groups_ms': timing['online_groups_ms']} if 'online_groups_ms' in timing else {}),
        'peak_rss_bytes': peak_rss_bytes(),
    }))


if __name__ == '__main__':
    main()
