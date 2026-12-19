# Trust signals: evidence bundle, `contested` and local signing policy (0.9.1, unreleased)

**Status: 0.9.1 is unreleased.** This document describes the working-tree changes collected
for 0.9.1: an **evidence bundle** on facts read through MCP, the **`contested`** state for
explicit conflicts between approved facts, owner-bound sequence revocation, and the local
signing/visibility policy (D5(a), D6, R5, A2–A4, A7). Beyond the shared migration 0005
(`memory_attestation_key_revocations` and `memory_attestation_revocation_thresholds`), it adds
only one local-only SQLite trace table, `memory_local_signing_failures`, initialized by the
local database layer (`local/db.mjs`); that table is never used by the Worker and is never
synchronized. It adds no runtime dependency and no model call. It does not change approval
digests, version checks, grants, expiry, purge or sync. R9 separates historical signature
verification from current key trust: a pre-revocation `legacy_time` signature can remain
historically verified but is not currently trusted and is withheld by strict reads.

Related reading: [architecture](architecture.md), [0.9 evolution guide](evolution-0.9.md),
[living memory](living-memory.md) and [README](../README.md).

## What is projected

`src/memory/trust.mjs` is a pure, Worker-safe module. Every MCP surface that returns current
fact text uses it:

- tools: `get_fact`, `list_facts`, `search_facts`, `get_memory_changes`, and the `fact` of
  `put_fact`;
- MCP resources: `memory://<collection>` (Markdown status lines) and `memory://<collection>/<id>`
  (JSON bundle);
- MCP prompts: `memory-context` (for contested facts the JSON data includes `status` and
  `trust`; uncontested facts keep the legacy shape and token-budget behavior);
- `context` built from the same compiler, including the local CLI `context` command.

Read facts now carry `status` and a deterministic `trust` object:

```json
{
  "id": "aurora.deploy",
  "version": 2,
  "status": "current",
  "trust": {
    "status": "current",
    "version": 2,
    "provenance": {
      "collection": "shared",
      "fact_id": "aurora.deploy",
      "version": 2,
      "source": "owner conversation",
      "actor": "connection:claude-code",
      "recorded_at_utc": "2026-12-18T10:00:00.000Z"
    },
    "validity": {
      "valid_from": "2026-12-18T00:00:00.000Z",
      "expires_at": null,
      "state": "valid"
    },
    "signature": { "status": "unsigned", "reason": "UNSIGNED_RECEIPT" },
    "evidence": {
      "status": "not_checked",
      "reason": "NO_EVIDENCE",
      "declared_links": 0,
      "declared_witnesses": 0,
      "checked_links": 0,
      "checked_witnesses": 0,
      "unchecked": 0,
      "drifted": false
    },
    "conflict": { "explicit": false, "contested": false, "relations": [] },
    "trusted": false
  }
}
```

### Status

- `current`: eligible approved current version with no explicit conflict.
- `contested`: an explicit approved conflict link connects it to another eligible fact.
- `historical`: an explicit historical version read (`get_fact` with `version`) or a bitemporal
  `as_of` read. Conflict detection for `as_of` uses the facts valid and recorded at the
  requested snapshot, never the current heads.
- Lifecycle status and signature/evidence state are separate: an unsigned `current` fact is not
  silently presented as verified.

### Signature: verified, not_checked or unsigned

`trust.signature.status` is always one of:

- `verified`: a real verification was run on this read and passed. Locally this happens only in
  `advisory` or `strict` attestation modes (or when the caller supplies a completed verification
  result); the key id, full public-key SHA-256 fingerprint (`key_fingerprint`), sequence and
  chain hash are included.
- `not_checked`: a signed receipt exists, but this read did not verify the signature (for
  example explicit local `off` mode or a cloud read). The key id, full fingerprint (when the
  key row is available), sequence and chain hash are reported, never `verified`.
- `unsigned`: no signed receipt attests this fact version (legacy or unsigned history).
- `tampered` / `purged`: only when a verification actually reported that state; `trusted` is
  false and `strict` still refuses the record with `TAMPERED_RECORD` as before.

`trust.trusted` is true only when the signature status is `verified`, the key remains eligible
for current trust, `evidence.status` is
`checked` with no drift, and there is no explicit conflict. It is never true for
`not_checked`, `unsigned`, `tampered`, `contested`, unchecked evidence or drifted evidence.
If a read's served fact no longer matches the fresh canonical snapshot (a concurrent change
or delete), the bundle marks evidence `not_checked` with `CANONICAL_VERSION_MISMATCH` and keeps
`trusted` false instead of projecting trust from a stale snapshot.

For `legacy_time` revocation, the signed timestamp is historical verification evidence only.
A verified pre-revocation receipt reports `current_key_trusted: false` and
`key_trust_reason: "LEGACY_TIME_REVOKED"`; it cannot produce `trusted` or
`trusted_anchored`, even with a matching pin. Advisory reads can show the record and reason;
strict operational reads withhold it. Sequence revocation continues to use only an independently
recorded cutoff sequence/hash. No cutoff is inferred from local time, and no migration or
persistent-format change is made.

**`anchored` is explicit and false without external proof (D4b(c)).** Both `trust.anchored` and
`trust.signature.anchored` are always present and are `false` in this batch because no
independent out-of-database key anchor is configured. A `verified` signature means the
signature matched against a key registered in the same database; `trusted: true` describes
signature/evidence conditions only and is **not** a claim about owner identity or an external
trust anchor. Do not present it externally as "verified by the owner".

### Local read mode: advisory by default with configured keys

In local mode, MCP reads default to `advisory` when the database has **at least one registered
attestation key (even if revoked) or at least one receipt/purge attestation** (including orphan
attestations whose key row is absent), unless a mode is explicitly requested (D4a(b)).
Revoking the last key therefore keeps `advisory`, and a storage error while deciding the
default does not downgrade it to `off` (the conservative default stays active). This is a
default, not a hidden downgrade:

- explicit `--attestation off` or `SHARED_MEMORY_ATTESTATION=off` keeps the legacy `off` mode;
- explicit `--attestation strict`, `--strict` (serve), or the strict env value remain strict
  and are never downgraded to advisory;
- `advisory` labels `unsigned` and `tampered` records in `attestation`/`trust` and does not
  hide `unsigned` facts. `strict` still blocks them with `TAMPERED_RECORD`.
- A cloud read without verification remains `not_checked`/`unsigned`, never `verified`.
- In `serve`, the effective mode is announced on **stderr** at startup
  (`attestation mode: advisory (default)` or the explicit source). An explicit `off` from
  `--attestation off` or `SHARED_MEMORY_ATTESTATION=off` on a database that has keys or
  attestations also prints `attestation verification disabled by --attestation` or
  `attestation verification disabled by SHARED_MEMORY_ATTESTATION` on stderr, never on the
  MCP stdout channel (A3). `--strict` for `serve` still takes precedence over `--attestation`
  and the environment.
- `shared-memory doctor` and Studio Health show the effective verification mode and one
  aggregate count of unsigned receipts/purges per collection, split into three categories
  (A7/B4/D10): **observed signing failure** (durable local trace
  `memory_local_signing_failures`, containing only owner/collection/kind/reference/reason/time),
  **intentional** (`--unsigned`, already recorded in approval/purge metadata) and
  **legacy/unknown** (including a crash before the trace could be written). Counts survive
  reopening the file and are not warnings per fact. Purges preserve their failure trace and
  purge record. The doctor count does not claim signatures were re-verified; `verify` and
  strict reads perform cryptographic verification.
- **A2 (restart requirement):** `serve` computes the mode once at startup. A key created with
  `keys init` while `serve` is already running takes effect after the MCP client restarts;
  `keys init` prints that note on stderr. Studio (which creates a context per request) and
  `doctor` recalculate the default on each request.

### Owner approvals and the local security boundary (D5, D6, R5)

**Normative boundary:** Against an assistant that uses only MCP, approval is a real boundary:
there is no MCP tool to approve. Against a program that runs as your same operating-system
user and has shell access, local mode **is not a boundary**: that program can read and write
the database and the key files. What Shared Memory guarantees in that case is **making
tampering visible**. Facts approved without your signature appear as `unsigned`. Facts signed
with a key other than yours show a different fingerprint. An approval cannot be signed in your
name without your key's secret. The terminal check (`isTTY`) prevents accidental mistakes and
is not a protection.

- **D5(a) mandatory signing:** When a local signing key is configured (a key file or external
  signer descriptor in `keysDir`, not public peer keys registered only in the database),
  `review`, `set`, `review --web`, Studio Library/Inbox/delete/purge and CLI `purge` **refuse**
  to save or erase without a usable signature. A locked, missing, unknown, revoked or failed
  key fails **before** any mutation. The only exception is the explicit CLI flag `--unsigned`
  for **terminal** `review`, `set` and `purge`; `review --web --unsigned` (and any other
  `--web` or non-terminal combination) exits 2 before opening the database or web server, the
  web review API has no unsigned option even if a caller passes one, and MCP/Studio never
  accept it. The record is saved unsigned and the omission is visible in the existing
  approval/purge metadata (`approved_by` or `purged_by` ends in `:unsigned`; direct CLI `set`
  also records `owner-cli:unsigned` as the proposer/actor), without changing signed receipt
  formats.
- **D6 environment passphrase:** `SHARED_MEMORY_KEY_PASSPHRASE` is deprecated. The CLI captures
  it once at startup and **deletes it from `process.env` before any child process is spawned**,
  even when the value will be ignored (no `--allow-env-passphrase`). It is ignored with a
  stderr warning naming only the variable, or accepted with a deprecation warning when
  `--allow-env-passphrase` is explicit. The value is never printed, persisted, or forwarded:
  the external signer gets a minimal allowlist, the browser launched by `openInBrowser` gets a
  minimal compatible allowlist (`PATH`, `HOME`, locale, display variables — never memory
  secrets), and the external editor keeps the user's environment minus the passphrase and
  sync token.
- **D9 session unlock and read-only-safe web:** at startup of terminal `ui` and
  `review --web`, an encrypted local key is unlocked with the hidden terminal prompt
  (`Key passphrase`). Only the signer object stays in process memory for the session; the
  passphrase never enters the browser, HTTP, argv, logs or the database. A cancelled or empty
  prompt, a wrong passphrase or a no-TTY launch (including the native macOS Studio helper)
  still opens the UI for **safe reading** with a persistent "Read-only session" notice; every
  mutation fails closed before changing anything and never falls back to unsigned. Each
  mutation re-checks the session signer against the database, so revoking the key mid-session
  blocks further writes. The CLI still requires an interactive terminal for `ui` and `review
  --web`; only the native helper's read-only mode runs without a TTY.
- **Session signer timeout and explicit block (0.9.2 lot C):** for unlocked **file-backed**
  signers in `ui` and `review --web`, the session expires after 10 minutes without an actual
  successful signature (default; configurable 1–60 minutes with `--session-idle-minutes`) and
  has a fixed 60-minute absolute limit from unlock. GET requests and polling never refresh the
  signer session; only a successful signature updates the inactivity timestamp. Studio and
  `review --web` expose a CSRF-protected `Block signing` action (`POST /lock`, with the same
  Origin/CSRF checks as every mutation); server close and `SIGINT` dispose the in-memory signer
  reference. On lock or expiry the session becomes read-only immediately, the existing
  "Read-only session" notice names `SESSION_LOCKED`/`SESSION_EXPIRED`, every write
  (including reject/import/reindex and ordinary saves) is refused before mutation, and no
  browser unlock or automatic reopen exists — even when the key file is unencrypted. A new
  unlock requires restarting the process from a terminal. External/hardware signers are not
  passphrase-unlocked sessions and never get this timer; each signature keeps its own presence
  requirement. The separate 15-minute HTTP server idle timer and the in-process signer session
  are different limits: reads can keep the server alive without extending the signer session,
  and a timeout or block locks the signer while the server/process can stay alive. In the
  native macOS helper, stopping the Studio server disposes the session; restarting the helper
  process is required for a new session (an encrypted key still has no TTY there). Disposal
  releases references and clears the timer, but JavaScript/runtime memory (strings, GC copies,
  swap, core dumps) is not guaranteed to be zeroized.
- **R5 active-key revocation:** Revoking the active key selects the next registered local key
  when one exists; if the active descriptor still points at a revoked key, the next usable
  registered local key is selected. When no usable local key remains, the approval fails with
  `KEY_REVOKED`/`KEY_MISSING` instead of silently saving unsigned. In an open Studio/web
  session the in-memory signer is validated on every mutation, so a revocation also fails
  closed mid-session.
- **B4/D10 post-commit failures without automatic retry:** Preflight catches expected signer
  errors before writing. If signing fails after commit (`set`, `review`, `review --web`,
  Studio or `purge`), the message says the change was saved unsigned and is **not a pending
  proposal**; CLI exits non-zero, Studio returns `SIGNING_FAILED_AFTER_COMMIT` with the saved
  record named, and web review reports the saved unsigned message. There is no auto-sign, no
  batch signing and no signing of stale proposal objects: the old in-memory retry path was
  removed. A dedicated **Sign now** flow with re-approval semantics (content, provenance and
  digest shown one item at a time, explicit confirmation, never in bulk) is now implemented
  as the explicit local `sign-now` command (0.9.2 lot D) described below. Re-running
  CLI/Studio purge after a fresh confirmation still signs the existing purge event, so purge
  is the only preserved explicit retry. Observed failures are recorded in the minimal local
  trace described under A7, preserved across purge and reopening; a crash between commit and
  trace write remains in the legacy/unknown/crash category, and there is no background repair.
- **D10 / AC-S1 Sign now (0.9.2 lot D, CLI only):** `shared-memory sign-now` attests exactly
  **one** existing committed receipt that has no attestation yet and still has its original
  consumed proposal. It is interactive terminal only (`stdin`/`stdout` TTY) and accepts only
  a local file-backed key; encrypted keys are unlocked with the hidden no-echo TTY prompt.
  There is no `--unsigned`, no `--allow-env-passphrase`/environment-passphrase fallback, no
  external/hardware signer fallback (refused as `SIGN_NOW_FILE_KEY_REQUIRED`), no missing-key
  fallback (`SIGN_NOW_LOCAL_KEY_REQUIRED`), no automatic signing, no batch mode, and no MCP
  or web surface. The selector accepts one receipt (`<request-id>`, `--request-id`,
  `--proposal`, `--fact <id> --version <n>`); multiple matches are refused as ambiguous.
  Before showing anything it reconstructs and checks the receipt, consumed proposal,
  consumed approval, version row, canonical normalized command payload, recomputed
  owner-bound digest and the fact head; invalid timestamps or mismatched fields fail closed.
  Purges (`SIGN_NOW_PURGED`), delete receipts whose previous version content/links/witnesses
  cannot be reconstructed (`SIGN_NOW_DELETE_UNRECONSTRUCTIBLE`), incoherent rows
  (`SIGN_NOW_INCOHERENT`), revoked keys (`KEY_REVOKED`/`KEY_UNKNOWN`), invalid timestamps
  (`SIGN_NOW_TIMESTAMP_INVALID`) and post-await snapshot races (`SIGN_NOW_RACE`) are refused
  before signing. It shows the complete sanitized content, source, links, witnesses,
  owner/collection/version, proposal/approval/receipt provenance, full digest, and the
  semantics that this is an attestation today (not a new approval or new version/receipt).
  Confirmation must be the full 64-hex digest (`SIGN_NOW_CONFIRMATION_MISMATCH` otherwise).
  The final step runs in one local SQLite write transaction, rebuilds and compares the
  complete plan snapshot after every await, re-checks key registration/revocation/sequence
  thresholds and timestamps, inserts only the receipt attestation, verifies it, and commits
  only if the receipt is unchanged. Replays/concurrent losers return
  `already_attested` without adding another signature; an existing invalid attestation fails
  as `SIGN_NOW_ALREADY_ATTESTED_INVALID` and is never replaced.
  **Chain order and replica compatibility:** attestations append at the unified chain tip
  (`seq`), while sync exports entries in `seq` order and a fresh receiver applies version `n`
  only when head version `n-1` is already present. A late signature can therefore make a
  delta non-reproducible if an earlier version is unattested or missing a version row, if
  earlier attested versions are not in strictly increasing `seq` order, or if a later version
  is already attested (it would put a higher version before this one in `seq` order). Sign
  now checks all of this conservatively and fails with
  `SIGN_NOW_CHAIN_ORDER_UNREPRODUCIBLE` instead of rewriting or reordering the chain; later
  unattested versions may be signed later in order. The final transaction also refuses a
  changed chain tip/snapshot. This guarantees reproducibility for a fresh replica applying
  the seq-ordered delta; a replica with divergent local history is still handled by the
  existing sync conflict path (never by rewriting or silently overwriting local history). It never creates or updates versions, receipts, proposals,
  approvals or facts; only one receipt attestation row (and its chain-link trigger) is
  added. Local file keys and grants are checked: the principal needs `memory:approve` for
  the selected collection/owner.
  **Late attestation indicator:** for verified signatures, `verifyFactAttestation` and the
  read surfaces expose `late_attestation: true` when
  `signed_at_ms - committed_at_ms > 10 minutes` (strictly greater; invalid/negative or
  non-integer timestamps do not become late). It is propagated to `trust.signature` and the
  `attestation` metadata of verified reads; unchecked/off signatures do not carry a verified
  late flag. It is only an indicator that the signature happened later: two timestamps do not
  prove re-approval, re-confirmation or consent at commit time, and no re-approval field is
  invented. Test evidence: [sign now tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/sign-now.test.mjs).
- **A4 key visibility:** `trust.signature` (and the local `attestation` object) include
  `key_id` and the full SHA-256 `key_fingerprint` whenever the key row is available;
  `anchored` remains explicitly `false` because no out-of-database anchor is configured yet.
  `trusted` is not an identity claim.

## Evidence: checked or not_checked

Evidence declarations remain the existing approved `links` and `witnesses` fields. This batch
evaluates them deterministically against facts visible in the same collection and does not
claim more:

- `checked`: every declared link or `fact_version` witness referenced an eligible, visible fact
  in the same collection and was evaluated. `drifted` and `drift_kinds` report version drift.
- `not_checked`: no declared evidence (`NO_EVIDENCE`), a workspace witness (`WORKSPACE_UNAVAILABLE`,
  because the Worker has no filesystem), a cross-collection witness
  (`CROSS_COLLECTION_NOT_CHECKED`, preserving collection grants), or a target that is not
  eligible/visible (`TARGET_NOT_ELIGIBLE`).

Hidden targets are never named in the bundle's evidence reasons or conflict relations. A
deleted, purged, expired, not-yet-valid, missing or foreign-collection fact is not eligible; the
approved fact's own declared `links` remain part of its content as before, but the trust
projection does not add metadata about the hidden target.

## Explicit conflicts and `contested`

Conflict detection reuses only the approved `links` already bound into the fact digest:
`contradicts` and `supersedes`. There is no NLU and no lexical heuristic in read conflict
state.

A link is an explicit conflict when both source and target are **eligible** facts of the same
collection: not deleted, currently valid (`valid_from <= now < expires_at`), approved current
heads. Detection is bidirectional:

- an outgoing `contradicts`/`supersedes` link marks both sides contested;
- an incoming link from another eligible fact marks both sides contested.

For a contested fact, `trust.conflict` is:

```json
{
  "explicit": true,
  "contested": true,
  "relations": [
    { "type": "contradicts", "direction": "incoming", "other_id": "aurora.vps", "other_version": 1,
      "target_id": "aurora.vps", "target_version": 1 }
  ]
}
```

`other_id`/`other_version` (also exposed as `target_id`/`target_version` for convenience) only
ever refer to eligible facts visible to a reader with `memory:read` on that collection.
`supersedes` means the replacement and the still-eligible replaced fact are both flagged
contested until the owner resolves the overlap.

**Provisional 0.9.1 semantics (D11):** `supersedes` currently marks **both** facts `contested`.
A dedicated `superseded` state is planned for a later batch; the 0.9.1 meaning is deliberately
conservative and public. `supersedes` was not removed from conflict detection because an
eligible superseded fact would then look `current` (and could become `trusted`). Clients
should treat the both-contested meaning as provisional until that state exists.

### Proposal and review detection (advisory only)

The same pure rule runs before approval:

- `propose_fact` suggestions include `explicit_conflicts` (outgoing links declared by the
  proposal plus incoming links from eligible current facts to the proposed `fact_id`), beside
  the existing lexical `matches`; idempotency/digest are unchanged.
- local terminal `review`, local `review --web`, Studio Inbox and the cloud review page show the
  same deterministic conflict warning on pending proposals.

**A pending proposal never changes the state of any fact.** Read conflict detection looks only
at approved current rows, so a proposal that declares a conflicting link leaves existing facts
`current` until the owner approves it.

## Owner-bound revocation by sequence

A time-only revocation compares the signer-supplied `signed_at_ms` with `revoked_at_ms`; a
stolen key can keep signing new links with an older timestamp. Owner-bound **sequence
revocation** records the chain position at the moment of revocation instead:

- additive tables `memory_attestation_key_revocations(owner_id, key_id, revoked_at_ms,
  seq_revocation)` and `memory_attestation_revocation_thresholds(owner_id, key_id,
  collection_id, cutoff_seq, cutoff_hash)` (migration
  [0005_key_revocation.sql](../src/memory/migrations/0005_key_revocation.sql)); the fresh
  bootstrap schema includes them;
- `revokeOwnerKey`/`keys revoke` run one atomic batch that claims the key, writes the
  sequence-revocation marker and snapshots, for every owner collection known from the ledger
  and the owner principal, the current unified chain tip (receipts and signed purge events
  share `memory_chain_links`). Keys not yet used are covered too: their threshold is the
  collection tip at revocation (0 for an empty collection), so they cannot sign later;
- repeated or concurrent revocations are idempotent: the first snapshot is kept and returned
  again with `already_revoked: true`. The result reports `revocation_mode: "sequence"` and
  `thresholds` (`collection_id`, `cutoff_seq`, `cutoff_hash`);
- a sequence-revoked key is valid only through `seq <= cutoff_seq` for that collection, and a
  link exactly at the cutoff, or at a cutoff position, must match `cutoff_hash`. A missing,
  empty or malformed `cutoff_hash` (or missing threshold row) fails closed: the key is
  unusable until a valid threshold exists. Anything beyond the cutoff is refused with
  `KEY_REVOKED` regardless of `signed_at_ms` — including backdated signatures inserted by
  SQL, replayed through signed sync, or checked by strict reads; valid history at or before
  the snapshot stays verified;
- the same check runs during signing (`attachReceiptAttestation`/`attachPurgeAttestation`),
  with an atomic conditional insert so a slow signature that finishes after a concurrent
  revocation is refused and never stored;
- signed sync bundles carry the exporting key's revocation marker and collection threshold;
  a receiver with its own owner-bound threshold enforces it. Per D2(a), **unsigned bundle key
  metadata may only restrict, never relax or replace local constraints** (legacy time,
  sequence cutoff, receipts, purge proofs and replays): the receiver applies the conjunction
  of local checks and bundle-declared revocation checks, so the stricter threshold wins and a
  tampered bundle cannot bypass a local legacy or sequence revocation. Bundle-supplied
  revocation metadata is never persisted as authoritative local revocation state (nor is a
  peer's key revocation persisted on import); local owner revocations remain authoritative;
- verifiable export/restore includes optional `key_revocations` and `revocation_thresholds`
  fields covered by the archive hashes and validation; restored collections keep the same
  cutoff checks. Older archives without these fields remain valid. `verify-verifiable`
  verifies the restored chain with the revocation rules. Archive validation fails closed on
  missing/malformed `cutoff_hash` and on thresholds for a collection other than the exported
  one;
- reduced-grant principals cannot obtain thresholds of other collections via export or sync:
  `exportVerifiableCollection` emits only threshold rows for the authorized exported
  collection, and `exportSignedDelta` joins thresholds by the requested collection, so other
  collection ids/thresholds are absent from both outputs (covered by targeted tests).

### Legacy explicitly revoked keys

Rows created by earlier releases may have `memory_attestation_keys.revoked_at_ms` without a
sequence marker. They stay explicitly time-revoked (`revocation_mode: "legacy_time"`), keep the
old `signed_at_ms < revoked_at_ms` rule for valid history, and are **not** given an invented
cutoff or retroactive protection. Migration 0005 records existing revoked keys as
`seq_revocation = 0` without thresholds. Calling revoke again on such a key is idempotent and
returns `legacy_time` with `thresholds: []`; a new sequence revocation requires a new key.

The offline legacy migration and verifiable export/restore paths preserve this distinction and
never promote legacy provenance.

## Resolving a conflict

Resolution uses the normal versioned proposal/approval path; there is no hidden auto-write,
merge or auto-delete. Once resolved, both facts return to `current` (or the deleted one returns
`NOT_FOUND`) on the next read.

1. **Versioned link change (preferred).** The owner approves a new version of one fact whose
   `links` no longer contain the conflicting relation. Through MCP, propose a `put` with
   `expected_version` equal to the current version and an explicit `links` array (for example
   `[]`), then approve it. Locally, the owner can edit the fact with
   `shared-memory set <id> --links '[]'` (content is reused when omitted) or Studio Library's
   `Links (JSON)` field; both create a new version through the same ledger path and keep the
   version history. Assistant/proposal reviews can also edit the fact text; links are preserved
   unless explicitly replaced.
2. **Logical deletion.** Approving a normal `delete` proposal for one side removes it from
   eligibility and clears the conflict for the other side. Deleted and purged facts never leak
   through the bundle.
3. **Superseding overlap.** A `supersedes` link remains an explicit conflict while both facts
   are eligible; to complete a replacement, update the old fact's links/content or approve its
   deletion. Do not expect a pending `supersedes` proposal to hide the old fact.

Expiry removes a fact from eligibility at `expires_at` without a write, so an expired target
also stops causing `contested` status for the other side.

## Verification and limits

- **Native SQLite:** [trust-signals tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/trust-signals.test.mjs) cover pure
  detection, negative hidden-target cases, signature `unsigned`/`not_checked`/`verified`/
  tampered behavior, full `key_fingerprint` exposure, `trusted` never set on unchecked
  evidence/signature, local default advisory with explicit `off` override and strict behavior,
  all current-text MCP surfaces, proposal/review advisory detection, resolution via normal
  versioned changes and deletion, `as_of` temporal snapshots, and bounded batch query counts.
  [local signing policy tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/local-signing-policy.test.mjs) cover D5(a)
  refusal before mutation across CLI/review/Studio/web/purge, explicit terminal `--unsigned`
  trace, D6 env passphrase ignore/allow warnings and absence from output, R5 next-key selection
  and revocation refusal, A2/A3 serve stderr warnings and restart note, A4 fingerprints,
  A7 doctor/Health aggregate mode/unsigned breakdown, PTY hidden-prompt behavior, and
  B4/D10 post-commit honest messages, no auto-sign/stale retry, preserved purge retry, trace
  preservation and separate counts after reopening the database.
  [local session unlock tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/local-session-unlock.test.mjs) cover B1
  `review --web --unsigned` rejection before opening the DB/web and the web API's lack of an
  unsigned bypass; D9 hidden terminal unlock for `ui` and `review --web` over real PTY and
  loopback HTTP; cancellation and no-TTY read-only-safe sessions with honest notices and
  refused mutations; in-session revocation; and B3 fake browser/editor environments without
  secrets. [Session timeout tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/session-timeout.test.mjs) cover the
  injectable clock (inactivity and absolute deadlines, signature activity, real timer,
  disposable controller), positive HTTP approvals and negative writes after expiry/explicit
  lock on both Studio and `review --web`, GET/polling not refreshing the session,
  CSRF-protected lock, read-only after lock even for an unencrypted key file, external signer
  without a session, close disposal, and CLI bounds 1–60.
  [Presence signer tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/presence-signer.test.mjs) use a fake
  helper and fictional keys to cover the `shared-memory-presence-signer-v1` JS
  bridge (minimal environment, frame/input limits, malformed/tampered responses,
  total timeout/abort/cancel/kill cleanup) and its opt-in single-proposal approval
  integration (authorize before commit, sign after on the same process, expected
  public-key and owner binding, revocation and chain-concurrency failures, pre-commit
  cancellation leaving the proposal pending, post-commit failure trace without
  automatic retry, and explicit refusal of batch/edit/purge). See
  [presence signer](presence-signer.md) for what is integrated and what is not.
  [Sign now tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/sign-now.test.mjs) cover PTY positive/negative
  confirmation and cancel, hidden passphrase prompt/no echo, env/unsigned/non-TTY/external/
  missing-key refusals, single-receipt no-new-version/receipt checks, replay idempotence,
  two-process concurrency, post-await tampering and revocation races, grants, purges,
  reconstructible/unreconstructible deletes, incoherent rows, invalid timestamps, chain-order/
  replica refusals with a fresh-replica sync apply, and `late_attestation` threshold/read
  exposure.
  [hardening tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/hardening-pass2.test.mjs) cover Studio refusal with a locked
  key, and [external signer tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/capacity-and-signer.test.mjs) verify the child
  environment excludes passphrases and sync tokens.
  [key revocation tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/key-revocation.test.mjs) cover per-collection thresholds
  including purge and unused keys, atomic/idempotent/concurrent revocation, rejected backdated
  signatures in verify and sync, valid history preservation, legacy time-revoked keys, the
  signing/revocation race, additive migration 0005 and verifiable export/restore of revocation
  state, reduced-grant export/sync threshold isolation, fail-closed missing/invalid
  `cutoff_hash` in chain verification, point reads, sync replay and archive validation,
  bundle metadata that can only restrict (local legacy and sequence constraints, receipt and
  purge proof paths, lower-threshold conjunction, no peer revocation persistence), advisory
  default after revoking the last key or with orphan attestations, no downgrade on storage
  errors, and explicit `anchored: false`.
- **Local workerd/D1:** targeted cases were added in
  [workerd core tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/workerd/core.test.mjs),
  [workerd review tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/workerd/review.test.mjs) and
  [workerd sync tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/workerd/sync.test.mjs) for the real D1 MCP tools, resources,
  prompts, changes feed, review-page warning and sequence-revoked sync rejection. These
  harnesses are local tests only; the public Worker imports no Node SQLite, filesystem or
  harness code.
- **No cloud observation, no independent audit:** cloud behavior, latency and cost were not
  measured by this batch. Signed facts read through the cloud MCP path remain `not_checked`
  unless an operator adds verification; they are never reported as `verified` without it.
  **A6 latency budget is not measured in this batch** (follow-up before 0.9.1 release).
- **No workspace witness evaluation in the core:** `file_exists`, `file_sha256`, `json_path`
  and `text_contains` stay `not_checked` in the evidence bundle; the local
  `verify-evidence`/`doctor --workspace` evaluator remains the place for workspace checks.
- **Explicit links only:** natural-language contradictions are not detected and do not create
  `contested`; lexical `doctor`/suggestion hints remain advisory and separate.
- **Revocation limits:** sequence revocation protects links in the owner collections known at
  revocation (and exported/restored with the archive); a collection unknown at revocation has
  no threshold row and a sequence-revoked key is refused there conservatively. Legacy
  time-revoked keys remain bound to the old time rule and are never given retroactive
  guarantees. Sequence revocations are owner-bound local records, not a separate broadcast log;
  use owner-approved export/import or sync bundles to carry them. Divergent thresholds between
  replicas remain a deliberate restriction: a replica that revoked earlier may stall sync on
  `KEY_REVOKED` until an authenticated reconciliation exists; unsigned bundle metadata cannot
  raise a local threshold, and a signed cross-key revocation declaration is future work.
  External checkpoint co-signing and independent key-fingerprint anchoring remain future work;
  `anchored` stays false until such an anchor exists.
- **Mac app bundle:** `scripts/build-macos-app.mjs` `RUNTIME_FILES` includes
  `src/memory/trust.mjs`, `src/memory/recovery/verifiable.mjs`,
  `src/memory/recovery/legacy-migration.mjs` and `local/signing-trace.mjs`; the isolated-copy
  graph test in [macos app tests in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/macos-app.test.mjs) checks the complete
  relative import graph without building or signing an app. The native helper has no TTY and
  therefore stays read-only-safe when the configured local key is encrypted.
- **Deliberately not in this batch:** persisting peer-declared revocations when
  `trustRegisteredKeysOnly=false` (D12; R1 behavior unchanged), a dedicated `superseded` state
  (D11 keeps both-contested provisionally), a web/Studio Sign now surface, hardware/helper
  Sign now or presence-signer UI, external key-fingerprint anchoring/checkpoints (`anchored`
  stays `false`), Structured CE promotion, signed cross-key revocation declarations (D2b),
  a measured A6 latency budget, and a CLI/UI flow for the Secure Enclave/Touch ID helper
  remain follow-up work. Existing `off`/`advisory`/`strict` modes and their fail-closed
  behavior are preserved (with local advisory as the default when keys or attestations exist).
- Read queries are batched per call (eligible rows in one query, signature metadata in one
  bounded query/chunk policy) rather than issued per fact; local `advisory`/`strict` verification
  still uses the existing per-fact verifier.
