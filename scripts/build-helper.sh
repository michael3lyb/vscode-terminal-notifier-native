#!/usr/bin/env bash
# Build TerminalNotifierHelper.app into bin/TerminalNotifierHelper.app
# Steps:
#   1. Swift build (release, universal if possible)
#   2. Assemble .app bundle layout
#   3. Copy Info.plist, icon (if present)
#   4. Ad-hoc code-sign
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HELPER_DIR="$ROOT/helper"
OUT_DIR="$ROOT/bin"
APP_NAME="TerminalNotifierHelper.app"
APP_PATH="$OUT_DIR/$APP_NAME"
CONTENTS="$APP_PATH/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"

echo "==> Cleaning previous build"
rm -rf "$APP_PATH"
mkdir -p "$MACOS_DIR" "$RES_DIR"

echo "==> Building Swift helper (release, arm64 + x86_64 if possible)"
cd "$HELPER_DIR"

ARCH_FLAGS=()
# Produce a universal binary by building both archs and lipo-ing them.
# If either arch fails (e.g. SDK missing), fall back to the host arch only.
BUILD_UNIVERSAL=1
if ! swift build -c release --arch arm64 --arch x86_64 >/dev/null 2>&1; then
    BUILD_UNIVERSAL=0
    echo "    universal build failed; falling back to host arch"
    swift build -c release
fi

if [ "$BUILD_UNIVERSAL" = "1" ]; then
    BIN_PATH="$(swift build -c release --arch arm64 --arch x86_64 --show-bin-path)"
else
    BIN_PATH="$(swift build -c release --show-bin-path)"
fi
cp "$BIN_PATH/TerminalNotifierHelper" "$MACOS_DIR/TerminalNotifierHelper"
chmod +x "$MACOS_DIR/TerminalNotifierHelper"

echo "==> Installing Info.plist"
cp "$HELPER_DIR/Info.plist" "$CONTENTS/Info.plist"

if [ -f "$HELPER_DIR/Resources/AppIcon.icns" ]; then
    cp "$HELPER_DIR/Resources/AppIcon.icns" "$RES_DIR/AppIcon.icns"
    # Info.plist already references AppIcon via CFBundleIconFile when present;
    # absence is tolerated — the OS uses a generic icon.
fi

echo "==> Ad-hoc code-signing"
codesign --force --sign - --timestamp=none "$APP_PATH"

echo "==> Verifying signature"
codesign --verify --verbose "$APP_PATH" || true

echo "==> Built: $APP_PATH"
