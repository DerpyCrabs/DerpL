#!/usr/bin/env bash
# Build the pinned upstream tree and Linux static library used by the SDK.
set -euo pipefail
cd "$(dirname "$0")/../.."
src=$PWD/target/rune-src
revision=f80b6982dee46f375e208f601c5f97de2000d3cb
patch=$PWD/libs/rune/native/orderly-exit.patch
mkdir -p target
if [[ ! -e "$src" ]]; then
    git clone --no-checkout --no-hardlinks "${RUNE_REPOSITORY:-https://github.com/anomalyco/rune.git}" "$src"
    git -C "$src" checkout --detach "$revision"
fi
[[ $(git -C "$src" rev-parse HEAD) == "$revision" ]] || { echo "Expected Rune $revision in $src" >&2; exit 1; }
# Compare the entire tracked source against a temporary index, without
# overwriting local changes or changing the checkout's real index.
index=$(mktemp -d)
trap 'rm -rf -- "$index"' EXIT
(
    export GIT_INDEX_FILE="$index/expected"
    git -C "$src" read-tree "$revision"
    git -C "$src" apply --cached "$patch"
    if git -C "$src" apply --check "$patch" 2>/dev/null; then git -C "$src" apply "$patch"; fi
    git -C "$src" diff --exit-code --quiet || { echo "Unexpected changes in $src" >&2; exit 1; }
    [[ -z $(git -C "$src" ls-files --others --exclude-standard) ]] || { echo "Unpinned input in $src" >&2; exit 1; }
)
export CARGO_TARGET_DIR="$PWD/target/rune-native"
cargo +1.99.1 build --locked --release --manifest-path libs/rune/native/Cargo.toml --lib --example reference
