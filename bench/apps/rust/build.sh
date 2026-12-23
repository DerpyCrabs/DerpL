#!/usr/bin/env bash
set -eu
export CARGO_TARGET_DIR=../../../target/apps-cargo
cargo build --release --locked
cp "$CARGO_TARGET_DIR/release/app-rust" "$1"
