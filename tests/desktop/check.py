"""Test the live compositor on a private socket without real input or DRM devices."""
import os
from pathlib import Path
import signal
import subprocess as sp
import sys
import tempfile
import time

src = Path(__file__).parent
xml = Path("/usr/share/wayland-protocols/staging/ext-idle-notify/ext-idle-notify-v1.xml")
with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    for mode, name in (("client-header", "idle.h"), ("private-code", "protocol.c")):
        sp.run(["wayland-scanner", mode, xml, tmp / name], check=True)
    sp.run(["cc", "-Wall", "-Werror", "-I", tmp, src / "idle.c", tmp / "protocol.c",
            "-lwayland-client", "-o", tmp / "client"], check=True)
    for sig in (signal.SIGTERM, signal.SIGINT):
        run = tmp / sig.name
        run.mkdir(mode=0o700)
        env = dict(PATH=os.environ["PATH"], HOME=str(run), XDG_RUNTIME_DIR=str(run),
                   XDG_CONFIG_HOME=str(run), WAYLAND_DISPLAY="private")
        artifacts = run / "artifacts"
        with sp.Popen([sys.argv[1], "--artifacts", artifacts, "--renderer", "pixman",
                       "--socket", "private"], env=env) as session:
            try:
                for _ in range(250):
                    assert session.poll() is None
                    if (artifacts / "ready.json").is_file():
                        break
                    time.sleep(.02)
                else:
                    raise TimeoutError("no compositor readiness notification")
                sp.run([tmp / "client"], env=env, check=True, timeout=5)
                session.send_signal(sig)
                assert session.wait(5) == 0
            finally:
                if session.poll() is None:
                    session.kill()
        print(f"Live compositor exited cleanly on {sig.name}")
