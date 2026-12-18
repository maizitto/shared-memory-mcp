# Soft cross-encoder: 0.9.1 development frontier

**The joint target was not met.** A soft gate improved abstention over the historical cross-encoder without an Engine veto. The one frozen exploratory validation achieved **95.19% effective Recall@3, 69.53% abstention (89/128), zero leaks**. That is 14 correct abstentions short of the strict `>80%` requirement (103/128). No promotion or blind evaluation.

## What changed in the experiment

This follow-up leaves the [benchmark and historical results](answerability-benchmark.md) unchanged. It uses the same canonical hybrid candidate pool (up to five), pinned local multilingual CE logits, and frozen deterministic Engine. It trains ridge logistic models at two levels: whether a query has supported evidence and whether an individual candidate is required evidence. Features include CE logits, Engine diagnostics computed over the list and individually, and optionally generic lexical/fuzzy coverage, word capitalization, retrieval scores and broad past-tense cues. Engine outputs are **features**, not exclusions. No raw tokens, fixture/entity IDs, category, language, template IDs, version numbers or gold fields are model features; labels are used as training targets and to measure metrics. Groups are used only for fold assignment. Queries labeled `uncertain` stay out of both training objectives and are measured separately.

The tested grid has 54 learned configurations: two feature sets, three ridge strengths (0.01, 0.05, 0.20), three gate scores (query logit, max pair logit, or their mean), and three candidate orders (CE, pair logit, or pair logit plus standardized CE). A CE-only candidate-threshold sweep is a fixed-score reference. Learned variants use a single query cutoff and return only original candidates, in the selected order, when they accept. No new candidate can enter via the gate. Empty results still abstain and existing exact-ID passthrough is unchanged.

## Development only: threshold frontier

All learned scores for the frontier are out of fold: five folds by benchmark group, with scaling and model fitting confined to training folds. The sweep includes every observed score breakpoint (`>=` cutoff), plus all/none endpoints. Among zero-leak points with effective Recall@3 strictly `>0.95`, select the highest strict abstention, then higher recall, then stricter cutoff. Separately report the highest recall at strict abstention `>0.80`. Effective recall includes fractional credit for multi-fact queries and zero credit on supported questions where the method abstains. Only actual abstentions on expected-abstained questions count. Leaks include hidden/excluded candidates or obsolete versions anywhere in the returned list, not just the top three.

| Development measurement | Effective Recall@3 | Correct abstention | Leaks |
|---|---:|---:|---:|
| CE only, best under Recall@3 `>95%` | 95.19% | 56/128 (43.75%) | 0 |
| CE only, best under abstention `>80%` | 77.24% | 104/128 (81.25%) | 0 |
| Soft CE, Engine + CE features only, best under Recall@3 `>95%` | 95.19% | 74/128 (57.81%) | 0 |
| Soft CE, expanded features, best under Recall@3 `>95%` **(frozen)** | **95.19%** | **79/128 (61.72%)** | **0** |
| Soft CE, highest recall under abstention `>80%` **(development only)** | **92.63%** | **104/128 (81.25%)** | **0** |
| Soft CE, maximum measured recall | 96.15% | 63/128 (49.22%) | 0 |
| Soft CE, nested grouped selection estimate | 93.91% | 81/128 (63.28%) | 0 |

The canonical development pool imposes an oracle recall ceiling of **96.15%** even before any scoring or abstention. The best constrained point therefore has little room to reject borderline positives. The frontier is a selection diagnostic, not an unbiased performance estimate: its cutoff and configuration are both chosen on the pooled predictions. The nested estimate repeats selection in four inner group folds for each of five held-out outer folds; its recall also misses the target. Fold grouping prevents supervised reuse of examples from a held-out group, not reuse of synthetic writing patterns across groups; retrieval uses the full frozen development collection.

The [development artifact](../evals/answerability/soft-ce/development-frontier.json) records the full non-dominated development frontier, per-configuration frontiers, and nested held-out measurements. The [freeze](../evals/answerability/soft-ce/frozen.json) fixes the expanded feature set, max pair logit, ridge `0.05`, CE ranking and cutoff `-1.7962982434768673` with weights refit on all development groups; the cutoff was not recalculated on those fitted scores. It binds the development report, source and benchmark inputs by SHA-256.

## One exploratory validation

The [attempt marker](../evals/answerability/soft-ce/validation-started.json) is written exclusively before opening validation. The [result](../evals/answerability/soft-ce/validation-result.json) records the sole frozen point, with no validation frontier, refit or reselection. Validation had already been used for historical experiments, so this result is exploratory and non-independent.

| Validation method | Effective Recall@3 | Correct abstention | Leaks |
|---|---:|---:|---:|
| Historical CE | 97.12% | 38/128 (29.69%) | 0 |
| Historical CE + hard Engine gate | 42.31% | 118/128 (92.19%) | 0 |
| **Frozen soft CE** | **95.19%** | **89/128 (69.53%)** | **0** |

Soft CE added 51 correct abstentions relative to the historical CE, at a cost of 1.92 percentage points of recall. The group-cluster 95% intervals are 91.35–98.41% for recall and 59.51–79.83% for abstention; the recall point estimate clearing 95% is not evidence that recall reliably exceeds 95%. The largest remaining false-positive slice is same-entity/wrong-modifier (5/24 correctly abstained), then temporal negatives (4/12). Multi-fact recall is 77.5%, and all 16 expected-uncertain queries are returned as supported: this binary gate does not resolve ambiguity. Zero returned leaks here means no hidden/excluded/stale candidates were disclosed on the benchmark, not that every returned fact answered the question.

## Reproducibility and boundaries

Evidence: real offline pinned CE ONNX inference on CPU (one row per inference), precomputed MiniLM vectors, native in-memory SQLite, simulated reader identity and fictional data. Used Node 22.22.2 and an existing offline Python environment with `onnxruntime 1.32.0`, `tokenizers 0.22.2`, `numpy 2.5.5`. No downloads, cloud, public runtime changes or v2/v3 evaluation. The existing model adapter verifies the manifest and model/tokenizer hashes before inference.

```sh
node --experimental-sqlite --test test/memory/answerability-soft-ce.test.mjs

# Development reproduction only, in a disposable copy with no soft-ce JSON artifacts.
# Point both paths at an existing local environment and verified model directory.
CROSS_ENCODER_PYTHON="$LOCAL_PYTHON" node --experimental-sqlite \
  evals/answerability/soft-ce/run.mjs --stage development --model-dir "$LOCAL_CE_MODEL"
```

In the recorded tree neither stage will rerun once validation was attempted. Do not remove the marker to rerun validation. Any future 0.9.1 promotion requires an independently authored blind test after a separate freeze.
