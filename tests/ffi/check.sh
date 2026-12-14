#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT
cd "$root"
clang -std=c23 -c tests/ffi/trap.c -o "$out/trap.o"
for module in mem nvme; do
    if [[ "$module" == mem ]]; then
        source_file="${ALUMINOS_DERP:+$ALUMINOS_DERP/kernel/memory/mem_c_abi.derp}"
        source_file="${source_file:-examples/aluminos_memory/mem_c_abi.derp}"
        consumer=tests/ffi/memory_consumer.rs
    else
        source_file="${ALUMINOS_DERP:+$ALUMINOS_DERP/drivers/nvme/nvme_c_abi.derp}"
        source_file="${source_file:-examples/aluminos_nvme/nvme_c_abi.derp}"
        consumer=tests/ffi/nvme_rust_consumer.rs
    fi
    "$derp" emit-rust-ffi "$source_file" -o "$out/$module.rs"
    for arch in aarch64 x86_64; do
        "$derp" build "$source_file" --freestanding --target "$arch-unknown-none-elf" --obj --release \
            --emit-h "$out/$module-$arch.h" -o "$out/$module-$arch.o"
    done
    crate="${module}_gen_ffi"
    rustc --edition 2024 -D warnings --crate-type rlib --crate-name "$crate" "$out/$module.rs" -o "$out/lib$crate.rlib"
    rustc --edition 2024 -D warnings "$consumer" --extern "$crate=$out/lib$crate.rlib" \
        -C relocation-model=static -C link-arg="$out/trap.o" -C link-arg="$out/$module-x86_64.o" -o "$out/$module"
    "$out/$module"
done
"$derp" emit-rust-ffi tests/ffi/ffi_soundness_cases.derp -o "$out/contracts.rs"
for arch in aarch64 x86_64; do
    "$derp" build tests/ffi/ffi_soundness_cases.derp --freestanding --target "$arch-unknown-none-elf" \
        --obj --release --emit-h "$out/contracts-$arch.h" -o "$out/contracts-$arch.o"
    clang -std=c23 --target="$arch-unknown-none-elf" -ffreestanding -Werror -fsyntax-only -include "$out/contracts-$arch.h" -x c /dev/null
done
grep -Fq 'pub fn update(out: &mut u32) -> i32' "$out/contracts.rs"
grep -Fq 'pub fn produce() -> Result<u32, i32>' "$out/contracts.rs"
grep -Fq 'pub unsafe fn raw_bytes(p: *const u8, n: usize)' "$out/contracts.rs"
rustc --edition 2024 -D warnings --crate-type rlib "$out/contracts.rs" -o "$out/libcontracts.rlib"
"$derp" emit-rust-ffi --module tests/ffi/ffi_soundness_cases.derp -o "$out/contracts_mod.rs"
! grep -Eq '^#!\[' "$out/contracts_mod.rs"
cat > "$out/contracts_mod_host.rs" <<EOF
#![no_std]
#[allow(non_camel_case_types)]
pub mod included {
    include!("$out/contracts_mod.rs");
}
EOF
rustc --edition 2024 -D warnings --crate-type rlib "$out/contracts_mod_host.rs" -o "$out/libcontracts_mod_host.rlib"
cat > "$out/scalar_only.derp" <<'EOF'
@export("C")
pub fn add_pair(a: u64, b: u64) -> u64 { return a +% b; }
EOF
"$derp" emit-rust-ffi --module "$out/scalar_only.derp" -o "$out/scalar_only.rs"
! grep -Fq 'use super::*;' "$out/scalar_only.rs"
cat > "$out/scalar_only_host.rs" <<EOF
#![no_std]
pub mod scalar {
    include!("$out/scalar_only.rs");
}
EOF
rustc --edition 2024 -D warnings --crate-type rlib "$out/scalar_only_host.rs" -o "$out/libscalar_only_host.rlib"
grep -Fq 'Default' "$out/contracts.rs"
rustc --edition 2024 -D warnings tests/ffi/callback_consumer.rs --extern "contracts=$out/libcontracts.rlib" \
    -C relocation-model=static -C link-arg="$out/trap.o" -C link-arg="$out/contracts-x86_64.o" -o "$out/callback"
"$out/callback"

# Exercise publication through the exported C ABI on real pthreads.
"$derp" build tests/fixtures/codegen/threads/once.derp --obj --sanitize -o "$out/once.o"
clang -std=c23 -D_POSIX_C_SOURCE=200809L -Wall -Werror -fsanitize=address,undefined -pthread \
    tests/fixtures/codegen/threads/check.c "$out/once.o" -o "$out/once"
ASAN_OPTIONS=detect_leaks=1 timeout 15 "$out/once"

"$derp" build tests/ffi/thread_failure.derp --obj --sanitize -o "$out/thread_failure.o"
clang -std=c23 -Wall -Werror -fsanitize=address,undefined -pthread tests/ffi/thread_failure.c "$out/thread_failure.o" \
    -Wl,--wrap=realloc,--wrap=pthread_mutex_init,--wrap=pthread_cond_init,--wrap=pthread_create -o "$out/thread_failure"
ASAN_OPTIONS=detect_leaks=1 timeout 15 "$out/thread_failure"
"$derp" build tests/ffi/file_failure.derp --obj --sanitize -o "$out/file_failure.o"
clang -std=c23 -Wall -Werror -fsanitize=address,undefined tests/ffi/file_failure.c "$out/file_failure.o" \
    -Wl,--wrap=close,--wrap=renameat,--wrap=fsync,--wrap=read,--wrap=write -o "$out/file_failure"
mkdir -p "$out/files"
(cd "$out/files" && ASAN_OPTIONS=detect_leaks=1 timeout 15 "$out/file_failure")
"$derp" build tests/ffi/http_failure.derp --obj --sanitize -o "$out/http_failure.o"
clang -std=c23 -Wall -Werror -fsanitize=address,undefined tests/ffi/http_failure.c "$out/http_failure.o" \
    -Wl,--wrap=sendmsg,--wrap=realloc -o "$out/http_failure"
ASAN_OPTIONS=detect_leaks=1 timeout 15 "$out/http_failure"
"$derp" build tests/ffi/time_failure.derp --obj --sanitize -o "$out/time_failure.o"
clang -std=c23 -Wall -Werror -fsanitize=address,undefined tests/ffi/time_failure.c "$out/time_failure.o" \
    -Wl,--wrap=clock_gettime,--wrap=nanosleep,--wrap=poll,--wrap=epoll_wait,--wrap=eventfd,--wrap=close \
    -Wl,--wrap=sigaction,--wrap=timerfd_create,--wrap=timerfd_settime -o "$out/time_failure"
ASAN_OPTIONS=detect_leaks=1 timeout 15 "$out/time_failure"
