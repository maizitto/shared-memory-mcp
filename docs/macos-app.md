# Memory Studio macOS app

Published release: [1.3.0](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.3.0).

`scripts/build-macos-app.mjs` packages the existing Memory Studio web app as a self-contained SwiftUI + `WKWebView`
macOS application and a DMG with an Applications drag target. It is built for the host architecture, contains the
official Node.js binary it needs, and requires no Homebrew or system Node at runtime. The app is signed locally ad hoc
only: there is no Developer ID signature and no notarization. [Italiano](macos-app.it.md).

The app adds a native macOS menu bar item and native menu to the same loopback Studio UI: a template icon derived from
the Memory Studio mark, real ledger counts of facts and pending proposals, Open Memory Studio, Review proposals (Inbox),
Memory health, Settings, explicit opt-in notifications for new proposals, and Quit. The red close button and Cmd+W hide
the single window without quitting; the Dock icon or menu reopens it, also after the HTTP session ended by idle. The
browser-only "Done (close server)" button is removed in the native wrapper and remains in `shared-memory ui` and
`review --web`.

## Build and verify

Run the build and verification commands below from a source checkout; the npm
archive and standalone app do not include the build scripts. The app bundles Node
for its own UI, but does not install a `shared-memory` command on your PATH.
Terminal commands shown in Studio need a separately available local CLI, or, for
the encrypted recovery scripts, a source checkout or extracted npm package with
Node available separately. D1 operator scripts require the source checkout.

Requirements on the build machine:

- macOS 13 or newer with Xcode Command Line Tools (`swiftc`, `swift`, `iconutil`, `codesign`, `hdiutil`, `lipo`, `otool`,
  `ditto`, `tar`), and Node 22.16+ (23.11+ or 24+) to run the repository scripts. Nothing is installed globally and no
  `sudo` is used.
- Network access on the first build to download the official Node.js tarball from `nodejs.org`. The archive is cached
  under `.artifacts/macos-toolchain/` and its SHA-256 is verified against the pin in the build script.

```sh
node scripts/build-macos-app.mjs
node scripts/macos/verify-studio-app.mjs
```

Outputs, all under the gitignored `.artifacts/` directory:

- `.artifacts/Memory Studio.app`
- `.artifacts/Memory-Studio-<version>-<arch>.dmg` and its `.sha256` sidecar
- `.artifacts/Memory-Studio-<version>-<arch>.build.json`

The build script downloads/extracts only the official `bin/node` and `LICENSE`, checks the pinned archive checksum,
the binary architecture (`lipo -archs`) and that `otool -L` lists only `/System/` and `/usr/lib/` libraries, runs the
Node version and `node:sqlite` smoke checks, compiles the Swift wrapper (including UserNotifications) and icon, audits
the bundle against an explicit allowlist, signs the app locally ad hoc, builds the compressed DMG, runs `hdiutil verify`,
then mounts the DMG read-only, inspects the app and `/Applications` symlink and detaches it. No test, fixture,
documentation, repository metadata, database or credential file is copied into the bundle.

The app runs the system `codesign --force --sign - --timestamp=none` (local ad hoc). The official Node binary keeps its
official Developer ID signature inside the bundle when present; if that signature is unavailable, the build falls back
to an ad hoc signature for the copied Node binary and reports it in the build JSON. Neither case notarizes the app.

## Install and launch

Open the DMG and drag `Memory Studio.app` onto `Applications`, then launch it. If you built the DMG locally it has no
quarantine attribute and opens normally. A copy downloaded through a browser will be subject to Gatekeeper because it
is not Developer ID signed or notarized; that is an intentional limit of this local build, not a publishing path.

The app uses the same default SQLite path as the CLI (`defaultDatabasePath()`: `~/.shared-memory-mcp/memory.db`, or
`SHARED_MEMORY_DB` / `SHARED_MEMORY_HOME` when those variables are present in the app's environment). Collections are
discovered the same way as `shared-memory ui`. Optional Ollama settings follow the CLI environment variables
(`SHARED_MEMORY_OLLAMA_MODEL`, `SHARED_MEMORY_OLLAMA_HOST`); remote Ollama hosts remain refused because the app does not
expose `--allow-remote-ollama`. Finder-launched apps do not inherit shell exports unless configured separately.

### Menu bar and window behavior

- The status item shows an original monochrome template icon (three stacked bars and the dot from the app icon, no
  orange in the template; macOS adapts it to light and dark menu bars) with the accessibility label and tooltip
  "Memory Studio".
- The native menu shows real counts from the local ledger (`Facts: N · Pending proposals: M`), then **Open Memory
  Studio**, **Review proposals (Inbox)**, **Memory health**, **Settings**, the explicit opt-in **Notify Me About New
  Proposals**, and **Quit**.
- **Open Memory Studio** shows the single window. Review proposals, Memory health and Settings show it on `/inbox`,
  `/health` and `/settings`; if the Studio HTTP session has ended after idle, the helper starts a fresh session before
  loading the route.
- The red close button and Cmd+W hide the window (`orderOut`) without terminating the app or the helper. Closing the
  last window does not quit. Cmd+W is wired both in the main menu and as a window key equivalent. The Dock icon reopens
  the same window instance; no duplicate windows are created.
- **Quit** and Cmd+Q terminate the app and only its own bundled helper. `applicationWillTerminate` closes the private
  pipe, then sends `SIGTERM` and, after bounded waits, `SIGKILL` to that child PID. It never kills by name or touches
  independent MCP stdio servers, other apps or unrelated processes.

Browser and CLI modes are unchanged:

- `shared-memory ui` still runs `bin/shared-memory.mjs ui` and still refuses to start without an interactive terminal; it
  keeps the "Done (close server)" button.
- `shared-memory review --web` and terminal review are unchanged and keep their "Done" control.
- The packaged app does not replace the CLI; it starts the private bundled entrypoint instead and passes no shell.
  `Done` is omitted only when that private entrypoint starts Studio with the native-wrapper option; the `/close` route
  remains protected by the same session, Origin and CSRF checks for tests and programmatic shutdown.

### Test-only database override

For automated verification only, the packaged app accepts `--test-db <path>`. It is rejected unless the path resolves
to a regular `fictional-*.db` file inside the user's temporary directory (no symlinks, no arbitrary paths, no `--db`
option). Normal launches use the CLI default database. Tests never read or write the personal database.

## Runtime design and security

- The app launches `Contents/Resources/node/bin/node` with `Process` using the bundled private entrypoint
  `Contents/Resources/app/scripts/macos/studio-entrypoint.mjs`. There is no shell, no Terminal and no PATH lookup.
- One helper process owns the local SQLite ledger for the app lifetime. The entrypoint reuses `startStudioServer()` with
  `openBrowser: false`, a no-op log callback and the native-wrapper option. The one-time `/open/<token>` link is written
  once per Studio session as a JSON line on private stdout. It is never put in argv, environment, stderr, temporary files
  or database rows. The app validates every handshake strictly: `http`, host `127.0.0.1`, ephemeral port, no
  credentials/query/fragment, token shape and exact origin prefix.
- The private pipe also carries small line-delimited control messages: the app asks `status` and the helper answers
  with real `facts`, `pending` and opaque SHA-256-derived pending keys (no fact text, sources, raw proposal IDs or
  tokens); when the HTTP session ended, the app can ask `start` and receives a fresh handshake with a new ephemeral
  port/single-use token. The 30-second status timer (with tolerance), menu open, app activation and page navigation
  read the already-open ledger through this pipe. They make no HTTP request, so the Studio server's 15-minute idle
  timer is not extended artificially, and no MCP stdio server is started just for counts.
- `WKWebView` uses `WKWebsiteDataStore.nonPersistent()`. Navigation policy allows only the exact loopback origin and
  port; external schemes/hosts, file URLs and popups (`targetFrame == nil`) are cancelled. The policy of the response
  hands `Content-Disposition: attachment` responses to `WKDownload`; the user chooses the destination with `NSSavePanel`.
  File inputs use `NSOpenPanel`; clipboard copy uses the existing Studio button (`navigator.clipboard` with selection
  fallback). The server's single-use token, HttpOnly `SameSite=Strict` cookie, Host/Origin/CSRF checks, strict CSP,
  digest approval, version checks and 15-minute idle timeout are unchanged.
- When the Studio session stops after idle (or `/close`), the helper stays alive with the database open for menu counts.
  The in-memory file-signer session is disposed with the server (releasing its reference; JavaScript cannot guarantee
  zeroizing every copy), so reopening from the menu within the same helper process is read-only until a new helper
  process is started; encrypted keys still cannot be unlocked without a TTY. Its cached session URL/cookie state is
  cleared. Reopening from the Dock or menu starts a fresh loopback server with a new single-use token and session
  cookie, loads the new boot link into the non-persistent WebView, and then navigates to the requested Studio route.
  Old server ports and old session cookies are no longer accepted.
- Dark mode follows the system by default and the page's compact System/Light/Dark selector otherwise. The theme cookie
  lives in the non-persistent WebKit store for the session and is rendered by the server before paint. The page reports
  the effective theme to a local `WKScriptMessageHandler` (`studioTheme`), and `WKWebView.underPageBackgroundColor`
  plus the SwiftUI shell use the same paper tokens so there is no white flash in dark mode. The status/launch panel uses
  the inverted light/dark colors too.
- Local notifications are opt-in only. Notification permission is never requested at launch, when the menu is built or
  by the 30-second refresh: only clicking **Notify Me About New Proposals** calls `UNUserNotificationCenter`
  `requestAuthorization([.alert])`. Denial or an error keeps the preference off. When enabled, the first snapshot is a
  baseline, existing pending proposals do not notify, each newly appearing pending-proposal hash produces at most one
  discrete passive notification for the batch (`title` "Memory Studio", fixed body "New proposals are waiting for
  review.", no sound or badge), repeated polling does not duplicate it, and turning the option off clears delivered and
  pending Studio notifications. Notification content never includes fact text, proposal content, IDs, sources or
  counts. The local ad hoc build has no Developer ID/notarization and may not be in `/Applications`: on some macOS
  versions UserNotifications authorization or banner delivery for such a build may be refused or behave differently.
  That path is best-effort; if macOS makes notifications impractical, the menu opt-in stays safe (it never prompts
  automatically and no data is shown) and the menu/counts remain fully usable. Do not grant system permissions
  automatically; tests use an injected fake client and never prompt.
- The app is not App Sandboxed and has no network entitlements beyond loopback HTTP; ATS allows local networking only.
  It has no update mechanism, analytics or external requests. The local trust boundary is the same as the CLI/Studio:
  whoever can run commands or open the database as your macOS user can use it.

## Bundle allowlist

`Contents/MacOS/Memory Studio`, `Contents/Info.plist`, `Contents/Resources/AppIcon.icns`,
`Contents/Resources/node/bin/node`, `Contents/Resources/app/` with only `bin/shared-memory.mjs`, the `local/**`
runtime/Studio/asset files, the runtime `src/**` closure and the private entrypoint, plus `Contents/Resources/licenses/`
with the project licences, font OFL texts and the Node.js license. The bundle is checked for an exact file set with no
symlinks and rejected if it contains tests, docs, fixtures, evals, databases, tokens or environment files.

## Verification evidence

`Memory-Studio-1.0.0-arm64.dmg` (build `1001.0.0`) passed disk image, WKWebView and native lifecycle checks. The app is ad hoc signed and not notarized. [Download SHA256SUMS](https://github.com/maizitto/shared-memory-mcp/releases/download/v1.0.0/SHA256SUMS).

### Historical checks: 0.8.0

Observed on macOS 27.0.1 arm64, host Node 22.22.2, 15 December 2026, fictional data only (temporary copies of the
fictional smoke fixture; no personal database, no existing user app closed or modified):

- `node scripts/build-macos-app.mjs`: succeeded. Bundled official Node v22.22.2 archive SHA-256
  `db4b275b83736df67533529a18cc55de2549a8329ace6c7bcc68f8d22d3c9000`; binary SHA-256
  `5c899797c4eb8f1db5563eea56538342ddb3e9276ee1b04a5a1f0f1023d2b011`; architecture `arm64`; links only
  CoreFoundation, Security, `libc++.1.dylib` and `libSystem.B.dylib`; app signature `adhoc`, Node signature official
  Developer ID. DMG `.artifacts/Memory-Studio-0.8.0-arm64.dmg` was created (42,097,284 bytes, SHA-256
  `1b6973088c6515763c617af00f6b3a5603bac4fdbf0cb9f1bc733baf178ce546`; 67 bundle files before the signature file;
  `hdiutil verify` valid), mounted with `Applications -> /Applications` and detached.
- `node scripts/macos/verify-studio-app.mjs`: succeeded. Re-checked allowlist/architecture/dylibs/licences,
  `codesign --verify --deep --strict`, `hdiutil verify`, mount/symlink/inspection/detach, and ran two real native
  harnesses compiled from the app Swift sources against the mounted DMG payload:
  - WKWebView harness: overview/library loading; dark theme selection and cookie persistence across navigation in the
    non-persistent store with dark `underPageBackgroundColor`; rapid navigation ending on active Inbox; real Inbox
    approve POST and redirect; local file input; import preview/confirm (pending proposal only); clipboard copy; JSON
    and Markdown downloads through `WKDownload`; **native wrapper hides Done**; helper alive before shutdown and gone
    after controlled shutdown; non-persistent WebKit store. The temporary DB had `shared.inbox.new` approved at v1, one
    imported pending proposal and zero imported approved facts.
  - Native lifecycle harness: menu template icon (`isTemplate`), all menu labels and action dispatch, real ledger
    counts `Facts: 15 · Pending proposals: 9` from the fictional smoke-dataset copy via the private pipe, explicit
    notification opt-in with zero permission requests at launch, fixed safe content and no duplicate notifications,
    denial staying off, single Studio window, red-close hide, Cmd+W menu/key-equivalent hide, Dock reopen of the same
    window without duplicates/helper exit, session stop (`idle`-equivalent `/close`) keeping the helper alive and counts
    available, reopen starting a fresh single-use Studio session and loading `/inbox` without Done, and clean helper
    shutdown. It uses an injected fake notification client, so it does not touch system permissions.
- Actual `.app` binary lifecycle: launched with a temporary fictional DB; graceful quit via the app's AppleEvent quit
  path (same NSApplication termination path as Cmd+Q) stopped app and Node child while an **independent MCP stdio server
  on the same fictional DB** stayed alive; after quit that independent server completed `tools/list` with **7** tools,
  `get_fact` (`shared.timezone`), `list_facts` (5 facts) and `propose_fact` (persisted pending `shared.after.quit`) and
  exited cleanly; killing the app with `SIGKILL` also stopped its child within the test timeout. Tokens were absent
  from app stdout/stderr.
- Repository gates (see [verification](verification.md)): `npm test` (355 tests), `npm run test:workerd` (30 tests),
  `npm run demo`, `npm run demo:scenarios`, `npm run eval -- --check`, `npm run eval:living -- --check`, `npm run build`,
  `npm run check` and `git diff --check` passed. `test/memory/macos-app.test.mjs` covers the private entrypoint/native
  Done removal, status counts with opaque hashes, session stop/restart with fresh token, auth, test-only DB rejection,
  CLI default path, parent-death orphan cleanup, independent MCP stdio on the same DB after helper quit, and static
  menu/window/notification/security/allowlist contracts on every platform.

Not verified automatically: the live macOS UserNotifications permission dialog/banner on the ad hoc build (tests use a
fake client and do not change system permissions; the permission path being best-effort is documented above), clicking
the status item and menu visually with a mouse, a physical Cmd+W/Cmd+Q keypress (the key-equivalent/menu wiring and the
NSApplication quit path are tested), native `NSOpenPanel`/`NSSavePanel` sheets, macOS x64 or older macOS versions, live
Ollama, real personal databases, Developer ID/notarized Gatekeeper acceptance, App Sandbox, and Windows/Linux
packaging. The DMG and app are local build artifacts under `.artifacts/` and are not committed or published.
