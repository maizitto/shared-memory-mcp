# Verification

## Plugin for Claude Code, Codex and Antigravity, 2026-12-26

Evidence type: real client programs on one macOS arm64 computer, with temporary settings, databases and fictional notes.
Installs came from a local copy of the repository, not from GitHub.

- **Claude Code 2.1.358:** the plugin and its marketplace passed `claude plugin validate --strict`; the install succeeded and
  the server connected with its 7 tools. The runs with a model used a copy of the plugin loaded with `--plugin-dir`, changed
  only to name a temporary database. With Claude Sonnet 5.6 and default permissions, one run each: asked how to run the
  tests of the fictional Aurora project, it answered `pnpm test` and cited the approved note that the hook had loaded;
  without the hook it searched the memory by itself and Claude Code asked for permission; told of a permanent team decision,
  it tried to propose the note and Claude Code asked for permission; an unrelated question caused no memory call. Print mode
  cannot grant permission, so no proposal was completed in these runs.
- **Claude Code, one interactive session, start to finish:** told of a permanent team decision, the assistant invoked the
  skill by itself (one permission), proposed the note, said it was not saved yet and gave the exact review command. The
  tester, itself an AI agent acting as the owner of fictional notes, approved in a separate terminal. The assistant then
  called `put_fact`, which asked for permission separately, and confirmed version 1. This session used the server text of
  1.5.0; the whole flow was not repeated with 1.5.1.
- **Codex CLI 0.179.0:** the marketplace and plugin installed, the skill was listed, and the server started and returned a
  fictional note. Codex listed the hook as untrusted, as it does until you review it, so Codex itself did not run it.
- **Codex with GPT-6-Luna:** the plugin's server was configured by hand for each run, not through the installed plugin.
  Asked to check shared memory, Codex read the note that Claude Code had proposed and cited its ID and version. Without
  being asked, it did not look: see the table below.
- **Antigravity CLI 1.6.4:** `agy plugin validate --strict` passed and the install succeeded. One interactive session with
  Gemini Helium (medium) loaded a copy of the plugin from the workspace, changed only to name a temporary database: it
  answered from the note the hook had loaded, with ID, version and source; told of a decision, it read the skill, asked for
  permission, proposed the note and gave the review command. That proposal was not approved. The copy installed with
  `agy plugin install` was not run in a session.
- **MCPB bundle:** the server starts from the unpacked bundle. It was not opened in Claude Desktop.

No test asked an assistant to approve its own proposal.

**What the 1.5.1 text changes, measured with Codex and GPT-6-Luna.** Codex shows the model only about the first 250
characters of a server's instructions. Small samples, one fictional project, an empty folder, account apps switched off:

| What the model received | Proposed a stated decision | Looked up a note it needed |
| --- | --- | --- |
| Server text of 1.5.0 | 0 of 3 | 0 of 3 |
| Server text of 1.5.1 | 2 of 4 | 0 of 6 |
| Server text of 1.5.1 and the session notes with their first line | 6 of 6 | 2 of 2 |

In the last row the question was about something the notes did not list, and three of the six proposals used a draft of
the first line with slightly different words. The notes were passed as developer instructions, because Codex's own hook
needs a review by its user. Without the hook, expect Codex to search files and not the memory unless you ask.

Adding the skill to the 1.5.0 text did not change that (0 of 3, with account apps on). This does not show that the skill is
useless in Codex: on this computer, with 38 skills, Codex listed all of them without their descriptions.

Limits seen in the same runs: in 2 of 8 proposals Codex printed a wrong review command, and in one of them it never gave
the right one, although the tool had returned it. These commands carried two long temporary paths; with the default
database the command has no `--db`. In Claude Code, 1 of 6 unrelated requests with the 1.5.1 text caused a
search (for a code style preference), against 0 of 4 with the 1.5.0 text.

## 1.5.0: built-in model for search by meaning, 2026-12-25

Evidence type: real model and real download on one macOS arm64 computer, Node 22.22.2, temporary databases and
fictional data. The automated tests use fake files and a fake model process.

- From the packed 1.5.0 archive installed in an empty folder, `embeddings on` downloaded all four pinned files from
  `registry.npmjs.org` and `huggingface.co`, checked them and indexed one fact in 19 seconds. A question in Italian found
  the note in English. `embeddings off --delete-files` removed the vectors and the files.
- Vectors computed by the WebAssembly runtime are close to, not identical with, the committed ones made with the native
  runtime (cosine 0.989 or higher on 833 texts). At equal thresholds recall@3 was the same or slightly better.
- The server process stayed under 60 MB; the model process peaked at about 970 MB and was gone after 60 seconds without
  requests, and within about a second when the server was killed.
- [Holdout results](retrieval-evaluation.md#local-search-with-the-built-in-model) and
  [LongMemEval-S retrieval](benchmarks.md) ran the shipped search path with the real model.

Not covered: Windows, Linux and x64 with the real model.

## 1.5.0: in-chat review dialogs and Codex session hook, 2026-12-25

Evidence type: live local clients, a probe server and a local fake model endpoint, with temporary databases and
fictional data, working tree after 1.4.0.

- Claude Code 2.1.358, interactive, real server: the dialog showed the full text. Approve saved version 1 and the
  assistant said so. Reject with a typed reason was recorded and the assistant did not retry. In print mode (`-p`) the
  client answered `cancel` by itself and the proposal stayed waiting.
- With a probe server, Claude Code showed at most 4 rows of a message and replaced the rest with `+N more lines`. The
  length limit of the dialog comes from this.
- Antigravity CLI 1.6.4 declared elicitation support and answered `cancel` in print mode. Its interactive dialog was
  not tested.
- Codex CLI 0.179.0 with the printed `config codex-hook` snippet, a path containing a space and an apostrophe and 40
  facts, against a local fake model endpoint (no real model, no account), with an isolated `CODEX_HOME`: the text
  arrived whole as a developer message and unapproved text was absent. An unreviewed hook did not run and showed no
  warning.

Not covered: Codex dialogs and desktop apps.

## 1.5.0: Google Antigravity CLI over stdio and session hook, 2026-12-25

Evidence type: live `agy` 1.6.4 print sessions (`-p`, model `gemini-helium-high`) on macOS arm64,
working tree after 1.4.0, temporary SQLite databases, fictional data, project-level `.agents/`
files only.

- Over stdio, with `.agents/mcp_config.json` and an allow rule limited to this server, the
  assistant proposed a fact, reported it as not saved and relayed the full review command.
- The proposal was rejected with a reason by a script calling the same `reject` function as the
  review. This stands in for the owner. A new session proposed the same text under another ID,
  received `previously_rejected`, reported the reason and said it would not retry under another ID.
- The unmodified output of `config antigravity-hook` for two collections, with a database path
  containing a space and an apostrophe, loaded both collections without an MCP server or a tool
  call. The answer cited fact IDs, version and source, said that one proposal waited for the owner,
  and the unapproved text was not in the answer. The database had been written by the 1.4.0 code.
- With a missing database the hook loaded an empty block and created no file.
- Format check: `SessionStart` ran in `-p` sessions; only `injectSteps` with `systemMessage`
  reached the model; plain text and `additional_context` were ignored without an error. Resuming
  the conversation did not run the hook again.

One run each. Not covered: Windows, the global hooks file, the Antigravity app and IDE, and other
models.

## 1.0.1: local Claude Code to Codex handoff, 2026-12-21

Evidence type: live local clients over stdio, a temporary SQLite database and fictional data, on macOS arm64
from the working tree after 1.0.0.

- Claude Code 2.1.354 (`claude -p`, Sonnet 5.6) called `propose_fact` for `aurora.package-manager`, reported it as
  not saved, and relayed the full review command.
- The proposal was approved with that `review` command in a pseudo-terminal driven by a script. This stands in for the
  owner; it also shows that a local process with shell access can operate the review.
- Codex CLI 0.179.0 (`codex exec`, read-only sandbox) called `list_facts` in a new session, suggested `pnpm test`, and
  cited the fact ID, version 1 and its source.

- In a separate session without the MCP server, the snippet from `config claude-code-hook` loaded the fact and Claude Code
  answered from it without calling a tool.

The server and hook were passed through one-off command options, not through saved client configuration. This was one run.
Not covered: installation through `npx`, Claude Desktop, Cursor, or the Claude cloud connector. Earlier sections describe the state at their own dates.

## 1.0.0 — released 2026-12-21

The operator accepted the agreed test coverage, including two local
substitutions for OpenCode and virtual-display testing for Ubuntu.
The detailed records below distinguish live runs, simulated identities
and operator confirmations. Commit `2c128e1` passed all ten local checks
in a clean clone and [CI on Node 22.22.2 and 24.x](https://github.com/maizitto/shared-memory-mcp/actions/runs/50755374602).
The [v1.0.0 release](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.0.0)
includes the verified macOS arm64 DMG, Ubuntu amd64 package, Node.js
tarball and SHA-256 checksums.

## Local release-readiness command

`npm run check:release-local` (`scripts/check-release-local.mjs`, unit-tested by
`test/memory/release-local.test.mjs` with a fake runner) is a local, source-only
verification aggregator. It never publishes, deploys, installs dependencies, signs or
notarizes, and it writes no report file into the repository. Its output is working-tree
evidence, not release evidence.

Prerequisites:

- Node matching `engines` (22.16+ / 23.11+), npm and Git on `PATH`.
- A Git checkout with a reachable `HEAD`. A clean tree is not required; initial and final
  `HEAD` and synthetic status counts are recorded.
- Dependencies already present in `node_modules`; the command performs no installation.
- Existing `fixtures/` and `evals/`, and a writable OS temporary directory. Python 3 is
  optional and only enables the existing PTY tests, which skip when it is absent.
- No external network is required or configured: npm runs with `--offline` and
  `--ignore-scripts`, Wrangler runs only through the existing dry-run `build`, and the
  existing loopback HTTP tests stay local.

Gates run in fixed argv order without shell evaluation: `npm test`,
`npm run test:workerd`, `npm run demo`, `npm run demo:scenarios`,
`npm run eval -- --check`, `npm run build`, `npm run check`, `npm run check:package`,
`git diff --check` and `git diff --cached --check`. Preflight refuses `pre*`/`post*`
lifecycle hooks around the gate scripts and install/publish lifecycle names, and npm
still receives `--ignore-scripts`. Git commands use `--no-optional-locks` so the index is
not modified. Gate `HOME`, npm/Wrangler config and caches, and `TMPDIR` are isolated in a
temporary directory that is removed afterwards; only a minimal environment whitelist is
passed to children, not personal variables or secrets. Child stdout/stderr is discarded.

The script writes one machine-readable JSON object to stdout (`schema:
shared-memory-release-local/1`); `npm run --silent check:release-local` omits npm's own
script banner when consuming stdout directly. The object contains:

- `gates`: fixed id/name/argv, status, exit code, signal, error code and duration;
- `versions`: Node, npm, Git, package and declared Wrangler versions;
- `git.initial` / `git.final`: `HEAD`, `staged`/`unstaged`/`untracked`/`conflict` counts
  and `state: "dirty"|"clean"` (with `dirty`/`clean` flags), never file names;
- overall `duration_ms`, `local_checks_passed`, `release_attested: false`,
  `release_status: "not_attested"` and `published: false`.

The command exits non-zero on preflight errors, a failed gate, a spawn error, a
signal/interruption or a gate that ends without an exit code or signal. A dirty working
tree can still have `local_checks_passed: true`, but that is neither a clean state nor a
release attestation. The command does not establish a clean-checkout export, independent
security audit, cloud deployment, publication, signing, macOS app qualification, Ubuntu
CI, Node 24 or Windows behavior.

## Pre-1.0 automation gate — 0.9.4 to 0.9.6 work is unreleased

R4/R8/R9 (0.9.4), the 0.9.5 release-readiness checks and the 0.9.6 product-quality work are
working-tree changes, not release evidence. All of it is local evidence (native SQLite, local
workerd, loopback HTTP, simulated identity, fictional data); none of it is a release
attestation, cloud observation, hardware result or independent audit.

0.9.5 (Release Readiness): `npm run check:release-local` (see the section above), package /
lockfile / macOS plist version coherence (`test/memory/release-version.test.mjs`), the packed
tarball extracted and exercised for Studio and the demo over loopback on a fictional SQLite
file, and a two-pack offline tarball comparison on the same host (not a universal
reproducibility guarantee).

0.9.6 (Product Quality), as recorded in [CHANGELOG](../CHANGELOG.md):

- `shared-memory self-test [--json]`: temporary in-memory fixture, never opens the personal
  database or keystore, no network. Evidence: native SQLite local tests, also from the
  extracted npm package.
- Studio IT/EN on every page, with the session-only language choice, plus the accessibility
  pass (`test/memory/studio-a11y.test.mjs` static checks and computed contrast ratios; a
  Chrome headless offline 320 px reflow check). No screen reader or axe testing; not a WCAG
  conformance claim.
- Node version gate boundary tests (22.15 and 23.10 rejected; 22.16, 23.11, 24, 25 accepted)
  and a drift test against `engines`. Only Node 16.14.0 and 22.22.2 runtimes were available,
  so there is no runtime evidence on 23.x or 24+. The Node 16 negative check
  (`self-test`, `self-test --json`, `--help` exit 1 with a version hint, no stack trace or
  file writes) was one local run per binary in an isolated HOME.
- Upgrade and rollback rehearsal from the 0.8.0 schema on fictional fixtures
  (`test/memory/upgrade-rehearsal.test.mjs`, native SQLite), and the operator procedure in
  [backup](backup.md#upgrading-and-rolling-back-a-local-installation). Not run on a real
  user database.
- Local concurrent soak, `scripts/soak-local.mjs` (opt-in; 4 concurrent MCP sessions over 2
  isolated collections; the unit test uses only 2 cycles). One 10,000-cycle run exited 0
  with `integrity_check` ok in about 260 s on Node 22.22.2. Sampled RSS figures are not
  evidence of the presence or absence of leaks.

Local automated tests can exercise snapshot binding, fail-closed behavior and import
invariants, but do not establish that a distinct operating-system user lacks access to
another user's files, keystore or database. That separate-user check remains a pre-1.0 gate
and must be recorded independently when performed (test 3 in the
[operator runbook](#pre-10-release-tests-operator-runbook) below).

Legacy timestamps have limited evidentiary value: where the archive cannot establish
revocation ordering, automation cannot infer it. The explicit unverified-revocations choice
is a conscious operator decision, not authenticated evidence. Even authenticated revocation
evidence only authenticates that state; it does not constitute the fresh owner approval
required for each migrated version.

### 2026-12-20 — Mac A operator test record

Commit `f2a64ac49b9a6cfb847bb7a2ea023549ebac3641` on macOS 27.0.1 (arm64),
Node 22.22.2, npm 10.9.7. The source checkout had unrelated work in progress,
so the tests ran in a clean temporary clone of the commit.

| Runbook test | Result | Evidence |
| --- | --- | --- |
| 1. Clean checkout and pack inventory | Pass | Offline `npm ci --ignore-scripts`, `check:release-local` exit 0 in 137.834 s, all ten gates passed, `local_checks_passed: true`, `release_attested: false`, clean Git state before and after. Pack contained 158 files and `check:package` passed. Native SQLite and local workerd. |
| 2. GitHub CI | Pass | [Run 50559859802](https://github.com/maizitto/shared-memory-mcp/actions/runs/50559859802) completed successfully for this commit in both Node 22.22.2 and 24.x matrix jobs, with every verification step green. The exact Node 24 patch was unavailable from the retrieved logs. Native SQLite and local workerd on hosted runners. |
| 8. Soak and self-test | Pass | Five self-test checks passed. The 100-cycle run exited 0 in 862 ms and the 10,000-cycle run exited 0 in 254.381 s with the new default 600 s timeout. Both returned `integrity_check: ok`. Native SQLite. |

The two-pack comparison on the same host passed (671,231 bytes, SHA-256
`775355a41f887aa4c9c657b2d4f55e5959dd5df0e7d56a7d02e32dea9f010cbe`).
The initial sandboxed gate failed at `npm test`; the isolated repeat with system
loopback access passed. The standalone package check also passed after enabling
loopback. An online `npm audit` of the updated lockfile exited 0 with zero findings.

#### 2026-12-20 — Supplementary candidate rehearsal

An isolated temporary clone with the Linux code, D1 migration and local
purge upgrade fix (Git tree `66329990a5c888acf8cc84cf388cff57800b5fe0`)
passed offline `npm ci --ignore-scripts --no-audit` and all ten
`check:release-local` gates, with clean status before and after. This is
local snapshot evidence, not CI or validation of a published release commit.
See `docs/linux-app.md` in the source checkout for a separate emulated Ubuntu GUI run.

#### Test 4 supplementary rehearsal — macOS arm64

On 2026-12-20, `scripts/build-macos-app.mjs` and `scripts/macos/verify-studio-app.mjs`
passed in a temporary source tree based on `f2a64ac` with the local purge
upgrade fix. The ad hoc signed 0.9.0 DMG was 42,410,908 bytes (SHA-256
`d008a5463eeb27421983049697edb961f821d90a2965e65809ab7515cc71c333`).
The bundled runtime exposed seven MCP tools and persisted a fictional pending
proposal. Killing the parent terminated the child without logging the token.
The temporary build was removed. The separate presence helper suite passed
7/7 simulated checks. This does not cover manual installation or hardware signing.

On Mac A (macOS 27.0.1 arm64), the first sensor-only attempt stopped because
explicit cancellation was not recognized; the cause was not recorded. After
adding error diagnostics, `scripts/macos/tests/TouchIDSmoke.swift` exited 0:
the operator cancelled the first prompt and authenticated with Touch ID on
the second, using separate LocalAuthentication contexts. Hardware evidence
for the sensor only. No Keychain key, proposal, receipt or signature was used.
The separate hardware signer result is recorded below.

The separate `scripts/macos/tests/se-rehearsal/run.mjs --preflight` passed
local compilation and ad hoc signature verification and a disposable software
recovery rehearsal (restore, signed revocation authorization, replacement).
Preflight does not create a Keychain item or exercise hardware.

The first Mac A hardware attempt stopped at `SecKeyCreateRandomKey` (`keyCreation`;
native error code not captured) before the biometric flow. The exact test tag
returned `errSecItemNotFound` in subsequent noninteractive checks of both
Keychain modes. The temporary build was removed. This is not a signer pass.
The diagnostic retry returned `errSecInteractionNotAllowed` (-25308) during
creation, also before the biometric signing flow. Both exact-tag absence
checks passed on teardown. The cause of the interaction denial is unconfirmed.
With a separate interactive provisioning context, the ad hoc build returned
`errSecMissingEntitlement` (-34018) from `SecKeyCreateRandomKey`. No residual
test key was detected. Stop ad hoc retries: a dedicated macOS signing and
Keychain entitlement setup must be validated before the next hardware attempt.
The first Apple Development build attempt stopped before provisioning a
test key. Xcode reported no configured account and no matching Mac App
Development profile. Its CoreDevice plug-in also failed to load; the
first-launch status check returned 69.
After Xcode setup, first-launch status returned 0. The isolated development
build passed signature, team, application identifier, dedicated Keychain group
and embedded profile checks after requesting plist output from `codesign`.
This verifies provisioning prerequisites only, not key creation or signing.

#### 2026-12-20 — Mac A Secure Enclave rehearsal

On macOS 27.0.1 arm64, the Apple Development rehearsal executable
`org.shared-memory-mcp.studio.presence-rehearsal` (SHA-256
`85bb2ef0829dd36961f691a7d3d39a4a5d89834804de0346ff28e5e4999e10b4`)
exited 0. Swift and Node agreed on the dedicated Secure Enclave public key
fingerprint before registration. Cancellation left `fixture.aurora` pending
with zero approvals, versions, receipts or attestations. Approval produced
one version, one receipt and one verified attestation. The launcher removed
the test key and checked its exact tag was absent in both Keychain modes.
The recovery and revocation exercise used separate software keys.
The operator confirmed exactly one Touch ID prompt after `FIRMA`, with
no second authentication request during signing. Test 4b passed on Mac A.

#### 2026-12-20 — Operator confirmations and Linux scope

The operator confirmed the separate macOS user check (test 3) and the
post-fix upgrade and rollback on a fresh copy of the real prior installation
(test 6). Both are recorded as operator-reported passes. The detailed
SQLite observations below concern fictional fixtures only.

For 1.0 the operator accepted the Ubuntu 24.04 amd64 Docker/Xvfb smoke
test documented in `docs/linux-app.md`. Native desktop testing is deferred.

#### Test 6 supplementary rehearsal — legacy purge compatibility failure

The installed Memory Studio 0.8.0 binary's bundled Node 22.22.2 and JavaScript runtime
created a disposable fictional database containing a corrected fact, a logically deleted
fact and a permanently purged fact. A closed, checkpointed copy was opened with the
candidate 0.9.0 CLI. `status`, `verify-evidence`, `doctor`, `facts` and `export` passed.
The export digest and canonical ledger rows matched before and after (two facts,
four retained versions, one logical deletion, one purge tombstone, five receipts and
zero attestations). SQLite integrity checks passed on the upgraded and restored copies.
The pre-upgrade backup and fresh rollback copy had identical SHA-256
`e68b9190b98b87f1093d3f9812816b5730e3bccd1aac10d7f23ab65ea6a22944`.
The old CLI's `status` and `export` passed on the rollback copy, with the original
export digest. The installed 0.8.0 CLI has no `verify` command.

The candidate's plain `verify` **failed** (exit 1, `CHAIN_HASH_MISMATCH`). The 0.8.0
`purgeFact` redacts the receipt digest to `purged` and retains its original actor.
The current verifier in `src/memory/attestation.mjs` requires both fields of an
unsigned purged receipt to be `purged`. On a separate diagnostic copy only, changing
that actor to `purged` produced the expected `unsigned` status and exit 0, with six
unsigned receipt/purge events. No correction was applied to the upgrade or rollback
copies. This is native SQLite evidence from a fictional fixture using the actual
installed 0.8.0 runtime.

**Follow-up (2026-12-20, working tree):** reproduced the failure on a disposable
database created and purged by code from tag `v0.8.0`. After the one-time local
redaction fix, a fresh copy with a purged fact and a retained fact passed CLI
`verify` (exit 0, unsigned, three unsigned events). The retained receipt's actor
was unchanged, the backup remained byte-identical and SQLite integrity checks
passed on the upgrade and rollback copies. The old runtime read the original
actor on rollback. A regression test confirmed a subsequent actor alteration
still produces `CHAIN_HASH_MISMATCH`.

## Pre-1.0 release tests (operator runbook)

The checklist the owner runs personally before tagging 1.0. Automation cannot replace these
tests; the tag is the owner's decision. Use fictional data only, and a copy or a disposable
directory wherever a personal database is mentioned. Record each result in the table at the
end, naming the evidence class: native SQLite, local workerd, simulated identity, cloud
observation or hardware. Write the record next to the dated observations in this file (or a
linked dated page) without key material, tokens or personal data. Commands were checked
against `node bin/shared-memory.mjs --help`, `package.json` scripts, `scripts/` and the linked
pages; none of them was executed as part of writing this runbook.

### 1. Clean commit and clean-checkout package check (M14)

- **Purpose:** show that the committed tree, not the working tree, builds, passes the local
  gates and packs exactly the approved files (the explicit `files` list in `package.json`,
  enforced by `npm run check:package`).
- **Prerequisites:** all work committed; network for `npm ci`; Node 22.22.2 (or any
  `engines`-compatible version), npm and Git.
- **Commands:**

```sh
git status --short                      # expect no output
git worktree add ../smm-clean HEAD      # or: git clone . ../smm-clean
cd ../smm-clean
npm ci --ignore-scripts
npm run check:release-local
npm pack --dry-run --json --ignore-scripts > ../smm-pack.json
npm run check:package
```

- **Pass:** `git status` is clean; `check:release-local` exits 0 with `local_checks_passed:
  true` and git state `clean` before and after; the file list in `smm-pack.json` equals the
  approved inventory and contains no untracked, personal or `.artifacts/` file (compare with
  the previous release or with the whitelist in `scripts/check-package.mjs`).
  `release_attested` stays `false`: that is expected.
- **Record:** Node/npm versions, commit hash, pack file count and any difference from the
  approved list. Evidence class: native SQLite and local workerd, local run.
- **Cleanup:** `cd - && git worktree remove ../smm-clean`.

### 2. GitHub CI

- **Purpose:** first runtime evidence on Node 24 and on a clean Ubuntu runner.
- **Prerequisites:** the commit from test 1 pushed to GitHub (an explicit operator action).
- **Commands:** `gh run list --workflow ci.yml --limit 3`, then `gh run view RUN_ID` (or read
  the [Verify workflow](https://github.com/maizitto/shared-memory-mcp/actions/workflows/ci.yml)).
  The workflow runs on `ubuntu-latest` with Node `22.22.2` and `24.x`.
- **Pass:** both matrix jobs green, including `npm test`, `npm run test:workerd`, the demos,
  all evals with `--check`, `npm run build` and `npm run check`.
- **Record:** run URL, commit hash, both Node versions as reported by the runner. Evidence
  class: native SQLite and local workerd on a hosted runner (not cloud observation).
  Note that the workflow does not run `check:release-local`, `check:package` or the macOS
  gates.

### 3. Separate OS user check

- **Purpose:** the pre-1.0 gate above: a second macOS user cannot read the first user's
  database, keystore or anchors.
- **Prerequisites:** a second standard (non-admin) macOS user; a disposable first-user
  directory populated only with fictional data; the repository readable by both users or
  installed from the packed tarball.
- **Commands (user A):**

```sh
export T="$HOME/smm-test"; mkdir -p -m 700 "$T"
node bin/shared-memory.mjs --db "$T/memory.db" --keys-dir "$T/keys" keys init --no-passphrase --label test
node bin/shared-memory.mjs --db "$T/memory.db" --keys-dir "$T/keys" set demo-fact "Fictional fact for the test"
node bin/shared-memory.mjs --db "$T/memory.db" --keys-dir "$T/keys" status
ls -ld "$T" "$T/keys"; ls -l "$T"      # expect 0700 folders, 0600 database
```

- **Commands (user B; set `USER_A_HOME` to user A's home folder; via Fast User Switching or `su - userb`; do not use `sudo`):**

```sh
ls -l "$USER_A_HOME"/smm-test              # expect Permission denied
cat "$USER_A_HOME"/smm-test/memory.db      # expect Permission denied
node bin/shared-memory.mjs --db "$USER_A_HOME"/smm-test/memory.db status   # expect a clear failure, no data printed
ls "$USER_A_HOME"/smm-test/keys            # expect Permission denied
```

  Also confirm user A's home folder itself blocks user B (`ls "$USER_A_HOME"` should be denied
  or show no `smm-test`), and repeat with the default location (`~/.shared-memory-mcp`) only
  on a throwaway account that holds no personal data. Optionally, loosen `$T` to `0755` as user
  A and confirm `serve --attestation advisory` refuses or warns about the unsafe path (see
  [local trust anchors](trust-anchors.md)); restore `0700` afterwards.
- **Pass:** every read by user B is denied by the operating system and no database content,
  key material or anchor appears in any output.
- **Record:** macOS version, file modes (`ls -ld` output with no content), the exact denials.
  Evidence class: native SQLite, filesystem permissions on one machine. This is not an audit
  and does not cover root, backups or Time Machine.
- **Cleanup:** `rm -r "$T"` as user A, and delete the second user if it was created only for
  this test.

### 4. macOS app and Touch ID / Secure Enclave signer on real hardware

- **Purpose:** qualify the packaged app and, separately, the hardware signer.
- **Prerequisites:** macOS 13+ with Xcode Command Line Tools, network for the first build
  (downloads the pinned Node tarball), see [macOS app](macos-app.md#build-and-verify). For the
  hardware part, a Mac with Secure Enclave and enrolled Touch ID, an unlocked interactive
  session and the owner's explicit authorization.
- **Commands (app):**

```sh
node scripts/build-macos-app.mjs
node scripts/macos/verify-studio-app.mjs
```

  Then open the DMG from `.artifacts/`, drag the app to Applications and exercise the launch,
  menu bar, window and Studio steps in [Install and launch](macos-app.md#install-and-launch)
  on a disposable database.
- **Commands (presence helper, no hardware):**

```sh
helper=$(sh scripts/macos/presence-helper/build.sh) && printf '%s\n' "$helper"
node --test scripts/macos/presence-helper/tests/helper.test.mjs
```

  The helper test is simulated presence, not hardware evidence. Delete the printed binary and
  its temporary directory afterwards.
- **Hardware part:** do not run a production helper ad hoc. Follow
  "Isolated Mac A rehearsal" in `docs/macos-presence-test.md` (a source-only page, not in the npm
  archive; the three stop conditions: explicit approval and isolated setup, a single dedicated test
  key with recorded fingerprint, recovery and revocation proven first), then the
  cancel-before-commit and approve-once cases, using [the presence signer bridge](presence-signer.md)
  limits. The source-only Mac A rehearsal launcher is for isolated tests only. If you cannot satisfy the stop
  conditions, record the hardware test as not performed rather than skipping silently.
- **Pass:** build and verify scripts exit 0; app opens Studio on the disposable database;
  cancel leaves the proposal pending with no receipt; approve once yields one prompt, one
  receipt and an attestation that verifies against the independently recorded public key.
- **Record:** macOS version, architecture, build `.sha256`, number of prompts, outcomes.
  Evidence classes: app build is native macOS local build (ad hoc signed, not notarized);
  helper mock is simulated identity; Touch ID run is hardware.

### 5. Clients with fictional data

- **Purpose:** confirm each client against the current build. The README and
  [clients](clients.md) currently state "Tested with OpenCode and ChatGPT. Claude testing is
  planned."
- **Prerequisites:** a reachable instance with fictional data only (a local stdio server, or
  the isolated cloud deployment of test 7 for remote clients).
- **Local clients (stdio):** print ready-to-paste setup with
  `node bin/shared-memory.mjs config claude-code` (also `claude-desktop`, `cursor`, `codex`,
  `opencode`, `antigravity`, `json`), and
  `node bin/shared-memory.mjs instructions` for the assistant instruction block. Use a
  disposable `--db`.
- **ChatGPT and OpenCode (remote):** repeat the 20 checks of [the ChatGPT rehearsal](chatgpt-rehearsal.md)
  against the current deployment. For OpenCode use `opencode --version`, then
  `opencode mcp auth shared-memory` as in [clients](clients.md#verified-opencode-11830-configuration),
  then read, propose, owner approval and revocation.
- **Claude rehearsal (new, same 20-check style).** In the Claude custom connector (or Claude
  Code with the stdio configuration above), with fictional data, record for each check the
  observed result and the server-side cross-check:

| # | Check | Expected result |
| --- | --- | --- |
| 1 | Read | Approved fact returned with version and source |
| 2 | List | Approved facts listed, no pending proposal contents |
| 3 | Lexical search | Known fictional fact and a newly saved one found |
| 4 | Hybrid fallback | Lexical fallback reported (`SEMANTIC_UNAVAILABLE`) if embeddings are off |
| 5 | Collection boundary | Ungranted collection returns `FORBIDDEN` |
| 6 | Read-only boundary | Proposal with a read-only grant returns `FORBIDDEN`, nothing created |
| 7 | Write consent | Consent screen grants only the requested read/write scope for one collection |
| 8 | Proposal retries | Same request key and payload return the same proposal id and digest |
| 9 | Pending visibility | Pending fact is `NOT_FOUND` through ordinary reads |
| 10 | Save approval | `put_fact` before owner approval returns `APPROVAL_REQUIRED` |
| 11 | Owner approval and save | After approval, v1 saved; Claude confirms the receipt |
| 12 | Receipt replay | Repeated `put_fact` replays one receipt, no new version |
| 13 | Correction | Correction saved as v2 |
| 14 | History | Explicit v1 read returns original content while v2 is current |
| 15 | Stale approved write | A second approved write on the old version returns `VERSION_CONFLICT` |
| 16 | Delete approval | `delete_fact` before its approval returns `APPROVAL_REQUIRED` |
| 17 | Delete confirmation | Approved logical deletion becomes v3; replays return one receipt |
| 18 | Deleted content visibility | Reads give `NOT_FOUND`; list and search exclude it |
| 19 | Native refresh | Connection continues after the access lifetime without new login |
| 20 | Post-revocation access | After operator revocation, the client must re-authorize and the owner declines |

  Cross-check grants, approvals, versions and receipts on the server side with
  `shared-memory status`, `history`, `verify` and `facts` (local), or the cloud observation
  methods used in [the ChatGPT record](chatgpt-rehearsal.md#evidence-sources).
- **Pass:** all 20 checks match, or each deviation is recorded and judged by the owner. Only
  after a pass may the docs change "Claude testing is planned".
- **Record:** client name and version, date, check table with owner-reported results versus
  server cross-checks. Evidence class: cloud observation for remote connectors, native
  SQLite for stdio. Owner-reported app output is reported as such.

### 6. Upgrade from the real prior installation, and rollback

- **Purpose:** exercise [the upgrade and rollback procedure](backup.md#upgrading-and-rolling-back-a-local-installation)
  on the owner's actual data without risking it.
- **Prerequisites:** the old version still installed; all clients, Studio and `review`
  stopped; private storage for the backup. Work on a copy first.
- **Commands (new version, against a copy `COPY.sqlite` made as in backup.md: WAL checkpoint,
  closed file copy, SHA-256 recorded):**

```sh
shared-memory self-test
shared-memory --db /PRIVATE/COPY.sqlite status
shared-memory --db /PRIVATE/COPY.sqlite verify
shared-memory --db /PRIVATE/COPY.sqlite verify-evidence
shared-memory --db /PRIVATE/COPY.sqlite doctor
shared-memory --db /PRIVATE/COPY.sqlite facts
```

  Plain `verify` is used because `verify --strict` fails by design while legacy unsigned
  receipts exist. Compare facts, deleted facts and purge tombstones with a `shared-memory
  export --out before.json` taken with the old version. Then rehearse the rollback: place a
  fresh copy of the pre-upgrade backup, check its SHA-256 and `PRAGMA integrity_check`, run
  the old version's `status` and `verify`. Only then upgrade the live file.
- **Pass:** counts and content match; nothing is signed or re-approved by the upgrade;
  rollback restores the prior state, and you have reconciled what a rollback loses (later
  revocations, deletions, a new local pin).
- **Record:** old and new versions, SHA-256 of the backup, command exit codes, counts only
  (no content). Evidence class: native SQLite on the owner's data, local; do not paste data.

### 7. Cloud: isolated deploy and observation (only if in scope for 1.0)

- **Purpose:** real-browser check of the Worker that local tests cannot replace.
- **Prerequisites:** your own Cloudflare account and a disposable deployment following
  [deployment](deployment.md); deployment is an explicit operator action, never done by CI or
  an install hook; fictional data only.
- **Commands:** steps 1 to 5 of [deployment](deployment.md#1-verify-locally) (local verify,
  own configuration, owner review, client authentication, enable and rehearse), where the
  publishing command is
  `npx --no-install wrangler deploy --config config/worker.local.json`. For D1 backups use
  [backup](backup.md#create-and-check-a-snapshot).
- **Pass:** anonymous MCP denied, wrong token denied, owner GitHub sign-in succeeds, writer
  proposes, the owner approves, a second client reads the right version, a read-only client
  cannot propose, revocation takes effect.
- **Record:** date, deployment identifier without secrets, results. Evidence class: cloud
  observation. If cloud is out of scope for 1.0, write "not performed, out of scope" and keep
  the README wording about what is and is not evidenced.

### 8. Long soak and self-test on the target machine

- **Purpose:** exercise concurrent local sessions and the preflight on the machine you will use.
- **Prerequisites:** about 5 minutes and a quiet machine for the long run; no personal data is
  involved (the script uses isolated temporary databases).
- **Commands:**

```sh
shared-memory self-test --json
node scripts/soak-local.mjs --cycles 100
node scripts/soak-local.mjs --cycles 10000
```

  The script accepts `--cycles N` (1 to 10000) and `--timeout-ms N`; raise the timeout if
  the 10,000-cycle run is cut off.
- **Pass:** `self-test` exits 0 with all checks passing; the soak exits 0 with
  `integrity_check` ok. Reference run: 10,000 cycles, exit 0, about 260 s on Node 22.22.2.
- **Record:** machine, Node version, cycles, duration, exit code. Evidence class: native
  SQLite, local. RSS samples are not leak evidence; do not report them as such.

### 9. Version bump, final gate and tag

- **Purpose:** make the release candidate coherent. The tag is the owner's decision; no step
  here publishes automatically.
- **Prerequisites:** tests 1 to 8 recorded and accepted (or explicitly waived by the owner).
- **Commands:**

```sh
npm version 1.0.0 --no-git-tag-version --ignore-scripts
node --test test/memory/release-version.test.mjs
npm run check:release-local
git diff --check && git diff --cached --check
```

  `package.json`, `package-lock.json` (both top-level and `packages[""]` entries) and the
  generated macOS plist must agree (macOS build number `1001.0.0`). Update CHANGELOG, README
  and client-status wording to the evidence actually recorded, commit, repeat test 1 from the
  new commit, and only then `git tag` (annotated) and push as the owner decides.
- **Pass:** version test and `check:release-local` pass on a clean tree.
- **Record:** the commit hash and tag. Evidence class: local; `release_attested` remains
  `false` by design, since the attestation is the owner's own recorded decision.

### 2026-12-20 — Test 7, isolated rehearsal (passed)

Cloud observation, Worker source `f2a64ac`, version `22f7587d-b2e5-4485-b21b-d2afc2c3ddd6`
at 100% traffic. This predates the final release candidate. An encrypted D1
snapshot was verified before applying `0003_capacity_attestations.sql` (not a KV
backup). The remote schema matched the 0.8 fixture plus OAuth before and the
current schema after (46 to 69 SQLite objects for `memory_*` tables). Foreign
key checks returned no rows. Counts before and immediately after: 3 facts,
7 proposals, 6 versions, 6 receipts.

The review page and both OAuth metadata endpoints returned 200; issuer,
resource and S256 matched. Anonymous and invalid-bearer MCP initialization
returned 401 with challenges. Using temporary registered bearer clients, a
writer submitted `aurora.rehearsal.1220` (pending); D1 showed no saved fact.
A reader got `NOT_FOUND` before approval and `FORBIDDEN` on a proposal.
All temporary clients were revoked; replay of the first reader and writer
credentials returned 401. The owner reported completing GitHub sign-in and
interactive approval. D1 confirmed consumed approval and matching receipt,
current fact and history at version 1 (not deleted). A newly registered
read-only client retrieved the proposed text at version 1 via MCP (HTTP 200);
after revocation, the same request returned 401. These HTTP checks do not
replace native client OAuth rehearsals in test 5.

### 2026-12-20–21 — Test 5a, ChatGPT Rehars (20/20, operator accepted)

Owner-reported app results: checks 1–5 passed for the initial Aurora fixture,
including explicit lexical fallback (`SEMANTIC_UNAVAILABLE`, semantic search
disabled) and `FORBIDDEN` for an ungranted collection. The first attempt
at check 6 required a retry with a read-only connection: the
proposal `chatgpt.readonly.1220` was accepted. A D1 join from that proposal's
creator to its active ChatGPT OAuth connection showed both `memory:read` and
`memory:write` for `shared`. The proposal was pending with no approval, receipt
or fact. The owner confirmed selecting write access, so this was not a
read-only grant.

Checks 7–10 passed. The owner confirmed write consent. ChatGPT reported two
identical `propose_fact` responses for `chatgpt.full.20261220`, `NOT_FOUND`
on read and `APPROVAL_REQUIRED` on confirmation before approval. A read-only
D1 cross-check found one pending proposal for that ID, with matching request
key, proposal ID, digest and expiry, expected version 0, and a ChatGPT grant
for read and write. No approval, receipt, fact or version existed at that point.

Checks 11–12 passed. ChatGPT reported three `put_fact` confirmations with
`replayed: true`, read Helios v1 and found it through lexical search. D1
confirmed one consumed approval, one receipt and one version (v1). The Monday
and Tuesday corrections were both pending against v1 with distinct request
keys and matching reported digests; neither had an approval or receipt yet.

After owner batch approval, D1 showed two versions. Monday had a consumed
approval and a v2 receipt; Tuesday was approved against v1 with no receipt.
An independent OpenCode MCP read returned Monday as current v2 and the
original text for explicit v1. ChatGPT checks 13–15 passed: the client reported
v2 replay, historical v1 and `VERSION_CONFLICT` for Tuesday, with v2 unchanged.
Check 16 passed: ChatGPT reported `APPROVAL_REQUIRED` on `delete_fact` and
could still read v2. A read-only D1 check confirmed two versions, no receipt
for Tuesday, and a pending delete against v2 with matching ID and digest,
no approval or receipt, and `deleted=0`.

Check 17 passed: ChatGPT reported three identical v3 delete confirmations.
D1 showed one delete receipt, a consumed approval, three versions and
`deleted=1`. For check 18, ChatGPT reported `NOT_FOUND` for current, v1 and
v2, no Helios in list, lexical or hybrid fallback, and a successful Aurora
control. These meet the runbook criteria for this configuration. The additional
`exact` invocation was blocked by the ChatGPT connector enum before dispatch.
OpenCode independently returned zero exact candidates for Helios and Aurora
v1 for its own ID. No live vector visibility was tested (semantic search off).
Initial ChatGPT exchange observed at `2026-12-20T11:49:33.855Z`. D1 later
showed `2026-12-20T16:01:20.886Z` on the same active connection and grant
(combined fingerprint `26569de474d0fdb4`). The same grant recorded another
exchange at `2026-12-20T20:22:23.671Z`. The operator reported Aurora v1
in ChatGPT after refresh; no transcript was captured. Check 19 passed.
For check 20, D1 confirmed revocation of this rehearsal connection at
`2026-12-20T20:23:32.495Z`. On the subsequent Aurora read, the operator
reported that ChatGPT requested additional permissions. The operator
declined and ChatGPT returned `blocked`. Check 20 passed at the client
level; no HTTP status was observed.

On 2026-12-21 at 06:40:22 UTC, D1 recorded an active connection for the
same ChatGPT client and redirect origin, with only `memory:read` on `shared`.
The prior writer remained revoked. The new connection had zero proposals
before the negative write test. The operator reported that ChatGPT blocked
the write and accepted check 6. A subsequent D1 query confirmed zero
proposals from the same read-only connection and zero proposals or facts
for `shared/test.readonly.1221`. The exact `FORBIDDEN` code was not captured.

### 2026-12-20–21 — Test 5b, OpenCode v2.5.1 (18 live, 2 local)

Live OAuth MCP: read Aurora v1 with source, listed three current facts with
no proposal contents, found Aurora via lexical and hybrid (explicit lexical
fallback, `SEMANTIC_UNAVAILABLE`), and received `FORBIDDEN` outside `shared`.
The owner confirmed write consent; D1 showed read and write scopes. Initial
exchange observed at `2026-12-20T11:47:42.378Z`. Two identical requests for
`opencode.full.20261220` returned one proposal ID, digest and expiry. This
fixture intentionally repeats the approved Aurora text under a separate ID.
The duplicate advisory did not merge or save it. A read returned `NOT_FOUND`;
D1 confirmed one pending proposal with matching digest and no approval,
receipt or fact. Read-only grant and pre-approval confirmation still untested.

Checks 11–12 passed after owner approval. Three OpenCode `put_fact` calls
returned identical stored v1 replays. `get_fact` and lexical search returned
the new v1. D1 confirmed one receipt and one version. Monday and Tuesday
corrections were pending against v1, with no receipts.

Checks 13–15 passed. After batch approval OpenCode replayed Monday's v2
receipt, read historical v1 and received `VERSION_CONFLICT` for Tuesday.
Monday remained current at v2. D1 confirmed two versions and no Tuesday
receipt. The delete proposal against v2 was pending with no approval or
receipt and `deleted=0`; no pre-approval `delete_fact` call was made.

Checks 17–18 passed after owner approval. Three OpenCode `delete_fact`
responses were identical v3 replays with `fact: null`. D1 confirmed one
delete receipt, a consumed approval, three versions and `deleted=1`.
Current, v1 and v2 reads returned `NOT_FOUND`. The complete list and exact,
lexical and hybrid searches excluded `opencode.full.20261220`. Lexical and
hybrid returned the distinct Aurora control, still readable at v1. Hybrid
reported `SEMANTIC_UNAVAILABLE`; no live vector check. Checks 6, 10, 16,
19 and 20 were open at that point.

At `2026-12-20T12:58:45.476Z` D1 recorded a new exchange on the same
active OpenCode connection and provider grant (combined fingerprint
`6e9e11a0f6eab918`), 71 minutes after the initial exchange. The scope was
still `memory:read memory:write`. No manual refresh or login was performed.
The first standalone process was interrupted without a tool result. A
delegated OpenCode MCP read then returned `aurora.rehearsal.1220` v1,
source `Fictional cloud rehearsal 2026-12-20`, without a sign-in prompt.
Check 19 passed. Checks 6, 10, 16 and 20 were open at that point.

The same OpenCode grant recorded another exchange at `2026-12-20T20:02:21.947Z`.
For check 20, only that rehearsal connection was revoked in D1 at
`2026-12-20T20:03:07.282Z`; a readback confirmed the status and timestamp.
The delegated `get_fact` attempt returned `Connection closed` and the
connector became unavailable. No HTTP status or reauthorization prompt
was observed on that call. On 2026-12-21, before reconnecting, `opencode
mcp list` explicitly reported `needs authentication` for `sm-rehearsal-1220`.
This confirms the sign-in gate following revocation (check 20); no new
authorization was granted during the check.

On 2026-12-21, local checks in `test/memory/approval-flow.test.mjs`
covered checks 10 and 16 using fictional data, native in-memory SQLite
and simulated identities calling the JSON-RPC handler. Both premature
confirmations returned `APPROVAL_REQUIRED`: the proposed fact remained
absent and the proposed deletion left v1 intact. These are complementary
checks, not live OpenCode results.

On 2026-12-21, D1 showed a new OpenCode grant restricted to `memory:read`
on `shared` and zero proposals before check 6. The reconnected MCP client
read `aurora.rehearsal.1220` v1, source `Fictional cloud rehearsal 2026-12-20`.
The delegated `propose_fact` call for `opencode.readonly.1221` returned
`FORBIDDEN`. D1 showed two active OpenCode grants, both read-only for
`shared`, with zero proposals from either grant and no proposal or fact
for the test ID. Check 6 passed. Live OpenCode coverage is 18/20; checks
10 and 16 have local evidence only.

### Operator results for 1.0.0

| Test | Result and scope |
| --- | --- |
| 1–2. Clean checkout, package and CI | Passed on `f2a64ac` (Node 22.22.2 and 24.x CI); local gates also passed on the supplementary snapshot. |
| 3. Separate OS user | Operator confirmed. |
| 4a. macOS build and verify | Passed on arm64 with local ad hoc signing. |
| 4b. Touch ID / Secure Enclave | Passed on Mac A with the isolated Apple Development harness. |
| 5a. ChatGPT | 20/20 accepted with operator observations and D1 checks. |
| 5b. OpenCode | 18 live checks; 10 and 16 covered locally with simulated identities. |
| 5c. Claude | Outside this release's agreed client tests. |
| 6. Upgrade and rollback | Operator confirmed after the legacy purge fix. |
| 7. Cloud | Passed on the isolated Workers and D1 deployment, semantic search disabled. |
| 8. Self-test and soak | Passed, including 10,000 cycles. |
| Ubuntu 24.04 amd64 | Package build, install, launch, exit and removal passed in Docker/Xvfb; native desktop deferred. |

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

Note on `npm test` (historical 0.9.0 evidence): at that observation, test `H9` ran `git show v0.8.0:migrations/0001_bootstrap.sql`, so it needed a Git history that contained the `v0.8.0` tag. On a plain `git archive` export, with no `.git`, that one test failed (517 tests, 516 pass, 1 fail, an artifact of the export). The 517/517 result above came from a local clone of the same commit with the tag present. `H9` was later changed to read a test-only fixture whose SHA-256 is pinned to the real v0.8.0 DDL (`b1279a71884ece20af3a45d74613f6b4385cf0bf46aad3376b626d91ca3265ab`), so that test no longer depends on Git history or the old tag. This is separate from the package provenance checks, which still inspect the Git-tracked docs and runtime inventory; it does not establish general reproducibility outside the observed environment.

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
