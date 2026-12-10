#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
export DERP_STD_DIR="$root/std" ASAN_OPTIONS=detect_leaks=1:halt_on_error=1 UBSAN_OPTIONS=halt_on_error=1
mkdir -p target
work=$(mktemp -d "$root/target/v2-g4.XXXXXXXX")
echo "Verification artifacts: $work"
seed=$root/bin/derpc
"$seed" emit-c bootstrap/main.derp -o "$work/stage2.c"
clang -std=c23 -O0 -fno-strict-aliasing -fwrapv "$work/stage2.c" -o "$work/derpc"
compiler=$work/derpc
"$compiler" emit-c bootstrap/main.derp -o "$work/stage3.c"
cmp "$work/stage2.c" "$work/stage3.c"
clang -std=c23 -O0 -fsanitize=address,undefined -fno-strict-aliasing -fwrapv "$work/stage2.c" -o "$work/derpc-asan"
"$work/derpc-asan" emit-c bootstrap/main.derp -o "$work/stage3-asan.c"
cmp "$work/stage3.c" "$work/stage3-asan.c"

cp -R tests/fixtures/v2_g4/{package,ffi,drm} "$work/"
pkg="$work/package"
"$compiler" build "$pkg" -o "$work/protocol"
test -f "$pkg/src/generated.derp"
assert_version() {
    local rc=0
    "$work/protocol" || rc=$?
    [[ $rc == "$1" ]]
}
assert_version 37
python3 - "$compiler" "$pkg" <<'PY'
import subprocess, sys, time
start = time.perf_counter_ns()
p = subprocess.run([sys.argv[1], "check", sys.argv[2]], capture_output=True, check=True)
elapsed = (time.perf_counter_ns() - start) / 1e6
assert b"[derpc codegen] HIT" in p.stderr, p.stderr
assert elapsed < 20, f"cache hit took {elapsed:.2f} ms"
print(f"Cached package check: {elapsed:.2f} ms")
PY
printf 48 > "$pkg/schema.txt"
"$compiler" build "$pkg" -o "$work/protocol"
assert_version 48
# A package file outside the declared inputs must be invisible to the generator.
cp "$pkg/build/gen.derp" "$work/good-generator"
printf 'not declared' > "$pkg/private.txt"
sed -i 's/c_str("schema.txt")/c_str("private.txt")/' "$pkg/build/gen.derp"
if "$compiler" check "$pkg/src/main.derp"; then
    echo "undeclared generator input was visible or generator failure was ignored" >&2
    exit 1
fi
grep -q '48u32' "$pkg/src/generated.derp"
mv "$work/good-generator" "$pkg/build/gen.derp"
"$compiler" verify "$pkg"
"$work/derpc-asan" test "$pkg" --sanitize
rm "$pkg/src/generated.derp"
python3 - "$compiler" "$pkg/src/main.derp" <<'PY'
import io, json, pathlib, subprocess, sys
file = pathlib.Path(sys.argv[2])
doc = {"uri": file.as_uri()}
at = {"textDocument": doc, "position": {"line": 2, "character": 16}}
messages = [("initialize", 1, {"capabilities": {}}),
            ("textDocument/didOpen", None, {"textDocument": {**doc, "version": 1, "text": file.read_text()}}),
            ("textDocument/hover", 2, at), ("textDocument/definition", 3, at),
            ("shutdown", 4, None), ("exit", None, None)]
payload = bytearray()
for method, id_, params in messages:
    m = {"jsonrpc": "2.0", "method": method, "params": params}
    if id_ is not None:
        m["id"] = id_
    body = json.dumps(m).encode()
    payload.extend(f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
p = subprocess.run([sys.argv[1], "lsp"], input=payload, capture_output=True, check=True, timeout=30)
assert b"[derpc codegen] MISS" in p.stderr, p.stderr
stream = io.BytesIO(p.stdout)
results = {}
while header := stream.readline():
    length = int(header.decode().split(":")[1])
    assert stream.readline() == b"\r\n"
    msg = json.loads(stream.read(length))
    if "id" in msg:
        results[msg["id"]] = msg["result"]
    else:
        assert not msg["params"]["diagnostics"], msg
assert "protocol_version" in results[2]["contents"]["value"], results
assert results[3]["uri"] == file.with_name("generated.derp").as_uri(), results
PY
"$compiler" bindgen /usr/include/drm/drm.h -o "$work/drm.derp"
"$compiler" check "$work/drm.derp"
drm="$work/drm"
"$compiler" bindgen "$drm/check.h" -I /usr/include/drm -o "$drm/bindings.derp"
clang -fsanitize=address,undefined -I /usr/include/drm -c "$drm/check.c" -o "$drm/check.o"
ar rcs "$drm/libg4drm.a" "$drm/check.o"
"$compiler" test --sanitize "$drm/client.derp" -L "$drm" -l g4drm
ffi="$work/ffi"
"$compiler" bindgen "$ffi/api.h" -I "$ffi/include" --safe-wrappers -o "$ffi/bindings.derp"
"$compiler" check "$ffi/bindings.derp"
clang -fsanitize=address,undefined -I "$ffi/include" -c "$ffi/api.c" -o "$ffi/api.o"
ar rcs "$ffi/libcontract.a" "$ffi/api.o"
"$compiler" test "$ffi/client.derp" --sanitize -L "$ffi" -l contract
"$compiler" test --sanitize tests/pass/v2_safe_statics.derp
PATH="" "$compiler" miri --test tests/pass/v2_safe_statics.derp
threads=tests/fixtures/v2_g4/threads
"$compiler" build --sanitize --obj "$threads/once.derp" -o "$work/once.o"
clang -pthread -fsanitize=address,undefined "$threads/check.c" "$work/once.o" -o "$work/threads"
"$work/threads"
