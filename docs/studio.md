# Memory Studio (0.8.0)

Memory Studio is a local web app for the owner of a shared-memory SQLite file. Assistants propose facts; only you approve them. It adds no schema change, no runtime dependency and no cloud mode: it reads and writes the same local file as the CLI. [Italiano](studio.it.md).

## Start

```sh
shared-memory ui [--collection shared,project] [--db path] [--ollama model] [--no-open]
```

It needs an interactive terminal, binds `127.0.0.1` on a random port, prints a one-time link and opens it in your browser (`--no-open` to skip). On macOS you can double-click `scripts/macos/Shared Memory Studio.command`: it needs Node 22.16+ (or 23.11+/24+) already installed, runs from the repository path, and opens Terminal. It is unsigned and not a packaged app. Close with "Done (close server)" or Ctrl+C; the server also stops after 15 idle minutes.

A self-contained SwiftUI + WKWebView app and DMG (bundled official Node.js, local ad hoc signature, no Homebrew at runtime, native menu bar item with counts and sections, hide-on-close window) can be built locally with `node scripts/build-macos-app.mjs`; see the [macOS app guide](macos-app.md). The native wrapper hides the browser-only "Done (close server)" button; `shared-memory ui` and `review --web` keep it.

For a manual walkthrough on a disposable fictional database, see the [smoke test guide](studio-smoke-test.md) (Italian).

## Sections

| Section | What it does |
| --- | --- |
| Overview | Counts, collections, database file, health summary, shortcuts to the other sections. |
| Library | Search and filter facts, read details and history, create, edit (version-checked), delete, and permanently erase (preview, then confirmation). |
| Inbox | Pending proposals with their digest and advisory suggestions; approve (bound to the exact digest), edit then approve, reject, approve all in a collection. Conflicts show a 409 page, never a silent overwrite. |
| Health | The 0.7 `doctor` report: duplicates, possible conflicts, expired, expiring, not yet valid, stale. Read-only; lexical hints. |
| Activity | The 0.7 changes feed with a baseline, cursors, line diffs, and tombstones without text. It is a change feed, not an audit log, and it does not survive a restore. |
| Context | What an assistant would receive for a topic and budget: whole verbatim facts, estimated tokens (characters ÷ 4), copy button. |
| Settings | Collections, read-only client configuration and instructions, optional Ollama check and reindex, and Import/Export. |

Import turns Markdown bullets or sections into pending proposals after a preview; nothing is approved by importing. Export downloads JSON (full history, including versions of deleted facts and erase records) or Markdown (current facts). There is no restore in Studio.

## Security model

- Loopback only; the Host header is checked, on a random port. The boot link `/open/<token>` works once and sets an `HttpOnly`, `SameSite=Strict` session cookie.
- Every POST needs the same-origin `Origin` header and a CSRF token; only `application/x-www-form-urlencoded` is accepted (256 KiB, imports 1 MiB).
- Content-Security-Policy `default-src 'none'` with `'self'` for script, style, font, image and connect; no inline script or style, no external request, no framing.
- Stored text, proposals and imported files are displayed as data. HTML in them is escaped, never run, and nothing in them is obeyed.
- Studio proposes owner edits through the same ledger (proposal, digest approval, receipt) with the owner principal; it is the same local trust boundary as `review`: whoever can run a terminal as you can use it. Fonts (Inter Tight, IBM Plex Mono) are served from the package under the SIL OFL (`licenses/`).
- When a local signing key is configured, writes require a signature. With an encrypted key, `shared-memory ui` asks for the passphrase with a hidden prompt in the starting terminal; the signer stays in memory for that session and the passphrase is never sent to the browser, HTTP, argv, logs or disk. If the prompt is cancelled or the key is locked/revoked, Studio stays available for safe reading with a "Read-only session" notice and refuses every change before mutation — never an unsigned fallback. Each write re-checks revocation. The native macOS helper has no TTY, so with an encrypted key it starts read-only-safe with that notice. There is no unsigned option in Studio, and `review --web --unsigned` is rejected.
- **Signer session timeout and Block signing:** for an unlocked file-backed signer, the in-memory session expires after 10 minutes without an actual successful signature (`--session-idle-minutes 1..60`, default 10) and after 60 minutes absolute from unlock. GET/polling does not refresh it. External/hardware signers have no passphrase session and require presence per signature. The header shows a CSRF-protected **Block signing** button (`POST /lock`) while the session is unlocked; server close and `SIGINT` dispose the signer reference. After timeout, explicit block or revocation the page shows the existing "Read-only session" notice (with `SESSION_LOCKED`/`SESSION_EXPIRED` for the new cases) and every mutation, including reject/import/reindex, is refused before writing, even if the key file is unencrypted. There is no browser unlock and no automatic reopen in the same server/process; unlock requires restarting `shared-memory ui` (or `review --web`) from a terminal. This signer lifetime is separate from the 15-minute HTTP server idle timeout: reads may keep the HTTP server alive without refreshing the signer, and a signer lock does not stop the HTTP server. Disposal releases references and clears timers; JavaScript cannot guarantee zeroization of every in-memory copy. In the native helper, stopping the Studio server disposes the session and a new helper process is required for a new session (encrypted keys still need a terminal, unavailable to the app).
- Ollama is optional and off by default. Checking reads the model list only; reindexing sends fact text to the configured host. Remote hosts need `--allow-remote-ollama`.

## Keyboard and layout

Skip link, visible focus, labelled controls and live status messages. Shortcuts (ignored while typing or with modifiers; none is destructive): `g` then `o l i h a c s` to jump, `/` to search, `?` for help, Esc to close help. The layout works at 375 px.

## Theme and header behavior

- The compact header selector offers **System** (default), **Light** and **Dark**. System follows `prefers-color-scheme` live; explicit choices override it.
- The choice is stored in a small non-sensitive `sm_studio_theme` session cookie and rendered on `<html data-theme="…">` by the server, so the correct tokens apply before first paint without inline scripts or styles. The same cookie lives in memory in the macOS app's non-persistent WKWebView and persists across navigation for that session.
- Dark mode inverts the paper/ink tokens, keeps the single orange accent, and always uses black text on orange (`--on-accent`). All components, forms, states and the shortcuts dialog use the same tokens; light and dark pairs are checked for WCAG contrast in `test/memory/studio-assets.test.mjs`.
- Header controls use a fixed-width compact selector and cannot be text-selected by repeated clicks. Static assets are cached for the session (`private, max-age=3600`) so navigation does not re-download fonts and re-flow the header; HTML stays `no-store`. Repeated `?`/Shortcuts activations only open one dialog, and a rapid second activation of "Done (close server)" cannot submit twice while the server is closing. The native macOS wrapper omits that button; browser Studio and `review --web` keep it.
- The selector fits at 375 px without horizontal overflow, and changing theme does not move or resize the header at 375 px or 1280 px.

## Evidence and limits

Evidence is native SQLite on macOS (arm64, Node 22.22.2), 15 December 2026, fictional data only:

- `npm test`: 355 tests pass, including HTTP black-box end-to-end tests against a real ephemeral server (Node `fetch`), keep-alive close tests with a browser-like pooled socket, child-process exit checks for Studio and `review --web` (Node HTTP client, not a full browser), and the macOS wrapper entrypoint/status/session-restart/independent-MCP tests.
- Manual check in headless Chrome 159 on macOS with a temporary fictional database copy: all pages at 1280 px and 375 px in Light and Dark without horizontal overflow, controls of at least 44 px, three fonts loaded, keyboard order, shortcuts and copy to clipboard working, reduced motion honored, and the real "Done (close server)" form POST returning the complete confirmation page before the process exits. The same run exercised System/Light/Dark switching (including `prefers-color-scheme` emulation), pre-paint persistence across navigation, theme selector stability, rapid clicks on active and consecutive navigation tabs, repeated Shortcuts/Done activations, no console/CSP errors, and cached asset reuse after the first load.
- Real WKWebView and native lifecycle harnesses (`scripts/macos/verify-studio-app.mjs`, compiled from the app sources against the mounted DMG payload): dark theme change persisted across navigation in the non-persistent store, `underPageBackgroundColor` followed the dark paper, and a rapid navigation sequence finished on the correct active tab with no cancellation failure reported. The harness covers approve, import preview/confirm, clipboard, JSON/Markdown downloads, native-wrapper Done removal and controlled child-process exit; browser "Done" stays covered by Node tests. The menu bar counts/menu, single-window hide/reopen, notification opt-in/deduplication (fake client, no system prompts), idle session restart and an independent MCP stdio server after real app quit are covered by `verify-studio-app.mjs` and `test/memory/macos-app.test.mjs`; see [macOS app](macos-app.md).
- Not tested: Safari and Firefox, screen readers, Windows, Node 24, Ubuntu CI for 0.8.0, the macOS launcher through Finder double-click (only its script logic), cloud deployment, live Ollama (mock embeddings only).
- Doctor, suggestions and the token estimate are lexical hints, not a quality benchmark.
