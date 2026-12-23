#!/usr/bin/env bash
set -eu

GO_BIN="${GO:-}"
if [[ -z "$GO_BIN" ]]; then
  if command -v go >/dev/null 2>&1; then
    GO_BIN="$(command -v go)"
  elif [[ -x "../../../target/go/bin/go" ]]; then
    GO_BIN="../../../target/go/bin/go"
  else
    echo "go toolchain not found" >&2
    exit 1
  fi
fi

"$GO_BIN" build -trimpath -ldflags="-s -w" -o "$1" .
