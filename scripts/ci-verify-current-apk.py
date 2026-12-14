#!/usr/bin/env python3
"""Verify the current DSH APK before uploading its installable artifact.

Enforces the screenshot-verified signing certificate, the unchanged Android
package ID, increased versionCode and exact archived runtime digest. No APK
gets uploaded if any check fails. Does not touch the user's phone/data.
"""
import argparse
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import zipfile

EXPECTED_PACKAGE = "com.dshmobile.shell"
EXPECTED_CERT = "0dfb924793215056c19d413987c9858b8aa9d90604ffb18d60cfd75be0697792"


def command(args):
    proc = subprocess.run(args, text=True, capture_output=True, check=False)
    if proc.returncode:
        detail = (proc.stderr or proc.stdout).strip()
        raise ValueError(f"{pathlib.Path(args[0]).name} failed: {detail[-1400:]}")
    return proc.stdout


def verify_version_marker(marker, expected_sha, expected_dsh_version, app_version):
    """Reject missing, duplicated or inconsistent APK provenance fields."""
    rows = {}
    for line in marker.splitlines():
        if "=" not in line:
            raise ValueError("malformed runtime identity marker")
        key, value = line.split("=", 1)
        if key not in ("app", "dsh", "sha256") or key in rows or not value:
            raise ValueError("unexpected or duplicate runtime marker field: " + key)
        rows[key] = value
    if set(rows) != {"app", "dsh", "sha256"}:
        raise ValueError("runtime identity marker has missing fields")
    if rows["dsh"] != expected_dsh_version:
        raise ValueError("APK runtime DSH version mismatch: " + rows["dsh"])
    if rows["sha256"] != expected_sha:
        raise ValueError("APK runtime SHA256 marker mismatch")
    if rows["app"] != app_version:
        raise ValueError("APK runtime marker app version differs from Android package")


def verify(apk, snapshot, aapt, apksigner, version_code, family_lock, expected_dsh_version):
    if not apk.is_file() or apk.stat().st_size < 1024 * 1024:
        raise ValueError("APK missing or unexpectedly small")
    output = command([str(apksigner), "verify", "--verbose", "--print-certs", str(apk)])
    digests = re.findall(
        r"^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-fA-F]{64})\s*$",
        output, flags=re.MULTILINE,
    )
    if len(digests) != 1:
        raise ValueError(
            "expected one verified APK signer; found "
            f"{len(digests)} signer certificate digests. "
            f"apksigner stdout summary: {output[:1400].strip()}"
        )
    actual_cert = digests[0].lower()
    print("Verified APK signer SHA256:", actual_cert, flush=True)
    if actual_cert != EXPECTED_CERT:
        raise ValueError(
            f"APK signer mismatch: expected {EXPECTED_CERT}, got {actual_cert}. "
            "The APK cannot update the installed DSH."
        )

    badging = command([str(aapt), "dump", "badging", str(apk)])
    package_line = next((line for line in badging.splitlines() if line.startswith("package: ")), "")
    package = re.search(r"\bname='([^']+)'", package_line)
    code = re.search(r"\bversionCode='(\d+)'", package_line)
    app_version = re.search(r"\bversionName='([^']+)'", package_line)
    if not package or not code or not app_version:
        raise ValueError(f"aapt could not parse APK package line: {package_line[:300]}")
    print("Verified Android identity:", package.group(1), "versionCode:", code.group(1), flush=True)
    if package.group(1) != EXPECTED_PACKAGE or int(code.group(1)) != version_code:
        raise ValueError(
            f"wrong package/version: {package.group(1)} / {code.group(1)}, "
            f"expected {EXPECTED_PACKAGE} / {version_code}"
        )

    family = json.loads(family_lock.read_text())
    if family.get("version") != expected_dsh_version or family.get("schema") != 2:
        raise ValueError("release family lock differs from expected APK DSH version")
    if not snapshot.is_file() or snapshot.stat().st_size < 1024 * 1024:
        raise ValueError("missing full native runtime input")
    sha = hashlib.sha256()
    with snapshot.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    expected_sha = sha.hexdigest()
    archive_sha = hashlib.sha256()
    with zipfile.ZipFile(apk, "r") as archive:
        with archive.open("assets/snapshot.tar.xz", "r") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                archive_sha.update(block)
        marker = archive.read("assets/runtime-version.txt").decode("utf-8")
        # These run against the installed profile after an in-place upgrade.
        # A correct runtime archive alone cannot prove this repair was packaged.
        assets = pathlib.Path(__file__).resolve().parent.parent / "app/src/main/assets"
        for name in ("bili-today-android-compat.mjs", "bili-today-bridge.mjs"):
            packaged = archive.read("assets/" + name)
            if packaged != (assets / name).read_bytes():
                raise ValueError("APK Today compatibility asset differs from source: " + name)
            print("Verified Today compatibility asset:", name,
                  hashlib.sha256(packaged).hexdigest(), flush=True)
    print("Verified embedded runtime SHA256:", archive_sha.hexdigest(), flush=True)
    if archive_sha.hexdigest() != expected_sha:
        raise ValueError("embedded APK runtime differs from verified ARM64 archive")
    verify_version_marker(marker, expected_sha, expected_dsh_version, app_version.group(1))
    print("DSH APK CERT / PACKAGE / VERSION / RUNTIME / RELEASE FAMILY: PASS", flush=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--apk", type=pathlib.Path, required=True)
    p.add_argument("--snapshot", type=pathlib.Path, required=True)
    p.add_argument("--aapt", type=pathlib.Path, required=True)
    p.add_argument("--apksigner", type=pathlib.Path, required=True)
    p.add_argument("--version-code", type=int, required=True)
    p.add_argument("--family-lock", type=pathlib.Path, required=True)
    p.add_argument("--expected-dsh-version", required=True)
    args = p.parse_args()
    try:
        verify(args.apk, args.snapshot, args.aapt, args.apksigner, args.version_code,
               args.family_lock, args.expected_dsh_version)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        print("DSH APK verification FAIL:", error, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
