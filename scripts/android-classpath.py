"""Prepare a local, data-only Kotlin classpath. Never executes Gradle or pulls packages."""
from __future__ import annotations
import argparse
import hashlib
import io
from itertools import chain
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


TEST_MODULES = {
    "junit:junit", "org.hamcrest:hamcrest-core", "org.hamcrest:hamcrest-library",
    "org.jetbrains.kotlinx:kotlinx-coroutines-test-jvm",
    "androidx.test:core", "androidx.test:monitor", "androidx.test:runner",
    "androidx.test.ext:junit", "androidx.test.espresso:espresso-core",
    "androidx.test.espresso:espresso-idling-resource", "androidx.compose.ui:ui-test-android",
    "androidx.compose.ui:ui-test-junit4-android",
}


def class_data(path):
    raw = checked(path)
    # Gradle renders its local content directory as hex without leading zeroes.
    if hashlib.sha1(raw, usedforsecurity=False).hexdigest() != path.parent.name.lower().zfill(40):
        raise ValueError(f"Corrupt Gradle cache entry {path.name}")
    return metadata(raw, path.suffix == ".aar")


def test_libraries(cache, requested):
    seen = set()
    for coordinate in sorted(requested):
        module, _, version = coordinate.rpartition(":")
        if module not in TEST_MODULES or not re.fullmatch(r"\d+(?:\.\d+){1,3}", version):
            raise ValueError("Expected an allowed test library with a fixed numeric version")
        if module in seen:
            raise ValueError("Specify one version per test library")
        seen.add(module)
        group, artifact = module.split(":")
        directory = cache / group / artifact / version
        candidates = [p for p in directory.glob("*/*") if p.suffix in {".aar", ".jar"}
                      and not re.search(r"-(?:sources|javadoc|tests|lint)\.", p.name)]
        if len(candidates) != 1:
            raise ValueError(f"Missing or ambiguous local dependency {coordinate}")
        jar = class_data(candidates[0])
        if not jar:
            raise ValueError(f"No compiled classes in {coordinate}")
        yield coordinate, jar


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
                jar = class_data(path)
                if jar:
                    yield f"{group.name}:{module.name}:{ver.name}", jar
                break


def pinned_libraries(profile, replace_resources):
    # Updating a resource file or adding test libraries must not also pick up
    # unrelated versions that appeared in the shared Gradle cache.
    data = json.loads(checked(profile))
    entries = data.get("entries")
    if data.get("schema") != 1 or not isinstance(entries, list) or not 0 < len(entries) <= 180:
        raise ValueError("Invalid base classpath")
    seen = set()
    for item in entries:
        name, key = item["artifact"], item["hash"]
        if not re.fullmatch("[0-9a-f]{64}", key) or not re.fullmatch(r"[\w.:-]{1,256}", name):
            raise ValueError("Invalid base classpath entry")
        if name in seen:
            raise ValueError("Duplicate base classpath entry")
        seen.add(name)
        if name == "local:android-resources" and replace_resources:
            continue
        if name.rpartition(":")[0] in TEST_MODULES:
            raise ValueError("Use a production profile as the base for test libraries")
        raw = checked(profile.parent / (key + ".jar"))
        if digest(raw) != key or not metadata(raw, False):
            raise ValueError("Base dependency fingerprint mismatch")
        yield name, raw


def prepare(dest, cache, resources=None, tests=(), base_profile=None):
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    if dest.is_symlink() or dest.resolve() != dest.absolute():
        raise ValueError("Choose a regular local profile directory")
    entries, total = [], 0
    production = pinned_libraries(base_profile, resources is not None) if base_profile else libraries(cache)
    for artifact, jar in chain(production, test_libraries(cache, tests)):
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
        if total + len(raw) > 384 * 1024 * 1024 or len(entries) >= 180:
            raise ValueError("Classpath size limit exceeded")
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
    p.add_argument("--base-profile", type=Path, help="Reuse a previously verified production classpath.json")
    p.add_argument("--test-library", action="append", default=[], metavar="GROUP:NAME:VERSION",
                   help="Include an explicitly selected test dependency from the local Gradle cache (repeatable)")
    p.add_argument("--update", action="store_true", help="Back up and update the selected root associations")
    p.add_argument("--root", type=Path, action="append", default=[],
                   help="Associate this local profile with this specific project root (repeatable)")
    args = p.parse_args()
    if any(str(x).startswith(("\\\\", "//")) for x in (args.out, args.cache, args.base_profile, args.resources, *args.root)):
        sys.exit("Use local paths only")
    profile = prepare(args.out.absolute(), args.cache, args.resources, args.test_library, args.base_profile)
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
