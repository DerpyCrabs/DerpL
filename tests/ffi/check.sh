#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT
cd "$root"
if "$derp" check -I libs/dbus tests/fixtures/dbus_reader_escape.derp >"$out/borrow" 2>&1; then
    echo "D-Bus reader outlived its message" >&2
    exit 1
fi
grep -Fq 'error[DL3002]' "$out/borrow"
"$derp" test tests/ffi/linux_host.derp --sanitize
"$derp" test tests/ffi/desktop.derp --sanitize -I libs/input -I libs/seat_input -l xkbcommon -l input -l seat -l udev
"$derp" test tests/ffi/gst_pipeline.derp --sanitize -I libs/gstreamer -l gstreamer-1.0 -l gstapp-1.0 -l glib-2.0 -l gobject-2.0
"$derp" test tests/ffi/wayland_events.derp --sanitize -I libs/wayland --cflag tests/ffi/wayland_events.c
clang -std=c23 -Wall -Werror -fsanitize=address,undefined $(pkg-config --cflags gobject-2.0) \
    -c tests/ffi/polkit_mock.c -o "$out/polkit_mock.o"
"$derp" test tests/ffi/polkit_session.derp --sanitize -I libs/polkit --cflag "$out/polkit_mock.o" \
    -l gobject-2.0 -l glib-2.0
"$derp" test tests/ffi/wayland_server.derp --sanitize -I libs/wayland -l wayland-server -l wayland-client
clang -std=c23 -Wall -Werror -fsanitize=address,undefined $(pkg-config --cflags libdrm) \
    -c tests/ffi/kms_broker.c -o "$out/kms_broker.o"
"$derp" test tests/ffi/kms_session.derp --sanitize -I libs/kms_backend -I libs/drm --cflag "$out/kms_broker.o" \
    -l drm -l gbm -l udev
"$derp" test tests/ffi/vk_shader.derp --sanitize -I libs/vk_compositor -I libs/drm -l shaderc_shared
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
cat > "$out/const_defs.derp" <<'EOF'
pub const BASE: usize = 16usize;
EOF
cat > "$out/exported_consts.derp" <<'EOF'
import const_defs.{ BASE };
@export("C")
pub const EC_GROUPS: usize = BASE;
@export("C")
pub const EC_SLOTS: u32 = (BASE as u32) * 4u32;
@export("C")
pub const EC_MIN_I64: i64 = i64.MIN;
@export("C")
pub const EC_NEG_I32: i32 = -42i32;
@export("C")
pub const EC_MAX_U64: u64 = u64.MAX;
@export("C")
pub const EC_ENABLED: bool = true;
@export("C")
pub fn ec_check(n: usize) -> bool { return n <= EC_GROUPS; }
EOF
"$derp" emit-rust-ffi --module "$out/exported_consts.derp" -o "$out/exported_consts.rs"
"$derp" build "$out/exported_consts.derp" --freestanding --target x86_64-unknown-none-elf --obj --release \
    --emit-h "$out/exported_consts.h" -o "$out/exported_consts.o"
clang -std=c23 --target=x86_64-unknown-none-elf -ffreestanding -Werror -fsyntax-only \
    -include "$out/exported_consts.h" -x c - <<'EOF'
_Static_assert(EC_GROUPS == 16, "groups");
_Static_assert(EC_SLOTS == 64, "slots");
_Static_assert(EC_MIN_I64 == (-9223372036854775807LL - 1), "min i64");
_Static_assert(EC_NEG_I32 == -42, "neg i32");
_Static_assert(EC_MAX_U64 == 18446744073709551615ULL, "max u64");
_Static_assert(EC_ENABLED == true, "enabled");
EOF
cat > "$out/exported_consts_host.rs" <<EOF
#![no_std]
pub mod ec {
    include!("$out/exported_consts.rs");
}
const _: () = {
    assert!(ec::EC_GROUPS == 16);
    assert!(ec::EC_SLOTS == 64);
    assert!(ec::EC_MIN_I64 == i64::MIN);
    assert!(ec::EC_NEG_I32 == -42);
    assert!(ec::EC_MAX_U64 == u64::MAX);
    assert!(ec::EC_ENABLED);
};
EOF
rustc --edition 2024 -D warnings --crate-type rlib "$out/exported_consts_host.rs" -o "$out/libexported_consts_host.rlib"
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
