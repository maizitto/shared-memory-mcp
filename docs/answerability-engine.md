# Deterministic Answerability Engine prototype (0.9.1 work, isolated, not promoted)

This document describes an **offline, opt-in prototype** added for 0.9.1 work on the current branch.
It is **not wired into MCP, `search_facts`, the public Worker, Studio, CLI or any user-facing path** and is
not promoted. The prototype verifies whether the canonical evidence already returned by retrieval links the
requested entity, attribute and value; it never retrieves extra facts, grants access, changes ranking or calls a
model. The future independent qualification protocol is in
[answerability-benchmark-protocol.md](answerability-benchmark-protocol.md).

Files:

- [`evals/retrieval/experiments/answerability-engine.mjs`](../evals/retrieval/experiments/answerability-engine.mjs):
  pure JavaScript engine (no imports, no Node built-ins, no network, no mutable global state; Worker-safe as a
  pure module, but intentionally not imported by the Worker bundle).
- [`evals/retrieval/experiments/answerability-engine.json`](../evals/retrieval/experiments/answerability-engine.json):
  policy and implementation SHA-256 frozen after calibration development and before the validation run.
- [`evals/retrieval/experiments/answerability-run.mjs`](../evals/retrieval/experiments/answerability-run.mjs):
  reproducible offline runner; it opens only the topic-disjoint calibration/validation corpus, never Holdout v2/v3.
- [`evals/retrieval/experiments/answerability-regressions.json`](../evals/retrieval/experiments/answerability-regressions.json):
  fictional hard multilingual regression cases (not a benchmark).
- [`evals/retrieval/experiments/answerability-results.json`](../evals/retrieval/experiments/answerability-results.json):
  recorded aggregate results and hashes for the two allowed stages.
- [`test/memory/answerability-engine.test.mjs`](../test/memory/answerability-engine.test.mjs): contract, isolation
  and regression tests.

## Contract

`evaluateAnswerability(query, candidates, { policy })` accepts a query string and the ranked list of
**already-authorized, canonically hydrated candidates** produced by retrieval. It returns
`shared-memory-answerability-result-v1`:

```json
{
  "status": "supported | uncertain | abstained",
  "candidates": [],
  "diagnostics": {
    "format": "shared-memory-answerability-result-v1",
    "version": "answerability-engine-v1",
    "examined": 0,
    "frames": ["price"],
    "reasons": { "missing_modifier": 1 }
  }
}
```

- `supported`: at least one candidate links the requested entity, attribute and value in the same evidence
  (with no conflicting extracted value); `candidates` contains those candidates unchanged, in the original
  ranked order. Retrieval performs no reordering.
- `uncertain`: evidence is conflicting/ambiguous (for example two different prices) or temporally/partially
  conflicted. `candidates` is always `[]`. **Uncertain is not a supported answer and not a correct abstention**
  in the metrics below.
- `abstained`: no candidate supports the requested relation with the required entity, attribute, value shape,
  negation/restriction, modality or temporal scope. `candidates` is always `[]`.
- `exact_id` / mentioned-ID candidates are protected: if any candidate carries `retrieval.channels` containing
  `exact_id`, the engine returns `supported` with the complete original candidate list unchanged (no filtering or
  reordering). Exact-ID handling and grants/eligibility remain the responsibility of the existing canonical
  retrieval path; the engine receives only canonical candidates and cannot add, fetch or authorize facts.
- Diagnostics contain counts, generic frame names and reason keys **only**. They never include query text,
  candidate text, candidate IDs, dropped/rejected IDs or excluded-item metadata. Excluded, deleted, expired,
  future, foreign-owner or obsolete facts never enter the engine from canonical retrieval; leak checks stay in
  the runner.

## Deterministic method

No LLM, embedding model call, runtime dependency or network is used. Rules are pure JavaScript over the query
and the candidate text. The engine:

1. normalizes tokens across English, Italian, French, Spanish and German with a small general phrase/synonym
   table and light typo tolerance (one edit for tokens of at least five characters);
2. classifies the requested frame (price, hours, schedule, frequency, location/address, contact, credential,
   color, person, origin date, dimension, count, duration, temperature, power, condition, consequence,
   acceptance, loan, polar yes/no or keyword) and extracts scope qualifiers such as `monthly`, `parking`,
   `lunch`, `budget`, `annual`, `tide`, `adult`;
3. requires entity/proper anchors and subject-concept coverage, bound to the same fact evidence and, where
   applicable, to a relation clause containing the entity/attribute terms;
4. checks the attribute/value relation and answer shape in the same evidence (money near price, length unit
   near dimension, counted noun near count, time/date near schedule/hours, street/place evidence near location,
   person role/name near person, date near origin, power source near power, etc.) instead of accepting any
   topical candidate;
5. distinguishes explicit negative/restrictive evidence (for example `not private repairs at home`, `outside the
   morning rush`, `never leave the building`, `ink pens are not permitted`) from missing evidence; missing
   evidence is never promoted to a supported answer or to an abstention count when the engine reports `uncertain`;
6. checks simple temporal scope (`now/currently` versus `formerly/previously/used to`) and reports temporal
   conflict as `uncertain`;
7. treats multiple distinct extracted values for one query attribute as ambiguity (`uncertain`) while compound
   questions with distinct frames require every part and return `uncertain` on partial coverage.

Limits of the method: it is a shallow rule/template engine, not logical entailment or answer generation. The
multilingual lexicon is finite, paraphrases may be missed, a value of the right shape can be attached to the
wrong relation in an adversarial sentence, and ambiguity is detected only from extractable value signatures.
These limits are why the prototype stays isolated until an independent blind benchmark qualifies it.

## Evidence and measurements

Evidence is **native in-memory SQLite**, **committed BGE-M3 fixture vectors**, fictional corpus data and
simulated owner/assistant identities. There is no live inference, network, cloud observation or independent
blind evaluation. Existing frozen experiments (`frozen_support_score`, `frozen_answer_shape`) were replayed
with their existing frozen policies/implementation hashes on the same calibration/validation rows only. The
historical holdout runners and recorded holdout reports were not run or modified, and Holdout v2/v3 questions
were not opened for tuning.

Metrics are strict:

- **Effective supported Recall@3**: Recall@3 over answerable queries using only `status: "supported"` results.
  `uncertain` and `abstained` return no candidates and therefore get zero recall.
- **Correct abstention**: unanswerable queries with `status: "abstained"` only. `uncertain` is reported
  separately and is **not** counted as correct abstention or as a supported answer.
- **False negatives**: answerable queries not fully supported. **False positives**: unanswerable queries with
  supported candidates. **Uncertain** is split by answerable/unanswerable. **Leaks** count excluded/obsolete
  versions returned in candidates (zero required).

Calibration topics (`harbor, ridge, verde, lantern, orchard`, 47 questions: 25 answerable / 22 negative):

| Method | Effective Recall@3 | Abstained (no-answer) | Uncertain | False positives | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| Hybrid baseline | 1.000 | 1/22 (0.045) | 0 | 21 | 0 |
| Frozen support-score | 1.000 | 14/22 (0.636) | 0 | 8 | 0 |
| Frozen answer-shape | 1.000 | 18/22 (0.818) | 0 | 4 | 0 |
| Answerability Engine | 1.000 | 22/22 (1.000) | 0 | 0 | 0 |

Calibration coverage: 25/25 answerable fully supported; 22/22 negative abstained; 0 false negatives, 0 false
positives, 0 uncertain, 0 leaks. The calibration target check passes.

Topic-disjoint validation topics (`vesper, mira, quill, tamsin`, 40 questions: 20 answerable / 20 negative;
same frozen policy and implementation hash):

| Method | Effective Recall@3 | Abstained (no-answer) | Uncertain | False positives | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| Hybrid baseline | 1.000 | 0/20 (0.000) | 0 | 20 | 0 |
| Frozen support-score | 1.000 | 12/20 (0.600) | 0 | 8 | 0 |
| Frozen answer-shape | 1.000 | 8/20 (0.400) | 0 | 12 | 0 |
| Answerability Engine | 0.700 | 19/20 (0.950) | 2 answerable / 0 negative | 1 | 0 |

Validation coverage and errors: 14/20 answerable fully supported; 2 answerable `uncertain`; 4 answerable
`abstained`; 19/20 negative `abstained` (Wilson 95% 0.764–0.991); 1 negative got a supported false positive;
6 false negatives; 0 uncertain negatives; 0 leaks. Supported Recall@3 is **0.700** (below the >0.95 target),
even though abstention is 0.950 (>0.80). The validation target check reports `recall_at_3_gt_95: false` and
`targets_met: false`.

**Promotion decision:** the combined targets (>80% abstention and >95% effective Recall@3 with zero leaks) are
met on calibration but **not met on the topic-disjoint validation split** (0.700 Recall@3 vs 0.950 abstention).
Per the task's rule, the prototype is **not promoted** and remains isolated from users. Calibration overstates
transfer; the validation split is only topic-disjoint and is not an independent blind benchmark (the same
solution author produced the rules and saw the existing calibration/validation fixtures while implementing).
No validation-driven reselection or engine change was made after freezing the policy.

## Reproduce without a model or network

```sh
node --experimental-sqlite evals/retrieval/experiments/answerability-run.mjs calibration --check
node --experimental-sqlite evals/retrieval/experiments/answerability-run.mjs validation --check
node --experimental-sqlite --test test/memory/answerability-engine.test.mjs
```

The runner prints aggregate metrics and hashes only (no query text, labels or result IDs) and exits non-zero on a
recorded-result mismatch. `--write` updates only the selected stage; `validation` requires the frozen policy
and matching implementation SHA-256. The recorded policy/engine hash is
`6abf04e0ec5263eace5526fbc04dc16eb5da82effa766e3fa2e8b29e7ede5f8e` for
`evals/retrieval/experiments/answerability-engine.mjs`.
