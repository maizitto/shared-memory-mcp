# Shared Memory MCP 0.9.0 evolution guide

This guide describes the 0.9.0 evolution line: a signed and tamper-evident receipt ledger, evidence-bound
facts with deterministic drift detection, calibrated abstention, bitemporal reads, a dependency-aware context
compiler, local usage telemetry, zero-trust signed sync, layered overlays, a Git-backed team ledger and
configurable collection capacity.

The core promise of the project does not change: **an assistant can propose a fact, but nothing becomes memory
until the owner has seen the exact text and approved it**. Everything in 0.9.0 is additive. Databases and D1
instances created by 0.8.0 continue to open, the canonical ledger, approval capability and derived indexes keep
separate responsibilities, and the public Worker imports neither Node SQLite, the filesystem, `local/**` nor test
harnesses. The service still ships with zero runtime npm dependencies and calls no generative model.

Evidence types are stated explicitly below. Most tests use **native SQLite** (Node 22 `node:sqlite`); sync and
some HTTP paths are also exercised in **local workerd/D1**; identities and keys in tests are fictional and
locally generated. There is no independent security audit. Cloud deployment, latency and cost remain unmeasured.

Related reading: [architecture](architecture.md), [local mode](local.md), [living memory](living-memory.md),
[Memory Studio](studio.md), [retrieval evaluation](retrieval-evaluation.md), [recovery](recovery.md) and
[CHANGELOG](../CHANGELOG.md).

## 1. Cryptographically signed and tamper-evident ledger

### What it adds

Every committed receipt can now be attested in a per-collection hash chain with an **ES256** (ECDSA P-256 +
SHA-256) signature, using WebCrypto only. This closes the main local-mode gap: a process with raw SQLite access
can no longer silently edit stored fact text without the change being detectable.

- `src/memory/attestation.mjs` is a pure Worker-safe module:
  - canonical receipt envelope over the `memory_receipts` fields plus `prev_hash`;
  - `chain_hash = SHA-256(prev_hash || canonical_receipt)`, with a genesis value of 64 zeros per
    `(owner_id, collection_id)`;
  - ES256 key generation, JWK import/export and chain-hash signing/verification;
  - owner key registration, listing and revocation;
  - `attachReceiptAttestation`, `verifyCollectionChain` and `verifyFactAttestation`.
- `src/memory/attestation-schema.mjs` adds two tables, `memory_attestation_keys` and
  `memory_receipt_attestations`, without altering the existing receipt triggers. The generated migration is
  [0003_attestation.sql](../src/memory/migrations/0003_attestation.sql).
- `src/memory/ledger.mjs` and the MCP/local runtime accept an optional attestation mode:
  - `off` (default): unchanged 0.8.0 reads;
  - `advisory`: reads return an `attestation` metadata block (`status`, `key_id`) and never silently hide
    tampering;
  - `strict`: reads refuse tampered or unsigned records with `TAMPERED_RECORD`; no altered text is returned.
- Owner CLI commands: `keys init [--label ...] [--no-passphrase]`, `keys list [--json]`,
  `keys revoke <key-id>` and `verify [--collection ...] [--strict] [--json]`. `verify --strict` exits 1 if any
  receipt is unsigned or only partly signed; `verify` alone exits 1 when the chain is tampered.
- Approvals through `review`, `set`, Studio (`local/studio/actions.mjs`) and `setFactDirect` sign the new
  receipts automatically when an active local key is configured. Local MCP reads honor
  `--attestation off|advisory|strict` (or `SHARED_MEMORY_ATTESTATION`).

### Local keystore and signer contract

`local/keys.mjs` stores private keys only in files under the keystore directory (default
`~/.shared-memory-mcp/keys`, or `--keys-dir` / `SHARED_MEMORY_KEYS_DIR`). The directory is mode 0700 and key
files are mode 0600. Keys may be stored unencrypted (`--no-passphrase`) or protected with a passphrase
(PBKDF2-SHA256 with 210,000 iterations plus AES-256-GCM). The database stores only public JWKs and key metadata.
The first key becomes active; `keys revoke` selects another active local key when one is available.

Signing is expressed through a small pluggable contract:

```js
{ key_id, alg: 'ES256', sign(chainHash) => base64url signature }
```

Any hardware or agent-backed signer that fulfills that contract can replace the file-backed signer. Two
signers ship in this branch: the file-backed signer above, and an external command signer bridge
(`local/external-signer.mjs`, descriptor format `shared-memory-external-signer-v1`). An external descriptor
contains no private key: it stores the command and arguments, runs them without a shell with the 64-hex chain
hash on stdin (15 s timeout) and expects the raw 64-byte IEEE P1363 ES256 signature as base64url on stdout.
The macOS app sources include a Secure Enclave / Touch ID helper
(`scripts/macos/app/StudioKeychainSigner.swift`) for the same ES256 contract (`biometryCurrentSet`, P-256 key
that never leaves the Secure Enclave). Registration of an external signer is programmatic via
`registerExternalSignerKey`; the CLI `keys` command only creates file-backed keys today. SSH agents or WebAuthn
signers can use the same shared library contract.

The macOS helper is compiled only in the macOS app build and its hardware behavior is not exercised by the
Node CI suite. The external bridge validates descriptor fields, command arguments and signature encoding, and
reports `EXTERNAL_SIGNER_FAILED` on failure or malformed output.

### What verification checks

`verifyCollectionChain` walks the attestation chain in `seq` order and reports concrete codes:

- `CHAIN_GAP`, `CHAIN_BROKEN`, `CHAIN_HASH_MISMATCH` for missing, reordered or edited links;
- `SIGNATURE_INVALID`, `KEY_UNKNOWN`, `KEY_REVOKED` for bad or untrusted signatures (revocation is compared with
  `signed_at_ms`, so signatures made before revocation still verify);
- `PAYLOAD_DIGEST_MISMATCH`, `PAYLOAD_MISSING`, `ORPHAN_VERSION` for direct edits to `memory_versions` or
  `memory_facts`;
- `RECEIPT_MISSING`, `UNATTESTED_HEAD`, `HEAD_STATE_MISMATCH` for receipts or heads outside the attested chain.

Purged tombstones participate in the chain without exposing text: the receipt digest is `purged` and no payload
is required.

### Honest limits

- Signing protects the ledger against direct edits made without access to the signing key and against MCP/agent
  tampering. It does **not** protect against an attacker who controls both the database and the keystore, or who
  can make the owner's process sign a forged approval. That is the same trust boundary as any local single-user
  tool.
- Public keys are registered in the same database they verify against by default. An operator who can rewrite
  the whole SQLite file can also replace the registered key. Keep key fingerprints in an independent place
  (backup, printed record, external log) if you need to detect whole-database replacement. There is no public
  transparency log.
- `strict` treats unsigned legacy receipts as failures. Existing 0.8.0 databases start with unsigned history;
  they remain readable in `off`/`advisory` and become fully `verified` only as new signed receipts accumulate or
  after an explicit migration decision. There is no bulk signing command for historical receipts yet.
- The passphrase may come from `SHARED_MEMORY_KEY_PASSPHRASE`, which is visible to processes that can inspect the
  environment. Without the environment variable the CLI prompts in a terminal.
- Stored metadata (ids, versions, timestamps, sources, payload text) is not encrypted. Signatures prove
  integrity and authorship by the registered key, not confidentiality.

Tests: [attestation.test.mjs](../test/memory/attestation.test.mjs),
[local-attestation.test.mjs](../test/memory/local-attestation.test.mjs),
[studio-evolution.test.mjs](../test/memory/studio-evolution.test.mjs).

## 2. Evidence-bound memory and drift detection

### Links and witnesses

`src/memory/evidence.mjs` (pure, Worker-safe, no filesystem) adds two optional fields to `put` payloads:

- `links` (at most 16): `{ target_id, type }` with `type` in `depends_on`, `supersedes`, `contradicts`,
  `scoped_to`;
- `witnesses` (at most 8): deterministic checks:
  - `{ kind: 'fact_version', collection?, fact_id, version }` — usable in local and cloud D1;
  - `{ kind: 'file_exists', path }`;
  - `{ kind: 'file_sha256', path, sha256 }`;
  - `{ kind: 'json_path', path, pointer, expected }` (RFC 6901 pointer);
  - `{ kind: 'text_contains', path, needle }`.

Both fields are bound into the proposal digest when present. When omitted, the 0.8.0 payload and digest are
unchanged bit for bit. `propose_fact` accepts them, `factView` exposes them only when present, and
`evaluateFactDependencies` detects dependency drift (`missing`, `deleted`, `expired`, `not_yet_valid`),
simultaneously active `supersedes` and explicit `contradicts` links. `doctor` includes these structural
signals without changing the frozen living-memory corpus.

### Workspace evaluator

`local/witnesses.mjs` evaluates workspace witnesses against a local directory. Paths are workspace-relative and
cannot be absolute, contain backslashes, `..` or empty segments. Symlinks that resolve outside the workspace
are refused, non-regular files are refused and reads are capped at 1 MiB. Each witness reports
`status: 'ok' | 'drifted' | 'unverifiable'` with a reason and optional observed value.

- CLI: `shared-memory verify-evidence [--workspace DIR] [--collection ...] [--json]` exits 1 on any drift;
  `shared-memory doctor --workspace DIR` includes the same evidence in its read-only report.
- Memory Studio's Health view exposes the evidence/drift summary.
- Layout: `npm run eval:evidence -- --check` on fictional Aurora fixtures reports **9/9 true positives,
  precision 1.00, recall 1.00, 0 false positives**. Eight workspace witnesses across eight facts: 4 ok,
  4 drifted, 0 unverifiable. Dependency drift: 3; active supersedes: 1; explicit contradictions: 1; clean facts
  drifted: 0. See [evidence fixtures](../evals/evidence/corpus.json) and [runner](../evals/evidence/run.mjs).

### Honest limits

- A witness proves only what it says: a file exists, its bytes hash to a value, a JSON pointer equals a value,
  a substring is present, or a fact version exists. It does not prove the fact is semantically true.
- Workspace witnesses are **local only**. The cloud Worker never reads files; `file_*`, `json_path` and
  `text_contains` witnesses are reported as unverifiable outside a local workspace that supplies the file.
  `fact_version` works anywhere.
- Drift detection is advisory. It never rewrites, approves or deletes a fact; the owner decides what to do.
- A drifted witness does not by itself mean a fact is wrong — code may legitimately have changed. Review the
  reason and update or supersede the fact through the normal approval flow.

Tests: [evidence.test.mjs](../test/memory/evidence.test.mjs),
[local-witnesses.test.mjs](../test/memory/local-witnesses.test.mjs),
[cli-evolution.test.mjs](../test/memory/cli-evolution.test.mjs).

## 3. Calibrated abstention

`src/memory/abstention.mjs` is a pure, model-free, opt-in gate for semantic and hybrid retrieval. The policy
(`abstention-v1`) combines:

- a similarity floor (`hybridFloor`) for candidates the lexical channel also found;
- a higher floor (`semanticOnlyFloor`) for semantic-only candidates;
- optional lexical-support confirmation (`minLexicalOverlap`, `lexicalWaiverSimilarity`);
- a margin gate (`minMargin`, `marginK`, `marginExemptSimilarity`) that withholds a flat cluster of moderate
  similarity candidates, which is what topical near misses usually look like.

Exact-ID candidates always pass. The policy is passed explicitly via `abstentionPolicy`; with no policy the
existing search code paths are unchanged. Parameters are calibrated on the development split only
(`calibrateAbstentionPolicy` / `evals/retrieval/abstention.mjs`).

### Recorded results (unmodified)

Chosen policy on the 27 development v2 questions (5 negative):

```json
{"hybridFloor":0.5,"semanticOnlyFloor":0.5,"lexicalOnly":"keep","minLexicalOverlap":0,"lexicalWaiverSimilarity":0.65,"minMargin":0.04,"marginK":3,"marginExemptSimilarity":0.75}
```

Development: Recall@3 1.000 -> 1.000, abstained 0 -> 4 of 5.

| Set | Mode | Recall@1 | Recall@3 | MRR@5 | Abstained | Leaked |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| holdout v2 (27) | Baseline hybrid | 0.955 | 0.955 | 0.955 | 2/5 | 0 |
| holdout v2 (27) | Calibrated | 0.955 | 0.955 | 0.955 | 4/5 | 0 |
| holdout v2 (27) | Ablation: margin gate off | 0.955 | 0.955 | 0.955 | 2/5 | 0 |
| holdout v3 (180) | Baseline hybrid | 0.938 | 0.996 | 0.991 | 20/52 | 0 |
| holdout v3 (180) | Calibrated | 0.844 | 0.867 | 0.867 | 28/52 | 0 |
| holdout v3 (180) | Ablation: margin gate off | 0.938 | 0.996 | 0.991 | 20/52 | 0 |

Answerable questions left with no result by the calibrated policy: 1 on holdout v2, 17 on holdout v3.

### Honest limits

- The development split has only **five negative questions**, which is far too small to fit a margin/lexical
  policy safely. On Holdout v3 the margin gate raises abstention (20/52 -> 28/52) but cuts Recall@3 from
  0.996 to 0.867; the ablation shows the margin gate is responsible. On Holdout v2 recall is unchanged. This is
  a real trade-off, not a hidden win.
- Because of that trade-off, `npm run eval:abstention -- --check` reports the Holdout v3 Recall@3 guard as
  **FAILED** (0.996 -> 0.867). The check intentionally records the failure instead of relaxing the claim;
  abstention stays opt-in and is not enabled by default in `search_facts`.
- An empty result still never proves the collection has no answer. It means the gate declined to present weak
  candidates.
- Calibration requires a representative development set of negatives for the target corpus; the published
  labels were not edited to fit the policy.

Runner: [abstention.mjs](../evals/retrieval/abstention.mjs); baseline context in
[retrieval evaluation](retrieval-evaluation.md) and [Holdout v3](../evals/retrieval/v3/README.md).

## 4. Bitemporal reads, context compiler and local usage telemetry

### Bitemporal queries (`as_of`)

`src/memory/bitemporal.mjs` adds read-only transaction-time and validity-time queries over the existing tables:

- `getFactAsOf(db, principal, { collection, id, valid_at, recorded_at })`;
- `listFactsAsOf(db, principal, { collection, valid_at, recorded_at, limit })`.

Semantics: for each fact choose the latest version whose `recorded_at_ms <= recorded_at`; if that version is a
`delete`, the fact did not exist then. The chosen version must satisfy `valid_from <= valid_at < expires_at`.
Purged facts never return text. Each call takes one atomic snapshot with `db.batch` across purge tombstones,
versions and heads, so a concurrent commit or purge cannot split the read. `recorded_at` defaults to now and
accepts the same ISO 8601 forms as the ledger (date, date-time, `Z` or offset; impossible dates refused).

- MCP: optional `valid_at` and `recorded_at` on `get_fact` and `list_facts`; the tool list stays at seven.
- CLI: `shared-memory as-of --at <ISO> [--recorded-at <ISO>] [--id <fact-id>] [--collection <name>] [--limit <n>] [--json]`.
- Memory Studio: the Library fact detail exposes a read-only time-travel panel, and Health shows evidence/drift
  and local usage sections.

Limits: current grants are checked; time travel does not bypass collection authorization. `listFactsAsOf` is
bounded to 50 facts per call. Purged facts never reappear, even with `recorded_at` before the purge. A deleted
fact can be inspected in history but as-of returns it as absent. Times are compared with millisecond storage
precision; clock order within the same millisecond is resolved by version ordering, not by an external ledger.

Tests: [bitemporal.test.mjs](../test/memory/bitemporal.test.mjs).

### Dependency-aware context compiler

`src/memory/context.mjs` now resolves `depends_on` links transitively when candidate facts carry them. It uses
the pure `resolveDependencyClosure` in `src/memory/evidence.mjs` (depth limit 8), orders dependencies before
dependents, and reports a deterministic manifest in `stats`:

- `included`, `omitted_for_budget`, `deduplicated`;
- `dependencies_added`, `missing_dependencies`, `cycles`.

The budget estimate remains characters / 4, never a tokenizer. Facts remain whole and verbatim (control
characters removed, closing markup escaped); a fact that does not fit is omitted, never cut. Without a budget, or
without any `depends_on` among candidates, the prompt text matches the 0.7.0 behaviour. The compiler does not
approve or rewrite facts and does not follow `contradicts` links into unrelated facts.

### Local usage telemetry

`local/usage.mjs` adds a local-only table `memory_local_usage(owner_id, collection_id, fact_id, read_count,
search_hit_count, last_accessed_ms)`. The local runtime updates it on `get_fact` and `search_facts`. It is never
imported by the public Worker and never synchronized.

- `shared-memory doctor --usage [--unused-days N]` (default 90 days) reports accessed facts, top accessed facts,
  never-accessed facts and cold facts. Without `--usage` the legacy doctor report is unchanged.
- Memory Studio's Health model reads the same usage report.
- This is operational telemetry, not a security signal and not an eval of relevance. It records that a fact
  was returned, not that an assistant used or believed it. Clearing the table or the database resets it.

Tests: [local-usage.test.mjs](../test/memory/local-usage.test.mjs),
[living.test.mjs](../test/memory/living.test.mjs).

## 5. Zero-trust local/cloud signed sync

### Protocol

`src/memory/sync.mjs` (Worker-safe) defines the canonical bundle format
`shared-memory-signed-delta-v1`: an ordered list of entries `{ receipt, version_row, attestation, purged }`
plus `since_seq`, `last_seq`, `has_more`, `tip_hash` and the public keys referenced by the entries.

- `exportSignedDelta(db, principal, { collection, since_seq, limit })` exports attested receipts after a
  sequence number. Unsigned receipts are not exported as signed history. Purged facts are exported as
  tombstones with no version payload.
- `applySignedDelta(db, principal, bundle)` verifies **everything before writing anything**: format, owner and
  collection authorization, sequence continuity, previous hashes, chain hash, payload digest, signature against
  a known (or explicitly trusted) key, revocation time and idempotent receipt compatibility. A tampered bundle
  fails with `SYNC_TAMPERED`; an unknown key fails with `SYNC_UNTRUSTED_KEY`; a revoked key fails with
  `KEY_REVOKED`.
- Applying is idempotent: a receipt with the same digest and request id is skipped; the same request id with a
  different digest conflicts. New receipts are applied through the canonical receipt triggers, preserving
  version checks, proposals, approvals and purge tombstones.
- **Conflicts are never overwritten silently.** A divergent history for the same fact becomes a pending
  proposal with creator `sync:conflict` and a deterministic request id. The owner reviews it through the normal
  approval flow; the proposal expires by the normal sync proposal TTL (24 hours by default). The result reports
  `conflicts` and `conflict_proposals`.

### Worker endpoint and local client

`src/memory/review/sync-route.mjs` mounts `/memory/sync` on the Worker only when `MEMORY_SYNC_ENABLED='true'`
(otherwise the route is absent, 404). It validates the authenticated principal, enforces the 512 KiB body limit,
accepts only `GET`/`POST`, applies the service rate limiter and maps errors to status codes without echoing
storage details. `GET` exports a delta and requires `memory:read`; `POST` applies one and requires
`memory:approve`. A read-only bearer client cannot push or approve through sync. Body and response handling
never logs the bearer token.

`local/sync.mjs` is the local fetch-only client:

- `validateRemoteUrl` requires `https://` or plain `http://` only on loopback, and rejects credentials, query
  strings and fragments;
- requests have a 20-second timeout, refuse redirects and bound responses to 8 MiB;
- `pullSignedDelta` verifies and applies locally before returning; `pushSignedDelta` exports attested receipts
  and sends them for re-verification by the remote;
- the bearer token is accepted only as a non-empty single-line string and is never included in errors.

### CLI

```sh
shared-memory sync --remote <url> [--direction pull|push|both] [--since-seq N] [--limit N] \
  [--token-env VAR | --token-file FILE] [--collection <name>] [--json]
```

- Default `--direction both` runs pull first, then push. `--direction pull` and `--direction push` run one side.
- `--since-seq` starts after a sequence number (default 0); `--limit` is 1 to 200 (default 100).
- The token is read from `--token-file` (whitespace trimmed) when given, otherwise from the environment
  variable named by `--token-env` (default `SHARED_MEMORY_SYNC_TOKEN`). If no token is available the command
  exits with code **2** and a clear message that names the variable, never a secret. The token is never printed.
- `--json` prints the pull/push result (both under `{ pull, push }` when direction is `both`).

The receiving database must already trust the owner's public key: the CLI uses the strict default
`trustRegisteredKeysOnly: true`, so register the public key on the destination first (or use the same owner key
registration flow). Tests cover this with a fresh local database.

### Honest limits

- Sync transfers **approved, attested receipts only**. Pending proposals, local usage telemetry, vectors and
  workspace file contents are never synchronized.
- Payloads are visible to the remote service in transit and at rest (HTTPS protects the channel, not the
  server). There is no end-to-end encryption. Only sync with a Worker you control.
- Key distribution is manual: an unknown signing key is refused unless the receiver has registered it. There is
  no key discovery or web-of-trust protocol.
- Conflict proposals need a manual owner decision; there is no automatic merge, and a divergent branch is not
  discarded.
- The CLI syncs one collection per invocation and is not scheduled automatically. The Worker route is opt-in via
  `MEMORY_SYNC_ENABLED`; tests ran against local workerd/D1 and a local HTTP harness, not a production cloud
  deployment.
- Purge tombstones propagate the deletion and remove text on the receiver, but they cannot erase copies already
  exported or backed up elsewhere.

Tests: [sync.test.mjs](../test/memory/sync.test.mjs), [workerd sync tests](../test/workerd/sync.test.mjs),
[cli-sync.test.mjs](../test/memory/cli-sync.test.mjs).

## 6. Layered memory overlays and Git-backed team ledger

### Layers

`src/memory/layers.mjs` provides read-time overlay resolution over an ordered stack of collections (layers),
lowest to highest precedence (up to 8 unique layers):

- `resolveLayeredFact(db, principal, { layers, id })`;
- `resolveLayeredFacts(db, principal, { layers, limit })`.

For the same fact id, the highest live layer wins and the result records `layer` plus
`overrides: [{ layer, version }]` provenance for each shadowed lower layer. Only current facts participate
(not deleted, not expired, already valid), so a stale upper-layer fact never hides a live lower one. The lower
fact is not copied or modified; resolution is a read-only view.

CLI: `shared-memory layer resolve --layers <a,b,c> [--id <fact-id>] [--limit <n>] [--json]`.

Limits: all layers belong to the same owner and remain subject to the principal's collection grants. There is
no write-through or merging; to promote an override into a base collection, use the normal propose/approve flow.

### Git-backed team ledger

`local/git-ledger.mjs` defines a deterministic JSONL team ledger (`shared-memory-git-ledger-v1`): a header line
`{ format, collection, fact_count }` followed by one canonical fact per line, sorted by fact id, with fixed key
order and canonical timestamps (plus optional `links` and `witnesses`). The file is diff-friendly for Pull
Request review.

- `shared-memory git export [--out <file>] [--collection <name>]` writes the ledger (stdout without `--out`).
- `shared-memory git diff --in <file> [--collection <name>] [--json]` compares a ledger with the local approved
  facts, reporting added, updated, removed and unchanged.
- `shared-memory git import --in <file> [--collection <name>] [--json]` turns ledger differences into **pending
  proposals** through `proposeFact`; it never writes approved facts directly. The owner runs `review` within the
  local 7-day proposal TTL to accept or reject them.

Limits: the ledger contains approved fact text in plaintext, so commit only what is appropriate for the
repository and its collaborators. The JSONL format carries no signatures; authenticity comes from Git history
and the approval step, not from receipt attestation. Import is collection-scoped and whole-snapshot; Git merges
are normal text merges, with proposal review as the safety step.

Tests: [layers.test.mjs](../test/memory/layers.test.mjs),
[git-ledger.test.mjs](../test/memory/git-ledger.test.mjs),
[cli-evolution.test.mjs](../test/memory/cli-evolution.test.mjs).

## 7. Configurable collection capacity

The default capacity stays **200 live facts per collection**, but it is now configurable per collection via the
additive table `memory_collection_settings(owner_id, collection_id, capacity, updated_at_ms)` with
`capacity` between 1 and 10,000. The SQL trigger guard uses
`COALESCE(configured capacity, 200)` and the ledger write path uses `getCollectionCapacity`. Existing databases
are upgraded by the additive migration [0004_capacity.sql](../src/memory/migrations/0004_capacity.sql) and the
schema installer replaces the old fixed trigger once.

`setCollectionCapacity(db, principal, { collection, capacity })` in `src/memory/ledger.mjs` requires
`memory:approve`, validates 1..10,000 and refuses a capacity below the current live fact count
(`CAPACITY_BELOW_LIVE`). Studio's read model and save action honor the configured capacity. Archive
validation now bounds active facts by `MAX_CAPACITY` instead of the fixed 200.

Honest limits: there is no `shared-memory capacity set` CLI command yet, and the CLI `status` view still
displays the default 200 budget; the MCP `CAPACITY_REACHED` message still mentions 200. Raising capacity in the
cloud increases per-request query and data volumes, so keep an eye on D1 free-plan limits. Multiple collections
can be configured independently, but each remains bounded at 10,000 live facts and 8,000 UTF-16 code units per
text. The retrieval eval labels and scale-test observations are unchanged.

## 8. Compatibility, schema and verification

- Zero runtime npm dependencies; no generative model calls in the memory engine.
- All new schema objects are additive: attestation keys/attestations, collection settings, local usage (local
  only). Migrations: [0003_attestation.sql](../src/memory/migrations/0003_attestation.sql) and
  [0004_capacity.sql](../src/memory/migrations/0004_capacity.sql).
- Legacy payload/digest compatibility: omitted `links` and `witnesses` produce the same digest as 0.8.0.
- Frozen eval labels and fixtures are untouched: `evals/retrieval/corpus.json`, `evals/retrieval/v3/**`,
  `evals/living-memory/corpus.json` and `fixtures/**`.
- Public Worker boundary preserved: `src/**` remains free of `local/**`, `node:sqlite`, `node:fs`,
  `node:child_process` and workerd harness imports.

Repository gates to run on this branch:

```sh
npm test
npm run test:workerd
npm run demo
npm run demo:scenarios
npm run eval -- --check
npm run eval:living -- --check
npm run eval:evidence -- --check
npm run eval:abstention -- --check
npm run build
npm run check
```

Current known status of the new checks: `eval:evidence -- --check` passes (1.00/1.00);
`eval:abstention -- --check` reports the Holdout v3 Recall@3 guard as failed because the calibrated policy
lowers recall (0.996 -> 0.867), as described in section 3. `npm run eval -- --check` covers the frozen v2 tables
and is independent of abstention (opt-in).

Deployment remains an explicit operator action; no CI job or install hook deploys. Evidence types used here are
native SQLite and local workerd/D1; cloud behavior, latency and cost are unmeasured.

## 9. Command reference (new in 0.9.0)

| Command | Purpose |
| --- | --- |
| `keys init [--label ...] [--no-passphrase]` | Create an ES256 key; private half stays in the local keystore |
| `keys list [--json]` / `keys revoke <id>` | Inspect keys or revoke one from the signing moment onward |
| `verify [--collection ...] [--strict] [--json]` | Verify receipt signatures, chain links and payload digests |
| `verify-evidence [--workspace DIR] [--json]` | Check links, `fact_version` and workspace witnesses; exit 1 on drift |
| `doctor --workspace DIR --usage [--unused-days N]` | Read-only health report including evidence and local usage |
| `as-of --at <ISO> [--recorded-at <ISO>] [--id <ID>]` | Bitemporal read of facts valid then and known then |
| `layer resolve --layers a,b,c [--id <ID>]` | Resolve overrides across an ordered collection stack |
| `git export \| diff \| import` | Deterministic team ledger JSONL; import creates pending proposals only |
| `sync --remote <url> [--direction pull\|push\|both]` | Pull/push attested receipts with `/memory/sync`; token never printed |
