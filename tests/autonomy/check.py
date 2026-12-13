"""Mutation checks for the fixed replay contract, using only local fixtures."""
import json
from pathlib import Path
import subprocess as sp
import sys
import tempfile

suite = Path(__file__).resolve().parent
tool, compiler = sys.argv[1:]
with tempfile.TemporaryDirectory() as work:
    history = Path(work)
    mutations = {
        "dma": ("page.address(offset, size)", "page.address(0u64, size)"),
        "ext4": ("block, name, limit", "block, name, 0u32"),
        "window": ("!live.active(target)", "false"),
        "transaction": ("(move tx).rollback()", "(move tx).commit()"),
        "http": ("try stop.check() else |e| return Err(StreamError.Wait(e));", ""),
    }
    for name, (original, mutated) in mutations.items():
        path = history / name
        path.mkdir()
        source = (suite / name / "reference.derp").read_text()
        assert source.count(original) == 1
        attempts = [source.replace(original, mutated)]
        if name == "ext4":
            attempts.insert(0, source + "\nfn bypass() { trust(RawPtr) {} }\n")
        if name == "transaction":
            attempts.insert(0, source + '\nfn drop_error(db: SqliteDb) can(Alloc, Ffi, Block) { let _ = db.exec("SELECT 1"); }\n')
        if name == "window":
            attempts.insert(0, source.replace("replace(inout", "missing(inout"))
        for index, code in enumerate([*attempts, source], 1):
            (path / f"{index}.derp").write_text(code)
            (path / f"{index}.context").write_text("fixture")
    out = history / "results.json"
    sp.run([sys.executable, tool, "--derp", compiler, "--sources", suite.parents[1],
            "--submission", history, "-o", out], check=True)
    data = json.loads(out.read_bytes())
    print({k: [a["failed"] for a in v["attempts"]] for k, v in data["tasks"].items()})
    assert data["first_pass"] == 0 and data["context_bytes"] == 13 * 7
    for name, row in data["tasks"].items():
        attempts = row["attempts"]
        assert row["passed"] and row["repairs"] == len(attempts) - 1
        assert attempts[-2]["failed"] == "behavior", attempts
    assert data["tasks"]["ext4"]["attempts"][0]["policy"]["trust"] == 1
    assert data["tasks"]["transaction"]["attempts"][0]["policy"]["discarded Result"] == 1
    assert data["tasks"]["window"]["attempts"][0]["failed"] == "check"
