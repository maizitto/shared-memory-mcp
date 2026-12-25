# Architecture and failure behavior

D1 holds facts, versions, proposals, approvals, receipts and durable index jobs.
Derived term statistics and vectors help find facts but cannot authorize reads
or replace the canonical version. The service contains no generative model call.

## Where the data lives

| Component | Responsibility |
| --- | --- |
| D1 | Canonical text, sources, versions, approvals and jobs; also derived lexical statistics |
| Workers AI, optional | Computes embeddings for fact windows and search queries |
| Vectorize, optional | Stores those embedding vectors and returns semantic candidates |
| Worker | Coordinates writes, inference and search, then verifies candidates against current D1 state |

In this implementation the semantic vector index is in **Vectorize**; D1 is the
canonical memory store. With semantic search disabled, D1 reads and lexical
search remain usable without Workers AI or Vectorize.

The cloud adapter uses `@cf/baai/bge-m3` with **1,024 dimensions**: each text
window or query becomes a vector of 1,024 numeric components. The offline demo
instead uses precomputed `paraphrase-multilingual-MiniLM-L12-v2` vectors with
**384 dimensions**. Each model uses its own index and fingerprint; the demo
vectors are not BGE-M3 outputs. The fictional Italian semantic texts are kept
unchanged alongside their committed embeddings.

Local mode has its own optional path, with vectors in the SQLite file: an Ollama model, or a built-in copy of
`paraphrase-multilingual-MiniLM-L12-v2` that `shared-memory embeddings on` downloads and that runs in a child process
on this computer (see [local mode](local.md#search-by-meaning-with-the-built-in-model)). Without either, local search
uses exact IDs and words.

## Writes

1. The authentication adapter fixes the owner and collection grants.
2. A client proposes a command with an expected version and request key.
3. The browser reviewer approves a digest binding destination, payload and version.
4. An inserted receipt triggers head/version updates, approval consumption and
   index-job creation in the same transaction.
5. Indexing happens later. Stored data remains readable when embedding is offline.

Two clients using the same request key share its receipt within owner/collection.
A different payload conflicts. Concurrent edits to a head require rereading and
reproposing; they cannot both silently overwrite the same expected version.
An uncertain storage response requires a retry with the same explicit key or a
canonical read. A timeout does not prove rollback.

The convenience auto-key omits source/time fields and default dates are evaluated
on each request. For robust retries provide a request ID and all timestamps;
reusing an auto-key with different source/time fields can produce a conflict.

## Reads and indexes

Exact ID lookup does not require embeddings. It answers a query that is an ID
and, since v2, IDs mentioned inside a question (up to five ID-shaped words with
a `.`, `_`, `:` or `-`); mentioned facts are read after every other channel and
placed first. Mode `exact` uses only this channel. Lexical search uses normalized
whole-word BM25. Semantic search uses windows of 320 Unicode characters with
64-character overlap, at most 32 per fact. Hybrid combines ranked channels with
reciprocal-rank fusion (constant 60).

Final hydration checks current versions, deletion, validity, owner and collection
after external AI/vector operations. An update or purge during retrieval cannot
make an older vector's text authoritative. The derived lexical path rechecks the
snapshot and retries once; pending statistics use current canonical text.

The indexer has durable jobs and leases. A crash can leave a pending/retry job;
it does not require repeating the fact mutation. Vectors are reconstructible from
canonical state. The optional scheduled handler processes one scoped job per tick.

## Why start with lexical search

For a collection capped at 200 non-deleted IDs, exact lookup and BM25 may be
sufficient. They are the basic configuration and need no inference, vector
backend or scheduled indexing. This project has not demonstrated that semantic
or hybrid retrieval improves results on the owner's actual corpus. The small
fictional examples are behavior checks, not a quality benchmark. The v2
[retrieval evals](retrieval-evaluation.md) measure exact, BM25, semantic and hybrid
search on a larger fictional corpus with a development/holdout split; they show
where each channel fails, not what happens on a real corpus.

The optional semantic path adds a model, chunking, Vectorize, rank fusion and
retries. Durable jobs and leases make that external work recoverable after a
save; they do not establish that its retrieval benefit justifies the complexity.
The ledger still records jobs when semantic indexing is disabled, but no remote
inference or cron is needed for normal reads and lexical search.

Before enabling it for a real use case, define representative queries with
expected fact IDs, including exact terms, paraphrases, corrections and questions
with no relevant fact. Compare lexical, semantic and hybrid on the same corpus,
version and result limit. Record relevant results in the top positions, false
matches, latency and resource usage. Keep evaluation queries separate from those
used to tune the similarity threshold. A benefit on fictional fixtures alone
does not establish a benefit for personal or sensitive data.

## Living memory

The change feed, doctor, proposal suggestions and context budget add no table and no migration: they read the ledger
(receipts and purge rows by rowid, current heads for text). A feed entry is always hydrated from the current head, so
deleted and purged facts return no text. Details and limits: [living memory](living-memory.md).

In local mode only, `memory_local_proposal_outcomes` (`local/proposal-outcomes.mjs`) records owner rejections (with an
optional reason up to 300 characters in the terminal review, Memory Studio, `review --web` or the in-chat dialog) and
edits (with the saved version). Records are ignored after 180 days and deleted the next time a decision is recorded,
so assistants stop retrying silently. The proposed text is never stored; rejecting deletes it as before. Only a
SHA-256 hash of a strict form of the text (Unicode NFC, whitespace runs collapsed to one space, trimmed, trailing full
stops removed; case, symbols and punctuation kept) is stored for exact-match detection on `put` proposals. Limits: a
hash of short text can be guessed by someone with the database file; an assistant connected to the collection that
proposes the exact rejected text also learns that it was rejected, under which ID, and the reason, though every
attempt stays visible to the owner as a waiting proposal. For other waiting proposals, assistants see only whether one
shares the same ID or is similar (never its text or whether it is identical or conflicting). Records are deleted on
`purge <id>` (even for an ID that was never saved), never synced, and never read or imported by the cloud Worker; the
cloud review page is unchanged.

## In-chat review

In local mode only, and off unless the owner runs `review --in-chat on`, this changes the trust boundary: the `serve`
process an assistant talks to can now save. `local/in-chat.mjs` sends an MCP `elicitation/create` for a proposal that
the current `propose_fact` call created, and saves or rejects with owner grants for that one collection when the client
reports a clear choice. Before asking it checks the setting, the client capability, that there is no sign of signing
(it never loads a signing key), and that the proposal is short, plain and has nothing that needs the full review
([list](local.md#in-chat-review)). All of this is checked again just before saving, and the proposal digest and dialog
text must be unchanged. A doubt, error or race saves nothing. Approval rows record `local-owner:review:in-chat`.

The checks cannot show who answered: the client, or a hook in it, can answer without a person. The setting lives in the
local table `memory_local_settings`, which is never synced or exported. The cloud Worker is unchanged and does not
import this module.

## Receipt attestation

Optional ES256 (ECDSA P-256 + SHA-256) signatures attest receipts and purges in a unified per-collection
SHA-256 hash chain. For a receipt, `chain_hash = SHA-256(canonical JSON)` over the fixed field order
`owner_id, collection_id, request_id, digest, proposal_id, approval_id, fact_id, operation, version, actor,
committed_at_ms, prev_hash`: the previous chain hash is the **last JSON field**, not a prefix concatenation.
Signed purge events use the same construction over
`{kind:'purge', owner_id, collection_id, fact_id, last_version, purged_by, purged_at_ms, prev_hash}` and share
the same `seq` sequence per owner/collection (genesis: 64 zeros). Each signature uses a v2 envelope: the ES256
signature covers the 64-hex SHA-256 of canonical JSON. For a purge the envelope is
`{v:2, kind:'purge', chain_hash, seq, key_id, alg:'ES256', signed_at_ms}`; for a receipt it also binds the
non-sensitive metadata that survives a purge:
`{v:2, kind:'receipt', chain_hash, prev_hash, seq, key_id, alg:'ES256', signed_at_ms, owner_id, collection_id, request_id, proposal_id, approval_id, fact_id, operation, version, committed_at_ms}`
(`digest` and `actor` are bound through `chain_hash`; a purged receipt uses the opaque `actor:'purged'`). This binds
the sequence position, key, algorithm, signing time and redacted-history provenance to the chain hash. Signatures
over the legacy single-hash input or the earlier compact v2 receipt envelope are rejected as `SIGNATURE_INVALID` with
no automatic fallback; unsigned 0.8.0 histories remain unsigned/partial until an explicit owner action. The offline
N5 migration (`migrate-legacy`) verifies legacy hash-only and compact-v2 provenance against an external trusted public
key and independent fingerprint; a write-free preview exposes exact contents/provenance and a canonical review digest,
and migration requires that digest (CLI `--review-digest`, API `reviewDigest`) plus owner approval before creating the
target/key. It writes a fresh current-v2 chain in a new database while preserving the original archive; it never
upgrades legacy evidence silently, accepts a bare boolean approval, or promotes weak provenance. The additive tables `memory_attestation_keys`,
`memory_receipt_attestations` and `memory_purge_attestations` (WebCrypto-only module
`src/memory/attestation.mjs`) store public keys and chain entries; private keys stay outside the database in
the local keystore (`local/keys.mjs`, mode 0600/0700, optional PBKDF2-SHA256 + AES-256-GCM passphrase).
Approvals sign new receipts through a small pluggable signer contract; CLI `purge` and Studio purge attach a
signed purge event when an active owner key is available. Verification walks receipt and purge links in `seq`
order and checks sequence continuity, previous hashes, v2 envelope signatures against keys valid at signing
time, payload digests, purge hashes and head/version consistency, so direct SQL edits to `memory_versions`,
`memory_facts` or `memory_purges` are detected. Unsigned purges are reported as `UNSIGNED_PURGE`. Local reads
run in `off`, `advisory` (metadata attached) or `strict` (tampered, unsigned or purged-tombstone records
refused/withheld with `TAMPERED_RECORD`) mode; strict applies to every MCP surface: `get_fact`, `list_facts`,
`search_facts`, `get_memory_changes`, `put_fact`, `resources/read` and `prompts/get` (collection resources
and changes are filtered and report withheld counts; individual reads and prompts return an error). Limits:
an attacker who controls both database and keystore can sign new history, and keys are registered in the same
database unless an operator anchors fingerprints elsewhere. See [evolution guide](evolution-0.9.md).

## Evidence and bitemporal reads

Optional `links` (at most 16: `depends_on`, `supersedes`, `contradicts`, `scoped_to`) and `witnesses` (at
most 8: `fact_version`, workspace file existence/hash, JSON pointer, substring) travel in the `put` payload and
are bound into the approval digest; when omitted, legacy payloads and digests are unchanged. Evaluation is
deterministic and advisory: `src/memory/evidence.mjs` checks fact-version and link drift across collections,
while the local-only `local/witnesses.mjs` evaluates workspace paths with traversal, symlink and size guards.
Bitemporal reads (`src/memory/bitemporal.mjs`) select the latest version with `recorded_at_ms <= recorded_at`,
then enforce `valid_from <= valid_at < expires_at` in one atomic snapshot; purge tombstones never expose text.
For a `memory:read` caller a logically deleted fact is treated as absent even when asking for a time before the
logical delete (delete-as-absent, the same contract as `get_fact`). Only an owner-side caller holding
`memory:approve` may pass `include_deleted: true` to inspect history before a logical delete; that option is
not exposed by any MCP tool, and a purged fact is never readable, even for the owner.
The context compiler resolves `depends_on` transitively (depth limit 8, cycle reports) before budget fitting.
Details and limits: [evolution guide](evolution-0.9.md).

## Signed sync

`/memory/sync` is opt-in (`MEMORY_SYNC_ENABLED=true`) and mounted by the review route. A registered client
needs the dedicated `memory:sync` scope on `memory_clients.scopes`; ordinary MCP clients holding only
`memory:read`/`memory:write` are refused with 403, and `memory:sync` is never accepted by `/memory/mcp`.
The route maps that peer through `syncPrincipal` to explicit per-collection grants limited to `memory:read`,
`memory:approve` and `memory:purge`: `GET` needs `memory:read`, `POST` needs `memory:approve`, and a signed
purge event additionally needs `memory:purge`. Bundles (`shared-memory-signed-delta-v1`) carry attested
receipts, payloads, redacted tombstones and signed purge events (`kind:'purge'`, sharing the unified sequence
with receipts). `applySignedDelta` verifies every envelope signature, chain link, payload or purge hash and
revocation before writing any row, then applies new receipts idempotently through the canonical receipt
triggers. A redacted receipt is accepted only together with a signed purge event (or an already-attested
local purge); otherwise it is refused with `SYNC_UNAUTHENTICATED_PURGE`. Divergent receipts never overwrite:
they become pending `sync:conflict` proposals for the owner. The local client (`local/sync.mjs`) restricts
remote URLs to HTTPS or loopback HTTP, bounds body, response and timeout sizes, and never logs the bearer
token; the CLI `sync` reads the token from a file or environment variable and accepts `--owner-id` to sync a
database holding another owner's ledger. Limits: only approved attested receipts and signed purge events sync
(no proposals, usage telemetry, vectors or workspace files), payloads are visible to the remote server (no
end-to-end encryption) and key distribution is manual. A failed page can leave a verified prefix; retries verify
existing receipt/attestation pairs and skip or reinstall missing attestations idempotently. Divergent chains are
reconciled explicitly from a verifiable source archive (`exportVerifiableCollection`/`restoreVerifiableCollection`)
plus pending owner-reviewed proposals, never by rewriting chain links. Verifiable recovery archives carry public
keys, receipts, attestations and capacity but never private keys, passphrases or tokens. See
[evolution guide](evolution-0.9.md) and [recovery](recovery.md).

## Identity and review

Bearer client tokens are hashed in D1; age (maximum 30 days), revocation and
grants are checked on each new request.
The only owner is the configured numeric GitHub ID. Review uses GitHub PKCE,
browser-bound login state, secure HttpOnly cookies, CSRF checks and exact digests.
Review sessions last 12 hours and logout revokes the current session. OAuth access
tokens from GitHub are used to verify identity and are not persisted.

Optional OAuth adds discovery, CIMD/DCR, PKCE and refresh through the pinned
Cloudflare provider. KV stores provider auth state; D1 holds the live connection
and its scope/collection ceiling. This adapter is scoped to this standalone
one-owner instance; it does not import the private service or other domains.
See [OAuth](oauth.md) for configuration, revocation and consistency limits.

## Boundaries

The entry point refuses disabled or incomplete configuration. Limiter bindings
are mandatory there; approximate per-location limits are not global quotas. The
Worker has no public SQL, arbitrary file/URL loader, reviewer capability in MCP,
restore endpoint or automatic conversation capture. Local [in-chat
review](#in-chat-review) does not change this. The operator and database
administrator are trusted; database access can bypass application policy.
