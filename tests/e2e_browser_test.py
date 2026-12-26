#!/usr/bin/env python3
"""
Font Changer — real-browser end-to-end tests.

Runs the *unpacked* extension in a real Chromium build through Playwright's
persistent context and verifies Shadow DOM / iframe behaviour against the
fixtures in tests/fixtures/.

Nothing is installed and no browser is downloaded: the script uses the
Playwright build already present in the project's .venv and the Chromium
revision already present in ~/.cache/ms-playwright.

Usage:
    .venv/bin/python tests/e2e_browser_test.py [--headed] [--keep-profile]
                                                 [--time] [--json report.json]

Set FONT_CHANGER_E2E_DEBUG_ERRORS=1 to opt into verbose console-error
diagnostics: the final diagnostics dump then includes, for each console
error and page error, the actual error message, its type and severity, the
scope and origin classification, the source URL without query string or
fragment, the script location, a timestamp, the associated test, and the
stack trace when available. Credential-like values are redacted and
extension IDs / external hostnames / local paths are masked, but verbose
output may still contain sensitive page/application information and must
not be published or attached to public issues. With the variable unset,
diagnostic output is unchanged.

NOTE: Chromium needs to create a Unix-domain socket for its process-singleton
lock, so this script must run outside a bubblewrap-style sandbox that blocks
AF_UNIX sockets. The browser profile is always a throw-away temporary
directory (XDG_CONFIG_HOME and --user-data-dir are both redirected), so the
normal Chrome profile is never read or written.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

try:
    from importlib.metadata import version as _pkg_version

    import playwright  # noqa: F401
    from playwright.sync_api import Error as PlaywrightError
    from playwright.sync_api import sync_playwright

    PLAYWRIGHT_VERSION = _pkg_version("playwright")
except ImportError:  # pragma: no cover
    sys.exit(
        "playwright is not importable. Run this script with the project's "
        "virtualenv: .venv/bin/python tests/e2e_browser_test.py"
    )

sys.path.insert(0, str(Path(__file__).resolve().parent))

from e2e_diagnostics import (  # noqa: E402
    BLOCKED,
    FAIL,
    ORIGIN_EXTENSION,
    ORIGIN_FIXTURE_PAGE,
    ORIGIN_UNKNOWN,
    PASS,
    SCOPE_PAGE,
    SCOPE_SERVICE_WORKER,
    SCOPE_UNKNOWN,
    WATCHED_ERRORS,
    CriticalErrorClassifier,
    ErrorCollector,
    apply_critical_errors,
    finish_test,
    format_critical_errors,
    format_debug_event,
    format_event,
    unaccounted_critical_errors,
    verbose_errors_enabled,
)

PROJECT_ROOT = Path(__file__).resolve().parent.parent
FIXTURE_SERVER = PROJECT_ROOT / "tests" / "fixtures" / "server.js"

MAIN_ORIGIN = "http://localhost:8080"
CROSS_ORIGIN = "http://localhost:8081"
EXPECTED_FONT = "vazirmatn"

REGISTRY_KEY = "fontChangerInjectedRegistryDurable"
ACTIVE_PROFILE_KEY = "fontChangerActiveProfile"
SETTINGS_KEY = "fontChangerSettings"

def redact_machine_paths(value) -> str:
    """Hide the current user's home and project paths in diagnostic output."""
    text = str(value)

    paths = [
        (str(PROJECT_ROOT), "<project-root>"),
        (str(Path.home()), "<home>"),
    ]

    for actual, replacement in sorted(paths, key=lambda item: len(item[0]), reverse=True):
        if actual:
            text = text.replace(actual, replacement)

    return text


def safe_url_origin(url: str) -> str:
    """Return only a URL origin, never its path, query, fragment, or credentials."""
    try:
        parsed = urlsplit(url or "")
        scheme = parsed.scheme.lower()

        if scheme in ("http", "https") and parsed.hostname:
            hostname = parsed.hostname
            if ":" in hostname:
                hostname = f"[{hostname}]"

            port = parsed.port
            return f"{scheme}://{hostname}" + (f":{port}" if port else "")

        if scheme == "about" and parsed.path == "blank":
            return "about:blank"

        if scheme == "chrome-extension":
            return "chrome-extension://<extension>"

        if scheme:
            return f"<{scheme}-url>"

    except (TypeError, ValueError):
        pass

    return "<unknown-source>"


def safe_navigation_frame_data(frames: list[dict]) -> list[dict]:
    """Safe representation of webNavigation data for reports."""
    return [
        {
            "frameId": frame.get("frameId"),
            "parentFrameId": frame.get("parentFrameId"),
            "origin": safe_url_origin(frame.get("url", "")),
        }
        for frame in frames
    ]


def safe_navigation_frames(sw, tab_id: int) -> list[dict]:
    """Retrieve frame information without exposing full URLs in reports."""
    return safe_navigation_frame_data(
        get_navigation_frames(sw, tab_id)
    )


# ---------------------------------------------------------------------------
# Fixture server lifecycle
# ---------------------------------------------------------------------------


class FixtureServer:
    """Owns the `node tests/fixtures/server.js` child process."""

    def __init__(self, main_port: int = 8080, cross_port: int = 8081):
        self.main_port = main_port
        self.cross_port = cross_port
        self.proc: subprocess.Popen | None = None
        self.lines: list[str] = []
        self._reader: threading.Thread | None = None

    def start(self, timeout: float = 30.0) -> bool:
        self.proc = subprocess.Popen(
            ["node", str(FIXTURE_SERVER), str(self.main_port)],
            cwd=str(PROJECT_ROOT),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        self._reader = threading.Thread(target=self._pump, daemon=True)
        self._reader.start()

        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                return False
            if self._port_open(self.main_port) and self._port_open(self.cross_port):
                return True
            time.sleep(0.15)
        return False

    def _pump(self) -> None:
        assert self.proc and self.proc.stdout
        for line in self.proc.stdout:
            self.lines.append(line.rstrip("\n"))

    @staticmethod
    def _port_open(port: int) -> bool:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.4):
                return True
        except OSError:
            return False

    def stop(self) -> None:
        if not self.proc:
            return
        try:
            self.proc.terminate()
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        except Exception:
            pass
        self.proc = None

    @property
    def output(self) -> str:
        return "\n".join(self.lines[-60:])


# ---------------------------------------------------------------------------
# Diagnostics
# ---------------------------------------------------------------------------


class Diagnostics(ErrorCollector):
    """Playwright-facing error collector.

    The original console / page-error collection is preserved: every console
    message is still captured, and uncaught JavaScript exceptions are still
    captured. What is new is the *structured* information the critical-error
    classifier needs — the source URL, the line/column, the originating scope
    (page vs. service worker) and the test the event belongs to.

    Playwright 1.56+ exposes uncaught exceptions on the context through the
    ``weberror`` event, which carries the error object *and* its source
    location. The older ``pageerror`` context event is never emitted by a
    BrowserContext in modern Playwright (only ``page.on("pageerror")`` is), so
    it is registered as a fallback for older versions but the ``weberror``
    channel is the one that actually delivers service-worker exceptions.
    """

    def __init__(self) -> None:
        super().__init__(CriticalErrorClassifier())

    # -- Playwright capture --------------------------------------------
    def attach(self, context) -> None:
        context.on("console", self._on_console)
        context.on("weberror", self._on_web_error)
        # Legacy channel; harmless on modern Playwright, useful on older ones.
        context.on("pageerror", self._on_page_error)

    def set_extension_id(self, extension_id: str) -> None:
        """Tell the classifier which extension id belongs to this run."""
        self.classifier.set_extension_id(extension_id)

    def _on_console(self, msg) -> None:
        location: dict = {}
        try:
            location = msg.location or {}
        except Exception:
            location = {}

        scope = SCOPE_PAGE
        try:
            if msg.page is None and msg.worker is not None:
                scope = SCOPE_SERVICE_WORKER
        except Exception:
            pass

        url = location.get("url") or ""
        if not url and scope == SCOPE_SERVICE_WORKER:
            # Evaluated code has no script URL; fall back to the worker's own
            # URL so the message is still attributed to the extension.
            try:
                url = msg.worker.url or ""
            except Exception:
                url = ""
        elif not url:
            # Same for page-scoped messages: fall back to the page URL so a
            # fixture page is classified as a webpage error rather than as
            # "unknown" (which the classifier treats as a critical error).
            try:
                url = msg.page.url or ""
            except Exception:
                url = ""

        self.record(
            severity=msg.type,
            text=msg.text,
            kind="console",
            scope=scope,
            source_url=url,
            line_number=location.get("lineNumber") or location.get("line"),
            column_number=location.get("columnNumber") or location.get("column"),
        )

    def _on_web_error(self, web_error) -> None:
        """Uncaught exception anywhere in the context (page or service worker)."""
        error = getattr(web_error, "error", None)
        message = getattr(error, "message", None) or str(error or "")
        name = getattr(error, "name", None) or ""
        stack = getattr(error, "stack", None) or ""
        text = message
        if name and not message.lower().startswith(name.lower()):
            text = f"{name}: {message}"

        location = getattr(web_error, "location", None) or {}
        page = getattr(web_error, "page", None)
        url = location.get("url") or ""
        scope = SCOPE_UNKNOWN
        if page is not None:
            scope = SCOPE_PAGE
            if not url:
                try:
                    url = page.url or ""
                except Exception:
                    url = ""
        else:
            # No page: the exception came from a worker (the extension's
            # service worker).
            scope = SCOPE_SERVICE_WORKER

        self.record(
            severity="exception",
            text=text,
            kind="exception",
            scope=scope,
            source_url=url,
            line_number=location.get("line"),
            column_number=location.get("column"),
            stack=stack,
        )

    def _on_page_error(self, error) -> None:
        """Legacy ``pageerror`` fallback (never fires on modern Playwright)."""
        self.record(
            severity="exception",
            text=str(error),
            kind="exception",
            scope=SCOPE_PAGE,
        )

    # -- legacy views --------------------------------------------------
    @property
    def console(self) -> list:
        """Console messages in the legacy dict shape (plus structured data)."""
        return [e.to_dict() for e in self.events if e.kind == "console"]

    @property
    def page_errors(self) -> list:
        """Uncaught page exceptions in the redacted diagnostic format."""
        return [
            e.to_dict()["text"]
            for e in self.events
            if e.kind == "exception" and e.scope == SCOPE_PAGE
        ]


# ---------------------------------------------------------------------------
# Extension helpers
# ---------------------------------------------------------------------------


def get_service_worker(context, timeout: float = 20.0):
    """Return the extension's service worker, waiting for it if necessary.

    The worker is frequently ALREADY running when the context starts, so the
    event must not be the only way we look for it.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        workers = list(context.service_workers)
        if workers:
            return workers[0]
        try:
            return context.wait_for_event("serviceworker", timeout=1000)
        except PlaywrightError:
            continue
    return None


def sw_evaluate(sw, expression, arg=None, retries: int = 3):
    """Evaluate in the service worker, retrying if the worker was recycled."""
    last = None
    for _ in range(retries):
        try:
            if arg is not None:
                return sw.evaluate(expression, arg)
            return sw.evaluate(expression)
        except PlaywrightError as exc:
            last = exc
            time.sleep(0.5)
    raise last


def get_registry(sw) -> dict:
    return (
        sw_evaluate(
            sw,
            f"() => chrome.storage.local.get('{REGISTRY_KEY}')"
            f".then(d => d['{REGISTRY_KEY}'] || {{}})",
        )
        or {}
    )


def get_registry_for_tab(sw, tab_id: int) -> dict:
    registry = get_registry(sw)
    prefix = f"{tab_id}:"
    return {k: v for k, v in registry.items() if k.startswith(prefix)}


def wait_for_registry_entry(sw, tab_id: int, predicate, timeout: float = 15.0):
    """Find a registry entry, using live webNavigation URLs only for matching.

    The returned registry remains URL-free. A temporary copy of a candidate
    entry receives its live URL and frame ID so existing test predicates can
    distinguish frames without persisting their URLs.
    """
    def probe():
        entries = get_registry_for_tab(sw, tab_id) if tab_id is not None else {}
        if not entries:
            return None

        frames = get_navigation_frames(sw, tab_id)
        urls_by_key = {
            f"{tab_id}:{frame['frameId']}": frame.get("url", "")
            for frame in frames
        }

        for key, entry in entries.items():
            candidate = dict(entry)
            candidate["url"] = urls_by_key.get(key, "")

            try:
                candidate["_frameId"] = int(key.rsplit(":", 1)[1])
            except (ValueError, IndexError):
                candidate["_frameId"] = None

            if predicate(candidate):
                return entries, candidate

        return None

    return wait_until(probe, timeout=timeout)

def get_tab_id(sw, url_prefix: str):
    return sw_evaluate(
        sw,
        "(prefix) => chrome.tabs.query({}).then(tabs => {"
        "  const t = tabs.find(t => (t.url || '').startsWith(prefix));"
        "  return t ? t.id : null;"
        "})",
        url_prefix,
    )


def get_navigation_frames(sw, tab_id: int) -> list[dict]:
    """Frame IDs and URLs as the extension's own webNavigation sees them."""
    if tab_id is None:
        return []
    return (
        sw_evaluate(
            sw,
            "(tabId) => chrome.webNavigation.getAllFrames({tabId}).then(list => "
            "list.map(f => ({frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url})))",
            tab_id,
        )
        or []
    )


def get_sw_settings(sw) -> dict:
    """Read the background's live in-memory settings (top-level `let` bindings)."""
    return sw_evaluate(
        sw,
        "() => { try { return {"
        "  applyToIframes: settings.applyToIframes,"
        "  autoLoadFonts: settings.autoLoadFonts,"
        "  activeProfileId: activeProfile.id,"
        "  activeProfileFont: activeProfile.defaultFont,"
        "  configRevision: configRevision"
        "}; } catch (e) { return { error: String(e) }; } }",
    )


# Playwright's Chromium backend hooks ``Runtime.consoleAPICalled`` for service
# workers but NOT ``Runtime.exceptionThrown``, so an *uncaught* exception in
# the extension's service worker is never delivered to the client. To keep
# those visible, the harness installs a listener inside the running worker
# that re-reports them through ``console.error`` — the one channel Playwright
# does deliver for workers.
#
# This is test instrumentation only: it is injected into the worker at runtime
# through ``sw.evaluate`` and changes no file in the extension.
SW_ERROR_FORWARDER_JS = """
() => {
  if (self.__fontChangerE2EErrorForwarder) return 'already-installed';
  self.__fontChangerE2EErrorForwarder = true;
  const describe = (value) => {
    if (value && typeof value === 'object') {
      const name = value.name ? value.name + ': ' : '';
      const message = value.message ? value.message : String(value);
      return name + message;
    }
    return String(value);
  };
  self.addEventListener('unhandledrejection', (event) => {
    console.error('[Font Changer E2E] unhandled rejection in service worker: ' +
      describe(event.reason));
  });
  self.addEventListener('error', (event) => {
    // `event.error` is only set for uncaught exceptions; resource load
    // failures (a missing font file, say) leave it null and are ignored.
    if (!event.error) return;
    console.error('[Font Changer E2E] uncaught error in service worker: ' +
      describe(event.error));
  });
  return 'installed';
}
"""


def ensure_sw_error_forwarder(context, sw) -> bool:
    """Install (or confirm) the service-worker error forwarder.

    The listener lives in the *running* worker, so an MV3 worker restart drops
    it. The handle is therefore refreshed from the context when the evaluation
    fails, and the caller re-installs before every test.

    Returns True when the forwarder is in place. A failure here is reported
    but never fails a test by itself — it only means uncaught worker errors
    would not be visible.
    """
    candidates = [sw]
    try:
        current = list(context.service_workers)
        if current and current[0] is not sw:
            candidates.append(current[0])
    except Exception:
        pass

    for worker in candidates:
        try:
            result = sw_evaluate(worker, SW_ERROR_FORWARDER_JS, retries=1)
        except PlaywrightError:
            continue
        if result in ("installed", "already-installed"):
            return True

    print("  WARNING: could not install the service-worker error forwarder; "
          "uncaught service-worker errors will not be visible")
    return False


# ---------------------------------------------------------------------------
# Page helpers
#
# IMPORTANT: Playwright's *sync* API delivers CDP events (frameAttached,
# frameNavigated, ...) only while its event loop is being pumped by an I/O
# call. `page.frames` is a pure property read and does NOT pump the loop, so
# a polling loop that only touches `page.frames` never observes a newly
# attached frame. Every poll below therefore performs a real round-trip
# (page.evaluate) first, and the frame URL is read from the live document
# (location.href) rather than from Playwright's cached `frame.url`.
# ---------------------------------------------------------------------------


def pump(page) -> None:
    """Force Playwright to deliver pending protocol events."""
    try:
        page.evaluate("() => 1")
    except PlaywrightError:
        pass


def wait_until(fn, timeout: float = 15.0, interval: float = 0.25):
    """Poll fn until it returns a truthy value. Returns the value or None."""
    deadline = time.time() + timeout
    result = None
    while time.time() < deadline:
        try:
            result = fn()
            if result:
                return result
        except PlaywrightError:
            result = None
        time.sleep(interval)
    return result


def computed_font(frame) -> str | None:
    try:
        return frame.evaluate("() => getComputedStyle(document.body).fontFamily")
    except PlaywrightError:
        return None


def wait_for_font(frame, timeout: float = 15.0, sw=None) -> str:
    """Wait until the frame's computed font-family is the extension font.

    This is a *required* wait: the extension font (``vazirmatn``) must be
    applied to the frame within ``timeout``. On success the computed
    font-family string is returned. On timeout it raises PlaywrightError with
    diagnostic detail (expected font, actual computed font, frame URL, timeout
    and active profile id when ``sw`` is given) so the test fails explicitly
    instead of burning the full timeout and silently continuing.

    Callers that intentionally tolerate a missing font should poll
    ``computed_font`` directly instead of using this helper.
    """
    expected = EXPECTED_FONT

    def probe():
        font = computed_font(frame)
        if font and expected in font.lower():
            return font
        return None

    result = wait_until(probe, timeout=timeout)
    if result is not None:
        return result

    actual = None
    url = ""
    try:
        actual = computed_font(frame)
    except PlaywrightError:
        actual = None
    try:
        url = frame.evaluate("() => location.href") or ""
    except PlaywrightError:
        url = ""
    active = None
    if sw is not None:
        try:
            active = sw_evaluate(sw, "() => activeProfile.id", retries=1)
        except PlaywrightError:
            active = None

    detail = (
        f"font wait timed out after {timeout}s: expected the computed "
        f"font-family to contain {expected!r}, got {actual!r}; "
        f"frame URL: {url!r}"
    )
    if active is not None:
        detail += f"; active profile: {active!r}"

    raise PlaywrightError(detail)


def reset_to_default_profile(sw) -> None:
    """Re-establish the built-in default (Vazirmatn) profile as the active profile.

    Profile-management tests leave a custom profile active. Tests that navigate
    to a fixture page and then wait for the default font call this first, so
    the wait's precondition -- the page carries vazirmatn from the default
    profile -- is actually established instead of timing out for 15 seconds.
    """
    sw_evaluate(
        sw,
        f"() => chrome.storage.sync.set({{'{ACTIVE_PROFILE_KEY}': 'default'}})",
    )
    wait_until(lambda: live_active_id(sw) == 'default', timeout=15.0)


def frame_infos(page) -> list[dict]:
    """Snapshot every frame with its live href and its parent's live href."""
    pump(page)
    infos = []
    for f in page.frames:
        href = None
        try:
            href = f.evaluate("() => location.href")
        except PlaywrightError:
            href = None
        if not href:
            href = f.url or ""

        parent_href = ""
        parent = f.parent_frame
        if parent is not None:
            try:
                parent_href = parent.evaluate("() => location.href") or ""
            except PlaywrightError:
                parent_href = ""
            if not parent_href:
                parent_href = parent.url or ""

        infos.append({"frame": f, "href": href, "parent_href": parent_href})
    return infos


def wait_for_frame(
    page,
    href_contains: str,
    timeout: float = 15.0,
    parent_href_contains: str | None = None,
    index: int = 0,
):
    """Find the nth frame whose live href contains `href_contains`.

    `parent_href_contains` narrows the match to frames whose parent document
    contains that string — used to tell a nested iframe apart from its parent
    iframe when both have the same URL.
    """

    def probe():
        matches = []
        for info in frame_infos(page):
            if href_contains not in info["href"]:
                continue
            if parent_href_contains is not None:
                if parent_href_contains not in info["parent_href"]:
                    continue
            matches.append(info)
        if len(matches) > index:
            return matches[index]
        return None

    return wait_until(probe, timeout=timeout)


def describe_frames(page) -> str:
    infos = frame_infos(page)

    if not infos:
        return "frames: (none)"

    lines = ["frames:"]

    for index, info in enumerate(infos):
        lines.append(
            f"  [{index}] "
            f"origin={safe_url_origin(info['href'])!r} "
            f"parent={safe_url_origin(info['parent_href'])!r} "
            f"playwright_origin={safe_url_origin(info['frame'].url)!r}"
        )

    return "\n".join(lines)

# ---------------------------------------------------------------------------
# Shadow DOM inspection
# ---------------------------------------------------------------------------
#
# Two independent kinds of evidence are collected for every open shadow root:
#
#   1. the *adopted stylesheets* of the root and the CSS rules they contain.
#      The extension installs a constructable stylesheet whose rule is
#      `html, body, * { font-family: "vazirmatn" !important; }`; the test
#      looks for exactly that rule instead of accepting "some stylesheet is
#      present", because a page may adopt stylesheets of its own;
#
#   2. the *computed* font-family of the root's real descendants (paragraph,
#      button, input, slotted element, ...). A host element that merely
#      inherits Vazirmatn from the light DOM proves nothing about the shadow
#      root, so the host font is recorded separately and never used as the
#      assertion.
#
# `page.evaluate` runs in the page's MAIN world. The extension's content
# script runs in the ISOLATED world, but constructable stylesheets live on the
# shared DOM node, so the MAIN world can read both `adoptedStyleSheets` and
# the `cssRules` of a sheet the ISOLATED world created.

#: MAIN-world observer, installed with ``page.add_init_script`` so it runs
#: before any page script. It records — without altering — the extension's
#: handshake events and every ``attachShadow()`` call, so the test can report
#: the *observed* execution order instead of assuming one.
#:
#: It also attaches one shadow root directly inside the init script, i.e.
#: before any page script runs. Whether the extension's MAIN-world hook was
#: installed by that moment decides whether the root is notified about or not,
#: which is exactly the "notification lost" fallback the extension has to
#: survive. The root is only attached to the document later, by the test.
SHADOW_PROBE_JS = r"""
(() => {
  const P = {
    initAt: Math.round(performance.now() * 100) / 100,
    readyStateAtInit: document.readyState,
    hookInstalledAtInit: !!window.__fontChangerShadowHookInstalled,
    attachCalls: [],
    notifications: [],
    events: [],
    firstAttachHookInstalled: null,
  };
  window.__fcProbe = P;

  const rec = (name) => {
    P.events.push({
      name,
      t: Math.round(performance.now() * 100) / 100,
      readyState: document.readyState,
    });
  };

  const NAMES = [
    'font-changer-shadow-hook-installed',   // MAIN hook    -> isolated script
    'font-changer-shadow-hook-ready',        // isolated script -> MAIN hook
    'font-changer-shadow-hook-ack',          // MAIN hook    -> isolated script
    'font-changer-shadow-root-attached',     // MAIN hook    -> isolated script
  ];
  for (const n of NAMES) {
    window.addEventListener(n, (event) => {
      rec(n);
      if (n === 'font-changer-shadow-root-attached') {
        const path = event.composedPath ? event.composedPath() : [];
        const target = path && path[0];
        P.notifications.push({
          id: target && target.id ? target.id
             : (target && target.tagName ? target.tagName : '?'),
          t: Math.round(performance.now() * 100) / 100,
        });
      }
    }, true);
  }

  const original = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (options) {
    const hookInstalled = !!window.__fontChangerShadowHookInstalled;
    // `original.call` may throw (invalid options); the error has to keep
    // propagating exactly as it did before, so nothing is recorded then.
    const root = original.call(this, options);
    P.attachCalls.push({
      id: this.id || '',
      tag: this.tagName,
      mode: options && options.mode,
      hookInstalledBefore: hookInstalled,
      t: Math.round(performance.now() * 100) / 100,
    });
    if (P.firstAttachHookInstalled === null) {
      P.firstAttachHookInstalled = hookInstalled;
    }
    return root;
  };

  // A shadow root attached before any page script runs.
  try {
    const host = document.createElement('div');
    host.id = 'pre-hook-host';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>:host { font-family: "Courier New", monospace; }</style>' +
      '<p>Attached before the extension hook was installed.</p>' +
      '<button>Pre-hook button</button>';
    P.preHook = {
      attached: true,
      hookInstalledBefore: !!window.__fontChangerShadowHookInstalled,
    };
    P.preHookHost = host;
  } catch (e) {
    P.preHook = { attached: false, error: String(e) };
  }
})();
"""

#: Inspects one open shadow root.
#:
#: ``path`` is a list of steps. The first step is a CSS selector resolved in
#: the document. Every later step is resolved inside the previous element's
#: shadow root when it has one, and inside the previous element itself
#: otherwise. The literal step ``"<prev>"`` selects the previous element
#: sibling of the previous element.
SHADOW_INSPECT_JS = r"""
((opts) => {
  const path = opts.path || [];
  const extras = opts.extras || [];
  const where = path.join(' > ');
  let node = null;
  let root = null;

  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    if (i === 0) {
      node = document.querySelector(step);
    } else if (step.indexOf('<prev>') === 0) {
      node = node ? node.previousElementSibling : null;
    } else {
      const scope = root || node;
      node = scope ? scope.querySelector(step) : null;
    }
    if (!node) {
      return { error: 'not found: ' + path.slice(0, i + 1).join(' > '), where };
    }
    root = node.shadowRoot;
  }

  if (!root) {
    return {
      error: 'no open shadow root (closed or absent)',
      where,
      hostTag: node.tagName,
    };
  }

  const sheets = Array.from(root.adoptedStyleSheets || []);
  const adopted = sheets.map((sheet) => {
    let text = '', count = -1, err = null;
    try {
      count = sheet.cssRules.length;
      text = Array.from(sheet.cssRules).map((r) => r.cssText).join('\n');
    } catch (e) { err = e.message; }
    return { count, err, text };
  });

  const fontOf = (q) => {
    const el = root.querySelector(q);
    return el ? getComputedStyle(el).fontFamily : null;
  };

  const allFonts = Array.from(root.querySelectorAll('*'))
    .filter((el) => ['STYLE', 'SCRIPT', 'LINK'].indexOf(el.tagName) === -1)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      className: typeof el.className === 'string' ? el.className : '',
      font: getComputedStyle(el).fontFamily,
    }));

  const slot = root.querySelector('slot');
  const extraFonts = {};
  for (const sel of (extras || [])) {
    const el = root.querySelector(sel);
    extraFonts[sel] = el ? getComputedStyle(el).fontFamily : null;
  }
  return {
    where,
    hostTag: node.tagName,
    hostFont: getComputedStyle(node).fontFamily,
    mode: root.mode,
    adoptedCount: sheets.length,
    adopted,
    fixtureStyles: Array.from(root.querySelectorAll('style'))
      .map((s) => (s.textContent || '').trim()),
    fonts: {
      p: fontOf('p'),
      button: fontOf('button'),
      input: fontOf('input'),
      span: fontOf('span'),
      div: fontOf('div'),
    },
    extraFonts,
    allFonts,
    slotted: slot ? Array.from(slot.assignedElements()).map((el) => ({
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      text: (el.textContent || '').trim().slice(0, 60),
      font: getComputedStyle(el).fontFamily,
    })) : [],
  };
})
"""


def install_shadow_probe(page) -> None:
    """Install the MAIN-world observer on this page (before any page script)."""
    page.add_init_script(SHADOW_PROBE_JS)


def read_shadow_probe(page) -> dict:
    """Read the MAIN-world observer's record for the current document."""
    try:
        return page.evaluate("() => window.__fcProbe || null") or {}
    except PlaywrightError as exc:
        return {"error": f"Playwright error: {exc}"}


def attach_pre_hook_host(page) -> bool:
    """Attach the probe's pre-script shadow root to the document."""
    try:
        return bool(page.evaluate(
            "() => { const p = window.__fcProbe;"
            " if (!p || !p.preHookHost) return false;"
            " if (!p.preHookHost.isConnected) document.body.appendChild(p.preHookHost);"
            " return true; }"
        ))
    except PlaywrightError:
        return False


def shadow_root_info(page, path, extras=None) -> dict:
    """Inspect the open shadow root reached by `path`."""
    try:
        info = page.evaluate(
            SHADOW_INSPECT_JS,
            {"path": list(path), "extras": list(extras or [])},
        )
    except PlaywrightError as exc:
        return {"error": f"Playwright error: {exc}"}
    return info or {"error": "no data"}


def extension_font_rule(info) -> str | None:
    """Return the extension's own font-override rule if it was adopted.

    The rule the extension installs is
    ``html, body, * { font-family: "vazirmatn" !important; }``. A rule that
    merely mentions the font family (an ``@font-face`` block, say) is not
    enough, and a non-empty ``adoptedStyleSheets`` array is not enough
    either — the page may adopt stylesheets of its own.
    """
    for sheet in (info or {}).get("adopted", []) or []:
        for rule in (sheet.get("text") or "").split("\n"):
            low = rule.lower()
            if "font-family" in low and EXPECTED_FONT in low and "!important" in low:
                return rule.strip()
    return None


def fonts_are_styled(info, keys) -> tuple:
    """Check the computed fonts of the named descendant types."""
    fonts = (info or {}).get("fonts", {}) or {}
    bad = []
    for key in keys:
        value = fonts.get(key)
        if not (value and EXPECTED_FONT in str(value).lower()):
            bad.append(f"{key}={value!r}")
    return (not bad), bad


def wait_for_shadow_rule(page, path, timeout: float = 15.0, extras=None,
                         interval: float = 0.25):
    """Poll until the root at `path` carries the extension's font rule."""
    def probe():
        info = shadow_root_info(page, path, extras)
        if info.get("error"):
            return None
        return info if extension_font_rule(info) else None

    return wait_until(probe, timeout=timeout, interval=interval)


def wait_for_shadow_styled(
    page,
    path,
    timeout: float = 15.0,
    font_keys=(),
    extra_selectors=(),
    interval: float = 0.25,
):
    """Poll until the root at `path` is styled *and* its descendants use the font.

    The rule and the computed fonts are checked together: a root can be
    adopted before the page has filled it with content, so waiting for the
    stylesheet alone would not prove that any descendant was rendered with
    the extension's font.
    """
    def probe():
        info = shadow_root_info(page, path, extra_selectors)
        if info.get("error"):
            return None
        if not extension_font_rule(info):
            return None
        if font_keys:
            ok, _ = fonts_are_styled(info, font_keys)
            if not ok:
                return None
        if extra_selectors:
            ok, _ = extra_fonts_styled(info, extra_selectors)
            if not ok:
                return None
        return info

    return wait_until(probe, timeout=timeout, interval=interval)


def extra_fonts_styled(info, extras) -> tuple:
    """Check the computed fonts of extra named selectors inside the root."""
    fonts = (info or {}).get("extraFonts", {}) or {}
    bad = []
    for sel in extras or []:
        value = fonts.get(sel)
        if not (value and EXPECTED_FONT in str(value).lower()):
            bad.append(f"{sel}={value!r}")
    return (not bad), bad


def describe_shadow(info) -> str:
    """Human readable dump of one inspected shadow root."""
    if not info:
        return "shadow root: (no data)"
    if info.get("error"):
        return f"shadow root {info.get('where', '')}: ERROR {info['error']}"

    lines = [
        f"shadow root {info.get('where')}: mode={info.get('mode')} "
        f"adoptedStyleSheets={info.get('adoptedCount')} "
        f"hostFont={info.get('hostFont')!r}",
    ]
    rule = extension_font_rule(info)
    lines.append(f"  extension font rule: {rule!r}")
    for index, sheet in enumerate(info.get("adopted", []) or []):
        lines.append(
            f"  adopted[{index}] rules={sheet.get('count')} err={sheet.get('err')!r}"
        )
        for css_rule in (sheet.get("text") or "").split("\n")[:3]:
            lines.append(f"    {css_rule[:160]}")
    lines.append("  computed fonts: " + json.dumps(info.get("fonts", {})))
    for entry in (info.get("allFonts") or [])[:12]:
        ident = f"#{entry['id']}" if entry.get("id") else ""
        cls = f".{entry['className']}" if entry.get("className") else ""
        lines.append(f"    <{entry['tag']}{ident}{cls}> {entry['font']!r}")
    for entry in (info.get("slotted") or []):
        lines.append(
            f"    slotted <{entry['tag']}> {entry['font']!r} {entry['text']!r}"
        )
    for style in (info.get("fixtureStyles") or []):
        lines.append(f"    fixture <style>: {style[:140]!r}")
    return "\n".join(lines)


def dynamic_nested_root_path(page, host_id: str = "#dynamic-host-3") -> list | None:
    """Path to the dynamically created nested root inside `host_id`.

    The fixture numbers its nested hosts with a counter that depends on how
    many other buttons were clicked first, so the id has to be looked up
    instead of assumed.
    """
    try:
        nested_id = page.evaluate(
            "(hostId) => {"
            " const host = document.getElementById(hostId);"
            " const outer = host && host.shadowRoot;"
            " if (!outer) return null;"
            " const container = outer.querySelector('div[id^=\"nested-dynamic-\"]');"
            " if (!container) return null;"
            " const nested = container.querySelector('div[id^=\"nested-dynamic-\"]');"
            " return nested ? nested.id : null; }",
            host_id.lstrip("#"),
        )
    except PlaywrightError:
        return None
    if not nested_id:
        return None
    return [host_id, f"#{nested_id}", f"#{nested_id}"]


def get_shadow_status(sw, tab_id, frame_id: int = 0) -> dict:
    """Ask the content script for its shadow-root bookkeeping.

    The content script answers ``GET_SHADOW_STATUS`` with the number of
    shadow roots it has styled. That is *diagnostic* information only — the
    tests never use it as a substitute for checking the rendered styles.
    """
    if tab_id is None:
        return {"error": "no tab id"}
    return (
        sw_evaluate(
            sw,
            "(d) => chrome.tabs.sendMessage(d.tabId, {type: 'GET_SHADOW_STATUS'},"
            " {frameId: d.frameId}).then(r => r).catch(e => ({error: e.message}))",
            {"tabId": tab_id, "frameId": frame_id},
        )
        or {}
    )


# ---------------------------------------------------------------------------
# Test framework
# ---------------------------------------------------------------------------


class Results:
    def __init__(self, show_timing: bool = False) -> None:
        self.entries: list[dict] = []
        self.show_timing = show_timing
        self._test_start: float | None = None

    def start_test(self) -> None:
        """Record the start time of the test about to run."""
        self._test_start = time.perf_counter()

    def add(self, name: str, status: str, detail: str = "") -> None:
        detail = redact_machine_paths(detail) if detail else ""

        elapsed: float | None = None
        if self._test_start is not None:
            elapsed = time.perf_counter() - self._test_start
            self._test_start = None

        self.entries.append({
            "name": name,
            "status": status,
            "detail": detail,
            **({"elapsed": elapsed} if elapsed is not None else {}),
        })

        if self.show_timing and elapsed is not None:
            print(f"  [{status:7}] {name}  ({elapsed:.2f}s)")
        else:
            print(f"  [{status:7}] {name}")

        if detail:
            for line in detail.splitlines():
                print(f"            {line}")

    @property
    def failed(self) -> int:
        return sum(1 for e in self.entries if e["status"] == FAIL)

    @property
    def blocked(self) -> int:
        return sum(1 for e in self.entries if e["status"] == BLOCKED)


def describe_registry(entries: dict) -> str:
    if not entries:
        return "registry: <empty>"

    lines = ["registry:"]

    for key, entry in sorted(
        entries.items(),
        key=lambda kv: int(kv[0].split(":")[1]),
    ):
        lines.append(
            f"  {key} "
            f"state={entry.get('txState')} "
            f"hostname={entry.get('hostname')} "
            f"fontCSS={entry.get('fontCSS', '')[:38]!r}"
        )

    return "\n".join(lines)

def format_errors(diag: Diagnostics) -> str:
    errors = diag.errors_since_mark()
    if not errors:
        return ""
    lines = ["extension/page errors:"]
    for event in errors:
        lines.append(f"  {format_event(event)}")
    return "\n".join(lines)


def format_watched(diag: Diagnostics) -> str:
    hits = diag.watched_hits()
    if not hits:
        return ""
    return "WATCHED ERRORS PRESENT:\n" + "\n".join(f"  {h}" for h in hits)


def finish(results, diag, name: str, status: str, detail) -> None:
    """Record a test result, applying the critical-extension-error check.

    Thin wrapper around :func:`e2e_diagnostics.finish_test` so the runner and
    the unit tests exercise exactly the same result-determination logic.
    """
    finish_test(results, diag, name, status, detail)


# ---------------------------------------------------------------------------
# The tests
# ---------------------------------------------------------------------------


def test_dynamic_same_origin_iframe(ctx, sw, diag, results) -> None:
    name = "Dynamic iframe discovery — same-origin iframe gets Vazirmatn"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
        wait_for_font(page.main_frame)

        page.click("#add-same-origin")

        info = wait_for_frame(page, "iframe-content.html", timeout=15)
        if info is None:
            finish(
                results, diag, name, FAIL,
                "the dynamically added iframe never appeared\n" + describe_frames(page),
            )
            return

        font = wait_for_font(info["frame"], timeout=15)
        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        registry_result = wait_for_registry_entry(
            sw,
            tab_id,
            lambda e: e.get("url", "").endswith("iframe-content.html")
            and e.get("txState") == "confirmed",
        )
        entries, frame_entry = registry_result or ({}, None)

        detail = [
            f"iframe href: {info['href']}",
            f"iframe computed font-family: {font!r}",
            describe_registry(entries),
            "webNavigation frames: "
            + json.dumps(safe_navigation_frames(sw, tab_id)),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        ok_font = font is not None and EXPECTED_FONT in font.lower()
        ok_registry = bool(frame_entry) and frame_entry.get("txState") == "confirmed"
        if ok_font and ok_registry:
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append(
                f"font applied: {ok_font}; confirmed registry entry: {ok_registry}"
            )
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_dynamic_cross_origin_iframe(ctx, sw, diag, results) -> None:
    name = "Dynamic cross-origin iframe (port 8081) gets Vazirmatn"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
        wait_for_font(page.main_frame)

        page.click("#add-cross-origin")

        info = wait_for_frame(page, "localhost:8081", timeout=15)
        if info is None:
            finish(
                results, diag, name, FAIL,
                "the cross-origin iframe never appeared\n" + describe_frames(page),
            )
            return

        font = wait_for_font(info["frame"], timeout=15)
        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        registry_result = wait_for_registry_entry(
            sw,
            tab_id,
            lambda e: ":8081" in e.get("url", "")
            and e.get("txState") == "confirmed",
        )
        entries, frame_entry = registry_result or ({}, None)

        detail = [
            f"cross-origin iframe href: {info['href']}",
            f"iframe computed font-family: {font!r}",
            describe_registry(entries),
            "webNavigation frames: "
            + json.dumps(safe_navigation_frames(sw, tab_id)),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        ok_font = font is not None and EXPECTED_FONT in font.lower()
        ok_registry = bool(frame_entry) and frame_entry.get("txState") == "confirmed"
        if ok_font and ok_registry:
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append(f"font applied: {ok_font}; confirmed registry entry: {ok_registry}")
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_nested_iframe(ctx, sw, diag, results) -> None:
    name = "Nested iframe — parent and nested child both get Vazirmatn"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
        wait_for_font(page.main_frame)

        page.click("#add-nested")

        # The parent iframe is a direct child of the main page.
        parent_info = wait_for_frame(
            page, "iframe-content.html", timeout=15,
            parent_href_contains="iframe-dynamic.html",
        )
        if parent_info is None:
            finish(
                results, diag, name, FAIL,
                "the parent iframe never appeared\n" + describe_frames(page),
            )
            return

        # The nested iframe lives inside the parent iframe, so its parent
        # document is the parent iframe itself (same URL as the nested one).
        nested_info = wait_for_frame(
            page, "iframe-content.html", timeout=15,
            parent_href_contains="iframe-content.html",
        )
        if nested_info is None:
            finish(
                results, diag, name, FAIL,
                "the nested iframe never appeared\n" + describe_frames(page),
            )
            return

        parent_font = wait_for_font(parent_info["frame"], timeout=15)
        nested_font = wait_for_font(nested_info["frame"], timeout=15)

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        entries = get_registry_for_tab(sw, tab_id) if tab_id else {}

        detail = [
            f"parent iframe href: {parent_info['href']} font: {parent_font!r}",
            f"nested iframe href: {nested_info['href']} font: {nested_font!r}",
            describe_registry(entries),
            "webNavigation frames: "
            + json.dumps(safe_navigation_frames(sw, tab_id)),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        ok_parent = parent_font is not None and EXPECTED_FONT in parent_font.lower()
        ok_nested = nested_font is not None and EXPECTED_FONT in nested_font.lower()
        if ok_parent and ok_nested:
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append(f"parent styled: {ok_parent}; nested styled: {ok_nested}")
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_about_blank_iframe(ctx, sw, diag, results) -> None:
    name = "about:blank iframe — inheritance and font styling"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
        wait_for_font(page.main_frame)

        page.click("#add-about-blank")

        # The about:blank frame is written with document.write, so wait for it
        # to actually carry content.
        blank = wait_until(
            lambda: next(
                (
                    info
                    for info in frame_infos(page)
                    if info["href"] in ("about:blank", "")
                    and "iframe-dynamic.html" in info["parent_href"]
                ),
                None,
            ),
            timeout=10,
        )
        if blank is None:
            finish(
                results, diag, name, BLOCKED,
                "the about:blank frame never became reachable from Playwright\n"
                + describe_frames(page),
            )
            return

        # Give the content script / injection a moment to settle
        wait_until(lambda: computed_font(blank["frame"]) not in (None, ""), timeout=5)
        font = computed_font(blank["frame"])

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        entries = get_registry_for_tab(sw, tab_id) if tab_id else {}
        frame_entry = next(
            (e for e in entries.values() if e.get("url", "").startswith("about:")), None
        )

        detail = [
            f"about:blank frame href: {blank['href']!r}",
            f"computed font-family: {font!r}",
            describe_registry(entries),
            "webNavigation frames: "
            + json.dumps(safe_navigation_frames(sw, tab_id)),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        ok_font = font is not None and EXPECTED_FONT in font.lower()
        if ok_font:
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append(
                "about:blank frames inherit the parent origin. The static content "
                "script declares match_about_blank (so it runs there), but the "
                "MAIN-world hook is registered dynamically and Chrome does not "
                "support matchAboutBlank for chrome.scripting.registerContentScripts."
            )
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, BLOCKED, f"Playwright error: {exc}")
    finally:
        page.close()


def test_frame_navigation(ctx, sw, diag, results) -> None:
    name = "Frame navigation — same-origin <-> port 8081 reinjects CSS both ways"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
        wait_for_font(page.main_frame)

        page.click("#add-same-origin")
        info = wait_for_frame(page, "iframe-content.html", timeout=15)
        if info is None:
            finish(
                results, diag, name, FAIL,
                "the iframe never appeared\n" + describe_frames(page),
            )
            return

        before_font = wait_for_font(info["frame"], timeout=15)
        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        before_result = wait_for_registry_entry(
            sw,
            tab_id,
            lambda e: e.get("url", "").endswith("iframe-content.html")
            and e.get("txState") == "confirmed",
        )
        before_entries, before_entry = before_result or ({}, None)

        # Navigate the iframe to the cross-origin document
        page.click("#navigate-first")
        cross = wait_for_frame(page, "localhost:8081", timeout=15)
        if cross is None:
            finish(
                results, diag, name, FAIL,
                "the iframe did not navigate to port 8081\n" + describe_frames(page),
            )
            return

        cross_font = wait_for_font(cross["frame"], timeout=15)
        after_result = wait_for_registry_entry(
            sw,
            tab_id,
            lambda e: ":8081" in e.get("url", "")
            and e.get("txState") == "confirmed",
        )
        after_entries, after_entry = after_result or ({}, None)

        # Navigate back
        page.click("#navigate-first")
        back = wait_for_frame(page, "iframe-content.html", timeout=15)
        back_font = wait_for_font(back["frame"], timeout=15) if back else None
        back_result = wait_for_registry_entry(
            sw,
            tab_id,
            lambda e: e.get("url", "").endswith("iframe-content.html")
            and e.get("txState") == "confirmed",
        )
        back_entries, back_entry = back_result or ({}, None)

        detail = [
            f"before navigation: href={info['href']} font={before_font!r}",
            describe_registry(before_entries),
            f"after -> 8081: href={cross['href']} font={cross_font!r}",
            describe_registry(after_entries),
            f"after -> back: href={back['href'] if back else None!r} font={back_font!r}",
            describe_registry(back_entries),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        ok_before = before_font is not None and EXPECTED_FONT in before_font.lower()
        ok_cross = cross_font is not None and EXPECTED_FONT in cross_font.lower()
        ok_back = back_font is not None and EXPECTED_FONT in back_font.lower()
        ok_entries = bool(before_entry) and bool(after_entry) and bool(back_entry)
        if ok_before and ok_cross and ok_back and ok_entries:
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append(
                f"before={ok_before} cross={ok_cross} back={ok_back} "
                f"registry_entries={ok_entries}"
            )
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_iframe_removal(ctx, sw, diag, results) -> None:
    name = "Iframe removal — registry entry is cleaned up"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-dynamic.html", wait_until="load")
        wait_for_font(page.main_frame)

        page.click("#add-same-origin")
        info = wait_for_frame(page, "iframe-content.html", timeout=15)
        if info is None:
            finish(
                results, diag, name, FAIL,
                "the iframe never appeared\n" + describe_frames(page),
            )
            return

        wait_for_font(info["frame"], timeout=15)
        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        before_result = wait_for_registry_entry(
            sw,
            tab_id,
            lambda e: e.get("url", "").endswith("iframe-content.html")
            and e.get("txState") == "confirmed",
        )
        before, before_entry = before_result or ({}, None)

        page.click("#remove-last")

        target_frame_id = (
            before_entry.get("_frameId")
            if before_entry
            else None
        )

        def cleaned():
            entries = get_registry_for_tab(sw, tab_id) if tab_id else {}

            if target_frame_id is None:
                return None

            target_key = f"{tab_id}:{target_frame_id}"
            return entries if target_key not in entries else None
        
        after = wait_until(cleaned, timeout=15)
        after_entries = after or (get_registry_for_tab(sw, tab_id) if tab_id else {})

        detail = [
            f"before removal: {describe_registry(before)}",
            f"after removal: {describe_registry(after_entries)}",
            "webNavigation frames: "
            + json.dumps(safe_navigation_frames(sw, tab_id)),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        if before_entry and after is not None:
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append("the stale registry entry was not removed")
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_initial_iframes(ctx, sw, diag, results) -> None:
    name = "Initial iframes (iframe-initial.html) — same-origin + cross-origin"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-initial.html", wait_until="load")

        main_font = wait_for_font(page.main_frame, timeout=20)
        same = wait_for_frame(page, "iframe-content.html", timeout=15)
        cross = wait_for_frame(page, "localhost:8081", timeout=15)

        same_font = wait_for_font(same["frame"], timeout=15) if same else None
        cross_font = wait_for_font(cross["frame"], timeout=15) if cross else None

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        entries = get_registry_for_tab(sw, tab_id) if tab_id else {}

        detail = [
            f"main frame font: {main_font!r}",
            f"same-origin iframe font: {same_font!r}",
            f"cross-origin iframe font: {cross_font!r}",
            describe_registry(entries),
            "webNavigation frames: "
            + json.dumps(safe_navigation_frames(sw, tab_id)),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        def styled(font):
            return font is not None and EXPECTED_FONT in font.lower()

        if styled(main_font) and styled(same_font) and styled(cross_font):
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append(
                f"main={styled(main_font)} same_origin={styled(same_font)} "
                f"cross_origin={styled(cross_font)}"
            )
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_handle_frame_committed_direct(ctx, sw, diag, results) -> None:
    """Call the background's handleFrameCommitted() directly for a live subframe.

    This is the path the user reported as leaving the registry empty.
    """
    name = "handleFrameCommitted() invoked directly fills the registry"
    diag.mark(name)
    page = ctx.new_page()
    try:
        page.goto(f"{MAIN_ORIGIN}/iframe-initial.html", wait_until="load")
        wait_for_font(page.main_frame, timeout=20)

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        frames = get_navigation_frames(sw, tab_id)
        subframes = [f for f in frames if f["frameId"] != 0]
        if tab_id is None or not subframes:
            finish(
                results, diag, name, BLOCKED,
                f"no subframe available "
                f"(tab={tab_id}, frames={json.dumps(safe_navigation_frame_data(frames))})",
            )
            return

        target = subframes[0]
        before = get_registry_for_tab(sw, tab_id)

        # Remove the record first so the direct call has to recreate it.
        sw_evaluate(
            sw,
            "(d) => chrome.storage.local.get('fontChangerInjectedRegistryDurable')"
            ".then(x => { const r = x['fontChangerInjectedRegistryDurable'] || {};"
            "  delete r[d.tabId + ':' + d.frameId];"
            "  return chrome.storage.local.set({'fontChangerInjectedRegistryDurable': r}); })",
            {"tabId": tab_id, "frameId": target["frameId"]},
        )
        # Wait for the extension's own in-memory record to drop as well.
        wait_until(
            lambda: not get_registry_for_tab(sw, tab_id).get(
                f"{tab_id}:{target['frameId']}"
            ),
            timeout=10,
        )

        result = sw_evaluate(
            sw,
            "(d) => handleFrameCommitted(d).then(() => 'called')"
            ".catch(e => 'error: ' + e.message)",
            {"tabId": tab_id, "frameId": target["frameId"]},
        )

        def restored():
            entry = get_registry_for_tab(sw, tab_id).get(f"{tab_id}:{target['frameId']}")
            return entry if entry and entry.get("txState") == "confirmed" else None

        entry = wait_until(restored, timeout=15)
        after = get_registry_for_tab(sw, tab_id)

        detail = [
            f"invoked handleFrameCommitted for tab {tab_id}, frame {target['frameId']} "
            f"({safe_url_origin(target['url'])}) -> {result}",
            f"registry entry after call: {json.dumps(entry)}",
            describe_registry(after),
        ]
        errors = format_errors(diag)
        if errors:
            detail.append(errors)
        watched = format_watched(diag)
        if watched:
            detail.append(watched)

        if entry:
            finish(results, diag, name, PASS, "\n".join(detail))
        else:
            detail.append("the registry entry was not recreated")
            finish(results, diag, name, FAIL, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


# ---------------------------------------------------------------------------
# Shadow DOM tests
# ---------------------------------------------------------------------------
#
# Every test below collects the same three kinds of evidence for each
# accessible *open* shadow root:
#
#   1. the root's `adoptedStyleSheets`,
#   2. the CSS rules inside those sheets (the extension's own
#      `font-family: vazirmatn !important` rule has to be among them),
#   3. the *computed* font-family of the root's real descendants.
#
# The host element's font is recorded but never used as the assertion: a host
# that merely inherits Vazirmatn from the light DOM says nothing about the
# shadow root.


def _shadow_lines(label, info) -> list:
    return [f"--- {label}", describe_shadow(info)]


def _diag_lines(diag) -> list:
    lines = []
    errors = format_errors(diag)
    if errors:
        lines.append(errors)
    watched = format_watched(diag)
    if watched:
        lines.append(watched)
    return lines


def _rule_ok(info) -> bool:
    return bool(extension_font_rule(info))


def test_shadow_existing_roots(ctx, sw, diag, results) -> None:
    """A — open roots that already exist when the page loads."""
    name = "Shadow DOM — existing open roots styled (paragraphs + form controls)"
    diag.mark(name)
    page = ctx.new_page()
    other_page = None
    try:
        url = f"{MAIN_ORIGIN}/shadow-dom-existing.html"
        page.goto(url, wait_until="load")

        host1 = wait_for_shadow_styled(
            page, ["#shadow-host-1"], timeout=20,
            font_keys=("p", "button", "input"), extra_selectors=("p.custom",),
        )
        host2 = wait_for_shadow_styled(
            page, ["#shadow-host-2"], timeout=20,
            font_keys=("p", "button", "input"),
        )
        host3 = wait_for_shadow_styled(
            page, ["#shadow-host-3"], timeout=20, font_keys=("p",),
        )

        if host1 is None or host2 is None or host3 is None:
            detail = [
                f"url: {url}",
                "--- #shadow-host-1",
                describe_shadow(host1 or shadow_root_info(page, ["#shadow-host-1"])),
                "--- #shadow-host-2",
                describe_shadow(host2 or shadow_root_info(page, ["#shadow-host-2"])),
                "--- #shadow-host-3",
                describe_shadow(host3 or shadow_root_info(page, ["#shadow-host-3"])),
            ]
            detail += _diag_lines(diag)
            finish(results, diag, name, FAIL,
                   "\n".join(detail) + "\none of the existing roots was styled")
            return

        # The result must not depend on switching tabs.
        other_page = ctx.new_page()
        other_page.goto(
            f"{MAIN_ORIGIN}/shadow-dom-light.html", wait_until="load"
        )
        page.bring_to_front()
        host2_after_switch = shadow_root_info(page, ["#shadow-host-2"])

        # ... nor on navigating away and back. The detour stays on the
        # fixture origin on purpose: a *top-level* `about:blank` navigation
        # is not covered by the extension's `<all_urls>` host permission, so
        # the background legitimately cannot inject into it and logs a
        # "Cannot access contents of the page" error. That is a property of
        # the browser's permission model, not of the Shadow DOM support, and
        # it is documented in BROWSER_TESTING.md.
        page.goto(f"{MAIN_ORIGIN}/shadow-dom-light.html", wait_until="load")
        page.goto(url, wait_until="load")
        host2_after_revisit = wait_for_shadow_styled(
            page, ["#shadow-host-2"], timeout=20,
            font_keys=("p", "button", "input"),
        )

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}"]
        detail += _shadow_lines("#shadow-host-1 (existing root)", host1)
        detail += _shadow_lines("#shadow-host-2 (existing root)", host2)
        detail += _shadow_lines("#shadow-host-3 (existing root)", host3)
        detail += _shadow_lines(
            "#shadow-host-2 after switching to another tab",
            host2_after_switch,
        )
        detail += _shadow_lines(
            "#shadow-host-2 after navigating away and back",
            host2_after_revisit,
        )
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        for label, info, keys, extras in (
            ("#shadow-host-1", host1, ("p", "button", "input"), ("p.custom",)),
            ("#shadow-host-2", host2, ("p", "button", "input"), ()),
            ("#shadow-host-3", host3, ("p",), ()),
            ("#shadow-host-2 after tab switch", host2_after_switch,
             ("p", "button", "input"), ()),
            ("#shadow-host-2 after revisit", host2_after_revisit,
             ("p", "button", "input"), ()),
        ):
            if info is None:
                problems.append(f"{label}: no data")
                continue
            if not _rule_ok(info):
                problems.append(f"{label}: extension font rule not adopted")
            ok, bad = fonts_are_styled(info, keys)
            if not ok:
                problems.append(f"{label}: wrong fonts {bad}")
            if extras:
                ok, bad = extra_fonts_styled(info, extras)
                if not ok:
                    problems.append(f"{label}: wrong fonts {bad}")

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if other_page is not None:
            try:
                other_page.close()
            except PlaywrightError:
                pass
        page.close()


def test_shadow_dynamic_attachment(ctx, sw, diag, results) -> None:
    """B — roots attached after the page has loaded."""
    name = "Shadow DOM — dynamically attached roots styled immediately"
    diag.mark(name)
    page = ctx.new_page()
    try:
        url = f"{MAIN_ORIGIN}/shadow-dom-dynamic.html"
        page.goto(url, wait_until="load")
        wait_for_font(page.main_frame, timeout=20)

        # A brand new host is inserted into the document and gets a root.
        page.click("#create-shadow-1")
        new_host = wait_for_shadow_styled(
            page, ["#dynamic-container > .host"], timeout=15,
            font_keys=("p", "button", "input"),
        )

        # An already connected host gets a root attached later.
        page.click("#create-shadow-2")
        existing_host = wait_for_shadow_styled(
            page, ["#dynamic-host-2"], timeout=15,
            font_keys=("p", "button", "input"),
        )

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}"]
        detail += _shadow_lines(
            "#dynamic-container > .host (new host, root attached on click)", new_host
        )
        detail += _shadow_lines(
            "#dynamic-host-2 (host connected at load, root attached on click)",
            existing_host,
        )
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        for label, info in (
            ("#dynamic-container > .host", new_host),
            ("#dynamic-host-2", existing_host),
        ):
            if info is None:
                problems.append(f"{label}: root never appeared or was never styled")
                continue
            if not _rule_ok(info):
                problems.append(f"{label}: extension font rule not adopted")
            ok, bad = fonts_are_styled(info, ("p", "button", "input"))
            if not ok:
                problems.append(f"{label}: wrong fonts {bad}")

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_shadow_existing_connected_hosts(ctx, sw, diag, results) -> None:
    """C — roots attached to hosts that were already connected."""
    name = "Shadow DOM — roots attached to already-connected hosts"
    diag.mark(name)
    page = ctx.new_page()
    try:
        url = f"{MAIN_ORIGIN}/shadow-existing-host.html"
        page.goto(url, wait_until="load")
        wait_for_font(page.main_frame, timeout=20)

        page.click("#attach-1")
        host1 = wait_for_shadow_styled(
            page, ["#host-1"], timeout=15, font_keys=("p", "button", "input"),
        )

        page.click("#attach-2")
        host2 = wait_for_shadow_styled(
            page, ["#host-2"], timeout=15, font_keys=("p",),
        )

        page.click("#attach-nested")
        host3 = wait_for_shadow_styled(
            page, ["#host-3"], timeout=15, font_keys=("p",),
        )
        nested = wait_for_shadow_styled(
            page, ["#host-3", "#nested-host"], timeout=15, font_keys=("p",),
        )

        fixture_log = ""
        try:
            fixture_log = page.evaluate(
                "() => { const l = document.getElementById('log');"
                " return l ? l.textContent : ''; }"
            )
        except PlaywrightError:
            fixture_log = ""

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}"]
        detail += _shadow_lines("#host-1 (simple attachment)", host1)
        detail += _shadow_lines("#host-2 (attachment with slot)", host2)
        detail += _shadow_lines("#host-3 (outer root)", host3)
        detail += _shadow_lines("#host-3 > #nested-host (nested root)", nested)
        detail.append(f"fixture log: {fixture_log!r}")
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        for label, info, keys in (
            ("#host-1", host1, ("p", "button", "input")),
            ("#host-2", host2, ("p",)),
            ("#host-3", host3, ("p",)),
            ("#host-3 > #nested-host", nested, ("p",)),
        ):
            if info is None:
                problems.append(f"{label}: root never appeared or was never styled")
                continue
            # Host-level inheritance is NOT accepted as evidence: the root has
            # to carry the extension's own rule.
            if not _rule_ok(info):
                problems.append(f"{label}: extension font rule not adopted")
            ok, bad = fonts_are_styled(info, keys)
            if not ok:
                problems.append(f"{label}: wrong fonts {bad}")

        # Slotted content lives in the light DOM; it is styled by the light
        # DOM injection, but it must still end up with the extension's font.
        slotted = (host2 or {}).get("slotted") or []
        slotted_texts = [entry["text"] for entry in slotted]
        if not any("Slotted content" in text for text in slotted_texts):
            problems.append(
                f"#host-2: no slotted content was assigned to the slot "
                f"(assigned={slotted_texts})"
            )
        else:
            for entry in slotted:
                if not (entry.get("font") and EXPECTED_FONT in entry["font"].lower()):
                    problems.append(
                        f"#host-2: slotted {entry.get('text')!r} uses "
                        f"{entry.get('font')!r}"
                    )

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_shadow_early_and_late_notifications(ctx, sw, diag, results) -> None:
    """D — roots created by the page's own script plus a later one."""
    name = "Shadow DOM — early and late root notifications"
    diag.mark(name)
    page = ctx.new_page()
    try:
        url = f"{MAIN_ORIGIN}/shadow-early-notify.html"
        page.goto(url, wait_until="load")

        early1 = wait_for_shadow_styled(
            page, ["#early-host-1"], timeout=20, font_keys=("p", "button"),
        )
        early2 = wait_for_shadow_styled(
            page, ["#early-host-2"], timeout=20, font_keys=("p",),
        )

        page.click("#attach-late")
        late = wait_for_shadow_styled(
            page, ["#log", "<prev>"], timeout=15, font_keys=("p",),
        )

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}"]
        detail += _shadow_lines(
            "#early-host-1 (root attached by the fixture's own script)", early1
        )
        detail += _shadow_lines(
            "#early-host-2 (root attached by the fixture's own script)", early2
        )
        detail += _shadow_lines(
            "late host (root attached by the 'Attach Late Shadow Root' button)",
            late,
        )
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        for label, info, keys in (
            ("#early-host-1", early1, ("p", "button")),
            ("#early-host-2", early2, ("p",)),
            ("late host", late, ("p",)),
        ):
            if info is None:
                problems.append(f"{label}: root never appeared or was never styled")
                continue
            if not _rule_ok(info):
                problems.append(f"{label}: extension font rule not adopted")
            ok, bad = fonts_are_styled(info, keys)
            if not ok:
                problems.append(f"{label}: wrong fonts {bad}")
            # The page's own stylesheet inside the root must survive.
            styles = info.get("fixtureStyles") or []
            if not styles:
                problems.append(f"{label}: the page's own <style> was removed")

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_shadow_handshake_synchronization(ctx, sw, diag, results) -> None:
    """E — the MAIN-world hook and the isolated content script handshake."""
    name = "Shadow DOM — MAIN-world hook handshake synchronises"
    diag.mark(name)
    page = ctx.new_page()
    try:
        url = f"{MAIN_ORIGIN}/shadow-early-notify.html"
        install_shadow_probe(page)

        rounds = []
        for round_no in range(3):
            page.goto(url, wait_until="load")

            early1 = wait_for_shadow_styled(
                page, ["#early-host-1"], timeout=20, font_keys=("p", "button"),
            )
            early2 = wait_for_shadow_styled(
                page, ["#early-host-2"], timeout=20, font_keys=("p",),
            )
            page.click("#attach-late")
            late = wait_for_shadow_styled(
                page, ["#log", "<prev>"], timeout=15, font_keys=("p",),
            )

            probe = read_shadow_probe(page)
            counts = {}
            for event in probe.get("events", []):
                counts[event["name"]] = counts.get(event["name"], 0) + 1
            order = [event["name"] for event in probe.get("events", [])]

            attach_calls = probe.get("attachCalls", []) or []
            # The probe's own pre-hook root is attached before the extension's
            # MAIN-world hook exists, so it is never notified about. Every
            # *other* attachShadow() call must have produced exactly one
            # notification.
            hook_observed = [
                call for call in attach_calls if call.get("hookInstalledBefore")
            ]
            page_calls = [
                call for call in attach_calls if call.get("id") != "pre-hook-host"
            ]

            rounds.append({
                "round": round_no + 1,
                "counts": counts,
                "order": order,
                "hookInstalledAtInit": probe.get("hookInstalledAtInit"),
                "firstAttachHookInstalled": probe.get("firstAttachHookInstalled"),
                "pageFirstAttachHookInstalled": next(
                    (
                        call.get("hookInstalledBefore")
                        for call in page_calls
                    ),
                    None,
                ),
                "attachCalls": attach_calls,
                "hookObservedCalls": hook_observed,
                "notifications": probe.get("notifications", []),
                "early1": early1 is not None,
                "early2": early2 is not None,
                "late": late is not None,
            })

        # The pre-hook experiment: a root attached before the extension's
        # MAIN-world hook was installed is never notified about. It still has
        # to be styled once it becomes part of the document.
        attach_pre_hook_host(page)
        pre_hook = wait_for_shadow_styled(
            page, ["#pre-hook-host"], timeout=15,
            font_keys=("p", "button"),
        )
        pre_hook_probe = read_shadow_probe(page)
        pre_hook_notified = any(
            entry.get("id") == "pre-hook-host"
            for entry in pre_hook_probe.get("notifications", [])
        )

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}"]
        for entry in rounds:
            detail.append(f"--- round {entry['round']}")
            detail.append(f"  event counts: {json.dumps(entry['counts'])}")
            detail.append(f"  event order: {entry['order']}")
            detail.append(f"  hookInstalledAtInit: {entry['hookInstalledAtInit']}")
            detail.append(
                f"  page's first attachShadow saw the hook installed: "
                f"{entry['pageFirstAttachHookInstalled']}"
            )
            detail.append(
                f"  first attachShadow of the whole page (incl. the probe's "
                f"pre-hook root) saw the hook installed: "
                f"{entry['firstAttachHookInstalled']}"
            )
            detail.append(f"  attachShadow calls: {json.dumps(entry['attachCalls'])}")
            detail.append(f"  notifications: {json.dumps(entry['notifications'])}")
            detail.append(
                f"  roots styled: early1={entry['early1']} "
                f"early2={entry['early2']} late={entry['late']}"
            )
        detail.append(
            f"pre-hook root: styled={pre_hook is not None} "
            f"notified={pre_hook_notified}"
        )
        detail += _shadow_lines("#pre-hook-host (attached before the hook)", pre_hook)
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        for entry in rounds:
            counts = entry["counts"]
            label = f"round {entry['round']}"
            installed = counts.get("font-changer-shadow-hook-installed", 0)
            ready = counts.get("font-changer-shadow-hook-ready", 0)
            ack = counts.get("font-changer-shadow-hook-ack", 0)
            if installed != 1:
                problems.append(
                    f"{label}: hook installed {installed} times (expected 1)"
                )
            if ready > 4:
                problems.append(f"{label}: handshake loop ({ready} ready events)")
            if ack < 1:
                problems.append(f"{label}: no handshake acknowledgement")
            if not (entry["early1"] and entry["early2"] and entry["late"]):
                problems.append(f"{label}: not every root was styled")

            # No notification may be lost: every attachShadow() call the hook
            # observed has to have produced exactly one notification.
            observed = sorted(
                call.get("id") or call.get("tag")
                for call in entry["hookObservedCalls"]
            )
            notified = sorted(
                note.get("id") for note in entry["notifications"]
            )
            if observed != notified:
                problems.append(
                    f"{label}: notifications {notified} do not match the "
                    f"attachShadow calls the hook saw {observed}"
                )

        if pre_hook is None:
            problems.append(
                "the root attached before the extension hook was installed was "
                "never styled"
            )
        elif not _rule_ok(pre_hook):
            problems.append(
                "the root attached before the extension hook was installed has "
                "no extension font rule"
            )

        # The observed execution order is reported, not assumed.
        orders = {tuple(entry["order"]) for entry in rounds}
        detail.append(f"observed event orders (distinct): {len(orders)}")
        for order in orders:
            detail.append(f"  {list(order)}")
        detail.append(
            "note: Chromium injects the extension's document_start content "
            "scripts before any page script runs, so only the "
            "'isolated content script first, MAIN-world hook second' order "
            "could be observed in the real browser. The reverse order was not "
            "reproducibly controllable here and is therefore NOT covered."
        )

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_shadow_nested_roots(ctx, sw, diag, results) -> None:
    """F — nested open roots each get their own stylesheet."""
    name = "Shadow DOM — nested open roots styled individually"
    diag.mark(name)
    page = ctx.new_page()
    try:
        url = f"{MAIN_ORIGIN}/shadow-dom-existing.html"
        page.goto(url, wait_until="load")

        outer = wait_for_shadow_styled(
            page, ["#shadow-host-3"], timeout=20, font_keys=("p",),
        )
        nested = wait_for_shadow_styled(
            page, ["#shadow-host-3", "#nested-inner"], timeout=20,
            font_keys=("p",), extra_selectors=("p.nested-deep",),
        )

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}"]
        detail += _shadow_lines("#shadow-host-3 (outer root)", outer)
        detail += _shadow_lines("#shadow-host-3 > #nested-inner (inner root)", nested)
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        if outer is None or nested is None:
            problems.append("outer or nested root was never styled")
        else:
            if not _rule_ok(outer):
                problems.append("outer root: extension font rule not adopted")
            if not _rule_ok(nested):
                problems.append("nested root: extension font rule not adopted")
            ok, bad = fonts_are_styled(outer, ("p",))
            if not ok:
                problems.append(f"outer root: wrong fonts {bad}")
            ok, bad = fonts_are_styled(nested, ("p",))
            if not ok:
                problems.append(f"nested root: wrong fonts {bad}")
            ok, bad = extra_fonts_styled(nested, ("p.nested-deep",))
            if not ok:
                problems.append(f"nested root: wrong fonts {bad}")
            # The inner root must carry its *own* adopted stylesheet, not
            # merely inherit the outer root's rule.
            if not (nested.get("adoptedCount") or 0) >= 1:
                problems.append(
                    f"nested root: adoptedStyleSheets={nested.get('adoptedCount')}"
                )
            if nested.get("adoptedCount") == outer.get("adoptedCount") == 0:
                problems.append("neither root has an adopted stylesheet")

        # A dynamically created nested root must work as well.
        page.goto(f"{MAIN_ORIGIN}/shadow-dom-dynamic.html", wait_until="load")
        wait_for_font(page.main_frame, timeout=20)
        page.click("#create-nested")
        dyn_outer = wait_for_shadow_styled(
            page, ["#dynamic-host-3"], timeout=15, font_keys=("p",),
        )
        dyn_path = wait_until(
            lambda: dynamic_nested_root_path(page), timeout=15
        )
        dyn_nested = (
            wait_for_shadow_styled(
                page, dyn_path, timeout=15, font_keys=("p",),
            )
            if dyn_path
            else None
        )
        detail += _shadow_lines("#dynamic-host-3 (dynamic outer root)", dyn_outer)
        detail += _shadow_lines(
            f"{' > '.join(dyn_path) if dyn_path else '<unknown>'} "
            "(dynamic nested root)",
            dyn_nested,
        )

        for label, info in (
            ("dynamic outer root", dyn_outer),
            ("dynamic nested root", dyn_nested),
        ):
            if info is None:
                problems.append(f"{label}: never styled")
            elif not _rule_ok(info):
                problems.append(f"{label}: extension font rule not adopted")

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_shadow_csp_compatibility(ctx, sw, diag, results) -> None:
    """G — the constructable stylesheet survives a strict style-src CSP."""
    name = "Shadow DOM — constructable stylesheet works under style-src 'self'"
    diag.mark(name)
    page = ctx.new_page()
    try:
        url = f"{MAIN_ORIGIN}/csp-style-src.html"
        page.goto(url, wait_until="load")

        csp = page.evaluate(
            "() => { const m = document.querySelector("
            "'meta[http-equiv=\"Content-Security-Policy\"]');"
            " return m ? m.getAttribute('content') : null; }"
        )

        host1 = wait_for_shadow_styled(
            page, ["#shadow-host-1"], timeout=20,
            font_keys=("p", "button", "input"),
        )

        page.click("#create-dynamic-shadow")
        host2 = wait_for_shadow_styled(
            page, ["#shadow-host-2"], timeout=15,
            font_keys=("p", "button", "input"),
        )

        # Prove the fixture's CSP is still in force: the page's own inline
        # <style> must NOT have been applied. If the CSP had been weakened the
        # host would show the fixture's 2px border.
        page_styles = page.evaluate(
            "() => { const host = document.getElementById('shadow-host-1');"
            " const cs = getComputedStyle(host);"
            " return { hostBorderTopWidth: cs.borderTopWidth,"
            "          hostBorderTopStyle: cs.borderTopStyle,"
            "          bodyBackground: getComputedStyle(document.body).backgroundColor }; }"
        )

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}", f"page CSP meta: {csp!r}"]
        detail += _shadow_lines("#shadow-host-1 (existing root)", host1)
        detail += _shadow_lines("#shadow-host-2 (dynamically attached root)", host2)
        detail.append(f"page's own inline styles: {json.dumps(page_styles)}")
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        for label, info in (
            ("#shadow-host-1", host1),
            ("#shadow-host-2", host2),
        ):
            if info is None:
                problems.append(f"{label}: root never appeared or was never styled")
                continue
            if not _rule_ok(info):
                problems.append(f"{label}: extension font rule not adopted")
            ok, bad = fonts_are_styled(info, ("p", "button", "input"))
            if not ok:
                problems.append(f"{label}: wrong fonts {bad}")

        if not csp or "style-src" not in csp:
            problems.append(f"the fixture's CSP meta tag is missing: {csp!r}")
        border = (page_styles or {}).get("hostBorderTopWidth")
        if border not in ("0px", "0"):
            problems.append(
                f"the page's own inline <style> was applied "
                f"(hostBorderTopWidth={border!r}) — the CSP was not in force"
            )

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


def test_shadow_closed_root_is_safe(ctx, sw, diag, results) -> None:
    """H — a closed root is simply not reachable; nothing else breaks."""
    name = "Shadow DOM — closed root stays unsupported without breaking the page"
    diag.mark(name)
    page = ctx.new_page()
    try:
        url = f"{MAIN_ORIGIN}/shadow-dom-closed.html"
        page.goto(url, wait_until="load")

        wait_for_font(page.main_frame, timeout=20)

        state = page.evaluate(
            "() => {"
            " const closedHost = document.getElementById('closed-host');"
            " const mixedHost = document.getElementById('mixed-host');"
            " const open = mixedHost ? mixedHost.shadowRoot : null;"
            " const closedInner = open ? open.querySelector('#closed-inner') : null;"
            " return {"
            "   pageRan: !!document.querySelector('h1'),"
            "   closedRoot: closedHost ? closedHost.shadowRoot : 'no host',"
            "   closedInnerRoot: closedInner ? closedInner.shadowRoot : 'no host',"
            "   mixedOpen: !!open,"
            "   mixedParagraphs: open ? open.querySelectorAll('p').length : 0,"
            "   bodyFont: getComputedStyle(document.body).fontFamily,"
            " }; }"
        )

        # The open root on the same page must still be styled normally.
        mixed = wait_for_shadow_styled(
            page, ["#mixed-host"], timeout=15, font_keys=("p",),
        )

        tab_id = get_tab_id(sw, MAIN_ORIGIN)
        status = get_shadow_status(sw, tab_id)

        detail = [f"url: {url}", f"page state: {json.dumps(state)}"]
        detail += _shadow_lines("#mixed-host (open root on the same page)", mixed)
        detail.append(f"GET_SHADOW_STATUS: {json.dumps(status)}")
        detail += _diag_lines(diag)

        problems = []
        if not state.get("pageRan"):
            problems.append("the page's own script did not run")
        if state.get("closedRoot") is not None:
            problems.append(
                "the closed shadow root is reachable from the page — the test "
                "must not inspect it"
            )
        if state.get("closedInnerRoot") is not None:
            problems.append("the nested closed shadow root is reachable")
        if not state.get("mixedOpen"):
            problems.append("#mixed-host has no open shadow root")
        if mixed is None:
            problems.append("#mixed-host (open root) was never styled")
        else:
            if not _rule_ok(mixed):
                problems.append("#mixed-host: extension font rule not adopted")
            ok, bad = fonts_are_styled(mixed, ("p",))
            if not ok:
                problems.append(f"#mixed-host: wrong fonts {bad}")

        # No extension error may have been raised by the closed root.
        extension_errors = [
            event for event in diag.errors_since_mark()
            if diag.classifier.origin_of(event) != ORIGIN_FIXTURE_PAGE
        ]
        if extension_errors:
            problems.append(
                "the extension raised "
                f"{len(extension_errors)} error(s) on the closed-root fixture"
            )

        if problems:
            detail.append("problems: " + "; ".join(problems))
            finish(results, diag, name, FAIL, "\n".join(detail))
        else:
            detail.append(
                "note: the content of the closed root is intentionally not "
                "inspected — it is unreachable from any page context"
            )
            finish(results, diag, name, PASS, "\n".join(detail))
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        page.close()


# ---------------------------------------------------------------------------
# Profile management — helpers and tests
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Profile management — helpers
#
# These tests drive the *real* Options page and the *real* popup in a real
# Chromium build. Every assertion looks at rendered state (the computed
# font-family of a styled page, the text of a card, the state of a dialog)
# rather than at a storage write, because a successful write alone does not
# prove that the user could see the result.
# ---------------------------------------------------------------------------

PROFILES_KEY = "fontChangerProfiles"
FONT_LIBRARY_KEY = "fontChangerFontLibrary"

# Hostnames that the Chromium instance resolves to the local fixture server
# through --host-resolver-rules. They give the rule tests real, distinct
# hostnames without touching the machine's /etc/hosts.
TEST_DOMAIN = "example.test"
SUB_DOMAIN = "shop.example.test"
OTHER_DOMAIN = "blog.example.test"


def extension_id_of(sw) -> str:
    return sw.url.split("/")[2]


def options_url(sw) -> str:
    return f"chrome-extension://{extension_id_of(sw)}/options.html"


def popup_url(sw) -> str:
    return f"chrome-extension://{extension_id_of(sw)}/popup.html"


def live_profiles(sw) -> dict:
    """The profile map the service worker currently works with."""
    return sw_evaluate(sw, "() => JSON.parse(JSON.stringify(profiles))") or {}


def live_active_id(sw):
    return sw_evaluate(sw, "() => activeProfile.id")


def stored_value(sw, key):
    return sw_evaluate(sw, "(key) => chrome.storage.sync.get(key).then(d => d[key])", key)


def stored_profiles(sw) -> dict:
    """The custom profiles as they are stored in the synchronised storage.

    The profiles are spread over several chunked storage items, so they have
    to be merged before they can be inspected.
    """
    return sw_evaluate(
        sw,
        "() => chrome.storage.sync.get(null).then(stored => mergeProfileChunks(stored))",
    ) or {}


@contextmanager
def dialog_answers(page, *answers):
    """Answer the next `window.prompt` dialogs with the given values."""
    pending = list(answers)

    def handler(dialog):
        value = pending.pop(0) if pending else ""
        try:
            dialog.accept(value)
        except Exception:
            try:
                dialog.dismiss()
            except Exception:
                pass

    page.on("dialog", handler)
    try:
        yield
    finally:
        page.remove_listener("dialog", handler)


def open_options(ctx, sw):
    """Open the Options page and wait until the profile list is rendered."""
    page = ctx.new_page()
    page.goto(options_url(sw), wait_until="load")
    page.wait_for_selector("#profiles-list .profile-card", timeout=20000)
    return page


def create_profile_via_sw(sw, name, **fields) -> dict:
    """Create a profile through the production service-worker action."""
    payload = {"name": name}
    payload.update(fields)
    result = sw_evaluate(
        sw,
        "(payload) => runProfileAction('create', payload)",
        payload,
    ) or {}
    return result.get("profile") or {}


def option_cards(page) -> list[dict]:
    """Everything the profile list shows, as plain data."""
    return page.eval_on_selector_all(
        "#profiles-list .profile-card",
        """cards => cards.map(card => ({
            id: card.dataset.profileId || '',
            name: card.dataset.profileName || '',
            active: card.dataset.active === 'true',
            builtin: card.dataset.builtin === 'true',
            favorite: card.dataset.favorite === 'true',
            text: (card.textContent || '').replace(/\\s+/g, ' ').trim(),
            buttons: Array.from(card.querySelectorAll('button')).map(button => ({
                label: (button.textContent || '').trim(),
                action: button.dataset.action || '',
                disabled: !!button.disabled,
            })),
        }))""",
    )


def card_named(page, name):
    for card in option_cards(page):
        if card["name"] == name:
            return card
    return None


def click_card_action(page, name, action):
    """Click a card button by its data-action (no CSS escaping games)."""
    page.evaluate(
        """([name, action]) => {
            const card = Array.from(document.querySelectorAll('#profiles-list .profile-card'))
                .find(c => c.dataset.profileName === name);
            if (!card) throw new Error('no profile card named ' + name);
            const button = card.querySelector('button[data-action="' + action + '"]');
            if (!button) throw new Error('no ' + action + ' button on ' + name);
            button.click();
        }""",
        [name, action],
    )


def open_editor(page, name):
    click_card_action(page, name, "edit")
    page.wait_for_selector("#profile-editor:not([hidden])", timeout=10000)


def editor_open(page) -> bool:
    return page.evaluate("() => !document.getElementById('profile-editor').hidden")


def save_editor(page):
    page.click("#save-profile")
    page.wait_for_function(
        "() => document.getElementById('profile-editor').hidden === true", timeout=10000
    )


def wait_for_card(page, name, timeout=15000):
    """Wait until a profile card with the given name is rendered."""
    return wait_until(
        lambda: card_named(page, name),
        timeout=timeout,
    )


def rule_row_count(page) -> int:
    return page.locator("#rules-container .rule-row").count()


def add_rule(page, hostname, font="", action="font", description=""):
    """Add a rule row to the open editor and fill it in."""
    page.click("#add-rule")
    index = rule_row_count(page) - 1
    row = page.locator("#rules-container .rule-row").nth(index)
    row.locator(".rule-hostname").fill(hostname)
    row.locator(".rule-action").select_option(action)
    if action != "disable":
        row.locator(".rule-font").fill(font)
    if description:
        row.locator(".rule-description").fill(description)
    return index


def _frame_url(frame) -> str:
    """Live document URL of a frame, best effort."""
    try:
        return frame.evaluate("() => location.href") or ""
    except PlaywrightError:
        return ""


def _font_wait_fail(frame, font_name, timeout, actual, relation: str) -> None:
    """Raise PlaywrightError with diagnostics for a timed-out font wait."""
    detail = (
        f"font wait timed out after {timeout}s: expected the computed "
        f"font-family to {relation} {font_name!r}, got {actual!r}; "
        f"frame URL: {_frame_url(frame)!r}"
    )
    raise PlaywrightError(detail)


def wait_for_font_name(frame, font_name, timeout=15.0):
    """Wait until the rendered font-family of the frame contains font_name.

    This is a *required* wait: on success the computed font-family string is
    returned. On timeout it raises PlaywrightError with diagnostic detail
    (expected font, actual computed font, frame URL, timeout) so the test
    fails explicitly instead of burning the full timeout and silently
    continuing on a weak assertion.
    """
    def probe():
        font = computed_font(frame)
        if font and font_name.lower() in font.lower():
            return font
        return None

    result = wait_until(probe, timeout=timeout)
    if result is not None:
        return result
    actual = None
    try:
        actual = computed_font(frame)
    except PlaywrightError:
        actual = None
    _font_wait_fail(frame, font_name, timeout, actual, "contain")


def font_without(frame, font_name, timeout=15.0):
    """Wait until the rendered font-family no longer contains font_name.

    This is a *required* wait: on success the computed font-family string is
    returned. On timeout it raises PlaywrightError with diagnostic detail
    (expected font, actual computed font, frame URL, timeout) so the test
    fails explicitly instead of burning the full timeout and silently
    continuing on a weak assertion.
    """
    def probe():
        font = computed_font(frame)
        if font and font_name.lower() not in font.lower():
            return font
        return None

    result = wait_until(probe, timeout=timeout)
    if result is not None:
        return result
    actual = None
    try:
        actual = computed_font(frame)
    except PlaywrightError:
        actual = None
    _font_wait_fail(frame, font_name, timeout, actual, "not contain")


def import_file(page, path) -> None:
    """Hand a file to the import input and let the page react to it."""
    try:
        page.set_input_files("#import-file", str(path))
    except PlaywrightError:
        # The input is visually hidden behind the styled label; revealing it
        # changes nothing about how the page handles the file.
        page.eval_on_selector("#import-file", "el => { el.style.display = 'block'; }")
        page.set_input_files("#import-file", str(path))


def set_import_resolution(page, value, index=0) -> None:
    """Choose how one conflicting profile is resolved in the import preview."""
    selects = page.locator("#import-conflicts .import-resolution")
    selects.nth(index).select_option(value)


def open_popup_for(ctx, sw, fixture_page):
    """Open the popup so that it resolves the fixture page as the active tab.

    The popup is a real browser action in production, so it always lives in
    the window of the page it acts on. In the test it is opened as a tab, so
    it is moved into the fixture's window and the fixture is brought to the
    front before the popup reads the active tab.
    """
    popup = ctx.new_page()
    popup.goto(popup_url(sw), wait_until="load")
    popup.wait_for_selector("#profile-list .profile-item", timeout=15000)
    popup.evaluate(
        """(payload) => chrome.tabs.query({}).then(tabs => {
            const fixture = tabs.find(t => (t.url || '').startsWith(payload.prefix));
            const mine = tabs.find(t => t.url === payload.popup);
            if (fixture && mine && fixture.windowId !== mine.windowId) {
                return chrome.tabs.update(mine.id, { windowId: fixture.windowId });
            }
            return null;
        })""",
        {"prefix": MAIN_ORIGIN, "popup": popup_url(sw)},
    )
    fixture_page.bring_to_front()
    popup.reload()
    popup.wait_for_selector("#profile-list .profile-item", timeout=15000)
    return popup


def popup_active_profile(popup, profile_id) -> None:
    """Activate a profile from the popup's profile list."""
    popup.evaluate(
        """(id) => {
            const item = document.querySelector('#profile-list .profile-item[data-profile-id="' + id + '"]');
            if (!item) throw new Error('the profile is missing from the popup list');
            item.click();
        }""",
        profile_id,
    )


def _fresh_service_worker(ctx, old_sw):
    """Return the service worker that replaced `old_sw` after a restart."""
    deadline = time.time() + 30
    while time.time() < deadline:
        try:
            workers = list(ctx.service_workers)
        except Exception:
            workers = []
        for worker in workers:
            if worker is old_sw:
                continue
            try:
                worker.evaluate("() => true")
                return worker
            except PlaywrightError:
                continue
        time.sleep(0.5)
    return None


def profile_ok(results, diag, name, ok, detail_lines):
    detail = "\n".join(str(line) for line in detail_lines)
    if not ok:
        detail += "\nASSERTION FAILED"
    finish(results, diag, name, PASS if ok else FAIL, detail)


# ---------------------------------------------------------------------------
# Profile management — the tests
# ---------------------------------------------------------------------------


def test_profile_create(ctx, sw, diag, results) -> None:
    name = "Profile management — a new profile is created"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Reading"):
            page.click("#add-profile")

        card = wait_for_card(page, "Reading")
        live = live_profiles(sw)
        stored_map = stored_profiles(sw)
        profile_id = card["id"] if card else None

        ok = bool(
            card
            and profile_id
            and profile_id not in ("disabled", "default")
            and profile_id in live
            and live[profile_id]["name"] == "Reading"
            and live[profile_id]["builtin"] is False
            and profile_id in stored_map
            and editor_open(page)
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"cards: {[c['name'] for c in option_cards(page)]}",
                f"new profile id: {profile_id!r}",
                f"stored profile ids: {sorted(stored_map)}",
                f"editor opened for the new profile: {editor_open(page)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_profile_rename(ctx, sw, diag, results) -> None:
    name = "Profile management — a profile can be renamed"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Before"):
            page.click("#add-profile")
        wait_for_card(page, "Before")

        open_editor(page, "Before")
        page.fill("#profile-name", "After")
        save_editor(page)

        card = wait_for_card(page, "After")
        live = live_profiles(sw)
        renamed = [p for p in live.values() if p["name"] == "After"]
        old = [p for p in live.values() if p["name"] == "Before"]

        ok = bool(
            card
            and renamed
            and not old
            and len(renamed) == 1
            and renamed[0]["id"] == card["id"]
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"cards: {[c['name'] for c in option_cards(page)]}",
                f"profile id kept: {card['id'] if card else None!r}",
                f"stored names: {sorted(p['name'] for p in live.values())}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_profile_duplicate_is_independent(ctx, sw, diag, results) -> None:
    name = "Profile management — a duplicated profile is edited independently"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Original"):
            page.click("#add-profile")
        wait_for_card(page, "Original")

        click_card_action(page, "Original", "duplicate")
        copy_card = wait_for_card(page, "Original (copy)")
        if not copy_card:
            profile_ok(results, diag, name, False, ["the duplicate never appeared"])
            return

        # Change the copy's default font — the original must not follow.
        open_editor(page, "Original (copy)")
        page.fill("#profile-default-font", "Courier New")
        save_editor(page)

        live = live_profiles(sw)
        original = next((p for p in live.values() if p["name"] == "Original"), None)
        copy = live.get(copy_card["id"])

        ok = bool(
            original
            and copy
            and original["id"] != copy["id"]
            and copy["defaultFont"] == "Courier New"
            and original["defaultFont"] == ""
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"original id={original['id'] if original else None} "
                f"font={original['defaultFont'] if original else None!r}",
                f"copy id={copy['id'] if copy else None} "
                f"font={copy['defaultFont'] if copy else None!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_profile_edit_settings(ctx, sw, diag, results) -> None:
    name = "Profile management — a profile's settings are edited and saved"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Configurable"):
            page.click("#add-profile")
        wait_for_card(page, "Configurable")

        open_editor(page, "Configurable")
        page.fill("#profile-description", "For long reading sessions")
        page.fill("#profile-icon", "📖")
        page.fill("#profile-color", "#10b981")
        page.fill("#profile-default-font", "Georgia")
        preview_font = page.eval_on_selector(
            "#default-font-preview", "el => getComputedStyle(el).fontFamily"
        )
        save_editor(page)

        card = wait_for_card(page, "Configurable")
        live = live_profiles(sw)
        profile = live.get(card["id"]) if card else None

        ok = bool(
            card
            and profile
            and profile["description"] == "For long reading sessions"
            and profile["icon"] == "📖"
            and profile["color"] == "#10b981"
            and profile["defaultFont"] == "Georgia"
            and "For long reading sessions" in card["text"]
            and "Georgia" in card["text"]
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"card text: {card['text'] if card else None!r}",
                f"preview font-family: {preview_font!r}",
                f"stored profile: {json.dumps(profile, ensure_ascii=False) if profile else None}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_profile_delete(ctx, sw, diag, results) -> None:
    name = "Profile management — a custom profile can be deleted"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Disposable"):
            page.click("#add-profile")
        card = wait_for_card(page, "Disposable")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Disposable")
        page.click("#delete-profile")
        page.wait_for_selector("#confirm-dialog[open]", timeout=10000)
        confirm_text = page.inner_text("#confirm-dialog")
        page.click("#confirm-accept")
        page.wait_for_function(
            """() => !Array.from(document.querySelectorAll('#profiles-list .profile-card'))
                   .some(c => c.dataset.profileName === 'Disposable')""",
            timeout=15000,
        )

        live = live_profiles(sw)
        stored_map = stored_profiles(sw)
        ok = bool(
            card["id"] not in live
            and card["id"] not in stored_map
            and card_named(page, "Disposable") is None
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"confirm dialog: {confirm_text.strip()[:160]!r}",
                f"deleted id: {card['id']!r}",
                f"remaining profiles: {sorted(live)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_builtin_profiles_are_protected(ctx, sw, diag, results) -> None:
    name = "Profile management — built-in profiles cannot be edited or deleted"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        cards = {c["name"]: c for c in option_cards(page)}
        builtins = [c for c in cards.values() if c["builtin"]]
        ok_builtins = len(builtins) == 2 and all(
            c["id"] in ("disabled", "default") for c in builtins
        )

        # The editor of a built-in profile is read-only.
        open_editor(page, "Default (Vazirmatn)")
        locked = page.evaluate(
            """() => ({
                name: document.getElementById('profile-name').disabled,
                description: document.getElementById('profile-description').disabled,
                font: document.getElementById('profile-default-font').disabled,
                deleteHidden: document.getElementById('delete-profile').hidden,
                resetHidden: document.getElementById('reset-profile').hidden,
                addRuleDisabled: document.getElementById('add-rule').disabled,
            })"""
        )
        all_locked = all(locked.values())

        # The favourite button of a built-in profile is disabled.
        fav_buttons = [
            b for c in builtins for b in c["buttons"] if b["action"] == "favorite"
        ]
        fav_disabled = bool(fav_buttons) and all(b["disabled"] for b in fav_buttons)

        # Duplicating a built-in produces an editable custom profile.
        click_card_action(page, "Default (Vazirmatn)", "duplicate")
        copy_card = wait_for_card(page, "Default (Vazirmatn) (copy)")
        copy_is_custom = bool(
            copy_card and not copy_card["builtin"] and copy_card["id"] not in ("disabled", "default")
        )

        live = live_profiles(sw)
        builtins_intact = (
            live.get("disabled", {}).get("builtin") is True
            and live.get("default", {}).get("builtin") is True
            and live.get("default", {}).get("name") == "Default (Vazirmatn)"
        )

        ok = bool(ok_builtins and all_locked and fav_disabled and copy_is_custom and builtins_intact)
        profile_ok(
            results, diag, name, ok,
            [
                f"built-in cards: {[(c['name'], c['id']) for c in builtins]}",
                f"editor lock state: {json.dumps(locked)}",
                f"favourite buttons disabled: {fav_disabled}",
                f"duplicate is custom: {copy_is_custom}",
                f"built-ins intact: {builtins_intact}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_profile_favorite_toggle(ctx, sw, diag, results) -> None:
    name = "Profile management — a profile can be favourited and unfavourited"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Starred"):
            page.click("#add-profile")
        card = wait_for_card(page, "Starred")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        click_card_action(page, "Starred", "favorite")
        favourited = wait_until(
            lambda: (card_named(page, "Starred") or {}).get("favorite") is True,
            timeout=10000,
        )
        live = live_profiles(sw)
        stored_fav = live.get(card["id"], {}).get("favorite")

        click_card_action(page, "Starred", "favorite")
        unfavourited = wait_until(
            lambda: (card_named(page, "Starred") or {}).get("favorite") is False,
            timeout=10000,
        )
        live = live_profiles(sw)
        stored_unfav = live.get(card["id"], {}).get("favorite")

        ok = bool(favourited and unfavourited and stored_fav is True and stored_unfav is False)
        profile_ok(
            results, diag, name, ok,
            [
                f"stored favourite after click: {stored_fav!r}",
                f"stored favourite after second click: {stored_unfav!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_profile_search_filter_sort(ctx, sw, diag, results) -> None:
    name = "Profile management — profiles can be searched, filtered and sorted"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Zebra reading"):
            page.click("#add-profile")
        wait_for_card(page, "Zebra reading")
        with dialog_answers(page, "Apple coding"):
            page.click("#add-profile")
        wait_for_card(page, "Apple coding")

        # Search by name.
        page.fill("#profile-search", "zebra")
        searched = wait_until(
            lambda: [c["name"] for c in option_cards(page)] == ["Zebra reading"],
            timeout=10000,
        )
        # Search by description.
        page.fill("#profile-search", "")
        open_editor(page, "Apple coding")
        page.fill("#profile-description", "monospace everywhere")
        save_editor(page)
        page.fill("#profile-search", "monospace")
        by_description = wait_until(
            lambda: [c["name"] for c in option_cards(page)] == ["Apple coding"],
            timeout=10000,
        )

        page.fill("#profile-search", "")
        # Filter: custom only.
        page.select_option("#profile-filter", "custom")
        custom_names = wait_until(
            lambda: sorted(c["name"] for c in option_cards(page) if not c["builtin"]) or None,
            timeout=10000,
        )
        custom_ok = (
            custom_names is not None
            and "Disabled" not in custom_names
            and "Default (Vazirmatn)" not in custom_names
        )

        page.select_option("#profile-filter", "builtin")
        builtin_names = wait_until(
            lambda: sorted(c["name"] for c in option_cards(page)) or None,
            timeout=10000,
        )
        builtin_ok = builtin_names == ["Default (Vazirmatn)", "Disabled"]

        page.select_option("#profile-filter", "all")
        # Sort by name: the built-ins come first, the custom profiles follow
        # in alphabetical order.
        page.select_option("#profile-sort", "name")
        sorted_names = wait_until(
            lambda: [c["name"] for c in option_cards(page)] or None,
            timeout=10000,
        )
        names_sorted = bool(
            sorted_names
            and sorted_names[:2] == ["Default (Vazirmatn)", "Disabled"]
            and sorted_names[2:] == sorted(sorted_names[2:], key=lambda value: value.lower())
        )

        # The empty state appears when nothing matches.
        page.fill("#profile-search", "zzz-nothing-matches")
        empty_visible = wait_until(
            lambda: page.evaluate("() => !document.getElementById('profiles-empty').hidden"),
            timeout=10000,
        )

        ok = bool(searched and by_description and custom_ok and builtin_ok and names_sorted and empty_visible)
        profile_ok(
            results, diag, name, ok,
            [
                f"search by name: {searched}",
                f"search by description: {by_description}",
                f"custom filter: {custom_names}",
                f"built-in filter: {builtin_names}",
                f"sorted by name: {sorted_names}",
                f"empty state shown: {empty_visible}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_activate_profile_applies_to_page(ctx, sw, diag, results) -> None:
    name = "Profile management — activating a profile changes the page font"
    diag.mark(name)
    page = None
    fixture = None
    try:
        fixture = ctx.new_page()
        reset_to_default_profile(sw)
        fixture.goto(f"{MAIN_ORIGIN}/index.html", wait_until="load")
        wait_for_font(fixture.main_frame, sw=sw)

        page = open_options(ctx, sw)
        with dialog_answers(page, "Mono"):
            page.click("#add-profile")
        card = wait_for_card(page, "Mono")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Mono")
        page.fill("#profile-default-font", "Courier New")
        save_editor(page)

        click_card_action(page, "Mono", "activate")
        activated = wait_until(lambda: live_active_id(sw) == card["id"], timeout=15000)
        font = wait_for_font_name(fixture.main_frame, "Courier New", timeout=20)

        ok = bool(activated and font and "Courier New" in font)
        profile_ok(
            results, diag, name, ok,
            [
                f"active profile id: {live_active_id(sw)!r}",
                f"rendered font-family: {font!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        if fixture:
            fixture.close()


def test_switch_updates_other_tabs(ctx, sw, diag, results) -> None:
    name = "Profile management — switching profiles updates every open tab"
    diag.mark(name)
    page = None
    first = None
    second = None
    try:
        first = ctx.new_page()
        second = ctx.new_page()
        reset_to_default_profile(sw)
        first.goto(f"{MAIN_ORIGIN}/index.html", wait_until="load")
        second.goto(f"{CROSS_ORIGIN}/index.html", wait_until="load")
        wait_for_font(first.main_frame, sw=sw)
        wait_for_font(second.main_frame, sw=sw)

        page = open_options(ctx, sw)
        with dialog_answers(page, "Everywhere"):
            page.click("#add-profile")
        card = wait_for_card(page, "Everywhere")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Everywhere")
        page.fill("#profile-default-font", "Georgia")
        save_editor(page)
        click_card_action(page, "Everywhere", "activate")
        wait_until(lambda: live_active_id(sw) == card["id"], timeout=15000)

        font_first = wait_for_font_name(first.main_frame, "Georgia", timeout=20)
        font_second = wait_for_font_name(second.main_frame, "Georgia", timeout=20)

        ok = bool(font_first and font_second)
        profile_ok(
            results, diag, name, ok,
            [
                f"first tab font-family: {font_first!r}",
                f"second tab font-family: {font_second!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        for handle in (page, first, second):
            if handle:
                handle.close()


def test_rule_add_and_delete(ctx, sw, diag, results) -> None:
    name = "Profile management — a website rule can be added, edited and deleted"
    diag.mark(name)
    page = None
    fixture = None
    try:
        fixture = ctx.new_page()
        reset_to_default_profile(sw)
        fixture.goto(f"{MAIN_ORIGIN}/index.html", wait_until="load")
        wait_for_font(fixture.main_frame, sw=sw)

        page = open_options(ctx, sw)
        with dialog_answers(page, "Rules"):
            page.click("#add-profile")
        card = wait_for_card(page, "Rules")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Rules")
        page.fill("#profile-default-font", "Georgia")
        add_rule(page, "localhost", "Courier New", description="just for the fixture")
        save_editor(page)
        click_card_action(page, "Rules", "activate")
        wait_until(lambda: live_active_id(sw) == card["id"], timeout=15000)

        live = live_profiles(sw)
        rules = live.get(card["id"], {}).get("rules", [])
        applied = wait_for_font_name(fixture.main_frame, "Courier New", timeout=20)

        # Edit the rule's font.
        open_editor(page, "Rules")
        page.fill("#rules-container .rule-row:first-child .rule-font", "Arial")
        save_editor(page)
        edited = wait_for_font_name(fixture.main_frame, "Arial", timeout=20)

        live = live_profiles(sw)
        rules_after_edit = live.get(card["id"], {}).get("rules", [])

        # Delete the rule again.
        open_editor(page, "Rules")
        page.click("#rules-container .rule-row:first-child .rule-delete")
        save_editor(page)
        live = live_profiles(sw)
        rules_after_delete = live.get(card["id"], {}).get("rules", [])
        removed = wait_for_font_name(fixture.main_frame, "Georgia", timeout=20)

        ok = bool(
            len(rules) == 1
            and rules[0]["hostname"] == "localhost"
            and rules[0]["font"] == "Courier New"
            and rules[0]["description"] == "just for the fixture"
            and applied
            and edited
            and len(rules_after_edit) == 1
            and rules_after_edit[0]["font"] == "Arial"
            and rules_after_delete == []
            and removed
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"rule after add: {json.dumps(rules)}",
                f"rule after edit: {json.dumps(rules_after_edit)}",
                f"rules after delete: {json.dumps(rules_after_delete)}",
                f"rendered fonts: {applied!r} -> {edited!r} -> {removed!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        if fixture:
            fixture.close()


def test_rule_wildcard_and_precedence(ctx, sw, diag, results) -> None:
    name = "Profile management — an exact rule beats a wildcard rule"
    diag.mark(name)
    page = None
    shop = None
    blog = None
    try:
        shop = ctx.new_page()
        blog = ctx.new_page()
        reset_to_default_profile(sw)
        shop.goto(f"http://{SUB_DOMAIN}:8080/index.html", wait_until="load")
        blog.goto(f"http://{OTHER_DOMAIN}:8080/index.html", wait_until="load")
        wait_for_font(shop.main_frame, sw=sw)
        wait_for_font(blog.main_frame, sw=sw)

        page = open_options(ctx, sw)
        with dialog_answers(page, "Wildcards"):
            page.click("#add-profile")
        card = wait_for_card(page, "Wildcards")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Wildcards")
        page.fill("#profile-default-font", "Times New Roman")
        add_rule(page, f"*.{TEST_DOMAIN}", "Georgia")
        add_rule(page, SUB_DOMAIN, "Courier New")
        save_editor(page)

        click_card_action(page, "Wildcards", "activate")
        wait_until(lambda: live_active_id(sw) == card["id"], timeout=15000)

        exact_font = wait_for_font_name(shop.main_frame, "Courier New", timeout=20)
        wildcard_font = wait_for_font_name(blog.main_frame, "Georgia", timeout=20)

        live = live_profiles(sw)
        rules = live.get(card["id"], {}).get("rules", [])
        hostnames = sorted(rule["hostname"] for rule in rules)

        ok = bool(
            exact_font
            and wildcard_font
            and hostnames == sorted([f"*.{TEST_DOMAIN}", SUB_DOMAIN])
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"rule hostnames: {hostnames}",
                f"exact host font: {exact_font!r}",
                f"wildcard host font: {wildcard_font!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        for handle in (page, shop, blog):
            if handle:
                handle.close()


def test_rule_disable_and_reenable(ctx, sw, diag, results) -> None:
    name = "Profile management — a rule can be disabled and enabled again"
    diag.mark(name)
    page = None
    fixture = None
    try:
        fixture = ctx.new_page()
        reset_to_default_profile(sw)
        fixture.goto(f"{MAIN_ORIGIN}/index.html", wait_until="load")
        wait_for_font(fixture.main_frame, sw=sw)

        page = open_options(ctx, sw)
        with dialog_answers(page, "Toggles"):
            page.click("#add-profile")
        card = wait_for_card(page, "Toggles")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Toggles")
        page.fill("#profile-default-font", "Georgia")
        add_rule(page, "localhost", "Courier New")
        save_editor(page)
        click_card_action(page, "Toggles", "activate")
        wait_until(lambda: live_active_id(sw) == card["id"], timeout=15000)
        applied = wait_for_font_name(fixture.main_frame, "Courier New", timeout=20)

        # Disable the rule.
        open_editor(page, "Toggles")
        page.uncheck("#rules-container .rule-row:first-child .rule-enabled-box")
        save_editor(page)
        live = live_profiles(sw)
        disabled_rule = (live.get(card["id"], {}).get("rules") or [{}])[0]
        fell_back = wait_for_font_name(fixture.main_frame, "Georgia", timeout=20)

        # Enable it again.
        open_editor(page, "Toggles")
        page.check("#rules-container .rule-row:first-child .rule-enabled-box")
        save_editor(page)
        live = live_profiles(sw)
        enabled_rule = (live.get(card["id"], {}).get("rules") or [{}])[0]
        applied_again = wait_for_font_name(fixture.main_frame, "Courier New", timeout=20)

        ok = bool(
            applied
            and fell_back
            and applied_again
            and disabled_rule.get("enabled") is False
            and enabled_rule.get("enabled") is True
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"rendered fonts: {applied!r} -> {fell_back!r} -> {applied_again!r}",
                f"rule enabled flags: {disabled_rule.get('enabled')!r} -> {enabled_rule.get('enabled')!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        if fixture:
            fixture.close()


def test_rule_tester_matches_production(ctx, sw, diag, results) -> None:
    name = "Profile management — the rule tester agrees with the extension"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Tester"):
            page.click("#add-profile")
        card = wait_for_card(page, "Tester")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Tester")
        page.fill("#profile-default-font", "Georgia")
        add_rule(page, f"*.{TEST_DOMAIN}", "Courier New")
        save_editor(page)

        # The tester in the editor shares the production matcher.
        open_editor(page, "Tester")
        page.fill("#tester-hostname", SUB_DOMAIN)
        page.click("#run-tester")
        page.wait_for_selector("#tester-result .tester-box", timeout=10000)
        tester = page.evaluate(
            """() => {
                const box = document.querySelector('#tester-result .tester-box');
                const font = document.querySelector('#tester-result .tester-font');
                return {
                    matched: box.dataset.matched,
                    disabled: box.dataset.disabled,
                    text: box.textContent.replace(/\\s+/g, ' ').trim(),
                    font: font ? font.textContent.trim() : '',
                    fontValue: font ? font.dataset.font : '',
                };
            }"""
        )

        # The service worker must resolve exactly the same thing.
        production = sw_evaluate(
            sw,
            """(payload) => {
                const profile = profiles[payload.id];
                const resolution = resolveRuleForHostname(profile, payload.hostname);
                return {
                    matched: resolution.matched,
                    disabled: resolution.disabled,
                    font: resolution.matched ? resolution.font : profile.defaultFont,
                    reason: resolution.reason,
                };
            }""",
            {"id": card["id"], "hostname": SUB_DOMAIN},
        )

        ok = bool(
            tester["matched"] == "true"
            and tester["fontValue"] == "Courier New"
            and production["matched"] is True
            and production["font"] == "Courier New"
            and tester["fontValue"] == production["font"]
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"tester result: {json.dumps(tester, ensure_ascii=False)}",
                f"production result: {json.dumps(production, ensure_ascii=False)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_rule_overlap_warning(ctx, sw, diag, results) -> None:
    name = "Profile management — overlapping rules are reported before saving"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Overlaps"):
            page.click("#add-profile")
        card = wait_for_card(page, "Overlaps")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        open_editor(page, "Overlaps")
        add_rule(page, f"*.{TEST_DOMAIN}", "Georgia")
        add_rule(page, SUB_DOMAIN, "Courier New")
        page.wait_for_selector("#rules-conflicts:not([hidden])", timeout=10000)
        conflict_text = page.inner_text("#rules-conflicts")
        summary = page.inner_text("#rules-summary")

        ok = bool(
            "Overlapping rules" in conflict_text
            and SUB_DOMAIN in conflict_text
            and "2 rules" in summary
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"conflict box: {conflict_text.strip()!r}",
                f"rules summary: {summary.strip()!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_popup_switches_profile(ctx, sw, diag, results) -> None:
    name = "Popup — the active profile can be switched"
    diag.mark(name)
    popup = None
    try:
        profile = create_profile_via_sw(sw, "Popup profile", defaultFont="Georgia")
        popup = ctx.new_page()
        popup.goto(popup_url(sw), wait_until="load")
        popup.wait_for_selector("#profile-list .profile-item", timeout=15000)

        popup_active_profile(popup, profile["id"])
        activated = wait_until(lambda: live_active_id(sw) == profile["id"], timeout=15000)
        popup_name = popup.inner_text("#active-profile-name")
        active_badge = popup.evaluate(
            """(id) => {
                const item = document.querySelector('#profile-list .profile-item[data-profile-id="' + id + '"]');
                return item ? item.dataset.active : null;
            }""",
            profile["id"],
        )

        ok = bool(activated and popup_name.strip() == "Popup profile" and active_badge == "true")
        profile_ok(
            results, diag, name, ok,
            [
                f"popup active name: {popup_name.strip()!r}",
                f"popup item active flag: {active_badge!r}",
                f"service worker active id: {live_active_id(sw)!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if popup:
            popup.close()


def test_popup_current_site_rule(ctx, sw, diag, results) -> None:
    name = "Popup — the current website can be given its own font"
    diag.mark(name)
    popup = None
    fixture = None
    try:
        profile = create_profile_via_sw(sw, "Popup rules")

        fixture = ctx.new_page()
        reset_to_default_profile(sw)
        fixture.goto(f"{MAIN_ORIGIN}/index.html", wait_until="load")
        wait_for_font(fixture.main_frame, sw=sw)

        popup = open_popup_for(ctx, sw, fixture)
        popup_active_profile(popup, profile["id"])
        wait_until(lambda: live_active_id(sw) == profile["id"], timeout=15000)

        popup.reload()
        popup.wait_for_selector("#profile-list .profile-item", timeout=15000)
        hostname = wait_until(
            lambda: (popup.inner_text("#current-hostname") or "").strip() or None,
            timeout=10000,
        )
        actions_visible = popup.evaluate(
            "() => !document.getElementById('site-actions').hidden"
        )

        popup.select_option("#site-font-select", "Courier New")
        popup.click("#set-site-font")
        feedback = wait_until(
            lambda: (popup.inner_text("#site-feedback") or "").strip() or None,
            timeout=10000,
        )

        live = live_profiles(sw)
        rules = live.get(profile["id"], {}).get("rules", [])
        applied = wait_for_font_name(fixture.main_frame, "Courier New", timeout=20)

        ok = bool(
            hostname == "localhost"
            and actions_visible
            and rules
            and rules[0]["hostname"] == "localhost"
            and rules[0]["font"] == "Courier New"
            and applied
            and "Courier New" in (feedback or "")
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"popup hostname: {hostname!r}",
                f"site actions visible: {actions_visible}",
                f"popup feedback: {feedback!r}",
                f"stored rules: {json.dumps(rules)}",
                f"rendered font-family: {applied!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        for handle in (popup, fixture):
            if handle:
                handle.close()


def test_popup_disable_and_remove_site_rule(ctx, sw, diag, results) -> None:
    name = "Popup — font styling can be disabled and the exception removed"
    diag.mark(name)
    popup = None
    fixture = None
    try:
        profile = create_profile_via_sw(sw, "Disable site")

        fixture = ctx.new_page()
        reset_to_default_profile(sw)
        fixture.goto(f"{MAIN_ORIGIN}/index.html", wait_until="load")
        wait_for_font(fixture.main_frame, sw=sw)

        popup = open_popup_for(ctx, sw, fixture)
        popup_active_profile(popup, profile["id"])
        wait_until(lambda: live_active_id(sw) == profile["id"], timeout=15000)

        popup.reload()
        popup.wait_for_selector("#profile-list .profile-item", timeout=15000)
        wait_until(
            lambda: (popup.inner_text("#current-hostname") or "").strip() == "localhost",
            timeout=10000,
        )

        # Disable the font for the current site.
        popup.click("#disable-site-font")
        wait_until(
            lambda: any(
                rule.get("action") == "disable"
                for rule in live_profiles(sw).get(profile["id"], {}).get("rules", [])
            ),
            timeout=15000,
        )
        live = live_profiles(sw)
        disable_rules = live.get(profile["id"], {}).get("rules", [])
        removed_font = font_without(fixture.main_frame, "vazirmatn", timeout=20)

        # Remove the exception again.
        popup.reload()
        popup.wait_for_selector("#profile-list .profile-item", timeout=15000)
        wait_until(
            lambda: (popup.inner_text("#current-hostname") or "").strip() == "localhost",
            timeout=10000,
        )
        popup.click("#remove-site-exception")
        wait_until(
            lambda: live_profiles(sw).get(profile["id"], {}).get("rules", []) == [],
            timeout=15000,
        )
        live = live_profiles(sw)
        final_rules = live.get(profile["id"], {}).get("rules", [])

        ok = bool(
            disable_rules
            and disable_rules[0]["action"] == "disable"
            and disable_rules[0]["font"] == ""
            and removed_font
            and final_rules == []
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"rules after disabling: {json.dumps(disable_rules)}",
                f"rendered font after disabling: {removed_font!r}",
                f"rules after removing the exception: {json.dumps(final_rules)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        for handle in (popup, fixture):
            if handle:
                handle.close()


def test_popup_internal_page_is_not_modifiable(ctx, sw, diag, results) -> None:
    name = "Popup — a page that cannot be modified is reported clearly"
    diag.mark(name)
    popup = None
    try:
        # The popup page itself is an extension page: it cannot be styled, and
        # the popup has to say so instead of pretending it worked.
        popup = ctx.new_page()
        popup.goto(popup_url(sw), wait_until="load")
        popup.wait_for_selector("#profile-list .profile-item", timeout=15000)

        state = popup.evaluate(
            """() => ({
                noteHidden: document.getElementById('site-note').hidden,
                note: document.getElementById('site-note').textContent.trim(),
                actionsHidden: document.getElementById('site-actions').hidden,
                pickerHidden: document.getElementById('site-font-picker').hidden,
            })"""
        )
        ok = bool(
            state["noteHidden"] is False
            and state["actionsHidden"] is True
            and state["pickerHidden"] is True
            and "cannot be modified" in state["note"].lower()
        )
        profile_ok(
            results, diag, name, ok,
            [f"popup site state: {json.dumps(state, ensure_ascii=False)}"],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if popup:
            popup.close()


def test_import_profile(ctx, sw, diag, results) -> None:
    name = "Backup — a profile can be imported from a file"
    diag.mark(name)
    page = None
    workdir = tempfile.mkdtemp(prefix="font-changer-import-")
    try:
        page = open_options(ctx, sw)
        payload = {
            "format": "font-changer-profiles",
            "kind": "profiles",
            "version": 3,
            "schemaVersion": 3,
            "profiles": {
                "imported-profile": {
                    "id": "imported-profile",
                    "name": "Imported profile",
                    "description": "came from a file",
                    "defaultFont": "Georgia",
                    "rules": [
                        {
                            "id": "imported-rule",
                            "hostname": "imported.example",
                            "font": "Arial",
                            "action": "font",
                            "enabled": True,
                            "description": "",
                            "createdAt": 1,
                            "updatedAt": 1,
                        }
                    ],
                    "icon": "📥",
                    "color": "#8b5cf6",
                    "favorite": False,
                    "builtin": False,
                    "createdAt": 1,
                    "updatedAt": 1,
                    "template": None,
                    "schemaVersion": 3,
                }
            },
        }
        path = Path(workdir) / "profile.json"
        path.write_text(json.dumps(payload), encoding="utf-8")

        import_file(page, path)
        page.wait_for_selector("#import-dialog[open]", timeout=15000)
        summary = page.inner_text("#import-summary")
        preview_rows = page.eval_on_selector_all(
            "#import-conflicts tbody tr",
            """rows => rows.map(row => ({
                id: row.dataset.importId,
                text: row.textContent.replace(/\\s+/g, ' ').trim(),
            }))""",
        )
        page.click("#import-apply")
        card = wait_for_card(page, "Imported profile", timeout=15000)

        live = live_profiles(sw)
        stored_map = stored_profiles(sw)
        imported = live.get("imported-profile")

        ok = bool(
            card
            and imported
            and imported["defaultFont"] == "Georgia"
            and len(imported["rules"]) == 1
            and imported["rules"][0]["hostname"] == "imported.example"
            and "imported-profile" in stored_map
            and preview_rows
            and preview_rows[0]["id"] == "imported-profile"
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"preview summary: {summary.strip()!r}",
                f"preview rows: {json.dumps(preview_rows, ensure_ascii=False)}",
                f"imported profile: {json.dumps(imported, ensure_ascii=False) if imported else None}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        shutil.rmtree(workdir, ignore_errors=True)


def test_import_conflict_resolution(ctx, sw, diag, results) -> None:
    name = "Backup — an import conflict can be resolved by renaming"
    diag.mark(name)
    page = None
    workdir = tempfile.mkdtemp(prefix="font-changer-import-")
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Existing"):
            page.click("#add-profile")
        existing = wait_for_card(page, "Existing")
        if not existing:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        payload = {
            "format": "font-changer-profiles",
            "kind": "profiles",
            "version": 3,
            "profiles": {
                "conflicting-id": {
                    "id": "conflicting-id",
                    "name": "Existing",
                    "description": "",
                    "defaultFont": "Georgia",
                    "rules": [],
                    "icon": "🎨",
                    "color": "#3b82f6",
                    "favorite": False,
                    "builtin": False,
                    "createdAt": 1,
                    "updatedAt": 1,
                    "template": None,
                    "schemaVersion": 3,
                }
            },
        }
        path = Path(workdir) / "conflict.json"
        path.write_text(json.dumps(payload), encoding="utf-8")

        import_file(page, path)
        page.wait_for_selector("#import-dialog[open]", timeout=15000)
        status = page.eval_on_selector(
            "#import-conflicts tbody tr td:nth-child(2)", "el => el.textContent.trim()"
        )
        set_import_resolution(page, "rename")
        page.click("#import-apply")

        # Wait for the import to complete - the dialog closes and a toast appears
        page.wait_for_selector("#import-dialog[open]", state="hidden", timeout=15000)
        # Also wait for the renamed profile card to appear in the UI
        wait_for_card(page, "Existing (2)", timeout=15000)

        live = live_profiles(sw)
        renamed = [p for p in live.values() if p["name"].startswith("Existing")]
        names = sorted(p["name"] for p in live.values())
        originals = [p for p in live.values() if p["id"] == existing["id"]]

        ok = bool(
            "name" in status.lower()
            and len(renamed) == 2
            and len(originals) == 1
            and originals[0]["name"] == "Existing"
            and "conflicting-id" not in live
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"preview status: {status!r}",
                f"profile names now: {names}",
                f"renamed profiles: {[p['name'] for p in renamed]}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        shutil.rmtree(workdir, ignore_errors=True)


def test_import_rejects_malformed_file(ctx, sw, diag, results) -> None:
    name = "Backup — a malformed import is rejected and changes nothing"
    diag.mark(name)
    page = None
    workdir = tempfile.mkdtemp(prefix="font-changer-import-")
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Untouched"):
            page.click("#add-profile")
        existing = wait_for_card(page, "Untouched")
        before = live_profiles(sw)

        path = Path(workdir) / "broken.json"
        path.write_text(
            '{"format": "font-changer-profiles", "profiles": {"p": {"name": "X", "defaultFont": 5}}}',
            encoding="utf-8",
        )
        import_file(page, path)
        error = wait_until(
            lambda: (page.inner_text("#import-error") or "").strip() or None,
            timeout=10000,
        )
        dialog_open = page.evaluate("() => document.getElementById('import-dialog').open")

        after = live_profiles(sw)
        ok = bool(
            existing
            and error
            and dialog_open is False
            and sorted(after) == sorted(before)
            and after.get(existing["id"], {}).get("name") == "Untouched"
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"import error: {error!r}",
                f"preview dialog opened: {dialog_open}",
                f"profiles before: {sorted(before)}",
                f"profiles after: {sorted(after)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        shutil.rmtree(workdir, ignore_errors=True)


def test_import_rejects_oversized_file(ctx, sw, diag, results) -> None:
    name = "Backup — an oversized import is rejected and changes nothing"
    diag.mark(name)
    page = None
    workdir = tempfile.mkdtemp(prefix="font-changer-import-")
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Safe"):
            page.click("#add-profile")
        existing = wait_for_card(page, "Safe")
        before = live_profiles(sw)

        payload = {
            "format": "font-changer-profiles",
            "kind": "profiles",
            "version": 3,
            "profiles": {
                "huge": {
                    "id": "huge",
                    "name": "Huge",
                    "description": "x" * 120000,
                    "defaultFont": "Georgia",
                    "rules": [],
                    "icon": "🎨",
                    "color": "#3b82f6",
                    "favorite": False,
                    "builtin": False,
                    "createdAt": 1,
                    "updatedAt": 1,
                    "template": None,
                    "schemaVersion": 3,
                }
            },
        }
        path = Path(workdir) / "huge.json"
        path.write_text(json.dumps(payload), encoding="utf-8")

        import_file(page, path)
        error = wait_until(
            lambda: (page.inner_text("#import-error") or "").strip() or None,
            timeout=15000,
        )
        after = live_profiles(sw)
        ok = bool(
            existing
            and error
            and "too large" in error.lower()
            and sorted(after) == sorted(before)
            and "huge" not in after
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"file size: {path.stat().st_size} bytes",
                f"import error: {error!r}",
                f"profiles before: {sorted(before)}",
                f"profiles after: {sorted(after)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        shutil.rmtree(workdir, ignore_errors=True)


def test_export_and_reimport(ctx, sw, diag, results) -> None:
    name = "Backup — an export can be imported again"
    diag.mark(name)
    page = None
    workdir = tempfile.mkdtemp(prefix="font-changer-export-")
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Portable"):
            page.click("#add-profile")
        card = wait_for_card(page, "Portable")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        page.click("#tab-btn-backup")
        with page.expect_download(timeout=20000) as download_info:
            page.click("#export-all")
        download = download_info.value
        exported_path = Path(workdir) / "export.json"
        download.save_as(str(exported_path))
        payload = json.loads(exported_path.read_text(encoding="utf-8"))
        exported = payload.get("profiles", {})

        # Delete the profile and import the file again.
        open_editor(page, "Portable")
        page.click("#delete-profile")
        page.wait_for_selector("#confirm-dialog[open]", timeout=10000)
        page.click("#confirm-accept")
        wait_until(lambda: card_named(page, "Portable") is None, timeout=15000)

        import_file(page, exported_path)
        page.wait_for_selector("#import-dialog[open]", timeout=15000)
        page.click("#import-apply")
        restored = wait_for_card(page, "Portable", timeout=15000)
        live = live_profiles(sw)
        restored_profile = live.get(card["id"])

        ok = bool(
            card["id"] in exported
            and exported[card["id"]]["name"] == "Portable"
            and payload.get("format") == "font-changer-profiles"
            and restored
            and restored_profile
            and restored_profile["id"] == card["id"]
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"exported file: {exported_path.name} ({exported_path.stat().st_size} bytes)",
                f"exported profile ids: {sorted(exported)}",
                f"restored profile: {json.dumps(restored_profile, ensure_ascii=False) if restored_profile else None}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        shutil.rmtree(workdir, ignore_errors=True)


def test_restore_full_backup(ctx, sw, diag, results) -> None:
    name = "Backup — a full backup restores profiles and settings"
    diag.mark(name)
    page = None
    workdir = tempfile.mkdtemp(prefix="font-changer-backup-")
    try:
        page = open_options(ctx, sw)
        with dialog_answers(page, "Backed up"):
            page.click("#add-profile")
        card = wait_for_card(page, "Backed up")
        if not card:
            profile_ok(results, diag, name, False, ["the profile never appeared"])
            return

        page.click("#tab-btn-backup")
        with page.expect_download(timeout=20000) as download_info:
            page.click("#export-backup")
        download = download_info.value
        backup_path = Path(workdir) / "backup.json"
        download.save_as(str(backup_path))
        payload = json.loads(backup_path.read_text(encoding="utf-8"))

        # Change the profile and the settings, then restore the backup.
        open_editor(page, "Backed up")
        page.fill("#profile-name", "Changed after the backup")
        save_editor(page)
        page.click("#tab-btn-settings")
        page.uncheck("#auto-load-fonts")
        wait_until(
            lambda: (stored_value(sw, SETTINGS_KEY) or {}).get("autoLoadFonts") is False,
            timeout=10000,
        )

        import_file(page, backup_path)
        page.wait_for_selector("#import-dialog[open]", timeout=15000)
        selects = page.locator("#import-conflicts .import-resolution")
        for index in range(selects.count()):
            selects.nth(index).select_option("replace")
        page.click("#import-apply")
        restored = wait_for_card(page, "Backed up", timeout=15000)

        live = live_profiles(sw)
        settings = stored_value(sw, SETTINGS_KEY) or {}
        ok = bool(
            restored
            and payload.get("kind") == "backup"
            and "settings" in payload
            and "fontLibrary" in payload
            and live.get(card["id"], {}).get("name") == "Backed up"
            and settings.get("autoLoadFonts") is True
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"backup keys: {sorted(payload)}",
                f"restored card: {restored['name'] if restored else None!r}",
                f"settings after restore: {json.dumps(settings)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()
        shutil.rmtree(workdir, ignore_errors=True)


def test_font_library_and_template(ctx, sw, diag, results) -> None:
    name = "Profile management — templates and the custom font library work"
    diag.mark(name)
    page = None
    try:
        page = open_options(ctx, sw)

        # A template creates an independent custom profile.
        page.click("#add-from-template")
        page.wait_for_selector("#template-dialog[open]", timeout=10000)
        templates = page.eval_on_selector_all(
            "#template-list .template-card",
            "cards => cards.map(card => card.dataset.templateId)",
        )
        page.click(
            '#template-list .template-card[data-template-id="coding"] button[data-action="create-from-template"]'
        )
        card = wait_for_card(page, "Coding", timeout=15000)
        live = live_profiles(sw)
        template_profile = live.get(card["id"]) if card else None

        # A custom font can be added and used as the profile's default font.
        page.click("#tab-btn-fonts")
        page.fill("#new-font-name", "Iosevka")
        page.click('#font-add-form button[type="submit"]')
        page.wait_for_function(
            """() => Array.from(document.querySelectorAll('#font-library-list .font-entry-name'))
                   .some(n => n.textContent.trim() === 'Iosevka')""",
            timeout=10000,
        )
        library_names = page.eval_on_selector_all(
            "#font-library-list .font-entry-name",
            "nodes => nodes.map(n => n.textContent.trim())",
        )
        builtin_labels = page.eval_on_selector_all(
            "#builtin-font-list .badge-source",
            "nodes => nodes.map(n => n.textContent.trim())",
        )
        web_fonts = [label for label in builtin_labels if "web font" in label]
        system_fonts = [label for label in builtin_labels if "must be installed" in label]

        page.click("#tab-btn-profiles")
        open_editor(page, "Coding")
        page.fill("#profile-default-font", "Iosevka")
        save_editor(page)
        live = live_profiles(sw)
        final = live.get(card["id"]) if card else None

        ok = bool(
            "coding" in templates
            and template_profile
            and template_profile["template"] == "coding"
            and template_profile["builtin"] is False
            and template_profile["defaultFont"] == "JetBrains Mono"
            and "Iosevka" in library_names
            and web_fonts
            and system_fonts
            and final
            and final["defaultFont"] == "Iosevka"
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"templates: {templates}",
                f"template profile: {json.dumps(template_profile, ensure_ascii=False) if template_profile else None}",
                f"font library: {library_names}",
                f"web font labels: {web_fonts}",
                f"system font labels: {len(system_fonts)}",
                f"final default font: {final['defaultFont'] if final else None!r}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_profiles_persist_after_browser_restart(ctx, sw, diag, results, restart_browser) -> None:
    """The profiles must still be there — with the same ids — after a restart.

    The extension cannot reload itself in this environment: in headless
    Chromium an extension that was installed with ``--load-extension`` is not
    re-registered when it calls ``chrome.runtime.reload()``, so the whole
    extension disappears (``ERR_BLOCKED_BY_CLIENT`` for every extension page
    and no service worker at all). Restarting the browser with the very same
    profile directory is the closest safe alternative and it is a *stronger*
    check, because it also exercises the service worker's start-up path and
    the migration of the stored configuration.
    """
    name = "Profile management — profiles survive a browser restart"
    diag.mark(name)
    page = None
    try:
        profile = create_profile_via_sw(sw, "Persistent", defaultFont="Georgia")
        profile_id = profile["id"]

        new_ctx, new_sw = restart_browser()
        if new_sw is None:
            profile_ok(results, diag, name, False, ["the service worker never came back"])
            return
        ensure_sw_error_forwarder(new_ctx, new_sw)

        # The service worker appears before its module-level initialization
        # IIFE (background.js:2076) has finished loading profiles from
        # chrome.storage.sync. Wait until the profile created before the
        # restart is visible in live state so we do not read a
        # still-initializing (built-ins-only) profile map.
        init_ready = wait_until(
            lambda: profile_id in live_profiles(new_sw), timeout=15.0
        )

        live = live_profiles(new_sw)
        stored_map = stored_profiles(new_sw)

        page = open_options(new_ctx, new_sw)
        card_after = wait_for_card(page, "Persistent", timeout=15000)

        ok = bool(
            card_after
            and card_after["id"] == profile_id
            and profile_id in live
            and profile_id in stored_map
        )
        profile_ok(
            results, diag, name, ok,
            [
                f"profile id before the restart: {profile_id!r}",
                f"profile id after the restart: {card_after['id'] if card_after else None!r}",
                f"live profiles: {sorted(live)}",
                f"stored profiles: {sorted(stored_map)}",
                f"initialization ready: {init_ready}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        if page:
            page.close()


def test_storage_change_updates_both_surfaces(ctx, sw, diag, results) -> None:
    name = "Sync — a storage change updates the Options page and the popup"
    diag.mark(name)
    page = None
    popup = None
    try:
        page = open_options(ctx, sw)
        popup = ctx.new_page()
        popup.goto(popup_url(sw), wait_until="load")
        popup.wait_for_selector("#profile-list .profile-item", timeout=15000)

        # Simulate a synchronised change from another device: the same
        # chunked layout the extension itself writes.
        sw_evaluate(
            sw,
            """() => chrome.storage.sync.get(null).then(stored => {
                const merged = mergeProfileChunks(stored);
                merged['synced-profile'] = {
                    id: 'synced-profile',
                    name: 'Synced profile',
                    description: 'arrived through sync',
                    defaultFont: 'Georgia',
                    rules: [],
                    icon: '☁️',
                    color: '#06b6d4',
                    favorite: false,
                    builtin: false,
                    createdAt: 1,
                    updatedAt: 1,
                    template: null,
                    schemaVersion: 3,
                };
                const chunks = chunkProfileMap(merged);
                const updates = {};
                for (const chunk of chunks) updates[chunk.key] = chunk.value;
                return chrome.storage.sync.set(updates).then(() => {
                    const stale = Object.keys(stored).filter(key =>
                        key.startsWith('fontChangerProfiles:') &&
                        !chunks.some(chunk => chunk.key === key));
                    return stale.length ? chrome.storage.sync.remove(stale) : true;
                });
            })"""
        )

        card = wait_for_card(page, "Synced profile", timeout=15000)
        popup_item = wait_until(
            lambda: popup.evaluate(
                """() => {
                    const item = document.querySelector('#profile-list .profile-item[data-profile-id="synced-profile"]');
                    return item ? item.textContent.trim() : null;
                }"""
            ),
            timeout=15000,
        )
        live = live_profiles(sw)

        ok = bool(card and popup_item and "Synced profile" in popup_item and "synced-profile" in live)
        profile_ok(
            results, diag, name, ok,
            [
                f"options card: {card['text'] if card else None!r}",
                f"popup entry: {popup_item!r}",
                f"service worker profiles: {sorted(live)}",
            ],
        )
    except PlaywrightError as exc:
        finish(results, diag, name, FAIL, f"Playwright error: {exc}")
    finally:
        for handle in (page, popup):
            if handle:
                handle.close()


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--headed", action="store_true", help="run with a visible browser")
    parser.add_argument("--keep-profile", action="store_true", help="keep the temp profile")
    parser.add_argument("--time", action="store_true", help="print the time taken for each test")
    parser.add_argument("--json", help="write a JSON report to this path")
    parser.add_argument("--extension-path", help="path to the unpacked extension to test (default: project root)")
    return parser.parse_args()


def resolve_extension_path(arg: str | None) -> tuple[str, str]:
    """Resolve and validate the extension path.

    Returns (absolute_path, description) where description is a generic label
    for output (never discloses the actual path or username).

    Raises SystemExit with a generic error message if validation fails.
    """
    if arg is None:
        return str(PROJECT_ROOT), "project root"

    # Expand ~ and resolve to absolute path
    path = Path(arg).expanduser().resolve()

    # Validate before launching anything
    if not path.exists():
        sys.exit("ERROR: extension directory does not exist")
    if not path.is_dir():
        sys.exit("ERROR: extension path is not a directory")
    manifest = path / "manifest.json"
    if not manifest.is_file():
        sys.exit("ERROR: extension directory does not contain manifest.json")

    return str(path), "custom extension directory"


def build_launch_args(extension_path: str) -> list[str]:
    """Build the Chrome launch arguments for the given extension path."""
    return [
        f"--disable-extensions-except={extension_path}",
        f"--load-extension={extension_path}",
        "--disable-dev-shm-usage",
        # Give the rule tests real, distinct hostnames without touching the
        # machine's /etc/hosts.
        "--host-resolver-rules=MAP example.test 127.0.0.1, MAP *.example.test 127.0.0.1",
    ]


def launch_browser(playwright, profile_dir: str, xdg_dir: str, headed: bool, extension_path: str):
    """Start Chromium with the unpacked extension and a throw-away profile.

    The profile directory is what makes the run repeatable *and* what lets the
    persistence test start a second browser with the very same stored state.
    """
    return playwright.chromium.launch_persistent_context(
        profile_dir,
        channel="chromium",
        headless=not headed,
        args=build_launch_args(extension_path),
        env={**os.environ, "XDG_CONFIG_HOME": xdg_dir},
    )


def main() -> int:
    args = parse_args()
    extension_path, extension_desc = resolve_extension_path(args.extension_path)

    results = Results(show_timing=args.time)
    diag = Diagnostics()
    server = FixtureServer()

    profile_dir = tempfile.mkdtemp(prefix="font-changer-e2e-")
    xdg_dir = tempfile.mkdtemp(prefix="font-changer-e2e-config-")

    print("=" * 72)
    print("Font Changer — real-browser end-to-end tests")
    print("=" * 72)
    print(f"Playwright version : {PLAYWRIGHT_VERSION}")
    print("Project root       : <resolved from script location>")
    print(f"Extension path     : {extension_desc}")

    if verbose_errors_enabled():
        print("VERBOSE DIAGNOSTICS ENABLED (FONT_CHANGER_E2E_DEBUG_ERRORS=1)")
        print("Console-error details will be included in the diagnostics dump.")
        print("This output may contain sensitive page/application information:")
        print("do not publish it or attach it to public issues.")

    browser_version = "unknown"
    try:
        print("\n[1/5] starting fixture server ...")
        if not server.start():
            print("  fixture server failed to start")
            print(server.output)
            return 2
        print(f"  main origin   : {MAIN_ORIGIN}")
        print(f"  cross origin  : {CROSS_ORIGIN}")

        with sync_playwright() as p:
            print("\n[2/5] launching Chromium with the unpacked extension ...")
            context = launch_browser(p, profile_dir, xdg_dir, headed=args.headed, extension_path=extension_path)
            try:
                browser_version = context.browser.version if context.browser else "unknown"
                print(f"  browser version: {browser_version}")

                diag.attach(context)

                sw = get_service_worker(context)
                if sw is None:
                    print("  ERROR: extension service worker never started")
                    return 2
                extension_id = sw.url.split("/")[2]
                diag.set_extension_id(extension_id)
                print(f"  extension id   : {extension_id}")

                # Playwright cannot deliver *uncaught* service-worker
                # exceptions, so the harness installs a forwarder inside the
                # worker that re-reports them as console errors. It is
                # re-installed before every test because an MV3 worker restart
                # would drop it.
                forwarder_ok = ensure_sw_error_forwarder(context, sw)
                print(f"  sw error forwarder: {'installed' if forwarder_ok else 'UNAVAILABLE'}")

                print("\n[3/5] configuring the extension ...")
                diag.mark("Extension configuration")
                sw_evaluate(
                    sw,
                    f"() => chrome.storage.sync.set({{"
                    f"  '{ACTIVE_PROFILE_KEY}': 'default',"
                    f"  '{SETTINGS_KEY}': {{ autoLoadFonts: true, applyToIframes: true }}"
                    f"}}).then(() => true)",
                )
                stored = sw_evaluate(
                    sw,
                    f"() => chrome.storage.sync.get("
                    f"['{ACTIVE_PROFILE_KEY}','{SETTINGS_KEY}']).then(d => d)",
                )
                live = get_sw_settings(sw)
                print(f"  storage.sync   : {json.dumps(stored)}")
                print(f"  background live: {json.dumps(live)}")

                live_settings = (
                    live.get("applyToIframes") is True
                    and live.get("autoLoadFonts") is True
                )
                stored_settings = (
                    stored.get(SETTINGS_KEY, {}).get("applyToIframes") is True
                    and stored.get(SETTINGS_KEY, {}).get("autoLoadFonts") is True
                )
                if not (live_settings and stored_settings):
                    print("  ERROR: extension settings did not take effect")
                    finish(
                        results, diag, "Extension configuration", FAIL,
                        f"stored={json.dumps(stored)} live={json.dumps(live)}",
                    )
                else:
                    finish(
                        results, diag, "Extension configuration", PASS,
                        f"activeProfile={stored.get(ACTIVE_PROFILE_KEY)!r} "
                        f"settings={json.dumps(stored.get(SETTINGS_KEY))} "
                        f"live={json.dumps(live)}",
                    )

                print("\n[4/5] running browser tests ...")
                for test in (
                    test_dynamic_same_origin_iframe,
                    test_dynamic_cross_origin_iframe,
                    test_nested_iframe,
                    test_about_blank_iframe,
                    test_frame_navigation,
                    test_iframe_removal,
                    test_initial_iframes,
                    test_handle_frame_committed_direct,
                    test_shadow_existing_roots,
                    test_shadow_dynamic_attachment,
                    test_shadow_existing_connected_hosts,
                    test_shadow_early_and_late_notifications,
                    test_shadow_handshake_synchronization,
                    test_shadow_nested_roots,
                    test_shadow_csp_compatibility,
                    test_shadow_closed_root_is_safe,
                    test_profile_create,
                    test_profile_rename,
                    test_profile_duplicate_is_independent,
                    test_profile_edit_settings,
                    test_profile_delete,
                    test_builtin_profiles_are_protected,
                    test_profile_favorite_toggle,
                    test_profile_search_filter_sort,
                    test_activate_profile_applies_to_page,
                    test_switch_updates_other_tabs,
                    test_rule_add_and_delete,
                    test_rule_wildcard_and_precedence,
                    test_rule_disable_and_reenable,
                    test_rule_tester_matches_production,
                    test_rule_overlap_warning,
                    test_popup_switches_profile,
                    test_popup_current_site_rule,
                    test_popup_disable_and_remove_site_rule,
                    test_popup_internal_page_is_not_modifiable,
                    test_import_profile,
                    test_import_conflict_resolution,
                    test_import_rejects_malformed_file,
                    test_import_rejects_oversized_file,
                    test_export_and_reimport,
                    test_restore_full_backup,
                    test_font_library_and_template,
                    test_storage_change_updates_both_surfaces,
                ):
                    # Re-install the forwarder: the MV3 worker may have been
                    # recycled since the previous test.
                    ensure_sw_error_forwarder(context, sw)
                    results.start_test()
                    test(context, sw, diag, results)

                # ----------------------------------------------------------------
                # Persistence across a browser restart.
                #
                # This runs last because it replaces the whole browser: the
                # extension pages and the service worker of the old context are
                # gone afterwards.
                # ----------------------------------------------------------------
                print("\n[5/5] restarting the browser to verify persistence ...")

                def restart_browser():
                    nonlocal context, sw
                    try:
                        context.close()
                    except Exception:
                        pass
                    context = launch_browser(p, profile_dir, xdg_dir, headed=args.headed, extension_path=extension_path)
                    diag.attach(context)
                    sw = get_service_worker(context)
                    if sw is not None:
                        diag.set_extension_id(extension_id_of(sw))
                    return context, sw

                test_profiles_persist_after_browser_restart(
                    context, sw, diag, results, restart_browser
                )

                # Let any trailing asynchronous service-worker error arrive
                # before the suite-wide critical check runs.
                if context.pages:
                    pump(context.pages[-1])
                time.sleep(0.5)

                # ----------------------------------------------------------------
                # Final suite-wide critical-error check.
                #
                # A critical extension error that happened *after* its test was
                # already judged — or outside any test window entirely — would
                # otherwise slip through the per-test check.
                # ----------------------------------------------------------------
                all_critical = diag.critical_all()
                unaccounted = unaccounted_critical_errors(
                    all_critical,
                    [(e["name"], e["status"]) for e in results.entries],
                )
                if all_critical:
                    print("\nCRITICAL extension errors captured during the run:")
                    for match in all_critical:
                        print(f"  [{match.rule}] {format_event(match.event)}")
                        if match.origin == ORIGIN_UNKNOWN:
                            print("    (origin could not be confirmed)")
                else:
                    print("\nCRITICAL extension errors captured during the run: (none)")

                if unaccounted:
                    suite_status, suite_detail = apply_critical_errors(
                        FAIL,
                        unaccounted,
                        [
                            f"{len(unaccounted)} critical extension error(s) were not "
                            f"attributed to a failing test:",
                        ],
                    )
                    results.add(
                        "Critical extension errors (suite-wide)",
                        suite_status,
                        suite_detail,
                    )
                else:
                    results.add(
                        "Critical extension errors (suite-wide)",
                        PASS,
                        "no critical extension error was captured",
                    )

                # Final diagnostics dump
                print("\n--- diagnostics ---")
                verbose = verbose_errors_enabled()
                if verbose:
                    print(
                        "Verbose console-error diagnostics (FONT_CHANGER_E2E_DEBUG_ERRORS=1):"
                    )
                    print(
                        "This output may contain sensitive page/application information. "
                        "Do not publish it or attach it to public issues."
                    )
                print("All console errors/warnings:")
                console_errors = [
                    event
                    for event in diag.events
                    if event.kind == "console"
                    and event.severity in ("error", "warning")
                ]
                if not console_errors:
                    print("  (none)")
                for event in console_errors:
                    entry = event.to_dict()
                    if verbose:
                        print(
                            format_debug_event(event, diag.classifier).replace(
                                "\n", "\n  "
                            )
                        )
                    else:
                        print(
                            f"  [{entry['source']}/{entry['type']}] "
                            f"{entry['text']}"
                        )
                page_error_events = [
                    event
                    for event in diag.events
                    if event.kind == "exception" and event.scope == SCOPE_PAGE
                ]
                if page_error_events:
                    print("Page errors:")
                    for event in page_error_events:
                        if verbose:
                            print(
                                format_debug_event(
                                    event, diag.classifier
                                ).replace("\n", "\n  ")
                            )
                        else:
                            print(f"  {event.to_dict()['text']}")
                else:
                    print("Page errors: (none)")

                watched = [
                    f"[{event.source}/{event.severity}] "
                    f"Known watched error matched: {needle}"
                    for event in diag.events
                    for needle in WATCHED_ERRORS
                    if needle in event.text
                ]

                print("Watched errors (permission / finalFontFaceCSS):")
                if not watched:
                    print("  (none)")
                for hit in watched:
                    print(f"  {hit}")

                # Ordinary fixture-page errors are listed separately so they
                # are never confused with extension failures.
                page_side = [
                    e
                    for e in diag.events
                    if e.is_error_severity
                    and diag.classifier.origin_of(e) == ORIGIN_FIXTURE_PAGE
                ]
                print("Fixture-page errors (do not fail extension tests):")
                if not page_side:
                    print("  (none)")
                for event in page_side:
                    print(f"  {format_event(event)}")

                try:
                    final_registry = get_registry(sw)
                except Exception:
                    final_registry = {}
                print(f"Final registry ({len(final_registry)} entries):")
                for key, entry in sorted(
                    final_registry.items(), key=lambda kv: int(kv[0].split(":")[1])
                ):
                    print(
                        f"  {key} state={entry.get('txState')} "
                        f"hostname={entry.get('hostname')} url={entry.get('url')}"
                    )

            finally:
                context.close()
    finally:
        server.stop()
        print("\nfixture server output (tail):")
        for line in server.output.splitlines()[-10:]:
            print(f"  {line}")
        if not args.keep_profile:
            shutil.rmtree(profile_dir, ignore_errors=True)
            shutil.rmtree(xdg_dir, ignore_errors=True)
        else:
            print("kept temporary browser profile (location omitted)")

    print("\n" + "=" * 72)
    print(
        f"RESULT: {len(results.entries) - results.failed - results.blocked} passed, "
        f"{results.failed} failed, {results.blocked} blocked "
        f"(of {len(results.entries)})"
    )
    print("=" * 72)

    if args.json:
        Path(args.json).write_text(
            json.dumps(
                {
                    "playwrightVersion": PLAYWRIGHT_VERSION,
                    "browserVersion": browser_version,
                    "results": results.entries,
                    "console": diag.console,
                    "pageErrors": diag.page_errors,
                    "criticalErrors": [
                        {
                            "rule": match.rule,
                            "origin": match.origin,
                            "severity": match.event.severity,
                            "text": match.event.to_dict()["text"],
                            "url": match.event.to_dict()["url"],
                            "line": match.event.line_number,
                            "column": match.event.column_number,
                            "test": match.event.to_dict()["test"],
                        }
                        for match in diag.critical_all()
                    ],
                },
                indent=2,
            )
        )

    return 1 if results.failed else 0


if __name__ == "__main__":
    sys.exit(main())
