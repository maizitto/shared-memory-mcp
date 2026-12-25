# Reproduce holdout v3 and the scale experiment

The approved inputs are the 150 facts in [corpus-v3.json](../corpus-v3.json) and the 180 questions and relevance labels in [holdout-v3.json](../holdout-v3.json). Commit 4ea1e3c introduced the two files before retrieval. Commit 171828c recorded the final 40 assistant-written, owner-reviewed questions. The owner subsequently approved all labels. All 180 remain in the measurement, including questions with partial recall, empty output, or unexpected candidates.

## Check the published report offline

From the repository root run `npm run eval -- --check`. The command checks the original eval from scratch, regenerates the new statistics in memory from the frozen per-question observations, and reruns the lexical-only local default measurement ([local-default.mjs](local-default.mjs)) against [local-default.json](local-default.json). It verifies input and vector hashes. `npm run eval -- --write` updates the tables and `local-default.json` from the same sources. Neither operation repeats the embedding-based holdout search.

`local-default.mjs` runs `mode: "lexical"` with exact IDs and `partialFallback: true` (plus a `partialFallback: false` control that must match `observations.json`'s `hybrid:embeddings-unavailable` row per question). No embeddings are read; `build()` passes a constant vector solely for its index job. Run it standalone with `node --experimental-sqlite evals/retrieval/v3/local-default.mjs --check`.

## Reproduce the measurement independently

Use a separate checkout with Node 22.22.x and the pinned npm dependencies. The committed model fixtures suffice for measurement. Move its existing `evals/retrieval/v3/observations.json` aside, then run:

```sh
node --experimental-sqlite evals/retrieval/v3/experiment.mjs
npm run eval -- --write
```

The runner refuses to replace an existing observation file. It first compares every ranked ID, method and degradation flag with the seven published modes on the original 54 questions. For this control, the original inputs are distributed across 15-fact SQLite shards. It then measures the original questions with 500 distractors and the approved 180 questions at 150 and 650 facts. The 45 original facts and 150 fresh facts have different answer keys. Each scale comparison adds exactly the same distractors to its own baseline. The 45-fact control includes four additional ineligible records. Corrections enter through the normal ledger in both sets.

Scores use five candidates per question, the published thresholds, equal weight per answerable question, and zero results for successful abstention. The original 45-fact columns come directly from the published report. The README documents the confidence interval calculation. The per-question file records every returned ID, version, method and fallback status. The scale experiment pools complete canonical reads across local shards and ranks once globally with the original retrieval code. Its scope is offline ranking beyond the service's single-collection limit.

## Regenerate the new embeddings

The fixed-seed generator is [distractors.mjs](../distractors.mjs). The [inspection table](distractor-review.md) lists the detail checked for every question before measurement. To emit the 500 generated records alone, run `node evals/retrieval/distractors.mjs`.

To reproduce vectors, use Python 3.11+ with NumPy, ONNX Runtime and tokenizers. The new fixtures record their CPU runtime. The two commands below can download missing public model files and verify their hashes. An existing model directory can also be used offline by omitting `--download`.

```sh
node evals/retrieval/v3/prepare.mjs > /tmp/shared-v3-embedding-input.json
python evals/retrieval/embed_bge_m3.py --download --model-dir /tmp/bge-m3 --corpus /tmp/shared-v3-embedding-input.json --output evals/retrieval/v3/bge-m3.json
python evals/retrieval/embed_minilm.py --download --model-dir /tmp/minilm --corpus /tmp/shared-v3-embedding-input.json --output evals/retrieval/v3/minilm.json
```

The new fixtures cover current and superseded v3 fact text, the v3 questions and the distractors. Original facts and questions use their existing committed vectors. No provider inference, deployment, recalibration or model selection is performed.
