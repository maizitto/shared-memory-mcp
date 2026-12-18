# Answerability benchmark infrastructure (0.9.1 work, development/validation only)

Status: **infrastructure, deterministic development/validation datasets, diagnostic comparison and an exploratory local multilingual cross-encoder follow-up implemented; independent blind split not authored and not present; no promotion.** This page complements the design-only [independent benchmark protocol](answerability-benchmark-protocol.md). The blinded qualification exercise still requires a separate author and reviewer team as described there.

**Independent review 0.9.1 status — archival, not promotion.** The independent review (*Shared Memory - Opus -
Independent Review 1.0*, sections 5–7 and 16) found that the synthetic generator and the Structured CE
experiment built on it do not support generalizable promotion claims. Structured CE is archived as isolated
research and is not promoted; the benchmark development/validation numbers remain diagnostic development
evidence, not an independent qualification. Opus-reported evidence and actual isolated replication are kept
separate below.

## Independent review findings and archival (0.9.1)

### Reported by Opus (independent review and its probe artifacts; not re-run here)

- **Failed cross-generator transfer** of the frozen Structured CE model on the **old development split**
  documented in this file (300 queries: 156 supported, 128 abstained, 16 uncertain): effective Recall@3
  **0.599** (`0.5993589`), correct abstention **125/128** (`0.9766`), uncertain recognized **7/16**, false
  positives 3, false negatives 64, leaks 0. On the same split hybrid retrieval without a gate reached Recall@3
  **0.942**, abstention 13/128, uncertain 0/16, FP 115 / FN 14, leaks 0; **rule-only** (no learned model)
  reached Recall@3 **0.545** (`0.5449`), abstention **128/128**, uncertain **7/16**, FP 0 / FN 74, leaks 0.
  The reviewer notes this old development split is published and part of the base Soft CE features were designed
  on it, so even the transfer figure is optimistic; no rules were derived from it.
- **New synthetic development rule-only baseline**: Recall@3 **0.9375**, correct abstention **126/126**, uncertain
  **16/16** on Structured CE's 350-query fixture. The reviewer's paraphrase/conflict probe (6 fictional entities,
  simulated uniform retrieval; questions burned) found template control 72/72 supported and 18/18 negative
  abstained, but paraphrased questions only 24/78 (31%) supported and natural-fact paraphrases 14/84 (17%),
  realistic negatives 78/78 abstained, natural conflicts 0/12 `uncertain` (6 confident wrong `supported`), and
  generator answerable-negatives 0/12. The control rules out retrieval simulation as the cause.
- **Generator bias / indirect leakage**: the review found the Structured CE lexicon contains current-generator
  and historical-generator vocabulary (e.g. “reperti”, “late fee”, “suspend”), colours, street suffixes,
  qualifiers, units and frames; the synthetic suite contains 42 query template families (1 uncertain) and about
  13 fact sentence structures (25 strings after masking entities/numbers). Group folds separate entity groups,
  not template writing patterns, so every template family appears across folds. No direct gold-label/ID/category
  feature leakage was found in feature code, but indirect vocabulary/template leakage and fixture iteration with
  the model visible are present. “0 leak” is guaranteed by retrieval, not by the engine; abstaining on almost
  everything outside the templates also inflates abstention. The historical benchmark generator is likewise
  programmatic and finite-template, so the answerability evidence is synthetic rather than natural-language
  entailment.
- **Non-independent ablations**: Structured CE's 72 configurations and component ablations are selected on
  grouped OOF thresholds over the same 350 development questions after family, feature, lexicon and rules were
  chosen with all questions visible. The nested estimate repeats only threshold/ridge/gate selection inside the
  `full` family; family/features/lexicon/rules are outside the nested loop. The pooled OOF frontier is a
  selection diagnostic, not an unbiased estimate, and the ablation rows do not independently prove component
  value (e.g. Constraint+Conflict has slightly higher pooled recall, 0.9832 vs 0.9784, while `full` was frozen
  by pre-registered family choice).
- **Archival and non-promotion decision**: stop promoting or externally communicating Structured CE
  (including 96.63% / 99.21% as general claims); keep it as archived research; keep the deterministic
  Answerability Engine and cross-encoder paths non-promoted and out of the 1.0 product claim; no blind split
  exists or is claimed; any future qualification requires independently authored blind fixtures and reviewers.
  The review also found the CE artifact's contribution marginal (~+3 recall points over rules on the synthetic
  data) relative to its ~0.75 GB memory/Python cost and batch-dependent logits.

### Actually replicated here (isolated, reproducible test)

The new [transfer replication test](../test/memory/answerability-transfer-replication.test.mjs) reads only the
committed fictional fixtures and existing repository modules; it does not execute the external probe scripts,
does not load the external CE model/Python, and does not modify validation/holdout/frozen markers. It reproduces
the no-model **rule-only** rule and the hybrid retrieval control:

| Replicated check | Recall@3 | Correct abstention | Uncertain recognized | FP / FN | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| Rule-only, new synthetic development (350 queries) | 0.9375 | 126/126 | 16/16 | 0 / 19 | 0 |
| Rule-only, old historical development (300 queries) | 0.5449 | 128/128 | 7/16 | 0 / 74 | 0 |
| Hybrid retrieval control, old historical development | 0.9423 | 13/128 | 0/16 | 115 / 14 | 0 |

These match the Opus-reported rule-only and hybrid control values and confirm the rule-only transfer drop
without external scripts. The frozen Structured CE transfer result (0.599) and the paraphrase/conflict probe
remain **Opus-reported only**, not replicated here, because they require the external Cross-Encoder/Python
environment or the external probe scripts. The burned probe questions must not be reused for future blind
benchmarks.

### Scope of this benchmark infrastructure after the review

The frozen development/validation files, vectors, freeze manifest, historical Holdout v2/v3 labels and
`results.json` are unchanged. This page documents the benchmark infrastructure and diagnostic development/
validation measurements; it does not promote Structured CE, the deterministic Answerability Engine or the
optional cross-encoder. Generator/authorship limits (finite templates, English-only facts, shared implementer
authorship, entity-group rather than template-family folds, no independent blind set) remain explicit in the
sections below and take precedence over any headline metric.

Everything here is isolated experiment code under `evals/answerability/` and tests under `test/memory/`. It does not change the runtime Answerability Engine policy, exact-ID handling, collection grants, canonical hydration, the public Worker, `search_facts`, MCP tools, Studio or historical retrieval evals. No npm dependency was added. The first frozen baseline (`results.json`) used committed precomputed MiniLM vectors and recorded no cross-encoder; the later authorized follow-up downloaded only two pinned public model files to a private temporary directory outside the repository and ran real local offline CPU cross-encoder inference in a separate `cross-encoder-results.json` without overwriting `freeze.json`, `results.json`, datasets, vectors or historical evals.

## Files

- [`evals/answerability/constants.mjs`](../evals/answerability/constants.mjs), [`lib.mjs`](../evals/answerability/lib.mjs): schema/format constants, quotas, canonical payload hashing, token/shingle similarity, deterministic PRNG.
- [`evals/answerability/schema.v1.json`](../evals/answerability/schema.v1.json): formal JSON Schema for the `shared-memory-answerability-benchmark-v1` dataset object.
- [`evals/answerability/validate.mjs`](../evals/answerability/validate.mjs): real validator and two automatic gold verifiers, contamination gate, cross-split gate and freeze manifest verification.
- [`evals/answerability/generate.mjs`](../evals/answerability/generate.mjs): deterministic generator for the authored development/validation splits (does not create or open a blind split).
- [`evals/answerability/dataset/development.json`](../evals/answerability/dataset/development.json), [`validation.json`](../evals/answerability/dataset/validation.json), [`gold-verification.json`](../evals/answerability/gold-verification.json), [`freeze.json`](../evals/answerability/freeze.json).
- [`evals/answerability/vectors/development.minilm.json`](../evals/answerability/vectors/development.minilm.json), [`validation.minilm.json`](../evals/answerability/vectors/validation.minilm.json): real local ONNX MiniLM vectors pinned to model file hashes (see [`embed-minilm.py`](../evals/answerability/embed-minilm.py)).
- [`evals/answerability/metrics.mjs`](../evals/answerability/metrics.mjs): strict aggregate metrics, Wilson intervals, deterministic group-cluster bootstrap, timing summary.
- [`evals/answerability/harness.mjs`](../evals/answerability/harness.mjs), [`run.mjs`](../evals/answerability/run.mjs): reproducible offline runner using native in-memory SQLite and the normal propose → approve → commit ledger path.
- [`evals/answerability/adapters/hybrid.mjs`](../evals/answerability/adapters/hybrid.mjs), [`cross-encoder.mjs`](../evals/answerability/adapters/cross-encoder.mjs), [`cross-encoder-helper.py`](../evals/answerability/adapters/cross-encoder-helper.py), [`cross-encoder-selection.mjs`](../evals/answerability/adapters/cross-encoder-selection.mjs): pure hybrid/cross-encoder helpers, strict local offline ONNX adapter with real batch/online scoring modes, and the pre-registered recall-first threshold selector.
- [`evals/answerability/run.mjs`](../evals/answerability/run.mjs), [`cross-encoder-run.mjs`](../evals/answerability/cross-encoder-run.mjs): baseline benchmark runner and separate two-stage development-calibration/validation follow-up runner.
- [`evals/answerability/results.json`](../evals/answerability/results.json): frozen deterministic baseline results plus separate non-deterministic latency/memory observations (historical; not overwritten by the follow-up).
- [`evals/answerability/cross-encoder-mmarco-mMiniLMv2.json`](../evals/answerability/cross-encoder-mmarco-mMiniLMv2.json), [`cross-encoder-calibration.json`](../evals/answerability/cross-encoder-calibration.json), [`cross-encoder-results.json`](../evals/answerability/cross-encoder-results.json): pinned model metadata/manifest with the development-selected threshold, frozen development-only calibration record with the full threshold grid, and separate exploratory validation comparison results.
- [`test/memory/answerability-benchmark.test.mjs`](../test/memory/answerability-benchmark.test.mjs): positive/negative validator, blind isolation, metrics and adapter tests.

## Schema and validator

The format is the protocol schema (`shared-memory-answerability-benchmark-v1`, version `1.0.0`). Each split file has `manifest`, `facts` and `queries` with neutral IDs; the manifest records `dataset_sha256` (SHA-256 of canonical sorted-key JSON of `{format, version, facts, queries}`), seed, split rule, authors, two reviewers, `frozen_at`, `engine_policy_frozen_sha256`, language/category quotas and nullable `blind_commitment_sha256`. The extra query field `template_family` is recorded so the validator can reject a template family spanning splits.

`node evals/answerability/validate.mjs` checks, failing closed:

1. exact format/version, manifest fields, payload hash, quotas, counts and allowed enums;
2. unique fact/query IDs, neutral ledger-safe IDs, valid dates/states, content length compatible with single-chunk fixture vectors;
3. group disjointness inside a file and across development/validation; every query references facts of its own group and split;
4. gold completeness: supported queries have non-empty required facts that exist, are current and are in the same group/split; abstained queries have no relevant/required facts; uncertain queries are marked ambiguous with at least two current conflicting facts; required ⊆ relevant; excluded facts exist, are same-group/split and hidden when used by eligibility; exact-ID queries mention their required ID; rationale does not leak hidden eligibility text;
5. **two automatic gold verifiers**: `auto-gold-structural-v1` checks completeness/consistency from annotations; `auto-gold-evidence-v1` independently checks rendered fact/query text (subject/value presence, typo tolerance, negated/restricted evidence cues, absent attributes/modifiers/entities, history-only past values, conflicting value signatures, eligibility hidden-only values and unknown subjects absent from the corpus);
6. duplicate and near-duplicate gate within a file (normalized token 4-gram Jaccard ≥ 0.82; intentional same-fact correction versions and verified conflicting ambiguity pairs are exempted from the fact near-duplicate rule, while exact duplicates are always rejected);
7. **contamination gate**: every fact text/version and query text is compared against prior published fictional corpora (`evals/retrieval/corpus.json`, `corpus-v3.json`, `holdout-v3.json`, calibration corpus, living-memory and evidence corpora); normalized-text identity or content-token 4-gram Jaccard ≥ 0.5 fails. Those prior files are only opened for hashing/shingles in this gate, never for authoring or tuning; no historical file is modified;
8. **blind isolation**: any fact/query with `split: "blind"` is rejected without an explicit `--blind` flag and a matching 64-hex commitment equal to both `manifest.blind_commitment_sha256` and the canonical payload hash. Non-blind files must not contain blind records. No blind file is created, searched or stored under `evals/answerability/dataset/`.

Cross-split validation rejects shared group IDs, fact/query IDs, template families and cross-split near-duplicates. The freeze manifest records raw file SHA-256, payload SHA-256, counts, quotas, seed, rule, engine policy hash and explicit `blind_commitment_sha256: null` with `blind_status: "not_authored_not_in_repository; separate blind author required"`.

## Authored development/validation splits

Deterministic generator (`generate.mjs`, fixed seed/frozen timestamp) creates **600 questions** across **132 disjoint fictional groups** (72 development, 60 validation), with fresh invented entity names/streets/person names; no development or validation group, fact, entity or template family appears in the other split. Facts are English fictional records; queries are multilingual (English, Italian, French, Spanish, German).

| Split | Groups | Facts | Queries | Supported | Uncertain | Abstained | Non-English queries |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| development | 72 | 336 | 300 | 156 | 16 | 128 | 75 (25%) |
| validation | 60 | 288 | 300 | 156 | 16 | 128 | 75 (25%) |

Language counts are identical in both splits: `en 225`, `it 21`, `fr 18`, `es 18`, `de 18` (quotas 0.75/0.07/0.06/0.06/0.06). Category quotas are identical in both splits (balanced):

| Category | Count per split | Main template / purpose |
| --- | ---: | --- |
| `entity_attribute_value` | 40 | entity + attribute + value; varied phrasing and attributes |
| `answer_shape` | 30 | value shape required (money/time/count/dimension/temperature/person/date/contact/color/power) |
| `same_entity_wrong_attribute` | 28 | same entity, absent attribute (hard negative) |
| `same_entity_wrong_modifier` | 24 | same entity/attribute, absent scope modifier (parking/delivery/Sunday/lunch/private group etc.) |
| `same_topic_wrong_entity` | 24 | same type sibling entity absent from facts |
| `negation_restriction` | 24 | 12 explicit negative/restrictive/consequential positives + 12 unrelated-negation negatives |
| `temporality` | 24 | 12 current-value positives + 12 former-value past-only negatives (old value only in `history`) |
| `ambiguity_conflict` | 16 | two current facts conflict for the same entity/attribute → expected `uncertain` |
| `multi_fact` | 20 | compound question with two required current facts and fractional recall |
| `exact_id` | 20 | 10 bare fact IDs + 10 in-question ID mentions |
| `eligibility` | 16 | hidden states: 4 deleted, 4 expired, 4 future, 4 foreign-owner per split |
| `typo_conversational_short` | 22 | 8 entity typos + 7 short keyword prompts + 7 conversational prompts |
| `unknown_unclassified` | 12 | open questions with unrelated invented subjects absent from all facts |

Each split has 320 current facts in development / 272 in validation plus 16 hidden-state facts (4 of each hidden state). The generator writes `gold-verification.json` with both automatic verifiers passing and contamination/cross-split checks passing; `validate.mjs` re-runs all checks independently from the frozen files.

### Template families and limits

- Templates are programmatic phrase families (attribute questions, modifier questions, past/current, multi-fact, typo/short/conversational, exact ID, hidden/unknown) with per-split template-family prefixes; each generated query carries `template_family`.
- Facts use a repeating set of attribute sentence templates plus a per-entity register sentence; this is a synthetic, deliberately difficult benchmark, not naturalistic prose. Entities, values, streets and names are fictional and generated; no personal, health, credential or real data is used.
- The two automatic verifiers are independent code paths but share the same authors (this implementer). They are **not** independent human/agent double review and cannot substitute for the protocol's separate blind authors/reviewers. Gold evidence verification is lexical/template-aware (token containment, cue words, value signatures), not logical entailment proof.
- All facts are English while queries include cross-lingual translations; the Italian/French/Spanish/German phrasing is finite and template-based, so paraphrase coverage and grammatical variety are limited. Some multilingual queries share template structure across languages.
- Eligibility covers the four hidden fact states; collection-grant/foreign-collection boundaries are enforced by the unchanged ledger/search code and runtime tests rather than a separate collection in these files.
- `unknown_unclassified` questions are attached to existing neutral group IDs only for split isolation; their invented subject is absent from the corpus.
- No blind split, blind labels, blind vectors or blind results were generated, searched or inspected. The blind commitment fields remain `null`; the protocol still requires at least 108 groups / 600 questions for a separately authored blind split.

## Freeze protocol

1. Authoring uses the committed seed/FROZEN_AT and writes dataset files plus `freeze.json`. `dataset_sha256` hashes canonical payload `{format, version, facts, queries}`; `freeze.files[split].sha256` hashes raw file bytes.
2. `manifest.engine_policy_frozen_sha256` is the SHA-256 of `evals/retrieval/experiments/answerability-engine.json`; the runner additionally checks its `implementation_sha256` against `answerability-engine.mjs`.
3. Freeze is validated by `node evals/answerability/validate.mjs`; any edit to facts, queries, annotations, labels, quotas or engine policy changes a hash and fails validation. Do not edit the frozen development/validation files or the engine policy to fit this benchmark.
4. Vector fixtures record pinned model file hashes and `corpus_sha256` = raw dataset file SHA-256; mismatch fails the runner.
5. The blind split is separate and sealed: it is not authored here. Its future manifest must include its own `blind_commitment_sha256`; the development/validation freeze remains unchanged (blind status stays pending until a separate freeze step, outside this task, records the commitment only).

## Phase 2: diagnostic comparison (development/validation)

`node --experimental-sqlite evals/answerability/run.mjs --split both --check` reruns all methods offline on native in-memory SQLite with simulated owner/client identities and committed MiniLM vectors (`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`, pinned ONNX quantized files, repository revision `e8f8c211226b894fcb81acc59f3b34ba3efd5f42`, model file SHA-256 checks enforced). Threshold 0.45 is the published v2 development-selected MiniLM threshold, fixed before this benchmark and not tuned on validation. The Answerability Engine uses its existing frozen policy; no runtime code was changed.

Metrics are strict: only `status: "supported"` results earn Recall@3 on expected-answerable questions; `uncertain`/abstained get zero recall; only `status: "abstained"` counts as correct abstention on expected-abstained questions; `uncertain` is reported separately and never folded into abstention or supported recall; multi-fact queries use fractional share of required facts in top 3 (all-required and any-required reported separately); leaks count any returned hidden-state fact, excluded ID or obsolete version (zero required). Wilson 95% intervals use one trial per question (multi-fact uses an approximate Bonferroni band over any/all required); deterministic group-cluster bootstrap (1000 resamples) is reported alongside per-group macro aggregates because questions in a group are correlated. Per-category, per-language, per-group and eligibility-state aggregates are in `results.json`. Latency (mean/p50/p95/max ms) and RSS/heap start/peak/end/delta are recorded under `non_deterministic`; they are informational, machine/load dependent and excluded from `--check` equality.

Development (300 queries: 156 supported / 16 uncertain / 128 abstained; all methods 0 leaks):

| Method | Effective Recall@3 | Recall@3 Wilson 95% | Supported coverage | Correct abstention | Abstention Wilson 95% | FP / FN | Uncertain (ans/unans/expected) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID only | 0.128 | 0.080–0.200 | 0.128 | 128/128 (1.000) | 0.971–1.000 | 0 / 136 | 0/0, expected 0/16 |
| BM25 only | 0.484 | 0.396–0.573 | 0.577 | 94/128 (0.734) | 0.652–0.803 | 34 / 83 | 0/0, expected 0/16 |
| Embeddings only (MiniLM-L12) | 0.804 | 0.725–0.865 | 0.872 | 13/128 (0.102) | 0.060–0.166 | 115 / 37 | 0/0, expected 0/16 |
| Hybrid: exact + BM25 + MiniLM-L12 | 0.942 | 0.887–0.970 | 1.000 | 13/128 (0.102) | 0.060–0.166 | 115 / 14 | 0/0, expected 0/16 |
| Hybrid + deterministic Answerability Engine | 0.436 | 0.350–0.526 | 0.442 | 122/128 (0.953) | 0.902–0.978 | 6 / 89 | 3/0, expected 3/16 |

Validation (300 queries: same status distribution; all methods 0 leaks):

| Method | Effective Recall@3 | Recall@3 Wilson 95% | Supported coverage | Correct abstention | Abstention Wilson 95% | FP / FN | Uncertain (ans/unans/expected) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID only | 0.128 | 0.080–0.200 | 0.128 | 128/128 (1.000) | 0.971–1.000 | 0 / 136 | 0/0, expected 0/16 |
| BM25 only | 0.478 | 0.390–0.566 | 0.538 | 98/128 (0.766) | 0.685–0.831 | 30 / 86 | 0/0, expected 0/16 |
| Embeddings only (MiniLM-L12) | 0.827 | 0.749–0.884 | 0.872 | 13/128 (0.102) | 0.060–0.166 | 115 / 30 | 0/0, expected 0/16 |
| Hybrid: exact + BM25 + MiniLM-L12 | 0.958 | 0.907–0.982 | 1.000 | 13/128 (0.102) | 0.060–0.166 | 115 / 9 | 0/0, expected 0/16 |
| Hybrid + deterministic Answerability Engine | 0.423 | 0.338–0.513 | 0.423 | 118/128 (0.922) | 0.862–0.957 | 10 / 90 | 3/0, expected 3/16 |

Observed latency (non-deterministic, informational): development p50/p95 per query ranged from 0.43/0.49 ms (exact ID) to 3.89/5.05 ms (hybrid + engine); validation 0.37/0.42 ms to 3.25/4.24 ms. Memory (RSS/heap) start/peak/end and deltas are recorded per split in `results.json`; development and validation ran in one process, so validation deltas inherit already-warmed heap state. These are local native SQLite numbers, not cloud, network, D1, Workers AI or Vectorize measurements. They do not include session setup/teardown costs for the whole benchmark.

Diagnostic reading: on these synthetic hard multilingual splits the retrieval hybrid ranks the required facts well (effective Recall@3 0.942/0.958; coverage 1.000) but returns candidates for almost every negative and only abstains on 10% of negatives. The deterministic Answerability Engine achieves high strict abstention (95.3%/92.2%) with zero leaks but drops effective supported Recall@3 to 0.436/0.423 and flags only 3/16 expected-ambiguity queries as `uncertain`; the rest are mostly abstained/supported per `results.json`. This is consistent with the earlier validation finding (not promoted): the rule engine is conservative and does not generalize enough. No tuning or reselection was done on validation after seeing these numbers.

## Optional local offline cross-encoder and hybrid adapter

`adapters/hybrid.mjs` provides pure `hybridAnswerability`, `rerankWithCrossEncoder(query, candidates, { scores, threshold })` and `hybridCrossEncoderAnswerability(query, candidates, { scores, threshold, policy })`. Exact-ID candidates pass the complete original list unchanged through both cross-encoder and Answerability Engine stages; finite scores must be provided one per candidate; no score is ever synthesized. `cross-encoder.mjs`/`cross-encoder-helper.py` require a verified model manifest (`format: "shared-memory-cross-encoder-model-v1"`, `multilingual: true`, languages including `en, it, fr, es, de`, pinned SHA-256 hashes for `model.onnx` and `tokenizer.json`, `max_length` 8–512, `activation` `identity` or `sigmoid`, `score_threshold`) and never download, call the network, fall back to another model or simulate scores. Wrong/missing/hash-mismatched models fail with `CROSS_ENCODER_*` codes.

### Follow-up real local multilingual cross-encoder (exploratory, non-independent)

After the initial baseline where no verified local multilingual cross-encoder was available (`results.json` keeps the historical `not_run` record), the follow-up authorized downloading exactly two public artifacts to a private temporary directory **outside this repository** (no remote code execution, no token, no global configuration, no data upload, no downloads during scoring):

- repository `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1`, revision `1427fd652930e4ba29e8149678df786c240d8825`
- `onnx/model_qint8_arm64.onnx` saved as `model.onnx` — SHA-256 `1825907d6c1a9001ff78124780bbde20a614a8c3df3b63409cf3c72c6fe5c8b4`
- `tokenizer.json` — SHA-256 `62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626`

The adapter verifies both hashes before loading; the helper verifies them again and uses the existing local Python environment with `onnxruntime`/`tokenizers`/`numpy` already used for MiniLM. No model files or absolute paths are committed. The pinned manifest with the selected threshold is [cross-encoder-mmarco-mMiniLMv2.json](../evals/answerability/cross-encoder-mmarco-mMiniLMv2.json) (SHA-256 `7c9faaed15c2cc91cd0926b4819538b33b6ea69dd4ba9262b73fd7ce0c09616d`).

**Important measured model-artifact behavior:** the pinned quantized ONNX artifact produces batch-composition-dependent logits (for example, batching two different equal-length pairs shifted scores by up to ~0.5 logit, and a naive development batch vs online comparison differed by up to 1.9 logit; even equal-length rows interacted). Scoring therefore fixes **inference batch size 1 per pair** inside one loaded process, while still pre-tokenizing/scoring all pairs in one batch invocation and reusing the model/session. This makes batch-mode and online-mode scores identical (`batch_vs_online_max_abs_score_diff: 0` on both splits) and makes the threshold portable across candidate sets; true multi-row batching is not safe for this quantized export without changing scores. Both modes are real CPU ONNX inference (no simulated inference).

**Pre-registered threshold protocol (development only, frozen before validation):**

1. `cross-encoder-run.mjs --stage calibrate` opened only the development split (validation file not opened), verified model/dataset/freeze hashes, retrieved canonical hybrid candidates, scored real cross-encoder logits and evaluated the pre-registered grid on `hybrid_cross_encoder`.
2. Fixed criterion `recall_first_then_abstention_then_stricter`: keep zero-leak thresholds; maximize effective supported Recall@3; break ties by highest correct abstention rate; then by the higher (stricter) threshold. Fixed raw-logit grid `-40..40` step `0.25` (321 points) plus `-1e9`/`1e9` keep-all/abstain-all extremes. Record whether protocol target Recall@3 strictly `> 0.95` is reachable.
3. Selected on development: **threshold `-1.5`**; maximum development effective supported Recall@3 `0.961538` (`> 0.95`, `recall_target_reachable: true`); 323 grid points evaluated; zero leaks. Calibration record: [cross-encoder-calibration.json](../evals/answerability/cross-encoder-calibration.json) (SHA-256 `651d7b4b62803729076f501f55187be28d21189a0b89dc358ca51739bc7c1047`), status `frozen_before_validation`; model manifest written before validation.
4. `cross-encoder-run.mjs --stage validation` verifies the frozen calibration and manifest hashes, then opens validation for the single exploratory comparison and writes [cross-encoder-results.json](../evals/answerability/cross-encoder-results.json) (`status: "exploratory_non_independent"`, `validation_evaluated_once: true`). It refuses to rerun once validation results exist. No validation-time reselection or tuning was performed; no blind data was used. An initial validation invocation failed on a manifest-path URL conversion before producing any metrics/results; after fixing that adapter path handling, validation was evaluated once with the frozen threshold.

Development comparison (300 queries: 156 supported, 16 uncertain, 128 abstained; all zero leaks):

| Method | Effective Recall@3 | Recall@3 Wilson 95% | Supported coverage | Correct abstention | Abstention Wilson 95% | FP / FN | Uncertain. (ans/unans, expected) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Hybrid MiniLM | 0.942 | 0.887–0.970 | 1.000 | 13/128 (0.102) | 0.060–0.166 | 115 / 14 | 0/0, expected 0/16 |
| Hybrid + Answerability Engine | 0.436 | 0.350–0.526 | 0.442 | 122/128 (0.953) | 0.902–0.978 | 6 / 89 | 3/0, expected 3/16 |
| Hybrid + cross-encoder (`-1.5`) | 0.962 | 0.911–0.983 | 0.987 | 35/128 (0.273) | 0.204–0.356 | 93 / 9 | 0/0, expected 0/16 |
| Hybrid + cross-encoder + Answerability Engine | 0.436 | 0.350–0.526 | 0.442 | 122/128 (0.953) | 0.902–0.978 | 6 / 89 | 3/0, expected 3/16 |

Validation comparison (300 queries, same status distribution; all zero leaks; exploratory non-independent, frozen threshold applied once):

| Method | Effective Recall@3 | Recall@3 Wilson 95% | Supported coverage | Correct abstention | Abstention Wilson 95% | FP / FN | Uncertain. (ans/unans, expected) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Hybrid MiniLM | 0.958 | 0.907–0.982 | 1.000 | 13/128 (0.102) | 0.060–0.166 | 115 / 9 | 0/0, expected 0/16 |
| Hybrid + Answerability Engine | 0.423 | 0.338–0.513 | 0.423 | 118/128 (0.922) | 0.862–0.957 | 10 / 90 | 3/0, expected 3/16 |
| Hybrid + cross-encoder (`-1.5`) | 0.971 | 0.925–0.988 | 1.000 | 38/128 (0.297) | 0.225–0.381 | 90 / 8 | 0/0, expected 0/16 |
| Hybrid + cross-encoder + Answerability Engine | 0.423 | 0.338–0.513 | 0.423 | 118/128 (0.922) | 0.862–0.957 | 10 / 90 | 3/0, expected 3/16 |

Trade-offs observed: the cross-encoder rerank/gate improves over hybrid alone on both splits (recall `0.942 -> 0.962` dev, `0.958 -> 0.971` val; abstention `0.102 -> 0.273` dev, `0.102 -> 0.297` val; FP `115 -> 93` dev, `115 -> 90` val; FN `14 -> 9` dev, `9 -> 8` val), with zero leaks and no change to exact-ID/grant/canonical hydration behavior. It still abstains on only ~27–30% of negatives (many false positives remain) and does not reach a high abstention target. The cross-encoder + Answerability Engine variant is identical to the engine alone here: the deterministic engine's conservative verification remains the bottleneck (supported recall ~0.42–0.44), so cross-encoder reranking cannot compensate for engine false negatives; conversely the standalone CE gate improves retrieval ordering/abstention but keeps many wrong candidates. Both are exploratory and non-independent; no promotion.

Latency and memory (real local CPU ONNX, informational/non-deterministic; batch vs online separated in `cross-encoder-results.json`):

- Development: 1290 hybrid candidate pairs / 300 queries. One-process bulk tokenization + single-row inference `6865.23 ms` total (`tokenize 57.91 ms`, `inference 6788.91 ms`, 187.9 pairs/s, 1290 inference calls, batch size 1); online per-query groups total `6624.66 ms` (`p50 24.52 ms`, `p95 29.63 ms`, `max 45.16 ms` per query group; 287 queries had candidates, empty groups 0 ms). Cross-encoder helper process peak RSS: batch `728,006,656` bytes (~694 MiB), online `744,554,496` bytes (~710 MiB). End-to-end online pipeline latency (retrieval + CE scoring + optional engine) mean/p50/p95: hybrid miniLM `3.96/3.84/5.13 ms`; hybrid + CE `26.05/28.65/34.12 ms`; hybrid + CE + engine `26.18/28.77/34.59 ms`.
- Validation: 1299 pairs / 300 queries. Batch `6598.33 ms` total (`tokenize 58.46 ms`, `inference 6523.10 ms`, 196.9 pairs/s, batch size 1); online groups total `7514.10 ms` (`p50 24.88 ms`, `p95 32.29 ms`, `max 381.45 ms` outlier). Helper peak RSS: batch `764,362,752` bytes (~729 MiB), online `744,996,864` bytes (~710 MiB). End-to-end online pipeline mean/p50/p95: hybrid miniLM `3.38/3.28/4.55 ms`; hybrid + CE `28.43/28.50/36.34 ms`; hybrid + CE + engine `28.56/28.60/36.63 ms`.
- The CE scoring step adds roughly 22–25 ms per online query (plus model process memory ~0.7 GiB peak, dominated by ONNX runtime/tokenizer/model loading); the Answerability Engine itself adds ~0.13 ms per query. Batch mode is faster per total run than online grouping by ~3–12% here because of shared tokenization loop/amortized call handling, not because of padded batching; both use single-row inference for score consistency. Numbers are from one local machine, not cloud/D1/Workers AI, and include model load/tokenization; they are excluded from deterministic checks.

Reproducibility of the cross-encoder follow-up (outside-repo model files; no download in the scripts):

```sh
# 1. download only the two pinned public files to a private temp dir outside the repo
mkdir -p "$TMP/answerability-cross-encoder-mmarco" && chmod 700 "$TMP/answerability-cross-encoder-mmarco"
BASE='https://huggingface.co/cross-encoder/mmarco-mMiniLMv2-L12-H384-v1/resolve/1427fd652930e4ba29e8149678df786c240d8825'
curl -q --fail --location --silent --show-error --output "$TMP/answerability-cross-encoder-mmarco/model.onnx" "$BASE/onnx/model_qint8_arm64.onnx"
curl -q --fail --location --silent --show-error --output "$TMP/answerability-cross-encoder-mmarco/tokenizer.json" "$BASE/tokenizer.json"
shasum -a 256 "$TMP/answerability-cross-encoder-mmarco/model.onnx" "$TMP/answerability-cross-encoder-mmarco/tokenizer.json"
# must equal 1825907d...c8b4 and 62c24cdc...5626 above before loading
# 2. point CROSS_ENCODER_PYTHON at the existing local Python with onnxruntime/tokenizers/numpy
export CROSS_ENCODER_PYTHON=/path/to/python-with-onnxruntime-tokenizers-numpy
# 3. calibrate on development only (use a local manifest pinning the two hashes + score_threshold 0;
#    this writes the frozen manifest + calibration file before validation)
node --experimental-sqlite evals/answerability/cross-encoder-run.mjs --stage calibrate \
  --model-dir "$TMP/answerability-cross-encoder-mmarco" \
  --model-manifest <temp-manifest.json> --batch-size 32
# 4. single exploratory validation comparison after freeze (never rerun once results exist)
node --experimental-sqlite evals/answerability/cross-encoder-run.mjs --stage validation \
  --model-dir "$TMP/answerability-cross-encoder-mmarco" --batch-size 32
```

The committed calibration file includes the full 323-point grid, model/manifest hashes, engine hashes, dataset hashes, selection criterion/result and development diagnostics; `cross-encoder-results.json` records both splits, hashes, exploratory status, batch/online timings/memory and zero-leak evidence. `freeze.json`, `results.json`, datasets, vectors and historical evals were not modified; `blind_commitment_sha256` remains `null` and no blind split exists or was touched. Runtime policy, exact-ID, grants and canonical hydration remain unchanged; no promotion is allowed without the independent blind test.

## Instructions for a separate blind author and sealed delivery

The blind split must be produced by people/agents **different from the engine implementer and preferably different from this development/validation author**, with no access by implementers to blind facts, questions, labels, answer keys or vectors before freeze.

1. Use a fresh fictional vocabulary/entity namespace, fresh topics/groups and fresh template families; do not reuse any development/validation group, fact, entity, template family, correction history, near-duplicate paraphrase, Holdout v2/v3, calibration corpus or other prior published question/label. No real personal/health/credential/deployment data.
2. Meet protocol minimums: at least **600 questions** and **108 groups** for `blind`, balanced categories (all protocol categories) and languages with at least **20% non-English** across Italian/French/Spanish/German; include hidden eligibility states, ambiguities, multi-fact, exact-ID, temporal past/current, typo/short/conversational and unknown questions.
3. Have at least **two independent reviewers** check every answerable/no-answer/uncertain label and resolve disagreements before freeze; record author/reviewer IDs and timestamps in every query and manifest. Use the same `shared-memory-answerability-benchmark-v1` schema; set `manifest.split: "blind"`, exact `dataset_sha256` = canonical payload hash, and `manifest.blind_commitment_sha256` = the same canonical payload hash (64 hex).
4. Do not copy the blind file, labels, facts or vectors into this repository or into any implementer-visible path. Deliver the sealed blind dataset file (and its separately computed pinned MiniLM vector fixture using the same pinned model hashes, with `corpus_sha256` equal to raw blind file SHA-256) to the coordinator/custodian through an off-repository sealed channel (for example an access-controlled/encrypted archive or separate repository controlled by the separate author); implementers should receive only the commitment hash before the one-shot measurement. The coordinator records only the commitment/hash in a separate freeze record; never edit the frozen development/validation files. No blind file belongs under `evals/answerability/dataset/`.
5. The one-shot measurement command once the sealed file and vector fixture are supplied by the custodian is:

```sh
node --experimental-sqlite evals/answerability/run.mjs --blind \
  --blind-dataset <sealed-blind.json> --blind-vectors <sealed-blind.minilm.json> \
  --commitment <64-hex-commitment>
```

The runner refuses blind records without `--blind`, refuses a mismatched commitment before measuring, validates schema/quotas/contamination/gold/blind isolation, requires ≥600 questions, ≥108 groups and ≥20% non-English, verifies the vector fixture hash and prints aggregate results only (no query/fact text; per-group aggregates are omitted from the blind output). It refuses missing/mismatched blind vectors; no blind data is stored in this repository. After the single blind run no threshold, label, corpus or engine-policy edit may follow; the development/validation results above are diagnostic only and do not qualify or promote the engine.

## Reproduce checks

```sh
node evals/answerability/validate.mjs
node --experimental-sqlite evals/answerability/run.mjs --split both --check
node --experimental-sqlite --test test/memory/answerability-benchmark.test.mjs
```

Optional regeneration (deterministic; rewrites the same frozen files only if the generator/templates are intentionally changed, which is forbidden after freeze):

```sh
node evals/answerability/generate.mjs
# with a local pinned MiniLM model directory and a Python environment containing
# onnxruntime/tokenizers/numpy, and no network/download:
python evals/answerability/embed-minilm.py --model-dir <local-pinned-minilm-dir> \
  --dataset evals/answerability/dataset/development.json \
  --output evals/answerability/vectors/development.minilm.json
```

Evidence types: native in-memory SQLite (`node:sqlite`), simulated owner/client identities, committed local ONNX MiniLM vectors, fictional data; no live inference during scoring, no cloud observation, no independent human review, no blind evaluation, no promotion. Historical holdout files were opened only by the validator's contamination gate for hashing/shingles and were never modified or used for tuning.
