# Encrypted verifiable recovery archives

This is the offline, passphrase-protected variant of
[verifiable collection recovery](recovery.md). It wraps the same
`persistent-memory-verifiable-export` JSON archive (canonical facts and tombstones,
public JWKs, receipts, receipt/purge attestations, revocations and configured
capacity) in a versioned AES-256-GCM container. The existing plaintext
`backup-verifiable`, `restore-verifiable` and `verify-verifiable` commands are
unchanged and remain separate explicit choices. The logical `backup`/`restore`
path is also unchanged.

The tool is an explicit offline operator action. It never contacts Cloudflare,
discovers a live database, runs a restore endpoint or installs a backup job. Keep
archives and restored targets outside the repository and on trusted storage.

## Commands

```sh
node --experimental-sqlite src/memory/recovery/cli.mjs backup-verifiable-encrypted --database /private/location/source.sqlite --owner github-YOUR_NUMERIC_ID --collection shared --output /private/location/verifiable.smenc
node --experimental-sqlite src/memory/recovery/cli.mjs restore-verifiable-encrypted --archive /private/location/verifiable.smenc --owner github-YOUR_NUMERIC_ID --collection shared --target /private/location/new-encrypted-target
node --experimental-sqlite src/memory/recovery/cli.mjs verify-verifiable-encrypted --archive /private/location/verifiable.smenc --owner github-YOUR_NUMERIC_ID --collection shared --target /private/location/new-encrypted-target
```

Replace the example private paths and numeric ID. The output archive and restore
target must be new paths. `backup-verifiable-encrypted` exports a consistent
snapshot and writes only the encrypted container. `restore-verifiable-encrypted`
authenticates and validates the archive in memory, then creates a new target
database and `restore.json`. `verify-verifiable-encrypted` is read-only on the
target and reports whether the restored canonical rows, attestation chain and
capacity match the archive.

## Container and cryptographic profile

Container bytes:

```
8-byte magic "SMREC001"
4-byte big-endian header length
UTF-8 JSON header (bounded to 2048 bytes)
ciphertext (at most 32 MiB of portable archive JSON)
16-byte GCM authentication tag
```

Header version 1 has a fixed, non-negotiable profile:

- Format `shared-memory-encrypted-recovery`, version `1`.
- Cipher `AES-256-GCM`, 256-bit key, 128-bit tag, a fresh random 12-byte nonce per
  encryption. Encryption/decryption uses Node `node:crypto` directly; there is no
  custom cipher construction.
- KDF `scrypt` with `N=131072` (2^17), `r=8`, `p=1`, 32-byte key and a fresh
  random 16-byte salt per encryption. The implementation passes an explicit
  bounded `maxmem` (256 MiB) to Node.
- The archived payload is the serialized verifiable export JSON, bounded to
  32 MiB before encryption and after decryption.

The AEAD additional authenticated data is the magic, the header length prefix and
the exact header bytes. Changing the format, version, cipher name, tag bits, KDF
parameters, salt, nonce or length prefix therefore invalidates authentication even
if ciphertext bytes are untouched. Before any scrypt call, the tool checks the
magic, bounded header and ciphertext lengths, strict header fields, version,
base64 lengths and exact KDF profile. Version downgrades and both lower and
excessive KDF parameters are refused with `RECOVERY_VERSION_UNSUPPORTED` or
`RECOVERY_KDF_PROFILE_INVALID`; there is no algorithm negotiation, fallback or
silent upgrade. Truncated or malformed containers fail with
`RECOVERY_TRUNCATED` or `RECOVERY_CONTAINER_INVALID`. A wrong passphrase or any
ciphertext/tag/header tampering fails with `RECOVERY_AUTHENTICATION_FAILED`
before JSON parsing or target writes.

## Terminal prompt and secret handling

Recovery requires a terminal on stdin **and** stderr. Stderr carries the raw,
no-echo prompts; stdout can be redirected or piped to capture JSON without
prompt text. If either terminal is unavailable, the command refuses with
`RECOVERY_TTY_REQUIRED`. It never sends prompts to a file or pipe.

- For **new interactive backups only**, choose a long, unique passphrase of at
  least **12 Unicode code points**, not only whitespace
  (`RECOVERY_PASSPHRASE_POLICY`). Confirm the exact same entry. Empty, cancelled
  or mismatched entries are refused.
- Restore and verify still accept existing v1 passphrases without the creation
  rules, including short ones. No normalization or trimming is applied:
  leading and trailing spaces and differently encoded Unicode forms are
  significant. Input can span UTF-8 reads; Backspace removes one code point,
  not necessarily a whole visible character.
- there is no passphrase option on the command line and no environment-variable
  fallback (extra options are refused as `RECOVERY_USAGE`, and passphrase-like
  environment variables are ignored);
- the secret is never written to stdout/stderr, logs, the archive or the target;
  stdout contains only JSON metadata on success. Errors are JSON on stderr.
  Ctrl+C, Ctrl+D, EOF or a terminal read error all leave the prompt without
  echoing the entry and restore the terminal mode if the terminal is still
  available.

## File and target behavior

- No plaintext temporary file is created for backup or restore. Backup serializes
  and encrypts in memory; restore decrypts in memory. The restored SQLite target
  is intentionally plaintext output after successful authentication and
  validation.
- The encrypted output is created exclusively (`O_CREAT|O_EXCL|O_NOFOLLOW`) with
  mode 0600. Existing files, directories and symlinks are refused; the tool never
  overwrites. Input archives are opened without following symlinks and must be
  regular files within the size bound. A failed write attempts to remove the
  file it just created; a host crash can still leave a partial container, which
  will fail authentication/truncation checks.
- Restore performs AEAD authentication, JSON parsing and full
  `validateVerifiableExport` checks (owner/collection authorization, canonical
  digest, public keys, receipt/purge attestations, ES256 signatures, hash-chain
  sequence and links, purge hashes and capacity) **before** creating the target
  directory or any file. Only then is the target created exclusively (mode 0700)
  and `memory.sqlite`/`restore.json` written mode 0600. Existing targets are
  refused by exclusive directory creation (`EEXIST`). Internal signatures are
  verified again while restoring the ledger; the result preserves and reports
  unsigned legacy receipts as `partial`, never promoting them silently.
- Encrypted results use the same fields as the plaintext verifiable commands plus
  `archive_encrypted: true`. Restored targets still report
  `authentication_restored: false`, `semantic_rebuild_required: true` and
  `ready_for_clients: false`. Reconcile later deletions before reopening access.

## Guarantees and limits

Guarantees, within the stated profile and trusted-host assumptions:

- Confidentiality and integrity of the archive at rest against an offline party
  without the passphrase: AES-256-GCM with fresh salt/nonce, authenticated header
  and version, bounded pre-KDF parsing, no plaintext temporary files and no
  partial target created on authentication or validation failure.
- Fail-closed rejection of wrong passphrases, modified ciphertext/tags, modified
  headers, truncation, malformed magic, version downgrade and KDF profile changes.
- The archive keeps the verifiable recovery semantics: public attestation material
  and capacity restore together with canonical rows, and legacy plaintext
  commands remain available and distinct.

Limits and trust boundaries:

- **A password is not a trusted signing key.** The passphrase protects and
  authenticates the container. Authenticity of the archive's contents still comes
  from the ES256 receipts/purges verified against the public keys carried inside
  that archive. These commands do not accept an external trusted-key fingerprint
  or pin keys out of band; successful decryption and internal signature checks do
  not prove who authored the archive. Anyone who knows the passphrase can decrypt,
  modify and re-encrypt a self-signed archive for the same owner/collection with a
  new embedded key and recomputed canonical hashes, and internal validation would
  accept it. Compare public-key fingerprints with the owner's independently known
  keys/trust signals when archive provenance matters; this is the same distinction
  as the external trusted key/fingerprint required by the explicit N5 legacy
  migration. No key pinning or automatic trust-on-first-use is added here.
- The interactive creation minimum is not a strength guarantee; an offline attacker can
  guess weak passphrases using the fixed scrypt cost. The v1 container deliberately
  has one fixed KDF profile: stronger future profiles require a new container
  version and explicit migration, not silent parameter changes. There is no
  hardware-backed key, per-archive key file or multi-recipient support.
- JavaScript strings/plaintext buffers are handled in process memory; the tool
  clears key and plaintext buffers where possible but cannot guarantee erasure
  from all copies, swap, crash dumps or core files. Losing the passphrase loses
  access to the archive. Protect the restored target and the host as well:
  encrypting the archive does not encrypt the live database, the restored
  database, provider backups or app traffic.
- These commands do not back up the whole service or Cloudflare account: clients,
  grants, sessions, proposals, tokens, OAuth state and vector indexes are outside
  the verifiable archive. There is no periodic schedule, retention management,
  cloud restore endpoint, measured RPO/RTO or independent external security audit.
- The container excludes provider-side data and cannot know deletions made after
  the snapshot. Keep private files outside the checkout; unsupported or corrupted
  containers have no fallback to the plaintext path.

## Recorded verification evidence

Native SQLite and real local PTY tests with fictional fixtures cover: AES-256-GCM
roundtrip, fresh salt/nonce, header/version authentication, no-fallback rejection
of wrong passphrase, ciphertext/tag/header tampering, truncation, version
downgrade, KDF downgrade and excessive KDF before derivation, hidden confirmation
and no secret echo/output, no plaintext temporary file, 0600 output permissions,
existing output/target refusal, symlink refusal, no argv/env passphrase fallback,
and preserved plaintext legacy behavior. These are native local tests, not a
cloud observation or an independent crypto audit.
