
#!/usr/bin/env python3
"""Regression tests for the E2E critical-error classifier and privacy handling.

Standard library only (unittest), so the diagnostic rules can be checked
without a browser or additional dependencies:

    .venv/bin/python -m unittest discover -s tests -v
    .venv/bin/python tests/test_e2e_diagnostics.py

The tests cover:

* Classification of critical extension errors and ordinary fixture errors.
* Test-window attribution and suite-wide error detection.
* Result determination when critical errors occur.
* Redaction of raw messages, URLs, paths, and stack traces from reports.
* Preservation of useful diagnostic metadata.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from e2e_diagnostics import (  # noqa: E402
    BLOCKED,
    FAIL,
    ORIGIN_EXTENSION,
    ORIGIN_FIXTURE_PAGE,
    ORIGIN_OTHER_EXTENSION,
    ORIGIN_UNKNOWN,
    PASS,
    SCOPE_PAGE,
    SCOPE_SERVICE_WORKER,
    CriticalErrorClassifier,
    CriticalErrorRule,
    ErrorCollector,
    apply_critical_errors,
    finish_test,
    format_critical_errors,
    format_event,
    unaccounted_critical_errors,
)

# Synthetic test identifiers only. These are not real user or machine values.
EXT_ID = "abcdefghijklmnopabcdefghijklmnop"
OTHER_EXT_ID = "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"

HOST_PERMISSION_TEXT = (
    "Cannot access contents of the page. Extension manifest must request "
    "permission to access the respective host."
)

SYNTHETIC_PRIVATE_MARKER = "SYNTHETIC_PRIVATE_DIAGNOSTIC_MARKER"


class FakeResults:
    """Minimal stand-in for the browser runner's Results class."""

    def __init__(self) -> None:
        self.entries: list = []

    def add(self, name: str, status: str, detail: str = "") -> None:
        self.entries.append({
            "name": name,
            "status": status,
            "detail": detail,
        })

    def status_of(self, name: str):
        for entry in self.entries:
            if entry["name"] == name:
                return entry["status"]
        return None

    def detail_of(self, name: str) -> str:
        for entry in self.entries:
            if entry["name"] == name:
                return entry["detail"]
        return ""

    def pairs(self):
        return [
            (entry["name"], entry["status"])
            for entry in self.entries
        ]


def make_collector(extension_id: str = EXT_ID) -> ErrorCollector:
    return ErrorCollector(
        CriticalErrorClassifier(extension_id=extension_id)
    )


def sw_error(
    text: str,
    extension_id: str = EXT_ID,
    line: int = 42,
):
    """Record an error as if it came from the extension service worker."""
    return {
        "severity": "error",
        "text": text,
        "kind": "console",
        "scope": SCOPE_SERVICE_WORKER,
        "source_url": (
            f"chrome-extension://{extension_id}/background.js"
        ),
        "line_number": line,
        "column_number": 7,
    }


# ---------------------------------------------------------------------------
# Critical classification
# ---------------------------------------------------------------------------


class HostPermissionDenialTests(unittest.TestCase):
    """A host-permission denial is a critical extension error."""

    def test_host_permission_denial_is_critical(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))

        critical = collector.critical_since_mark()

        self.assertEqual(len(critical), 1)
        self.assertEqual(critical[0].rule, "host_permission_denied")
        self.assertEqual(critical[0].origin, ORIGIN_EXTENSION)

    def test_short_host_permission_variant_is_critical(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            **sw_error("Cannot access contents of the page")
        )

        self.assertEqual(len(collector.critical_since_mark()), 1)

    def test_manifest_permission_phrase_is_critical(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            **sw_error(
                "Extension manifest must request permission to access the "
                "respective host."
            )
        )

        self.assertEqual(len(collector.critical_since_mark()), 1)


class FontFaceCleanupScopeTests(unittest.TestCase):
    """finalFontFaceCSS cleanup-scope regressions are critical."""

    def test_final_font_face_reference_error_is_critical(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            **sw_error(
                "ReferenceError: finalFontFaceCSS is not defined"
            )
        )

        critical = collector.critical_since_mark()

        self.assertEqual(len(critical), 1)
        self.assertEqual(
            critical[0].rule,
            "font_face_cleanup_scope",
        )

    def test_temporal_dead_zone_variation_is_critical(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            **sw_error(
                "Uncaught (in promise) ReferenceError: Cannot access "
                "'finalFontFaceCSS' before initialization"
            )
        )

        critical = collector.critical_since_mark()

        self.assertEqual(len(critical), 1)
        self.assertEqual(
            critical[0].rule,
            "font_face_cleanup_scope",
        )

    def test_temporal_dead_zone_variations_are_critical(self):
        variants = [
            'Cannot access "finalFontFaceCSS" before initialization',
            "Cannot access finalFontFaceCSS before initialization",
            (
                "ReferenceError: Cannot access 'finalFontFaceCSS' "
                "before initialization"
            ),
            "finalFontFaceCSS is not defined",
        ]

        for message in variants:
            with self.subTest(message=message):
                collector = make_collector()
                collector.mark("a test")
                collector.record(**sw_error(message))

                self.assertEqual(
                    len(collector.critical_since_mark()),
                    1,
                )

    def test_classification_survives_capitalisation_and_stack_formatting(self):
        variants = [
            "CANNOT ACCESS CONTENTS OF THE PAGE",
            "cannot access contents of the page.",
            "referenceerror: finalfontfacecss is not defined",
            (
                "ReferenceError: finalFontFaceCSS is not defined\n"
                "    at injectFontStyles "
                "(chrome-extension://example/background.js:42:7)"
            ),
            (
                "Uncaught ReferenceError: finalFontFaceCSS is not defined\n"
                "    at cleanup (background.js:10:3)"
            ),
        ]

        for message in variants:
            with self.subTest(message=message):
                collector = make_collector()
                collector.mark("a test")
                collector.record(**sw_error(message))

                self.assertEqual(
                    len(collector.critical_since_mark()),
                    1,
                )


# ---------------------------------------------------------------------------
# Origin classification
# ---------------------------------------------------------------------------


class WebpageErrorTests(unittest.TestCase):
    """Ordinary fixture-page errors are not extension errors."""

    def test_ordinary_fixture_page_error_is_not_an_extension_error(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text="Uncaught TypeError: createIframe is not a function",
            kind="console",
            scope=SCOPE_PAGE,
            source_url="http://localhost:8080/iframe-dynamic.html",
        )

        event = collector.events[-1]

        self.assertEqual(collector.critical_since_mark(), [])
        self.assertFalse(
            collector.classifier.is_extension_error(event)
        )
        self.assertEqual(
            collector.classifier.origin_of(event),
            ORIGIN_FIXTURE_PAGE,
        )

    def test_fixture_page_error_with_critical_wording_is_not_critical(self):
        """Origin decides, not text: a fixture page echoing the phrase is harmless."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=HOST_PERMISSION_TEXT,
            kind="console",
            scope=SCOPE_PAGE,
            source_url="http://localhost:8080/iframe-content.html",
        )

        self.assertEqual(collector.critical_since_mark(), [])

    def test_cross_origin_fixture_page_error_is_not_critical(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text="ReferenceError: finalFontFaceCSS is not defined",
            kind="exception",
            scope=SCOPE_PAGE,
            source_url="http://localhost:8081/cross-origin.html",
        )

        self.assertEqual(collector.critical_since_mark(), [])

    def test_loopback_fixture_origins_are_recognized(self):
        fixture_urls = [
            "http://localhost:8080/page.html",
            "http://localhost:8081/page.html",
            "http://127.0.0.1:8080/page.html",
            "http://127.0.0.1:8081/page.html",
            "http://[::1]:8080/page.html",
            "http://[::1]:8081/page.html",
        ]

        classifier = CriticalErrorClassifier(extension_id=EXT_ID)

        for url in fixture_urls:
            with self.subTest(url=url):
                event = collector_event(
                    severity="error",
                    text=HOST_PERMISSION_TEXT,
                    scope=SCOPE_PAGE,
                    source_url=url,
                )

                self.assertEqual(
                    classifier.origin_of(event),
                    ORIGIN_FIXTURE_PAGE,
                )
                self.assertIsNone(classifier.classify(event))

    def test_lookalike_hostnames_are_not_fixture_origins(self):
        """A hostname merely beginning with localhost must not be trusted."""
        lookalike_urls = [
            "http://localhost.evil.invalid:8080/page.html",
            "http://127.0.0.1.evil.invalid:8080/page.html",
            "http://localhost:8080.evil.invalid/page.html",
            "http://localhost:9999/page.html",
        ]

        classifier = CriticalErrorClassifier(extension_id=EXT_ID)

        for url in lookalike_urls:
            with self.subTest(url=url):
                event = collector_event(
                    severity="error",
                    text=HOST_PERMISSION_TEXT,
                    scope=SCOPE_PAGE,
                    source_url=url,
                )

                self.assertNotEqual(
                    classifier.origin_of(event),
                    ORIGIN_FIXTURE_PAGE,
                )

    def test_unrelated_extension_origin_is_not_critical(self):
        """A different extension must not fail our tests."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            **sw_error(
                HOST_PERMISSION_TEXT,
                extension_id=OTHER_EXT_ID,
            )
        )

        self.assertEqual(collector.critical_since_mark(), [])
        self.assertEqual(
            collector.classifier.origin_of(collector.events[-1]),
            ORIGIN_OTHER_EXTENSION,
        )

    def test_unknown_origin_remains_fail_safe(self):
        """An unknown source matching a critical rule is not silently ignored."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=HOST_PERMISSION_TEXT,
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/page.html",
        )

        critical = collector.critical_since_mark()

        self.assertEqual(len(critical), 1)
        self.assertEqual(critical[0].origin, ORIGIN_UNKNOWN)


def collector_event(
    severity: str,
    text: str,
    scope: str = SCOPE_PAGE,
    source_url: str = "",
):
    """Build an ErrorEvent through the collector without opening a test window."""
    collector = ErrorCollector()
    return collector.record(
        severity=severity,
        text=text,
        scope=scope,
        source_url=source_url,
    )


# ---------------------------------------------------------------------------
# Non-critical extension output
# ---------------------------------------------------------------------------


class NonCriticalExtensionOutputTests(unittest.TestCase):
    """Informational and benign extension output is not critical."""

    def test_informational_extension_messages_are_not_critical(self):
        collector = make_collector()
        collector.mark("a test")

        for severity in ("log", "debug", "info", "trace"):
            collector.record(
                **{
                    **sw_error(
                        "[Font Changer] injected font into frame 3"
                    ),
                    "severity": severity,
                }
            )

        self.assertEqual(collector.critical_since_mark(), [])

    def test_benign_extension_error_is_not_critical(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            **sw_error(
                "[Font Changer] could not resolve a font alias: Foo"
            )
        )

        self.assertEqual(collector.critical_since_mark(), [])


# ---------------------------------------------------------------------------
# Diagnostic privacy
# ---------------------------------------------------------------------------


class DiagnosticPrivacyTests(unittest.TestCase):
    """Raw runtime details must not appear in public diagnostic output."""

    def _record_sensitive_event(self):
        collector = make_collector()
        collector.mark("privacy test")

        raw_message = (
            f"ReferenceError: {SYNTHETIC_PRIVATE_MARKER} "
            "finalFontFaceCSS is not defined"
        )
        raw_url = (
            f"chrome-extension://{EXT_ID}/background.js"
            f"?token={SYNTHETIC_PRIVATE_MARKER}"
        )
        raw_stack = (
            f"at cleanup ({raw_url}:42:7)\n"
            f"at {SYNTHETIC_PRIVATE_MARKER}"
        )

        event = collector.record(
            severity="error",
            text=raw_message,
            kind="exception",
            scope=SCOPE_SERVICE_WORKER,
            source_url=raw_url,
            line_number=42,
            column_number=7,
            stack=raw_stack,
        )

        return collector, event, raw_message, raw_url, raw_stack

    def test_event_dictionary_redacts_message_and_source_url(self):
        _, event, raw_message, raw_url, raw_stack = (
            self._record_sensitive_event()
        )

        data = event.to_dict()
        serialized = repr(data)

        self.assertNotIn(raw_message, serialized)
        self.assertNotIn(raw_url, serialized)
        self.assertNotIn(raw_stack, serialized)
        self.assertNotIn(EXT_ID, serialized)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, serialized)

        self.assertEqual(
            data["text"],
            "JavaScript exception (details redacted)",
        )
        self.assertEqual(
            data["url"],
            "chrome-extension://<extension>/",
        )
        self.assertEqual(data["line"], 42)
        self.assertEqual(data["column"], 7)
        self.assertEqual(data["test"], "privacy test")
        self.assertNotIn("stack", data)

    def test_event_repr_does_not_expose_raw_fields(self):
        _, event, raw_message, raw_url, raw_stack = (
            self._record_sensitive_event()
        )

        representation = repr(event)

        self.assertNotIn(raw_message, representation)
        self.assertNotIn(raw_url, representation)
        self.assertNotIn(raw_stack, representation)
        self.assertNotIn(EXT_ID, representation)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, representation)

    def test_formatted_event_redacts_message_url_and_stack(self):
        _, event, raw_message, raw_url, raw_stack = (
            self._record_sensitive_event()
        )

        output = format_event(event)

        self.assertNotIn(raw_message, output)
        self.assertNotIn(raw_url, output)
        self.assertNotIn(raw_stack, output)
        self.assertNotIn(EXT_ID, output)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)

        self.assertIn("JavaScript exception", output)
        self.assertIn("chrome-extension://<extension>/", output)
        self.assertIn("42:7", output)
        self.assertIn("privacy test", output)

    def test_formatted_critical_error_uses_rule_description(self):
        collector, event, raw_message, raw_url, raw_stack = (
            self._record_sensitive_event()
        )

        matches = collector.critical_since_mark()
        self.assertEqual(len(matches), 1)

        output = format_critical_errors(matches)

        self.assertIn("CRITICAL EXTENSION ERROR", output)
        self.assertIn("font_face_cleanup_scope", output)
        self.assertIn("finalFontFaceCSS cleanup-scope bug", output)

        self.assertNotIn(raw_message, output)
        self.assertNotIn(raw_url, output)
        self.assertNotIn(raw_stack, output)
        self.assertNotIn(EXT_ID, output)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)

    def test_fixture_source_redacts_page_path_query_and_fragment(self):
        collector = ErrorCollector()
        event = collector.record(
            severity="error",
            text=f"Failure: {SYNTHETIC_PRIVATE_MARKER}",
            scope=SCOPE_PAGE,
            source_url=(
                "http://localhost:8080/private/test.html"
                f"?token={SYNTHETIC_PRIVATE_MARKER}"
                f"#{SYNTHETIC_PRIVATE_MARKER}"
            ),
        )

        data = event.to_dict()
        output = format_event(event)

        for value in (
            "/private/test.html",
            "token=",
            SYNTHETIC_PRIVATE_MARKER,
        ):
            self.assertNotIn(value, repr(data))
            self.assertNotIn(value, output)

        self.assertEqual(data["url"], "http://localhost:8080/")

    def test_external_source_does_not_reveal_external_hostname(self):
        collector = ErrorCollector()
        event = collector.record(
            severity="error",
            text="External page error",
            scope=SCOPE_PAGE,
            source_url=(
                "https://example.invalid/private/path"
                "?secret=synthetic-secret"
            ),
        )

        data = event.to_dict()
        output = format_event(event)

        for value in (
            "example.invalid",
            "/private/path",
            "synthetic-secret",
        ):
            self.assertNotIn(value, repr(data))
            self.assertNotIn(value, output)

        self.assertEqual(data["url"], "<external-origin>")

    def test_file_url_does_not_reveal_local_path(self):
        collector = ErrorCollector()
        event = collector.record(
            severity="error",
            text="Local fixture error",
            scope=SCOPE_PAGE,
            source_url="file:///synthetic/private/location/page.html",
        )

        data = event.to_dict()
        output = format_event(event)

        self.assertNotIn("synthetic/private/location", repr(data))
        self.assertNotIn("synthetic/private/location", output)
        self.assertEqual(data["url"], "<local-file>")

    def test_watch_list_hits_do_not_return_original_message(self):
        collector = make_collector()
        collector.mark("watch-list test")

        collector.record(
            severity="error",
            text=(
                "Cannot access contents of the page "
                f"({SYNTHETIC_PRIVATE_MARKER})"
            ),
            scope=SCOPE_SERVICE_WORKER,
        )

        hits = collector.watched_hits()

        self.assertEqual(len(hits), 1)
        self.assertIn("Known watched error matched", hits[0])
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, hits[0])

    def test_test_label_with_path_like_content_is_redacted(self):
        collector = ErrorCollector()
        collector.mark(
            "test /synthetic/private/location"
        )
        event = collector.record(
            severity="error",
            text="Failure",
            scope=SCOPE_PAGE,
        )

        data = event.to_dict()
        output = format_event(event)

        self.assertEqual(data["test"], "<test>")
        self.assertNotIn(
            "/synthetic/private/location",
            repr(data),
        )
        self.assertNotIn(
            "/synthetic/private/location",
            output,
        )

    def test_extension_error_still_classifies_after_redaction_boundary(self):
        collector, event, _, _, _ = self._record_sensitive_event()

        # The internal event retains enough information for classification.
        critical = collector.critical_since_mark()

        self.assertEqual(len(critical), 1)
        self.assertEqual(
            critical[0].rule,
            "font_face_cleanup_scope",
        )
        self.assertEqual(
            critical[0].origin,
            ORIGIN_EXTENSION,
        )
        self.assertEqual(
            event.source_url,
            (
                f"chrome-extension://{EXT_ID}/background.js"
                f"?token={SYNTHETIC_PRIVATE_MARKER}"
            ),
        )


# ---------------------------------------------------------------------------
# Result determination
# ---------------------------------------------------------------------------


class ResultDeterminationTests(unittest.TestCase):
    """A critical error forces FAIL even when the assertions passed."""

    def test_critical_error_forces_fail_even_when_assertions_passed(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("font and registry assertions")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))

        status = finish_test(
            results,
            collector,
            "font and registry assertions",
            PASS,
            "font applied: True; confirmed registry entry: True",
        )

        self.assertEqual(status, FAIL)
        self.assertEqual(
            results.status_of("font and registry assertions"),
            FAIL,
        )

        detail = results.detail_of("font and registry assertions")

        self.assertIn("CRITICAL EXTENSION ERROR", detail)
        self.assertIn("host_permission_denied", detail)
        self.assertIn("font applied: True", detail)

        # Raw event message, extension ID, and source filename must not leak.
        self.assertNotIn(HOST_PERMISSION_TEXT, detail)
        self.assertNotIn(EXT_ID, detail)
        self.assertNotIn("background.js", detail)

    def test_critical_error_also_downgrades_a_blocked_test(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("blocked test")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))

        status = finish_test(
            results,
            collector,
            "blocked test",
            BLOCKED,
            "no frame",
        )

        self.assertEqual(status, FAIL)

    def test_no_critical_error_keeps_the_original_status(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("clean test")
        collector.record(
            severity="log",
            text="[Font Changer] injected font into frame 3",
            scope=SCOPE_SERVICE_WORKER,
            source_url=(
                f"chrome-extension://{EXT_ID}/background.js"
            ),
        )

        status = finish_test(
            results,
            collector,
            "clean test",
            PASS,
            "all good",
        )

        self.assertEqual(status, PASS)
        self.assertEqual(results.status_of("clean test"), PASS)

    def test_fixture_page_error_does_not_fail_the_test(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("test with a broken page")
        collector.record(
            severity="error",
            text="Uncaught TypeError: createIframe is not a function",
            scope=SCOPE_PAGE,
            source_url="http://localhost:8080/iframe-dynamic.html",
        )

        status = finish_test(
            results,
            collector,
            "test with a broken page",
            PASS,
            "ok",
        )

        self.assertEqual(status, PASS)

    def test_critical_report_does_not_append_raw_event_stack(self):
        collector = make_collector()
        results = FakeResults()

        raw_stack = (
            f"at cleanup (chrome-extension://{EXT_ID}/background.js:42:7)"
        )

        collector.mark("stack privacy test")
        collector.record(
            **{
                **sw_error(HOST_PERMISSION_TEXT),
                "stack": raw_stack,
            }
        )

        finish_test(
            results,
            collector,
            "stack privacy test",
            PASS,
            "all good",
        )

        detail = results.detail_of("stack privacy test")

        self.assertNotIn(raw_stack, detail)
        self.assertNotIn("background.js", detail)
        self.assertNotIn(EXT_ID, detail)


# ---------------------------------------------------------------------------
# Baseline attribution
# ---------------------------------------------------------------------------


class BaselineAttributionTests(unittest.TestCase):
    """Errors captured before a test baseline are not blamed on that test."""

    def test_errors_before_the_baseline_are_not_attributed_to_the_test(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("first test")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))
        finish_test(
            results,
            collector,
            "first test",
            PASS,
            "ok",
        )

        collector.mark("second test")
        collector.record(
            severity="log",
            text="[Font Changer] injected font into frame 3",
            scope=SCOPE_SERVICE_WORKER,
            source_url=(
                f"chrome-extension://{EXT_ID}/background.js"
            ),
        )

        self.assertEqual(collector.critical_since_mark(), [])
        self.assertEqual(collector.events[0].test, "first test")
        self.assertEqual(collector.events[1].test, "second test")

        status = finish_test(
            results,
            collector,
            "second test",
            PASS,
            "ok",
        )

        self.assertEqual(status, PASS)
        self.assertEqual(results.status_of("second test"), PASS)

    def test_baseline_does_not_swallow_earlier_suite_error(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("first test")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))
        finish_test(
            results,
            collector,
            "first test",
            PASS,
            "ok",
        )

        collector.mark("second test")
        finish_test(
            results,
            collector,
            "second test",
            PASS,
            "ok",
        )

        all_critical = collector.critical_all()

        self.assertEqual(len(all_critical), 1)
        self.assertEqual(
            all_critical[0].event.test,
            "first test",
        )

        unaccounted = unaccounted_critical_errors(
            all_critical,
            results.pairs(),
        )

        self.assertEqual(unaccounted, [])
        self.assertEqual(results.status_of("first test"), FAIL)
        self.assertEqual(results.status_of("second test"), PASS)


# ---------------------------------------------------------------------------
# Suite-wide check
# ---------------------------------------------------------------------------


class SuiteWideCheckTests(unittest.TestCase):
    """Asynchronous critical errors are caught by the suite-wide check."""

    def test_asynchronous_critical_error_is_caught_suite_wide(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("a test")
        finish_test(
            results,
            collector,
            "a test",
            PASS,
            "font applied: True",
        )

        # The service worker fails after the test was already judged.
        collector.record(**sw_error(HOST_PERMISSION_TEXT))

        all_critical = collector.critical_all()

        self.assertEqual(len(all_critical), 1)
        self.assertIsNone(all_critical[0].event.test)

        unaccounted = unaccounted_critical_errors(
            all_critical,
            results.pairs(),
        )

        self.assertEqual(len(unaccounted), 1)
        self.assertEqual(
            unaccounted[0].rule,
            "host_permission_denied",
        )

    def test_critical_error_inside_failing_test_is_accounted_for(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("a test")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))
        finish_test(
            results,
            collector,
            "a test",
            PASS,
            "font applied: True",
        )

        all_critical = collector.critical_all()

        self.assertEqual(len(all_critical), 1)
        self.assertEqual(
            all_critical[0].event.test,
            "a test",
        )

        unaccounted = unaccounted_critical_errors(
            all_critical,
            results.pairs(),
        )

        self.assertEqual(unaccounted, [])
        self.assertEqual(results.status_of("a test"), FAIL)

    def test_suite_wide_check_preserves_internal_event_metadata(self):
        collector = make_collector()
        results = FakeResults()

        collector.mark("a test")
        collector.record(
            **sw_error(
                HOST_PERMISSION_TEXT,
                line=99,
            )
        )
        finish_test(
            results,
            collector,
            "a test",
            PASS,
            "font applied: True",
        )

        all_critical = collector.critical_all()
        match = all_critical[0]

        # These fields remain available internally for classification and
        # debugging in memory. They must not be copied into public reports.
        self.assertEqual(match.event.test, "a test")
        self.assertEqual(
            match.event.source_url,
            f"chrome-extension://{EXT_ID}/background.js",
        )
        self.assertEqual(match.event.line_number, 99)
        self.assertEqual(match.event.severity, "error")

        report = format_critical_errors(all_critical)

        self.assertNotIn(EXT_ID, report)
        self.assertNotIn("background.js", report)
        self.assertNotIn(HOST_PERMISSION_TEXT, report)


# ---------------------------------------------------------------------------
# Classifier structure
# ---------------------------------------------------------------------------


class ClassifierStructureTests(unittest.TestCase):
    """The detector stays structured so new critical classes can be added."""

    def test_a_new_rule_can_be_registered(self):
        classifier = CriticalErrorClassifier(
            extension_id=EXT_ID,
        )
        collector = ErrorCollector(classifier)

        collector.mark("a test")
        collector.record(
            **sw_error(
                "Font Changer: shadow root injection failed"
            )
        )

        self.assertEqual(collector.critical_since_mark(), [])

        classifier.add_rule(
            CriticalErrorRule(
                name="shadow_injection_failed",
                description="test-only rule",
                patterns=(
                    re.compile(
                        "shadow root injection failed",
                        re.IGNORECASE,
                    ),
                ),
            )
        )

        collector.mark("a test")
        collector.record(
            **sw_error(
                "Font Changer: shadow root injection failed"
            )
        )

        critical = collector.critical_since_mark()

        self.assertEqual(len(critical), 1)
        self.assertEqual(
            critical[0].rule,
            "shadow_injection_failed",
        )

    def test_custom_rule_description_is_used_in_report(self):
        classifier = CriticalErrorClassifier(
            extension_id=EXT_ID,
            rules=(
                CriticalErrorRule(
                    name="test_rule",
                    description="Safe test description.",
                    patterns=(
                        re.compile("synthetic failure", re.IGNORECASE),
                    ),
                ),
            ),
        )
        collector = ErrorCollector(classifier)

        collector.mark("a test")
        collector.record(
            **sw_error(
                f"synthetic failure {SYNTHETIC_PRIVATE_MARKER}"
            )
        )

        report = format_critical_errors(
            collector.critical_since_mark()
        )

        self.assertIn("Safe test description.", report)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, report)

    def test_apply_critical_errors_keeps_detail_without_critical_errors(self):
        status, detail = apply_critical_errors(
            PASS,
            [],
            "all good",
        )

        self.assertEqual(status, PASS)
        self.assertEqual(detail, "all good")

    def test_apply_critical_errors_forces_fail(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))

        critical = collector.critical_since_mark()

        status, detail = apply_critical_errors(
            PASS,
            critical,
            "all good",
        )

        self.assertEqual(status, FAIL)
        self.assertIn("all good", detail)
        self.assertIn("CRITICAL EXTENSION ERROR", detail)
        self.assertNotIn(HOST_PERMISSION_TEXT, detail)
        self.assertNotIn(EXT_ID, detail)


if __name__ == "__main__":
    unittest.main(verbosity=2)

