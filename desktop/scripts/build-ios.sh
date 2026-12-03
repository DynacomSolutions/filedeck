#!/usr/bin/env bash
set -euo pipefail

# Build the FileDeck iOS app (solutions.dynacom.filedeck) on macOS with Xcode.
#
#   1. Compile crates/fd-ios (the C ABI over Rune) to a static library for aarch64-apple-ios.
#   2. Generate the Xcode project from ios/project.yml with XcodeGen.
#   3. FILEDECK_REQUIRE_SIGNING=1: archive with automatic signing through the App Store Connect
#      API key, export desktop/dist/filedeck-<version>-ios.ipa + .sha256, and (with
#      FILEDECK_UPLOAD=1) upload the IPA to TestFlight.
#      Otherwise: build the app for iphoneos with code signing off, to prove that it compiles and
#      links. Nothing is produced for release.
#
# Environment:
#   FILEDECK_VERSION_NAME       marketing version, default 0.10.1
#   FILEDECK_BUILD_NUMBER       CFBundleVersion, must rise with every upload, default 1
#   FILEDECK_REQUIRE_SIGNING    1 = signed IPA (needs the three DYNACOM_APPLE_ASC_* secrets)
#   FILEDECK_UPLOAD             1 = upload the signed IPA to TestFlight
#   DYNACOM_APPLE_ASC_KEY_ID, DYNACOM_APPLE_ASC_ISSUER_ID, DYNACOM_APPLE_ASC_KEY_P8_BASE64
#   FILEDECK_IOS_OUT            output folder, default desktop/dist

REQUIRE_SIGNING="${FILEDECK_REQUIRE_SIGNING:-0}"
UPLOAD="${FILEDECK_UPLOAD:-0}"
if [ "$UPLOAD" = "1" ] && [ "$REQUIRE_SIGNING" != "1" ]; then
  echo "ERROR: FILEDECK_UPLOAD=1 needs FILEDECK_REQUIRE_SIGNING=1" >&2
  exit 1
fi

if [ "$REQUIRE_SIGNING" = "1" ]; then
  missing=()
  for var in DYNACOM_APPLE_ASC_KEY_ID DYNACOM_APPLE_ASC_ISSUER_ID DYNACOM_APPLE_ASC_KEY_P8_BASE64; do
    if [ -z "${!var:-}" ]; then
      missing+=("$var")
    fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "ERROR: FILEDECK_REQUIRE_SIGNING=1 but required App Store Connect secrets are missing: ${missing[*]}" >&2
    exit 1
  fi
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IOS_DIR="$ROOT/ios"
VERSION="${FILEDECK_VERSION_NAME:-0.10.1}"
export FILEDECK_VERSION_NAME="$VERSION"  # fd-app shows it in About
BUILD_NUMBER="${FILEDECK_BUILD_NUMBER:-1}"
OUT_DIR="${FILEDECK_IOS_OUT:-$ROOT/dist}"
TEAM_ID="3HAUJ9AR87"
BUNDLE_ID="solutions.dynacom.filedeck"
TARGET="aarch64-apple-ios"
IPA="$OUT_DIR/filedeck-${VERSION}-ios.ipa"
WORK_DIR="$IOS_DIR/build"
ARCHIVE="$WORK_DIR/FileDeck.xcarchive"
EXPORT_DIR="$WORK_DIR/export"
RUST_LIB_DIR="$WORK_DIR/rust"
KEY_DIR="$WORK_DIR/keys"
ASC_KEY_FILE="$KEY_DIR/AuthKey_${DYNACOM_APPLE_ASC_KEY_ID:-unset}.p8"
ALTOOL_KEY_DIR="$HOME/.appstoreconnect/private_keys"
ALTOOL_KEY_FILE="$ALTOOL_KEY_DIR/AuthKey_${DYNACOM_APPLE_ASC_KEY_ID:-unset}.p8"

cleanup() {
  rm -rf "$KEY_DIR"
  if [ "$UPLOAD" = "1" ]; then
    rm -f "$ALTOOL_KEY_FILE"
  fi
}
trap cleanup EXIT

rm -rf "$ARCHIVE" "$EXPORT_DIR" "$RUST_LIB_DIR" "$KEY_DIR"
mkdir -p "$OUT_DIR" "$RUST_LIB_DIR"

echo "==> Building fd-ios static library for $TARGET"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
LIBS_LOG="$WORK_DIR/native-static-libs.log"
(
  cd "$ROOT"
  # The static library carries no link flags. rustc lists the system libraries that it needs.
  CARGO_TERM_COLOR=never cargo rustc --release --target "$TARGET" -p fd-ios --lib --crate-type staticlib \
    -- --print native-static-libs 2>&1 | tee "$LIBS_LOG"
)
cp "$TARGET_DIR/$TARGET/release/libfd_ios.a" "$RUST_LIB_DIR/libfd_ios.a"
NATIVE_LIBS="$(sed -n 's/.*native-static-libs: //p' "$LIBS_LOG" | tail -n 1 | tr -d '\033' | sed 's/\[[0-9;]*m//g')"
echo "==> System libraries for the link: ${NATIVE_LIBS:-<none reported>}"
# -lfd_ios first, then what rustc reports. Rust's own -lSystem and -lc are harmless on iOS.
LDFLAGS="-lfd_ios $NATIVE_LIBS -lc++ -framework Metal -framework QuartzCore -framework UIKit"

echo "==> Generating the Xcode project"
(cd "$IOS_DIR" && xcodegen generate --spec project.yml --project .)

COMMON_SETTINGS=(
  "DEVELOPMENT_TEAM=$TEAM_ID"
  "PRODUCT_BUNDLE_IDENTIFIER=$BUNDLE_ID"
  "MARKETING_VERSION=$VERSION"
  "CURRENT_PROJECT_VERSION=$BUILD_NUMBER"
  "OTHER_LDFLAGS=$LDFLAGS"
)

if [ "$REQUIRE_SIGNING" != "1" ]; then
  echo "==> Unsigned build (FILEDECK_REQUIRE_SIGNING is not 1): proves that the app compiles and links"
  xcodebuild build \
    -project "$IOS_DIR/FileDeck.xcodeproj" \
    -scheme FileDeck \
    -configuration Release \
    -sdk iphoneos \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$WORK_DIR/derived" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" \
    "${COMMON_SETTINGS[@]}"
  echo "OK: unsigned iphoneos build succeeded; no IPA is produced without signing."
  exit 0
fi

mkdir -p "$KEY_DIR"
printf '%s' "$DYNACOM_APPLE_ASC_KEY_P8_BASE64" | base64 --decode > "$ASC_KEY_FILE"
chmod 600 "$ASC_KEY_FILE"
AUTH_ARGS=(
  -allowProvisioningUpdates
  -authenticationKeyPath "$ASC_KEY_FILE"
  -authenticationKeyID "$DYNACOM_APPLE_ASC_KEY_ID"
  -authenticationKeyIssuerID "$DYNACOM_APPLE_ASC_ISSUER_ID"
)

# The team may have no registered devices, and an automatic Development profile needs one. So the
# archive is built without signing, and `-exportArchive` signs it with the cloud-managed
# distribution certificate and profile (automatic signing through the API key).
echo "==> Archiving FileDeck $VERSION ($BUILD_NUMBER) unsigned, team $TEAM_ID"
xcodebuild archive \
  -project "$IOS_DIR/FileDeck.xcodeproj" \
  -scheme FileDeck \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$ARCHIVE" \
  -derivedDataPath "$WORK_DIR/derived" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  "${COMMON_SETTINGS[@]}"

echo "==> Signing and exporting the IPA (app-store-connect, automatic signing)"
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$IOS_DIR/ExportOptions.plist" \
  "${AUTH_ARGS[@]}"

EXPORTED="$(ls -1 "$EXPORT_DIR"/*.ipa 2>/dev/null | head -n 1 || true)"
if [ -z "$EXPORTED" ]; then
  echo "ERROR: xcodebuild -exportArchive produced no .ipa in $EXPORT_DIR" >&2
  ls -la "$EXPORT_DIR" >&2 || true
  exit 1
fi
rm -f "$IPA" "$IPA.sha256"
cp "$EXPORTED" "$IPA"
(cd "$OUT_DIR" && shasum -a 256 "$(basename "$IPA")" > "$(basename "$IPA").sha256")
echo "==> Wrote $IPA"
cat "$IPA.sha256"

if [ "$UPLOAD" = "1" ]; then
  echo "==> Uploading to TestFlight with the App Store Connect API key"
  mkdir -p "$ALTOOL_KEY_DIR"
  cp "$ASC_KEY_FILE" "$ALTOOL_KEY_FILE"
  xcrun altool --upload-app \
    --type ios \
    --file "$IPA" \
    --apiKey "$DYNACOM_APPLE_ASC_KEY_ID" \
    --apiIssuer "$DYNACOM_APPLE_ASC_ISSUER_ID"
  echo "OK: uploaded to App Store Connect (TestFlight processing runs on Apple's side)."
fi
