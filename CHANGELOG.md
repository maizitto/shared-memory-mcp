# Changelog

Versions follow the repository's own numbering; every change is in `git log`. Evidence for each release is in
[docs/verification.md](docs/verification.md).

## [1.5.1](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.5.1) — 2026-12-26

- Session hooks now start with one line that asks the assistant to propose lasting decisions and to look up what is not listed, and the server's text starts with the same rule, because Codex shows a model only about its first 250 characters. In small tests with Codex the gain came mostly from the hook's notes, which we passed by hand; the server text alone did not make it look things up. [What changed in our tests](docs/verification.md).
- Plugin for Claude Code, Codex and Antigravity in [`plugins/shared-memory`](https://github.com/maizitto/shared-memory-mcp/tree/main/plugins/shared-memory): the local server, a skill that tells the assistant when to look up and when to propose, and a `SessionStart` hook that loads approved notes. In Claude Code: `/plugin install shared-memory --marketplace maizitto/shared-memory-mcp`. The plugin gives the assistant no command that approves. [Install, permissions and limits](docs/clients.md#plugin-for-claude-code-codex-and-antigravity).
- `npm run build:plugin` regenerates that folder, and `npm run check` fails when it is out of date. `npm run build:mcpb` builds a one-file bundle for Claude Desktop, which has not been tried in that app yet.

## [1.5.0](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.5.0) — 2026-12-25

- Search by meaning without Ollama, off by default and local only: `shared-memory embeddings on` asks, downloads five pinned files once (about 162 MB; two model files and three runtime files), checks their SHA-256 and indexes the approved facts. It finds paraphrases and notes in other languages, offline, with no account or API key. The model runs in a separate process that uses about 900 MB of memory and stops after a minute without requests; the first search after a pause is about a second slower. `embeddings off` removes its vectors, `embeddings status` checks the files, and running servers follow the setting without a restart. An Ollama model still takes precedence. [Details and limits](docs/local.md#search-by-meaning-with-the-built-in-model).
- `status` shows which kind of search is in use, and Studio Settings shows the state of the built-in model.
- Retrieval measured on LongMemEval-S with the official scoring, for the first time: on the same 200 questions the right session is in the first five for 79.0% with words only and 89.5% with the built-in model. This is retrieval, not answer accuracy. [Protocol, limits and how to repeat it](docs/benchmarks.md).
- Fixed: with signing keys configured, a search with embeddings that first had to index facts could be refused as `TAMPERED_RECORD`. The index is now updated before the read check starts.
- Fixed: on Node.js 24, pressing Ctrl+C at the key passphrase prompt ended in a raw `ERR_USE_AFTER_CLOSE` error instead of a clear message.
- Fixed: one fact that could not be embedded switched off semantic results for its whole collection. Searches now spend at most about 8 seconds on indexing and use the vectors that exist.
- In-chat review, off by default and local only: after `shared-memory review --in-chat on`, an MCP client that supports elicitation forms can ask you to approve or reject a short proposal in a dialog; anything else leaves it for the normal review. The client draws the dialog and it, or a hook in it, can answer without a person, so an approval records the client's report of a choice, not proof that you read the text. Signing turns it off. [When it appears and its limits](docs/local.md#in-chat-review).
- Codex session hook: `config codex-hook` prints a `SessionStart` snippet for `~/.codex/hooks.json` or a trusted project's `.codex/hooks.json` (print-only), and `context --hook codex` prints the JSON Codex reads. Codex skips a new or changed hook, with no visible warning, until you review it with `/hooks`.
- Partial search results show which words of the question were found (`query_words`, `retrieval.matched_words`); ranking is unchanged.
- Fixed: `purge <id>` for a never-saved ID also erases its waiting proposals; before, it could report the record erased while the text stayed in them.
- Fixed: opening Edit and saving without changes no longer counts as an edit when only line breaks or outer spaces differ.
- Fixed: when a `set`, `confirm`, edited proposal or presence-confirmed Studio write loses to a concurrent change, the proposal it created no longer stays behind approved and unwritten.
- Fixed: with more than 200 waiting proposals, the Inbox and the assistant's `already_waiting` signal compare against the same proposals.
- Local review loop (`local/proposal-outcomes.mjs`): terminal `shared-memory review`, Memory Studio, `review --web` and the in-chat dialog record owner rejections (with an optional reason up to 300 characters; interrupting the reason prompt leaves the proposal waiting; rejecting a proposal that can no longer be applied without a reason is not recorded as a rejection of its text) and edits (with the saved version) in a local-only SQLite table, without storing rejected text. Records are ignored after 180 days and deleted the next time a decision is recorded.
- Assistant signals: `put_fact` and `delete_fact` return `proposal_outcome` on `NOT_FOUND` and `APPROVAL_REQUIRED` errors (`edited`, `rejected` or `expired`); pending `propose_fact` results may add advisory `previously_rejected` (same text, ignoring only repeated spaces and a final full stop, or same fact ID) and `already_waiting` fields when the caller has `memory:read`. `already_waiting` shows only `fact_id` and whether it is the same ID or a similar proposal; it does not say whether the text is identical or conflicting, and never includes text, similarity scores or other proposal IDs.
- Reminder: `shared-memory context` appends a count-only reminder (oldest expiry date, review command and owner-only rule) outside the `--budget` estimate when unexpired proposals wait.
- Antigravity session hook: `config antigravity-hook` prints a `SessionStart` snippet for `~/.gemini/config/hooks.json` or `.agents/hooks.json` (print-only), and `context --hook antigravity` wraps stdout in the single `injectSteps` JSON line Antigravity expects.
- Correcting a fact with `shared-memory set` no longer removes its expiry without saying so: a future expiry is kept and printed, a past expiry is not kept and says so, and `--expires <date|never>` sets or clears an expiry.
- "Still true" confirmation in the terminal (`shared-memory confirm <fact-id>`) and Memory Studio: saves a new version with today's UTC date as last confirmed while keeping all other fields unchanged (same-day repeat writes nothing; refuses expired or not-yet-valid facts). `shared-memory doctor` text output adds `confirm with: shared-memory confirm <id>` when possibly stale facts exist.
- Purge of rejection records: `shared-memory purge <id>` erases outcome records even for an ID that was never saved, printing `{"status":"rejection_record_erased",...}` (or `waiting_proposals_erased` when it also erased proposals) and exiting 0 without requiring a signing key when no saved fact exists.
- Measured numbers for default local search (`exact` + BM25 + partial-word fallback) in [docs/retrieval-evaluation.md](docs/retrieval-evaluation.md) and the README tables: v2 holdout recall@3 0.818 with 0/5 abstentions (0.636 and 4/5 without fallback); holdout v3 recall@3 0.762 with 4/52 abstentions (0.215 and 44/52 without fallback).
- Limits: local only (the cloud Worker and review page are unchanged); reworded text under a new fact ID is not detected as a prior rejection; the optional rejection reason is readable by every assistant connected to that collection; an assistant connected to the collection that proposes exactly the rejected text also learns that it was rejected, under which ID, and the reason (every attempt stays visible to the owner as a waiting proposal); resuming an Antigravity conversation does not reload the hook (start a new conversation to see newer facts); the partial-word fallback almost always returns candidates, so results marked `partial` can be unrelated; confirming a fact creates a new version without extending an expiry, so a proposal already waiting for that fact can no longer be applied and must be proposed again, a fact recording a specific version of it as evidence is reported as changed, and previous rejections stay in effect.

## [1.4.0](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.4.0) — 2026-12-23

- Experimental, off by default: preview how an assistant's answers would change if a pending proposal were approved, with `shared-memory preview <proposal-id>` or a button in the Studio Inbox (`ui --preview`). It sends approved notes and the proposal to a model through the `claude` command, only after you confirm, and writes nothing. It can miss changes or report false ones; see [preview](docs/preview.md).
- Prepared for npm and the MCP Registry: the package name is now `@maizitto/shared-memory-mcp`, with a `server.json`. It is not published there yet, so the setup commands still use `github:maizitto/shared-memory-mcp`.

## [1.3.0](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.3.0) — 2026-12-23

- Studio Inbox marks the words that change between the current and the proposed text.
- Advice about similar facts is written for the owner, in English and Italian, and shows the text of the similar fact.
- "Approve everything shown" no longer includes deletions, also when the request does not come from the page. Each deletion needs its own approval. The CLI is unchanged.
- If saving an edited proposal fails, the edited text is shown again instead of being lost, except when the signing session is locked.
- A fact page shows when a proposal is waiting for that fact, Inbox cards link to the current fact, and the confirmation links to the saved fact.
- The Inbox link in the navigation shows how many proposals are waiting.
- Notices on Health, Activity, Inspector and Trust Center are shorter; the full text opens on request. Overview, Health and Getting started are shorter too, and counts use correct singular and plural forms.
- Approving a deletion in Inbox now confirms that the fact was deleted; before, the message said that it was saved. Rejecting names the fact.
- Update cards also show the previous source, validity dates and links when they change, and fact history marks the words added in each version.
- Inbox keeps the collection filter after each action and lists the waiting proposals at the top when there are more than three.
- Proposals that cannot be applied explain why and what to do, in English and Italian. The closing page is translated, and changing language on a fact page stays on that fact.
- Clearer message for an invalid Library limit, and dates in the edit form are no longer cut off on medium screens.

## [1.2.0](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.2.0) — 2026-12-23

- Studio Inbox shows the proposed text before its metadata. Current and proposed text use the same size and wrapping, so changes are easier to compare.
- Deletion proposals are labelled as deletions, have their own "Approve deletion" button, and are counted in the "approve everything shown" button. Before, they looked like any other proposal.
- The Italian Getting started page is translated correctly. In 1.1.0 parts of it mixed English and Italian and one notice lost its style.
- A fact page shows the text first and its history right after it, before the edit and delete forms.
- Health lists what it found first and groups the checks with no findings.
- An invalid Library search no longer says that there are no facts.
- Dates are shown as `2026-12-23 09:28 UTC`. Validity dates that include seconds keep the full value.
- Form fields and header controls have borders with more contrast; approve and reject buttons are linked to their fact ID for screen readers.
- The Italian interface uses the names Inspector and Trust Center everywhere.
- No change to the database, the MCP tools, the CLI or the approval rules.

## [1.1.0](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.1.0) — 2026-12-21

- `import <file.md> --workspace <dir>` (opt-in) attaches `file_exists` evidence that is true at import time: the single lockfile of the one package manager a note names, and existing files it mentions in backticks.
- `context --workspace <dir>` (opt-in) warns about included facts whose evidence no longer holds, and lists what could not be checked. Advisory only: facts are not changed or hidden.
- `config claude-code-hook --workspace <dir>` prints a per-project hook with an absolute workspace path.
- Re-importing a note that was already proposed with another line number or on another day now reports it as already known instead of failing with `IDEMPOTENCY_CONFLICT`; a note that ever carried evidence also counts as already known. Both apply to the CLI and Studio import.
- `file_exists` evidence now works for files over 1 MiB, such as large lockfiles. The limit still applies to evidence that reads content.
- Review, hook and Claude Code setup commands now use quoting that works in Windows shells. A Windows job in CI covers the local server, search, import and these commands.
- Limits: only lockfiles and existing files are checked; the meaning of a note is not understood.

## [1.0.1](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.0.1) — 2026-12-21

- `config <client>` also works through `npx -y github:maizitto/shared-memory-mcp config <client>`. The package is not published on npm.
- Local assistants give the owner a full, runnable review command, since cloning does not put `shared-memory` on `PATH`.
- `config claude-code-hook` prints an optional `SessionStart` hook that loads approved notes when a session starts.
- `context` works without `--topic`.
- Local search: when strict word matching finds nothing, up to three results that match only some words are returned, marked as partial.
- Local output change: trust information is compact when signing is off.
- `--help` is shorter; `--help --all` prints the full text.
- Studio navigation shows Start, Inbox, Library, Health and Settings, with the rest under Advanced.
- Tested a local handoff from Claude Code to Codex with fictional data; see [verification](docs/verification.md).
- README reorganized, with the local approval limit and search benchmark scope stated up front.

## [1.0.0](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.0.0) — 2026-12-21

- Share approved facts across MCP clients, locally with SQLite or on your own Cloudflare deployment. Review changes in the terminal, Memory Studio or the cloud owner page.
- Inspect sources, versions, evidence and signatures. Added local trust anchors, recovery checks and clearer signing and revocation status.
- Memory Studio now supports English and Italian, a macOS DMG and Ubuntu 24.04 amd64 `.deb` packaging. Linux validation used Docker/Xvfb. The macOS Secure Enclave exercise used a separate development harness.
- Upgrade existing D1 deployments with migration `0003` and preserve verification of legacy 0.8.0 purges on local upgrade. [Back up before upgrading](docs/backup.md).
- New bilingual walkthroughs, animated examples, `self-test` and reproducible package checks. See [verification](docs/verification.md) for client and platform coverage.

The following 0.9.x milestones are included in 1.0.0 and were not separately released.

### 0.9.6 (Product Quality)

Working-tree local product-quality work; not release evidence, and no cloud observation, real
hardware or independent audit is involved. Evidence classes are stated per item.

- **`shared-memory self-test`.** Checks Node version compatibility, in-memory SQLite, MCP server initialization, the required tools and refusal to save a proposal without approval. It does not open the personal database or keys and uses no network. Missing or disabled SQLite, missing modules and MCP failures are reported without paths or stack traces. Evidence: native SQLite local tests, also from the extracted npm package.
- **Studio language switch (IT/EN).** Every Studio page, the shared chrome (navigation, notices, help dialog, shortcuts), shared components and Studio error messages are available in Italian; English stays the default and the choice is session-only (cookie, no URL state). Text produced at runtime by the read model or engine (e.g. health notes, conflict reasons, context descriptions, client titles) stays English and is marked `lang="en"`; commands, snippets, identifiers and data are never translated. CLI, MCP output and docs are not localized. Evidence: local HTTP tests in both languages, including interleaved concurrent EN/IT requests; Chrome headless offline 320 px check.
- **Studio accessibility pass.** Static checks on every page in EN and IT (headings, landmarks, labels, accessible names, table headers, ids, tabindex, `lang`) and WCAG contrast ratios computed from the colour tokens; fixed a Library heading jump and a light-theme focus ring below 3:1 (new `--focus` token). Evidence: `test/memory/studio-a11y.test.mjs` plus a Chrome headless offline 320 px reflow check in an iframe. No screen reader or axe testing; not a WCAG conformance claim.
- **Node version gate.** Boundary tests on injected versions (22.15 and 23.10 rejected; 22.16, 23.11, 24, 25 accepted) for the status check, CLI preflight and macOS launcher, plus a drift test that all of them match `package.json` engines. Only Node 16.14.0 and 22.22.2 runtimes were available: there is no runtime evidence on 23.x or 24+.
- **Local upgrade and rollback procedure.** Operator checklist in [backup](docs/backup.md#upgrading-and-rolling-back-a-local-installation): file-copy backup, additive schema initialization on first open, verification commands, rollback by restoring the pre-upgrade copy and what it loses (including later revocations). There is no local restore or migrate command.
- **Upgrade and rollback rehearsal from 0.8.0.** On fictional fixtures, data, versions, receipts, grants and deletions are preserved across the upgrade of a copy, and rollback returns to the prior copy. Evidence: native SQLite local tests.
- **Local concurrent soak (`scripts/soak-local.mjs`).** Opt-in; 4 concurrent MCP sessions over 2 isolated collections. One 10,000-cycle run exited 0 with `integrity_check` ok in about 260 s on Node 22.22.2; the unit test uses only 2 cycles. Sampled RSS figures are not evidence of the presence or absence of leaks.
- **Node 16 negative compatibility.** On Node 16.14.0, `self-test`, `self-test --json` and `--help` exit 1 with a clear minimum-version hint and no stack traces, paths or file writes; Node 22.22.2 passes all five self-test checks. Evidence: one local run per binary in an isolated HOME, no network.

### 0.9.5 (Release Readiness)

Working-tree release-readiness checks, all local; a passing run is not a release attestation and
the 1.0 pre-release gates remain separate.

- **`npm run check:release-local`.** Runs ten local checks and prints a JSON report; it does not install, publish or deploy. Evidence: local runs only.
- **Version coherence.** Tests check that the package version, lockfile and generated macOS plist agree, and that macOS build numbers are unique and increasing.
- **Packaged Studio and demo.** The tarball is extracted and Studio and the demo are exercised from the extracted package on a fictional SQLite file over loopback only.
- **Tarball reproducibility.** Two offline packs on the same host are compared; this is not a universal reproducibility guarantee.

### 0.9.4 (Trust Completeness)

Working-tree R4/R8/R9 hardening only; no release date or release evidence is asserted.
Signed-revocation import separates asynchronous preparation/verification from a same-native-handle
synchronous critical section. Legacy migration now uses a detached, write-free preview and applies
only against its digest-bound snapshot. Authentication of legacy revocation evidence is not owner
re-approval: each migrated version still needs a fresh approval. Legacy timestamp limits prevent
inferring revocation ordering where evidence is insufficient; the operator must choose the explicit
unverified path or migration refuses. Local tests do not satisfy the separate-user pre-1.0 gate.
See [recovery](docs/recovery.md), [signed revocation](docs/signed-revocation.md) and
[trust signals](docs/trust-signals.md).

### 0.9.3 (Studio)

The working tree adds the local Start guide, Overview dashboard, read-only Inspector
search and Trust Center alongside Library and Inbox. Trust's summary does not
verify signatures until an explicit full verification. Studio does not detect client
connections or run backups; the standalone macOS app does not install a CLI or
Node on the operator's PATH. See [Studio](docs/studio.md) for scope and limits.
There is no independent security audit.

### 0.9.2 (Trust Boundary)

Working-tree trust-boundary work includes local key anchors, session controls,
Sign now and encrypted verifiable recovery; see [anchors](docs/trust-anchors.md)
and [encrypted recovery](docs/encrypted-recovery.md). Review fixes:

- **`serve` startup.** It no longer refuses to start in `off` mode, explicit or default, when the local trust-anchor paths fail the permission checks (`ANCHOR_INSECURE_PATH`) or the platform cannot support anchors. In that case it serves without anchors and prints a stderr warning naming the path and the requirement. In `advisory` and `strict` the refusal stays fail-closed, but the error now names the offending path. The new `serve --no-anchors` flag starts without anchors explicitly ([trust anchors](docs/trust-anchors.md)).
- **Legacy archive migration.** It now runs in a single SQLite transaction. A failure part-way through, for example a signer error, an invalid signature or a tampered chain, rolls the destination back unchanged and can be retried ([recovery](docs/recovery.md)).

### 0.9.1 (Trust Signals)

**Not released yet; working-tree changes.** Deterministic trust signals and the local signing/verification policy:
`trust` evidence bundle and `contested` state on MCP surfaces and local reads; `supersedes` currently marks both facts contested as a documented provisional 0.9.1 semantic (a dedicated `superseded` state is planned, D11); owner-bound sequence revocation with migration 0005, cutoff fail-closed checks, conjunction-only bundle metadata, verifiable export/restore coverage (D12 peer-revocation persistence deferred, R1 unchanged); local `advisory` verification default whenever any key (even revoked) or receipt/purge attestation exists, with explicit `off` warning on stderr at `serve` startup and strict never downgraded (A2–A4). With a configured local signing key, approval and purge paths refuse unsigned writes unless terminal CLI `--unsigned` is explicit; `review --web --unsigned` is rejected before opening the DB/web and the web API has no unsigned bypass (never MCP/Studio). `ui` and `review --web` unlock an encrypted key with a hidden terminal prompt, keep only the signer in memory for the session, and stay read-only-safe with an honest notice on cancel/no TTY, never unsigned; revocation is re-checked per mutation (D9). `SHARED_MEMORY_KEY_PASSPHRASE` is deprecated, captured then deleted from `process.env` before any child spawn even when ignored, accepted only with `--allow-env-passphrase` with a warning, and never forwarded to external signers, the minimal-environment browser launcher or the external editor (D6/B3). Revoking the active key uses the next local key or fails explicitly (D5(a), R5). `trust.signature` exposes the full public-key SHA-256 fingerprint while `anchored` stays false; `doctor` and Studio Health show the verification mode and unsigned breakdown into observed post-commit signing failures (minimal durable local-only trace), intentional `--unsigned`, and legacy/unknown/crash, preserved after reopening and purge (A4, A7). Post-commit failures report honestly that the record is saved unsigned and not pending; there is no auto-sign, batch signing, stale-object signing or retry via pending, and Sign now is deferred to 0.9.2 (B4/D10). Docs: [trust signals](docs/trust-signals.md), [Studio](docs/studio.md) and [verification](docs/verification.md) (0.9.1 section). The 0.9.1 release remains subject to review; A6 latency measurement and external key anchoring are follow-up work.

## 0.9.0 — 2026-12-17

**Signed ledger, evidence drift, calibrated abstention, bitemporal reads, signed sync, layers and Git ledger. Additive schema, zero runtime dependencies. Full guide: [docs/evolution-0.9.md](docs/evolution-0.9.md).**

- **Cryptographically signed and tamper-evident ledger**: WebCrypto-only `src/memory/attestation.mjs` with ES256 (ECDSA P-256 + SHA-256) signatures over a per-collection SHA-256 hash chain of canonical JSON inputs (`prev_hash` last field; not prefix concatenation), genesis 64 zeros, v2 signature envelope binding `kind`, `chain_hash`, `seq`, `key_id`, `alg`, `signed_at_ms` and (for receipts) `prev_hash`, owner, collection, request, proposal, approval, fact, operation, version and committed time (legacy hash-only and compact receipt signatures are refused with no automatic fallback), additive tables `memory_attestation_keys`, `memory_receipt_attestations` and `memory_purge_attestations` sharing one sequence (migration [0003_attestation.sql](src/memory/migrations/0003_attestation.sql)). Local keystore `local/keys.mjs` (files 0600, directory 0700, optional PBKDF2-SHA256 210k + AES-256-GCM passphrase, active key, pluggable signer contract). Automatic signing in `review`, `review --all`, edits, `set`, `review --web`, Studio and `setFactDirect`; CLI and Studio `purge` attach signed purge events. CLI `keys init|list|revoke`; `verify [--strict] [--json]` (includes receipt collections and purge events); `--attestation off|advisory|strict` in local `serve` with `TAMPERED_RECORD` withholding tampered, unsigned or purged-tombstone records in strict mode across tools, resources, prompts and changes. Entry point `bin/shared-memory.mjs` checks `verify` chain consistency, v2 signatures against keys valid at signing time, payload and purge hashes, and head/version state. External command signer bridge (`local/external-signer.mjs`, `shared-memory-external-signer-v1`, stdin envelope digest -> base64url P1363 ES256 signature, no shell, 15 s timeout) and a macOS Secure Enclave / Touch ID helper source (`scripts/macos/app/StudioKeychainSigner.swift`) implement the same contract; external registration is programmatic and the hardware helper has no CLI/UI flow yet. Limits: hardware helper is not exercised by Node CI, database-wide replacement needs an external key-fingerprint anchor, legacy receipts/purges remain unsigned/partial until signed, and there is no independent external security audit.
- **Evidence-bound memory and drift detection**: optional `links` (max 16; `depends_on`, `supersedes`, `contradicts`, `scoped_to`) and `witnesses` (max 8; `fact_version`, `file_exists`, `file_sha256`, `json_path`, `text_contains`) in `put` payloads and digests with legacy digests unchanged when omitted (`src/memory/evidence.mjs`). Principal-aware `checkFactDependencies`/`evaluateFactDependencies`, `resolveDependencyClosure`; terminal, `review --web`, Studio Inbox and cloud review previews show links and witnesses escaped before the digest; edits and Git import/export preserve them. Local safe workspace evaluator `local/witnesses.mjs` (traversal/symlink/special-file guards, 1 MiB cap). CLI `verify-evidence [--workspace DIR]`, `doctor --workspace`; Studio Health evidence section; `npm run eval:evidence -- --check` (9/9 TP, precision 1.00, recall 1.00, 0 false positives).
- **Calibrated abstention**: opt-in, model-free `src/memory/abstention.mjs` policy (`abstention-v1`: similarity floors, lexical support, margin gate) integrated into semantic/hybrid search only when a policy is supplied; `evals/retrieval/abstention.mjs` calibrates on the development split. Holdout v2: abstention 2/5 -> 4/5, Recall@3 0.955 unchanged. Holdout v3: abstention 20/52 -> 28/52, Recall@3 0.996 -> 0.867, leaked 0; `eval:abstention -- --check` reports the v3 recall guard as failed (honest trade-off from calibrating on only 5 negative dev questions). Default search behaviour unchanged.
- **Bitemporal queries and context compiler**: `src/memory/bitemporal.mjs` `getFactAsOf`/`listFactsAsOf` with atomic `db.batch` snapshots, validity window checks and purge tombstones never exposing text; logically deleted facts are absent for `memory:read` readers (delete-as-absent), while an owner-side `include_deleted` option requiring `memory:approve` can inspect pre-delete history and is not exposed on MCP tools; optional `valid_at`/`recorded_at` on MCP `get_fact`/`list_facts`; CLI `as-of --at [--recorded-at] [--id]`. Context compiler resolves transitive `depends_on` (depth 8, cycle and missing reports) and emits a deterministic manifest (`dependencies_added`, `missing_dependencies`, `cycles`); whole verbatim facts within the characters/4 estimate.
- **Local usage telemetry**: local-only `memory_local_usage` table (`local/usage.mjs`) updated by local `get_fact`/`search_facts`; `doctor --usage [--unused-days N]` reports accessed, never-accessed and cold facts; local CLI/Studio purge removes telemetry for the erased fact. Never imported by the Worker and never synchronized.
- **Signed local/cloud sync with pre-write verification**: `src/memory/sync.mjs` `shared-memory-signed-delta-v1` export/apply with full pre-write verification of v2 signatures, unified receipt/purge hash chain, payload and purge hashes, revocation, idempotent replay, redacted tombstones carrying no payload and signed `kind:'purge'` events that erase text on receivers only when the receiver has `memory:purge`; unsigned redacted history is refused (`SYNC_UNAUTHENTICATED_PURGE`); divergent writes become pending `sync:conflict` proposals (24 h default TTL) instead of overwrites and halt the page at `halted_at_seq`. Opt-in Worker route `/memory/sync` (`MEMORY_SYNC_ENABLED=true`, 512 KiB body cap, rate limit) for replica peers carrying the dedicated `memory:sync` scope plus per-collection grants (`GET` needs `memory:read`; `POST` needs `memory:approve`, plus `memory:purge` for purge events); ordinary MCP clients are refused. Local client `local/sync.mjs` (HTTPS or loopback HTTP only, 20 s timeout, redirect refused, 8 MiB streamed response cap, token never logged, `ownerId` override). CLI `sync --remote <url> [--direction pull|push|both] [--since-seq N] [--limit N] [--owner-id ID] [--token-env VAR | --token-file FILE] [--collection NAME] [--json]` (token file trimmed, env default `SHARED_MEMORY_SYNC_TOKEN`, missing token exits 2, never printed). Receiving database must already register the owner's public key under the same owner id.
- **Layered overlays and Git team ledger**: `src/memory/layers.mjs` ordered collection stack (up to 8, later wins, live facts only, `layer` and `overrides` provenance); CLI `layer resolve --layers a,b,c [--id] [--limit]`. `local/git-ledger.mjs` deterministic `shared-memory-git-ledger-v1` JSONL sorted by fact id with canonical fields and optional links/witnesses; CLI `git export|diff|import`, where import only creates pending proposals through `proposeFact` (with local 7-day TTL and evidence preserved).
- **Configurable collection capacity**: additive `memory_collection_settings` (default 200, range 1..10000; migration [0004_capacity.sql](src/memory/migrations/0004_capacity.sql)), trigger and ledger write path read configured capacity, `setCollectionCapacity` requires `memory:approve` and refuses below live count (`CAPACITY_BELOW_LIVE`), schema installer replaces the legacy fixed trigger, archive validation bounded by `MAX_CAPACITY`; Studio read model/save/settings, CLI `capacity [--set N]`, `status` (configured capacity per collection) and MCP capacity wording follow the configured value, and the derived lexical index snapshot covers the full configured capacity instead of a fixed 201-fact ceiling.
- **Docs and tests**: new [0.9 evolution guide](docs/evolution-0.9.md), README/README.it command tables and 0.9.0 sections, architecture sections for attestation (v2 envelopes and purge events), evidence/bitemporal reads and signed sync. New repository tests [cli-sync.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/cli-sync.test.mjs) and [hardening-local.test.mjs](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/hardening-local.test.mjs), plus additions across attestation, evidence, bitemporal, layers, git-ledger, usage, sync and workerd sync suites. Verified on this branch: `node --experimental-sqlite --test test/memory/hardening-local.test.mjs test/memory/cli-sync.test.mjs test/memory/cli-evolution.test.mjs test/memory/studio-evolution.test.mjs test/memory/studio-library.test.mjs` (37 passing), `npm test` (517 passing), `npm run test:workerd` (35 passing), `npm run eval -- --check`, `npm run eval:living -- --check`, `npm run eval:evidence -- --check`, `npm run demo`, `npm run demo:scenarios` and `npm run check`; `npm run eval:abstention -- --check` reports the Holdout v3 recall guard as failed as documented. Production cloud sync observation and an independent external audit remain release steps.

## 0.8.0 — 2026-12-15

**Memory Studio: a local web app for the owner. No schema change, zero runtime dependencies, no cloud Studio.**

- `shared-memory ui`: Overview, Library, Inbox, Health, Activity, Context and Settings with Import/Export, on an ephemeral loopback server with a single-use boot link, `HttpOnly`/`SameSite=Strict` cookie, Host/Origin/CSRF checks, strict CSP and a 15-minute idle limit. See [docs/studio.md](docs/studio.md).
- **Light and dark mode** in Memory Studio: compact `System` (default), `Light` and `Dark` header selector, pre-paint `sm_studio_theme` session cookie, WCAG-checked inverted paper/ink tokens with `--on-accent`, session caching for static assets (`private, max-age=3600`), and header stability.
- **Self-contained macOS app and DMG build**: `scripts/build-macos-app.mjs` and `scripts/macos/verify-studio-app.mjs` package Memory Studio as a SwiftUI + WKWebView app with the pinned official Node.js binary bundled; local ad hoc signature only (no Developer ID, no notarization). The native app adds a template menu bar icon with real facts/pending counts and Open/Inbox/Health/Settings/Quit actions, hides the single window on red close/Cmd+W and reopens it from Dock/menu (also after idle), removes the browser-only Done button only in the native wrapper, and stops only its own helper on Cmd+Q so independent MCP stdio servers survive. Local notifications for new proposals are explicit opt-in only (permission requested only on toggle, fixed safe content, no duplicates; best-effort on the ad hoc build). See [docs/macos-app.md](docs/macos-app.md).
- macOS launcher `scripts/macos/Shared Memory Studio.command` (needs Node installed; unsigned).
- **Per-version release posts**: `posts/0.8.0/` holds the English LinkedIn post and the split light/dark poster ([posts/README.md in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/posts/README.md)).
- `local/web-security.mjs` shared by `review --web` and Studio; `review --web` routes, styles and cookie are unchanged.
- Self-hosted Inter Tight and IBM Plex Mono with OFL licenses.
- `serverInfo.version` (bumped in `src/memory/mcp.mjs`) and package version are `0.8.0`; nothing else under `src/` changed. Zero runtime npm dependencies, no schema change, no cloud Studio.

## 0.7.0 — 2026-12-14

**Living Memory: health check, incremental changes, advisory proposals and budgeted context. No schema change, zero runtime dependencies.**

- `shared-memory doctor [--json] [--stale-days N] [--expiring-days N]`: read-only report of exact/near duplicates, possible conflicts, expired, expiring, not-yet-valid and possibly stale facts.
- `shared-memory changes [--since 7d|ISO | --cursor C]` and MCP tool `get_memory_changes` (local and cloud): per-collection opaque cursors over the receipt and purge ledgers, one entry per fact read from the current head in one batched hydrate query per page. `since` is a multi-page filtered first sync with high-water marks in the cursor, then a normal cursor; positions are always rowids, never timestamps. Deleted and purged facts return id and version only. Cursors from another collection or ledger get `INVALID_CURSOR`.
- Smart proposals: `propose_fact` may add `suggestions` (identical, near-duplicate, possible conflict, unchanged update) computed from current approved facts when the client can read. Advisory only: status stays `pending`, digest and idempotency are unchanged.
- `shared-memory context --topic T --budget N` and the `memory-context` prompt `budget` argument: whole verbatim facts within an estimated budget (characters/4), repeats removed. Without a budget the prompt is unchanged.
- New eval `npm run eval:living` on fictional fixtures (`evals/living-memory`); results in [docs/living-memory.md](docs/living-memory.md). Retrieval eval labels and fixtures are untouched.
- Instructions text teaches assistants about `get_memory_changes` and suggestions. MCP `serverInfo` and package version are 0.7.0. The cloud endpoint now lists seven tools.
- Limits: lexical hints only (paraphrases and other languages are not compared); expiry by time is not a feed event; cursors are refused after a collection restore; the token figure is an estimate.

## 0.6.0 — 2026-12-14

**Zero runtime dependencies, MCP resources & prompts, local web review, multi-collection support, and optional Ollama hybrid search.**

- **Zero runtime npm dependencies**: moved `@cloudflare/workers-oauth-provider` into `devDependencies` (local mode has no runtime dependencies at all).
- **Fixed `docs/demo.svg`**: widened viewBox to `860` so right-edge text never clips.
- **MCP Resources and Prompts** (local and cloud):
  - `resources/list` (`memory://<collection>` in Markdown), `resources/templates/list` (`memory://<collection>/<fact_id>` in JSON), and `resources/read`.
  - `prompts/list` and `prompts/get` for `memory-context` (optional `collection`, optional `topic`) and `propose-memory` (required `note`, optional `collection`).
- **Multi-collection local setups & 7-day proposal TTL**:
  - `--collection shared,project` (up to 8 collections) in `serve`, `config`, `instructions`, and automatic collection discovery across `review`, `status`, `facts`, and `search`.
  - Local proposals now remain valid for 7 days (cloud stays 24 hours unless overridden).
- **Owner CLI upgrades & ephemeral local web review**:
  - `set <id> <text>` (`--source`, terminal-only) and `history <id>` (all recorded versions in order).
  - `[e]dit` in `review` opens `$VISUAL` / `$EDITOR` for multi-line editing when set, with terminal prompt fallback.
  - `review --web` (`--no-open`) starts an ephemeral `127.0.0.1` browser review UI with single-use bootstrap token, `HttpOnly; SameSite=Strict` cookie, dynamic SHA-256 CSP hash, and `Origin` + CSRF protection.
- **Optional local semantic and hybrid search via Ollama**:
  - `--ollama <model>`, `--ollama-host <url>` (loopback-only by default; `--allow-remote-ollama` opt-in), and `shared-memory reindex`.
  - Stores chunked embeddings in `local_memory_vectors` inside the same SQLite file, reuses canonical retrieval/versioning, and degrades cleanly to BM25 (`degraded: true`) when Ollama is offline.

- Local SQLite requires Node 22.16+ on 22.x, 23.11+ on 23.x, or 24+. The CLI checks this before opening the database.
- Exact ID matches take priority across collections. Owner commands discover collections beyond the eight allowed in a single client grant.
- Review shows validity dates, validates edits and reports approvals that could not be saved. Owner writes use independent request IDs.
- Concurrent clients preserve active indexing jobs. Ollama requests reject redirects and time out after 10 seconds. Search refreshes vectors when their width or the reported model digest changes.

## 0.5.0 — 2026-12-13

**Local mode: the memory on your computer in two minutes, no account.**

- `bin/shared-memory.mjs`, a command-line program over the unchanged ledger:
  - `serve`: MCP over stdio on one SQLite file. Several assistants, one process each, share the file (WAL, busy timeout).
  - `review`: approve, edit in place (`[e]dit`), or reject in an interactive terminal. Shows the proposer, the source and the exact text, and a
    correction next to the current text. `review --all` prints every proposal in full, then approves only those.
  - `config <client>`: ready-to-paste setup for Claude Code, Claude Desktop, Cursor, Codex, OpenCode, Antigravity and
    generic JSON, with absolute paths and the stable Node path.
  - `instructions`: a block for `AGENTS.md` / `CLAUDE.md` on when to propose and what never to save.
  - `import file.md` (markdown to proposals), `export --format markdown|json`, `facts`, `search`, `status`, `purge`.
- `engines.node` widened to `>=22.13.0` and verified alongside Node 24 in Ubuntu CI.
- The assistant's identity holds no approval scope, and the server has no approve, purge or export tool. `review` and
  `purge` refuse to run without a terminal. This does not stop a process that runs as you; see [local mode](docs/local.md).
- Text from an assistant is stripped of terminal control and bidirectional-override characters before it is shown.
- `npm run init` writes `config/worker.local.json` for your own account and prints the remaining steps. Offline: it never
  contacts Cloudflare, reads a secret or deploys.
- `search_facts` locally defaults to `lexical`; `index_status` is `indexed` because nothing is waiting for an index.
- `initialize` reports server version 0.5.0. The cloud Worker is unchanged apart from an optional `approvalHint` used
  only by local mode.
- README rewritten around the two-minute start, the honest limits and the local/cloud comparison, in English and Italian.

## 0.4.0 (v2) — 2026-12-06, plus measurements to 2026-12-08

- Measured hybrid search: exact ID, BM25, embeddings and hybrid on 54 fictional questions, `npm run eval`, checked in CI.
- IDs inside questions; an `exact` search mode; a visible `degraded` fallback.
- Prompt-injection and approval-flow tests end to end through MCP.
- Two embedding models compared; BGE-M3 measured locally from its official ONNX export.
- Wilson intervals and paired results; a frozen fictional v3 corpus with an owner-reviewed holdout of 40 questions and a
  scale test with 500 synthetic distractors, reported with their limits.

## 0.3.0 — 2026-11-09, initial public release

Cloudflare Workers + D1 service with owner review, a local demo, optional MCP OAuth for remote clients, bearer tokens that
expire after 30 days, review sessions of 12 hours, OAuth consent with minimal scopes, an offline configuration check
(`npm run doctor`), encrypted D1 backups and a repeatable search comparison.
