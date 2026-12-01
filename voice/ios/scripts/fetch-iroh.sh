#!/bin/bash
# Fetch iroh's Swift binding for the link (LinkCore.swift), pinned and checked.
#   iroh-ffi v1.2.0 (n0-computer/iroh-ffi, MIT or Apache 2.0), built on iroh 1.4.1: the same
#   iroh the Mac sidecar (voice/link) pins. Bump both together.
# Two files, each checked against a sha256 written here:
#   Iroh.xcframework   the prebuilt static library from the GitHub release (about 40 MB zipped,
#                      122 MB unpacked: iPhone, simulator, Mac slices)
#   IrohLib.swift      the generated Swift wrapper from the same tag
# They land in ios/vendor/IrohLib/ (not committed); ios/vendor/IrohLib/IrohLib.podspec makes
# them a local pod. Plain curl over https: no git, no Swift package resolution, no keychain.
# Idempotent: does nothing when the right files are already there.
set -euo pipefail
TAG=v1.2.0
ZIP_SHA=4a97b06ecb1d418e17a96a45b6c7e5d063a12a6dfb6600389a7b5b2ae21ae18a
SWIFT_SHA=63fbfbc1a1761165d192682ca0aff360abdfcad805449017a0c7f508754993ca
DEST="$(cd "$(dirname "$0")/.." && pwd)/vendor/IrohLib"
STAMP="$DEST/.fetched"
want="$TAG $ZIP_SHA $SWIFT_SHA"
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$want" ] && [ -d "$DEST/Iroh.xcframework" ] && [ -f "$DEST/IrohLib.swift" ]; then
    exit 0
fi
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/iroh-fetch.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
echo "fetch-iroh: downloading iroh-ffi $TAG"
# IROH_ZIP: a copy already on disk (still checked).
if [ -n "${IROH_ZIP:-}" ] && [ -f "$IROH_ZIP" ]; then cp "$IROH_ZIP" "$TMP/x.zip"; else
    curl -fsSL --retry 3 -o "$TMP/x.zip" "https://github.com/n0-computer/iroh-ffi/releases/download/$TAG/IrohLib.xcframework.zip"
fi
[ "$(sha "$TMP/x.zip")" = "$ZIP_SHA" ] || { echo "fetch-iroh: xcframework checksum mismatch" >&2; exit 1; }
curl -fsSL --retry 3 -o "$TMP/IrohLib.swift" "https://raw.githubusercontent.com/n0-computer/iroh-ffi/$TAG/IrohLib/Sources/IrohLib/IrohLib.swift"
[ "$(sha "$TMP/IrohLib.swift")" = "$SWIFT_SHA" ] || { echo "fetch-iroh: IrohLib.swift checksum mismatch" >&2; exit 1; }
mkdir "$TMP/x"
unzip -q "$TMP/x.zip" -d "$TMP/x"
[ -f "$TMP/x/Iroh.xcframework/ios-arm64/libiroh_ffi.a" ] || { echo "fetch-iroh: unexpected archive layout" >&2; exit 1; }
mkdir -p "$DEST"
rm -rf "$DEST/Iroh.xcframework" "$DEST/IrohLib.swift" "$STAMP"
mv "$TMP/x/Iroh.xcframework" "$DEST/Iroh.xcframework"
mv "$TMP/IrohLib.swift" "$DEST/IrohLib.swift"
echo "$want" >"$STAMP"
echo "fetch-iroh: ready in $DEST"
