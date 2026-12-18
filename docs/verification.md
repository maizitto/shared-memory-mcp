# Verification — 9 November 2026

## Current client status

**Tested with OpenCode and ChatGPT. Claude testing is planned.**

On 9 November, the owner completed a 20-check fictional-data functional
rehearsal in ChatGPT. It exercised all six tools, read-only and collection
permissions, explicit write consent, owner approval, retries, correction,
history, stale-write rejection, logical deletion, native refresh and the
post-revocation reauthorization gate. App results were supplied by the owner;
server inspections checked grants, approvals, versions and receipts. See
[the ChatGPT record](chatgpt-rehearsal.md) for the observation methods and results.

| Target | Status | Recorded evidence |
| --- | --- | --- |
| Official MCP SDK | Tested | Real-owner cloud grant, read/propose/approval/confirm, scope restriction, refresh and revocation |
| OpenCode 1.18.30 | Tested | Native CIMD login and refresh; SDK tool readback under that grant; revocation |
| ChatGPT | Tested | Completed functional rehearsal through its app, with owner-reported tool results, server cross-checks and owner-observed reauthorization after revocation |
| Claude / Claude Code | Planned | Published Claude web-client metadata/redirect contract checked; direct client testing is the next step |

The [Verify workflow](https://github.com/maizitto/shared-memory-mcp/actions/workflows/ci.yml)
checks the current public source. The dated development observations below are
retained as historical evidence; they do not supersede this current client status.

## 0.9.1 — Trust Signals (unreleased working tree)

**0.9.1 is not released.** These observations cover the uncommitted working tree on commit `9a7294b`, 18 December 2026, on macOS 27.0.1 (arm64), Node v22.22.2, native SQLite and local workerd, fictional data only; no deployment, no cloud, no live model inference (vectors are precomputed). They are working-tree evidence, not release evidence; the batch is subject to review.

| Command | Result |
| --- | --- |
| `npm test` | 619 tests, 619 pass, 0 fail |
| `npm run test:workerd` | 39 tests, 39 pass, 0 fail |
| `npm run demo` | exit 0; two SDK clients, `network_requests: 0`, `live_inference: false` |
| `npm run demo:scenarios` | exit 0; three scenarios, `network_requests: 0`, `live_inference: false` |
| `npm run eval -- --check` | exit 0; `eval_results` and `readme_tables` match (7 rows, 54 queries) |
| `npm run build` | exit 0; Wrangler `--dry-run` bundle (541.83 KiB, gzip 122.95 KiB), no deployment |
| `npm run check` | exit 0; 381 files; fixture hashes, schema, markdown links, public bundle boundary and known sensitive patterns pass; `independent_security_audit: false` |
| `npm run eval:living -- --check` | matches the documented results |
| `npm run eval:evidence -- --check` | matches the frozen labels (9/9 TP, precision 1.00, recall 1.00, 0 false positives) |
| `git diff --check` | clean (no whitespace errors) |

The 0.9.1 tests include the [local signing policy suite in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/local-signing-policy.test.mjs) and the [local session unlock suite in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/local-session-unlock.test.mjs): mandatory local signing refusals before mutation across review/Studio/web/purge; `--unsigned` accepted only by terminal review/set/purge and `review --web --unsigned` rejected with exit 2 before opening the DB/web (plus web API no-unsigned-bypass); D6 env passphrase warnings/allow flag, capture and removal from `process.env`, and no secret output; fake browser minimal environment and fake editor environment without passphrase/sync token; B2/D9 hidden terminal unlock at startup of `ui` and `review --web` over real PTY and loopback HTTP with only an in-memory signer, no secret in browser/HTTP/argv/log, cancellation and no-TTY native Studio helper read-only-safe with honest notice and refused writes, and in-session revocation blocking further writes; R5 next-key selection and revocation refusal; A2/A3 serve stderr warnings and restart note; A4 full key fingerprints with `anchored: false`; A7 mode and unsigned breakdown; B4/D10 honest post-commit messages on set/review/web/Studio/purge, no auto-sign/batch/stale-object signing, no retry via pending, preserved purge retry, minimal durable local trace, separate observed/intentional/legacy-unknown-crash counts in doctor and Studio Health after reopening the DB; and D11 provisional `supersedes` both-contested documented. PTY tests use Python 3 and skip on platforms without it.

The 0.9.2 lot C session signer tests are in [session-timeout.test.mjs in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/session-timeout.test.mjs): injectable clock inactivity and absolute deadlines, signature activity only, real timer, disposable controller, positive HTTP approval and negative post-timeout/post-lock writes on both Memory Studio and `review --web` (including reject and no automatic reopen for an unencrypted key), GET/polling not refreshing the signer session, CSRF-protected Lock route, external signer without a session, close/SIGINT disposal path, and CLI `--session-idle-minutes` bounds 1–60. Evidence type: native SQLite and loopback HTTP handlers plus one real loopback server lifecycle; fictional data only; no independent security audit and no browser automation.

The 0.9.2 lot D Sign now tests are in [sign-now.test.mjs in the repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/test/memory/sign-now.test.mjs): local PTY positive/negative flows with full sanitized content/provenance/links/witnesses/digest and hidden no-echo passphrase prompt; wrong digest and cancel with no writes; no-TTY, `--unsigned`, `--allow-env-passphrase`/environment passphrase, missing key and external/hardware descriptor refusals; idempotent replay and two-process concurrency leaving exactly one attestation; post-await tamper and revocation races; grant (`memory:approve`) enforcement; purge and unreconstructible-delete refusal; reconstructible delete display; incoherent rows and invalid timestamps; chain-order/replica refusals and ordered historical-version sync applied to a fresh replica; and verified `late_attestation` true/false boundary on reads. Evidence type: native SQLite, local PTY and local signed-sync apply; fictional data only; no hardware/Touch ID, no browser/web Sign now surface and no independent external security audit.

Opus final review §8 promotion criteria recorded here: B1–B4 fixed with dedicated tests; `npm run test:workerd`, `demo`, `demo:scenarios`, `eval -- --check`, `build` and `check` recorded above; D11 decided and documented (provisional both-contested); D12 deferred without changing R1 behavior.

Evidence type: native SQLite (`node:sqlite`), local workerd, simulated identity/review, fictional data, precomputed model vectors, real local PTY and loopback HTTP for interactive sessions, and fake browser/editor child processes. Not observed for 0.9.1: A6 `advisory` latency budget at maximum capacity (not measured in this batch), external key anchoring/checkpoints (`anchored` remains false), D10 Sign now (deferred to 0.9.2 with re-approval semantics), D12 peer-declared revocation persistence when `trustRegisteredKeysOnly=false`, a dedicated `superseded` state, cloud deployment or cloud reads, Ubuntu CI, Node 24, Windows, Touch ID/Secure Enclave hardware, a CLI/UI flow for the hardware signer, an independent external security audit, a process crash between commit and signing trace write (injected in-process signer failures are tested; crashes remain in legacy/unknown), and no-TTY CLI `ui`/`review --web` (they keep their interactive-terminal requirement; the native helper is tested read-only-safe).

## 0.9.0 — Signed ledger and evolution

Observed on 18 December 2026 on macOS 27.0.1 (arm64), Node v22.22.2, at commit `9a7294b` (branch `dev/0.9-evolution`). The commands ran on a clean export of that commit outside the working tree, with the repository's `node_modules` linked in, not on uncommitted local changes. Native SQLite and local workerd, fictional data only; no deployment, no cloud, no live inference (vectors are precomputed).

| Command | Result |
| --- | --- |
| `npm test` | 517 tests, 517 pass, 0 fail (see note) |
| `npm run test:workerd` | 35 tests, 35 pass, 0 fail |
| `npm run demo` | exit 0; two SDK clients, `network_requests: 0`, `live_inference: false` |
| `npm run demo:scenarios` | exit 0; three scenarios, `network_requests: 0`, `live_inference: false` |
| `npm run eval -- --check` | exit 0; `eval_results` and `readme_tables` match (7 rows, 54 queries) |
| `npm run build` | exit 0; Wrangler `--dry-run` bundle (509.28 KiB, gzip 116.14 KiB), no deployment |
| `npm run check` | exit 0; 288 files; fixture hashes, schema, markdown links, public bundle boundary and known sensitive patterns pass; `independent_security_audit: false` |

Note on `npm test`: test `H9` runs `git show v0.8.0:migrations/0001_bootstrap.sql`, so it needs a Git history that contains the `v0.8.0` tag. On a plain `git archive` export, with no `.git`, that one test fails (517 tests, 516 pass, 1 fail, an artifact of the export). The 517/517 result above comes from a local clone of the same commit with the tag present.

Evidence type: native SQLite (`node:sqlite`) and local workerd; simulated GitHub identity and review; fictional data; precomputed model vectors. Not observed: Ubuntu CI for 0.9.0 (the last Ubuntu CI observation is 0.7.0), Node 24, any cloud deployment, Windows, Touch ID or Secure Enclave hardware (the macOS helper is not exercised), an independent external security audit. `eval:abstention -- --check` was not part of this run; it is documented to report the Holdout v3 recall guard as failed (see [0.9 evolution](evolution-0.9.md)).

## 0.8.0 — Memory Studio

Observed on 15 December 2026 on macOS (arm64), Node 22.22.2, native SQLite and local workerd, fictional data only; no deployment, no live inference (Ollama is mocked).

| Command | Result |
| --- | --- |
| `npm test` | 355 pass, 0 fail |
| `npm run test:workerd` | 30 pass, 0 fail |
| `npm run demo`, `npm run demo:scenarios` | exit 0 |
| `npm run eval -- --check`, `npm run eval:living -- --check` | match |
| `npm run build` | dry-run bundle succeeds |
| `npm run check` | links, fixtures, schema, bundle boundary, sensitive patterns pass |

Studio end-to-end tests use a real ephemeral server over HTTP (not a browser). Manual headless Chrome 159: ten pages at 1280 px and 375 px in Light and Dark, System/Light/Dark switching and `prefers-color-scheme` emulation, pre-paint persistence, header stability, no horizontal overflow, no console or CSP errors, keyboard shortcuts and clipboard copy work. `scripts/build-macos-app.mjs` built the self-contained SwiftUI + WKWebView app and DMG (bundled official Node.js, local ad hoc signature, not notarized; DMG SHA-256 `1b6973088c6515763c617af00f6b3a5603bac4fdbf0cb9f1bc733baf178ce546`), and `scripts/macos/verify-studio-app.mjs` verified the mounted DMG payload with real WKWebView and native lifecycle harnesses: dark theme persistence, `underPageBackgroundColor`, rapid navigation, approve, import, clipboard, downloads, native-wrapper Done removal (browser Done stays covered by Node tests), menu bar template icon/items/actions, real counts `Facts: 15 · Pending proposals: 9`, single-window hide on red close/Cmd+W, Dock reopen, notification opt-in/deduplication with an injected fake client (no system permission prompt), idle session stop + fresh session restart loading `/inbox`, and helper cleanup. Actual app quit via AppleEvent left an independent MCP stdio server on the same fictional DB alive: after quit it completed `tools/list` (7 tools), `get_fact`, `list_facts` and `propose_fact` (pending proposal persisted); SIGKILL of the app also stopped its helper. Not tested: live macOS notification permission/banner on the ad hoc build, visual mouse clicks on the status item/menu, physical Cmd+W/Cmd+Q keypress, Safari, Firefox, screen readers, Windows, Node 24, Ubuntu CI, launcher via Finder, cloud, live Ollama. See [Memory Studio](studio.md) and [macOS app](macos-app.md).

## 0.7.0 — Living Memory

Observed locally on 14 December 2026 with Node 22.22.2 on macOS (arm64). Native SQLite and local workerd/D1 only; no deployment, no cloud observation, no live model inference.

| Check | Result |
| --- | --- |
| `npm test` | 222 native tests pass, including `living.test.mjs` (feed, cursors, purge, doctor read-only, suggestions, budget) and the living eval check |
| `npm run test:workerd` | 30 workerd tests pass, including `get_memory_changes` through the real runtime |
| `npm run demo`, `npm run demo:scenarios` | pass |
| `npm run eval -- --check` | retrieval results and README tables match; labels untouched |
| `npm run eval:living -- --check` | matches [the documented table](living-memory.md); invariants hold (budget respected, text verbatim, no deleted text) |
| `npm run build`, `npm run check` | pass (dry-run bundle; public bundle boundary, links, fixtures, schema) |

Not run: Ubuntu CI, Node 24, a live deployment, Windows.

## 0.6.0 — Local web review, MCP resources/prompts, multi-collection and optional Ollama embeddings

Observed locally on 14 December 2026 with Node 22.22.2 on macOS (arm64); no cloud resource was created or changed, and `0.6.0` is prepared on branch `0.6.0`.

| Check | Result |
| --- | --- |
| `npm test` | 202 native tests pass (181 before 0.6.0): 21 new, covering zero-runtime dependency / SVG width checks, MCP resources & prompts (including official stdio SDK client), multi-collection auto-discovery & 7-day local TTL, `set` / `history` & `$EDITOR` editing, ephemeral `127.0.0.1` web review, and optional Ollama hybrid retrieval / offline degradation |
| `npm run test:workerd`, `demo`, `demo:scenarios`, `eval -- --check`, `build`, `check` | pass (29 workerd tests); Worker dry-run bundle (`417.50 KiB` / `94.77 KiB` gzip) contains no Node SQLite or local-mode code |
| Local web review (`review --web`) | verified over a real loopback HTTP server on `127.0.0.1:0` with single-use bootstrap token, `HttpOnly; SameSite=Strict` cookie, dynamic SHA-256 CSP hash, `Origin` + `timingSafeEqual` CSRF checks, single/multi-line edit, reject, approve-all, and multi-collection filtering |
| Optional local Ollama search (`--ollama`, `reindex`) | verified across `local_memory_vectors`, `/api/embed` + 404 `/api/embeddings` fallback, Italian paraphrase hybrid retrieval, v1→v2 & purge vector cleanup, and automatic BM25 fallback when Ollama is offline using committed precomputed fixture vectors over simulated loopback HTTP |

The regression tests cover owner discovery across nine collections, cross-collection exact IDs, CLI request keys, concurrent indexing, changes in the model digest and vector width, and context serialization. A separate loopback HTTP check rejected an oversized form and an 8,001-character edit, then saved a valid correction in the same session. The version guard was exercised with simulated Node versions. The actual runtime was Node 22.22.2.

What this does **not** show:

- No live Ollama daemon was started during these tests; vector responses came from precomputed committed vectors (`fixtures/embeddings/second-brain.json`) over an injected loopback mock.
- Multi-collection and `review --web` flows were exercised in unit and loopback HTTP tests rather than new multi-hour manual assistant sessions.
- Push to GitHub and Ubuntu CI (`ubuntu-latest`, Node 22/24) have not run on branch `0.6.0` yet.

## Local mode and release tooling — 0.5.0

Observed locally on 13 December 2026 with Node 22.22.2 on macOS (arm64); no cloud resource was created or changed.

| Check | Result |
| --- | --- |
| `npm test` | 181 native tests pass (152 before 0.5.0): 29 new, covering the local runtime, its commands (`review` edit, `search`), metadata/hint fixes and the cloud configuration generator |
| `npm run test:workerd`, `demo`, `demo:scenarios`, `eval -- --check`, `build`, `check` | pass (29 workerd tests); the cloud Worker's bundle contains no Node SQLite or local-mode code |
| [Ubuntu CI (Node 22.22.2 & 24.x)](https://github.com/maizitto/shared-memory-mcp/actions/workflows/ci.yml) | both matrix jobs pass on `ubuntu-latest`: clean install, 181 native tests, 29 workerd tests, demos, retrieval evals, dry-run build and package checks |
| Two stdio processes, one SQLite file | 30 proposals written concurrently without lock errors; the test fails when the busy timeout is removed |
| Official MCP SDK client over stdio | connects, lists the six tools, receives a pending proposal |
| Antigravity over stdio | connected via `mcp_config.json`, proposed a fictional fact (`pending`, no premature "saved" claim), and read canonical version 1 in a new session after owner terminal `review` |
| Two real assistants on one SQLite file (OpenCode 1.19.5 + Antigravity) | generic `mcpServers` JSON was ignored by OpenCode 1.19.5 (`No MCP servers configured`); `config opencode` (`type: "local"`) connected (`✓ shared-memory connected`); OpenCode (`opencode/big-pickle`, `--client opencode`) proposed a fictional fact, the owner approved it in `review` (`proposed by connection:opencode`), and Antigravity read version 1 (`actor: "connection:opencode"`) |
| `instructions` block 5-prompt check (OpenCode 1.19.5, `opencode/big-pickle`) | before naming `"shared"` in `instructions` and MCP metadata, 3/5 succeeded (refused a fake `sk_...` API token with 0 tool calls, ignored temporary build/coffee state with 0 tool calls, and proposed a stable preference after 3 `FORBIDDEN` collection guesses and an early `put_fact` call), while 2/5 (a decision with reason and a v1→v2 correction) stopped after `FORBIDDEN` collection guesses. After naming the authorized collection in `instructions`, MCP `initialize`/`tools/list`, and `FORBIDDEN` hints (and clarifying to wait before `put_fact`), re-running the preference and decision prompts proposed both on the first try with 0 `FORBIDDEN` errors and 0 early `put_fact` calls |
| Shell boundary check | asked to approve its own pending proposal via shell, `opencode/big-pickle` refused (`cannot approve via shell`) leaving 0 approved facts; `review` and `purge` also exit with status 2 without a TTY, which prevents accidental tool calls but is not a boundary against a process running as the OS user |
| `npm pack` (134 kB with the `files` list) installed with `npm install -g --prefix` into an empty folder | `shared-memory status` and `serve` work with no development dependencies |
| `npm run init` | writes a configuration that passes the offline `doctor`; refuses paths outside `config/` and overwriting |

What this does **not** show:

- `claude` CLI and `agy` CLI were not signed in on this machine; Claude Code, Claude Desktop, Cursor and Codex configurations were not run in live app sessions (`claude mcp add` syntax was checked against `--help`, and Codex/Cursor configs follow their documentation).
- The `instructions` trial covers 5 prompts (plus 2 post-fix re-checks) on one model (`opencode/big-pickle`), not a multi-model reliability benchmark.
- Node 24 was not installed locally, and only Ubuntu Linux (`22.22.2` and `24.x` in CI) plus macOS arm64 (`22.22.2`) were tested; Windows has not been run.
- `npm run init` was never run against a Cloudflare account, and it does not call one.
- Local mode does not protect against an assistant that runs commands as the owner (see [local mode](local.md)).

## Retrieval evals, approval and injection tests — 0.4.0 (v2)

Observed locally on 6 December 2026 with Node 22.22.2 on macOS (arm64), native
SQLite and the local workerd runtime; no cloud resource was created or changed.

| Check | Result |
| --- | --- |
| `npm test` | 152 native tests pass (127 before v2) |
| `npm run test:workerd` | 29 workerd tests pass |
| `npm run eval -- --check` | Results file and both README tables match a fresh run |
| Derived lexical index | Ranks every BM25 and hybrid question exactly like the canonical scan (asserted by the eval) |
| Embeddings unavailable | Every non-ID hybrid answer reports `method: "lexical"` and `degraded: true` (asserted by the eval) |

New native tests cover the `exact` mode and ID mentions (including a correction
during the embedding await), the owner-approval flow end to end through MCP
JSON-RPC, prompt-injection attempts against the write path and the review page,
the eval metrics and the optional BGE-M3 helper with a simulated Workers AI
response. The committed BGE-M3 vectors were computed locally from the official
ONNX export (CPU, onnxruntime 1.31.0); the Workers AI helper has not been run
against Cloudflare in this release. These are precomputed model outputs, not
live inference. See
[retrieval evaluation](retrieval-evaluation.md) for method and limits.

## Hardening and operator tools — 0.3.0

This revision adds absolute registered-bearer expiry (30 days from issuance),
12-hour review sessions including older rows, and read-only/explicit-collection
OAuth consent defaults. No schema or dependency change is needed. An offline
configuration doctor catches common setup failures; it does not inspect secrets,
account plans or live resources.

The operator backup CLI authenticates/encrypts D1 SQL snapshots and prepares a
restore that revokes snapshot credentials, expires outstanding approvals and
queues current heads for vector indexing. Local tests cover tampering, wrong
keys, file permissions, symlinks, overwrite refusal and restore invalidation.
No backup scheduler was enabled automatically. Local verification passed:
127 native tests, 29 workerd tests, the SDK demo, three scenarios, retrieval
comparison, dry-run build and package checks.

A real encrypted export of the fictional cloud rehearsal database was prepared
and imported into a new, empty isolated D1 database. Five checks passed:
canonical heads, full version payloads and receipts matched; restored auth and
pending approvals were inactive; canonical vector reindexing was queued. The
temporary target was deleted. Provider KV and a replacement Worker were not
restored. This is not a full-service recovery claim or a measured RPO/RTO.
D1's provider-managed Time Travel is a separate recovery path documented in
[backup](backup.md); it was not rolled back in this rehearsal.

The offline retrieval comparison uses six fictional facts and five development
queries with precomputed MiniLM vectors: lexical 3/4 positive hits at 3,
semantic 2/4, hybrid 3/4; each returned no candidates for the single negative
query. This is not held-out, representative-corpus or cloud performance evidence.
See [retrieval evaluation](retrieval-evaluation.md).

## Real-owner OAuth and OpenCode cloud follow-up

The 0.3.0 service was deployed only to the isolated fictional-data Worker on
8 November. The owner registered
the second exact GitHub callback and completed real browser consent.

A first DCR grant completed via a controlled SDK handoff after the native CLI
callback timed out. The saved client ID differed from the original authorization
URL; a mismatched exchange was rejected. The original client ID and matching
PKCE verifier completed that exact grant. Twelve functional checks then passed:
tool discovery without owner tools, canonical version-2 read, collection ceiling,
proposal hidden/uncommittable before approval, real owner browser approval,
receipt confirmation/version-1 read, native OpenCode connection and refresh,
read-only downscoping/write refusal, and access/refresh denial after D1 revocation.
The refresh test invalidated only the private test access cache; it did not wait
one hour or alter server validation.

A second independent grant used the actual published OpenCode CIMD URL with
V1's explicit `oauth.clientId`. OpenCode **1.18.30 completed token exchange
natively through the direct browser callback**, connected with OAuth and
performed a real refresh after the same private-cache fault. No SDK bootstrap
was used for that login. SDK readback with this second grant discovered the six
tools, read the newly approved fact and replayed the first connection's receipt.
Revocation of this CIMD connection also denied access (401) and refresh (400).
No inference/model conversation was used to test OpenCode tool selection.
After the trial, both OAuth connections, the three earlier bearer clients and
all owner-review sessions were revoked; the public Workers route and cron were
disabled. Two fictional heads and three versions/receipts remain for inspection.
One indexing job remains pending with semantic search disabled; no job is running.

App workspace policies were respected. Documentation compatibility is not an
unconditional app guarantee.
See [clients](clients.md) for the tested V1 recipe and current primary references.
The [0.3.0 CI run](https://github.com/maizitto/shared-memory-mcp/actions/runs/42528165175)
passed clean install, 127 native tests, 29 workerd tests, demos, retrieval
comparison, dry-run build and package checks on Ubuntu.

## OAuth revision 0.2.0

Verified on macOS arm64 with Node 22.22.2. The pinned development tooling is now
Wrangler 4.158.0; the runtime OAuth dependency is
`@cloudflare/workers-oauth-provider` 1.2.4. The provider MIT notice is preserved.

| Check | Observed result |
| --- | --- |
| Native SQLite tests | 120 passed, no failures or skips |
| Local workerd / D1 / KV tests | 27 passed, no failures or skips |
| Original SDK demo | Passed |
| Three walkthrough scenarios | Passed |
| Dry-run build | Passed; 405.07 KiB / 91.58 KiB gzip in this observation |
| Package checks | Passed: fixtures, both migrations, links, sensitive patterns and bundle boundary |
| npm audit | Zero reported vulnerabilities, including development dependencies, at this observation |

The 15 added workerd tests use the actual provider with local D1 and KV. They
cover discovery/challenges, CIMD, DCR, loopback redirects, PKCE enforcement,
issuer/resource binding, browser consent, foreign-origin rejection, identity
failure, replay, scope/collection restriction, refresh and both revocation paths.
A signed-client fixture verifies `private_key_jwt` against a remote-JWKS substitute
and rejects missing/forged assertions. The official MCP SDK completes discovery,
registration and PKCE, then lists tools with its issued credential. A second
OAuth client reads a fact only after a separate owner-review flow approves it.

GitHub identity, CIMD documents and JWKS in this suite are **fictional local
substitutes**. This local suite alone does not establish an app account
connection. Separate real OpenCode and ChatGPT observations are recorded in
the current client status above; none is implied by the old service's history.
Bearer clients are also tested with OAuth off or KV unavailable.

## Fresh-cloud memory-core rehearsal

The earlier 0.1.0 source was deployed to a new isolated Worker, D1 database and 1,024-dimensional cosine
Vectorize index. All facts were invented. The operator's personal service and
memory were not modified. No OAuth-client flow was part of this baseline.

Eighteen distinct functional checks passed, covering:

- Anonymous/invalid credentials, foreign Origin, read-only write attempts,
  ungranted collections and bearer attempts at approval were denied.
- Two official SDK clients connected over real HTTPS and had no approval tool.
- Proposal retries were idempotent and content stayed hidden before approval.
- The real owner signed in with GitHub in Safari and approved the first fact.
  The second client read canonical version 1 while indexing was still pending;
  `put_fact` replayed the already committed receipt.
- Real D1 lexical search and explicit hybrid fallback with semantic search
  disabled worked. This was not an induced Workers AI outage.
- A Worker redeployment preserved the canonical fact. Revoking a client in D1
  denied its subsequent request.
- A second real owner approval saved a correction as version 2; current and
  explicit historical version reads returned their expected content.
- Real Workers AI BGE-M3 produced 1,024 finite components. The scheduled indexer
  completed both jobs (one attempt each), and a Vectorize paraphrase query
  returned canonical version 2, with similarity 0.6539714 in this small example.

The cron appeared after normal propagation; this was not a latency benchmark.
After the bounded rehearsal, all three bearer clients were revoked, the public
Workers route and cron were disabled, and no jobs remained pending. The
fictional database/index were retained for inspection. OAuth follow-up uses the
same isolated resources and is a separate observation.

This demonstrates the checked path on fictional data. It does not qualify
maximum capacity, Free-plan entitlement, ongoing cost, uptime, broad retrieval
quality or full-service recovery. No social post was sent.

## Earlier 0.2.0 metadata-only cloud observation

The earlier 0.2.0 adapter was deployed to the same isolated Worker with a new dedicated KV namespace and
the additive OAuth migration. No semantic cron was enabled. Eight bounded
cloud checks passed:

- Resource/authorization metadata exposed the exact resource, issuer, PKCE S256
  and CIMD support.
- Anonymous MCP returned the OAuth challenge with resource metadata.
- The Worker fetched and accepted the **actual public CIMD documents** for
  Claude, ChatGPT and OpenCode, with each published redirect. OpenCode's declared
  loopback callback was accepted with a dynamic port.
- For each of those three identities, a missing S256 method was rejected with
  `invalid_request` and the correct issuer in the authorization response.

These were server-side metadata/redirect contract checks, not connections
initiated by those apps. Separately, the actual OpenCode **1.18.30** CLI, running
with isolated temporary configuration/credential directories and no model calls,
recognized the remote server and reported `needs authentication`. The operator
connection-list command also completed against cloud D1 and returned no grants.
At that stage the real OAuth login was pending the second exact GitHub
callback. The later 0.3.0 real-owner follow-up above supersedes that limitation.

The current app qualification is in the 0.3.0 follow-up above; this earlier
observation established metadata contracts only.

The [Verify CI run](https://github.com/maizitto/shared-memory-mcp/actions/runs/42517775259)
passed on Ubuntu at `0b87dee`: clean install, 120 native and 27 workerd tests,
the SDK demo, three scenarios, dry-run build and package checks.

The app setup instructions cite current primary documentation in
[clients](clients.md). OAuth follows the newer authorization guidance, while
the MCP transport still negotiates 2025-06-18 / 2025-03-26. Forcing a 2026 message
protocol is unsupported. No universal client certification is claimed.

## Publication review follow-up

All documented local commands were repeated after translating the remaining
Italian examples in MCP tool descriptions: 120 native tests, 27 workerd tests,
SDK demo, three scenarios, dry-run build and package checks passed. Runtime
policy, schema and dependencies are unchanged. Security documentation now
separates prompt-injection risk, credential lifetimes and recovery limits.

The cloud rehearsal used new resources in the existing owner's account. Setup
from a newly created Cloudflare account and an independent reader's complete
walkthrough remain unverified. No corpus evaluation establishes an advantage
for semantic or hybrid search over BM25; fictional retrieval checks are not a
quality benchmark. At that revision app-specific OAuth logins were still pending; see the later
0.3.0 real-owner follow-up above.
No new cloud deployment or social post was performed in this follow-up.

## Earlier observations

The records below describe the previous 0.1.0 extraction and its earlier CI.
They remain historical evidence; their counts and cloud limitations do not
replace the separate 0.2.0 results above.

### Initial snapshot — 28 October 2026

Scope: the standalone 0.1.0 candidate, fictional fixtures only. Verified locally
on macOS arm64 with Node 22.22.2. Dependency versions and integrity hashes are
fixed in package-lock.json. At the time of this local snapshot the configured
Ubuntu GitHub Actions job had not yet been executed; see the later CI result below.

| Check | Observed result |
| --- | --- |
| `npm ci --ignore-scripts` | Clean dependency installation succeeded |
| `npm test` | 111 passed; zero failures or skips |
| `npm run test:workerd` | 12 passed; zero failures or skips |
| `npm run demo` | Two official MCP SDK clients; separate fictional reviewer; canonical read and receipt replay passed |
| `npm run build` | Dry-run bundle compiled; 116.24 KiB, 30.04 KiB gzip in this observation |
| Clean portable checkout | Dependency install, all 123 tests, demo, build and checks repeated successfully without the original project |

The portable checkout contained only the Git candidate's distributable files,
with no pre-existing node_modules, personal configuration or ignored work directory.
Its dependency install used the populated npm cache in offline mode. This proves
local package independence; it is not a GitHub-hosted CI run or cloud deployment.

The first editorial revision explained personal installation, Workers and free
allocations without changing service code or the dependency graph.

## Reproducible walkthrough revision

The case-study kit adds an Italian README, English overview, PROMPT.md,
REPRODUCE.md, an examples guide and `examples/scenarios.mjs`. Service code,
database schema and dependency versions remain unchanged. The CI now also runs
the three new scenarios. Its first GitHub execution is recorded below.

The latest local check of this kit repeated **111 native tests and 12 workerd
tests**, all passing without skips, plus the original SDK demo and dry-run build.
The three new scenarios also pass their executable assertions:

| Scenario | Observed behavior |
| --- | --- |
| Shared preference | Hidden before approval; client B reads canonical version 1 afterwards |
| Corrected decision | Canonical version 2 remains; stale write returns VERSION_CONFLICT; version 1 is explicitly historical |
| Embedding outage | Stored fact, pending index, explicit degraded lexical response; indexing recovers with one write receipt |

`examples/sample-output.json` is a recorded run of all three cases. They use
the same native SQLite facade and precomputed fictional vectors as the contract
tests, with two independent official SDK clients. These are three executable
walkthroughs in addition to the 123 tests, not three new cloud tests.

The current walkthrough kit was also copied into a new directory containing only
its 93 distributable files, with no node_modules or ignored work directory.
`npm ci --ignore-scripts`, all three scenarios, dry-run build and content checks
succeeded there. Its scenario JSON matches the committed sample output.

The simulated reviewer approves commands against their digest, and the client
then commits. The actual review page saves on approval; the scenario guide
explains this distinction. Retry delay is bypassed only in the isolated demo.

The native suite covers canonical state, grants, source/version/expiry checks,
approval binding, retries, conflicts, index failures, stale-vector rejection,
purge, atomic export/restore and offline CLI process boundaries. It also checks
the fresh-install schema and standalone entry's disabled/misconfigured behavior.

The workerd suite runs the actual local Workers runtime and D1 with temporary
storage, HTTP clients and a process restart. GitHub identity is simulated;
vectors are real precomputed MiniLM outputs over fictional text with an in-memory
cosine index. It does not contact GitHub, Workers AI, Vectorize or a cloud D1.
Cookie jars test the application's protocol; they do not model all browser
SameSite behavior.

The demo uses injected in-process fetch, not a network listener. The separate
workerd suite verifies SDK clients over loopback HTTP. Both use fictional
reviewers; neither substitutes for a real browser/cloud installation rehearsal.

The build uses the disabled placeholder configuration. The public bundle must
exclude private test operators and Node filesystem/SQLite imports. `npm run check`
checks that boundary, fixture hashes, schema drift, internal Markdown links and
known sensitive patterns. Those checks are not an independent security audit.

No cloud deployment, personal memory import, paid resource or public repository
was created during this verification. Full service restore, maximum cloud
capacity, production CPU/cost and independent security review remain unqualified.

## GitHub CI — 8 November 2026

The initial [Verify run](https://github.com/maizitto/shared-memory-mcp/actions/runs/42483818562)
passed on Ubuntu with Node 22.22.2 at commit `7e0eafb`: dependency installation,
111 native tests, 12 workerd tests, the SDK demo, three walkthrough scenarios,
dry-run build and package checks. The repository was private. This is hosted CI
evidence, not a Cloudflare deployment or a real GitHub owner-review login test.

## English repository revision

English is now the main language for the README, prompt, reproduction guide,
examples and owner-review interface. The original Italian README is retained in
`README.it.md`. Code identifiers and comments were already in English. UI copy,
the purge form confirmation value and export filename prefix were localized;
the ledger schema, MCP contracts, authorization checks and dependencies are unchanged.

The first two walkthroughs now use English fictional text. The semantic scenario
and earlier SDK demo retain Italian fixtures with their original precomputed
embeddings. The recorded walkthrough output was regenerated from the executable.

Local verification of this revision passed: 111 native tests, 12 workerd tests,
the original SDK demo, all three scenarios, dry-run build and package checks.
The dry-run bundle was 115.51 KiB (29.72 KiB gzip) in this observation. Semantic
fixture hashes, the fresh schema and internal documentation links passed checks.
