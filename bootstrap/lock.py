"""Fingerprint the compiler's resolved package graph before running generators."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import tomllib


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def sources(directory, skip=()):
    if not directory.is_dir():
        raise ValueError(f"missing dependency {directory}")
    rows = {}
    for here, dirs, files in os.walk(directory, onerror=fail):
        dirs[:] = sorted(d for d in dirs if d not in ("target", ".git"))
        if any((Path(here) / d).is_symlink() for d in dirs):
            raise ValueError(f"symlinked directory under {here}")
        for name in sorted(files):
            path = Path(here) / name
            rel = path.relative_to(directory).as_posix()
            if rel not in skip and (name.endswith(".derp") or name == "derp.toml"):
                rows[rel] = digest(path)
    return rows


def fail(error):
    raise error


def command(*args):
    return subprocess.check_output(args, text=True, env=dict(os.environ, LC_ALL="C")).strip()


def library(name, paths, target):
    for directory in paths:
        for suffix in ("so", "a"):
            filename = f"lib{name}.{suffix}"
            candidate = Path(directory) / filename
            if candidate.is_file():
                return candidate.resolve()
    for suffix in ("so", "a"):
        filename = f"lib{name}.{suffix}"
        found = command("clang", *target, "-print-file-name=" + filename)
        if found != filename and Path(found).is_file():
            return Path(found).resolve()
    raise ValueError(f"library {name} not found")


def workspace(directory):
    directory = Path(directory).resolve()
    for root in (directory, *directory.parents):
        file = root / "derp.toml"
        if not file.is_file():
            continue
        spec = tomllib.loads(file.read_text())
        if "workspace" not in spec:
            continue
        ws = spec["workspace"]
        members = {}
        for rel in ws["members"]:
            path = (root / rel).resolve(strict=True)
            if path == root or not path.is_relative_to(root) or Path(rel).is_absolute() or "\n" in str(path):
                raise ValueError(f"invalid workspace member {rel}")
            member = tomllib.loads((path / "derp.toml").read_text())
            name = member["package"]["name"]
            if "workspace" in member or name in members or any(path == p or p in path.parents or path in p.parents for p in members.values()):
                raise ValueError(f"duplicate or nested workspace member {rel}")
            members[name] = path
        if not members or directory != root and directory not in members.values():
            raise ValueError(f"{directory} is not a workspace member")
        default = ws.get("default_member")
        if default is not None:
            default = members.get(default, (root / default).resolve())
            if default not in members.values():
                raise ValueError("unknown workspace default_member")
        elif len(members) == 1:
            default = next(iter(members.values()))
        return root, members, default
    return None, {}, None


def workspace_query(directory, *args):
    root, members, default = workspace(directory)
    if not root:
        raise ValueError("workspace not found")
    if args:
        print(members[args[0]], end="")
    else:
        print(default or "")
        for path in members.values():
            print(path)


def main(action, root, sdk, compiler, triple, platform, allocation, graph):
    root, sdk = Path(root), Path(sdk)
    ws, members, _ = workspace(root)
    lock = (ws or root) / "derp.lock"
    records = Path(graph).read_bytes()
    if not records.endswith(b"\0"):
        raise ValueError("truncated dependency graph")
    args = iter(os.fsdecode(records[:-1]).split("\0"))
    deps = {}
    for _ in range(int(next(args))):
        name, path = next(args), Path(next(args))
        if name in deps:
            raise ValueError(f"ambiguous dependency at {name}")
        deps[name] = path
    packages, libs, dirs, flags = [[next(args) for _ in range(int(next(args)))] for _ in range(4)]
    if next(args, None) is not None:
        raise ValueError("unexpected lock argument")
    target = ["--target=" + triple] if triple else []
    result = dict(schema=3, platform=platform, allocation=allocation, compiler=digest(Path(compiler)), std=sources(sdk),
                  clang=command("clang", "--version").splitlines()[0],
                  target=triple or command("clang", "-dumpmachine"), flags=flags,
                  generators={}, dependencies={}, packages={}, libraries={})
    helper = sdk.parent / "bootstrap" / "codegen.sh"
    for alias, directory in [(".", root), *deps.items()]:
        manifest = directory / "derp.toml"
        spec = tomllib.loads(manifest.read_text()) if manifest.exists() else {}
        if alias == "." and not manifest.is_file():
            raise ValueError("lock requires derp.toml")
        for key, request in spec.get("dependencies", {}).items():
            if key not in deps:
                raise ValueError(f"unresolved dependency {key}")
            if isinstance(request, str):
                # String dependencies resolve local paths before package versions.
                local = directory / request
                request = {"path": request} if local.exists() or "/" in request or request.startswith(".") else {"version": request}
            if request.get("workspace") and members.get(key) != deps[key].resolve():
                raise ValueError(f"conflicting workspace dependency {key}")
            if "path" in request and (directory / request["path"]).resolve() != deps[key].resolve():
                raise ValueError(f"conflicting paths for {key}")
            if "version" in request and request["version"] not in ("", "*", "latest"):
                dep_manifest = deps[key] / "derp.toml"
                if not dep_manifest.is_file():
                    raise ValueError(f"missing dependency {key} version {request['version']}")
                version = tomllib.loads(dep_manifest.read_text())["package"]["version"]
                if request["version"] != version:
                    raise ValueError(f"version mismatch for {key}")
        skip = set()
        for rule in spec.get("codegen", []):
            result["generator_driver"] = digest(helper)
            for name in [rule["script"], *rule.get("inputs", [])]:
                path = (directory / name).resolve()
                if not path.is_relative_to(directory.resolve()):
                    raise ValueError("generator input outside package")
                result["generators"][alias + "/" + name] = digest(path)
            skip.update(rule["outputs"])
        if alias == ".":
            result["manifest"] = digest(manifest)
        else:
            result["dependencies"][alias] = dict(version=spec.get("package", {}).get("version"),
                                                   files=sources(directory, skip))
    for package in packages:
        result["packages"][package] = command("pkg-config", "--modversion", package)
    result["link_order"] = libs
    for name in libs:
        path = library(name, dirs, target)
        item = dict(file=path.name, sha256=digest(path))
        with path.open("rb") as f:
            if f.read(4) == b"\x7fELF":
                found = re.search(r"\(SONAME\).*?\[(.*?)\]", command("readelf", "-d", path))
                if found:
                    item["soname"] = found[1]
        result["libraries"][name] = item
    if ws:
        name = next(key for key, path in members.items() if path == root.resolve())
        membership = {key: [path.relative_to(ws).as_posix(), digest(path / "derp.toml")] for key, path in members.items()}
        group = dict(schema=3, workspace=digest(ws / "derp.toml"), members=membership, graphs={})
        if lock.exists():
            old = json.loads(lock.read_bytes())
            if old.get("members") == membership and old.get("workspace") == group["workspace"]:
                group["graphs"] = old["graphs"]
        group["graphs"][name] = result
        result = group
    if action == "write":
        with tempfile.NamedTemporaryFile("w", dir=lock.parent, delete=False) as out:
            json.dump(result, out, sort_keys=True, indent=2)
            out.write("\n")
        os.replace(out.name, lock)
    else:
        old = json.loads(lock.read_bytes())
        if old != result:
            keys = sorted(k for k in result.keys() | old.keys() if old.get(k) != result.get(k))
            raise ValueError("derp.lock mismatch in " + ", ".join(keys))


if __name__ == "__main__":
    try:
        if sys.argv[1] == "workspace":
            workspace_query(*sys.argv[2:])
        else:
            main(*sys.argv[1:])
    except (OSError, ValueError, KeyError, TypeError, StopIteration, subprocess.CalledProcessError) as error:
        sys.exit(f"derp lock: {error}")
