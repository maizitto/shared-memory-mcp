# Retrieval evaluation

## v2 suite: `npm run eval`

The current results table is in the [README](../README.md#retrieval-evals-v2).
This page describes how it is produced.

### Corpus

[`evals/retrieval/corpus.json` in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/corpus.json) holds 45 invented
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
[`results.json` in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/results.json) keeps the calibration grid,
per-split and per-category metrics and the IDs each mode returned for each
question. `npm run eval -- --check` reruns everything and fails if that file or
either README table differs.

### Embedding models

[`vectors.bge-m3.json` in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/vectors.bge-m3.json) holds BGE-M3,
the model of the cloud deployment, run locally from the official ONNX export in
`BAAI/bge-m3` (`onnx/model.onnx`, `onnx/model.onnx_data`, `tokenizer.json`):
one text per call, the dense `sentence_embedding` output, which is the
L2-normalized first-token (CLS) state. [`embed_bge_m3.py` in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/embed_bge_m3.py)
reproduces it with onnxruntime on a CPU and records the sha256 of each model
file in its output. The committed file was computed on 6 December 2026 on macOS
(arm64) with onnxruntime 1.31.0.

[`vectors.minilm.json` in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/vectors.minilm.json) holds the vectors
of `paraphrase-multilingual-MiniLM-L12-v2` at a pinned revision, from its
quantized ONNX export: one text per call, attention-mask mean pooling, L2
normalization. [`embed_minilm.py` in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/embed_minilm.py) reproduces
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

## Local default search (with partial-word fallback)

The local runtime (`local/runtime.mjs`) sets `defaultSearchMode: "lexical"` and
`localSearch: true`, which passes `partialFallback: true` to `searchFacts` with
exact-ID lookup on. When strict whole-word BM25 (plus exact/mentioned IDs)
returns nothing, a second pass over a fresh canonical snapshot returns up to
three facts matching at least one content word, marked `match: "partial"`.

### Method

- **v2 suite (`evals/retrieval/run.mjs`)**: adds the `local-default` row
  (`mode: "lexical"`, `exactLookup: true`, `partialFallback: true`) and checks
  derived lexical-index parity against the canonical scan. Existing rows,
  thresholds and paired comparisons are unchanged.
- **Holdout v3 (`evals/retrieval/v3/local-default.mjs`)**: runs the same
  local default and a no-fallback control (`partialFallback: false`) on
  `corpus-v3.json` (150 facts) and `holdout-v3.json` (180 questions). No
  embeddings are used; `build()` receives a constant vector solely to satisfy
  the index job, which lexical search never reads. The control must match the
  published `hybrid:embeddings-unavailable` ("Fallback") row in
  `evals/retrieval/v3/observations.json` question for question.
  `evals/retrieval/v3/local-default.json` records input SHA-256 hashes,
  summaries (reusing `measure` from `evals/retrieval/v3/report.mjs`) and
  per-question IDs. `npm run eval -- --write` and `--check` regenerate and
  verify both the v3 JSON and the summary block in `README.md` / `README.it.md`.

### Results

| Set | Mode | Recall@1 | Recall@3 | Recall@3 95% CI | MRR@5 | Abstained | Abstention Wilson 95% CI | Partial-match queries | Leaked |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v2 development (27) | Exact + BM25 (no fallback) | 0.591 | 0.591 | – | 0.591 | 3/5 | – | 0 | 0 |
| v2 development (27) | Local default (+ partial words) | 0.636 | 0.682 | – | 0.659 | 1/5 | – | 9 (7 ans, 2 no-ans) | 0 |
| v2 holdout (27) | Exact + BM25 (no fallback) | 0.636 | 0.636 | 0.430–0.803 | 0.636 | 4/5 | 0.376–0.964 | 0 | 0 |
| v2 holdout (27) | Local default (+ partial words) | 0.773 | 0.818 | 0.615–0.927 | 0.788 | 0/5 | 0.000–0.435 | 10 (6 ans, 4 no-ans) | 0 |
| holdout v3 (180) | Exact + BM25 (no fallback) | 0.215 | 0.215 | 0.145–0.306 | 0.219 | 44/52 | 0.725–0.920 | 0 | 0 |
| holdout v3 (180) | Local default (+ partial words) | 0.680 | 0.762 | 0.669–0.835 | 0.742 | 4/52 | 0.030–0.182 | 132 (92 ans, 40 no-ans) | 0 |

For v2 holdout, the Recall@3 interval is a two-sided Wilson 95% interval; for
holdout v3, it is the Bonferroni joint Wilson 95% interval described in the
README. On v2 holdout and holdout v3, the partial-word fallback raises recall@3
substantially (0.636 → 0.818 and 0.215 → 0.762) at the cost of abstention
(4/5 → 0/5 and 44/52 → 4/52): it almost always returns candidates, so results
marked `partial` can be unrelated. No leaks occurred.

### Limit

The partial-word fallback was already designed before this measurement, and
nothing was tuned on these questions. Evidence is native in-memory SQLite on
fictional data with simulated identity, not live user memory or cloud traffic.

### Telling useful partial results apart (negative result)

Partial results now show which words matched (`matched_words`, `query_words`);
ranking is unchanged. We also looked for a signal to drop the useless ones. On
the v2 corpus (`corpus.json`), 20 questions got a partial answer from word
search alone, without the ID lookup: 14 that have an answer and 6 that do not.
(The local default above has 19, because one of them is answered by its ID.) The
right fact was in the top three for 7 of the 20. Neither the score, the ratio to
the second result's score nor the number of matched words separated useful from
useless results, so no threshold was added. These 20 include rows marked
holdout, so they were only looked at, not used to tune anything. This was a
one-off check, not part of `npm run eval`.

## Local search with the built-in model

`evals/retrieval/v3/local-builtin.mjs` measures what `shared-memory embeddings on` gives: hybrid search with the
built-in model, minimum similarity 0.35 and the partial-word fallback, through the MCP `search_facts` tool, up to 5
results. It runs the v2 corpus (`corpus.json`) and holdout v3 on native in-memory SQLite with fictional data and
simulated identity. Before switching the model on, the script checks that the same path gives the recorded word-only
results question for question.

The holdout questions had already been seen in earlier measurements. 0.35 is the threshold already used for Ollama,
not one tuned here. The MiniLM rows elsewhere in this repository use precomputed vectors and a 0.45 threshold, so
they are a different measurement.

| Set | Mode | Recall@1 | Recall@3 | Recall@3 95% CI | MRR@5 | Abstained | Abstention Wilson 95% CI | Partial-match queries | Leaked |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v2 development (27) | Words only (local default) | 0.636 | 0.682 | – | 0.659 | 1/5 | – | 9 | 0 |
| v2 development (27) | Built-in model | 0.955 | 0.955 | 0.782–0.992 | 0.955 | 1/5 | 0.036–0.624 | 2 | 0 |
| v2 holdout (27) | Words only (local default) | 0.773 | 0.818 | 0.615–0.927 | 0.788 | 0/5 | 0.000–0.435 | 10 | 0 |
| v2 holdout (27) | Built-in model | 0.818 | 0.864 | 0.667–0.953 | 0.841 | 0/5 | 0.000–0.435 | 4 | 0 |
| holdout v3 (180) | Words only (local default) | 0.680 | 0.762 | 0.669–0.835 | 0.742 | 4/52 | 0.030–0.182 | 132 | 0 |
| holdout v3 (180) | Built-in model | 0.828 | 0.945 | 0.881–0.976 | 0.915 | 3/52 | 0.020–0.156 | 7 | 0 |

Intervals are computed as in the tables above (joint Wilson for holdout v3).

Questions where the built-in model scored better or worse than the word-only default (ties omitted):

| Set | Recall@1 | Recall@3 | Reciprocal rank | Abstention |
| --- | ---: | ---: | ---: | ---: |
| v2 development | 7 better, 0 worse | 6 better, 0 worse | 7 better, 0 worse | 0 better, 0 worse |
| v2 holdout | 2 better, 1 worse | 2 better, 1 worse | 2 better, 2 worse | 0 better, 0 worse |
| holdout v3 | 25 better, 5 worse | 29 better, 5 worse | 34 better, 5 worse | 0 better, 1 worse |

The gain is large on holdout v3 and small on the v2 holdout (22 answerable questions, overlapping intervals).
Abstention does not improve: almost every question without an answer still returns something.

`local-builtin.json` records the input SHA-256 hashes, the model fingerprint, each question's result IDs and match
type, and the metrics. No vectors are stored.

```sh
node --experimental-sqlite evals/retrieval/v3/local-builtin.mjs --check
node --experimental-sqlite evals/retrieval/v3/local-builtin.mjs --write --models-dir DIR
```

`--check` needs no model or network: it recomputes the metrics from the recorded results, checks the hashes and the
fingerprint, and compares the numbers quoted in [local.md](local.md), `README.md` and `README.it.md`. It does not
rerun the search, so a change in search code needs a new `--write`. `--write` needs the model installed
(`--models-dir` defaults to the folder `embeddings on` uses).

## Offline abstention experiments (not promoted)

`npm run eval:abstention -- --check` evaluates the actual opt-in `abstention-v1` search path, including
offline-gate and derived-index parity. Its historical checks are unchanged: v3 Recall@3 drops from 0.9961
to 0.8672, which fails the historical recall guard, even though abstention rises from 20/52 to 28/52.
Neither experiment below is imported by the runtime. They do not alter grants, canonical hydration,
exact-ID handling, dependencies or Worker code. Evidence is from native in-memory SQLite with fictional
data, fixture vectors and simulated identity; not live inference or a cloud observation.

The independent fictional corpus was expanded in [calibration/corpus.json in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/calibration/corpus.json)
with paired positive and hard-negative questions: the same topic/entity asking a present property versus a
different or absent property, across Italian, French, Spanish and German, with typos, short and indirect prompts.
Topics are split before any choice: calibration uses `harbor, ridge, verde, lantern, orchard` (47 questions:
25 answerable, 22 negative); validation uses the unseen topics `vesper, mira, quill, tamsin` (40 questions: 20
answerable, 20 negative). BGE-M3 vectors are precomputed in `calibration/vectors.bge-m3.json` with the same
pinned model hashes as the published fixtures; labels and text were frozen before any vector or search run, and
Holdout v3 facts/questions were never read for tuning. Holdout v3 has only its `holdout-v3` split, so it provides
no development partition.

The support-score policy (`abstention-experiment-v1`) scores each non-exact candidate separately with relative
features instead of a weak-margin veto:

- semantic similarity and similarity above the query's median semantic score;
- normalised lexical support ratio when the lexical channel found the candidate;
- length-weighted informative query-term coverage and candidate-set IDF-weighted coverage (exact or one-edit
  typo matches for terms of at least five characters).

Candidates above the calibrated support threshold are kept; exact-ID candidates always pass. Selection is
deterministic over 4,032 grid policies, maximising mean per-topic abstention with zero recall loss in every
calibration topic. Validation was checked before the earlier final holdout measurement; on validation topics the
support policy kept Recall@3 at 1.000 (20/20) while abstaining 12/20 = 0.600 (Wilson 95% 0.387–0.781); the
pre-existing development-selected v1 policy kept 0.900 recall (18/20) with 13/20 abstention on the same topics.

Frozen policy SHA-256: `ee18547e8af9263e7ded7d390629d107274c0297ede039a82278033fbf1ce3a0`.

```json
{"supportThreshold":0.74,"supportSimilarityWeight":1,"supportInformativeWeight":0,"supportRareWeight":0.1,"supportLexicalWeight":0.05,"supportMarginWeight":1}
```

Previously recorded results (Hybrid BGE-M3, up to 5 results; baseline similarity threshold 0.5, no policy;
raw similarity 0.4 + frozen experiment policy). The isolated runner below replays this policy without
reselecting it:

| Set | Mode | Recall@3 | Abstained | Abstention Wilson 95% CI | Leaked |
| --- | --- | ---: | ---: | ---: | ---: |
| development v2 (27) | Baseline | 1.000 | 3/5 | 0.231–0.882 | 0 |
| development v2 (27) | Experiment | 0.864 | 4/5 | 0.376–0.964 | 0 |
| calibration v1 (47) | Baseline | 1.000 | 1/22 | 0.008–0.218 | 0 |
| calibration v1 (47) | Experiment | 1.000 | 14/22 | 0.430–0.803 | 0 |
| validation v1 (40) | Baseline | 1.000 | 0/20 | 0.000–0.161 | 0 |
| validation v1 (40) | Experiment | 1.000 | 12/20 | 0.387–0.781 | 0 |
| holdout v2 (27) | Baseline | 0.955 | 2/5 | 0.118–0.769 | 0 |
| holdout v2 (27) | Experiment | 0.773 | 4/5 | 0.376–0.964 | 0 |
| holdout v3 (180) | Baseline | 0.996 | 20/52 | 0.265–0.520 | 0 |
| holdout v3 (180) | Experiment | 0.875 | 30/52 | 0.442–0.701 | 0 |

The experiment is **not promoted**: although validation preserved recall with 60% abstention, the final
Holdout measurement fails the restored historical Recall@3 guards (holdout v2 0.773 and holdout v3 0.875, both
below baseline minus 10 points) and both additive targets (holdout v3 abstention 30/52 = 57.7% < 80%, Recall@3
0.875 < 0.95). Zero leaks hold. Neither the pre-existing runtime policy nor its historical checks or recorded
0.9 report have been changed. Limits: the
fictional calibration/validation topics are authored alongside the policy and do not cover the holdout
distribution; candidate-level lexical features cannot reliably distinguish all topical near misses from
answerable paraphrases, and Wilson intervals assume independent questions.

### Frozen answer-shape veto

[Answer-shape in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/experiments/answer-shape.mjs) asks a different question: does any of the
canonical retrieved texts contain the type of value or predicate the question asks for? For example, a count
needs a number near the counted noun; a price needs currency or explicit free/no-charge language. Some request
modifiers must occur in the same clause as the value. For supported yes/no predicates, an explicit negative
statement can be evidence just as a positive statement can. The veto preserves the original ranks and passes
exact IDs, unclassified constructions, and recognised compound questions unchanged. It neither finds additional
facts nor proves entailment, entity identity, or absence.

The calibration-only runner selected from 8,192 frame/modifier subsets, maximizing mean per-topic abstention
with no Recall@3 loss on any calibration topic. Ties prefer more total abstentions, then fewer active frames.
These are per-topic constraints on the same calibration set, not leave-one-topic-out training. The
[policy and implementation hash in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/experiments/answer-shape.json) were frozen before the
separate validation run; there was no reselection after validation or after the single aggregate holdout run.
Both baseline and veto use Hybrid BGE-M3, threshold 0.5, at most five results.

| Set | Baseline Recall@3 | Veto Recall@3 | Baseline abstained | Veto abstained (Wilson 95% CI) |
| --- | ---: | ---: | ---: | ---: |
| Calibration (47) | 1.0000 | 1.0000 | 1/22 | 18/22 (0.615–0.927) |
| Separate validation (40) | 1.0000 | 1.0000 | 0/20 | 8/20 (0.219–0.613) |
| Holdout v2 (27) | 0.9545 | 0.9545 | 2/5 | 2/5 (0.118–0.769) |
| Holdout v3 (180) | 0.9961 | 0.9414 | 20/52 | 29/52 (0.423–0.684) |

No measured leaks. The veto keeps the ungated v2 baseline but does not reproduce v1's 4/5 abstention on v2.
On v3 it improves the recall/abstention balance over the recorded experiments without reaching either
target: 0.9414 is below 0.95 and 29/52 is below 42/52 (stretch 45/52). It is not promoted. Calibration
overstates transfer: validation gained only 8 abstentions without recall loss, and v3 gained 9 at a cost of
7 full-recall equivalents on answerable queries (7/128). A valid answer can paraphrase an attribute or
omit the expected surface format; an unrelated candidate can also carry a value of the right type. Next:
evaluate relation–argument evidence (e.g. owner-approved typed attributes plus multilingual paraphrase
coverage) on independently authored topic splits and new holdouts before considering a runtime policy.

Reproduce without a model or network:

```sh
node --experimental-sqlite evals/retrieval/experiments/run.mjs calibration
node --experimental-sqlite evals/retrieval/experiments/run.mjs validation
node --experimental-sqlite evals/retrieval/experiments/run.mjs final
# Replay the earlier frozen support-score policy, not the runtime:
node --experimental-sqlite evals/retrieval/experiments/run.mjs final support-score
```

`final` prints aggregate results only and exits 1 if it misses the experimental targets. It is not a
replacement for the runtime's historical `npm run eval:abstention -- --check`.

## Answerability Engine prototype (0.9.1 work, isolated, not promoted)

An offline, deterministic, model-free **Answerability Engine** prototype was added on the 0.9.1 work line and
kept out of MCP, search, the Worker and every user-facing path. Contract, method, files and limits:
[answerability-engine.md in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/docs/answerability-engine.md). It consumes only already-authorized canonical candidates
and returns `supported | uncertain | abstained`; `uncertain` is neither a supported answer nor a correct
abstention. Diagnostics contain counts/frame names/reason keys only (no query/candidate text or IDs), and
`exact_id` candidates pass through unchanged. The future independent qualification protocol, schema and group
split (minimum 1,200 questions, blind split sealed, not generated here) are in
[answerability-benchmark-protocol.md in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/docs/answerability-benchmark-protocol.md).

Calibration/validation measurements use only the topic-disjoint splits of
[calibration/corpus.json in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/calibration/corpus.json) and their committed BGE-M3 vectors; Holdout
v2/v3 were not opened or rerun for tuning. Existing frozen support-score and answer-shape policies were replayed
only on those allowed splits with their unchanged frozen hashes. Evidence is native in-memory SQLite with
fictional data, fixture vectors and simulated identity (not live inference or cloud).

Strict metrics: effective supported Recall@3 counts only `status: "supported"` candidates (uncertain/abstained get
zero recall); correct abstention counts only `status: "abstained"` on no-answer questions; uncertain is reported
separately. Frozen engine policy hash: `6abf04e0ec5263eace5526fbc04dc16eb5da82effa766e3fa2e8b29e7ede5f8e`.

| Split | Method | Effective Recall@3 | Correct abstention | Uncertain | False positives | Leaks |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Calibration (47: 25/22) | Hybrid baseline | 1.000 | 1/22 (0.045) | 0 | 21 | 0 |
| Calibration | Frozen support-score | 1.000 | 14/22 (0.636) | 0 | 8 | 0 |
| Calibration | Frozen answer-shape | 1.000 | 18/22 (0.818) | 0 | 4 | 0 |
| Calibration | Answerability Engine | 1.000 | 22/22 (1.000) | 0 | 0 | 0 |
| Validation (40: 20/20) | Hybrid baseline | 1.000 | 0/20 (0.000) | 0 | 20 | 0 |
| Validation | Frozen support-score | 1.000 | 12/20 (0.600) | 0 | 8 | 0 |
| Validation | Frozen answer-shape | 1.000 | 8/20 (0.400) | 0 | 12 | 0 |
| Validation | Answerability Engine | 0.700 | 19/20 (0.950) | 2 answerable / 0 negative | 1 | 0 |

Calibration meets both combined targets (100% abstention, 1.000 supported Recall@3, zero leaks). Topic-disjoint
validation reaches 95% abstention but only **0.700 effective Recall@3** (14/20 answerable supported; 2 answerable
uncertain; 4 answerable abstained; 1 negative false positive; 6 false negatives; zero leaks), so the combined
targets are **not met** and the prototype is **not promoted**. Validation is topic-disjoint but not an
independent blind benchmark. Reproduce: `node --experimental-sqlite evals/retrieval/experiments/answerability-run.mjs calibration --check`
and `... validation --check`.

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
