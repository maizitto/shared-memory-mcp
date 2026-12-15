#!/bin/bash
# Shared Memory Studio: double-click this file in Finder to open Memory Studio.
# Finder starts it in Terminal. It needs Node 22.16+, 23.11+ or 24+ already installed; it installs nothing and
# changes no file. Studio runs on this computer only (127.0.0.1) and prints a one-time link before opening the browser.
#
# Environment (optional): SM_STUDIO_NODE_FALLBACKS = colon-separated Node paths tried when `node` is not on PATH
# (default /opt/homebrew/bin/node:/usr/local/bin/node); SM_STUDIO_NO_DIALOG=1 = never show a macOS dialog.
set -u

SELF="${BASH_SOURCE[0]:-$0}"
while [ -L "$SELF" ]; do
  LINK="$(readlink "$SELF")"
  case "$LINK" in /*) SELF="$LINK" ;; *) SELF="$(dirname "$SELF")/$LINK" ;; esac
done
HERE="$(cd "$(dirname "$SELF")" && pwd -P)"
ROOT="$(cd "$HERE/../.." && pwd -P)"
BIN="$ROOT/bin/shared-memory.mjs"

fail() {
  printf 'Shared Memory Studio\n\n%s\n' "$1" >&2
  if [ -z "${SM_STUDIO_NO_DIALOG:-}" ] && [ "$(uname -s)" = "Darwin" ] && command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'display dialog (item 1 of argv) with title "Shared Memory Studio" buttons {"OK"} default button "OK" with icon caution' -e 'end run' "$1" >/dev/null 2>&1 || true
  fi
  if [ -t 0 ]; then printf '\nPress Return to close this window. ' >&2; read -r _ || true; fi
  exit 1
}

[ -f "$BIN" ] || fail "Cannot find bin/shared-memory.mjs next to this launcher (looked in: $ROOT). Keep the launcher inside the shared-memory-mcp folder."

NODE="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE" ]; then
  OLD_IFS="$IFS"; IFS=':'
  for candidate in ${SM_STUDIO_NODE_FALLBACKS-/opt/homebrew/bin/node:/usr/local/bin/node}; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then NODE="$candidate"; break; fi
  done
  IFS="$OLD_IFS"
fi
[ -n "$NODE" ] || fail "Node.js was not found. Install Node 22.16 or newer from https://nodejs.org, then double-click this launcher again."

VERSION="$("$NODE" -p 'process.versions.node' 2>/dev/null || true)"
IFS=. read -r MAJOR MINOR _ <<EOF2
$VERSION
EOF2
case "$MAJOR" in ''|*[!0-9]*) fail "Could not read the Node version from $NODE." ;; esac
case "$MINOR" in ''|*[!0-9]*) MINOR=0 ;; esac
if [ "$MAJOR" -lt 22 ] || { [ "$MAJOR" -eq 22 ] && [ "$MINOR" -lt 16 ]; } || { [ "$MAJOR" -eq 23 ] && [ "$MINOR" -lt 11 ]; }; then
  fail "Node $VERSION is too old. Studio needs Node 22.16+, 23.11+ or 24+. Install a current Node from https://nodejs.org."
fi

exec "$NODE" "$BIN" ui "$@"
