#!/usr/bin/env bash
set -eu

OUT="$1"
BUN="${BUN:-bun}"

"$BUN" build --compile --aot --minify --outfile="$OUT" ./app.ts
