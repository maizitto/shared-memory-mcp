# Local trust anchors (0.9.2)

An anchor pins an owner's **full canonical ES256 public-key fingerprint** for
one local database instance. An operator must obtain the fingerprint through an
independent channel and explicitly confirm the binding. Seeing a key in SQLite,
a peer record, an export, or an otherwise valid signature is not that
confirmation. There is no trust on first use.

Local `serve` over stdio reads anchors automatically for file-backed databases
in `advisory` and `strict` modes. Only the local operator CLI writes them;
there is no MCP or web mutation. Studio, the Worker, sync, backup and restore
do not consume local anchors. There is no hardware anchor provider, Keychain
implementation, hardware proof, or external anchor-file option in this lot.

## Operator commands

```sh
shared-memory keys anchor <key-id> --fingerprint <64-lowercase-hex>
shared-memory keys anchor-status <key-id> --json
```

Use the **same `--db` and `--keys-dir`** for the operator and `serve`. If
using generated client configuration with a custom keystore, add the same
`--keys-dir` to the server arguments or set `SHARED_MEMORY_KEYS_DIR` in the
client's environment. `--owner-id` defaults to the local owner. For a public
key registered without a local signer, provision the owner-only keystore
directory (`0700`) explicitly if it does not yet exist.

Supply a fingerprint checked independently, not one copied from the candidate
backup, database, or peer message. `keys trust` registers a peer key; it does
not pin it. `keys anchor` requires stdin and stderr to be TTYs, shows the owner,
key, fingerprint and full operation digest, and requires that exact digest.
Success is labelled `terminal_digest`, not biometric or hardware presence.
A key with an external signing descriptor is refused by the terminal route.
There is no hardware-to-terminal fallback. Programmatic callers can supply a
strong provider explicitly to `binding.anchorKey`; the CLI does not offer one.

`keys anchor-status` does not write an anchor or create a missing database.
It distinguishes a registered but `absent` pin, `matched`, `mismatch`,
`error`, and `key_missing`. A valid inspection (including `absent` or
`mismatch`) exits 0; `error` and `key_missing` exit 1. Revocation is reported
separately. A pin does not keep a key usable beyond a revocation cutoff, nor
does revocation erase a pin or invalidate earlier receipts that still verify
under the revocation policy.

A matching pin confirms the key's identity, not when it signed. `sequence`
revocation uses a captured per-collection sequence cutoff and chain hash.
`legacy_time` instead uses the signing time declared by the signer (`signed_at_ms`),
not an independently verified timestamp. A pre-revocation signature can remain
historically verifiable, but the revoked key is not currently trusted:
`trusted` and `trusted_anchored` remain false even with a matching pin. Advisory
reads label this distinction; strict operational reads withhold the record.
Pinning does not upgrade legacy time-based revocation to sequence protection.
No sequence cutoff is inferred from local time. Trust Center shows this
distinction without reading local pins.

## Path requirements and serve startup

File-backed local anchors require a canonical, symlink-free path hierarchy:

- every ancestor of the database and keystore must be owned by the effective
  user or root and must not be group/other writable unless it has the sticky
  bit (for example `0755` or `0700`, not `0775`);
- an existing `keysDir` must be owned by the effective user, have mode `0700`,
  and have a stable birth time;
- the database file must be owned by the effective user and not group/other
  writable;
- SQLite sidecars follow the same ownership and restrictive-mode rules.

`keys anchor` and `keys anchor-status` always enforce these checks and fail
closed. `serve` behavior depends on the effective attestation mode:

- With safe paths, `serve` keeps the existing behavior: it opens and binds the
  database and anchor verifier, and reads anchors in `advisory` and `strict`
  modes. `off` never promotes an anchor.
- The effective mode is `off` when `--attestation off` (or
  `SHARED_MEMORY_ATTESTATION=off`) is given, or by default when the database
  has no keys or attestations. If anchor path verification
  (`ANCHOR_INSECURE_PATH`) or platform support
  (`ANCHOR_PLATFORM_UNSUPPORTED`, e.g. Windows where `process.geteuid` is
  unavailable) is the only obstacle, `serve` opens the database normally to
  resolve the default mode and proceeds without anchors (`anchorVerifier`
  absent) only when the effective mode is `off`. It writes a warning to stderr
  naming the offending path component and the expected requirement (ownership,
  not group/other writable without sticky, `keysDir` `0700`). MCP stdout stays
  protocol-only and `trusted_anchored` can never be true without anchors. Other
  anchor failures such as symlinks still fail closed.
- In `advisory` or `strict` (explicit, or by default when keys/attestations
  exist), `serve` refuses fail-closed with `ANCHOR_INSECURE_PATH` (or
  `ANCHOR_PLATFORM_UNSUPPORTED`). stderr names the offending path component and
  the requirement; the error code is unchanged.
- `serve --no-anchors` explicitly starts without anchors in any attestation
  mode, with a warning on stderr. It is never a silent fallback. The operator
  commands `keys anchor` and `keys anchor-status` do not accept it and remain
  fail-closed.

## Local bootstrap

`serve` opens and binds the SQLite handle through `openAnchorRuntime` with
exclusive first-run file creation when anchors are used. It does not create an
anchor or a keystore on first start. `--db :memory:` retains the legacy
in-memory bootstrap and has no anchors. Existing safe relative paths are
resolved; on macOS only the standard root-owned `/tmp` and `/var` aliases to
their `/private` targets get special treatment. When anchors are active, other
symlinks, unsafe DB/keystore paths, and unsafe SQLite sidecars are refused. If
the bound DB is replaced while `serve` is running, requests fail closed,
including in `off` mode; restart to bind the new file. If the keystore
directory is created or replaced after startup, restart as well. A
missing/malformed anchor **file** within an unchanged directory is an anchor
status, not a way to bypass attestation.

`local/stdio.mjs` hands the **same** returned `db` and `anchorVerifier` to
`createLocalContext` and closes it at shutdown. The local macOS runtime
inventory includes both anchor modules; `local/runtime.mjs` and the Worker
do not import them. Other CLI read displays and Studio/web review do not
project anchors.

## Local read contract

`anchorVerifier(binding, db)` receives the exact verified binding
`{ ownerId, keyId, fingerprint }` after cryptographic verification. Off mode,
unverified signatures, and no configured verifier never promote a fact. The
MCP runtime publishes only `matched`, `absent`, `mismatch`, `error`, or
`not_checked` with the corresponding boolean; provider exceptions and unknown
or inconsistent results map to `error` without error text, paths, or local
instance information. A missing or unreadable pin does not itself make an
otherwise active-key verified signature fail strict attestation. A legacy-time
revoked key is withheld in strict mode regardless of pin state. `trusted_anchored`
is `trusted && anchored` and does not override `trusted`.

The adapter supplies `databaseIsCurrent(db)` and `recheck(binding, db)` as
synchronous final guards. The runtime checks owner/collection authorization,
head/historical version, deletion/purge, payload, and expiry and fences the
whole response before and after the awaits, including later facts in a batch.
It compares SQLite's per-connection `data_version` and `total_changes()` on
the same handle; an intervening write (even unrelated), expired current
record, or replaced DB yields `READ_SNAPSHOT_CHANGED` without fact text.
A changed pin result across the final recheck yields
`ANCHOR_SNAPSHOT_CHANGED`. Retry the read, not a write. This is not a
cross-process read lock or a guarantee against changes after the final check.

Tools and individual JSON resources expose the trust fields directly.
Collection Markdown resources show an anchor line per fact. For
`memory-context`, per-fact anchor states are in MCP result
`_meta["shared-memory/anchors"]`, outside the rendered prompt and its token
budget. When a fact already carries inline trust, its supplemental metadata
also includes `trusted_anchored`. Delete/purge change-feed tombstones remain
textless.

## Low-level store and provider contract

- `openTrustAnchorStore({ keysDir, dbPath })` takes **trusted operator
  configuration**, not request arguments. Use absolute, normalized, symlink-free
  paths (including ancestor components). `dbPath` must be the actual, existing
  file used by the local SQLite handle, outside `keysDir`; no in-memory DB,
  SQLite URI, or hard-linked DB. Bind the store around opening that handle and
  call `store.assertCurrentInstance()` after opening it; this checks the paths,
  not the identity of a separately supplied SQLite connection. Never refresh
  only the store while keeping an old SQLite handle after replacement. Missing
  `keysDir` is read-only/absent. To enable writes, provision it privately (`0700`)
  as an explicit setup step and reopen the store. A setup error must surface as
  unavailable/error, not as successful verification.
- From an owner-only local operator command, call `await store.anchorKey({
  ownerId, keyId, publicJwk, expectedFingerprint, confirmPresence })`. Resolve
  the owner and selected registered key from the canonical local runtime;
  pass only the plain `kty`, `crv`, `x`, `y` members of the public JWK. The
  module validates the curve and canonical encoding, recomputes the fingerprint
  with `publicKeyFingerprint`, and checks the derived key ID. The
  `expectedFingerprint` is a separate, mandatory 64-character lowercase hex
  value obtained by the operator. Do not fill it from the candidate key or an
  archive. The operation never registers a key, approves a fact, or changes the
  ledger. It returns `anchored` or `already_anchored`; even duplicate requests
  require a fresh confirmation. A trusted caller may pass a synchronous
  `beforePublish` predicate to revalidate the canonical owner/key row under
  the store lock after the presence await. Only the literal `true` permits
  publication. The pin itself binds only the exact, immutable tuple shown to
  the operator.
- `confirmPresence({ payload, digest, signal })` is a trusted, injected
  operation provider, **not an input to an MCP/web endpoint**. `payload` is the
  exact JSON string for `shared-memory-anchor-operation-v1`, with operation
  `anchor`, the local `instance_id`, `owner_id`, `key_id`, full `fingerprint`
  and a fresh random `nonce`. `digest` is lowercase SHA-256 hex of those UTF-8
  bytes. A real adapter must verify the payload hash, show the operation and
  binding from the verified bytes, and ask for fresh, explicit confirmation
  of that operation/digest. Only then return `{ confirmed: true, digest }` for
  that request. A yes/no flag, a previous confirmation, a session unlock, or
  just echoing the digest does not demonstrate presence. The module refuses a
  missing provider, rejection, cancellation, wrong digest, and timeout; an
  adapter with an external prompt must stop it when `signal` aborts (120 s).
  There is no default adapter. The TTY provider is explicitly selected by the
  operator route above; test mocks exercise the contract, not the presence
  guarantee.
- Verify the ledger offline with the existing verifier first. For a verified
  **local** signature, `store.lookupAnchor({ ownerId, keyId, fingerprint })`
  compares the owner and verified signature metadata to the local pin. Its
  statuses are `matched`, `absent` (no binding for this instance/owner/key),
  `mismatch` (discordant fingerprint/key binding), or `error` (invalid proof
  input, malformed or insecure store, changed paths, or I/O failure). Absence,
  error and mismatch are not interchangeable. In an `advisory` or `strict`
  local read, `applyLocalTrustAnchor(trust, { mode, store, ownerId })` overlays
  `anchored`, `anchor_status`, optionally `anchor_reason` and
  `trusted_anchored`. It also updates `signature.anchored`. Unverified,
  off-mode, or unavailable-to-check projections without a store are
  `not_checked`, never anchored. Surface unexpected store initialization
  failures separately instead of silently omitting the store. `trusted`
  is unchanged; `trusted_anchored` is true only when both `trusted` and
  `anchored` are true. This does not change `strict` ledger-verification
  decisions. Do not project local pins in the Worker.

## Restore, replacement and file safety

The local identity is derived from the configured DB path and its filesystem
device, inode and birth time, scoped to the path and filesystem identity of
`keysDir`. It does not come from SQLite rows, a caller-supplied ID, or any
archive. Do not export the identity, the anchor challenge, or `anchors.json`;
do not accept them through sync, backup, or restore. Offline verification of a
restored archive, even with its original keys, does not reestablish local
anchors.

**Always restore into a newly created SQLite file**, even when keeping the
same owner, keys, `keysDir`, and configured SQLite pathname. If moving the
fresh file into the old pathname, stop clients, publish the file using the
operator's restore procedure, and reopen both the DB and anchor store. Never
overwrite the old inode's bytes or restore rows in place in this flow: an
in-place restore is indistinguishable from normal SQLite writes to this
module. A fresh file has a fresh local scope; the reused keystore can retain
old entries, but the new instance needs its own independent fingerprint and
explicit presence. Renaming or copying the database or keystore to a new
configured path also requires new pins. There is no anchor import, rebinding
from an old ID, automatic migration, or pruning.

`anchors.json` is private (`0600`), owned by the effective user, size-bounded
(256 KiB), and parsed as the exact serialized store format. Unexpected
members/bytes, duplicate bindings and hard links are refused. Reads do not
repair anything. Cooperating writers use an exclusive lock directory, reread
under the lock, and publish by synced temporary file plus atomic rename. Path
identity is rechecked after presence and around publication. Competing
append-only updates merge; a busy lock or a changed existing binding is not
silently overwritten. If a crash leaves `.anchors.lock`, stop all writers
before inspecting/removing the stale lock; do not auto-expire it. If an I/O
error follows rename, publication may already have occurred: reread the pin
instead of assuming rollback. Lock-free lookups may report an error during
replacement and can be retried on a fresh canonical read.

This is a local POSIX filesystem design requiring stable device/inode/birth
time, atomic same-directory rename, and restrictive permissions. Use a
trusted path hierarchy and do not share the store over network filesystems.
Mode checks do not certify every OS ACL. This guards against accidental path
and filesystem replacements and DB-only substitution of keys. It **does not**
protect against an attacker running as the same OS account, who can edit the
store, change the verifier, race path checks, or substitute the presence
adapter. Nor does it detect in-place rollback, every same-key replay, or
revocation rollback. Pins attest to an operator-confirmed key identity, not to
the security of a device or approval of every statement signed by that key.

Targeted reproduction:
`node --test test/memory/trust-anchors.test.mjs test/memory/anchor-integration.test.mjs test/memory/anchor-startup.test.mjs`.
Evidence is local temp-directory filesystem behavior, native SQLite with
fictional keys, injected test providers, a pseudo-terminal transcript when
Python PTY support is available, and an encrypted verifiable archive
read/write/restore through the production library functions (not the CLI).
The restored file is reopened at the old pathname with the same `keysDir`.
It does not exercise workerd, cloud resources, or macOS hardware.
