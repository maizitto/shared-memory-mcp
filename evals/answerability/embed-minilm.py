"""Compute real committed MiniLM vectors for an Answerability benchmark split.

Offline only: no download, no network. It verifies the pinned model file hashes
before running local onnxruntime on the CPU. Each fact version and query is
embedded alone (attention-mask mean pooling, L2 normalization), matching the
published retrieval eval fixture recipe.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

REPOSITORY = 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'
REVISION = 'e8f8c211226b894fcb81acc59f3b34ba3efd5f42'
PINS = {
    'model.onnx': ('onnx/model_qint8_arm64.onnx', '783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672'),
    'tokenizer.json': ('tokenizer.json', '2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8'),
}


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def texts(dataset):
    contents = []
    for fact in dataset['facts']:
        for text in [*fact.get('history', []), fact['content']]:
            if len(text) > 320:
                raise SystemExit('Fact text longer than one chunk; extend the embedding recipe first.')
            contents.append(text)
    for query in dataset['queries']:
        contents.append(query['query'])
    return list(dict.fromkeys(contents))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--model-dir', required=True, type=Path)
    parser.add_argument('--dataset', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    for name, (_, expected) in PINS.items():
        target = args.model_dir / name
        if not target.is_file():
            raise SystemExit(f'Missing local model file: {target}')
        actual = digest(target)
        if actual != expected:
            raise SystemExit(f'Unexpected model digest for {name}: {actual}')
    raw = args.dataset.read_bytes()
    dataset = json.loads(raw)
    tokenizer = Tokenizer.from_file(str(args.model_dir / 'tokenizer.json'))
    tokenizer.enable_truncation(max_length=128)
    session = ort.InferenceSession(str(args.model_dir / 'model.onnx'), providers=['CPUExecutionProvider'])
    vectors, longest = {}, 0
    for text in texts(dataset):
        encoded = tokenizer.encode(text)
        longest = max(longest, len(encoded.ids))
        if len(encoded.ids) >= 128:
            raise SystemExit('A benchmark text was truncated at 128 tokens.')
        ids = np.array([encoded.ids], dtype=np.int64)
        mask = np.array([encoded.attention_mask], dtype=np.int64)
        hidden = session.run(None, {'input_ids': ids, 'attention_mask': mask, 'token_type_ids': np.zeros_like(ids)})[0]
        weights = mask[..., None].astype(np.float32)
        pooled = (hidden * weights).sum(1) / weights.sum(1)
        vector = pooled[0] / np.linalg.norm(pooled[0])
        vectors[text] = [round(float(v), 7) for v in vector]
    output = {
        'label': 'MiniLM-L12', 'model': REPOSITORY.split('/')[1], 'repository': REPOSITORY, 'revision': REVISION,
        'onnx_file': PINS['model.onnx'][0], 'runtime': f'onnxruntime {ort.__version__}, CPU, local; no network',
        'pooling': 'attention-mask mean, L2 normalized, one text per call',
        'model_files_sha256': {name: digest(args.model_dir / name) for name in PINS},
        'dimensions': len(next(iter(vectors.values()))), 'longest_text_tokens': longest,
        'corpus_sha256': hashlib.sha256(raw).hexdigest(), 'vectors': vectors,
    }
    args.output.write_text(json.dumps(output, ensure_ascii=False, separators=(',', ':')) + '\n')
    print(json.dumps({'texts': len(vectors), 'dimensions': output['dimensions'], 'longest_text_tokens': longest,
                      'corpus_sha256': output['corpus_sha256'], 'output': str(args.output)}))


if __name__ == '__main__':
    main()
