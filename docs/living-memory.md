# Living memory (0.7.0)

Memory that stays useful as it grows. Everything here is read-only advice for the owner: nothing approves, merges,
rewrites or deletes a fact, and no model is called.

| Feature | Where | What it does |
| --- | --- | --- |
| `shared-memory doctor [--json]` | owner CLI | Read-only check of every collection: exact/near duplicates, possible conflicts, expired, expiring (default 14 days), not yet valid and possibly stale (no confirmation for 180 days) facts. `--stale-days`, `--expiring-days` tune it. When possibly stale facts are found, text output adds `confirm with: shared-memory confirm <id>`. |
| `shared-memory changes [--since T \| --cursor C]` | owner CLI | What changed. `T` is `2026-12-01`, `2026-12-01T09:00Z`, `24h` or `7d`. Prints a `next cursor` for the next run. |
| `get_memory_changes` | MCP tool, local and cloud | Same feed for assistants (needs `memory:read`). No arguments but `collection`: baseline cursor only. Then pass `next_cursor`. `since` is for a first sync. At most 50 per call, `has_more` signals more. |
| Smart proposals | `propose_fact` result | A pending `put` may carry `suggestions`: facts that look identical, near-identical or in possible conflict, or an unchanged update. Advisory: the proposal stays pending and the owner decides. Hints need `memory:read` and use only current approved facts. |
| Review loop signals | Local runtime (`propose_fact`, `put_fact`, `delete_fact`, `context`) | Local only: records rejections (optional reason up to 300 chars in terminal review, Studio, `review --web` and the [in-chat dialog](local.md#in-chat-review); rejecting a proposal that can no longer be applied without a reason is not recorded as a rejection of its text) and owner edits without storing rejected text; ignored after 180 days and deleted the next time a decision is recorded; `purge <id>` erases them even for a never-saved ID. Pending proposals may add advisory `previously_rejected` (same text, ignoring only repeated spaces and a final full stop, or same ID) and `already_waiting` (needs `memory:read`; shows only `fact_id` and whether it is the same ID or a similar proposal, not whether it is identical or conflicting, and no text, scores or other proposal IDs). `put_fact`/`delete_fact` add `proposal_outcome` on `NOT_FOUND`/`APPROVAL_REQUIRED`. `shared-memory context` appends a count-only reminder outside `--budget`. Reworded text under a new ID is not detected; the cloud review page is unchanged; every assistant on that collection can read the reason, and proposing the exact rejected text reveals that it was rejected, under which ID, and the reason (every attempt stays visible to the owner as waiting). |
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

To confirm a possibly stale fact without editing its text, use `shared-memory confirm <id>` in a terminal (or **Still true**
on the fact page in Memory Studio). Confirming saves a new version with today's UTC date as last confirmed and leaves all
other fields unchanged. It writes nothing if already confirmed on the same UTC day, refuses expired or not-yet-valid facts,
and does not extend an expiry. Because it creates a new version, a proposal already waiting for that fact can no longer be
applied and must be proposed again, and any fact that records a specific version of it as evidence is reported as changed.
Previous rejections stay in effect.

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
