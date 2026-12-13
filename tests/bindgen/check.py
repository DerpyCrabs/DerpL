"""Generate bindings for two ABIs and run the host bindings against real C."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
root = here.parents[1]
derp = Path(os.environ.get("DERP", str(root / "bin/derp"))).resolve()
generate = [sys.executable, root / "bootstrap/clang_bindgen.py", here / "fixture.h"]

with tempfile.TemporaryDirectory() as work:
    source = Path(work) / "bindings.derp"
    exe = Path(work) / "abi"
    cross = subprocess.check_output([*generate, "--target", "i386-unknown-none-elf"], text=True)
    assert "size_of::[Packet]() == 12" in cross
    assert "align_of::[Packet]() == 4" in cross
    assert "pub const WORD_BYTES: u32 = 4u32;" in cross
    assert "sum_bytes_slice" not in cross
    print("PASS bindgen i386 layout and macro evaluation", flush=True)

    subprocess.run([*generate, "--safe-wrappers", "-o", source], check=True)
    bindings = source.read_text()
    cli = subprocess.check_output([derp, "bindgen", here / "fixture.h", "--safe-wrappers"], text=True)
    assert cli == bindings, "CLI and Python adapter generated different host bindings"
    for expected in (
        "@offset(4) pub payload: Word",
        "static_assert(offset_of::[Packet, payload]() == 4);",
        "pub opaque type Handle;",
        "callback: fn(i32) -> i32 can(Ffi)",
        "register_callbacks(first: *u8, second: *u8)",
        "pub const HIGH_BIT: u64 = 9223372036854775808u64;",
    ):
        assert expected in bindings, expected
    with source.open("a") as out:
        out.write("""
fn increment(x: i32) -> i32 can(Ffi) { return x + 1; }

fn main() -> i32 can(Ffi, RawPtr, Panic) {
    assert(check_constants(VERSION, FEATURE, MODE_NEG, c_literal(TITLE)) == 1);
    assert(apply_callback(increment, 41) == 42);
    let action = *get_action();
    assert(apply_callback(action.callback_value(), 21) == 42);
    assert(sum_bytes_slice("ABC") == 198 && sum_bytes_slice("") == 0);
    match get_handle_handle(1) {
        Some(h) => assert(handle_value_handle(h) == 42),
        None => panic("missing handle")
    }
    match get_handle_handle(0) { None => {}, Some(_) => panic("unexpected handle") }
    let packet = *get_packet();
    assert(packet.tag == 9u8 && ptr_is_null(packet.next));
    assert(packet.payload.number_value() == 123456u32);
    assert(*packet.payload.number_ptr() == 123456u32);
    return 0;
}
""")
    subprocess.run([derp, "build", source, "--cflag", here / "fixture.c", "-o", exe],
                   cwd=work, check=True, timeout=60)
    subprocess.run([exe], check=True, timeout=10)
    print("PASS bindgen host ABI, constants, callbacks, unions and safe wrappers")
