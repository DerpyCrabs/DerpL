"""Exercise the local compiler, verifier, SDK metadata and C host integration."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "tools"))
from sdk_index import declarations, search

derp = Path(os.environ.get("DERP", str(root / "bin/derp"))).resolve()
examples = root / "tests/os_examples"
bridge = examples / "c_abi_bridge.derp"


with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)

    def run(*args, expected=0):
        proc = subprocess.run(args, cwd=tmp, text=True, capture_output=True, timeout=120)
        assert proc.returncode == expected, (args, proc.stdout, proc.stderr)
        return proc.stdout + proc.stderr

    mir = run(derp, "dump-mir", bridge)
    assert "fn derp_make_desc(" in mir and "fn derp_check_desc(" in mir
    assert "bb0:" in mir and "return;" in mir
    print("PASS dump-mir")

    cache = tmp / "cache"
    cache.mkdir()
    (cache / "artifact").touch()
    untouched = tmp / "untouched"
    untouched.touch()
    run(derp, "clean", "--target-dir", cache)
    assert not cache.exists() and untouched.exists()
    print("PASS clean --target-dir")

    leaf = tmp / "leaf.derp"
    leaf.write_text("""pub fn low_bit(x: u32) -> u32 ensures(result <= 1u32) { return x & 1u32; }
pub fn overflow(x: u32) -> u32 { return x + 1u32; }
""")
    gate = [sys.executable, root / "tools/no_trap.py", leaf, "--derp", derp]
    assert "no trap in optimized leaf IR" in run(*gate, "low_bit")
    assert "requires proved conditions" in run(*gate, "overflow", expected=1)
    print("PASS no_trap proved and rejected leaves")

    result = run(derp, "verify", root / "examples/verified_theorems.derp")
    assert "derp verify: ok" in result and "VCs proven" in result
    print(result.strip())

    dma_result = run(derp, "verify", root / "examples/verified_dma_driver/driver.derp")
    assert "derp verify: ok" in dma_result and "VCs proven" in dma_result
    print("dma: " + dma_result.strip())

    toml_exe = tmp / "toml_decoder"
    run(derp, "build", root / "tests/toml/decoder.derp", "-o", toml_exe)
    toml_proc = subprocess.run([toml_exe], input='name = "derp"\ncount = 7\n', text=True, capture_output=True, timeout=30)
    assert toml_proc.returncode == 0 and '"derp"' in toml_proc.stdout and '"7"' in toml_proc.stdout, toml_proc
    print("PASS tests/toml/decoder.derp")

    obj = tmp / "bridge.o"
    exe = tmp / "host"
    run(derp, "build", "--freestanding", "--obj", bridge, "-o", obj)
    run("clang", "-std=c23", examples / "c_abi_host.c", root / "tests/ffi/trap.c", obj, "-o", exe)
    assert "PASS c_abi_bridge" in (output := run(exe))
    print(output.strip())

    module = tmp / "context.derp"
    module.write_text("""// Read the clock.
pub interface Clock {
    fn now(self) -> u64;
}
// Sample time.
// Bound the argument.
pub fn sample(x: u64) -> u64 can(Clock, Ffi)
    requires((x & 1u64) == 0u64)
    requires(x < 100u64)
    ensures(result >= (x & 1u64))
{ return Clock.now(); }
pub fn generic[T](x: T) -> u64 can(Clock) { return Clock.now(); }
""")
    entry = declarations((derp, root / "std", module, "core", module.name, [], None, []))[module]
    clock, sample, generic = entry["symbols"]
    assert generic["effects"] == ["Clock"] and generic["signature"].endswith("can(Clock)")
    assert clock["doc"] == "Read the clock." and clock["methods"] == ["fn now(self) -> u64"]
    assert sample["doc"] == "Sample time.\nBound the argument."
    assert sample["contracts"] == {"requires": ["(x & 1u64) == 0u64", "x < 100u64"],
                                   "ensures": ["result >= (x & 1u64)"]}
    assert set(sample["effects"]) == {"Clock", "Ffi"} and "Clock" in sample["signature"]
    sample["examples"] = []
    index = dict(schema=7, modules={"context": entry}, packages={})
    assert not list(search(index, "u64", "in", None, "hosted", {"Ffi"}, None))
    print("PASS SDK docs, contracts, interfaces and contextual effects")

    import json
    cov_out = run(sys.executable, root / "tools/coverage.py", root / "libs/regex/derp.toml", "--derp", derp)
    cov_data = json.loads(cov_out)
    assert cov_data["summary"]["covered_lines"] > 0 and cov_data["summary"]["coverage_pct"] > 50.0
    print(f"PASS coverage.py ({cov_data['summary']['coverage_pct']}% on libs/regex)")

    fix_src = tmp / "fix_sample.derp"
    fix_src.write_text("fn helper() -> Result[i32, i32] { return Ok(1i32); }\nfn use_it() -> Result[i32, i32] { let x = helper()?; return Ok(x); }\n")
    fix_out = run(derp, "fix", fix_src, "--json")
    fix_records = [json.loads(line) for line in fix_out.splitlines() if line.strip().startswith("{")]
    assert fix_records and fix_records[-1]["kind"] == "summary" and fix_records[-1]["applied"] >= 1, fix_records
    assert "try helper()" in fix_src.read_text()
    print("PASS derp fix atomic source_version edit apply + recheck")

    q_idx = tmp / "proj_idx.json"
    run(sys.executable, root / "tools/query_project.py", "index", root / "libs/regex", "--derp", derp, "-o", q_idx)
    refs_data = json.loads(run(sys.executable, root / "tools/query_project.py", "refs", q_idx, "Regex.compile"))
    assert len(refs_data["declarations"]) == 1 and len(refs_data["references"]) >= 3 and len(refs_data["covering_tests"]) >= 3, refs_data
    imp_data = json.loads(run(sys.executable, root / "tools/query_project.py", "impacted-tests", q_idx, "regex.derp"))
    assert len(imp_data["impacted_tests"]) >= 3, imp_data
    print("PASS query_project.py index, find-refs and impacted-tests")

    ab_out = run(sys.executable, root / "bench/run_ab.py", "--derp", derp)
    assert "PASS bench A/B" in ab_out
    print(ab_out.strip())
