#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DERP="/home/crab/Projects/DerpLang/target/release/derp"
ALUMINOS_NVME="/home/crab/Projects/AluminOS/drivers/nvme/src"

time_avg_ms() {
    local runs="$1"
    shift
    local total_ns=0
    for _ in $(seq 1 "$runs"); do
        local t0 t1
        t0=$(date +%s%N)
        "$@" >/dev/null
        t1=$(date +%s%N)
        total_ns=$((total_ns + t1 - t0))
    done
    python3 -c "print(f'{$total_ns / $runs / 1e6:.2f}')"
}

echo "=== 1. Compile Time (average of 5 runs, freestanding .o) ==="
DERP_O0_MS=$(time_avg_ms 5 "$DERP" build "$DIR/nvme_c_abi.derp" --obj --freestanding -o /tmp/bench_derp_o0.o)
DERP_O3_MS=$(time_avg_ms 5 "$DERP" build "$DIR/nvme_c_abi.derp" --obj --freestanding --release -o /tmp/bench_derp_o3.o)
RUST_O0_MS=$(time_avg_ms 5 rustc --edition=2021 --crate-type=lib --emit=obj -C opt-level=0 -C panic=abort "$DIR/rust_nvme_c_abi.rs" -o /tmp/bench_rust_o0.o)
RUST_O3_MS=$(time_avg_ms 5 rustc --edition=2021 --crate-type=lib --emit=obj -C opt-level=3 -C panic=abort "$DIR/rust_nvme_c_abi.rs" -o /tmp/bench_rust_o3.o)

echo "DerpLang (-O0, --obj --freestanding): ${DERP_O0_MS} ms"
echo "Rust     (-O0, --crate-type=lib):     ${RUST_O0_MS} ms"
echo "DerpLang (-O3, --obj --freestanding): ${DERP_O3_MS} ms"
echo "Rust     (-O3, --crate-type=lib):     ${RUST_O3_MS} ms"

echo ""
echo "=== 2. Object .text Size (-O3 freestanding .o) ==="
size /tmp/bench_derp_o3.o /tmp/bench_rust_o3.o

echo ""
echo "=== 3. Runtime Throughput (1,000,000 submit+wire+complete cycles, -O3, avg of 5 runs) ==="
"$DERP" build "$DIR/bench_derp.derp" --release -o /tmp/bench_derp_bin
rustc --edition=2021 -C opt-level=3 "$DIR/bench_rust.rs" -o /tmp/bench_rust_bin

DERP_CKSUM=$(/tmp/bench_derp_bin)
RUST_CKSUM=$(/tmp/bench_rust_bin)
echo "DerpLang checksum: $DERP_CKSUM"
echo "Rust     checksum: $RUST_CKSUM"
if [ "$DERP_CKSUM" != "$RUST_CKSUM" ]; then
    echo "ERROR: checksum mismatch!"
    exit 1
fi

DERP_RUN_MS=$(time_avg_ms 5 /tmp/bench_derp_bin)
RUST_RUN_MS=$(time_avg_ms 5 /tmp/bench_rust_bin)
DERP_MOPS=$(python3 -c "print(f'{1.0 / ($DERP_RUN_MS / 1000.0):.2f}')")
RUST_MOPS=$(python3 -c "print(f'{1.0 / ($RUST_RUN_MS / 1000.0):.2f}')")
echo "DerpLang (-O3): ${DERP_RUN_MS} ms (${DERP_MOPS} M cycles/sec)"
echo "Rust     (-O3): ${RUST_RUN_MS} ms (${RUST_MOPS} M cycles/sec)"

echo ""
echo "=== 4. LOC & Byte Count Comparison ==="
echo "--- Core (wire + queue) ---"
wc -l -c "$DIR/nvme_wire.derp" "$DIR/nvme_queue.derp"
wc -l -c "$ALUMINOS_NVME/wire.rs" "$ALUMINOS_NVME/queue.rs"
echo "--- Core + C ABI ---"
wc -l -c "$DIR/nvme_wire.derp" "$DIR/nvme_queue.derp" "$DIR/nvme_c_abi.derp"
wc -l -c "$DIR/rust_nvme_c_abi.rs"
echo "--- Tests ---"
wc -l -c "$DIR/nvme_tests.derp"
wc -l -c /home/crab/Projects/AluminOS/drivers/nvme/tests/wire.rs /home/crab/Projects/AluminOS/drivers/nvme/tests/queue.rs
