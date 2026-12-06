"""Compute BGE-M3 dense vectors for the retrieval eval corpus, locally and offline.

The cloud deployment calls BGE-M3 through Workers AI. This script runs the official
ONNX export of the same model on your machine instead, so the eval can measure it
without an account or token. `npm run eval` reads the committed result and needs
neither Python nor the model.

    pip install onnxruntime==1.31.0 tokenizers==0.23.3 numpy
    # put onnx/model.onnx, onnx/model.onnx_data and tokenizer.json from
    # https://huggingface.co/BAAI/bge-m3 in MODEL_DIR, then:
    python evals/retrieval/embed_bge_m3.py --model-dir MODEL_DIR

Dense BGE-M3 embedding: the first token's (CLS) hidden state, L2-normalized. Each
text is embedded alone. The sha256 of every model file is recorded in the output.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

HERE = Path(__file__).resolve().parent
FILES = ('model.onnx', 'model.onnx_data', 'tokenizer.json')
CHUNK_SIZE = 320  # src/memory/chunks.mjs: a text this short is indexed as a single chunk
DIMENSIONS = 1024


def texts(corpus):
    contents = [c for f in corpus['facts'] + corpus['excluded'] for c in [*f.get('history', []), f['content']]]
    if any(len(c) > CHUNK_SIZE for c in contents):
        raise SystemExit('Corpus texts must fit one chunk; extend this script for longer facts.')
    return list(dict.fromkeys(contents + [q['query'] for q in corpus['queries']]))


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def dense(session, names, encoded):
    ids = np.array([encoded.ids], dtype=np.int64)
    feed = {'input_ids': ids, 'attention_mask': np.array([encoded.attention_mask], dtype=np.int64)}
    if 'token_type_ids' in names:
        feed['token_type_ids'] = np.zeros_like(ids)
    outputs = [np.asarray(o, dtype=np.float32) for o in session.run(None, {k: v for k, v in feed.items() if k in names})]
    # The official export returns sentence_embedding (already the dense vector) and token_embeddings; the dense
    # vector equals the normalized first-token (CLS) state, used only if an export lacks the pooled output.
    pooled = [o[0] for o in outputs if o.ndim == 2 and o.shape[-1] == DIMENSIONS]
    tokens = [o[0, 0] for o in outputs if o.ndim == 3 and o.shape[-1] == DIMENSIONS]
    if not pooled and not tokens:
        raise SystemExit('No 1024-dimensional output found in the ONNX model.')
    vector = (pooled or tokens)[0]
    return vector / np.linalg.norm(vector)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--model-dir', required=True, type=Path)
    parser.add_argument('--output', type=Path, default=HERE / 'vectors.bge-m3.json')
    args = parser.parse_args()
    missing = [name for name in FILES if not (args.model_dir / name).is_file()]
    if missing:
        raise SystemExit(f'Missing in --model-dir: {", ".join(missing)}')
    corpus_bytes = (HERE / 'corpus.json').read_bytes()
    tokenizer = Tokenizer.from_file(str(args.model_dir / 'tokenizer.json'))
    tokenizer.no_padding()
    tokenizer.enable_truncation(max_length=8192)
    session = ort.InferenceSession(str(args.model_dir / 'model.onnx'), providers=['CPUExecutionProvider'])
    names = {i.name for i in session.get_inputs()}
    vectors, longest = {}, 0
    for text in texts(json.loads(corpus_bytes)):
        encoded = tokenizer.encode(text)
        longest = max(longest, len(encoded.ids))
        vectors[text] = [round(float(v), 7) for v in dense(session, names, encoded)]
    output = {
        'label': 'BGE-M3', 'model': 'BAAI/bge-m3', 'runtime': f'onnxruntime {ort.__version__}, CPU, local',
        'pooling': 'CLS token, L2 normalized, one text per call', 'dimensions': DIMENSIONS, 'longest_text_tokens': longest,
        'model_files_sha256': {name: sha256(args.model_dir / name) for name in FILES},
        'corpus_sha256': hashlib.sha256(corpus_bytes).hexdigest(), 'vectors': vectors,
    }
    args.output.write_text(json.dumps(output, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(json.dumps({'texts': len(vectors), 'dimensions': DIMENSIONS, 'longest_text_tokens': longest, 'written': str(args.output.name)}))


if __name__ == '__main__':
    main()
