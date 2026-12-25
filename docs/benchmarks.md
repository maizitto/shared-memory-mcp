# Retrieval on LongMemEval-S

How often does local search return the earlier chat session that holds the answer? This page measures that on [LongMemEval](https://github.com/xiaowu0162/LongMemEval)-S (cleaned, MIT).

**What is measured:** retrieval only, with the product's own write path and `search_facts` tool.

**What is not measured:** whether an assistant then answers the question correctly. Many published LongMemEval figures are end-to-end answer accuracy, so these numbers cannot be compared with them. The protocol differences below also matter when comparing with other retrieval figures.

## Results

419 questions. "Turn" stores each user turn as one fact and is the main measure; "session" stores all user text of a session as one fact.

| Configuration | Stored unit | recall_any@5 (95% Wilson interval) | recall_all@5 | ndcg_any@5 | recall_any@10, at most 10 returned facts |
| --- | --- | ---: | ---: | ---: | ---: |
| `lexical` (default: exact ID, BM25, partial words) | turn | 0.759 (0.716–0.797) | 0.425 | 0.551 | 0.761 |
| `lexical` | session | 0.907 (0.875–0.931) | 0.609 | 0.740 | 0.907 |

**With the built-in model** ([`embeddings on`](local.md#search-by-meaning-with-the-built-in-model): hybrid search, minimum similarity 0.35). Running the model over every haystack is slow, so this run uses a sample of 200 of the 419 questions that keeps the share of each type (seed 1). The size was chosen before any score of this configuration was seen. The word-only row below covers the same 200 questions.

| Configuration, same 200 questions | Stored unit | recall_any@5 (95% Wilson interval) | recall_all@5 | ndcg_any@5 | recall_any@10, at most 10 returned facts |
| --- | --- | ---: | ---: | ---: | ---: |
| `lexical` | turn | 0.790 (0.728–0.841) | 0.475 | 0.590 | 0.795 |
| `builtin` | turn | 0.895 (0.845–0.930) | 0.670 | 0.665 | 0.905 |

On recall_any@5 the built-in model was better on 27 questions and worse on 6. By type: knowledge-update 1.000 (34), multi-session 0.948 (58), single-session-assistant 1.000 (2), single-session-preference 0.714 (14), single-session-user 0.968 (31), temporal-reasoning 0.787 (61).

All scores are at session level: did the results include the right session or sessions? `recall_any` needs one of them, `recall_all` needs all of them.

| recall_any@5 by question type | Questions | `lexical`, turn | `lexical`, session |
| --- | ---: | ---: | ---: |
| knowledge-update | 72 | 0.917 | 0.986 |
| multi-session | 121 | 0.736 | 0.934 |
| single-session-assistant | 5 | 0.600 | 1.000 |
| single-session-preference | 30 | 0.300 | 0.633 |
| single-session-user | 64 | 0.875 | 0.969 |
| temporal-reasoning | 127 | 0.748 | 0.866 |

Intervals by type, the number of returned facts, search times and the outcome of every question are in [`evals/longmemeval/results.json`](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/longmemeval/results.json), without any dataset text.

### Where lexical search misses

Strict word matching asks for at least half of the words of the question. When nothing passes, the partial fallback returns at most 3 facts.

| Questions | Turn | Session |
| --- | ---: | ---: |
| Strict matching returned nothing, so the fallback ran | 162 | 85 |
| Missed at 5 (all causes) | 101 | 39 |
| … strict results, but no evidence passed the half-of-the-words rule | 50 | 31 |
| … strict results, evidence ranked below the first 5 sessions | 1 | 0 |
| … fallback, evidence at rank 4 to 10 of the partial ranking, cut by the limit of 3 | 23 | 3 |
| … fallback, evidence ranked after 10 | 13 | 0 |
| … fallback, evidence shares no topic word with the question | 14 | 5 |

The last five rows add up to the misses. The ranks beyond 3 are a diagnostic computed apart from the scored search; they are not a score the product reaches.

Because search usually returns few facts (2.7 on average for turns), recall_any@10 is close to recall_any@5.

## Protocol

It was fixed before the first scored run.

- Data: `longmemeval_s_cleaned.json`, SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`.
- Skipped, as in the official scripts: 30 abstention questions (`_abs`) and 51 without a user turn marked as evidence.
- Only user turns are stored. A fresh in-memory database per question. Each fact goes through propose, owner approval and write.
- Scoring is a port of the official `evaluate_retrieval` and `evaluate_retrieval_turn2session`, including its DCG and its relabelling of evidence sessions' other turns.
- Search is the MCP `search_facts` tool in the context the local server builds, with `limit` 10. Hybrid results that fell back to words only stop the run.

### Differences from the official retrieval scripts

- The official scripts rank the whole corpus. The product returns at most 10 facts, and only those are scored.
- When the returned facts cover fewer than k sessions, the official nDCG code compares them with an ideal that counts every turn of the evidence sessions. This can only lower ndcg_any.
- The harness raises the collection capacity with the product's own setting: in turn mode every question needs more than the default 200 facts (204 to 306).
- Text over 8000 characters is stored as consecutive facts; they count once, at the rank of the first.
- Empty user turns cannot be stored; they stay in the corpus for scoring.
- Dataset session IDs name the evidence, so none reaches the database: fact IDs are opaque, the source is the same meaningless token for every fact, and labels stay outside.
- Session dates are read as UTC. The question date is not used.

## Reproduce

Download the dataset from the LongMemEval project yourself; it is not in this repository.

```sh
node --experimental-sqlite evals/longmemeval/run.mjs --data FILE --config lexical --granularity turn --write
node --experimental-sqlite evals/longmemeval/run.mjs --data FILE --config lexical --granularity session --write
node --experimental-sqlite evals/longmemeval/run.mjs --data FILE --config builtin --granularity turn --sample 200 --seed 1 --workers 2 --cache DIR --write
```

`--config builtin` needs the built-in model installed. Add `--cache DIR` (outside the repository) to embed each repeated text only once, and `--models-dir DIR` if the model is not in the default folder. Search times of a `builtin` run with a cache are not product latency: vectors can come from disk, or the first search can include starting the model. `--sample N --seed S` runs a sample that keeps the share of each question type. `--workers N` sets the number of processes (default 3).

The lexical turn run took about 11 seconds after loading the data, with 3 processes on an 8-core Mac; the median search took 5 ms. The first `builtin` run, which computed every vector, took about 31 minutes with 2 processes; the stored result is a repeat on the release code with those vectors cached, and every question got the same scores.

## Limits

- Raw chat turns are not what Shared Memory normally holds. In use, a fact is a short statement an assistant proposes and the owner approves.
- Answers that only appear in assistant turns cannot be found, because assistant turns are not stored.
- The dataset is in English. It says nothing about other languages.
- One dataset, and small groups for some question types. The intervals assume independent questions.
- The questions are not about approval, correction, expiry or deletion, which this page does not measure.
