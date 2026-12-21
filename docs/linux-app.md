# Memory Studio for Linux

The Linux desktop package is a **build target**, not yet a verified Ubuntu application release. It targets Ubuntu 24.04 amd64 and produces `.artifacts/memory-studio_<package-version>_amd64.deb`.

This guide is for the source checkout and is not included in the npm archive.

## Build

Build on Ubuntu 24.04 amd64 with network access (only to fetch the official Node archive), Node.js for the build script, a C compiler, `pkg-config`, `dpkg-deb`, GTK 3 development files and WebKitGTK 4.1 development files. Install those build prerequisites using your distribution's normal package manager if needed; the build itself does not use sudo or install anything.

```sh
npm run build:linux
```

The script pins Node.js 22.22.2 Linux x64 and its official archive SHA-256, checks the extracted binary, its Node version, SQLite support and bundled Node license, then compiles the GTK3/WebKitGTK 4.1 wrapper. Runtime code is copied from an explicit allowlist into `/opt/memory-studio/runtime/`; the app-local launcher and Node binary are installed beside it. C source is only a build input and is not included. The package includes an icon, desktop entry, project/third-party notices and Node license. Debian dependencies declare the Ubuntu 24.04 GTK/WebKit and Node runtime libraries. Build artifacts and the downloaded toolchain stay under ignored `.artifacts/`.

Installation/removal through the system package manager is an explicit operator action and may require privileges; building does not. The package does not configure repositories, deploy, install MCP clients, or include a database, preferences, credentials or other personal data. Runtime data remains under the user's home directory.

## Verification and limits

The archive checksum is pinned to the official Node.js release checksum list; the exact Node license is shipped in the package. GTK/WebKit libraries are system dependencies, not bundled.

On 2026-12-20 an emulated `ubuntu:24.04` amd64 Docker run built and installed the 0.9.0 `.deb` with `dpkg`. A non-root user launched the installed wrapper with its real launcher and bundled Node under Xvfb/Openbox. Screen OCR confirmed Studio navigation and the empty local database view. The window closed with Alt+F4, the process exited successfully, and package removal removed the executable. The container lacked the AT-SPI accessibility bus. This run predates the local 0.8 purge upgrade fix.

The target is Ubuntu 24.04 amd64 only. The operator accepted the Docker/Xvfb smoke test for 1.0. Native desktop installation, menu launch, notifications, accessibility and Wayland remain unverified. The manual smoke test below is a follow-up for a native Ubuntu desktop.

Linux has no tray or biometric integration. Opt-in local proposal notifications are implemented in the wrapper but delivery has not been verified on an Ubuntu desktop. The checkbox starts unchecked each launch. The initial pending count is a baseline; while opted in, a later increase causes the wrapper to request a generic desktop notification, with no proposal details. No independent Linux security review has been performed.

## Manual smoke test on Ubuntu 24.04 amd64

Use a disposable Ubuntu desktop or a dedicated test user, with desktop notifications allowed and Do Not Disturb off. Use only a fresh database and fictional proposals. Install the locally built package as an explicit operator action, from the checkout:

```sh
version=$(node -p "require('./package.json').version")
sudo apt install "./.artifacts/memory-studio_${version}_amd64.deb"
```

In the desktop user's terminal, isolate the data and pre-seed one pending proposal. This uses the installed Node and runtime, without configuring an MCP client:

```sh
smoke=$(mktemp -d)
export SHARED_MEMORY_HOME="$smoke"
export SHARED_MEMORY_DB="$smoke/memory.db"
export SHARED_MEMORY_KEYS_DIR="$smoke/keys"
unset SHARED_MEMORY_KEY_PASSPHRASE SHARED_MEMORY_OLLAMA_MODEL SHARED_MEMORY_OLLAMA_HOST

app=/opt/memory-studio
propose() {
  printf '# Fictional Aurora smoke test\n\n%s\n' "$1" > "$smoke/proposal.md"
  "$app/node" "$app/runtime/bin/shared-memory.mjs" import "$smoke/proposal.md"
}
propose 'Fictional marker A: present at launch.'
"$app/memory-studio" &
```

1. Check that the **Memory Studio** launcher and icon appear in the application menu. In the window you just launched, check that Studio loads, the Inbox shows marker A, the notification checkbox is unchecked, and no notification appears at startup.
2. Leave notifications off and run `propose 'Fictional marker B: notifications off.'`. Allow a few seconds for polling; reload the Inbox if necessary to see the new proposal. No notification should appear.
3. Check **Notify me about new proposals**. Existing proposals should not trigger a notification. Run `propose 'Fictional marker C: notifications on.'`. Expect a single **Memory Studio** notification saying “New proposals are waiting for review.” It should contain no proposal text, IDs, or counts, and should not repeat while the count stays unchanged.
4. Uncheck the box and run `propose 'Fictional marker D: notifications off again.'`. Confirm the proposal appears in the Inbox without a new notification. Review a proposal in Studio to confirm that it remains pending until explicitly approved.
5. Close the window and check that its bundled Node helper (`/opt/memory-studio/node` running `launcher.mjs`) exits. Relaunch with the same fixture environment and confirm the Inbox still loads and notifications start off. Close the app again, then run `sudo apt remove memory-studio`. Check that the launcher and installed executable are gone and that the fixture database still exists. Delete the temporary directory after recording the results.

Record the package version, Ubuntu desktop/session type, and observed outcomes separately from the Docker build result. If notification delivery fails, record the desktop notification settings and the failure; do not mark it as verified.
