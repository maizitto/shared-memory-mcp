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

from model_files import digest, prepare

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

HERE = Path(__file__).resolve().parent
PINS = {
    'model.onnx': ('onnx/model.onnx', 'f84251230831afb359ab26d9fd37d5936d4d9bb5d1d5410e66442f630f24435b'),
    'model.onnx_data': ('onnx/model.onnx_data', '1eebfb28493f67bba03ce0ef64bfdc7fc5a3bd9d7493f818bb1d78cd798416b4'),
    'tokenizer.json': ('tokenizer.json', '21106b6d7dab2952c1d496fb21d5dc9db75c28ed361a05f5020bbba27810dd08'),
}
CHUNK_SIZE = 320  # src/memory/chunks.mjs: a text this short is indexed as a single chunk
DIMENSIONS = 1024


def texts(corpus):
    contents = [c for f in corpus['facts'] + corpus['excluded'] for c in [*f.get('history', []), f['content']]]
    if any(len(c) > CHUNK_SIZE for c in contents):
        raise SystemExit('Corpus texts must fit one chunk; extend this script for longer facts.')
    return list(dict.fromkeys(contents + [q['query'] for q in corpus['queries']]))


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
    parser.add_argument('--download', action='store_true', help='Fetch missing public model files with pinned hashes.')
    parser.add_argument('--download-only', action='store_true', help='Verify model files and exit before inference.')
    parser.add_argument('--corpus', type=Path, default=HERE / 'corpus.json')
    args = parser.parse_args()
    prepare(args.model_dir, 'BAAI/bge-m3', 'main', PINS, args.download)
    if args.download_only:
        return
    if args.corpus.resolve() != (HERE / 'corpus.json').resolve() and args.output.resolve() == parser.get_default('output').resolve():
        parser.error('Supply a separate --output for a new corpus.')
    corpus_bytes = args.corpus.read_bytes()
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
        'model_files_sha256': {name: digest(args.model_dir / name) for name in PINS},
        'corpus_sha256': hashlib.sha256(corpus_bytes).hexdigest(), 'vectors': vectors,
    }
    args.output.write_text(json.dumps(output, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(json.dumps({'texts': len(vectors), 'dimensions': DIMENSIONS, 'longest_text_tokens': longest, 'written': str(args.output.name)}))


if __name__ == '__main__':
    main()
