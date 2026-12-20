#!/usr/bin/env python3
"""Unit tests for ``scripts/package_extension.py``.

These tests run against a disposable copy of the repository's package files in
a temporary directory beneath the repository, so the real ``dist/`` and source
tree are never modified. They cover manifest validation, package-source
validation, output-directory safety, sanitized error output, and ZIP
reproducibility.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import package_extension as pkg  # noqa: E402


# Files required to build the extension, mirrored from package_extension.py.
PACKAGE_FILES = pkg.PACKAGE_FILES


def _make_temp_root() -> Path:
    """Create a temp root beneath the repository populated with copies of the
    real package files."""
    root = Path(
        tempfile.mkdtemp(prefix="font-change-pkg-test-", dir=str(pkg.ROOT))
    )
    for relative in PACKAGE_FILES:
        source = pkg.ROOT / relative
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    return root


def _make_symlink_target(temp_root: Path, content: str) -> Path:
    """Create a regular file inside ``temp_root`` and return its path.

    Uses ``mkstemp`` (safe, no TOCTOU) instead of ``mktemp`` and keeps the
    target inside the disposable repository-relative root.
    """
    fd, name = tempfile.mkstemp(dir=str(temp_root))
    try:
        os.write(fd, content.encode("utf-8"))
    finally:
        os.close(fd)
    return Path(name)


class TempRootPackageTests(unittest.TestCase):
    """Tests that point package_extension at a temporary repo root."""

    def setUp(self) -> None:
        self._temp_root = _make_temp_root()
        self._orig_root = pkg.ROOT
        self._orig_output = pkg.OUTPUT_DIR
        pkg.ROOT = self._temp_root
        pkg.OUTPUT_DIR = self._temp_root / "dist"
        pkg.OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        pkg.ROOT = self._orig_root
        pkg.OUTPUT_DIR = self._orig_output
        shutil.rmtree(self._temp_root, ignore_errors=True)


class ManifestRootTypeTests(TempRootPackageTests):
    """Tests that the manifest JSON root must be a dictionary."""

    def _write_manifest(self, value) -> None:
        (self._temp_root / "manifest.json").write_text(
            json.dumps(value), encoding="utf-8"
        )

    def test_manifest_root_is_object(self):
        self._write_manifest(
            {"manifest_version": 3, "version": "1.0", "name": "Font Changer"}
        )
        manifest = pkg.read_manifest()
        self.assertIsInstance(manifest, dict)
        self.assertEqual(manifest["version"], "1.0")

    def test_json_null_is_rejected(self):
        self._write_manifest(None)
        with self.assertRaises(ValueError) as caught:
            pkg.read_manifest()
        self.assertIn("JSON object", str(caught.exception))

    def test_json_array_is_rejected(self):
        self._write_manifest([1, 2, 3])
        with self.assertRaises(ValueError) as caught:
            pkg.read_manifest()
        self.assertIn("JSON object", str(caught.exception))

    def test_invalid_json_is_handled_cleanly(self):
        (self._temp_root / "manifest.json").write_text(
            "{ not valid json", encoding="utf-8"
        )
        with self.assertRaises(ValueError) as caught:
            pkg.read_manifest()
        self.assertIn("invalid JSON", str(caught.exception))

    def test_symlinked_manifest_is_rejected(self):
        manifest_path = self._temp_root / "manifest.json"
        manifest_path.unlink()
        target = _make_symlink_target(self._temp_root, "{}")
        try:
            os.symlink(target, manifest_path)
            with self.assertRaises(ValueError) as caught:
                pkg.read_manifest()
            self.assertIn("symbolic link", str(caught.exception))
        finally:
            target.unlink(missing_ok=True)


class PackageSourceValidationTests(TempRootPackageTests):
    """Tests for package-source allowlist and symlink checks."""

    def test_symlinked_package_source_is_rejected(self):
        target = _make_symlink_target(self._temp_root, "// fake")
        try:
            (self._temp_root / "background.js").unlink()
            os.symlink(target, self._temp_root / "background.js")
            with self.assertRaises(ValueError) as caught:
                pkg.validate_package_files()
            self.assertIn("Symlinks are not allowed", str(caught.exception))
        finally:
            target.unlink(missing_ok=True)

    def test_symlinked_background_js_rejected_before_read(self):
        """A symlinked background.js must be rejected before it is read."""
        target = _make_symlink_target(self._temp_root, "// fake symlink")
        try:
            (self._temp_root / "background.js").unlink()
            os.symlink(target, self._temp_root / "background.js")
            with self.assertRaises(ValueError) as caught:
                pkg.validate_package_files()
            self.assertIn("Symlinks are not allowed", str(caught.exception))
            self.assertIn("background.js", str(caught.exception))
        finally:
            target.unlink(missing_ok=True)

    def test_missing_required_package_file_is_rejected(self):
        (self._temp_root / "popup.css").unlink()
        with self.assertRaises(FileNotFoundError) as caught:
            pkg.validate_package_files()
        self.assertIn("popup.css", str(caught.exception))

    def test_successful_package_contains_exactly_allowlisted_files(self):
        archive_path = pkg.build_package()
        self.assertTrue(archive_path.exists())

        from zipfile import ZipFile

        with ZipFile(archive_path) as archive:
            self.assertEqual(set(archive.namelist()), set(PACKAGE_FILES))


class OutputDirectorySafetyTests(TempRootPackageTests):
    """Tests for output-directory and archive-destination safety."""

    def test_symlinked_output_directory_is_rejected(self):
        # Build once so dist/ exists as a real directory, then replace it.
        pkg.build_package()
        real_dist = pkg.OUTPUT_DIR
        shutil.rmtree(real_dist)
        target = Path(tempfile.mkdtemp(prefix="fake-dist-", dir=str(self._temp_root)))
        try:
            os.symlink(target, real_dist)
            with self.assertRaises(ValueError) as caught:
                pkg.build_package()
            self.assertIn("symbolic link", str(caught.exception))
        finally:
            # Restore dist/ as a real (empty) directory so tearDown can rmtree it.
            real_dist.unlink(missing_ok=True)
            real_dist.mkdir()
            shutil.rmtree(target, ignore_errors=True)

    def test_non_directory_output_path_is_rejected(self):
        # dist/ exists as a directory from setUp; replace with a file.
        pkg.OUTPUT_DIR.rmdir()
        pkg.OUTPUT_DIR.touch()
        try:
            with self.assertRaises(ValueError) as caught:
                pkg.build_package()
            self.assertIn("not a directory", str(caught.exception))
        finally:
            pkg.OUTPUT_DIR.unlink(missing_ok=True)

    def test_symlinked_archive_destination_is_rejected(self):
        # Build once to establish the real archive path, then replace it with a symlink.
        archive_path = pkg.build_package()
        archive_path.unlink()
        target = _make_symlink_target(self._temp_root, "not a zip")
        try:
            os.symlink(target, archive_path)
            with self.assertRaises(ValueError) as caught:
                pkg.build_package()
            self.assertIn("symbolic link", str(caught.exception))
        finally:
            target.unlink(missing_ok=True)
            archive_path.unlink(missing_ok=True)


class ErrorSanitizationTests(TempRootPackageTests):
    """Tests that filesystem errors do not disclose absolute local paths."""

    def test_filesystem_error_does_not_disclose_absolute_path(self):
        # Remove manifest.json so read_manifest hits an OSError path.
        (self._temp_root / "manifest.json").unlink()
        absolute_root = str(self._temp_root.resolve())
        with self.assertRaises(ValueError) as caught:
            pkg.read_manifest()
        message = str(caught.exception)
        self.assertNotIn(absolute_root, message)
        # The error should still be useful (identify the file/operation).
        self.assertIn("manifest.json", message)

    def test_packaging_filesystem_error_does_not_expose_repo_path(self):
        # Removing manifest.json triggers a filesystem error during packaging.
        # The error must not expose the repository's absolute path.
        (self._temp_root / "manifest.json").unlink()
        absolute_root = str(self._temp_root.resolve())
        with self.assertRaises(ValueError) as caught:
            pkg.build_package()
        message = str(caught.exception)
        self.assertNotIn(absolute_root, message)
        self.assertIn("manifest.json", message)

    def test_atomic_replace_errors_do_not_expose_absolute_paths(self):
        archive_path = pkg.OUTPUT_DIR / "Font-Changer-v1.0.zip"
        temp_path = pkg.OUTPUT_DIR / ".Font-Changer-v1.0.test.tmp"
        temp_path.write_bytes(b"data")

        # Force os.replace to fail so _atomic_replace takes the error path.
        with patch("package_extension.os.replace", side_effect=OSError()):
            with self.assertRaises(ValueError) as caught:
                pkg._atomic_replace(temp_path, archive_path)

        message = str(caught.exception)
        self.assertNotIn(str(self._temp_root.resolve()), message)
        self.assertNotIn("OSError", message)
        self.assertIn(str(archive_path.relative_to(pkg.ROOT)), message)

        # Clean up the leftover temp file.
        temp_path.unlink(missing_ok=True)


class IntegrityAndReproducibilityTests(TempRootPackageTests):
    """Tests for ZIP integrity, manifest version, and byte reproducibility."""

    def test_zip_integrity_and_packaged_manifest_version(self):
        archive_path = pkg.build_package()
        expected_version = json.loads(
            (self._temp_root / "manifest.json").read_text(encoding="utf-8")
        )["version"]

        from zipfile import ZipFile

        with ZipFile(archive_path) as archive:
            self.assertIsNone(archive.testzip())
            packaged_manifest = json.loads(archive.read("manifest.json"))
            self.assertEqual(packaged_manifest["version"], expected_version)

    def test_repeated_builds_produce_identical_zip_bytes(self):
        first_path = pkg.build_package()
        first_bytes = first_path.read_bytes()

        # Remove the produced ZIP so the second build starts clean.
        first_path.unlink()
        second_path = pkg.build_package()
        second_bytes = second_path.read_bytes()

        self.assertEqual(first_bytes, second_bytes)
        self.assertEqual(
            hashlib.sha256(first_bytes).hexdigest(),
            hashlib.sha256(second_bytes).hexdigest(),
        )


if __name__ == "__main__":
    unittest.main()
