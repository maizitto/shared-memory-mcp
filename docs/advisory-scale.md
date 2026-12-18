# A6: local advisory read scale

## Budget (fixed before running)

This is a local interactive-read budget, not a release SLA or a CI assertion.
The benchmark runs the same fully signed 10,000-fact SQLite collection in both
modes, with maximum normal result sizes. Budget per operation:

| Tool | Mode | First-call p95 | Steady p95 | Max SQL statements/call |
| --- | --- | ---: | ---: | ---: |
| `list_facts` (50) | off | 300 ms | 200 ms | 4 |
| `list_facts` (50) | advisory | 300 ms | 200 ms | 620 |
| `search_facts` (10, lexical) | off | 250 ms | 180 ms | 16 |
| `search_facts` (10, lexical) | advisory | 250 ms | 180 ms | 150 |

Paired steady advisory-minus-off p95: at most **100 ms** for list and
**50 ms** for search. Peak RSS: **256 MiB** per measurement process.
These are engineering targets: roughly a fifth of a second for steady
interactive reads, with separate allowances for first use and for the cost
of each returned result's verification. Statement ceilings target this
local workload, not D1 quotas. The measured workload must actually verify
100% of returned results in advisory and 0% in off.

## Reproduce

From the repository root with Node 22.16+ (22.x), 23.11+ (23.x), or 24+,
on a supported POSIX local filesystem:

```sh
node --experimental-sqlite evals/trust/advisory-scale.mjs
```

Budget and source fingerprint are printed on stderr before fixture creation.
Stdout reports JSON, including the measurements even if a budget is exceeded
(exit 1). Assertion errors and timeouts invalidate the run. There is one child
at a time: 60 s for fixture setup, 10 s per measurement child, 180 s total
and 256 MiB V8 old-space per child (not an RSS limit). The parent deletes the
private temporary directory in `finally`. There is no existing-database input,
network, model inference, hardware signer, operator keystore or personal data.

### Fixture and sampling

- One temporary, file-backed native SQLite database, one collection configured
  for 10,000 live IDs. All facts are fictional, short, current, version 1, without
  links/witnesses or history. Normal approval and receipt triggers store the
  heads from synthetic proposals. Production attestation APIs create a
  contiguous v2 receipt chain signed by one freshly generated software ES256
  key. The private key never leaves the fixture process. All 10,000 receipts
  are signed in the fixture, including all facts accessed by either mode.
- Calls run through the local JSON-RPC `handleLine` with the production file
  binding and no pins. Explicit `off` disables per-fact cryptographic
  verification, **not** base trust/evidence projection. Advisory additionally
  verifies the returned records and checks anchor status (absent); it does not
  verify the entire collection on every call. Instrumentation counts real
  `crypto.subtle.verify` invocations and `true` results, and independently
  asserts the response statuses; setup-time signature checks do not count.
- Twenty fresh processes/SQLite handles per tool × mode, in rotating order.
  In each process the first read is measured, the next two are discarded as
  warmups, then four reads are measured (20 first and 80 steady per cell).
  List always reads the first page. Search rotates through 20 fixed two-word
  queries, each combining a sector token (500 hits) with a shared token
  (10,000 hits); the harness checks the returned IDs/order for both modes.
  The matching trial and intra-process position are paired for deltas.
- Timing starts at `handleLine` and ends when the reply is ready. This includes
  JSON-RPC handling, local usage writes where applicable, DB work, ranking and
  trust/verification. It excludes process start/imports, opening the database,
  fixture creation, stdin/stdout transfer and harness-side reply validation.
  “First” means first tool call in a fresh process, **not** cold disk/OS cache.
  Non-ledger usage rows are cleared before each child is timed. Quantiles use
  nearest rank (`ceil(p × n)`); 20 first calls give a coarse p95 (19th sorted
  value), not a precise tail estimate. Steady samples within a child are not
  independent.
- SQL metrics count executed statements at the SQLite boundary, including
  raw read fences, telemetry and transaction boundaries. SQL time sums native
  prepare/execute wall time (including row materialization); returned SQL rows
  are not rows visited by SQLite's query engine. RSS and JS heap used are
  sampled immediately after each call; max RSS is the OS process high-water
  mark and also includes startup and warmup. Timing includes observer overhead.
- No derived lexical documents or vectors are built. Local lexical BM25 ranks
  current canonical rows at query time; `index_status: indexed` and the
  10,000 locally completed index jobs are commit bookkeeping, not evidence of
  retrieval indexing or signature checks. Ordinary SQLite schema indexes stay
  enabled. The experiment does not time indexing, sync or full-chain audit.

## Observed result — 2026-12-18

Native `node:sqlite` 3.53.0, Node 22.22.2, Darwin 27.0.0 arm64; simulated local
identity. Working tree based on `9a7294b`, with the harness's measured source
fingerprint (all `.mjs` under `local/` and `src/memory/`, plus the harness):
`6a25055c3da8dc229b3a8d412e77dd8df718f3e359720215519c674ddaefd688`.
Fixture setup took 11.1 s, database size was 25.4 MiB after close, and the run
took 140.3 s including setup and all child launches.

| Tool | Mode | First ms p50 / p95 | Steady ms p50 / p95 | SQL first ms p50 / p95 | SQL steady ms p50 / p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| `list_facts` | off | 181.9 / 193.8 | 141.9 / 148.4 | 60.9 / 67.0 | 55.0 / 59.2 |
| `list_facts` | advisory | 387.8 / **428.4** | 333.8 / **377.3** | 234.3 / 270.4 | 222.7 / 255.9 |
| `search_facts` | off | 209.4 / 227.6 | 153.2 / 164.8 | 43.3 / 49.8 | 36.6 / 42.4 |
| `search_facts` | advisory | 254.6 / **276.9** | 192.0 / **201.2** | 78.2 / 101.3 | 70.2 / 76.3 |

Paired advisory-minus-off p50 / p95 in ms: list first **203.7 / 244.3**,
steady **192.1 / 232.2**; search first **45.0 / 66.6**, steady **38.5 / 48.6**.
These are quantiles of the paired differences, not differences of quantiles.

| Tool | Mode | SQL/call (reads + writes + tx) | SQL rows returned/call | RSS p95 first / steady / peak MiB | Heap used p95 first / steady MiB | Real successful verifications / returned results |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `list_facts` | off | 3 (3 + 0 + 0) | 30,000 | 113.3 / 137.9 / 140.6 | 43.5 / 56.8 | 0 / 5,000 (0%) |
| `list_facts` | advisory | 560 (560 + 0 + 0) | 30,457 | 115.1 / 141.9 / 145.6 | 15.0 / 37.6 | 5,000 / 5,000 (100%) |
| `search_facts` | off | 15 (3 + 10 + 2) | 20,010 | 120.0 / 135.9 / 136.7 | 24.0 / 23.0 | 0 / 1,000 (0%) |
| `search_facts` | advisory | 133 (121 + 10 + 2) | 20,108 | 121.4 / 137.7 / 138.4 | 26.1 / 26.1 | 1,000 / 1,000 (100%) |

SQL counts and returned-row counts are constant within each cell. Verification
totals count result occurrences across first and steady samples, not distinct
signatures: list covers 50 distinct facts and search 200 (including the list's
50). No WebCrypto verification attempt returned false. Heap snapshots are
GC-sensitive and are not estimates of total or retained allocations.

**Budget failed (exit 1).** Both advisory tools missed both absolute p95 limits;
list also missed its paired steady delta target (232.2 vs 100 ms). Search passed
its paired steady delta target (48.6 vs 50 ms), but with little margin.
All SQL-count, RSS and signature-coverage targets passed. Statement count is
not a sufficient proxy for cost: off still reads the collection for base trust
projection, and advisory list adds 557 statements to that baseline. For list,
steady median SQL time increases by about 168 ms while median end-to-end time
increases by about 192 ms. This points to SQLite work as a priority for
follow-up, not a causal breakdown of the cost of crypto, receipt lookups or
snapshot checks.

This is one run on one working tree and machine; it does not qualify different
result limits or corpus sizes, longer or multiply versioned records, contested
facts, mixed signed/unsigned histories, pinned keys, concurrency, strict mode,
cloud/workerd, client transport overhead or hardware. No production service
changes were made in that baseline run.

## Follow-up: bounded local reads

The original run above remains unchanged. For the before/after comparison the
same harness was rerun on source snapshots; no thresholds, sample counts,
queries, fixture or signing behavior changed. The repeated baseline has the
same source fingerprint as the original run.

### Profile and changes

- The baseline measured 560 SQL statements for one signed page of 50.
  `EXPLAIN QUERY PLAN` for the receipt point lookup showed that the receipt
  primary key only constrained the owner and collection. The new local index
  also constrains fact ID and version. Local base signature metadata fetches
  just the returned fact/version pairs rather than unrelated histories.
- The local current list asks SQLite for at most `limit + 1` eligible rows.
  The local trust query reads the current heads of the displayed facts, all
  needed outgoing targets and inbound conflict sources, at one SQLite snapshot.
  SQLite still scans live heads for inbound links, so a link from an off-page
  fact is not lost. The query plan uses keyed joins from the wanted/relevant IDs
  for fetching displayed and target rows. This avoids transferring all
  collection payloads into JS for trust projection, but does not bound the
  work of a collection with genuinely many inbound conflicts. Target
  extraction uses the same JSON parser as digest verification so duplicate
  members in directly edited rows cannot hide an authenticated edge.
- File-bound **current advisory** list/search use one joined snapshot for the
  page's attestation inputs and share imported public keys/fingerprints for
  that request only. They still run the envelope signature and canonical
  payload verification for every signed result. The existing response fence
  checks SQLite epochs, expiry, grants and anchor consistency across awaits;
  strict and historical reads keep point verification. Derived indexing is
  still disabled in the benchmark. Lexical search continues to rank the full
  current canonical snapshot, with one query pattern reused across documents.

### Before → after, same machine and settings

The final source fingerprint is
`06f8ec15e1df8cb54ad4773e6b8aca165cd2e3b33ccf7f3d09b356a6b313ddf2`.
The presence-signer module also changed in parallel and is included in this
fingerprint; it is not loaded by this harness. The harness itself was compared
byte-for-byte with the baseline. Setup was 10.7 → 9.9 s, SQLite file size after
close was 25.4 → 25.9 MiB, and total wall time was 137.8 → 51.9 s.

| Tool | Mode | First ms p50 / p95 | Steady ms p50 / p95 | SQL first ms p50 / p95 | SQL steady ms p50 / p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| `list_facts` | off | 181.0 / 190.6 → 52.0 / 53.3 | 140.7 / 148.5 → 23.0 / 28.8 | 60.5 / 67.0 → 20.9 / 21.7 | 55.1 / 60.0 → 20.4 / 25.2 |
| `list_facts` | advisory | 379.6 / 458.9 → 66.1 / 71.5 | 317.6 / 346.1 → 32.6 / 38.2 | 233.9 / 291.9 → 20.8 / 22.9 | 211.0 / 234.9 → 20.1 / 23.7 |
| `search_facts` | off | 206.6 / 237.6 → 126.1 / 137.4 | 151.7 / 161.1 → 78.0 / 84.1 | 43.4 / 60.5 → 42.4 / 45.8 | 36.6 / 41.7 → 39.1 / 45.3 |
| `search_facts` | advisory | 252.5 / 268.3 → 133.6 / 137.5 | 187.5 / 205.0 → 81.0 / 88.0 | 78.4 / 84.2 → 42.4 / 44.0 | 68.4 / 82.1 → 37.1 / 42.8 |

| Tool | Mode | SQL statements/call | SQL rows returned/call | Peak RSS MiB | Real successful verifications / returned results (unchanged) |
| --- | --- | ---: | ---: | ---: | ---: |
| `list_facts` | off | 3 → 3 | 30,000 → 151 | 141.4 → 81.7 | 0 / 5,000 |
| `list_facts` | advisory | 560 → 12 | 30,457 → 209 | 145.6 → 86.8 | 5,000 / 5,000 |
| `search_facts` | off | 15 → 15 | 20,010 → 10,020 | 136.9 → 128.6 | 0 / 1,000 |
| `search_facts` | advisory | 133 → 24 | 20,108 → 10,038 | 138.2 → 110.0 | 1,000 / 1,000 |

**Budget passed (exit 0; no exceeded limits).** Paired steady delta p95:
209.9 → **15.6 ms** for list (budget 100 ms), 54.5 → **10.5 ms** for search
(budget 50 ms). Search off still ranks the full live snapshot; its steady
SQL p95 actually increased slightly while end-to-end latency fell. RSS is
still a process high-water mark, not a per-request allocation measure.
Dense relations, many versions, pinned keys, concurrency and other machines
are not qualified by this workload.

Five new regression tests cover constant SQL work at page sizes 2 and 50,
actual crypto execution, bounded materialization, bidirectional trust and
grants, revocation and signature/payload integrity, a signed purge predecessor,
and fail-closed behavior on concurrent deletion and expiry. The focused run
including existing trust, anchor and revocation tests passed **42/42**. The
isolated full gate passed workerd (**39/39**), both demos, retrieval eval
check, and dry-run build. `npm test` was **676/678** in that snapshot:
package-doc inventory (five declared guides not tracked) and the concurrent
presence-signer protocol test (`Missing expected rejection: unsolicited`)
remain outside A6. `npm run check` stopped at the same package-doc inventory
guard. No packaging or signer tests were changed to clear these gates.
