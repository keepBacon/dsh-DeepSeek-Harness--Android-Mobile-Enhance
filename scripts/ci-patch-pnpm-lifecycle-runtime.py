#!/usr/bin/env python3
"""Replace only the reviewed package-lifecycle helpers in a pinned DSH runtime."""
import argparse
import copy
import hashlib
import io
from pathlib import Path
import tarfile

PATCHES = {
    "usr/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs": "scripts/dsh-android-plugin-git-spawn.cjs",
    "usr/libexec/dsh-mobile/android-package-lifecycle.sh": "scripts/dsh-android-package-lifecycle.sh",
}
NEW = "usr/libexec/dsh-mobile/android-package-lifecycle.sh"

def digest(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()

def patch_runtime(source, output, repo, expected_sha):
    if source.resolve() == output.resolve():
        raise ValueError("input and output must differ")
    if digest(source) != expected_sha:
        raise ValueError("input runtime SHA256 does not match the pinned verified build")
    updates = {name: (repo / rel).read_bytes() for name, rel in PATCHES.items()}
    if not all(updates.values()):
        raise ValueError("missing or empty lifecycle helper")
    seen = set()
    template = None
    try:
        with tarfile.open(source, "r:xz") as src, tarfile.open(output, "w:xz", preset=0) as dst:
            for member in src:
                name = member.name.removeprefix("./")
                if member.islnk() and member.linkname.removeprefix("./") in PATCHES:
                    raise ValueError("unexpected hardlink to lifecycle helper: " + name)
                if name == "usr/bin/bash":
                    if member.isfile():
                        with src.extractfile(member) as payload:
                            magic = payload.read(4)
                        print("Original runtime bash kind:", "ELF" if magic == b"\x7fELF" else "script" if magic.startswith(b"#!") else "other")
                    elif member.issym() or member.islnk():
                        print("Original runtime bash kind: link")
                if name not in updates:
                    if member.isfile():
                        with src.extractfile(member) as data:
                            dst.addfile(member, data)
                    else:
                        dst.addfile(member)
                    continue
                if name in seen or name == NEW or not member.isfile():
                    raise ValueError("unexpected lifecycle helper archive entry: " + name)
                seen.add(name)
                template = member
                info = copy.copy(member)
                info.pax_headers = dict(member.pax_headers)
                info.pax_headers.pop("size", None)
                info.size = len(updates[name])
                dst.addfile(info, io.BytesIO(updates[name]))
            if seen != set(PATCHES) - {NEW} or template is None:
                raise ValueError("original runtime is missing an expected lifecycle helper")
            info = tarfile.TarInfo(NEW)
            info.mode = 0o644
            info.uid, info.gid = template.uid, template.gid
            info.uname, info.gname = template.uname, template.gname
            info.mtime = template.mtime
            info.size = len(updates[NEW])
            dst.addfile(info, io.BytesIO(updates[NEW]))
        # Authenticate the precise overlaid files, not just their presence.
        with tarfile.open(output, "r:xz") as archive:
            remaining = dict(updates)
            for member in archive:
                name = member.name.removeprefix("./")
                if name in remaining:
                    if not member.isfile() or archive.extractfile(member).read() != remaining.pop(name):
                        raise ValueError("overlaid file content mismatch: " + name)
            if remaining:
                raise ValueError("missing overlaid files: " + str(remaining))
    except BaseException:
        output.unlink(missing_ok=True)
        raise
    print("Patched verified runtime:", digest(output))

if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--source", type=Path, required=True)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--repo", type=Path, required=True)
    p.add_argument("--expected-sha256", required=True)
    a = p.parse_args()
    patch_runtime(a.source, a.output, a.repo, a.expected_sha256)
