#!/usr/bin/env bash
set -euo pipefail

# Build FileDeck.app (aarch64-apple-darwin, with the filedeckd agent daemon inside) and package filedeck-<version>-macos-arm64.dmg + .sha256.
# Signs and notarises FileDeck.app and the DMG when Developer ID and ASC secrets are configured.

if [ "${FILEDECK_REQUIRE_SIGNING:-0}" = "1" ]; then
  missing=()
  for var in \
    DYNACOM_APPLE_DEVELOPER_ID_P12_BASE64 \
    DYNACOM_APPLE_DEVELOPER_ID_P12_PASSWORD \
    DYNACOM_APPLE_ASC_KEY_ID \
    DYNACOM_APPLE_ASC_ISSUER_ID \
    DYNACOM_APPLE_ASC_KEY_P8_BASE64; do
    if [ -z "${!var:-}" ]; then
      missing+=("$var")
    fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "ERROR: FILEDECK_REQUIRE_SIGNING=1 but required Apple signing/notarisation secrets are missing: ${missing[*]}" >&2
    exit 1
  fi
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(cd "$ROOT/.." && pwd)"
VERSION="${FILEDECK_VERSION_NAME:-0.10.1}"
export FILEDECK_VERSION_NAME="$VERSION"  # fd-app shows it in About
OUT_DIR="${FILEDECK_MACOS_OUT:-$ROOT/dist}"
TARGET="aarch64-apple-darwin"
APP_DIR="$OUT_DIR/FileDeck.app"
DMG="$OUT_DIR/filedeck-${VERSION}-macos-arm64.dmg"
DMG_STAGE="$OUT_DIR/dmg-stage"

KC=""
cleanup() {
  if [ -n "$KC" ]; then
    security delete-keychain "$KC" >/dev/null 2>&1 || true
  fi
  rm -f "$OUT_DIR/cert.p12" "$OUT_DIR/asc.p8" "$OUT_DIR/notarise.zip"
  rm -rf "$DMG_STAGE"
}
trap cleanup EXIT

rm -rf "$APP_DIR" "$DMG_STAGE" "$DMG" "$DMG.sha256"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

echo "==> Building filedeck-desktop for $TARGET"
(
  cd "$ROOT"
  cargo build --release --target "$TARGET" -p fd-app --bin filedeck-desktop
)

TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
cp "$TARGET_DIR/$TARGET/release/filedeck-desktop" "$APP_DIR/Contents/MacOS/filedeck"
chmod 755 "$APP_DIR/Contents/MacOS/filedeck"

# The agent daemon is its own cargo workspace (agent/) with its own pinned toolchain.
echo "==> Building filedeckd for $TARGET"
AGENT_TARGET_DIR="${FILEDECK_AGENT_TARGET_DIR:-$REPO_ROOT/agent/target}"
(
  cd "$REPO_ROOT/agent"
  export CARGO_TARGET_DIR="$AGENT_TARGET_DIR"
  cargo build --release --locked --target "$TARGET" -p filedeckd
)
cp "$AGENT_TARGET_DIR/$TARGET/release/filedeckd" "$APP_DIR/Contents/MacOS/filedeckd"
chmod 755 "$APP_DIR/Contents/MacOS/filedeckd"

# The migration helper replaces the old standalone daemon (see docs/macos-app-daemon.md).
cp "$ROOT/scripts/migrate-macos-daemon.sh" "$APP_DIR/Contents/Resources/migrate-macos-daemon.sh"
chmod 755 "$APP_DIR/Contents/Resources/migrate-macos-daemon.sh"

cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>filedeck</string>
  <key>CFBundleIdentifier</key><string>solutions.dynacom.filedeck</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>FileDeck</string>
  <key>CFBundleDisplayName</key><string>FileDeck</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>CFBundleIconFile</key><string>AppIcon</string>
</dict>
</plist>
EOF

# Build AppIcon.icns from the repo's real favicon if available and macOS iconutil is present.
if [ -f "$REPO_ROOT/web/public/favicon.svg" ] && command -v qlmanage >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  ICONSET="$OUT_DIR/AppIcon.iconset"
  rm -rf "$ICONSET" && mkdir -p "$ICONSET"
  qlmanage -t -s 1024 -o "$OUT_DIR" "$REPO_ROOT/web/public/favicon.svg" >/dev/null 2>&1 || true
  PNG="$OUT_DIR/favicon.svg.png"
  if [ -f "$PNG" ]; then
    for sz in 16 32 128 256 512; do
      sips -z "$sz" "$sz" "$PNG" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
      sz2=$((sz * 2))
      sips -z "$sz2" "$sz2" "$PNG" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
    done
    iconutil -c icns "$ICONSET" -o "$APP_DIR/Contents/Resources/AppIcon.icns" || true
  fi
  rm -rf "$ICONSET" "$PNG"
fi

# Sign and notarise FileDeck.app when Developer ID secrets are provided.
IDENTITY=""
if [ -n "${DYNACOM_APPLE_DEVELOPER_ID_P12_BASE64:-}" ]; then
  KC="$OUT_DIR/build.keychain-db"
  KC_PW="$(openssl rand -hex 16)"
  printf '%s' "$DYNACOM_APPLE_DEVELOPER_ID_P12_BASE64" | base64 -d > "$OUT_DIR/cert.p12"
  security create-keychain -p "$KC_PW" "$KC"
  security set-keychain-settings -lut 21600 "$KC"
  security unlock-keychain -p "$KC_PW" "$KC"
  security import "$OUT_DIR/cert.p12" -P "${DYNACOM_APPLE_DEVELOPER_ID_P12_PASSWORD:?}" -A -t cert -f pkcs12 -k "$KC"
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PW" "$KC"
  security list-keychain -d user -s "$KC"
  IDENTITY="$(security find-identity -v -p codesigning "$KC" | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -n 1)"
  if [ -z "$IDENTITY" ]; then
    echo "ERROR: No Developer ID Application identity found in imported P12." >&2
    exit 1
  fi
  # sign every inner binary before the bundle, so Gatekeeper and notarisation cover all of them
  codesign --force --options runtime --timestamp --sign "$IDENTITY" "$APP_DIR/Contents/MacOS/filedeckd"
  codesign --force --options runtime --timestamp --sign "$IDENTITY" "$APP_DIR/Contents/MacOS/filedeck"
  codesign --force --options runtime --timestamp --sign "$IDENTITY" "$APP_DIR"
  codesign --verify --deep --strict --verbose=2 "$APP_DIR"

  if [ -n "${DYNACOM_APPLE_ASC_KEY_P8_BASE64:-}" ]; then
    printf '%s' "$DYNACOM_APPLE_ASC_KEY_P8_BASE64" | base64 -d > "$OUT_DIR/asc.p8"
    ditto -c -k --keepParent "$APP_DIR" "$OUT_DIR/notarise.zip"
    xcrun notarytool submit "$OUT_DIR/notarise.zip" \
      --key "$OUT_DIR/asc.p8" \
      --key-id "${DYNACOM_APPLE_ASC_KEY_ID:?}" \
      --issuer "${DYNACOM_APPLE_ASC_ISSUER_ID:?}" \
      --wait
    xcrun stapler staple "$APP_DIR"
    spctl -a -t exec -vv "$APP_DIR"
    rm -f "$OUT_DIR/notarise.zip"
  fi
fi

# Package a compressed UDZO DMG installer containing FileDeck.app and /Applications symlink.
mkdir -p "$DMG_STAGE"
ditto "$APP_DIR" "$DMG_STAGE/FileDeck.app"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -volname "FileDeck" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG"
rm -rf "$DMG_STAGE"

# Sign and notarise the DMG when Developer ID and ASC secrets are provided.
if [ -n "$IDENTITY" ]; then
  codesign --force --timestamp --sign "$IDENTITY" "$DMG"
  if [ -n "${DYNACOM_APPLE_ASC_KEY_P8_BASE64:-}" ]; then
    xcrun notarytool submit "$DMG" \
      --key "$OUT_DIR/asc.p8" \
      --key-id "${DYNACOM_APPLE_ASC_KEY_ID:?}" \
      --issuer "${DYNACOM_APPLE_ASC_ISSUER_ID:?}" \
      --wait
    xcrun stapler staple "$DMG"
    xcrun stapler validate "$DMG"
    spctl -a -t open --context context:primary-signature -vv "$DMG"
  fi
fi

(cd "$OUT_DIR" && shasum -a 256 "$(basename "$DMG")" > "$(basename "$DMG").sha256")
ls -lh "$DMG" "$DMG.sha256"
