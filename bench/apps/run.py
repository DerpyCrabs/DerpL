#!/usr/bin/env python3
"""Compare event-processing applications on Linux. All outputs have a Python oracle."""
import argparse
import json
import os
from pathlib import Path
import platform
import random
import resource
import select
import shutil
import socket
from statistics import median
import subprocess as sp
import tempfile
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TARGET = ROOT / "target"
GO = shutil.which("go") or TARGET / "go/bin/go"
APPS = ["c", "pico", "rust", "swift", "vapor", "go", "bun", "blood", "derp", "effect"]
CASES = ["report", "files", "sessions", "http1", "http32"]


def build(apps, out):
    for app in dict.fromkeys("derp" if k == "effect" else k for k in apps):
        directory = {"vapor": "swift", "pico": "c"}.get(app, app)
        args = ["bash", "build.sh", out / app]
        if app == "vapor":
            args.append("app-vapor")
        if app == "pico":
            args.append("pico")
        sp.run(args, cwd=HERE / directory, check=True)
    sp.run([GO, "build", "-o", out / "load", HERE / "load.go"], check=True)


def event(rng, tenants, users):
    return dict(tenant=f"org-{rng.randrange(tenants):04d}", user=f"u-{rng.randrange(users):07d}",
                status=rng.choice([200, 200, 201, 200, 204, 403, 404, 502, 503]),
                bytes=rng.randrange(1 << 24), ms=rng.randrange(5000), tags=["api", "eu"],
                path=f"/api/v2/items/{rng.randrange(100000)}?limit=50&lang=en")


def aggregate(report, e):
    row = report.setdefault(e["tenant"], [0, 0, 0, 0])
    row[0] += 1
    row[1] += e["status"] >= 500
    row[2] += e["bytes"]
    row[3] = max(row[3], e["ms"])


def tsv(table):
    return sorted(("\t".join(map(str, (key, *row))) + "\n").encode() for key, row in table.items())


def generate(work, count, line_per_event=False, http_events=64):
    separator = ",\n" if line_per_event else ","
    ending = "]\n" if line_per_event else "]"
    rng = random.Random(217)
    report, sessions = {}, {}
    for folder in ["large", "small", "requests"]:
        (work / folder).mkdir()
    # Both layouts contain the same records in the same order.
    for offset in range(0, count, 2048):
        batch = []
        for _ in range(min(count - offset, 2048)):
            e = event(rng, 1024, max(1, count // 2))
            aggregate(report, e)
            if e["status"] == 403:
                sessions.pop(e["user"], None)
            else:
                sessions[e["user"]] = (e["tenant"], e["path"], e["ms"], e["bytes"])
            batch.append(json.dumps(e, separators=(",", ":")))
        (work / "large" / f"{offset:09d}.json").write_text("[" + separator.join(batch) + ending)
        for j in range(0, len(batch), 64):
            path = work / "small" / f"{offset+j:09d}.json"
            path.write_text("[" + separator.join(batch[j:j+64]) + ending)
    queries = work / "requests"
    for i in range(64):
        path = queries / f"{i:02d}.json"
        if i in (17, 47):
            path.write_text("{" if i == 17 else "{}")
            continue
        rows = [event(rng, 12, 4096) for _ in range(http_events)]
        path.write_text(json.dumps(rows, separators=(",", ":")))
        expected = {}
        for e in rows:
            aggregate(expected, e)
        path.with_suffix(".json.tsv").write_bytes(b"".join(tsv(expected)))
    return tsv(report), tsv(sessions)


def run_batch(cmd, case, work, expected):
    folder = work / ("small" if case == "files" else "large")
    dest = work / "result.tsv"
    dest.unlink(missing_ok=True)
    mode = "sessions" if case == "sessions" else "report"
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.perf_counter()
    with sp.Popen([*cmd, mode, folder, dest]) as p:
        peak = 0
        status = Path(f"/proc/{p.pid}/status")
        pidfd = os.pidfd_open(p.pid)
        # A small input can finish before the first 1 ms sample.
        while not select.select([pidfd], [], [], .00005 if time.perf_counter() - start < .003 else .001)[0]:
            try:
                for line in status.read_text().splitlines():
                    if line.startswith("VmHWM:"):
                        peak = max(peak, int(line.split()[1]))
                        break
            except (FileNotFoundError, ProcessLookupError):
                pass
            if time.perf_counter() - start > 120:
                p.kill()
                raise TimeoutError(cmd)
        os.close(pidfd)
        p.wait()
        elapsed = time.perf_counter() - start
        if p.returncode:
            raise sp.CalledProcessError(p.returncode, cmd)
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    cpu = after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime
    with dest.open("rb") as f:
        actual = sorted(f)
    if actual != expected:
        first = next(((a, b) for a, b in zip(actual, expected) if a != b), None)
        raise ValueError((cmd, case, len(actual), len(expected), first))
    return dict(ms=elapsed * 1000, cpu_ms=cpu * 1000, peak_mib=peak / 1024)


def run_http(cmd, case, work, load, requests):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        addr = sock.getsockname()
    with sp.Popen([*cmd, "serve", str(addr[1])]) as server:
        try:
            for _ in range(500):
                if server.poll() is not None:
                    raise RuntimeError(f"{cmd} server exited with {server.returncode}")
                try:
                    with socket.create_connection(addr, timeout=.1):
                        break
                except OSError:
                    time.sleep(.01)
            else:
                raise TimeoutError(cmd)
            raw = sp.check_output([*load, f"127.0.0.1:{addr[1]}", work / "requests",
                                   case[4:], str(requests)], timeout=75,
                                  env=dict(os.environ, GOMAXPROCS=str(len(load[2].split(",")))))
            return json.loads(raw)
        finally:
            server.terminate()
            try:
                server.wait(timeout=3)
            except sp.TimeoutExpired:
                server.kill()


def main():
    cores = {}
    for cpu in sorted(os.sched_getaffinity(0)):
        path = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list")
        cores.setdefault(path.read_text(), cpu)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apps", nargs="+", choices=APPS, default=APPS)
    parser.add_argument("--cases", nargs="+", choices=CASES, default=CASES)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--events", type=int, default=262144)
    parser.add_argument("--line-per-event", action="store_true",
                        help="write one event per line within each batch JSON array")
    parser.add_argument("--http-events", type=int, default=64,
                        help="events per valid HTTP request (default 64)")
    parser.add_argument("--requests", type=int, default=8192)
    parser.add_argument("--cpus", nargs="+", type=int, default=list(cores.values())[:6])
    parser.add_argument("--io-dir", type=Path, default=TARGET)
    parser.add_argument("--json", type=Path, default=TARGET / "apps.json")
    args = parser.parse_args()
    if not 1 <= args.http_events <= 256:
        parser.error("--http-events must be between 1 and 256")
    if args.events < 1 or args.requests < 64 or args.requests % 64:
        parser.error("events must be positive and requests must be a positive multiple of 64")
    if len(set(args.cpus)) < 3 or len(set(args.cpus)) != len(args.cpus) or args.runs < 1:
        parser.error("need at least three distinct logical CPUs and a positive run count")
    if not any(case.startswith("http") for case in args.cases):
        args.apps = [app for app in args.apps if app != "pico"]
        if not args.apps:
            parser.error("pico is an HTTP-only transport, select http1 or http32")
    TARGET.mkdir(exist_ok=True)
    os.environ["GOMAXPROCS"] = "2"
    worker = ["taskset", "-c", ",".join(map(str, args.cpus[:2]))]
    with tempfile.TemporaryDirectory(dir=TARGET) as tmp, tempfile.TemporaryDirectory(dir=args.io_dir) as io:
        out, work = Path(tmp), Path(io)
        build(args.apps, out)
        load = ["taskset", "-c", ",".join(map(str, args.cpus[2:])), out / "load"]
        device = sp.check_output(["findmnt", "-n", "-o", "SOURCE,FSTYPE", "-T", work], text=True).strip()
        report, sessions = generate(work, args.events, args.line_per_event, args.http_events)
        byte_counts = {d: sum(p.stat().st_size for p in (work / d).glob("*.json"))
                       for d in ("large", "small")}
        print(device, args.events, "events,", len(sessions), "active users", flush=True)
        data = dict(system=platform.platform(), device=device, cpus=args.cpus, events=args.events,
                    active_users=len(sessions), requests=args.requests, http_events=args.http_events, samples={},
                    line_per_event=args.line_per_event, input_bytes=byte_counts)
        for case in args.cases:
            order = [app for app in args.apps if app != "pico" or case.startswith("http")]
            if not order:
                continue
            samples = data["samples"][case] = {app: [] for app in order}
            # HTTP warmup happens on each connection. Warm the page cache for batch jobs.
            for index in range(0 if case.startswith("http") else -1, args.runs):
                for app in order:
                    cmd = worker + ([out / "derp", "effect"] if app == "effect" else [out / app])
                    if case.startswith("http"):
                        result = run_http(cmd, case, work, load, args.requests)
                    else:
                        result = run_batch(cmd, case, work, sessions if case == "sessions" else report)
                    if index >= 0:
                        samples[app].append(result)
                order = order[1:] + order[:1]
            for app, rows in samples.items():
                print(case, app, {k: round(median(r[k] for r in rows), 3) for k in rows[0]}, flush=True)
            args.json.write_text(json.dumps(data, indent=2) + "\n")


if __name__ == "__main__":
    main()
