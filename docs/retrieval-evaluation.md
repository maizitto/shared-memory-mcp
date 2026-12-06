# Retrieval evaluation

## v2 suite: `npm run eval`

The current results table is in the [README](../README.md#retrieval-evals-v2).
This page describes how it is produced.

### Corpus

[`evals/retrieval/corpus.json`](../evals/retrieval/corpus.json) holds 45 invented
facts about fictional projects, teams and preferences, written in English. Two
have a corrected history, so an obsolete version exists. Four more must never be
returned: one deleted, one valid only from 2999, one expired in 2021 and one
stored by another owner under the same collection name.

54 questions are labelled with the IDs of the facts that answer them, in seven
categories:

| Category | Questions | What it tests |
| --- | ---: | --- |
| `exact_id` | 6 | The question is a fact ID |
| `id_mention` | 6 | A natural question that mentions a fact ID |
| `keyword` | 10 | Distinctive words or codes shared with the fact |
| `paraphrase` | 12 | Same meaning, few or no shared words |
| `cross_lingual` | 6 | An Italian question about an English fact |
| `correction` | 4 | Only the current version of a corrected fact may come back |
| `no_answer` | 10 | No visible current fact answers it; four target the hidden facts above |

Each category is split in half between `development` and `holdout`. The corpus
and labels were committed before the first evaluation run; see the history of
that file. The `id_mention` questions were written together with the feature
they test.

### Procedure

1. A new in-memory SQLite ledger (the same schema as D1) receives every fact
   through `proposeFact`, owner `approveProposal` and `commitProposal`.
2. The durable index jobs embed every version from committed vectors; the
   derived lexical statistics are built too.
3. For each embedding model, the similarity threshold is chosen on the
   **development** questions only, over the grid 0.20–0.80 in steps of 0.05.
   The objective is the mean of recall@3 and the no-answer abstention rate;
   ties go to the higher MRR, then to the stricter threshold. The grid and
   rule were fixed before the first run.
4. Every mode answers every question with at most five results. Rows:
   - **Exact ID only**: `mode: "exact"`.
   - **BM25 only** and **Embeddings only**: `lexical` and `semantic` with the
     server option `exactLookup: false`, so each channel is measured alone.
     Clients cannot turn the exact channel off.
   - **Hybrid**: `mode: "hybrid"` as a client calls it: exact IDs, BM25 and
     embeddings with reciprocal-rank fusion.
   - **Hybrid, embeddings unavailable**: the same call while the embedder
     fails. The run aborts if any non-ID answer is not marked
     `method: "lexical"`, `degraded: true`.
5. BM25 and hybrid are also run against the derived D1 lexical index; the run
   aborts unless it ranks exactly like the canonical scan.

### Metrics

- **Recall@k**: share of the relevant facts in the first k results, averaged
  over answerable questions.
- **MRR**: mean of 1 / rank of the first relevant result within five; zero if
  none.
- **No-answer abstention**: no-answer questions that returned nothing.
- **Leaked**: results that are hidden facts or obsolete versions, over all
  questions. Any non-zero value is a bug.

On this corpus a fact that is found is almost always ranked first, so recall@1,
recall@3 and MRR nearly coincide. The difference between modes is whether the
fact is found at all.

The run is deterministic: no timings, no dates, ties broken by fact ID.
[`results.json`](../evals/retrieval/results.json) keeps the calibration grid,
per-split and per-category metrics and the IDs each mode returned for each
question. `npm run eval -- --check` reruns everything and fails if that file or
either README table differs.

### Embedding models

[`vectors.bge-m3.json`](../evals/retrieval/vectors.bge-m3.json) holds BGE-M3,
the model of the cloud deployment, run locally from the official ONNX export in
`BAAI/bge-m3` (`onnx/model.onnx`, `onnx/model.onnx_data`, `tokenizer.json`):
one text per call, the dense `sentence_embedding` output, which is the
L2-normalized first-token (CLS) state. [`embed_bge_m3.py`](../evals/retrieval/embed_bge_m3.py)
reproduces it with onnxruntime on a CPU and records the sha256 of each model
file in its output. The committed file was computed on 6 December 2026 on macOS
(arm64) with onnxruntime 1.31.0.

[`vectors.minilm.json`](../evals/retrieval/vectors.minilm.json) holds the vectors
of `paraphrase-multilingual-MiniLM-L12-v2` at a pinned revision, from its
quantized ONNX export: one text per call, attention-mask mean pooling, L2
normalization. [`embed_minilm.py`](../evals/retrieval/embed_minilm.py) reproduces
them after downloading the two pinned files; it checks their sha256.

The cloud deployment serves BGE-M3 through Workers AI, whose numerics can differ
slightly from a local CPU run. To measure that service on the same corpus, an
operator can run, in their own account:

```sh
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node evals/retrieval/embed-workers-ai.mjs --confirm
npm run eval -- --write
```

The helper sends only the ~100 fictional texts and questions in the corpus,
checks every vector like the Worker adapter does and writes
`vectors.bge-m3-workers-ai.json`. The eval adds an embeddings row and a hybrid row for every
`vectors.*.json` file, each with its own development-chosen threshold.

### Limits

- Small and fictional; one author wrote facts, questions and labels.
- It measures this code on this corpus, not retrieval quality in general and not
  on any real memory.
- The local cosine search stands in for Vectorize, and a local ONNX run of
  BGE-M3 stands in for Workers AI until the optional helper is run.
- Thresholds are chosen on 27 development questions; a deployment should choose
  its own on its own data.
- No latency, CPU, database-operation or cost measurement.

## v1 runner: `npm run evaluate:retrieval`

Run an offline comparison without an account, live model or personal data:

```sh
npm run evaluate:retrieval
```

It builds a new native SQLite ledger with six fictional facts, approves them
through the simulated reviewer, indexes their precomputed MiniLM vectors and
runs the same five labelled queries through lexical, semantic and hybrid search.
Four queries have expected fact IDs and one has no approved relevant fact.

The output reports hit@3, mean reciprocal rank within the first three results,
negative queries receiving candidates, result IDs and local elapsed time.
Hit/MRR average over positive queries only; negative outcomes are separate. No
fact/query text is printed. Timing includes local fixture lookup and an in-memory
vector substitute; it measures neither inference/network latency nor cloud cost.

### Current development-fixture observation

With the committed 384-dimensional MiniLM fixture and fixed, uncalibrated
similarity threshold 0.5:

| Mode | Relevant fact in top 3 | MRR@3 | Negative queries with candidates |
| --- | --- | --- | --- |
| Lexical | 3 / 4 | 0.75 | 0 / 1 |
| Semantic | 2 / 4 | 0.50 | 0 / 1 |
| Hybrid | 3 / 4 | 0.75 | 0 / 1 |

On these examples hybrid adds no observed retrieval benefit and semantic alone
misses more labelled queries. The dataset is tiny and already used in development;
there is no held-out or representative-corpus quality claim. These are MiniLM
results, not BGE-M3 results. Do not tune to these five questions and call the
result a general benchmark. Lexical remains the basic configuration.

### Evaluate a corpus you explicitly choose

The runner accepts a labelled JSON dataset and matching precomputed vectors:

```sh
npm run evaluate:retrieval -- --dataset /PRIVATE/dataset.json --vectors /PRIVATE/vectors.json
```

Dataset shape:

```json
{
  "facts": [{ "id": "fact-001", "content": "Fictional approved fact text" }],
  "queries": [{ "id": "query-001", "query": "A question", "relevant": ["fact-001"] }],
  "min_similarity": 0.5
}
```

The vectors file uses the committed fixture format: `model`, `dimensions` and a
`vectors` object mapping every fact/query text to an array of that dimension.
Use one model/index convention throughout. There are at most 200 facts and 200
queries in this runner. An empty `relevant` array labels a negative query.

Choose neutral IDs: output includes query/result IDs. Sensitive datasets and
embeddings belong outside the repository. The command reads only explicit files;
it does not scan, import or label personal memory. An operator must separately
authorize any provider inference used to prepare new vectors.

For a useful evaluation, select representative exact-word, paraphrase, ambiguous,
correction and no-answer queries. Label relevance before seeing the results;
separate tuning from held-out questions. Record corpus/model/version, threshold,
result limit and failures. Measure actual cloud latency, CPU, database operations
and provider usage separately. Better retrieval must justify those costs and the
extra components in the intended use case.
