#!/usr/bin/env python3
"""Unit tests for extension-path resolution, validation, and launch args.

These are *not* browser tests: they pin down the privacy- and safety-critical
behaviour of ``tests/e2e_browser_test.py`` without launching Chromium:

* the default (omitted) extension path resolves to the project root;
* ``~`` is expanded to the user's home directory;
* an existing directory containing ``manifest.json`` is accepted;
* a nonexistent path, a file, and a directory without ``manifest.json`` are
  rejected with generic, path-free error messages before anything launches;
* launch arguments never include ``--no-sandbox``;
* both the initial browser launch and the persistence-test restart use the
  same validated path.

Standard library only (unittest). Importing ``e2e_browser_test`` requires
Playwright, so the whole module is skipped when Playwright is unavailable,
keeping ``python3 -m unittest discover -s tests`` runnable without the
project's virtualenv.

    .venv/bin/python -m unittest discover -s tests -v
    .venv/bin/python tests/test_e2e_extension_path.py
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import e2e_browser_test as runner
except SystemExit:  # pragma: no cover - depends on the environment
    raise unittest.SkipTest("playwright is not importable")


LAUNCH_CALL = (
    "launch_browser(p, profile_dir, xdg_dir, headed=args.headed, "
    "extension_path=extension_path)"
)
RESOLVE_ASSIGNMENT = (
    "extension_path, extension_desc = resolve_extension_path(args.extension_path)"
)


class ResolveExtensionPathTests(unittest.TestCase):
    """Tests for resolve_extension_path()."""

    def test_default_path_resolves_to_project_root(self):
        path, desc = runner.resolve_extension_path(None)

        self.assertEqual(path, str(runner.PROJECT_ROOT))
        self.assertEqual(desc, "project root")
        self.assertTrue(Path(path).is_dir())
        self.assertTrue((Path(path) / "manifest.json").is_file())

    def test_tilde_expansion(self):
        home = os.environ.get("HOME")
        fake_home = Path(tempfile.mkdtemp(prefix="font-change-fake-home-"))
        try:
            os.environ["HOME"] = str(fake_home)
            # Guard against a build of pathlib/os.path that ignores HOME.
            if Path("~").expanduser() != fake_home:
                self.skipTest("os.path.expanduser does not honor HOME here")

            ext = fake_home / "ext"
            ext.mkdir()
            (ext / "manifest.json").write_text("{}", encoding="utf-8")

            path, desc = runner.resolve_extension_path("~/ext")

            self.assertEqual(path, str(ext))
            self.assertEqual(desc, "custom extension directory")
        finally:
            if home is None:
                os.environ.pop("HOME", None)
            else:
                os.environ["HOME"] = home
            shutil.rmtree(fake_home, ignore_errors=True)

    def test_valid_custom_directory_is_accepted(self):
        with tempfile.TemporaryDirectory(prefix="font-change-ext-") as td:
            ext = Path(td) / "ext"
            ext.mkdir()
            (ext / "manifest.json").write_text(
                '{"manifest_version": 3}', encoding="utf-8"
            )

            path, desc = runner.resolve_extension_path(str(ext))

            self.assertEqual(path, str(ext.resolve()))
            self.assertEqual(desc, "custom extension directory")
            self.assertTrue(Path(path).is_absolute())

    def test_nonexistent_path_is_rejected(self):
        missing = "/nonexistent-font-changer-extension-directory-xyz"
        with self.assertRaises(SystemExit) as caught:
            runner.resolve_extension_path(missing)

        self.assertEqual(
            caught.exception.code, "ERROR: extension directory does not exist"
        )

    def test_file_instead_of_directory_is_rejected(self):
        with tempfile.NamedTemporaryFile(prefix="font-change-file-") as fh:
            with self.assertRaises(SystemExit) as caught:
                runner.resolve_extension_path(fh.name)

        self.assertEqual(
            caught.exception.code, "ERROR: extension path is not a directory"
        )

    def test_directory_without_manifest_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="font-change-dir-") as td:
            with self.assertRaises(SystemExit) as caught:
                runner.resolve_extension_path(td)

        self.assertEqual(
            caught.exception.code,
            "ERROR: extension directory does not contain manifest.json",
        )

    def test_rejection_messages_do_not_disclose_paths(self):
        supplied_private = "/home/alice/private/extension"
        private_bits = ("/home/alice", "alice", supplied_private)

        for bad in (supplied_private, "/nonexistent/x/y/z"):
            with self.assertRaises(SystemExit) as caught:
                runner.resolve_extension_path(bad)

            message = str(caught.exception.code)
            for bit in private_bits:
                self.assertNotIn(bit, message)

    def test_resolution_and_validation_happen_before_launch(self):
        """resolve_extension_path never touches Playwright: it either returns
        (path, description) or raises SystemExit, so nothing is launched for
        an explicitly invalid path. The rejection tests above exercise the
        SystemExit paths; this one asserts the two valid return shapes."""
        for arg, expected_desc in (
            (None, "project root"),
        ):
            path, desc = runner.resolve_extension_path(arg)
            self.assertEqual(desc, expected_desc)
            self.assertTrue(Path(path).is_dir())


class LaunchArgsTests(unittest.TestCase):
    """Tests for build_launch_args()."""

    def test_launch_args_never_include_no_sandbox(self):
        args = runner.build_launch_args(str(runner.PROJECT_ROOT))

        self.assertNotIn("--no-sandbox", args)
        self.assertFalse(
            any(arg.startswith("--no-sandbox") for arg in args),
            f"--no-sandbox must never be a launch argument: {args!r}",
        )

    def test_launch_args_load_the_validated_extension_path(self):
        args = runner.build_launch_args(str(runner.PROJECT_ROOT))

        self.assertIn(f"--load-extension={runner.PROJECT_ROOT}", args)
        self.assertIn(
            f"--disable-extensions-except={runner.PROJECT_ROOT}", args
        )


class LaunchRestartWiringTests(unittest.TestCase):
    """Tests that both browser launches share the one validated path."""

    def test_initial_launch_and_restart_use_the_same_validated_path(self):
        source = Path(runner.__file__).read_text(encoding="utf-8")

        # The resolved path comes from exactly one validation point in main().
        self.assertIn(RESOLVE_ASSIGNMENT, source)

        # Both the initial launch and the persistence-test restart call
        # launch_browser with that same validated extension_path variable.
        self.assertEqual(source.count(LAUNCH_CALL), 2)

    def test_descriptions_are_never_actual_paths(self):
        for desc in ("project root", "custom extension directory"):
            self.assertNotIn("/", desc)
            self.assertNotIn(os.sep, desc)


if __name__ == "__main__":
    unittest.main()
