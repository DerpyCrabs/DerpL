#!/usr/bin/env bash
set -eu

out="$1"
mkdir -p "$(dirname "$out")"

cc="${CC:-gcc}"
cflags="$(pkg-config --cflags yyjson glib-2.0 libevent)"
libs="$(pkg-config --libs yyjson glib-2.0 libevent)"

extra=()
if [[ ${2:-} == pico ]]; then
    rev=dd573d8fa9264c646a400e96ce9f07dea6f156e4
    src="../../../target/picohttpparser-$rev"
    mkdir -p ../../../target
    if [[ ! -d "$src" ]]; then
        tmp=$(mktemp -d ../../../target/pico.XXXXXXXX)
        trap 'rm -rf "$tmp"' EXIT
        git -C "$tmp" init -q
        git -C "$tmp" fetch --quiet --depth=1 https://github.com/h2o/picohttpparser.git "$rev"
        git -C "$tmp" checkout -q "$rev" -- picohttpparser.c picohttpparser.h
        mv -T "$tmp" "$src"
    fi
    # Enable the parser's SIMD path only on machines that support it.
    simd=()
    if grep -qw sse4_2 /proc/cpuinfo; then simd=(-msse4.2); fi
    parser=$(mktemp "$out.parser.XXXXXXXX.o")
    trap 'rm -f "$parser"' EXIT
    "$cc" -O3 "${simd[@]}" -c "$src/picohttpparser.c" -o "$parser"
    extra=(-DUSE_PICO -I"$src" pico.c "$parser")
fi

# shellcheck disable=SC2086
"$cc" -std=c23 -O3 -flto=auto -DNDEBUG -Wall -Wextra \
    $cflags \
    -o "$out" \
    main.c "${extra[@]}" \
    $libs
