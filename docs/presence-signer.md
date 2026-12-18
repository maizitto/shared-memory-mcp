# Presence signer JS bridge (opt-in internal flow)

This document covers the 0.9.2 lot F JS side of the presence-signer protocol
`shared-memory-presence-signer-v1` and its opt-in integration with the local
single-proposal approval flow. It is **not** a CLI feature, a web feature, a
hardware activation or a provisioning flow.

## What is integrated and what is not

Implemented now:

- `local/presence-signer.mjs` provides the JSON-lines protocol bridge for a helper
  **injected programmatically by a trusted caller** (`command`/`args` or a custom
  bridge object with `authorize`/`sign`). The helper process receives a minimal
  allowlisted environment; it never receives passphrases, sync tokens or other
  secret environment variables. Helper stderr is discarded and never logged.
- The bridge enforces one process per approval, one authorization and at most one
  signature per process, `authorize(P,D)` before any approval/commit and
  `sign(R,E)` after commit on the same process. It validates frame/proposal/R/E
  limits, response format/fields, digest prefix, authorization expiry and full key
  fingerprint, `signature_digest`, canonical P1363 base64url signature shape, and
  the signature over the signed digest against the expected public key.
- Separate budgets: 120 s for presence/authorization (including helper startup)
  and 15 s for signing, measured from the return of `approveAndWrite` (including
  receipt/envelope preparation). The presence timer stops when its response is
  accepted. Both budgets use elapsed monotonic time, separate from the helper's
  epoch-millisecond authorization expiry. `AbortSignal`, `cancel()` and
  idempotent `dispose()` stop in-flight protocol work and clean up the process;
  late output cannot revive the authorization or resolve a cancelled request.
- `approve(db, proposal, principal, { presence })` in the local review flow and
  `local/presence-signer.mjs` `approveWithPresence` support **one unedited pending
  proposal**:
  - `P = JSON.stringify({ owner_id, ...normalizedCommand })` is reconstructed from
     the stored proposal row and re-hashed; `D` must equal the stored digest.
     The bridge refuses unpaired UTF-16 surrogates, including those JSON
     serialization escaped, before starting the helper (`PRESENCE_PAYLOAD_NOT_WELL_FORMED`).
     It does not repair or rewrite stored proposals or history.
  - The helper `authorize(P,D)` runs before `approveAndWrite`; cancellation or any
    failure before that commit leaves the proposal pending with no approval,
     receipt, version, attestation or signing-failure trace. After re-reading the
     registered key and proposal, the bridge checks cancellation and requires
     strictly more than the signing budget plus a 1 s commit margin of remaining
     authorization immediately before calling `approveAndWrite`. Insufficient
     time is refused as `AUTH_EXPIRED`; no presence request is repeated.
  - After the commit, the original receipt/version/approval consistency is checked,
    the expected public key must match the registered owner key and not be revoked,
    the receipt input `R` and canonical envelope payload `E` are built for the next
    chain position, and the same helper process is asked to `sign(R,E)` exactly
    once. The returned signature must verify with the expected public key and
    envelope before the receipt attestation is attached.
  - Revocation, chain-tip changes, receipt changes or concurrent attestations after
    commit fail closed: no automatic retry, no second signature, a local receipt
    signing-failure trace entry (`memory_local_signing_failures`, reason code only),
    and an error marked `saved.unsigned = true` describing the committed unsigned
    receipt. The proposal is consumed and the receipt remains committed; it is not
     made pending again. The preflight margin reduces expected timeouts; it does
     not make SQLite and the signing helper atomic. Commit overruns, cancellation
     or failures after approval starts cannot roll back a completed write.
  - The injected flow never resolves or falls back to `resolveSigner`, `keysDir`,
    `--unsigned`, a local passphrase or any generic signer. Combining `presence`
    with `signer`, `session`, `passphrase` or `unsigned` is refused explicitly
    (`PRESENCE_BYPASS_NOT_ALLOWED` / `PRESENCE_UNSIGNED_NOT_ALLOWED`). A supplied
    `keysDir` is ignored when presence mode is selected.
  - Studio's internal single-proposal actions `inboxApprove`, `saveFactDirect` and
    `deleteFactDirect` accept the same injected options object; `setFactDirect`
    supports a single direct approval after its internal proposal is created.
    No server route or form field exposes these options.
- Unsupported flows are refused explicitly with `PRESENCE_FLOW_UNSUPPORTED` before
  mutation and without fallback: batch approvals (`approveShown`,
  `inboxApproveAll`), edited approvals (`reviseAndApprove`, `inboxEdit`), and purge
  (`purgeFactDirect`). Purge remains outside the presence protocol.

Deliberately **not** implemented / not activated:

- No CLI provisioning command, no keystore descriptor provider, no command or
  executable selection through MCP, HTTP forms, Studio, environment variables or
  project configuration. The helper and its expected public key must be injected
  by trusted local JS code. Enabling a real hardware helper and provisioning its
  key requires the E2 recovery-path decision and E8 packaging/signing work; until
  then there is no real hardware activation.
- No connection to the macOS Swift helper from this lot: `scripts/macos/app/` and
  `scripts/macos/tests/` are untouched here and are not wired to the CLI/UI.
- No presence UI in Studio/`review --web`, no `Sign now` presence mode, no purge
  presence flow and no batch presence mode.
- No independent security audit, real Touch ID/Secure Enclave test or app signing
  test in this lot. The JS tests use a fake helper script with fictional data.

## Protocol and limits (`shared-memory-presence-signer-v1`)

Frames are UTF-8 JSON lines. Requests:

```json
{"format":"shared-memory-presence-signer-v1","op":"authorize","proposal_payload":"<P>","proposal_digest":"<D>"}
{"format":"shared-memory-presence-signer-v1","op":"sign","authorization_id":"<32 hex>","receipt_input":"<R>","envelope":"<E>"}
```

Responses:

```json
{"format":"shared-memory-presence-signer-v1","ok":true,"authorization_id":"<32 hex>","digest_prefix":"<12 hex>","expires_at_ms":123,"key_fingerprint":"<64 lowercase hex>"}
{"format":"shared-memory-presence-signer-v1","ok":true,"signature":"<86 b64url P1363>","signature_digest":"<64 hex>"}
{"format":"shared-memory-presence-signer-v1","ok":false,"code":"<protocol error code>"}
```

Limits and validation:

- Response line/frame ≤ 256 KiB; `P` ≤ 64 KiB; `R` and `E` ≤ 4 KiB (UTF-8 bytes).
  Missing/extra response fields, malformed JSON, wrong format, invalid authorization
  ids/digests/signatures and unsolicited output fail closed and kill the helper.
  A pending response may span multiple stdout chunks. Bytes after its newline in
  the same chunk, or any byte received while no request is pending, are a protocol
  error, even without a newline. A provisional authorization is checked again
  immediately before approval: extra output observed by then prevents the write.
  The stream cannot predict bytes the helper has not delivered; output detected
  after approval starts cannot roll back a write.
- Protocol error codes allowed from the helper: `INVALID_REQUEST`,
  `INPUT_TOO_LARGE`, `DIGEST_MISMATCH`, `RECEIPT_MISMATCH`,
  `CHAIN_HASH_MISMATCH`, `ENVELOPE_MISMATCH`, `AUTH_EXPIRED`, `AUTH_REUSED`,
  `USER_CANCELLED`, `PRESENCE_UNAVAILABLE`, `SIGNING_FAILED`. Unknown codes become
  `PRESENCE_SIGNER_PROTOCOL_INVALID`; bridge-local failures use
  `PRESENCE_SIGNER_TIMEOUT`, `PRESENCE_SIGNER_CANCELLED`,
  `PRESENCE_SIGNER_UNAVAILABLE`, `PRESENCE_SIGNER_FAILED`,
  `PRESENCE_SIGNER_FRAME_TOO_LARGE`, `PRESENCE_SIGNER_SIGNATURE_INVALID`,
  `PRESENCE_SIGNER_DIGEST_MISMATCH` or `PRESENCE_SIGNER_CONFLICT`.
- Expected key binding: the high-level flow requires `expectedKey = { key_id,
  public_jwk }` (optional `owner_id` and `fingerprint`, which must match). The
  public JWK must be a canonical EC P-256 public key with no private/extra fields,
  its `key_id` must match its thumbprint id, and it must exactly match the
  registered `memory_attestation_keys` row for the owner and not be revoked.
   The helper reports only the fingerprint of the actual public key selected to
   sign, not an echo of caller input: lowercase SHA-256 hex of the UTF-8 bytes of
   `JSON.stringify({crv:"P-256",kty:"EC",x,y})` in that field order
   (`publicKeyFingerprint`). The authorization uses the same key and context
   until signing. The bridge requires both `key_fingerprint` and `expires_at_ms`
   (a safe integer epoch timestamp for the single-use authorization). No legacy
   response without these fields is accepted. A different well-formed fingerprint
   yields `PRESENCE_KEY_MISMATCH` before approval. The fingerprint is a trusted
   helper declaration, **not** hardware attestation or proof of key possession;
   the signature is still verified after commit.
- Owner binding: `P` includes the principal owner_id reconstructed by the flow;
  the registered key row and receipt must belong to the same owner/collection.
- Signing phase checks after commit: receipt digest/operation/version/actor/times
  must match the approved proposal and committed version row; the new attestation
  sequence/prev hash are read at signing time; key registration/revocation/sequence
  threshold and timestamp (`signed_at_ms >= committed_at_ms`, `>= key.created_at_ms`)
  are checked before signing and again before attaching. Signature verification uses
  the expected public key over the canonical envelope and digest, and the attachment
  path re-verifies the signature with the database public key.
- Concurrency: the stored proposal snapshot is compared again after the authorize
  await before commit (`PRESENCE_PROPOSAL_CHANGED`); after commit, if the chain tip
   or receipt changes before attachment, the stale signature is refused as
   `PRESENCE_SIGNER_CONFLICT`. Two approvals may both commit, but if their
   signatures target the same chain position, only one attaches; the other
   receipt can remain unsigned. The bridge never asks for a second signature or
   reuses the first on a new envelope.
- Process lifecycle: one helper process per approval; helper killed on timeout,
  cancellation, protocol error, signing failure or disposal; stdin closed and
  process cleaned up after the one signature. The minimal environment allowlist is
  `PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`/`TEMP`/`TMP`, locale variables,
  `SSH_AUTH_SOCK` and platform command-shell basics; no passphrase, sync token or
  other caller environment is forwarded.

## Programmatic API summary

```js
import { createPresenceSigner, approveWithPresence } from './local/presence-signer.mjs';

const presence = {
  command: '/trusted/helper',            // injected by trusted local code only
  args: ['--serve', ...],
  expectedKey: { key_id, public_jwk },   // also accepted as options.expectedKey
  presenceTimeoutMs: 120000,             // includes helper startup
  signTimeoutMs: 15000,                  // starts at commit return
  // optional: signal (AbortSignal), env source (filtered allowlist)
};
await approveWithPresence(db, pendingProposal, ownerPrincipal, { presence });
// or equivalently: await approve(db, pendingProposal, ownerPrincipal, { presence });
```

Low-level `createPresenceSigner(...)` requires `expectedPublicJwk` and exposes
`authorize(P,D)`, `sign(authId,R,E)`, `cancel()`, `dispose()`, `pid` and `state`.
Standalone calls start the signing budget when `sign()` is invoked. Phase
budgets are independently configurable from 1 to 600,000 ms; the former combined
`timeoutMs` is not accepted. An already-constructed trusted bridge object
(`authorize`/`sign`) can be passed as `options.presence` with `options.expectedKey`;
it must return the same authorization and signature fields (without the JSON-line
wrapper). The approval flow checks both results and disposes the bridge after
the one approval.

## Tests and evidence

`test/memory/presence-signer.test.mjs` uses a temporary fake helper script and
fictional keys/data to cover: minimal helper environment without secrets, positive
authorize/sign with cryptographic verification, input/frame/malformed/tampered
responses, `USER_CANCELLED`/helper errors, independent deadlines, abort/cancel/
dispose process cleanup, wrong/missing/malformed key and expiry fields, unpaired
surrogates before spawn, unchanged ledger and proposal before commit, post-commit
failure trace and unsigned committed receipt, one-signature/no-auto-retry,
expected-key/owner binding, revocation before commit and while signing,
proposal digest tampering, and explicit refusal of batch/edit/purge. Controlled
protocol barriers and injected clocks cover late responses, extra bytes delivered
in the same or a later stdout chunk (including partial frames), expiry after DB
re-validation, and two concurrent presence approvals contending for the same
chain position. Evidence: native SQLite, local Node child processes and simulated
protocol helpers with fictional data. The coordinated Swift integration probe,
Touch ID/Secure Enclave behavior, and packaging/provisioning are separate checks;
this lot does not establish any of them or an independent security audit.
