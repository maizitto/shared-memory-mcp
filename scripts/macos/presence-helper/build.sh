#!/bin/sh
# Optional, local-only build. No install, provisioning or distribution signing.
set -eu
umask 077

if [ "$(/usr/bin/uname -s)" != Darwin ]; then
    echo 'The presence helper build requires macOS and the Swift toolchain.' >&2
    exit 1
fi

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
repo=$(CDPATH= cd -- "$here/../../.." && pwd -P)
temp=$(CDPATH= cd -- "${TMPDIR:-$(/usr/bin/getconf DARWIN_USER_TEMP_DIR)}" && pwd -P)
case "$temp/" in
    "$repo/"*) echo 'TMPDIR must be outside the repository.' >&2; exit 1 ;;
esac
out=$(/usr/bin/mktemp -d "$temp/shared-memory-presence.XXXXXXXX")
trap 'rm -rf -- "$out"' EXIT

/usr/bin/xcrun swiftc -O -swift-version 5 -target "$(/usr/bin/uname -m)-apple-macos13.0" \
    -module-cache-path "$out/module-cache" \
    "$here/main.swift" "$here/PresenceHelperCLI.swift" "$here/../app/StudioKeychainSigner.swift" \
    -o "$out/shared-memory-presence-helper"
rm -rf -- "$out/module-cache"
trap - EXIT
printf '%s\n' "$out/shared-memory-presence-helper"
