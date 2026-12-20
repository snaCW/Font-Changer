#!/usr/bin/env python3
"""Build a clean, reproducible Font Changer extension ZIP."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parent.parent
OUTPUT_DIR = ROOT / "dist"
OUTPUT_DIR_REL = OUTPUT_DIR.relative_to(ROOT)

# Explicit allowlist: only files required to install the extension.
PACKAGE_FILES = (
    "manifest.json",
    "background.js",
    "content-shadow.js",
    "content-shadow-hook.js",
    "profile-core.js",
    "popup.html",
    "popup.css",
    "popup.js",
    "options.html",
    "options.css",
    "options.js",
    "LICENSE",
)


def _sanitize(path: Path) -> str:
    """Return a safe representation of ``path`` for error messages.

    Local absolute paths (which can disclose usernames, home directories, or
    project locations) are replaced with a relative form when the path is
    inside the repository; otherwise only the path name is shown.
    """
    try:
        relative = path.resolve().relative_to(ROOT.resolve())
        return str(relative)
    except ValueError:
        return path.name


def read_manifest() -> dict:
    manifest_path = ROOT / "manifest.json"

    # Reject a symlinked manifest before reading it.
    if manifest_path.is_symlink():
        raise ValueError("manifest.json must not be a symbolic link")

    try:
        raw = manifest_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(
            f"Cannot read manifest.json: {_sanitize(manifest_path)}"
        ) from exc

    try:
        manifest = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"manifest.json contains invalid JSON: {exc}") from exc

    # The parsed root must be an object/dictionary before .get() is used.
    if not isinstance(manifest, dict):
        raise ValueError("manifest.json must contain a JSON object")

    version = manifest.get("version")
    if not isinstance(version, str) or not re.fullmatch(
        r"\d+(?:\.\d+){0,3}", version
    ):
        raise ValueError("manifest.json contains an invalid extension version.")

    if manifest.get("manifest_version") != 3:
        raise ValueError("This package script expects Manifest V3.")

    return manifest


def validate_package_files() -> None:
    # 1. Check all allowlisted source files for symlinks first, before any
    # source file is read.
    for relative in PACKAGE_FILES:
        path = ROOT / relative
        if path.is_symlink():
            raise ValueError(f"Symlinks are not allowed in packages: {relative}")

    # 2. Check that all required source files exist and are regular files.
    for relative in PACKAGE_FILES:
        path = ROOT / relative
        if not path.is_file():
            raise FileNotFoundError(f"Required package file is missing: {relative}")

    # 3. Only after all checks pass, read source files.
    background = (ROOT / "background.js").read_text(encoding="utf-8")

    if "content-shadow-hook.js" in background and (
        "content-shadow-hook.js" not in PACKAGE_FILES
    ):
        raise ValueError(
            "The dynamically registered content-shadow-hook.js "
            "must be included in the package."
        )

    # 4. LICENSE placeholder check.
    license_text = (ROOT / "LICENSE").read_text(encoding="utf-8")
    if "[Copyright Holder]" in license_text:
        raise ValueError(
            "Replace [Copyright Holder] in LICENSE before packaging."
        )


def _prepare_output_dir() -> None:
    """Validate the output directory before any output is written.

    Rejects symlinked or non-directory ``dist/`` paths so writes never follow
    a symlink to an external location.
    """
    if OUTPUT_DIR.is_symlink():
        raise ValueError(
            f"Output directory {_sanitize(OUTPUT_DIR)} is a symbolic link"
        )

    if OUTPUT_DIR.exists() and not OUTPUT_DIR.is_dir():
        raise ValueError(
            f"Output path {_sanitize(OUTPUT_DIR)} exists but is not a directory"
        )


def _validate_archive_destination(archive_path: Path) -> None:
    """Reject a symlinked archive destination before writing."""
    if archive_path.is_symlink():
        raise ValueError(f"Archive destination {_sanitize(archive_path)} is a symbolic link")


def _atomic_replace(temp_path: Path, archive_path: Path) -> None:
    """Replace ``archive_path`` with ``temp_path`` atomically, cleaning up on failure."""
    try:
        os.replace(temp_path, archive_path)
    except OSError:
        try:
            temp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise ValueError(
            f"Failed to finalize package {_sanitize(archive_path)}"
        ) from None


def build_package() -> Path:
    manifest = read_manifest()
    validate_package_files()

    version = manifest["version"]
    _prepare_output_dir()

    try:
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    except OSError:
        raise ValueError(
            f"Cannot create output directory {_sanitize(OUTPUT_DIR)}"
        ) from None

    archive_path = OUTPUT_DIR / f"Font-Changer-v{version}.zip"
    _validate_archive_destination(archive_path)

    # Build into a temporary file inside dist/ so a failed build never leaves
    # a partially written release ZIP behind. The temp file is atomically
    # replaced into place only after successful verification.
    fd, temp_name = tempfile.mkstemp(
        prefix=f".Font-Changer-v{version}.", suffix=".tmp", dir=str(OUTPUT_DIR)
    )
    temp_path = Path(temp_name)

    try:
        with os.fdopen(fd, "wb") as raw:
            with ZipFile(
                raw,
                mode="w",
                compression=ZIP_DEFLATED,
                compresslevel=9,
            ) as archive:
                for relative in PACKAGE_FILES:
                    source = ROOT / relative

                    info = ZipInfo(
                        filename=relative,
                        date_time=(2020, 1, 1, 0, 0, 0),
                    )
                    info.compress_type = ZIP_DEFLATED
                    info.external_attr = 0o100644 << 16

                    try:
                        data = source.read_bytes()
                    except OSError:
                        raise ValueError(
                            f"Cannot read package source {relative}"
                        ) from None

                    archive.writestr(
                        info,
                        data,
                        compress_type=ZIP_DEFLATED,
                        compresslevel=9,
                    )

        # Verify archive contents before finalizing.
        expected = set(PACKAGE_FILES)

        with ZipFile(temp_path, "r") as archive:
            actual = set(archive.namelist())

            if actual != expected:
                raise RuntimeError(
                    "Package contents do not match the allowlist. "
                    f"Missing: {sorted(expected - actual)}; "
                    f"unexpected: {sorted(actual - expected)}"
                )

            packaged_manifest = json.loads(archive.read("manifest.json"))
            if packaged_manifest["version"] != version:
                raise RuntimeError("Packaged manifest version does not match.")

            bad_entry = archive.testzip()
            if bad_entry is not None:
                raise RuntimeError(f"ZIP integrity check failed: {bad_entry}")

        _atomic_replace(temp_path, archive_path)
    except BaseException:
        # Ensure no partial or temporary artifact is left behind.
        try:
            temp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    return archive_path


def main() -> int:
    try:
        archive_path = build_package()
    except (OSError, ValueError, RuntimeError, FileNotFoundError) as exc:
        print(f"Package failed: {exc}", file=sys.stderr)
        return 1

    try:
        digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
    except OSError:
        print(
            f"Package failed: cannot read {_sanitize(archive_path)}",
            file=sys.stderr,
        )
        return 1

    print(f"Package created: {archive_path.relative_to(ROOT)}")
    print(f"Files included: {len(PACKAGE_FILES)}")
    print(f"SHA-256: {digest}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
