# Structured Soft CE: isolated 0.9.1 experiment

Status: **ARCHIVED RESEARCH — NOT PROMOTED. Isolated offline experiment, not wired into runtime, no blind or
independent evaluation, no product or 1.0 claim.** The independent review (*Shared Memory - Opus - Independent
Review 1.0*, sections 5–7 and 16) found that the development numbers do not transfer to another generator. The
experiment is kept as an archived research artifact and must not be used for promotion or external claims; see
[Independent review findings and archival](#independent-review-findings-and-archival-091) below.
This is a separate experiment from the historical benchmark, the Answerability Engine and the consumed Soft CE
validation. It does not modify the runtime `search_facts` path, MCP tools, Worker, Studio, CLI, grants, canonical
hydration, historical datasets, vector fixtures, frozen policies, original runners or the Soft CE validation marker
and result. Only the new synthetic development fixture and a small new synthetic regression fixture were opened and
measured; no validation, blind or historical holdout data was opened or reused for design, tuning or reporting.

## What changed

The experiment extends the frozen Soft CE feature vector with three pure-JavaScript components over only the query
and the **already-authorized, canonically hydrated candidates** returned by retrieval:

- **Constraint Matcher** (`components.mjs`): extracts requested qualifiers (parking, delivery, private, group,
  Sunday/night, guide, standard, etc.), expected unit/answer-shape constraints (currency, length, temperature,
  duration, time) and scope/polarity constraints (condition/restriction, `without ...`, polar negation/allow cues);
  matches them against candidate content with a small general multilingual lexicon and light typo tolerance.
  Features are coverage ratios, missing-ratio, unit match/conflict, scope match/conflict and same-evidence cue.
- **Temporal Reasoner** (`components.mjs`): classifies the required time from the query (current, past, explicit
  year/window), inspects candidate content for current/former clauses (e.g. a correction sentence) and compares an
  explicit query year with the candidate's runtime `valid_from` / `expires_at` metadata when those fields are
  present. It never fetches, adds or resurrects facts and never bypasses canonical eligibility: hidden, expired,
  future, deleted or foreign-owner facts never enter the component. Features cover temporal match/mismatch,
  metadata-window match/mismatch and past-only content.
- **Conflict Resolver** (`components.mjs`): splits compound queries into attribute parts, extracts frame-specific
  value signatures and flags `uncertain` only when at least two authorized current candidates support the **same**
  subject, attribute, scope qualifiers and required time with **different** value signatures. Different attributes,
  different scope qualifiers, a later/current correction clause, history-only negative evidence, a different subject
  or a multi-fact query part do not trigger conflict; compatible equal values do not trigger conflict. When the
  conflict component is enabled, a detected conflict returns `uncertain` with `candidates: []`.

Exact-ID candidates (`retrieval.channels` containing `exact_id`) still bypass all models and pass the complete
original candidate list unchanged. Model features and diagnostics use only query text, candidate content and
runtime metadata fields actually carried by candidates (`valid_from`, `expires_at`). They never use gold labels,
annotations, category/language/template fields, fact/query IDs (apart from the existing exact-ID channel marker),
versions, sources or discarded candidate indices. Diagnostics returned by `analyzeStructured` contain only counts,
frame names and booleans; no candidate IDs, text or excluded items are exposed. `uncertain` is never counted as
supported recall or as correct abstention.

## Independent review findings and archival (0.9.1)

The independent review report describes evidence collected outside this repository (its scratchpad probes) and
code observations. To keep evidence provenance explicit, **reported by Opus** and **replicated here** are listed
separately. No probe script was executed for this documentation; the external probe artifacts were read only as
reported evidence, and the probe questions are burned for any future blind benchmark.

### Reported by Opus (independent review, not re-run here)

- **Transfer failure on the old historical development split** (300 queries: 156 supported, 128 abstained,
  16 uncertain; frozen model applied once without refitting): Structured CE effective Recall@3 **0.599**
  (`0.5993589`), correct abstention **125/128** (`0.9766`), uncertain recognized **7/16**, false positives 3,
  false negatives 64, leaks 0. The hybrid-without-gate control reached Recall@3 **0.942**, abstention 13/128,
  uncertain 0/16, FP 115 / FN 14, leaks 0. The rule-only baseline reached **0.545** (`0.5449`), abstention
  **128/128**, uncertain **7/16**, FP 0 / FN 74, leaks 0. Category aggregates: `entity_attribute_value` 17/40,
  `answer_shape` 15/30, `typo_conversational_short` 13/22, `multi_fact` 12/20, `exact_id` 20/20 (bypass).
  This is a previously published development split, and some base features were designed on it, so even the
  transfer figure is optimistic; no rules were derived from it by the reviewer.
- **Rule-only baseline on the new synthetic development fixture**: Recall@3 **0.9375**, correct abstention
  **126/126**, uncertain **16/16** (reported probe artifact; a no-model baseline already explains almost all
  headline performance).
- **Illustrative paraphrase/conflict probe** (6 fictional entities, simulated uniform retrieval; questions
  burned): template control 72/72 supported and 18/18 negative abstained; paraphrased questions 24/78 (31%)
  supported; paraphrased questions with natural facts 14/84 (17%); realistic negatives 78/78 abstained (the
  other side of collapse); natural conflicts 0/12 uncertain (6 answered as supported with confidence); generator
  negatives that are actually answerable 0/12. The control excludes retrieval simulation as the cause.
- **Generator bias and indirect leakage**: the lexicon contains vocabulary of the current generator and of the
  historical generator (e.g. “reperti”, “late fee”, “suspend”), plus its colours, street suffixes, qualifiers,
  units and frames. The dataset spans 42 query template families (23 positive, 18 negative, 1 uncertain) and
  about 13 fact sentence structures (25 strings after masking entities/numbers). Group folds separate entities,
  not writing patterns, so every template family appears across folds. There is no direct gold-label/ID/category
  feature leakage in the feature code, but indirect vocabulary/template leakage is present; the fixture was
  likely adjusted after debugging with the frozen model. The “0 leak” result is enforced by retrieval, not by
  the engine, and abstention alone can be obtained by rejecting anything outside the templates.
- **Non-independent ablations**: the 72 configurations and component-family ablations are selected on grouped
  OOF thresholds over the same 350 development questions, while feature family, lexicon, rules and template
  definitions were chosen with all questions visible. The nested grouped estimate repeats only threshold,
  ridge and gate selection inside the `full` family; it does not nest family/feature/lexicon/rule choices. The
  pooled OOF frontier is a selection diagnostic, not an unbiased estimate; the ablation table is descriptive,
  not an independent demonstration of component contribution (for example Constraint+Conflict slightly exceeds
  the frozen full family on pooled recall while `full` was frozen by pre-registered family choice).
- **Research archival decision**: stop promotion and external communication of Structured CE (including
  96.63% / 99.21% as general claims), keep it as an isolated research archive, and require an independently
  authored blind fixture and protocol before any future use. The review also recommends archiving the optional
  cross-encoder as a non-promoted research path because its measured contribution is marginal relative to its
  runtime/memory cost and its logits are batch-composition dependent.

### Actually replicated here (isolated, reproducible test)

The new [transfer replication test](../test/memory/answerability-transfer-replication.test.mjs) uses only
repository modules and committed fictional fixtures (`evals/answerability/structured-ce/dataset/
synthetic-development.json`, `evals/answerability/dataset/development.json` and their pinned MiniLM vectors). It
runs no probe script, no external model or Python, and reads no validation/blind/holdout or frozen marker data
for modification. It reproduces the **rule-only** rule from `analyzeStructured` (`supportCandidate` /
`conflictSupport === 1`, exact-ID bypass, no CE model):

| Measurement (replicated) | Recall@3 | Correct abstention | Uncertain recognized | FP / FN | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| Rule-only, new synthetic development (350 queries) | 0.9375 | 126/126 | 16/16 | 0 / 19 | 0 |
| Rule-only, old historical development (300 queries) | 0.5449 | 128/128 | 7/16 | 0 / 74 | 0 |
| Hybrid retrieval control, old historical development | 0.9423 | 13/128 | 0/16 | 115 / 14 | 0 |

These values match the Opus-reported rule-only and hybrid control figures. **Not replicated here:** the frozen
Structured CE transfer result (0.599) and the paraphrase/conflict probe, because they require the external
Cross-Encoder model/Python environment or the external probe scripts; those remain reported evidence only.
Replicating the rule-only collapse (0.9375 synthetic → 0.5449 historical) independently confirms the generator
transfer gap without executing or importing any unverified external script.

## Files

- [`evals/answerability/structured-ce/components.mjs`](../evals/answerability/structured-ce/components.mjs):
  pure Constraint Matcher, Temporal Reasoner and Conflict Resolver plus `analyzeStructured`.
- [`evals/answerability/structured-ce/features.mjs`](../evals/answerability/structured-ce/features.mjs):
  feature vectors combining the frozen Soft CE base features (read-only import) and the structured components.
- [`evals/answerability/structured-ce/selection.mjs`](../evals/answerability/structured-ce/selection.mjs):
  ridge logistic fit/predict/decide with conflict override, grouped folds, threshold sweep, strict metrics and
  selection landmarks (same logistic/ridge format as the frozen Soft CE experiment).
- [`evals/answerability/structured-ce/dataset.mjs`](../evals/answerability/structured-ce/dataset.mjs),
  [`generate.mjs`](../evals/answerability/structured-ce/generate.mjs): new schema validator and deterministic
  authoring for fresh synthetic development and regression fixtures (new entity namespace, templates and values).
- [`evals/answerability/structured-ce/dataset/synthetic-development.json`](../evals/answerability/structured-ce/dataset/synthetic-development.json):
  48 groups, 170 facts, 350 queries (208 supported, 126 abstained, 16 uncertain; languages en 173, it 49, fr 40,
  es 48, de 40; paired positive/negative cases and conflict/control pairs).
- [`evals/answerability/structured-ce/dataset/synthetic-regressions.json`](../evals/answerability/structured-ce/dataset/synthetic-regressions.json):
  1 group, 7 facts, 10 targeted regression queries.
- [`evals/answerability/structured-ce/vectors/`](../evals/answerability/structured-ce/vectors/): precomputed
  pinned MiniLM vectors for the new fixtures (real local ONNX inference; `corpus_sha256` matches each raw dataset
  file SHA-256). No model files or absolute paths are committed.
- [`evals/answerability/structured-ce/run.mjs`](../evals/answerability/structured-ce/run.mjs):
  development-only OOF runner with frozen artifact writing, regression stage and an `independent` stage interface.
- [`evals/answerability/structured-ce/development-report.json`](../evals/answerability/structured-ce/development-report.json),
  [`frozen.json`](../evals/answerability/structured-ce/frozen.json),
  [`regression-result.json`](../evals/answerability/structured-ce/regression-result.json): recorded development
  evidence, hash-bound frozen configuration/weights and regression result.
- [`test/memory/answerability-structured-ce.test.mjs`](../test/memory/answerability-structured-ce.test.mjs):
  component contracts, feature isolation from IDs/versions/sources/gold, exact-ID/fractional-recall/uncertain
  accounting, fixture validation and frozen-artifact hash checks.

## Development protocol and fair comparison

- Retrieval: unchanged canonical hybrid search (`exact + BM25 + MiniLM-L12`, threshold `0.45`, limit 5) over the new
  synthetic development corpus, native in-memory SQLite, simulated owner/client identity, fictional data.
- Cross-encoder: verified local offline `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1` ARM64 quantized artifact from
  the private temporary directory `answerability-cross-encoder-mmarco`, ranked one row per inference; no downloads,
  no network, no simulated scores. The existing adapter manifest hashes are verified before loading.
- Grouped out-of-fold: 5 folds assigned by `group_id`; feature scaling, pair/query logistic models and threshold
  search are confined to training folds. Eight feature subsets (base, C, T, K, CT, CK, TK, CTK/full) × ridge
  `{0.01, 0.05, 0.20}` × gate `{query, pair, mean}` give 72 learned configurations; candidate order is the CE order.
  `uncertain` queries are excluded from training objectives and measured separately. The sweep covers every
  observed score breakpoint plus all/none endpoints, with leaks counted over the whole returned list.
- Selection: zero-leak point with effective Recall@3 strictly `> 0.95` maximising strict abstention, then recall,
  then stricter cutoff. The full family has 72 configurations; the frozen point is family `full`, ridge `0.01`,
  gate `query`, CE ranking, threshold `0.6904913401448347`.
- Nested grouped estimate repeats selection in four inner group folds for each of five outer group folds (full family
  only), then measures the held-out outer fold.
- Fair Soft CE comparison on the same new data: the prior frozen Soft CE weights/threshold were applied unchanged
  (read-only), and Soft CE was also retrained with its own 55-configuration grid under the same grouped OOF folds,
  same retrieval/CE scores and same strict metrics on the new synthetic development fixture.

## Development results (new synthetic development fixture only)

Retrieval pool ceiling: oracle Recall@3 `0.9856`, multi-fact oracle Recall@3 `0.9250`, zero pool leaks,
`1663` candidate rows scored. No historical validation/blind/holdout data was opened.

| Method | Effective Recall@3 | Correct abstention | Uncertain recognized | FP / FN | Multi-fact Recall@3 | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Hybrid baseline | 0.9688 | 6/126 (4.76%) | 0/16 | 120 / 13 | 0.8375 | 0 |
| Soft CE, frozen prior weights | 0.9447 | 22/126 (17.46%) | 0/16 | 104 / 14 | 0.8375 | 0 |
| Soft CE, OOF retrained on new synthetic | 0.9519 | 63/126 (50.00%) | 0/16 | 63 / 13 | 0.9000 | 0 |
| **Structured CE full, grouped OOF** | **0.9784** | **126/126 (100%)** | **16/16** | **0 / 8** | **0.9125** | **0** |
| Structured CE full, nested grouped OOF | 0.9663 | 125/126 (99.21%) | 16/16 | 1 / 10 | 0.9000 | 0 |
| Structured CE full, refit in-sample diagnostic | 0.9832 | 126/126 (100%) | 16/16 | 0 / 7 | 0.9125 | 0 |

Joint development target check: Recall@3 `> 95%` **true**, abstention `> 80%` **true**, zero leaks **true**,
ambiguity recognition without control loss **true** (16/16 conflict queries `uncertain`, 16/16 paired control
queries supported). The nested held-out estimate also clears both primary targets and recognises all ambiguity
queries. The pooled frontier is a selection diagnostic, not an unbiased estimate; the nested estimate is closer to
an honest grouped development estimate.

Paired evaluation for the full OOF point: **114/114 positive/negative pairs both correct** (positive paired
Recall@3 `0.9863`, negative paired abstention `1.000`); conflict/control pairs **16/16 both correct**. Soft CE OOF
retrained had 51/114 pairs both correct and 0/16 conflict/control pairs; frozen Soft CE had 8/114 and 0/16.
By category, full OOF achieved Recall@3 `1.00` on constraint qualifier/unit/scope, temporality, exact_id, negation,
wrong attribute/entity and ambiguity control; multi-fact Recall@3 `0.9125` (any-required `1.00`, all-required
`0.825`), typo/short/conversational `0.9444`; all 126 abstained queries were correct, all 16 uncertain queries were
`uncertain`, and zero leaks occurred. Languages: en `1.00`, fr `0.9808`, es `0.9828`, it `0.9500`, de `0.9167`.

## Component ablations (grouped OOF, descriptive and non-independent)

**Interpretation warning:** these ablations are not independent evidence. Each family is tuned and selected on the
same synthetic development questions while family choices, features, lexicon and rules were fixed with all
questions visible; the nested check repeats selection only inside the full family. Treat the table as a
descriptive artifact of the frozen experiment, not as proof that a component generalizes or contributes
independently. The independent review's transfer finding (reported Recall@3 0.599 on the old historical
development split) and the generator-bias concerns above take precedence over these development numbers.

| Feature family | Recall@3 | Correct abstention | Uncertain recognized | FP / FN | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| base (Soft CE features only) | 0.9519 | 72/126 (57.14%) | 0/16 | 54 / 13 | 0 |
| + Constraint Matcher only | 0.9519 | 111/126 (88.10%) | 0/16 | 15 / 13 | 0 |
| + Temporal Reasoner only | 0.9591 | 97/126 (76.98%) | 0/16 | 29 / 12 | 0 |
| + Conflict Resolver only | 0.9663 | 126/126 (100%) | 16/16 | 0 / 10 | 0 |
| Constraint + Temporal | 0.9736 | 126/126 (100%) | 0/16 | 0 / 9 | 0 |
| Constraint + Conflict | 0.9832 | 126/126 (100%) | 16/16 | 0 / 7 | 0 |
| Temporal + Conflict | 0.9663 | 126/126 (100%) | 16/16 | 0 / 10 | 0 |
| **Full (all three)** | **0.9784** | **126/126 (100%)** | **16/16** | **0 / 8** | **0** |

The rows describe what happened on this synthetic split under pooled OOF selection: Constraint Matcher and
Temporal Reasoner improve negative rejection without leaking, Conflict Resolver adds ambiguity recognition, and
the pre-registered selection froze the full family. This is not independent evidence of component necessity:
Constraint+Conflict has slightly higher pooled recall (`0.9832` vs `0.9784`) while preserving the target, and
the review's ablation correction notes that family/feature/lexicon choice sits outside the nested loop. These
development numbers are not promoted and do not transfer to the old generator.

## Regression fixture

The small new regression fixture (`regression-result.json`, frozen model applied once) has 10 queries: 4 supported,
5 abstained, 1 uncertain. Result: Recall@3 `0.875` (3.5/4 units; the crowded multi-fact regression query has one
required fact outside the returned top 3), correct abstention `5/5`, uncertain recognized `1/1`, false positives
`0`, false negatives `1`, leaks `0`. This is a component regression fixture, not a qualification benchmark.

## Frozen configuration and independent interface

`frozen.json` (SHA-256 `558f8df31b6efe1a1e78b4cdd26f10894042b2be6f2080435321a223b9552d2e`) records SHA-256 pins
for all new source/data/vector files, the pinned CE manifest, the existing metrics/harness/adapters/engine policy
and implementation, and the read-only Soft CE frozen baseline; plus the development report hash, selected config,
fitted model, target check and explicit `validation_or_historical_holdout_used: false`, `blind_used: false`,
`promoted: false`. Any pin mismatch fails closed.

The interface for a later separate trial on **new independent fixtures** is:

```sh
CROSS_ENCODER_PYTHON="$LOCAL_PYTHON" node --experimental-sqlite \
  evals/answerability/structured-ce/run.mjs --stage independent \
  --dataset <new-fixture.json> --vectors <new-fixture.minilm.json> \
  --model-dir "$LOCAL_CE_MODEL" --output <new-result.json>
```

Requirements: fixture uses format `shared-memory-answerability-structured-ce-dataset-v1`, a fresh non-historical
split name (not `development`, `validation`, `blind`, `synthetic-development` or `synthetic-regressions`), matching
pinned MiniLM vector fixture `corpus_sha256`, and fresh fictional content. The stage verifies all frozen pins,
applies the frozen model/configuration/threshold once with no refit, threshold sweep or reselection, and emits
aggregate strict metrics (including fractional multi-fact recall, uncertain recognition, FP/FN and leaks) with
group-cluster bootstrap intervals. It does not read historical validation/blind/holdout data.

## Reproducibility

Evidence type: real offline local CE ONNX inference on CPU (one row per inference), committed precomputed local
MiniLM vectors, native in-memory SQLite (`node:sqlite`), simulated reader identity, fictional data; no downloads,
cloud, Workers AI, Vectorize, live network or cloud observation.

```sh
# Targeted unit/integration and frozen hash tests (no model needed)
node --experimental-sqlite --test test/memory/answerability-structured-ce.test.mjs

# Development reproduction in a disposable copy with the generated artifacts removed
# (run.mjs refuses to overwrite existing development-report.json / frozen.json).
CROSS_ENCODER_PYTHON="$LOCAL_PYTHON" node --experimental-sqlite \
  evals/answerability/structured-ce/run.mjs --stage development \
  --model-dir "$LOCAL_CE_MODEL" --write

# Regression fixture against the frozen model
CROSS_ENCODER_PYTHON="$LOCAL_PYTHON" node --experimental-sqlite \
  evals/answerability/structured-ce/run.mjs --stage regressions \
  --model-dir "$LOCAL_CE_MODEL"
```

The local CE model directory is the verified private temporary `answerability-cross-encoder-mmarco` directory
(`model.onnx` SHA-256 `1825907d6c1a9001ff78124780bbde20a614a8c3df3b63409cf3c72c6fe5c8b4`, `tokenizer.json`
SHA-256 `62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626`). New fixture vectors can be generated
offline with the existing [`evals/answerability/embed-minilm.py`](../evals/answerability/embed-minilm.py) using a
local pinned MiniLM model directory; no download is performed by the experiment scripts.

## Limits and non-promotion

- **Archived research, not promoted.** The independent review found that the development metrics are mainly a
  success on the synthetic generator and do not transfer (reported frozen Structured CE Recall@3 0.599 on the old
  historical development split versus hybrid 0.942 and rule-only 0.545). No runtime wiring, deployment,
  roadmap promotion, 1.0 use or external headline claim is authorized. The experiment is archived as research
  evidence, and this document's development tables are not qualification results.
- **Generator bias and indirect leakage.** As documented above, the lexicon and rules were authored against the
  same synthetic templates/vocabulary, entity-group folds do not isolate template writing patterns, and the
  fixture was iterated with the model visible. The old-development rule-only replication (0.5449) confirms the
  transfer failure; the frozen CE transfer figure is Opus-reported and was not re-executed here.
- **Ablations are not independent** (see the warning and correction above); family/feature/lexicon choices sit
  outside the nested selection loop, and the pooled OOF frontier is a selection diagnostic.
- All evidence here is synthetic development evidence authored by the same implementer as the components. Entity
  names and facts are fresh and separate from historical fixtures, but authorship overlap, finite templates,
  synthetic multilingual phrasing and English-only facts limit generalization.
- Selection and ablations use pooled grouped OOF thresholds; the nested estimate reduces but does not eliminate
  selection optimism. No independent blind evaluation, validation, human review or promotion was performed.
- The multilingual lexicon and frame extraction are shallow and finite; unseen paraphrases, units, qualifiers or
  adversarial relation attachment can fail. Temporal reasoning uses only content markers and candidate runtime
  validity fields; it does not certify historical truth. Conflict Resolver thresholds and value signatures are
  rule-based and can miss unextracted conflicts or flag genuine distinct values that the query did not qualify.
- The CE artifact was observed to produce batch-composition-dependent logits; scoring fixes single-row inference.
  The pinned MiniLM vectors are precomputed and the retrieval threshold `0.45` was not retuned (pool oracle on this
  synthetic data is `0.9856`).
- The experiment remains isolated, archived and **not promoted**. Any future evaluation requires a separately
  authored independent blind fixture and protocol outside this experiment; the burned probe questions in the
  independent review must not be reused.
