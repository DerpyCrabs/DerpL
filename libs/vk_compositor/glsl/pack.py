"""Rebuild the embedded GPU2D fragment programs with the Vulkan SDK."""
import argparse
from pathlib import Path
import struct
import subprocess
import tempfile


def compile_shader(source):
    with tempfile.TemporaryDirectory() as tmp:
        binary = Path(tmp, "shader.spv")
        subprocess.run(["glslc", "--target-env=vulkan1.1", "-O", "-Werror", str(source),
                        "-o", str(binary)], check=True)
        subprocess.run(["spirv-val", "--target-env", "vulkan1.1", str(binary)], check=True)
        return [f"0x{v:08x}u32" for (v,) in struct.iter_unpack("<I", binary.read_bytes())]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    target = root.parent / "shaders.derp"
    original = text = target.read_text()
    for name in ("comp2d", "resolve"):
        words = compile_shader(root / (name + ".frag"))
        prefix = f"static {name.upper()}_FRAG_SPV: [u32; "
        start = text.index(prefix)
        end = text.index("];", start)
        rows = ["    " + ", ".join(words[i:i + 8]) + "," for i in range(0, len(words), 8)]
        text = text[:start] + f"{prefix}{len(words)}] = [\n" + "\n".join(rows) + "\n" + text[end:]
    if text != original:
        if args.check:
            raise SystemExit("Rebuild shaders.derp with python3 glsl/pack.py")
        target.write_text(text)


if __name__ == "__main__":
    main()
