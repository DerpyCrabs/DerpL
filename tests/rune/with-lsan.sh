#!/usr/bin/env bash
# Apply only to the sanitized test command. Keep unrelated leaks fatal.
set -euo pipefail
dir=$(cd "$(dirname "$0")" && pwd)
export VK_LOADER_DISABLE_DYNAMIC_LIBRARY_UNLOADING=1
options="suppressions=$dir/nvidia.lsan:print_suppressions=0"
if [[ ${2:-} == test ]]; then
    # derp test rejects processes surviving a case. Use the in-process
    # symbolizer so llvm-symbolizer cannot outlive an otherwise clean case.
    options="$options:external_symbolizer_path="
fi
export LSAN_OPTIONS="$options${LSAN_OPTIONS:+:$LSAN_OPTIONS}"
exec "$@"
