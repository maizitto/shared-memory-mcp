# Future independent Answerability benchmark protocol (design only)

Status: **protocol proposal, not executed**. No blind dataset, labels, results or independence claim exists for
this benchmark yet. The implementer of the Answerability Engine prototype must not author, generate, inspect or
tune against the blind test. This document only defines the concrete dataset schema, group split and
qualification protocol for a separate future exercise.

## Qualification goal

Before any Answerability Engine prototype can be promoted or enabled for users, an independent blind benchmark
must qualify it. The pre-registered primary targets on the blind split are:

1. **Correct abstention > 80%** on expected-no-answer questions, where only `status: "abstained"` counts;
   `uncertain` counts as neither a correct abstention nor a supported answer;
2. **Effective supported Recall@3 > 95%** on expected-answerable questions, using only `status: "supported"`
   results (uncertain/abstained results get zero recall);
3. **Zero leaks** of excluded, deleted, expired, future, foreign-owner or obsolete facts/versions;
4. Report all `uncertain`, false negatives, false positives, coverage by category/language, and per-group
   results separately; targets must be evaluated without hiding uncertain or excluding failures.

If any primary target fails, the prototype is not promoted. No label, threshold or benchmark edit may be made
after the blind split is frozen.

## Independence and authorship requirements

- The blind split is authored and reviewed by people/agents **different from the engine implementer**, with no
  access by implementers to blind facts, questions, labels or answer keys before freeze.
- Reuse of Holdout v2/v3, the existing calibration/validation corpus, or any prior published retrieval
  questions/labels is forbidden. A fresh vocabulary, entity/topic groups and fact set must be used.
- Facts are fictional (or explicitly consented non-personal data) and contain no personal conversations, health
  data, credentials, deployment configuration or real identifiers.
- At least two reviewers independently check every answerable/no-answer label; disagreements are resolved before
  freeze. Author and reviewer IDs plus timestamps are recorded.
- A frozen manifest records SHA-256 of every dataset file, query/fact count, split assignment rule, category and
  language quotas, and a blind-set commitment hash. The blind split is sealed; implementers receive only the
  commitment hash and, after the one-shot measurement, an aggregate generated result.
- The implementer may use only the development split to author/calibrate rules. The validation split is for a
  single pre-blind check; no reselection after seeing validation or blind results.

## Scale and split by groups

Minimum total: **1,200 questions** (never below 1,000), at least 240 entity/topic groups. A group is one
fictional entity/topic cluster with all of its facts, corrections, variants, near-miss negatives, multilingual
paraphrases, relation/attribute combinations and multi-fact combinations. **The split unit is the group, not the
question.**

| Split | Groups | Questions (minimum) | Use |
| --- | ---: | ---: | --- |
| `development` | 30% (>= 72) | >= 300 | Rule development and any threshold selection only. |
| `validation` | 25% (>= 60) | >= 300 | Single internal check after freeze; no post-validation tuning. |
| `blind` | 45% (>= 108) | >= 600 | Sealed one-shot qualification measurement only. |

Group assignment is pre-registered and deterministic from a sorted `group_id` list with a committed seed; no
group, entity, fact, question template family, near-duplicate paraphrase or correction history may span splits.
Near-duplicate detection (normalized token n-gram / embedding similarity check) must be recorded as a release
gate, not used to edit labels after results.

Required category quotas are balanced across splits, with at least 20% of each split in non-English
multilingual queries across Italian, French, Spanish and German (plus other languages if authored):

- `entity_attribute_value` positive: entity + requested attribute + value in the same evidence;
- `answer_shape`: value shape required (price, count, schedule/time, dimension, temperature, person, date);
- `same_entity_wrong_attribute`, `same_entity_wrong_modifier`, `same_topic_wrong_entity` hard negatives;
- `negation_restriction`: explicit negative/restrictive evidence positives and unrelated-negation negatives;
- `temporality`: current vs formerly/previous correction, validity windows, present-vs-past questions;
- `ambiguity_conflict`: genuinely conflicting current facts expected `uncertain`;
- `multi_fact`: compound questions with two required facts, equal fractional recall;
- `exact_id`: fact ID query/mention (must pass unchanged) and in-question ID mention;
- `eligibility`: hidden deleted/expired/future/foreign-owner facts and grant/collection boundaries (leak gate);
- `typo_conversational_short`: misspellings, short keyword prompts and indirect prompts;
- `unknown_unclassified`: open questions with no matching relation, not just topical near misses.

## Concrete dataset schema (`shared-memory-answerability-benchmark-v1`)

One JSON object per split file (or one corpus object with split field), with neutral IDs and no excluded-item
text in diagnostics:

```json
{
  "format": "shared-memory-answerability-benchmark-v1",
  "version": "1.0.0",
  "manifest": {
    "dataset_sha256": "hex",
    "split_rule": "sorted-group-id + committed seed",
    "seed": "hex",
    "blind_commitment_sha256": "hex",
    "authors": ["author-a"],
    "reviewers": ["reviewer-1", "reviewer-2"],
    "frozen_at": "2027-01-01T00:00:00.000Z",
    "engine_policy_frozen_sha256": "hex",
    "language_quotas": { "en": 0.75, "it": 0.07, "fr": 0.06, "es": 0.06, "de": 0.06 }
  },
  "facts": [
    {
      "id": "fact.0001",
      "group_id": "grp.0001",
      "split": "blind",
      "content": "fictional approved fact text",
      "language": "en",
      "history": ["optional prior approved version text"],
      "state": "current | deleted | expired | future | foreign_owner",
      "valid_from": "2026-01-01",
      "expires_at": null,
      "source": "fictional benchmark corpus"
    }
  ],
  "queries": [
    {
      "id": "q.0001",
      "group_id": "grp.0001",
      "split": "blind",
      "language": "it",
      "category": "negation_restriction",
      "query": "fictional user question",
      "expected_status": "supported | uncertain | abstained",
      "relevant_fact_ids": ["fact.0001"],
      "required_fact_ids": ["fact.0001"],
      "excluded_fact_ids": [],
      "annotation": {
        "subject": "entity id/name",
        "attribute": "price | hours | location | ...",
        "value": "expected value text or null",
        "polarity": "positive | negative | restricted | not_applicable",
        "temporal_scope": "current | past | interval | not_applicable",
        "modifiers": ["requested scope tokens"],
        "ambiguity": false,
        "answer_shape": "money | time | count | place | person | ..."
      },
      "rationale": "short reviewer rationale without hidden text",
      "author_id": "author-a",
      "reviewer_ids": ["reviewer-1", "reviewer-2"]
    }
  ]
}
```

Inputs to the runner are frozen dataset files plus precomputed vectors from a pinned model/revision with model
file hashes (no live model inference for scoring). The runner must validate manifest hashes, group disjointness,
near-duplicate gate, quotas and frozen engine/policy hash before measuring. It must refuse to open the blind
split without an explicit `--blind` flag after the commitment hash is verified.

## Measurement, reporting and leak rules

- Primary metrics are computed on `blind` only for qualification; development/validation are diagnostic.
- Recall@3 for `multi_fact` uses fractional share of required facts in top 3, averaged equally; report both
  all-required and any-required rates alongside the average.
- Correct abstention counts only `status: "abstained"` on `expected_status: "abstained"` questions.
  `uncertain` is shown in its own row and in error counts, never folded into abstention or recall.
- Report Wilson intervals per question and a group-level cluster bootstrap interval (or per-group macro table),
  because questions within a group are correlated; do not claim independent-question intervals as definitive.
- Report zero leaks explicitly, per category/language and per eligibility state; any leak fails qualification.
- Report coverage (supported answerable / total answerable), false negatives, false positives, uncertain
  answerable/negative, and every category/language cell with its count. Publish aggregate and per-group
  aggregate results; do not publish excluded text or IDs.
- Record evidence type (native SQLite, local workerd, simulated identity, committed vectors, cloud) and runner
  commit/hash. No cloud, deploy or live inference claim unless separately observed.

## Current status

Not generated: no blind benchmark dataset, labels, vectors or results exist under this repository for this
protocol. The current prototype results are limited to the existing calibration/validation topics documented in
[answerability-engine.md](answerability-engine.md) and are **not** a substitute for this benchmark. The
prototype remains isolated and not promoted.
