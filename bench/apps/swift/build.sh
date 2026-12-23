#!/usr/bin/env bash
set -eu

OUT="$1"
PRODUCT="${2:-app-swift}"
ROOT="$(cd "$PWD/../../.." && pwd)"
SCRATCH="$ROOT/target/swift-build"

EXTRA_FLAGS=()
if ! command -v swiftc >/dev/null 2>&1; then
    export PATH="$ROOT/target/swift/usr/bin:$PATH"
    export LD_LIBRARY_PATH="$ROOT/target/swift/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    EXTRA_FLAGS+=(-Xlinker -rpath -Xlinker "$ROOT/target/swift/usr/lib/swift/linux")
    EXTRA_FLAGS+=(-Xlinker -rpath -Xlinker "$ROOT/target/swift/usr/lib")
fi

swift build -c release --product "$PRODUCT" --scratch-path "$SCRATCH" "${EXTRA_FLAGS[@]}"
cp -f "$SCRATCH/release/$PRODUCT" "$OUT"
