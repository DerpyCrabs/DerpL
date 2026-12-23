#!/usr/bin/env bash
set -eu
out="$1"
../../../bin/derp build derp.toml --release --verify-elide-checks --target-dir ../../../target/derp-app-build -o "$out"
