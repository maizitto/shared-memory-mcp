# macOS presence helper: local build and test plan

The 0.9.2 lot H helper is a standalone executable for the internal B3
protocol. It is not installed or exposed through the CLI, MCP, Studio, or web
review. It can look up only the configured Keychain name; it has no command to
create, list, export, register or delete keys. Only an authorized future test
may exercise its production adapters.

## What you can run now (no hardware access)

From the checkout on macOS, with an active Xcode or Command Line Tools Swift
toolchain and the repository's supported Node version:

```sh
# Optional production build only. Do not launch this binary for the mock test.
helper=$(sh scripts/macos/presence-helper/build.sh) && printf '%s\n' "$helper"

# Builds and runs a different executable; no Keychain or LocalAuthentication calls.
node --test scripts/macos/presence-helper/tests/helper.test.mjs
```

The production build targets macOS 13 or later for the current toolchain
architecture. Both builds use private temporary directories outside the
checkout (`TMPDIR` must be outside it). The test removes its own directory.
After a compile-only check, delete the printed binary and its temporary
directory. The build performs no install, app bundling, manual code signing,
entitlement setup or notarization. Any ad hoc signature produced by the linker
is not a distribution signature or evidence of Keychain access.

The test uses a fictional in-memory software P-256 key and a temporary native
SQLite ledger. It runs the same stdio driver as production with a different
Swift `main`, checks the transport and one-shot lifecycle, and verifies a
receipt through the actual JS bridge. It also checks that the bridge refuses a
different key before commit. This is simulated presence, not evidence about
Touch ID, Secure Enclave, the Keychain ACL or a signed app.

## Invocation contract (for a future trusted launcher)

- Use the absolute path to the reviewed executable, passing exactly
  `--key-name <name>` as its arguments. The trusted launcher fixes the already
  configured name before spawn; no default name, environment option, input
  field, path, tag or public-key blob selects the key. A name is 1–64 ASCII
  bytes, starts with `[A-Za-z0-9]` and continues with `[A-Za-z0-9_-]`. The
  unchanged B3 lookup handles the current and legacy tags for that **same**
  name and refuses ambiguous matches. There is no mock or skip-presence mode
  in the production entrypoint. The argument check is not an access boundary
  against a process that can launch the helper itself; the OS ACL must still
  control private-key use.
- The [JS bridge](presence-signer.md) sends one `authorize(P,D)` line before
  commit and one `sign(R,E)` line (including the authorization ID) after commit
  in the same process, using `shared-memory-presence-signer-v1`. Stdout
  contains only B3 responses; an authorization success includes
  `key_fingerprint` and `expires_at_ms`, and a signing success includes the
  P1363 `signature` and `signature_digest`. The bridge compares the full
  fingerprint before commit and verifies the signature before attachment.
- Frames are LF-terminated strict UTF-8 JSON with no BOM, at most 256 KiB
  before LF. `P` is limited to 64 KiB, `R` and `E` to 4 KiB each. Both phases
  accept only their documented fields. An out-of-order, malformed or
  oversized frame is terminal, as is any authorization refusal or the first
  sign request, successful or not. A clean EOF stops the session without
  another response; EOF inside a frame gives `INVALID_REQUEST`. Protocol
  success or failure is conveyed by the JSON, not the exit status. Invalid
  startup arguments exit 64 without stdout; a caught I/O failure exits 74.
- Use the bridge to enforce its 120 s presence and 15 s signing budgets, abort
  and reap the child. Do not run this as a persistent service: the executable
  does not impose its own deadline while awaiting stdin or a system prompt.
  B3 authorization expires 120 s after successful presence. There is no batch
  approval, edit, purge or fallback signer in this flow.

## Optional manual Touch ID sensor check

On the designated Mac, run `xcrun swift scripts/macos/tests/TouchIDSmoke.swift`
in an interactive terminal. Press Return and cancel the first dialog explicitly,
then press Return again and use Touch ID once. Each step uses a separate
biometrics-only context with reuse disabled. Stop if the prompt is unexpected.
This only checks cancellation and authentication. It does not create a key,
run the production signer or test any ledger change. Do not count this as
the Secure Enclave receipt test.

## Isolated Mac A rehearsal — stop until authorized

The source-only test harness in `scripts/macos/tests/se-rehearsal/` is separate
from the production helper. Run `node scripts/macos/tests/se-rehearsal/run.mjs --preflight`
for compilation and a disposable offline
recovery exercise only. The exercise uses in-memory software keys independent
of the hardware, a closed SQLite backup, a fresh restore, an unanchored refusal,
an explicitly trusted revocation declaration, local owner revocation and a
replacement signature. This is a test policy, not production key recovery.

Only for an approved local rehearsal, complete Xcode first launch, sign in
to the approved development team, install XcodeGen, set `SMM_REHEARSAL_TEAM`
to the team ID and omit `--preflight` in a private interactive session.
The launcher invokes Xcode automatic provisioning (`-allowProvisioningUpdates`)
for `org.shared-memory-mcp.studio.presence-rehearsal`. It checks the Apple
Development team, app identifier, dedicated Keychain group and embedded
profile. Review the build identity and exact binary digest before typing `CREA`.
This development build is not a distribution identity.
Its random test name is fixed at compile time. The provisioning process retains
the created reference for removal on pipe closure. A separate lookup checks the
public key before registration. `ANNULLA` starts the cancellation trial, `FIRMA`
starts the approval trial. Confirm the number of prompts separately. Stop on
any unexpected prompt or failure. If teardown is inconclusive, retain the test
name and inspect the failure before any new run; do not delete by prefix.

**Do not run a production helper with a valid proposal just to see what
happens.** The production helper has no provisioning command.
Before proceeding, verify all of the following with the operator:

1. **Explicit approval and isolated setup.** Agree on the Mac/account, test
   window and cleanup. Use a disposable ledger and only fictional facts on a
   Mac with Secure Enclave and enrolled Touch ID, in an unlocked interactive
   user session. Do not access or modify any personal or production Keychain
   item, existing ledger, or biometric enrollment.
2. **Approved executable identity and one dedicated test key.** E8 must
   establish which signed executable identity, entitlements and Keychain
   access group or ACL may use the test key. Use a separately authorized
   provisioning process to arrange a uniquely named test key under the current
   tag, with `privateKeyUsage` and `biometryCurrentSet`. Independently record
   the public JWK and full fingerprint in the isolated test plan; register only
   its public key in the disposable ledger. If provenance, ACL, uniqueness or
   the expected public key cannot be established, stop. A tag match or
   fingerprint match does not establish hardware provenance or ACL policy.
3. **Prove recovery before activation (E2).** In the disposable environment,
   verify a backup and restoration to a fresh ledger, using separate
   owner-controlled recovery material stored offline, not the test Enclave
   private key. Rehearse the ability to revoke the lost key using the approved
   independent recovery authority and to authorize a replacement explicitly.
   Check that the restored ledger supplies no implicit anchor or trust. If
   either recovery or revocation has not been demonstrated, stop; do not
   weaken the ACL, export the hardware private key or enable fallback signing.

Once all three conditions are met, the operator should run a separately
reviewed, trusted launcher for one proposal at a time:

1. **Cancel before commit.** Start one fictional proposal, then cancel the
   system prompt. Check that the proposal is still pending and no approval,
   receipt, version or attestation was added; the child must be gone.
2. **Approve once.** Preview the full proposal and digest in the caller, then
   compare the system prompt's operation, collection/fact, excerpt and digest
   prefix with that preview. The system prompt is only an excerpt. Stop if
   anything is unexpected. Confirm once; verify that the receipt and its
   attestation are attached and verify against the independently recorded
   public key. The signing phase must not open another prompt. Record the OS,
   executable identity, number of prompts and outcomes, without key material
   or personal data.
3. **Record and clean up.** If the lookup fails, another prompt appears, the
   fingerprint differs, or signing after commit fails, stop. In particular,
   `SIGNING_FAILED` after commit can leave a committed **unsigned** receipt with
   a local failure trace: inspect it; do not assume rollback or retry blindly.
   On completion, stop the launcher, discard the disposable ledger/artifacts
   according to the test plan and remove only the dedicated test key via the
   separately approved cleanup procedure. Do not change Touch ID enrollment
   to simulate recovery; treat the test key as unavailable in the recovery
   rehearsal.

## Unverified signing and access gaps

B3 resolves the key noninteractively, then calls
`evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics)` on the same
`LAContext`. It is not established that macOS will permit the lookup or honor
that evaluated context on the retained `SecKey` for a `biometryCurrentSet` use
ACL. At signing time the code disallows further interaction; a context the ACL
does not honor can therefore fail closed after commit. Verify this only in the
authorized rehearsal. A policy/ACL change such as using
`evaluateAccessControl(..., .useKeySign, ...)` belongs in separate reviewed
work. Signing identity, entitlements, app distribution and notarization remain
unqualified (E8); compilation and software-key verification do not establish
hardware availability.
