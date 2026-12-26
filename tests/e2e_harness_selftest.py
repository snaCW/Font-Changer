#!/usr/bin/env python3
"""Self-test for the E2E diagnostic harness — proves the detector actually fires.

The main browser suite (``tests/e2e_browser_test.py``) only reports a *clean*
run when no critical extension error happened. That is a vacuous result if the
detector never fires at all, so this script deliberately provokes the failure
modes and asserts that the harness turns them into FAIL results.

It is a separate program on purpose: it intentionally creates critical errors,
so it must never run as part of the production suite (an intentional critical
error would fail the suite-wide check).

    .venv/bin/python tests/e2e_harness_selftest.py

Exit code 0 means every self-check passed.
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import e2e_browser_test as runner  # noqa: E402

HOST_PERMISSION = (
    "Cannot access contents of the page. Extension manifest must request "
    "permission to access the respective host."
)

FONT_FACE = "ReferenceError: finalFontFaceCSS is not defined"


class Results:
    """Stand-in for the runner's ``Results`` class."""

    def __init__(self) -> None:
        self.entries: list = []

    def add(self, name, status, detail=""):
        self.entries.append({"name": name, "status": status, "detail": detail})

    def status_of(self, name):
        for entry in self.entries:
            if entry["name"] == name:
                return entry["status"]
        return None

    def pairs(self):
        return [(entry["name"], entry["status"]) for entry in self.entries]


class SelfTest:
    def __init__(self) -> None:
        self.checks: list = []

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.checks.append({"name": name, "ok": bool(ok), "detail": detail})
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}"
              + (f" — {detail}" if detail else ""))
        return bool(ok)

    @property
    def failed(self) -> list:
        return [c for c in self.checks if not c["ok"]]


def run(diag, sw, page, results, st) -> None:
    """Exercise every path the critical-error machinery has to cover."""

    # 1. A console.error from the extension's service worker is critical and
    #    forces the test to FAIL even though its assertions "passed".
    name = "service-worker console.error forces FAIL"
    diag.mark(name)
    sw.evaluate("(msg) => console.error(msg)", HOST_PERMISSION)
    time.sleep(0.5)
    runner.pump(page)
    critical = diag.critical_since_mark()
    runner.finish(results, diag, name, runner.PASS, "font applied: True")
    st.check(
        name,
        len(critical) == 1
        and critical[0].rule == "host_permission_denied"
        and critical[0].origin == "extension"
        and results.status_of(name) == runner.FAIL,
        f"rule={critical[0].rule if critical else None} "
        f"status={results.status_of(name)}",
    )

    # 2. An *uncaught* exception in the service worker. Playwright does not
    #    deliver these itself, so the harness installs a forwarder inside the
    #    worker that re-reports them as console errors.
    name = "uncaught service-worker exception forces FAIL"
    diag.mark(name)
    sw.evaluate(
        "() => { setTimeout(() => { throw new Error("
        "'Cannot access contents of the page'); }, 50); }"
    )
    time.sleep(1.5)
    runner.pump(page)
    critical = diag.critical_since_mark()
    runner.finish(results, diag, name, runner.PASS, "font applied: True")
    st.check(
        name,
        len(critical) == 1 and results.status_of(name) == runner.FAIL,
        f"matches={len(critical)} status={results.status_of(name)}",
    )

    # 3. An unhandled promise rejection in the service worker. The rejection
    #    is created *inside* a detached callback so that Playwright's own
    #    `Worker.evaluate` round-trip does not await — and therefore reject on
    #    — the promise we are trying to provoke.
    name = "unhandled service-worker rejection forces FAIL"
    diag.mark(name)
    sw.evaluate(
        "(msg) => { setTimeout(() => { Promise.reject(new Error(msg)); }, 50); }",
        FONT_FACE,
    )
    time.sleep(1.5)
    runner.pump(page)
    critical = diag.critical_since_mark()
    runner.finish(results, diag, name, runner.PASS, "font applied: True")
    st.check(
        name,
        len(critical) == 1
        and critical[0].rule == "font_face_cleanup_scope"
        and results.status_of(name) == runner.FAIL,
        f"rule={critical[0].rule if critical else None} "
        f"status={results.status_of(name)}",
    )

    # 4. An error that arrives after its test was already judged is caught by
    #    the final suite-wide check, not silently dropped.
    name = "async error is caught by the suite-wide check"
    diag.mark(name)
    runner.finish(results, diag, name, runner.PASS, "font applied: True")
    sw.evaluate("(msg) => console.error(msg)", FONT_FACE)
    time.sleep(0.5)
    runner.pump(page)
    all_critical = diag.critical_all()
    unaccounted = runner.unaccounted_critical_errors(all_critical, results.pairs())
    st.check(
        name,
        any(m.event.test is None for m in all_critical)
        and len(unaccounted) >= 1,
        f"unaccounted={len(unaccounted)}",
    )

    # 5. A fixture-page error must never fail an extension test, even when it
    #    repeats the critical wording verbatim.
    name = "fixture-page error does not fail the test"
    diag.mark(name)
    page.evaluate("(msg) => console.error(msg)", HOST_PERMISSION)
    time.sleep(0.3)
    runner.pump(page)
    critical = diag.critical_since_mark()
    runner.finish(results, diag, name, runner.PASS, "font applied: True")
    st.check(
        name,
        len(critical) == 0 and results.status_of(name) == runner.PASS,
        f"matches={len(critical)} status={results.status_of(name)}",
    )

    # 6. An uncaught exception in a fixture page is captured (via Playwright's
    #    ``weberror`` channel) but is not an extension error.
    name = "fixture-page exception is captured but not critical"
    diag.mark(name)
    page.evaluate("() => { setTimeout(() => { throw new Error('boom'); }, 50); }")
    time.sleep(1.0)
    runner.pump(page)
    critical = diag.critical_since_mark()
    exceptions = [e for e in diag.events if e.kind == "exception"]
    runner.finish(results, diag, name, runner.PASS, "font applied: True")
    st.check(
        name,
        len(critical) == 0 and len(exceptions) >= 1,
        f"critical={len(critical)} exceptions={len(exceptions)}",
    )

    # 7. wait_for_font reports success on a styled page.
    name = "wait_for_font reports success on a styled page"
    diag.mark(name)
    runner.sw_evaluate(
        sw,
        f"() => chrome.storage.sync.set({{'{runner.ACTIVE_PROFILE_KEY}': 'default'}})",
    )
    page.goto(f"{runner.MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
    start = time.time()
    font = runner.wait_for_font(page.main_frame, sw=sw)
    elapsed = time.time() - start
    st.check(
        name,
        bool(font)
        and "vazirmatn" in font.lower()
        and elapsed < 5.0,
        f"font={font!r} elapsed={elapsed:.2f}s",
    )

    # 8. wait_for_font fails fast and explicitly on an unstyled page instead of
    #    burning the full timeout and silently returning None.
    name = "wait_for_font fails fast and explicitly on an unstyled page"
    diag.mark(name)
    runner.sw_evaluate(
        sw,
        f"() => chrome.storage.sync.set({{'{runner.ACTIVE_PROFILE_KEY}': 'disabled'}})",
    )
    page.goto(f"{runner.MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
    start = time.time()
    raised = False
    message = ""
    try:
        runner.wait_for_font(page.main_frame, sw=sw, timeout=3.0)
    except runner.PlaywrightError as exc:
        raised = True
        message = str(exc)
    elapsed = time.time() - start
    st.check(
        name,
        raised
        and elapsed < 6.0
        and "vazirmatn" in message
        and "timed out" in message,
        f"raised={raised} elapsed={elapsed:.2f}s message={message!r}",
    )

    # 9. wait_for_font_name returns quickly when the expected font is present,
    #    and fails fast and explicitly when it is absent.
    name = "wait_for_font_name succeeds on a styled page"
    diag.mark(name)
    runner.sw_evaluate(
        sw,
        f"() => chrome.storage.sync.set({{'{runner.ACTIVE_PROFILE_KEY}': 'default'}})",
    )
    page.goto(f"{runner.MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
    start = time.time()
    font = runner.wait_for_font_name(page.main_frame, "vazirmatn")
    elapsed = time.time() - start
    st.check(
        name,
        bool(font) and "vazirmatn" in font.lower() and elapsed < 5.0,
        f"font={font!r} elapsed={elapsed:.2f}s",
    )

    name = "wait_for_font_name fails fast and explicitly when the font is absent"
    diag.mark(name)
    page.goto(f"{runner.MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
    start = time.time()
    raised = False
    message = ""
    try:
        runner.wait_for_font_name(page.main_frame, "Courier New", timeout=3.0)
    except runner.PlaywrightError as exc:
        raised = True
        message = str(exc)
    elapsed = time.time() - start
    st.check(
        name,
        raised
        and elapsed < 6.0
        and "Courier New" in message
        and "timed out" in message,
        f"raised={raised} elapsed={elapsed:.2f}s message={message!r}",
    )

    # 10. font_without fails fast and explicitly when the font never disappears.
    name = "font_without fails fast and explicitly when the font persists"
    diag.mark(name)
    runner.sw_evaluate(
        sw,
        f"() => chrome.storage.sync.set({{'{runner.ACTIVE_PROFILE_KEY}': 'default'}})",
    )
    page.goto(f"{runner.MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
    # Establish the precondition: vazirmatn is applied, so "font without
    # vazirmatn" is false when the wait starts and stays false.
    runner.wait_for_font(page.main_frame, sw=sw)
    start = time.time()
    raised = False
    message = ""
    try:
        runner.font_without(page.main_frame, "vazirmatn", timeout=3.0)
    except runner.PlaywrightError as exc:
        raised = True
        message = str(exc)
    elapsed = time.time() - start
    st.check(
        name,
        raised
        and elapsed < 6.0
        and "vazirmatn" in message
        and "timed out" in message,
        f"raised={raised} elapsed={elapsed:.2f}s message={message!r}",
    )


def main() -> int:
    st = SelfTest()
    server = runner.FixtureServer()
    profile_dir = tempfile.mkdtemp(prefix="font-changer-selftest-")
    xdg_dir = tempfile.mkdtemp(prefix="font-changer-selftest-config-")
    diag = runner.Diagnostics()
    results = Results()

    print("=" * 72)
    print("Font Changer — E2E diagnostic harness self-test")
    print("=" * 72)

    if not server.start():
        print("  fixture server failed to start")
        print(server.output)
        return 2

    try:
        with runner.sync_playwright() as p:
            context = p.chromium.launch_persistent_context(
                profile_dir,
                channel="chromium",
                headless=True,
                args=runner.build_launch_args(str(runner.PROJECT_ROOT)),
                env={**os.environ, "XDG_CONFIG_HOME": xdg_dir},
            )
            try:
                diag.attach(context)
                sw = runner.get_service_worker(context)
                if sw is None:
                    print("  ERROR: extension service worker never started")
                    return 2
                diag.set_extension_id(sw.url.split("/")[2])

                if not runner.ensure_sw_error_forwarder(context, sw):
                    print("  ERROR: could not install the service-worker error "
                          "forwarder")
                    return 2

                page = context.new_page()
                page.goto(
                    f"{runner.MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load"
                )

                run(diag, sw, page, results, st)
            finally:
                context.close()
    finally:
        server.stop()
        shutil.rmtree(profile_dir, ignore_errors=True)
        shutil.rmtree(xdg_dir, ignore_errors=True)

    print()
    passed = len(st.checks) - len(st.failed)
    print(f"{passed}/{len(st.checks)} harness self-checks passed")
    if st.failed:
        for check in st.failed:
            print(f"  FAILED: {check['name']} — {check['detail']}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
