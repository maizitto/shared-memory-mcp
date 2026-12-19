# Signed cross-device key-revocation declarations (G1 contract + G2 local opt-in import)

`src/memory/signed-revocation.mjs` defines and verifies the signed ES256 contract for
cross-device key revocations (0.9.2 lot G, first isolated phase). It is a **pure,
Worker-safe module** with no database, filesystem, network, Node built-ins or
persistence. The Worker/public sync protocol, schema/migrations, `local/runtime.mjs`,
CLI and recovery archives are still not changed. `local/signed-revocation-import.mjs`
is the only consumer: a separate **local opt-in** module for explicit offline
application between local replicas (G2, see below).

## Contract

One declaration covers **one collection** (no `thresholds[]` array and no other
collection grants are included, signed, returned or leaked):

```json
{
  "kind": "key_revocation",
  "v": 1,
  "alg": "ES256",
  "owner_id": "owner-demo",
  "collection_id": "shared",
  "revoked_key_id": "k-...",
  "revoked_key_fingerprint": "<64 hex>",
  "cutoff_seq": 5,
  "cutoff_hash": "<64 hex>",
  "revoked_at_ms": 1500000,
  "signer_key_id": "k-...",
  "signer_key_fingerprint": "<64 hex>",
  "signature": "<86 base64url P1363>"
}
```

- `kind` is exactly `key_revocation`, `v` exactly `1`, `alg` exactly `ES256`.
  Unknown/missing/extra fields, malformed identifiers, key ids, fingerprints,
  sequence numbers, timestamps or signatures are rejected.
- Both the revoked key and the signer key bind their `key_id` and full SHA-256
  public-key fingerprint (`publicKeyId` and `publicKeyFingerprint` from
  `attestation.mjs`); the signer fingerprint is an explicit additional field over
  the design sketch so the signer key identity is fully bound, not only its key id.
  Key ids must match the declared/trusted public JWK thumbprint id.
- The signature is ES256 (ECDSA P-256 + SHA-256) over the **hex SHA-256 digest** of a
  domain-separated canonical JSON input, using the existing `signChainHash` /
  `verifyChainHashSignature` primitives (same signing scheme as attestation v2
  envelopes). No custom cryptography is introduced.
- Domain separation: the canonical signed input has fixed field order and begins
  with `domain: "shared-memory-signed-key-revocation-v1"`, then `kind`, `v`, `alg`
  and all the declaration fields except `signature`. A signature over the same
  JSON without the domain, over another domain, or over a different kind/version
  does not verify as a revocation declaration.
- Exports: `SIGNED_REVOCATION_DOMAIN`, `SIGNED_REVOCATION_KIND`,
  `SIGNED_REVOCATION_VERSION`, `SIGNED_REVOCATION_ALG`,
  `canonicalSignedRevocationInput`, `signedRevocationDigest`,
  `validateSignedRevocationDeclaration`, `signSignedRevocation`,
  `verifySignedRevocationSignature`, `verifySignedRevocation`.

## Trusted local state and pure verifier

`verifySignedRevocation(declaration, trustedState)` never mutates its inputs and
never takes local trust facts from the declaration. The caller supplies a trusted
local snapshot:

```js
trustedState = {
  owner_id,                 // owner context; declaration owner must match
  collection_id,            // single collection context; declaration must match
  now,                      // trusted clock in ms (never Date.now inside the verifier)
  keys: [{
    key_id, public_jwk, fingerprint?, created_at_ms?,
    revoked_at_ms?,         // local time revocation (legacy_time) or metadata
    revocation_mode?,       // 'none' | 'legacy_time' | 'sequence'
    seq_revocation?,        // 0/1 mirror of the local revocation row if used
    thresholds?,            // [{ collection_id, cutoff_seq, cutoff_hash }] local per-collection cutoffs
    anchored?,              // true only when the caller's trusted anchors confirm this fingerprint
    authorized_to_revoke?  // explicit local authorization to sign revocation declarations
  }, ...],
  chain_prefix?: [{ seq, chain_hash }], // trusted local collection chain prefix hashes
  anchors?: [fingerprint],                // optional alternative to per-key anchored=true
  authorized_revokers?: [fingerprint]     // optional alternative to per-key authorized_to_revoke=true
}
```

The verifier only reads the trusted-state fields above. Keys, anchors,
authorization, local revocation mode/thresholds/time, the clock and chain prefix
never come from the message. Invalid/duplicate trusted key records (bad JWK,
key id mismatch, fingerprint mismatch, malformed threshold, etc.) reject the
whole verification as `SIGNED_REVOCATION_TRUSTED_STATE_INVALID`.

### Acceptance rules (single result object)

The verifier returns a deterministic result object, never throws for malformed
declarations/states:

- `status: "accepted"` — valid cross-key declaration: signer key is a different
  registered key from the revoked key, explicitly `anchored` and
  `authorized_to_revoke`, and **currently not revoked** in trusted local state
  (no historical/retroactive acceptance: a signer revoked now is refused even if
  its revocation timestamp is later than the declaration time). Signature verifies
  with the trusted signer public JWK; owner/collection/key ids/fingerprints match;
  `revoked_at_ms` is a safe non-future trusted-clock timestamp and not before the
  known key creation times.
- `status: "restriction_only"` — valid declaration signed by the revoked key
  itself (`signer_key_id === revoked_key_id` and matching fingerprints). It is
  never authoritative (`authoritative: false`, `restriction_only: true`,
  `self_revocation: true`) even if the key is anchored; it may only restrict
  through the minimum rule (accepted without anchor/authorization as a restriction
  per design §5).
- `status: "restriction_only"` / `"accepted"` results have `ok: true`,
  `reconciled: true`, `effective.cutoff_seq`, `effective.cutoff_hash`,
  `effective.cutoff_source` (`declaration` | `local` | `equal`),
  `effective.declared_revoked_at_ms` (the peer declaration's revocation instant,
  recorded separately and never promoted to a local time authority),
  `effective.effective_time_limit_ms` (the preserved local legacy-time limit,
  never derived from the peer timestamp; null when the local key has no
  legacy-time constraint), and `idempotent` for already-applied equal thresholds.
- `status: "conflict"` (`ok: false`, `reconciled: false`, `effective: null`) —
  same sequence with a different hash: declaration `cutoff_seq` equals the local
  trusted threshold `cutoff_seq` but the hashes differ, or the trusted local chain
  prefix has a different hash at the declared `cutoff_seq` (or null at genesis).
  Branches are never merged automatically.
- `status: "unreconciled"` (`ok: false`, `reconciled: false`, `effective: null`) —
  the declared cutoff cannot be verified on the trusted local chain prefix (seq >
  0 missing from `chain_prefix`). It is never reported as reconciled and no cutoff
  is adopted. `cutoff_seq: 0` is verifiable only with the fixed `GENESIS_HASH`.
- `status: "rejected"` (`ok: false`) with `reason_code`:
  `SIGNED_REVOCATION_MALFORMED`, `TRUSTED_STATE_INVALID`, `OWNER_MISMATCH`,
  `COLLECTION_MISMATCH`, `REVOKED_KEY_UNKNOWN`, `REVOKED_KEY_MISMATCH`,
  `SIGNER_KEY_UNKNOWN`, `SIGNER_KEY_MISMATCH`, `SIGNER_NOT_ANCHORED`,
  `SIGNER_NOT_AUTHORIZED`, `SIGNER_REVOKED`, `SIGNATURE_INVALID`,
  `TIME_INVALID`, `CUTOFF_CONFLICT`, `CUTOFF_UNVERIFIABLE` (conflict/unreconciled
  are returned with `status` conflict/unreconciled instead of rejected).

### Restrictive minimum rule

- The effective sequence cutoff is the stricter (lower `cutoff_seq`) of the local
  trusted threshold and the declared cutoff. A declaration with a higher
  `cutoff_seq` never loosens a stricter local threshold; equal seq+hash is
  idempotent; equal seq with a different hash is a conflict.
- **Legacy time revocations are never replaced, and a peer timestamp is not an
  authority.** `legacy_time` accepts signatures where `signedAt < revokedAt`;
  therefore a later timestamp is **more** permissive, not stricter. If the
  revoked key has a local `legacy_time` constraint (`revoked_at_ms`), the
  effective result keeps that exact local limit in
  `effective.effective_time_limit_ms` and also keeps the declared sequence
  cutoff; both constraints must be enforced by any future consumer. The
  declaration's `revoked_at_ms` is reported only as
  `effective.declared_revoked_at_ms`; it never replaces or moves the local limit
  later (nor is it converted into an effective local time limit when no local
  `legacy_time` exists, where `effective_time_limit_ms` is null). A sequence
  declaration therefore cannot weaken a local legacy-time revocation.
- If the local key has a `sequence` revocation and **no threshold for the
  verified collection** (empty thresholds, only other-collection thresholds, or
  `seq_revocation: 1` without a matching threshold), verification fails closed as
  `SIGNED_REVOCATION_TRUSTED_STATE_INVALID`; a remote declaration with a valid
  cutoff is never allowed to supply or loosen a missing local threshold. A local
  legacy_time key with a local extension threshold (if present) keeps both the
  legacy time limit and the sequence minimum rule. Malformed/inconsistent
  trusted key state fails closed.

### Replay, malformed input and non-goals

- Verification is pure and idempotent: repeating the same declaration against the
  same (even frozen) trusted state returns the same result; an already-applied
  equal threshold returns `idempotent: true`. No branch is merged, no local state
  is mutated and no persistence occurs here.
- Malformed declarations are rejected without throwing; malformed trusted state is
  `SIGNED_REVOCATION_TRUSTED_STATE_INVALID`. Unknown/duplicate keys, private JWK
  fields, bad JWGs/JWK thumbprint ids, extra/missing fields and multi-collection
  arrays are refused.
- A declaration is bound to one collection; a declaration for another collection
  is rejected before adoption and other local collection thresholds are ignored
  and never echoed in the effective result.

## Local opt-in import between replicas (G2)

`local/signed-revocation-import.mjs` is a Node/local-only module (never imported by
the Worker) that applies one already-verified declaration to one local SQLite
replica. Transport is **explicit and offline**: the caller passes the serialized
declaration object itself; there is no network listener, CLI, runtime request path,
Worker route or change to `src/memory/sync.mjs`.

- **Authorization first:** both entry points call
  `authorize(principal, collection, 'memory:approve')` for the exact owner/collection
  before reading/verifying. Read-only or write-only grants, a reduced per-collection
  grant (`grants`) or a declaration for another collection fail as `FORBIDDEN`.
- **Trusted provider contract:** anchor and revocation-signer authorization come
  only from a local provider injected by the caller, called with
  `{owner_id, collection_id, now}` and required to return exactly
  `{anchors, authorized_revokers}` arrays of full 64-hex SHA-256 key fingerprints.
  Missing, throwing, extra-field or malformed provider output fails closed
  (`SIGNED_REVOCATION_TRUST_PROVIDER_REQUIRED` / `_FAILED`). Nothing in the
  declaration or sync bundle can mark a signer anchored, authorized or trusted; the
  pure verifier still requires a distinct, anchored, authorized, currently-unrevoked
  signer and rejects self-revocation as non-authoritative.
- **Canonical local state:** the importer reads local keys, revocations, thresholds,
  receipts, versions, facts, purges and attestations, runs
  `verifyCollectionChain` and refuses `tampered` local state
  (`SIGNED_REVOCATION_LOCAL_CHAIN_INVALID`) or state changed during verification
  (`SIGNED_REVOCATION_STATE_CHANGED`). The trusted chain prefix is built only from
  the local attested receipt/purge chain; a declared cutoff missing or conflicting
  on that prefix remains `unreconciled`/`conflict`.
- **Decision separated from persistence:**
  `evaluateSignedRevocationImport(db, principal, declaration, options)` never
  writes and reports `decision_only: true`, `verified`, `would_update`, the verifier
  result and effective cutoff. `applySignedRevocationImport(...)` persists only when
  the declaration is authoritative, reconciled and safely representable.
  **R4 preparation/verification first:** authorization, declaration cloning, clock,
  one coherent synchronous read of the verifier-relevant rows, chain verification,
  trust-provider sampling, the pure WebCrypto verifier and declaration digest all run
  before any import write transaction. The trust provider is resampled once more
  before persistence and the current grant/principal is recaptured outside the lock;
  normalized trust and authorization views are compared fail closed. No caller
  object is frozen; no third-party getter, provider callback, WebCrypto call or
  `await` executes inside the import transaction.
  **R4 same-handle synchronous critical section:** the final phase runs on the
  caller's existing authorized native SQLite handle (file and `:memory:` alike;
  nothing is reopened by path) as one synchronous block. If the caller's handle
  already has a transaction open, both entry points fail closed with
  `SIGNED_REVOCATION_TRANSACTION_ACTIVE` before touching it; every await is followed
  by a transaction check before the next read, prepare or batch, and the import
  never nests a transaction nor rolls back the caller's transaction. Its own
  `BEGIN IMMEDIATE` checks a SQLite state fence (`PRAGMA main.data_version`,
  `total_changes()` and `PRAGMA main.schema_version`) captured before preparation
  and fails closed with `SIGNED_REVOCATION_STATE_CHANGED` on any mismatch (other
  connection commits, same-handle DML, schema changes), including when another WAL
  reader still holds an older snapshot. On a matching fence it revalidates the plain
  internal grant/trust/declaration/clock/effective values, applies the conditional
  monotonic update, creates the audit table if needed, inserts the audit row and
  commits; any mismatch or write error rolls back only its own transaction
  (`SIGNED_REVOCATION_STATE_CHANGED` for counter checks, the original SQLite error
  otherwise). The fence avoids re-reading or serializing the full history under the
  write lock: the lock covers only constant-size fence reads, the `UPDATE`, audit
  DDL/`INSERT` and `COMMIT`. The preparation read itself is one short synchronous
  read transaction outside the write lock; provider awaits keep other writers free.
- **Native persistence when safely representable:** no new local table is added.
  Persistence applies only when the revoked key is already locally sequence-revoked
  **and** has a native threshold for this exact collection. A stricter declaration
  (`cutoff_seq` lower than the local threshold) updates only the matching
  `(owner_id, key_id, collection_id)` row with `cutoff_seq > ?`; key rows, revocation
  markers, other keys and other collections are untouched. Because the update uses
  the existing native threshold table, enforcement is automatically inherited by
  chain and point verification, signing, sync/replay and verifiable export/restore.
  Replaying the same declaration after the update is idempotent with no write; a
  1-row modification is required (`SIGNED_REVOCATION_STATE_CHANGED` otherwise).
- **Explicit refusals for unrepresentable states (no write):**
  - already revoked `legacy_time` (would need to preserve both time and sequence
    without silently converting; refused as
    `SIGNED_REVOCATION_LEGACY_TIME_UNREPRESENTABLE`);
  - not locally revoked at all, or a key without a local sequence threshold for the
    collection (including a sequence-revoked key missing that collection's threshold,
    which the verifier rejects as `SIGNED_REVOCATION_TRUSTED_STATE_INVALID`);
    refused as `SIGNED_REVOCATION_PER_COLLECTION_UNREPRESENTABLE`;
  - self-revocation (`restriction_only`) is refused as
    `SIGNED_REVOCATION_SELF_NOT_PERSISTABLE`, never promoted to authoritative state;
  - `conflict`, `unreconciled` and all verifier rejections write nothing and keep
    `effective: null` for rejected/conflict/unreconciled results.

### Limits and gaps of G2

- **Same native handle, synchronous critical section (no path reopen).** R4 never
  opens a second SQLite connection by path: the same native handle already
  authorized for a file or `:memory:` database is used, avoiding path
  substitution/creation, read-only handle mismatches and different PRAGMAs. The
  import does not hold a write lock across provider or verification awaits, so
  other connections (and operations on the same handle during those awaits) can
  write; the fence then rejects the import fail closed. During the final
  synchronous section the JavaScript thread cannot interleave other operations on
  that handle; other connections see normal SQLite locking for the brief
  fence/UPDATE/audit transaction, and WAL readers continue to see committed
  snapshots. A caller transaction already active at entry or started during an
  await is detected and left untouched (no savepoint, no nested `BEGIN`, no
  caller `ROLLBACK`). If the handle is read-only or lacks the native SQLite
  surface (`raw.prepare/exec/isTransaction`), the import fails closed.
- **Fence scope and limits.** The SQLite fence detects committed DML/DDL from
  other connections via `main.data_version`, same-handle row changes via
  `total_changes()` and schema changes via `schema_version`; it is checked inside
  `BEGIN IMMEDIATE` with no lingering read snapshot, so an old WAL reader on
  another connection does not bypass it. It is not tamper-proof against direct
  file edits, `PRAGMA writable_schema` abuse or a same-OS-user process that
  controls the database/keystore (the existing local threat model); on a backend
  without these SQLite counters the exact full-snapshot comparison under lock
  would have to be restored at its larger lock cost. A failed import rolls back
  only its own transaction and releases its lock. This contract does not add a
  CLI or a server endpoint.
- **External trust sampling window.** Anchor/authorization trust is sampled by the
  injected provider twice outside any import transaction (preparation and
  resampling) and compared as a normalized plain value before the synchronous
  commit. Because no third-party callback is allowed under the SQLite lock, a
  concurrent change to an external trust store after the final provider sample
  returns and before the commit cannot be observed by this module; a provider
  that needs a stronger guarantee must expose a versioned/synchronous snapshot or
  integrate outside this offline call. Caller principal/grant is recaptured after
  all awaits and only its plain view is compared under the lock; getters run
  outside the lock and a getter that opens a transaction or writes is rejected
  fail closed.
- A declaration cannot create a new native revocation for a previously unrevoked or
  `legacy_time` key, nor extend a revocation to another collection: those operations
  are explicitly refused rather than half-represented. A future owner-authorized
  upgrade path (with both legacy time and sequence constraints enforced everywhere)
  is still required to cover those states.
- Anchors/authorization are only as trustworthy as the injected local provider; this
  module does not read or modify the anchor store, CLI, runtime, backup format or
  Worker. It also does not add a `revocations[]` field to sync or recovery archives,
  so carrying the declaration to another replica remains an explicit offline
  operation.
- The trusted clock (`now`) and provider are supplied by the local caller. A node
  that never receives the declaration continues to accept the key; there is no
  automatic branch merge or network revocation.

## Remaining decisions for broader integration

1. **Wire format vs design sketch:** single `collection_id` + `cutoff_seq` +
   `cutoff_hash` per declaration and the additional `signer_key_fingerprint` and
   `alg` fields (needed for full signer binding and domain separation); a node
   revoking across multiple collections emits and verifies one declaration per
   collection, never a combined `thresholds[]` array.
2. **Native representability expansion:** if G2 should persist declarations for
   locally unrevoked or `legacy_time` keys, design an additive representation that
   preserves both time and sequence constraints and is enforced by chain/point
   verification, signing, sync/replay and export/restore.
3. **Transport/Worker behavior:** `revocations[]` fields in sync/verifiable export
   and Worker store-and-forward-without-trust semantics; not implemented here.
4. **Cross-device key availability and unknown revoked keys:** the verifier requires
   the revoked key record in trusted local state; any path that imports public keys
   before adopting a declaration must keep unknown signer/revocation keys fail-closed.
5. **Revocation distribution limits:** a node that never receives the declaration
   continues to accept the key; there is no automatic branch merge, no network
   revocation, no recovery-key flow and no hardware/Touch ID involvement.

## Tests

`test/memory/signed-revocation.test.mjs` uses only fictional generated keys and
data to cover the contract/domain/payload bindings, malformed declarations and
trusted states, authorized anchored current signer acceptance, unauthorized/
unanchored/revoked signer refusal (including no retroactive acceptance), owner/
collection/key/fingerprint mismatches, single-collection no-leak behavior,
self-revocation restriction-only, local sequence minimum/stricter/equal/
idempotent/conflict cases, legacy_time preservation with both constraints,
cutoff verified/unverifiable/conflicting on the trusted prefix, genesis cutoff,
pure/no-mutation and Worker-safe source constraints.

`test/memory/signed-revocation-import.test.mjs` exercises two fictional SQLite file
replicas plus a divergent replica and deterministic multi-connection cases: a
provider suspended on its second sample while another connection commits freely
(writer not blocked and import rejected by the fence), a WAL reader with an older
snapshot not bypassing the fence, a native trigger write error rolling back only
the import transaction with caller handle left transaction-free, exact replay with
one audit row and no writes, caller transactions started during either provider
await and refused without nesting/rollback, a caller write committed on the same
handle during an await rejected via the fence, mutable principal/grant rejection,
getter/provider checks that never run under the lock, no freezing of caller
objects, memory fallback with an active caller transaction refused, explicit
offline JSON declaration transport, read-only evaluation, native threshold
tightening with audit rollback, reopening the target database, sync rejection of a
backdated signature by the revoked key, reduced/read-only grants, unrelated third
collection and key rows/revocation markers untouched, self-revocation refusal, and
fail-closed handling of unrepresentable states, malformed providers, missing
thresholds, conflicts and unreconciled cutoffs. No real data, network, Worker route
or hardware was exercised; evidence is native SQLite under Node 22.22.2 with
fictional fixtures.
## Local import provenance audit

When an offline signed revocation import actually tightens a representable local
sequence threshold, the local SQLite import transaction also records an additive
`memory_signed_revocation_import_audit` row. It contains the SHA-256 digest of
the verified declaration's canonical signed input, owner/collection and key
references, the applied cutoff and local application time. It does not store the
declaration payload, signature or private material. Preview, rejection, replay
and failed imports do not leave audit rows; an audit-write failure rolls back
the threshold update. The table is created lazily by the effective import.

This is local bookkeeping only. It is not signed, externally witnessed or
independent evidence that the declaration was valid or applied; an actor able to
modify the local database can alter or remove it. Verification and trust
decisions continue to come from the signed declaration and configured local
trust provider, not this audit table.
