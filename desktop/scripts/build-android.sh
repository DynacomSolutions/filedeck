#!/usr/bin/env bash
set -euo pipefail

# FILEDECK_VERSION_NAME (from the environment) is built into the app and shown in About.
# Build the FileDeck Rune Android library (libfd_app.so) and stage it plus Rune's
# Kotlin host sources into desktop/android for Gradle bundleRelease / assembleRelease.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ANDROID_DIR="$ROOT/android"
ABIS="${FILEDECK_ANDROID_ABIS:-arm64-v8a}"
PROFILE="${FILEDECK_CARGO_PROFILE:-release}"
CARGO_FLAGS=()
if [ "$PROFILE" = "release" ]; then
  CARGO_FLAGS+=(--release)
fi

NDK_HOME="${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_HOME:-}}"
if [ -z "$NDK_HOME" ] && [ -n "${ANDROID_HOME:-}" ]; then
  NDK_HOME="$(ls -1d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -n 1 || true)"
fi
if [ -z "$NDK_HOME" ] || [ ! -d "$NDK_HOME" ]; then
  echo "error: ANDROID_NDK_LATEST_HOME (or ANDROID_HOME/ndk/*) is not set" >&2
  exit 1
fi

NDK_BIN="$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"

for abi in $ABIS; do
  case "$abi" in
    arm64-v8a)   triple="aarch64-linux-android" ;;
    x86_64)      triple="x86_64-linux-android" ;;
    *)           echo "error: unsupported ABI: $abi" >&2; exit 1 ;;
  esac

  cc_path="$(ls -1 "$NDK_BIN/${triple}"*-clang | sort -V | tail -n 1)"
  ar_path="$NDK_BIN/llvm-ar"
  env_key="${triple//-/_}"
  linker_key="$(echo "$env_key" | tr '[:lower:]' '[:upper:]')"

  echo "==> Building fd-app for $triple ($abi, $PROFILE)"
  (
    cd "$ROOT"
    export "CC_${env_key}=$cc_path"
    export "AR_${env_key}=$ar_path"
    export "CARGO_TARGET_${linker_key}_LINKER=$cc_path"
    cargo build --target "$triple" -p fd-app --lib "${CARGO_FLAGS[@]}"
  )

  so_src="$TARGET_DIR/$triple/$PROFILE/libfd_app.so"
  jni_dst="$ANDROID_DIR/app/src/main/jniLibs/$abi"
  mkdir -p "$jni_dst"
  cp "$so_src" "$jni_dst/libfd_app.so"
done

# Locate Rune's Kotlin host sources from Cargo metadata (git checkout of anomalyco/rune).
RUNE_MANIFEST="$(cd "$ROOT" && cargo metadata --format-version 1 | python3 -c '
import json, sys
meta = json.load(sys.stdin)
for pkg in meta["packages"]:
    if pkg["name"] == "rune":
        print(pkg["manifest_path"])
        break
')"
RUNE_JAVA="$(dirname "$RUNE_MANIFEST")/android/src/main/java"
if [ ! -d "$RUNE_JAVA" ]; then
  echo "error: Rune Android Kotlin host sources not found at $RUNE_JAVA" >&2
  exit 1
fi

RUNE_DST="$ANDROID_DIR/app/src/main/rune-java"
rm -rf "$RUNE_DST"
mkdir -p "$RUNE_DST"
cp -R "$RUNE_JAVA"/. "$RUNE_DST"/
echo "==> Staged Rune host sources and JNI libraries into $ANDROID_DIR"
