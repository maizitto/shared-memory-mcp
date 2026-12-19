# Offline collection recovery

## Local SQLite upgrade rehearsal and return to a previous copy

This is separate from the collection archive and N5 attestation migration below.
Opening a local database with the current `LocalDb` initializes/upgrades its schema;
it is not a downgrade tool. Rehearse on a copy, never on the only copy.

Before an upgrade, identify the exact database path, installed old version and its
compatible Node runtime. Arrange private, access-controlled storage with sufficient
free space for several full copies. Stop Studio, review, all MCP stdio servers and
every other process that might open this database, including scheduled or manually
started clients; prevent them restarting during the procedure. Verify this for
your environment, not just by closing a window. If exclusive shutdown cannot be
established, stop: do not copy the main file of an open WAL-mode database. Committed
data may still be in `-wal`; copying the main file alone is not a consistent backup.

With writers stopped, use a compatible SQLite tool to run `PRAGMA wal_checkpoint(TRUNCATE)`
against the identified database; check the result indicates no busy readers and all
frames checkpointed. Close that tool too, confirm all database handles are closed
and no WAL remains, and only then copy the closed database to a new private backup
location. If any check fails, investigate rather than copying. Do not delete WAL or
shared-memory files to force this condition. Protect the backup as sensitive plaintext.
Record a digest, and check SQLite `PRAGMA integrity_check` on a **separate copy** of
the backup. A matching digest checks accidental changes, not authenticity.

Make another separate working copy from the backup. Open only that copy using the
new version and check the facts, historical versions, deleted/purged records,
receipts, relevant collection access and application behavior appropriate to your
installation. Close and reopen it and repeat the checks. Legacy unsigned receipts
remain unsigned; schema initialization is not signing or owner re-approval. Keep
the backup unchanged and retain the old application and runtime until the operator
accepts the upgrade. This is a local rehearsal, not proof for every historical
schema, platform or deployment.

If rejecting the candidate, stop and verify all handles are closed again. Preserve
the candidate for investigation; place a **fresh copy of the intact pre-upgrade
backup** at a separate, explicitly selected restore path and verify its digest and
integrity before selecting it with the old application. Do not attempt to open the
migrated candidate with the old application as a downgrade. Verify expected data and
access before reconnecting clients. Returning to the snapshot loses every write,
approval, deletion and purge after the snapshot; separately review and reconcile
later changes before reopening access, particularly deletions that could otherwise
be resurrected. Do not automatically merge histories.

The database copy is not a complete recovery of external state: separately protect
and recover the appropriate private keystore, passphrases, external signers, and
independently held trust anchors according to their own procedures. A restored
database requires a new explicit local pin even if the keystore is reused; see
[local anchors](trust-anchors.md). A database copy alone does not establish key
authenticity or recover provider configuration, remote services or external indexes.

The native SQLite test `test/memory/upgrade-rehearsal.test.mjs` uses the hash-checked
historical 0.8.0 schema and fictional data, checkpoints and closes its single local
handle, upgrades a copy with `LocalDb`, reopens it, then models an operator rejecting
the candidate and verifies a fresh copy of the original snapshot. It checks ledger
rows, versions, a logical deletion, a purge tombstone and stored grants. It does not
test a real interrupted migration, multi-process shutdown, old-binary startup,
external keys/anchors, cloud recovery, or post-snapshot reconciliation.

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

The independently confirmed source key identifies the key used to verify source
signatures. It does **not** establish the provenance or authenticity of the
revocation metadata carried by the archive. The CLI retains this warning (stderr
for JSON). The digest-bound preview distinguishes `old_signature_verified` from
`old_verified` and reports `revocation_evidence`: without independent proof it is
`legacy_unverified`, even when a receipt signature verifies.

An independently authorized authority may sign a **detached** complete snapshot
manifest after independently verifying the archive's entire revocation state,
including absence of revocations. Supply it with `--revocation-manifest FILE
--revocation-trusted-key PUBLIC_JWK_FILE --revocation-fingerprint FULL_SHA256`.
The authority key and full fingerprint must be obtained and authorized independently
of both archive and manifest. This authenticates the authority's snapshot assertion,
not subsequent revocations or the historical truth beyond its authority.

Without that proof, preview remains available. To recover anyway, deliberately add
`--allow-unverified-revocations` to **both** preview and apply. This is a new owner
approval of the displayed content, **never authentication of legacy provenance**.
The choice and evidence are included in the review digest and migration manifest;
without the choice, apply fails before creating a target or key. Incomplete,
untrusted or invalid proof is rejected even with the choice. Existing review
digests must be reviewed again: the preview format now binds this additional state.

### Producing the detached manifest

This is an explicit offline authority action, not an automatic signature on input.
After independently checking the snapshot against its authoritative source, the
authority constructs a JSON object with exactly `format:
"shared-memory-legacy-revocation-snapshot-v1"`, `format_version: 1`, `owner_id`,
`collection`, `archive_sha256` (the validated verifiable archive's `sha256`),
`scope: "complete_revocation_snapshot"`, `signer_key_id`, `signer_fingerprint`
and `signature`. Use the existing `canonicalLegacyRevocationManifest` export in
`src/memory/recovery/legacy-migration.mjs` with a temporary nonempty base64url
`signature` placeholder; hash its returned UTF-8 string using `hash` from
`src/memory/ledger.mjs`, then sign that digest with the existing
`signChainHash` from `src/memory/attestation.mjs`. Replace the placeholder with
the returned signature and deliver the manifest separately. The signed canonical
input excludes the signature, includes a domain, and binds the complete archive
digest, owner, collection, scope and signer identity. Protect the authority's
private key outside the archive. Never use an archive-supplied key or its own
hash as proof. Do not rewrite the historical archive to create the manifest.

Legacy hash-only signatures (over `chain_hash`) and the earlier compact v2 receipt envelope are
not accepted by the current verifier and have no automatic fallback. The explicit offline command
`migrate-legacy` handles a legacy verifiable archive without modifying it. It is a two-step
review-then-approve flow; a boolean approval flag is not accepted:

```sh
# 1) Offline, write-free preview; explicit recovery without authenticated revocation proof.
shared-memory migrate-legacy --in /private/location/legacy-archive.json --owner-id github-YOUR_NUMERIC_ID --collection shared --trusted-key /private/location/trusted-public-key.json --fingerprint <full-sha256-fingerprint> --allow-unverified-revocations --preview --json

# 2) Apply only the exact reviewed content/provenance bound to review_digest.
shared-memory migrate-legacy --in /private/location/legacy-archive.json --owner-id github-YOUR_NUMERIC_ID --collection shared --trusted-key /private/location/trusted-public-key.json --fingerprint <full-sha256-fingerprint> --allow-unverified-revocations --target /private/location/new-migrated.sqlite --review-digest <review_digest-from-preview> --keys-dir /private/location/keys --manifest /private/location/new-migrated.manifest.json --json
```

Procedure and guarantees:
- The command is offline and requires a verifiable-export archive, an externally supplied public
  key and its independently obtained full SHA-256 fingerprint. A revocation manifest and its
  separate trusted authority key/fingerprint authenticate a complete revocation snapshot. If
  these are omitted, `--allow-unverified-revocations` is required; that flag is an explicit
  operator choice, not proof. Legacy timestamps alone cannot establish trustworthy revocation
  ordering where the archive lacks the necessary evidence.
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
  authentication of a revocation snapshot does not constitute this re-approval;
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
