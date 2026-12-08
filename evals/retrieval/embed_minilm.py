"""Regenerate the committed MiniLM vectors for the retrieval eval corpus.

Optional: `npm run eval` reads the committed vectors and needs neither Python nor
the model. Run this only to check or reproduce those vectors:

    pip install onnxruntime==1.31.0 tokenizers==0.23.3 numpy
    # download the two pinned files listed in PINS into MODEL_DIR, then:
    python evals/retrieval/embed_minilm.py --model-dir MODEL_DIR

Each text is embedded alone (no padding), mean-pooled over the attention mask and
L2-normalized. Nothing is sent over the network.
"""
import argparse
import hashlib
import json
from pathlib import Path

from model_files import prepare

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

HERE = Path(__file__).resolve().parent
REPOSITORY = 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'
REVISION = 'e8f8c211226b894fcb81acc59f3b34ba3efd5f42'
PINS = {
    # local name: (file in the model repository at REVISION, sha256)
    'model.onnx': ('onnx/model_qint8_arm64.onnx', '783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672'),
    'tokenizer.json': ('tokenizer.json', '2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8'),
}
CHUNK_SIZE = 320  # src/memory/chunks.mjs: a text this short is indexed as a single chunk


def texts(corpus):
    facts = corpus['facts'] + corpus['excluded']
    contents = [c for f in facts for c in [*f.get('history', []), f['content']]]
    for content in contents:
        if len(content) > CHUNK_SIZE:
            raise SystemExit('Corpus texts must fit one chunk; extend this script for longer facts.')
    return list(dict.fromkeys(contents + [q['query'] for q in corpus['queries']]))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--model-dir', required=True, type=Path)
    parser.add_argument('--output', type=Path, default=HERE / 'vectors.minilm.json')
    parser.add_argument('--download', action='store_true', help='Fetch missing public model files with pinned hashes.')
    parser.add_argument('--download-only', action='store_true', help='Verify model files and exit before inference.')
    parser.add_argument('--corpus', type=Path, default=HERE / 'corpus.json')
    args = parser.parse_args()
    prepare(args.model_dir, REPOSITORY, REVISION, PINS, args.download)
    if args.download_only:
        return
    if args.corpus.resolve() != (HERE / 'corpus.json').resolve() and args.output.resolve() == parser.get_default('output').resolve():
        parser.error('Supply a separate --output for a new corpus.')
    corpus_bytes = args.corpus.read_bytes()
    tokenizer = Tokenizer.from_file(str(args.model_dir / 'tokenizer.json'))
    tokenizer.enable_truncation(max_length=128)
    session = ort.InferenceSession(str(args.model_dir / 'model.onnx'), providers=['CPUExecutionProvider'])
    vectors, longest = {}, 0
    for text in texts(json.loads(corpus_bytes)):
        encoded = tokenizer.encode(text)
        longest = max(longest, len(encoded.ids))
        ids = np.array([encoded.ids], dtype=np.int64)
        mask = np.array([encoded.attention_mask], dtype=np.int64)
        hidden = session.run(None, {'input_ids': ids, 'attention_mask': mask, 'token_type_ids': np.zeros_like(ids)})[0]
        weights = mask[..., None].astype(np.float32)
        pooled = (hidden * weights).sum(1) / weights.sum(1)
        vector = pooled[0] / np.linalg.norm(pooled[0])
        vectors[text] = [round(float(v), 7) for v in vector]
    if longest >= 128:
        raise SystemExit('A text was truncated at 128 tokens.')
    output = {
        'label': 'MiniLM-L12', 'model': REPOSITORY.split('/')[1], 'repository': REPOSITORY, 'revision': REVISION,
        'onnx_file': PINS['model.onnx'][0], 'pooling': 'attention-mask mean, L2 normalized, one text per call',
        'dimensions': len(next(iter(vectors.values()))), 'longest_text_tokens': longest,
        'corpus_sha256': hashlib.sha256(corpus_bytes).hexdigest(), 'vectors': vectors,
    }
    args.output.write_text(json.dumps(output, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(json.dumps({'texts': len(vectors), 'dimensions': output['dimensions'], 'longest_text_tokens': longest}))


if __name__ == '__main__':
    main()
