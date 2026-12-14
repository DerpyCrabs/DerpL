"""Loopback peer with ephemeral trust roots and two TLS records."""
from pathlib import Path
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import time

root = Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory() as work:
    path = Path(work)
    client, cert, key = path / "client", path / "cert.pem", path / "key.pem"
    subprocess.run([sys.argv[1], "build", root / "tests/tls/client.derp", "-I", root / "libs/tls",
                    "-lssl", "-lcrypto", "--sanitize", "-o", client], check=True)
    names = []

    def server(label, cn, san=None):
        leaf = path / (label + ".pem")
        subprocess.run(["openssl", "req", "-x509", "-nodes", "-newkey", "ec",
                        "-pkeyopt", "ec_paramgen_curve:prime256v1", "-days", "1",
                        "-subj", "/CN=" + cn, *(["-addext", "subjectAltName=" + san] if san else []),
                        "-keyout", key, "-out", leaf], check=True, stdout=subprocess.DEVNULL)
        with cert.open("ab") as anchors:
            anchors.write(leaf.read_bytes())
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(leaf, key)
        context.set_servername_callback(lambda sock, name, ctx: names.append(name))
        return context

    context = server("normal", "localhost", "DNS:localhost,IP:127.0.0.1,DNS:sh*.example.test")
    cn_only = server("legacy", "common-name.example.test")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.settimeout(6)
        listener.listen()
        port = str(listener.getsockname()[1])
        for option in (["--port", port], ["--port=" + port]):
            proc = subprocess.Popen([client, *option], env=dict(os.environ, SSL_CERT_FILE=str(cert)))
            try:
                for index, peer in enumerate([context] * 4 + [cn_only]):
                    conn, _ = listener.accept()
                    with conn:
                        conn.settimeout(4)
                        try:
                            stream = peer.wrap_socket(conn, server_side=True)
                        except ssl.SSLError as exc:
                            assert index >= 2 and "CERTIFICATE" in exc.reason, exc
                            continue
                        with stream:
                            assert index < 2
                            data = b""
                            while len(data) < 7:
                                chunk = stream.recv(7 - len(data))
                                assert chunk
                                data += chunk
                            assert data == b"fixture"
                            stream.sendall(b"part-1")
                            time.sleep(.02)
                            stream.sendall(b"/part-2")
                            stream.unwrap().close()
                assert proc.wait(timeout=5) == 0
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
    assert names == ["localhost", None, "different.invalid", "shop.example.test", "common-name.example.test"] * 2, names
print("TLS identity, SNI, partial transfers and shutdown passed")
