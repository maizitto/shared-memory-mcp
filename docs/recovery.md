# Offline collection recovery

## Verifiable recovery (distinct from logical recovery)

The logical commands below restore canonical rows and tombstones only. A separate verifiable
path preserves public attestation material and the configured capacity without exporting private
keys, passphrases, tokens, sessions or proposals:

```sh
node --experimental-sqlite src/memory/recovery/cli.mjs backup-verifiable --database /private/location/source.sqlite --owner github-YOUR_NUMERIC_ID --collection shared --output /private/location/verifiable.json
node --experimental-sqlite src/memory/recovery/cli.mjs restore-verifiable --archive /private/location/verifiable.json --owner github-YOUR_NUMERIC_ID --collection shared --target /private/location/new-verifiable-target
node --experimental-sqlite src/memory/recovery/cli.mjs verify-verifiable --archive /private/location/verifiable.json --owner github-YOUR_NUMERIC_ID --collection shared --target /private/location/new-verifiable-target
```

`persistent-memory-verifiable-export` carries the canonical logical export plus public JWKs,
receipts, receipt/purge attestations and `memory_collection_settings` capacity. Every signature,
hash-chain link, receipt/version digest and purge hash is verified before the target is written.
Restore reconstructs receipts, keys, capacity and attestations alongside canonical rows, so
`verifyCollectionChain` reports the same verified/partial/unsigned counts instead of
`UNATTESTED_HEAD` or `ORPHAN_VERSION`. Unsigned legacy receipts are preserved and reported as
unsigned, never silently promoted to verified. The archive is still plaintext and its hashes
detect corruption; authenticity comes from the verified signatures and trusted public keys.
Restore remains an offline explicit operator action into a new target.

Both restore and `rebuild-lexical` drain the lexical index up to the collection maximum instead
of stopping at the old fixed 201-tick cycle; results report `lexical_ticks` and
`lexical_complete`. Semantic rebuild still requires an explicitly configured fresh backend and
remains pending in `semantic_pending`.

## N5 — explicit offline migration of legacy attestations

Legacy hash-only signatures (over `chain_hash`) and the earlier compact v2 receipt envelope are
not accepted by the current verifier and have no automatic fallback. The explicit offline command
`migrate-legacy` handles a legacy verifiable archive without modifying it. It is a two-step
review-then-approve flow; a boolean approval flag is not accepted:

```sh
# 1) Offline preview: no target database, manifest or key is created.
shared-memory migrate-legacy --in /private/location/legacy-archive.json --owner-id github-YOUR_NUMERIC_ID --collection shared --trusted-key /private/location/trusted-public-key.json --fingerprint <full-sha256-fingerprint> --preview --json

# 2) Apply only the exact reviewed content/provenance bound to review_digest.
shared-memory migrate-legacy --in /private/location/legacy-archive.json --owner-id github-YOUR_NUMERIC_ID --collection shared --trusted-key /private/location/trusted-public-key.json --fingerprint <full-sha256-fingerprint> --target /private/location/new-migrated.sqlite --review-digest <review_digest-from-preview> --keys-dir /private/location/keys --manifest /private/location/new-migrated.manifest.json --json
```

Procedure and guarantees:
- The trusted public JWK is supplied externally; its full SHA-256 fingerprint must match the
  independently supplied `--fingerprint`. The archive is validated for canonical integrity and
  each legacy receipt is classified separately as `legacy_hash_only`, `legacy_v2_compact`,
  `current_v2` or `unsigned`; tampered signatures/receipts fail before any target file is created.
- `--preview` returns exact per-version contents (`command`, `content`, source/validity/evidence),
  old provenance/verification, `proposal_digest` and a canonical `review_digest` covering the
  source canonical/archive hashes, trusted key fingerprint, exact contents, provenance and purged
  list. It performs no writes (no target, manifest or key creation).
- The applying command requires `--review-digest` matching a fresh preview of the supplied archive
  and external trusted key. A boolean `--approve` is refused. Replacing an archive after review
  (including unsigned content whose archive digests were recomputed) changes `review_digest` and
  fails with `REVIEW_DIGEST_MISMATCH` before target/key creation. The API equivalent is
  `previewLegacyMigration(...)` followed by `migrateLegacyArchive(..., { reviewDigest })`.
- After the digest check, the tool replays canonical versions into a new empty database through
  normal propose → owner approval → commit, attaching fresh current-v2 signatures from a new
  target key. Every listed version, including unsigned/legacy records, needs new owner approval;
  legacy provenance is recorded only in the migration manifest and is never relabeled or promoted
  to current-v2 evidence.
- The replay is all-or-nothing on the destination database: all writes, the final chain
  verification and manifest construction run inside a single SQLite `BEGIN IMMEDIATE`
  transaction; ledger batches inside it use a `SAVEPOINT`. Any failure (signer error, invalid
  signature, commit error, tampered final chain, ...) rolls the whole transaction back, propagates
  the original error, leaves the destination with the same rows/state as before the call, and
  allows a later retry with a working signer. The precondition is a dedicated local SQLite
  connection (`LocalDb`) with no other statement or writer on it during the migration: the write
  lock is held across the signer callbacks, so concurrent writers on the file wait or fail, while
  WAL readers never observe uncommitted partial rows.
- The source archive is read-only and preserved; the manifest records source digests, provenance
  counts, per-version old/new provenance, reviewed digest, target tip/hash and purged entries.
  Purged text is unavailable and is preserved only as source tombstones; it is not recreated.
  Legacy unsigned purges are not converted automatically. The target must be a new path and the
  manifest is written mode 0600. No cloud/deploy step is performed.

For provider-managed Time Travel and optional encrypted full-D1 snapshots, see
[D1 backup and recovery](backup.md). This page describes the separate portable
collection archive, which remains plaintext unless protected by the operator.
For the optional encrypted wrapper around the verifiable collection archive,
see [encrypted collection recovery](encrypted-recovery.md).

The CLI operates on an explicitly selected local database/export. It never
discovers a live personal database or contacts Cloudflare. Keep packages outside
the checkout: they contain plaintext history. Hashes detect accidental corruption,
not authenticity. Use trusted input and storage you control.

```sh
node --experimental-sqlite src/memory/recovery/cli.mjs backup --database /private/location/source.sqlite --owner github-YOUR_NUMERIC_ID --collection shared --output /private/location/new-package
node --experimental-sqlite src/memory/recovery/cli.mjs inspect --bundle /private/location/new-package
node --experimental-sqlite src/memory/recovery/cli.mjs restore --bundle /private/location/new-package --owner github-YOUR_NUMERIC_ID --collection shared --target /private/location/new-target
node --experimental-sqlite src/memory/recovery/cli.mjs verify --bundle /private/location/new-package --owner github-YOUR_NUMERIC_ID --collection shared --target /private/location/new-target
```

Replace the example private paths and numeric ID. Output/package and restore
target directories must be new; existing targets are refused. `pack --export
PATH --output NEW_DIRECTORY` accepts the application's canonical JSON export.
Do not assume a raw provider export is already in this format.

Export uses one consistent transaction. Restore validates the archive, refuses
an occupied collection and atomically writes history, heads, deletion tombstones
and rebuild jobs. Lexical statistics are rebuilt locally. Semantic jobs require
an explicitly configured fresh backend later.

Packages exclude client tokens, grants, browser sessions, proposals, receipts and
old vectors. They do not recover an entire service or Cloudflare account. A
snapshot cannot know about deletions made after it: reconcile later deletions
before reopening access. Receipts deliberately retain `ready_for_clients: false`.

The archive is bounded to 32 MiB, but a history may still exceed the transactional
restore budget and be refused before writes. No periodic backup, encryption,
signed archive, cloud restore endpoint, recovery-time objective or recovery-point
objective is provided. Local tests cover process boundaries and rollback; a
complete fresh-cloud recovery rehearsal remains future work. Collection exports
do not include OAuth connections, provider KV, client tokens or review sessions;
see [OAuth auth-state recovery](oauth.md).
