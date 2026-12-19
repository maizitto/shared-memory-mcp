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
SHA-256) signature, using WebCrypto only, and definitive purges generate signed chain events. This closes the
main local-mode gap: a process with raw SQLite access can no longer silently edit stored fact text or forge a
deletion without the change being detectable.

- `src/memory/attestation.mjs` is a pure Worker-safe module:
  - canonical receipt input over the `memory_receipts` fields in fixed order with `prev_hash` as the **last
    JSON field**; `chain_hash` is the SHA-256 of that compact canonical JSON (not a prefix concatenation),
    with a genesis value of 64 zeros per `(owner_id, collection_id)`;
  - canonical purge input `{kind:'purge', owner_id, collection_id, fact_id, last_version, purged_by,
    purged_at_ms, prev_hash}` hashed to the purge `chain_hash`; receipt and purge attestations share one
    `seq` sequence per owner/collection;
  - v2 signature envelopes: the ES256 signature covers the 64-hex SHA-256 of canonical JSON. A purge envelope is
    `{v:2, kind:'purge', chain_hash, seq, key_id, alg:'ES256', signed_at_ms}`; a receipt envelope additionally binds
    `prev_hash`, `owner_id`, `collection_id`, `request_id`, `proposal_id`, `approval_id`, `fact_id`, `operation`,
    `version` and `committed_at_ms` (in that order) so redacted history keeps authenticated provenance. `digest` and
    `actor` are bound through `chain_hash`. Earlier hash-only or compact v2 receipt signatures do not verify
    (`SIGNATURE_INVALID`, no automatic fallback); unsigned 0.8.0 histories are unaffected and re-attesting old
    signatures would need an explicit provenance-preserving migration, which is not implemented;
  - ES256 key generation, JWK import/export and envelope signing/verification;
  - owner key registration, listing and revocation;
  - `attachReceiptAttestation`, `attachPurgeAttestation`, `verifyCollectionChain` and
    `verifyFactAttestation`.
- `src/memory/attestation-schema.mjs` adds three tables, `memory_attestation_keys`,
  `memory_receipt_attestations` and `memory_purge_attestations`, without altering the existing receipt
  triggers. The generated migration is [0003_attestation.sql](../src/memory/migrations/0003_attestation.sql).
- `src/memory/ledger.mjs` and the MCP/local runtime accept an optional attestation mode:
  - `off` (default): unchanged 0.8.0 reads;
  - `advisory`: reads return an `attestation` metadata block (`status`, `key_id`) and never silently hide
    tampering;
  - `strict`: verifies every MCP surface that can return stored text — tools (`get_fact`, `list_facts`,
    `search_facts`, `get_memory_changes`, `put_fact`), `resources/read` for single facts and collection
    resources, and `prompts/get` for `memory-context`. Tampered, unsigned or purged-tombstone records are
    refused with `TAMPERED_RECORD`; list, search and changes responses filter blocked entries and report
    `tampered_blocked_count` (search with no candidates reports `evidence: 'no_candidates'`); collection
    resources omit blocked facts and say how many were withheld. No altered text is returned.
- Owner CLI commands: `keys init [--label ...] [--no-passphrase]`, `keys list [--json]`,
  `keys revoke <key-id>` and `verify [--collection ...] [--strict] [--json]`. `verify --strict` exits 1 if any
  receipt or purge is unsigned or only partly signed; `verify` alone exits 1 when the chain is tampered.
  `verify` discovers collections from the receipt and purge ledger too, and the aggregate status is computed
  from verified/unsigned counts (`verified`, `partial`, `unsigned`, `tampered`).
- Approvals through `review`, `review --all`, edits, `set`, `review --web`, Studio
  (`local/studio/actions.mjs`, launched with the keystore directory) and `setFactDirect` sign new receipts
  automatically when an active local key is configured; `keysDir` is forwarded from `review --web` and
  `ui` into their normal approval and save forms. CLI `purge` and Studio Library purge also attach a signed
  purge event when an active key is available. Local MCP reads honor `--attestation off|advisory|strict`
  (or `SHARED_MEMORY_ATTESTATION`).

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

For the v2 envelope the signer receives the 64-hex digest of the canonical envelope
`{v:2, kind, chain_hash, seq, key_id, alg, signed_at_ms}` (the same shape an external signer sees for a chain
hash), and its signature is verified against the registered public key before insertion.

Any hardware or agent-backed signer that fulfills that contract can replace the file-backed signer. Two
signers ship in this branch: the file-backed signer above, and an external command signer bridge
(`local/external-signer.mjs`, descriptor format `shared-memory-external-signer-v1`). An external descriptor
contains no private key: it stores the command and arguments, runs them without a shell with the 64-hex
envelope digest on stdin (15 s timeout) and expects the raw 64-byte IEEE P1363 ES256 signature as base64url on
stdout. The macOS app sources include a Secure Enclave / Touch ID helper
(`scripts/macos/app/StudioKeychainSigner.swift`) for the same ES256 contract (`biometryCurrentSet`, P-256 key
that never leaves the Secure Enclave). Registration of an external signer is programmatic via
`registerExternalSignerKey`; the CLI `keys` command only creates file-backed keys today, and there is no
stdin/stdout Swift command or Touch ID registration flow wired from the UI yet. SSH agents or WebAuthn
signers can use the same shared library contract.

The macOS helper is compiled only in the macOS app build and its hardware behavior is not exercised by the
Node CI suite. The external bridge validates descriptor fields, command arguments and signature encoding, and
reports `EXTERNAL_SIGNER_FAILED` on failure or malformed output.

### What verification checks

`verifyCollectionChain` walks the unified attestation chain (receipt and purge links) in `seq` order and
reports concrete codes:

- `CHAIN_GAP`, `CHAIN_BROKEN`, `CHAIN_HASH_MISMATCH` for missing, reordered or edited links, and
  `PURGE_MISSING`, `PURGE_HASH_MISMATCH` for signed purge events whose purge record is absent or altered;
- `SIGNATURE_INVALID`, `KEY_UNKNOWN`, `KEY_REVOKED` for bad or untrusted v2 envelope signatures (revocation is
  compared with the `signed_at_ms` bound into the envelope, so signatures made before revocation still verify);
- `PAYLOAD_DIGEST_MISMATCH`, `PAYLOAD_MISSING`, `ORPHAN_VERSION` for direct edits to `memory_versions` or
  `memory_facts`;
- `RECEIPT_MISSING`, `UNATTESTED_HEAD`, `HEAD_STATE_MISMATCH` for receipts or heads outside the attested chain;
- `UNSIGNED_RECEIPT` and `UNSIGNED_PURGE` for entries that have no attestation. A purge nobody signed never
  counts as verified.

Purged tombstones participate in the chain without exposing text: the receipt digest is `purged` and no payload
is required, while a signed purge event hashes the minimal `memory_purges` record and occupies its own `seq`
after the receipts it follows.

### Honest limits

- Signing protects the ledger against direct edits made without access to the signing key and against MCP/agent
  tampering. It does **not** protect against an attacker who controls both the database and the keystore, or who
  can make the owner's process sign a forged approval. That is the same trust boundary as any local single-user
  tool.
- Public keys are registered in the same database they verify against by default. An operator who can rewrite
  the whole SQLite file can also replace the registered key. Keep key fingerprints in an independent place
  (backup, printed record, external log) if you need to detect whole-database replacement. There is no public
  transparency log and no independent external security audit.
- `strict` treats unsigned legacy receipts as failures. Existing 0.8.0 databases start with unsigned history;
  they remain readable in `off`/`advisory` and become fully `verified` only as new signed receipts accumulate or
  after an explicit migration decision. The offline N5 command `migrate-legacy` verifies legacy hash-only and
  compact-v2 receipt archives with an external trusted public key + independently supplied fingerprint. A write-free
  `--preview` shows exact contents, provenance and `proposal_digest` plus a canonical `review_digest`; applying
  requires `--review-digest` matching a fresh preview (or API `migrateLegacyArchive(..., { reviewDigest })`) and a
  boolean approval flag is refused. After the digest check it replays canonical contents into a new database with
  fresh owner approvals and current-v2 signatures (manifest records old provenance; original archive untouched).
  Archive replacement after review, including recomputed unsigned content, fails with `REVIEW_DIGEST_MISMATCH`
  before target/key creation. It never auto-falls back or promotes weak provenance; purged content stays only in the
  preserved source archive, and legacy unsigned purges are still reported as `UNSIGNED_PURGE` until handled explicitly.
- External signer registration remains programmatic (`registerExternalSignerKey`; no `keys` CLI subcommand),
  and the Touch ID / Secure Enclave helper source has no command-line entry point or UI registration flow and is
  not exercised by Node CI. The command receives a minimal allowlisted environment (no passphrase or token
  variables), bounded arguments and a bounded KDF cost read from the key file; effective key-file permissions are
  checked, and interactive passphrase prompts do not echo input.
- Signature compatibility: hash-only v1 signatures and the earlier compact v2 receipt envelope are intentionally
  incompatible with the current receipt envelope and fail verification. There is no automatic fallback or bulk
  migration command; preserving old provenance would require a separate verified procedure. Databases created by
  0.8.0 have no signatures to migrate, only unsigned history reported as `UNSIGNED_RECEIPT`.
- The passphrase may come from `SHARED_MEMORY_KEY_PASSPHRASE`, which is visible to processes that can inspect the
  environment. Without the environment variable the CLI prompts in a terminal.
- Stored metadata (ids, versions, timestamps, sources, payload text) is not encrypted. Signatures prove
  integrity and authorship by the registered key, not confidentiality.

Tests in the repository: [attestation.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/attestation.test.mjs),
[local-attestation.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/local-attestation.test.mjs),
[studio-evolution.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/studio-evolution.test.mjs).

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

Every approval preview shows declared `links` and `witnesses` before the digest and escapes their values:
the terminal `review`/`describe` output, `review --web`, Studio Inbox and the cloud review page. Editing only
the text (`reviseAndApprove`, Studio edit, `setFactDirect`) preserves the existing links and witnesses; Git
export/import and sync conflict payloads keep them as well.

### Workspace evaluator

`local/witnesses.mjs` evaluates workspace witnesses against a local directory. Paths are workspace-relative and
cannot be absolute, contain backslashes, `..` or empty segments. Symlinks that resolve outside the workspace
are refused, non-regular files are refused, and the opened descriptor itself is validated and read in bounded
chunks capped at 1 MiB (no check-then-reopen window). Each witness reports
`status: 'ok' | 'drifted' | 'unverifiable'` with a reason and optional observed value.

- CLI: `shared-memory verify-evidence [--workspace DIR] [--collection ...] [--json]` exits 1 on any drift;
  `shared-memory doctor --workspace DIR` includes the same evidence in its read-only report.
- Memory Studio's Health view exposes the evidence/drift summary.
- Layout: `npm run eval:evidence -- --check` on fictional Aurora fixtures reports **9/9 true positives,
  precision 1.00, recall 1.00, 0 false positives**. Eight workspace witnesses across eight facts: 4 ok,
  4 drifted, 0 unverifiable. Dependency drift: 3; active supersedes: 1; explicit contradictions: 1; clean facts
  drifted: 0. See the [evidence fixtures](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/evidence/corpus.json) and [runner](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/evidence/run.mjs) in the repository.

### Honest limits

- A witness proves only what it says: a file exists, its bytes hash to a value, a JSON pointer equals a value,
  a substring is present, or a fact version exists. It does not prove the fact is semantically true.
- Workspace witnesses are **local only**. The cloud Worker never reads files; `file_*`, `json_path` and
  `text_contains` witnesses are reported as unverifiable outside a local workspace that supplies the file.
  `fact_version` works anywhere.
- Drift detection is advisory. It never rewrites, approves or deletes a fact; the owner decides what to do.
- A drifted witness does not by itself mean a fact is wrong — code may legitimately have changed. Review the
  reason and update or supersede the fact through the normal approval flow.

Tests in the repository: [evidence.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/evidence.test.mjs),
[local-witnesses.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/local-witnesses.test.mjs),
[cli-evolution.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/cli-evolution.test.mjs).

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

Runner: [abstention.mjs in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/abstention.mjs); baseline context in
[retrieval evaluation](retrieval-evaluation.md) and [Holdout v3 in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/README.md).

## 4. Bitemporal reads, context compiler and local usage telemetry

### Bitemporal queries (`as_of`)

`src/memory/bitemporal.mjs` adds read-only transaction-time and validity-time queries over the existing tables:

- `getFactAsOf(db, principal, { collection, id, valid_at, recorded_at })`;
- `listFactsAsOf(db, principal, { collection, valid_at, recorded_at, limit })`.

Semantics: for each fact choose the latest version whose `recorded_at_ms <= recorded_at`; if that version is a
`delete`, the fact did not exist then. The chosen version must satisfy `valid_from <= valid_at < expires_at`.
Each call takes one atomic snapshot with `db.batch` across purge tombstones, versions and heads, so a
concurrent commit or purge cannot split the read. `recorded_at` defaults to now and accepts the same ISO 8601
forms as the ledger (date, date-time, `Z` or offset; impossible dates refused).

The delete contract matches `get_fact`: for a `memory:read` caller, a logically deleted fact is **not found**
even when asking about a time before the logical delete (delete-as-absent), and `listFactsAsOf` omits it. Only
an owner-side caller that also holds `memory:approve` may pass `include_deleted: true` to inspect versions
before a logical delete; that parameter is not exposed on the MCP tools. Purged facts are never readable, even
for the owner with `include_deleted`.

- MCP: optional `valid_at` and `recorded_at` on `get_fact` and `list_facts`; the tool list stays at seven.
- CLI: `shared-memory as-of --at <ISO> [--recorded-at <ISO>] [--id <fact-id>] [--collection <name>] [--limit <n>] [--json]`.
- Memory Studio: the Library fact detail exposes a read-only time-travel panel, and Health shows evidence/drift
  and local usage sections.

Limits: current grants are checked; time travel does not bypass collection authorization. `listFactsAsOf` is
bounded to 50 facts per call. Purged facts never reappear, even with `recorded_at` before the purge. A deleted
fact can be inspected in history or by an owner with `include_deleted`, but ordinary as-of reads return it as
absent. Times are compared with millisecond storage precision; clock order within the same millisecond is
resolved by version ordering, not by an external ledger.

Tests in the repository: [bitemporal.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/bitemporal.test.mjs).

### Dependency-aware context compiler

`findRelations` indexes facts by shared term and normalized text instead of comparing every pair, so candidate
generation stays near-linear for collections with mostly unrelated facts while producing the same relations.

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

Tests in the repository: [local-usage.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/local-usage.test.mjs),
[living.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/living.test.mjs).

## 5. Zero-trust local/cloud signed sync

### Protocol

`src/memory/sync.mjs` (Worker-safe) defines the canonical bundle format
`shared-memory-signed-delta-v1`: an ordered list of entries with a `kind` (`receipt` or `purge`) sharing the
unified collection `seq`, plus `since_seq`, `last_seq`, `has_more`, `tip_hash` and the public keys referenced
by the entries. Receipt entries carry `{ kind:'receipt', receipt, version_row, attestation, purged }`; purge
entries carry `{ kind:'purge', purge, version_row:null, attestation, purged:true }` and no text.

- `exportSignedDelta(db, principal, { collection, since_seq, limit })` exports attested receipts and signed
  purge events after a sequence number. Unsigned receipts are not exported as signed history; a purge that was
  never signed produces no purge event, so a receiver refuses its redacted receipt history with
  `SYNC_UNAUTHENTICATED_PURGE`. Purged facts travel as tombstones (digest `purged`, no payload) plus a signed
  purge event with `last_version`, `purged_by` and `purged_at_ms`.
- `applySignedDelta(db, principal, bundle)` verifies **everything before writing anything**: format, owner and
  collection authorization, sequence continuity, previous hashes, receipt chain hash or purge chain hash,
  payload digest, v2 envelope signature against a known (or explicitly trusted) key, revocation time and
  idempotent receipt compatibility. A tampered bundle fails with `SYNC_TAMPERED`; an unknown key fails with
  `SYNC_UNTRUSTED_KEY`; a revoked key fails with `KEY_REVOKED`. A purge event requires `memory:purge` on the
  receiving principal in addition to `memory:approve`.
- Applying is idempotent: a receipt with the same digest and request id is skipped; the same request id with a
  different digest conflicts. New receipts are applied through the canonical receipt triggers, preserving
  version checks, proposals and approvals; a signed purge event removes the fact's versions and text and
  records the tombstone and purge attestation in one batch.
- **Conflicts are never overwritten silently.** A divergent receipt history for the same fact becomes a
  pending proposal with creator `sync:conflict` and a deterministic request id; the page halts before the
  divergent sequence (`halted_at_seq`). The owner reviews it through the normal approval flow; the proposal
  expires by the normal sync proposal TTL (24 hours by default). The result reports `conflicts` and
  `conflict_proposals`. A purge event or redacted history colliding with a different local chain entry is a
  hard `SYNC_CONFLICT`.

### Worker endpoint and local client

`src/memory/review/sync-route.mjs` mounts `/memory/sync` on the Worker only when `MEMORY_SYNC_ENABLED='true'`
(otherwise the route is absent, 404). It validates the authenticated principal, enforces the 512 KiB body limit,
accepts only `GET`/`POST`, applies the service rate limiter and maps errors to status codes without echoing
storage details.

The route is for replica peers only: the registered client must carry the dedicated `memory:sync` scope on
`memory_clients.scopes`. Ordinary MCP clients (`memory:read`/`memory:write`) are refused with 403 even for the
read-only GET, and `memory:sync` is never accepted on `/memory/mcp`. For a sync peer, `syncPrincipal` exposes
per-collection grants limited to `memory:read`, `memory:approve` and `memory:purge`; `GET` exports a delta and
requires `memory:read`, `POST` applies one and requires `memory:approve` (plus `memory:purge` when the delta
contains a signed purge event). Body and response handling never logs the bearer token.

`local/sync.mjs` is the local fetch-only client:

- `validateRemoteUrl` requires `https://` or plain `http://` only on loopback, and rejects credentials, query
  strings and fragments;
- requests have a 20-second timeout, refuse redirects and bound responses to 8 MiB real bytes (streamed);
- `pullSignedDelta` verifies and applies locally before returning; an empty page must confirm the requested
  cursor and cannot claim `has_more`, and the reported `last_seq` must match the last entry;
- `pushSignedDelta` exports attested receipts and signed purge events, trims the page prefix when the JSON body
  would exceed the Worker's 512 KiB limit (marking `has_more`), validates and whitelists the remote apply result
  even on HTTP 200, and reports the receiver-confirmed `last_seq` (with `sent_last_seq` for the attempted end);
- `ownerId` (CLI `--owner-id`) overrides the owner identity in the local principal so a local database holding
  the cloud owner's ledger can push/pull under that same signed owner; the default is the local owner;
- the bearer token is accepted only as a non-empty single-line string and is never included in errors.

### CLI

```sh
shared-memory sync --remote <url> [--direction pull|push|both] [--since-seq N] [--limit N] \
  [--owner-id ID] [--token-env VAR | --token-file FILE] [--collection <name>] [--json]
```

- Default `--direction both` runs pull first, then push. `--direction pull` and `--direction push` run one side.
- `--since-seq` starts after a sequence number (default 0); `--limit` is 1 to 200 (default 100).
- `--owner-id` sets the owner id used for the signed delta (for a local database that holds a cloud owner's
  ledger); without it the local owner identity is used.
- The token is read from `--token-file` (whitespace trimmed) when given, otherwise from the environment
  variable named by `--token-env` (default `SHARED_MEMORY_SYNC_TOKEN`). If no token is available the command
  exits with code **2** and a clear message that names the variable, never a secret. The token is never printed.
- `--json` prints the pull/push result (both under `{ pull, push }` when direction is `both`).
- A push validates that the receiver's confirmed `last_seq` cannot exceed the prefix actually sent
  (and `sent_last_seq` is derived from the entries in the POST body), validates/whitelists the
  remote result even on HTTP 200, and trims oversized pages to the 512 KiB body limit.
- **M02 verified resume:** each entry is applied in one canonical batch, and a retry of a page
  after a failure re-verifies already-applied receipts and attestations. Matching entries are
  skipped idempotently; a missing attestation is reinstalled when its chain position is free, and
  any mismatched receipt/attestation pair is refused with `SYNC_CONFLICT` before writing.

### Explicit fork reconciliation (M01)

Divergent chains are never silently merged or rewritten. The safe recovery protocol is explicit:

1. Choose an authoritative replica and export its verifiable archive
   (`exportVerifiableCollection` / offline `backup-verifiable`).
2. Restore that archive into a fresh replica (`restoreVerifiableCollection` / `restore-verifiable`),
   which verifies every signature and chain link first.
3. Call `proposeReconcileFromSource(db, principal, { source, local, collection })` with the old
   divergent replica's logical export. Local-only or changed facts become **pending proposals**
   against the verified source head (`expected_version` comes from the source head, not 0); local
   purged facts are skipped with an explicit reason.
4. After the owner approves the proposals, the new successor receipt chains onto the verified
   source tip (`required_successor_seq = source_tip_seq + 1`) and pushes cleanly to the source.

This replaces the old repeated conflict halt with a verifiable source of record plus owner
review; it never edits existing chain links and cannot resurrect purged text.

The receiving database must already trust the owner's public key under the same `owner_id`: the CLI uses the
strict default `trustRegisteredKeysOnly: true`, so register the public key on the destination first (or use
the same owner key registration flow). Tests cover this with a fresh local database.

### Honest limits

- Sync transfers **approved, attested receipts and signed purge events only**. Pending proposals, local usage
  telemetry, vectors and workspace file contents are never synchronized. A purge that was never signed stays
  local: the receiver rejects its redacted history with `SYNC_UNAUTHENTICATED_PURGE` instead of trusting a bare
  tombstone.
- Payloads are visible to the remote service in transit and at rest (HTTPS protects the channel, not the
  server). There is no end-to-end encryption. Only sync with a Worker you control.
- Key distribution is manual: an unknown signing key is refused unless the receiver has registered it under
  the same `owner_id`. There is no key discovery or web-of-trust protocol.
- Conflict proposals need a manual owner decision; there is no automatic merge, and a divergent branch is not
  discarded.
- The CLI syncs one collection per invocation and is not scheduled automatically. The Worker route is opt-in via
  `MEMORY_SYNC_ENABLED`, and clients need the dedicated `memory:sync` scope plus per-collection grants; tests
  ran against local workerd/D1 and a local HTTP harness, not a production cloud deployment.
- **M04 independent completeness checkpoint:** `sync --checkpoint FILE` (or `--anchor-seq`/`--anchor-hash`) supplies
  a trusted `shared-memory-sync-checkpoint-v1` tip `seq`/`chain_hash` bound to `owner_id`/`collection`. The client
  pulls page by page and verifies the signed chain prefix through the anchor, ignoring `has_more`/`tip_hash` claims
  and treating empty/non-progress pages before the anchor as `unverified` (`ANCHOR_NOT_REACHED`), hash disagreement
  as `unverified` (`ANCHOR_MISMATCH`), and missing checkpoints as `not_verified` (`NO_TRUSTED_ANCHOR`). Even a
  verified anchor proves only the prefix through that checkpoint: events after it, or events a peer withholds, remain
  unknown and absence of unknown events is explicitly unprovable.
- **H2 peer onboarding:** `keys export-public [key-id] [--out FILE]` writes a public-only
  `shared-memory-public-key-v1` record with a full SHA-256 public-JWK fingerprint; `keys trust --public-key FILE
  --fingerprint HEX [--owner-id ID]` refuses missing/mismatched fingerprints and private material, returns
  idempotently for an already registered key without resetting revocations, and changes no owner/grants/scopes.
  Revocation remains `keys revoke`; owner-bound trust is required for sync.
- Signed purge events propagate the deletion and remove text on the receiver (and require `memory:purge` on the
  receiving side), but they cannot erase copies already exported or backed up elsewhere.

Tests in the repository: [sync.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/sync.test.mjs), [workerd sync tests](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/workerd/sync.test.mjs),
[cli-sync.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/cli-sync.test.mjs).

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
  Export/diff compare every non-deleted head, including expired or not-yet-valid facts, so a ledger change to an
  inactive fact is proposed against its real `version` rather than `expected_version=0`.
- `shared-memory git diff --in <file> [--collection <name>] [--json]` compares a ledger with the local approved
  facts, reporting added, updated, removed and unchanged.
- `shared-memory git import --in <file> [--collection <name>] [--json]` turns ledger differences into **pending
  proposals** through `proposeFact`; it never writes approved facts directly. The owner runs `review` within the
  local 7-day proposal TTL to accept or reject them.

Limits: the ledger contains approved fact text in plaintext, so commit only what is appropriate for the
repository and its collaborators. The JSONL format carries no signatures; authenticity comes from Git history
and the approval step, not from receipt attestation. Import is collection-scoped and whole-snapshot; Git merges
are normal text merges, with proposal review as the safety step.

Tests in the repository: [layers.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/layers.test.mjs),
[git-ledger.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/git-ledger.test.mjs),
[cli-evolution.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/cli-evolution.test.mjs).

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

CLI `shared-memory capacity [--set N] [--collection NAME] [--json]` shows or changes the configured capacity,
and `shared-memory status` sums and displays the actual configured capacity per collection rather than a fixed
200. Studio Overview/Settings and save checks, the MCP `CAPACITY_REACHED` wording, and the legacy local
trigger upgrade all follow the configured value. The derived lexical index snapshot covers the whole collection
capacity (tested at 202 facts with capacity 350), not a fixed 201-fact limit.
The setter enforces occupancy (all non-deleted heads, the same predicate as the SQL guard) in one update statement
and reports `live_facts`; the CLI capacity view also reports `valid_facts` for facts active now. The getter falls
back to 200 only when the additive settings table is absent; other storage errors are surfaced.

Honest limits: raising capacity in the cloud increases per-request query and data volumes, so keep an eye on D1
free-plan limits. Multiple collections can be configured independently, but each remains bounded at 10,000 live
facts and 8,000 UTF-16 code units per text. The retrieval eval labels and scale-test observations are unchanged,
and production cloud load at high capacity remains unqualified.

## 8. Compatibility, schema and verification

- Zero runtime npm dependencies; no generative model calls in the memory engine.
- All new schema objects are additive: attestation keys, receipt attestations, purge attestations, collection
  settings, local usage (local only). Migrations:
  [0003_attestation.sql](../src/memory/migrations/0003_attestation.sql) and
  [0004_capacity.sql](../src/memory/migrations/0004_capacity.sql).
- Legacy payload/digest compatibility: omitted `links` and `witnesses` produce the same digest as 0.8.0.
- Signing envelope v2 binds `seq`, `key_id`, `alg`, `signed_at_ms` and both receipt and purge kinds; purge
  events share the unified per-collection sequence and are generated by CLI/Studio purge when a key is active.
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
native SQLite and local workerd/D1; cloud behavior, latency and cost are unmeasured. There is no independent
external security audit; the Touch ID / Secure Enclave helper is not exercised by Node CI and external signer
registration is programmatic.

## 9. Hardening follow-up (Astra M01–M14)

- **M01/M02** sync reconciliation and verified page resume as described in section 5; page apply
  remains entry-batched (each entry is one canonical batch), so a crash can leave a verified
  prefix, which retries skip/reconcile idempotently rather than duplicating.
- **M12** verifiable recovery archive and CLI (`backup-verifiable`, `restore-verifiable`,
  `verify-verifiable`) distinct from the logical package, reconstructing public keys, receipts,
  attestations and capacity without exporting private material; lexical rebuild drains beyond
  201 ticks up to the configured capacity.
- **M13** bounded per-request work: `findRelations` uses normalized-text groups for identical pairs
  and shared-term pair buckets for every non-identical relation (which requires at least two shared
  terms), with hard caps on compared pairs (200,000), index entries (200,000) and results (1,000).
  Small/medium sets stay exact and keep the original `{duplicates, conflicts}` shape; when a cap is
  reached the result carries `partial: true`, `reason`, `compared_pairs` and `limits`, and Doctor /
  Studio Overview / Health display an explicit partial warning (Doctor `summary.relations_incomplete`)
  instead of claiming an all-clear. A 10,000-fact set sharing one common term now returns exactly no
  relations without enumerating 49,995,000 pairs; 10,000 identical facts stop at the result cap and
  10,000 facts sharing two non-relating terms stop at the pair cap. The old dense reproduction was
  re-run under `--max-old-space-size=256`: exit 0 instead of the previous exit 134 OOM.
  `listFactsAsOf` pushes validity/deletion/purge and `LIMIT limit+1` into one SQL statement, and
  the initial Studio Overview limit deferred full chain verification above 2,000 current facts.
  The [current Overview](studio.md#overview-dashboard) budgets the actual historical rows instead.
  Sol's original 10k fixture re-check under 256 MiB measured Doctor
  ~103–188 ms warm/cold, Overview ~132–167 ms, as-of ~0.6–3 ms and empty as-of ~9–11 ms on Darwin
  arm64 Node 22.22.2. Measurements are synthetic and do not qualify production cloud latency.
- **M14** `package.json` lists tracked `docs/` files explicitly instead of the whole directory;
  `npm pack --dry-run` docs inventory is tested against `git ls-files docs` so untracked local/user
  files are not shipped. `npm run check` enforces the explicit tracked-docs whitelist.
- **Passaggio 8 follow-up:** H2 CLI peer onboarding (`keys export-public`/`keys trust` with explicit
  fingerprint and owner-bound registration), M04 independent sync checkpoints with explicit
  `not_verified`/`unverified`/`verified_to_anchor` states (pages bounded to the requested prefix even on
  peer overrun; halt, non-verified/incomplete local chain never verify at seq>0), M09 real PTY regression
  for the hidden passphrase prompt (positive and Ctrl-C cancellation without echo/leak), and N5 offline
  explicit two-step `migrate-legacy --preview` + `--review-digest` (or API `previewLegacyMigration` +
  `migrateLegacyArchive({ reviewDigest })`) with distinct legacy provenance, external trusted key, owner
  re-approval and a fresh current-v2 chain; original evidence is preserved and post-review archive
  substitution is refused. The N5 procedure and limits are documented in [recovery](recovery.md).

## 10. Command reference (new in 0.9.0)

| Command | Purpose |
| --- | --- |
| `keys init [--label ...] [--no-passphrase]` | Create an ES256 key; private half stays in the local keystore |
| `keys list [--json]` / `keys revoke <id>` | Inspect keys or revoke one from the signing moment onward |
| `verify [--collection ...] [--strict] [--json]` | Verify receipt and purge signatures, chain links and payload digests |
| `verify-evidence [--workspace DIR] [--json]` | Check links, `fact_version` and workspace witnesses; exit 1 on drift |
| `doctor --workspace DIR --usage [--unused-days N]` | Read-only health report including evidence and local usage |
| `as-of --at <ISO> [--recorded-at <ISO>] [--id <ID>]` | Bitemporal read of facts valid then and known then; deleted facts hidden for `memory:read` |
| `layer resolve --layers a,b,c [--id <ID>]` | Resolve overrides across an ordered collection stack |
| `git export \| diff \| import` | Deterministic team ledger JSONL; import creates pending proposals only |
| `capacity [--set N] [--collection NAME] [--json]` | Show or change the per-collection live-fact capacity (default 200, max 10,000) |
| `sync --remote <url> [--direction pull\|push\|both] [--owner-id ID]` | Pull/push attested receipts and signed purge events with `/memory/sync`; token never printed |
