"""Prepare a local, data-only Kotlin classpath. Never executes Gradle or pulls packages."""
from __future__ import annotations
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import zipfile

LIMIT = 100 * 1024 * 1024
ALLOWED = re.compile(r"androidx\.(?:activity|annotation|arch\.core|collection|compose(?:\.\w+)?|concurrent|core|graphics|input|lifecycle|navigationevent|savedstate|window)|org\.jetbrains\.kotlinx")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def checked(path):
    if not path.is_file() or path.is_symlink() or path.resolve() != path.absolute() or path.stat().st_size > LIMIT:
        raise ValueError(f"Invalid dependency file {path.name}")
    return path.read_bytes()


def metadata(raw, aar):
    if aar:
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            if "classes.jar" not in z.namelist():
                return None
            if z.getinfo("classes.jar").file_size > LIMIT:
                raise ValueError("Oversized classes.jar")
            raw = z.read("classes.jar")
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        if not any(x.filename.endswith(".class") for x in z.infolist()):
            return None
        if len(z.infolist()) > 100000 or sum(x.file_size for x in z.infolist()) > 512 * 1024 * 1024:
            raise ValueError("Oversized classpath")
    return raw


def libraries(cache):
    for group in sorted(cache.iterdir()):
        if not group.is_dir() or not ALLOWED.fullmatch(group.name):
            continue
        for module in sorted(group.iterdir()):
            if not module.is_dir() or re.search(r"test|compiler|desktop|lint|processor|plugin", module.name):
                continue
            if group.name == "org.jetbrains.kotlinx" and not re.fullmatch(
                r"kotlinx-(?:coroutines-(?:android|core-jvm)|serialization-(?:core|json)-jvm)", module.name):
                continue
            versions = sorted((d for d in module.iterdir() if d.is_dir() and re.fullmatch(
                r"\d+(?:\.\d+){1,3}", d.name)), key=lambda d: tuple(map(int, d.name.split("."))), reverse=True)
            for ver in versions:
                sources = [p for p in ver.glob("*/*") if p.suffix in {".aar", ".jar"} and not re.search(
                    r"-(?:sources|javadoc|tests|lint)\.", p.name)]
                if not sources:
                    continue
                if len(sources) != 1:
                    raise ValueError(f"Ambiguous local artifact {module.name} {ver.name}")
                path = sources[0]
                raw = checked(path)
                # Match Gradle's local content directory before extracting.
                # Gradle renders file keys as hex integers without leading zeroes.
                if hashlib.sha1(raw, usedforsecurity=False).hexdigest() != path.parent.name.lower().zfill(40):
                    raise ValueError(f"Corrupt Gradle cache entry {path.name}")
                jar = metadata(raw, path.suffix == ".aar")
                if jar:
                    yield f"{group.name}:{module.name}:{ver.name}", jar
                break


def prepare(dest, cache, resources=None):
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    if dest.is_symlink() or dest.resolve() != dest.absolute():
        raise ValueError("Choose a regular local profile directory")
    entries, total = [], 0
    for artifact, jar in libraries(cache):
        total += len(jar)
        if total > 384 * 1024 * 1024 or len(entries) >= 180:
            raise ValueError("Classpath size limit exceeded")
        key = digest(jar)
        file = dest / (key + ".jar")
        if file.exists():
            if digest(checked(file)) != key:
                raise ValueError(f"Invalid cached artifact {artifact}")
        else:
            with file.open("xb") as out:
                out.write(jar)
        entries.append({"artifact": artifact, "hash": key})
    if not entries:
        raise ValueError("No compatible AndroidX libraries in the local Gradle cache")
    if resources:
        raw = checked(resources)
        if resources.name != "R.jar" or len(raw) > 8 * 1024 * 1024:
            raise ValueError("Expected a local Android resource class archive")
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            if not z.namelist() or not all(re.fullmatch(r"(?:[\w]+/)+R(?:\$[\w]+)?\.class", k)
                                         for k in z.namelist()):
                raise ValueError("Expected only generated R classes")
        key = digest(raw)
        file = dest / (key + ".jar")
        if file.exists():
            if digest(checked(file)) != key:
                raise ValueError("Resource fingerprint mismatch")
        else:
            with file.open("xb") as out:
                out.write(raw)
        total += len(raw)
        entries.append({"artifact": "local:android-resources", "hash": key})
    profile = dest / "classpath.json"
    obj = {"schema": 1, "entries": entries}
    if profile.exists():
        if json.loads(checked(profile)) != obj:
            raise ValueError("Existing profile differs. Choose a new directory.")
    else:
        with profile.open("x", encoding="utf-8", newline="\n") as out:
            out.write(json.dumps(obj, indent=2) + "\n")
    print(f"{len(entries)} libraries, {total} bytes")
    return profile


def main():
    default_gradle = Path(os.environ.get("GRADLE_USER_HOME", Path.home() / ".gradle"))
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--cache", type=Path, default=default_gradle / "caches/modules-2/files-2.1")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--resources", type=Path, help="Optional existing Android compile R.jar")
    p.add_argument("--update", action="store_true", help="Back up and update the selected root associations")
    p.add_argument("--root", type=Path, action="append", default=[],
                   help="Associate this local profile with this specific project root (repeatable)")
    args = p.parse_args()
    if any(str(x).startswith(("\\\\", "//")) for x in (args.out, args.cache, args.resources, *args.root)):
        sys.exit("Use local paths only")
    profile = prepare(args.out.absolute(), args.cache, args.resources)
    print(profile)
    for root in args.root:
        root = root.resolve(strict=True)
        if not root.is_dir() or root in (Path.home(), Path(root.anchor)):
            raise ValueError("Choose a project directory")
        base = Path(os.environ["LOCALAPPDATA"]) / "LocalCodeGraph" if os.name == "nt" else Path(
            os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "local-code-graph"
        scope = str(root).lower() if os.name == "nt" else str(root)
        key = digest(scope.encode("utf-8"))[:32]
        folder = base / "profiles"
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        if folder.is_symlink() or folder.resolve() != folder.absolute():
            raise ValueError("Refusing linked profile folder")
        target = folder / (key + ".json")
        obj = {"kotlin": str(profile), "hash": digest(profile.read_bytes())}
        if not target.exists():
            with target.open("x", encoding="utf-8", newline="\n") as out:
                out.write(json.dumps(obj) + "\n")
        elif json.loads(checked(target)) != obj:
            if not args.update:
                raise ValueError("An existing project profile differs. Review it first.")
            previous = checked(target)
            backup = folder / (key + "-" + digest(previous) + ".bak")
            if not backup.exists():
                with backup.open("xb") as out:
                    out.write(previous)
            if checked(backup) != previous:
                raise ValueError("Profile backup validation failed")
            new = folder / (key + "." + str(os.getpid()) + ".tmp")
            with new.open("x", encoding="utf-8", newline="\n") as out:
                out.write(json.dumps(obj) + "\n")
            new.replace(target)
        print(key, "active")


if __name__ == "__main__":
    main()
