# Living memory (0.7.0)

Memory that stays useful as it grows. Everything here is read-only advice for the owner: nothing approves, merges,
rewrites or deletes a fact, and no model is called.

| Feature | Where | What it does |
| --- | --- | --- |
| `shared-memory doctor [--json]` | owner CLI | Read-only check of every collection: exact/near duplicates, possible conflicts, expired, expiring (default 14 days), not yet valid and possibly stale (no confirmation for 180 days) facts. `--stale-days`, `--expiring-days` tune it. |
| `shared-memory changes [--since T \| --cursor C]` | owner CLI | What changed. `T` is `2026-12-01`, `2026-12-01T09:00Z`, `24h` or `7d`. Prints a `next cursor` for the next run. |
| `get_memory_changes` | MCP tool, local and cloud | Same feed for assistants (needs `memory:read`). No arguments but `collection`: baseline cursor only. Then pass `next_cursor`. `since` is for a first sync. At most 50 per call, `has_more` signals more. |
| Smart proposals | `propose_fact` result | A pending `put` may carry `suggestions`: facts that look identical, near-identical or in possible conflict, or an unchanged update. Advisory: the proposal stays pending and the owner decides. Hints need `memory:read` and use only current approved facts. |
| `shared-memory context --topic T --budget N` | owner CLI | Prints a memory block for an assistant. |
| `memory-context` prompt, `budget` argument | MCP prompt, local and cloud | With `budget` (200-32000), repeated facts are removed and facts are added in relevance order while the whole text stays within the estimate. Without it the prompt is exactly the 0.6.0 text. |

`npm run doctor` (offline Cloudflare configuration check) is a different tool from `shared-memory doctor` (memory health).
The former requires a source checkout and development dependencies; its script is not in the npm archive or
standalone macOS app. The latter requires a separately available local `shared-memory` CLI.

## Changes feed: what it guarantees

- One entry per fact, read from the **current** head after all queries: `created`/`updated` (full text and dates),
  `deleted` (id and version only), `inactive` (expired or not yet valid, no text). Each page is hydrated in one batched
  query (chunks of at most 90 ids), keeping a page within the D1 Free 50-query budget.
- A deleted or purged fact never returns text, in any call. Logical deletes keep old versions for audit, but the feed does not read them.
- The position in both ledgers is always a rowid, never a timestamp (timestamps can tie or arrive out of order). The cursor is opaque
  and bound to one collection: it marks the receipt rowid and purge rowid seen, and carries a hash of the rows at those positions.
- `since` is a first sync that can span several pages: the first call fixes high-water marks for receipts and purges in the cursor,
  and every page applies the same `since` filter until both are exhausted. The last page returns a normal cursor at those
  high-water marks (without the since fields), so commits made after the sync started arrive unfiltered on the next call, in
  `mode: "cursor"`. A normal cursor works as before.
- The anchor hashes the receipt `request_id` at rowid `r` and the purge `fact_id` at rowid `p` (and the high-water rows when a
  since sync is in progress). It detects a cursor from another ledger or collection, rowids beyond the current head, or
  missing/different rows at those positions. **Limits:** it does NOT guarantee detecting an identical restore or a history
  with the same prefix that diverges after `r`, rewrites of rows at other positions, or a ledger rebuilt with the same
  `request_id`s; a forged cursor is refused. After any restore, take a new baseline and re-read the facts you rely on.
- Pages are loss-free: the position is fixed before reading, and a commit during the call shows up in the next one.
- Limits: expiry by the passage of time is not a ledger event (use `valid_from`/`expires_at`); `since` compares commit
  timestamps and is a convenience for the first sync; after a collection restore, re-baseline and re-read facts.

## Doctor and suggestions: what they are

Word-based signals: same words (identical), word overlap of 0.75 or more (near duplicate), or the same topic with different
numbers, one text negated, or an opposite word pair (morning/evening, always/never, enable/disable, English and Italian lists).
Paraphrases and other languages are **not** compared. Every item is a question for the owner.

## Context budget

The estimate is characters / 4, not a tokenizer. The whole returned text counts. Facts are whole and verbatim (control characters
removed, as before); a fact that does not fit is omitted and counted, never cut. Conflicting facts are both kept.

## Eval

From a source checkout with development dependencies, `npm run eval:living` uses `evals/living-memory/corpus.json` (fictional, labels frozen). The npm archive and standalone app do not include the eval. `-- --check` compares with the table below; `-- --write` rewrites it.
The one false positive is `run.am.near ~ run.pm`: it is a real morning/evening conflict that the labels omitted. It is left as labelled, not edited to fit.
The paraphrase pair is a known miss. This is a small hand-written corpus, not a benchmark.

<!-- living-eval:start -->
| Check | Items | True positives | False positives | Missed | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Duplicates (identical or near) | 3 labelled | 3 | 0 | 0 | 1.00 | 1.00 |
| Possible conflicts | 5 labelled | 5 | 1 | 0 | 0.83 | 1.00 |

Pairs compared: 105 (15 fictional facts). Known misses, kept on purpose: stack.workers ~ stack.paraphrase not detected.

| Context budget (est. tokens) | Estimated size | Within budget | Facts included | Omitted for budget | Repeats removed | Text verbatim |
| ---: | ---: | :---: | ---: | ---: | ---: | :---: |
| 200 | 196 | yes | 3 | 10 | 2 | yes |
| 260 | 255 | yes | 5 | 8 | 2 | yes |
| 400 | 372 | yes | 9 | 4 | 2 | yes |
| 1000 | 499 | yes | 13 | 0 | 2 | yes |

Deleted or purged text returned by the changes feed: 0 (feed entries: 16).
<!-- living-eval:end -->
