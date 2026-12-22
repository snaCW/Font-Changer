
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

import os
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from e2e_diagnostics import (  # noqa: E402
    BLOCKED,
    DEBUG_ENV_VAR,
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
    SW_FORWARDER_REJECTION_PREFIX,
    SW_FORWARDER_UNCAUGHT_PREFIX,
    apply_critical_errors,
    finish_test,
    format_critical_errors,
    format_debug_event,
    format_event,
    service_worker_error_category,
    unaccounted_critical_errors,
    verbose_errors_enabled,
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
    kind: str = "console",
):
    """Build an ErrorEvent through the collector without opening a test window."""
    collector = ErrorCollector()
    return collector.record(
        severity=severity,
        text=text,
        kind=kind,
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


# ---------------------------------------------------------------------------
# Verbose diagnostics (opt-in)
# ---------------------------------------------------------------------------


class VerboseDiagnosticsTests(unittest.TestCase):
    """FONT_CHANGER_E2E_DEBUG_ERRORS opt-in verbose console-error output."""

    def _verbose_on(self):
        return patch.dict(os.environ, {DEBUG_ENV_VAR: "1"})

    def test_verbose_output_is_empty_without_opt_in(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(**sw_error("ReferenceError: something broke"))

        self.assertFalse(verbose_errors_enabled())
        self.assertEqual(
            format_debug_event(collector.events[-1], collector.classifier), ""
        )

    def test_invalid_env_values_do_not_enable_verbose(self):
        for value in ("0", "false", "no", "", "maybe"):
            with self.subTest(value=value):
                with patch.dict(os.environ, {DEBUG_ENV_VAR: value}):
                    self.assertFalse(verbose_errors_enabled())

    def test_verbose_output_exposes_message_type_and_severity(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(**sw_error("ReferenceError: something broke"))

        with self._verbose_on():
            output = format_debug_event(
                collector.events[-1], collector.classifier
            )

        self.assertIn("ReferenceError: something broke", output)
        self.assertIn("type: ReferenceError", output)
        self.assertIn("severity: error", output)
        self.assertIn("scope: service-worker", output)
        self.assertIn("origin: extension", output)

    def test_verbose_output_includes_timestamp_and_test(self):
        collector = make_collector()
        collector.mark("font test")
        collector.record(**sw_error("Error: boom"))

        with self._verbose_on():
            output = format_debug_event(
                collector.events[-1], collector.classifier
            )

        self.assertIn("test: font test", output)
        self.assertRegex(output, r"timestamp: \d{4}-\d{2}-\d{2}T")

    def test_verbose_output_redacts_extension_id_and_url_query_fragment(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            **{
                **sw_error("ReferenceError: x"),
                "source_url": (
                    f"chrome-extension://{EXT_ID}/background.js"
                    f"?token={SYNTHETIC_PRIVATE_MARKER}#frag"
                ),
            }
        )

        with self._verbose_on():
            output = format_debug_event(
                collector.events[-1], collector.classifier
            )

        self.assertIn("source: chrome-extension://<extension>/", output)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("token=", output)
        self.assertNotIn("#frag", output)
        self.assertNotIn(EXT_ID, output)

    def test_verbose_output_keeps_fixture_path_but_drops_query_and_fragment(self):
        collector = ErrorCollector()
        collector.mark("a test")
        event = collector.record(
            severity="error",
            text="Failure",
            scope=SCOPE_PAGE,
            source_url=(
                "http://localhost:8080/private/test.html"
                f"?token={SYNTHETIC_PRIVATE_MARKER}"
                f"#{SYNTHETIC_PRIVATE_MARKER}"
            ),
        )

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertIn("source: http://localhost:8080/private/test.html", output)
        self.assertNotIn("token=", output)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("#", output)

    def test_verbose_output_sanitizes_sensitive_values(self):
        collector = make_collector()
        collector.mark("a test")
        raw_message = f"Failed to load token={SYNTHETIC_PRIVATE_MARKER}"
        raw_stack = (
            f"at cleanup (chrome-extension://{EXT_ID}/background.js"
            f"?token={SYNTHETIC_PRIVATE_MARKER}:42:7)\n"
            f"at fetch (https://example.invalid/api?secret="
            f"{SYNTHETIC_PRIVATE_MARKER}:10:5)\n"
            f"authorization: Bearer {SYNTHETIC_PRIVATE_MARKER}"
        )
        collector.record(
            **{
                **sw_error(raw_message),
                "stack": raw_stack,
            }
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn(EXT_ID, output)
        self.assertNotIn("example.invalid", output)
        self.assertNotIn("Bearer ", output)
        self.assertIn("token=<redacted>", output)
        self.assertIn("authorization: <redacted>", output)
        self.assertIn("chrome-extension://<extension>/", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_missing_fields_are_safe(self):
        collector = ErrorCollector()
        collector.mark("a test")
        event = collector.record(
            severity="error",
            text="Something failed",
            scope=SCOPE_PAGE,
        )

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertIn("source: <redacted-source>", output)
        self.assertIn("script: <unknown>", output)
        self.assertRegex(output, r"timestamp: \d{4}-\d{2}-\d{2}T")
        self.assertIn("test: a test", output)
        self.assertNotIn("stack:", output)

        other = ErrorCollector()
        no_test = other.record(
            severity="error", text="No label", scope=SCOPE_PAGE
        )
        with self._verbose_on():
            no_label_output = format_debug_event(no_test)
        self.assertIn("test: (no test)", no_label_output)

    def test_verbose_output_page_and_service_worker_errors(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text="TypeError: createIframe is not a function",
            kind="console",
            scope=SCOPE_PAGE,
            source_url="http://localhost:8080/page.html",
        )
        collector.record(**sw_error("ReferenceError: x"))

        with self._verbose_on():
            page_output = format_debug_event(
                collector.events[0], collector.classifier
            )
            sw_output = format_debug_event(
                collector.events[1], collector.classifier
            )

        self.assertIn("scope: page", page_output)
        self.assertIn("origin: fixture-page", page_output)
        self.assertIn("scope: service-worker", sw_output)
        self.assertIn("origin: extension", sw_output)
        self.assertIn(
            "category: service-worker console error (explicitly logged)", sw_output
        )

    def test_service_worker_error_categories(self):
        uncaught = collector_event(
            severity="exception",
            text="ReferenceError: x",
            scope=SCOPE_SERVICE_WORKER,
            kind="exception",
        )
        forwarded = collector_event(
            severity="error",
            text=SW_FORWARDER_UNCAUGHT_PREFIX + "ReferenceError: y",
            scope=SCOPE_SERVICE_WORKER,
            kind="console",
        )
        rejection = collector_event(
            severity="error",
            text=SW_FORWARDER_REJECTION_PREFIX + "TypeError: z",
            scope=SCOPE_SERVICE_WORKER,
            kind="console",
        )
        explicit = collector_event(
            severity="error",
            text="[Font Changer] could not resolve font alias",
            scope=SCOPE_SERVICE_WORKER,
            kind="console",
        )
        page = collector_event(
            severity="error", text="boom", scope=SCOPE_PAGE
        )

        self.assertEqual(
            service_worker_error_category(uncaught),
            "uncaught service-worker exception (weberror channel)",
        )
        self.assertEqual(
            service_worker_error_category(forwarded),
            "uncaught service-worker exception (forwarded by E2E instrumentation)",
        )
        self.assertEqual(
            service_worker_error_category(rejection),
            "unhandled rejection in service worker (forwarded by E2E instrumentation)",
        )
        self.assertEqual(
            service_worker_error_category(explicit),
            "service-worker console error (explicitly logged)",
        )
        self.assertIsNone(service_worker_error_category(page))

    def test_normal_mode_outputs_are_identical_with_verbose_enabled(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(**sw_error(HOST_PERMISSION_TEXT))
        event = collector.events[-1]

        with self._verbose_on():
            normal_dict = event.to_dict()
            normal_text = format_event(event)
            critical = collector.critical_since_mark()

        self.assertEqual(
            normal_dict["text"], "Console error (details redacted)"
        )
        self.assertNotIn(HOST_PERMISSION_TEXT, repr(normal_dict))
        self.assertNotIn(EXT_ID, repr(normal_dict))
        self.assertNotIn(HOST_PERMISSION_TEXT, normal_text)
        self.assertNotIn(EXT_ID, normal_text)
        self.assertEqual(len(critical), 1)
        self.assertEqual(critical[0].rule, "host_permission_denied")
        self.assertEqual(critical[0].origin, ORIGIN_EXTENSION)

    def test_verbose_output_redacts_external_urls_in_message(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed to fetch https://example.invalid/secret/data"
                f"?token={SYNTHETIC_PRIVATE_MARKER}"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("token=", output)
        self.assertIn("<external-origin>", output)
        self.assertNotIn(EXT_ID, output)

    def test_verbose_output_redacts_extension_id_in_message(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Error loading chrome-extension://{EXT_ID}/background.js"
                ": module not found"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(EXT_ID, output)
        self.assertIn("chrome-extension://<extension>", output)

    def test_verbose_output_redacts_linux_local_paths(self):
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at process (/tmp/scratch/script.js:10:5)\n"
            f"at read (/var/log/app.log:20:3)\n"
            f"at load (/mnt/data/input.txt:30:1)"
        )
        collector.record(
            severity="error",
            text="Error reading file",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("/tmp/", output)
        self.assertNotIn("/var/", output)
        self.assertNotIn("/mnt/", output)
        self.assertNotIn("scratch", output)
        self.assertNotIn("app.log", output)
        self.assertNotIn("input.txt", output)
        self.assertIn("<local-path>", output)

    def test_verbose_output_redacts_windows_local_paths(self):
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            "at process (C:\\\\Users\\\\user\\\\script.js:10:5)\n"
            "at read (D:\\\\Windows\\\\app.log:20:3)"
        )
        collector.record(
            severity="error",
            text="Error reading file",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("C:\\\\", output)
        self.assertNotIn("D:\\\\", output)
        self.assertNotIn("Users", output)
        self.assertNotIn("Windows", output)
        self.assertIn("<local-path>", output)

    def test_verbose_output_redacts_cookie_header(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Cookie: session={SYNTHETIC_PRIVATE_MARKER}; path=/"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("session=", output)
        self.assertIn("cookie: <redacted>", output.lower())

    def test_verbose_output_redacts_set_cookie_header(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Set-Cookie: session={SYNTHETIC_PRIVATE_MARKER}; "
                f"HttpOnly; Secure"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("session=", output)
        self.assertIn("set-cookie: <redacted>", output.lower())

    def test_verbose_output_redacts_sensitive_query_and_fragment_in_message(self):
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed https://example.invalid/page"
                f"?secret={SYNTHETIC_PRIVATE_MARKER}#frag"
            ),
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/page",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("secret=", output)
        self.assertNotIn("#frag", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_authorization_basic_credential(self):
        """Authorization: Basic <cred> must redact the entire credential."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=f"Authorization: Basic {SYNTHETIC_PRIVATE_MARKER}",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("Basic", output)
        self.assertIn("authorization: <redacted>", output.lower())

    def test_verbose_output_redacts_multiple_cookie_pairs(self):
        """Cookie: a=1; b=2; c=3 must not expose subsequent values."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Cookie: session={SYNTHETIC_PRIVATE_MARKER}; "
                f"theme=dark; uid={SYNTHETIC_PRIVATE_MARKER}2"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("session=", output)
        self.assertNotIn("theme=dark", output)
        self.assertNotIn("uid=", output)
        self.assertIn("cookie: <redacted>", output.lower())

    def test_verbose_output_redacts_macOS_volumes_path(self):
        """macOS /Volumes paths are masked."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at process (/Volumes/Data/project/script.js:10:5)\n"
        )
        collector.record(
            severity="error",
            text="Error reading file",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("/Volumes/", output)
        self.assertNotIn("Data", output)
        self.assertNotIn("project", output)
        self.assertNotIn("script.js", output)
        self.assertIn("<local-path>", output)

    def test_debug_event_does_not_expose_external_url_filename(self):
        """format_debug_event must not derive script filenames from external URLs."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://evil.invalid/secret/path/script.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("script.js", output)
        self.assertNotIn("evil.invalid", output)
        self.assertIn("source: <external-origin>", output)
        self.assertIn("script: <unknown>", output)

    def test_debug_event_does_not_expose_file_url_filename(self):
        """format_debug_event must not derive script filenames from file:// URLs."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text="Local file error",
            scope=SCOPE_PAGE,
            source_url="file:///home/user/project/secret.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("secret.js", output)
        self.assertNotIn("/home/user/project", output)
        self.assertIn("source: <local-file>", output)
        self.assertIn("script: <unknown>", output)

    def test_debug_event_keeps_fixture_script_filename(self):
        """format_debug_event still derives script filenames for fixture pages."""
        collector = ErrorCollector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text="Fixture script error",
            scope=SCOPE_PAGE,
            source_url="http://localhost:8080/iframe-content.html",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertIn("iframe-content.html", output)
        self.assertIn("source: http://localhost:8080/", output)

    def test_debug_event_keeps_extension_script_filename(self):
        """format_debug_event still derives script filenames for extension URLs."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text="Extension script error",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertIn("background.js", output)
        self.assertIn("source: chrome-extension://<extension>/", output)

    def test_sanitizer_ordering_does_not_leave_credential_behind(self):
        """Bearer before Authorization: combined header must be fully redacted."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=f"Authorization: Bearer {SYNTHETIC_PRIVATE_MARKER}",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("Bearer", output)
        self.assertIn("authorization: <redacted>", output.lower())

    def test_verbose_output_redacts_authorization_bearer_credential(self):
        """Authorization: Bearer <cred> must redact the entire credential."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=f"Authorization: Bearer {SYNTHETIC_PRIVATE_MARKER}",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("bearer", output.lower())
        self.assertIn("authorization: <redacted>", output.lower())

    def test_verbose_output_redacts_set_cookie_multiple_pairs(self):
        """Set-Cookie with multiple pairs must not expose any values."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Set-Cookie: session={SYNTHETIC_PRIVATE_MARKER}; "
                f"path=/; csrf={SYNTHETIC_PRIVATE_MARKER}2; HttpOnly"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("session=", output)
        self.assertNotIn("csrf=", output)
        self.assertIn("set-cookie: <redacted>", output.lower())

    def test_verbose_output_credential_headers_do_not_consume_subsequent_lines(self):
        """Cookie/Authorization patterns must not cross line boundaries."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Cookie: session={SYNTHETIC_PRIVATE_MARKER}\n"
                f"at cleanup (chrome-extension://{EXT_ID}/background.js:42:7)\n"
                f"Authorization: Basic {SYNTHETIC_PRIVATE_MARKER}2\n"
                f"next line after header"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertNotIn("session=", output)
        self.assertNotIn("basic", output.lower())
        # Subsequent lines and stack frames must remain visible.
        self.assertIn("at cleanup", output)
        self.assertIn("42:7", output)
        self.assertIn("next line after header", output)

    def test_verbose_output_redacts_chrome_extension_url_query_and_fragment(self):
        """chrome-extension:// URLs in messages lose query strings and fragments."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Error loading chrome-extension://{EXT_ID}/background.js"
                f"?arbitrary_param=secret_value#fragment"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn(EXT_ID, output)
        self.assertNotIn("arbitrary_param", output)
        self.assertNotIn("secret_value", output)
        self.assertNotIn("#fragment", output)
        self.assertIn("chrome-extension://<extension>/background.js", output)

    def test_verbose_output_redacts_external_url_with_port_in_message(self):
        """External URLs with explicit ports are fully sanitized in messages."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed to fetch https://example.invalid:8443/secret/path"
                f"?arbitrary_param=secret_value#fragment"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("8443", output)
        self.assertNotIn("secret/path", output)
        self.assertNotIn("arbitrary_param", output)
        self.assertNotIn("secret_value", output)
        self.assertNotIn("#fragment", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_external_url_with_port_in_stack_frame(self):
        """External URLs with explicit ports are fully sanitized in stack frames,
        while line:column info is preserved."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at fetch (https://example.invalid:8443/secret/script.js:10:5)\n"
            f"at process (https://example.invalid:9000/other.js:20:3)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("8443", output)
        self.assertNotIn("9000", output)
        self.assertNotIn("secret/script.js", output)
        self.assertNotIn("other.js", output)
        self.assertNotIn("arbitrary_param", output)
        self.assertIn("<external-origin>", output)
        # Line:column info must be preserved.
        self.assertIn(":10:5", output)
        self.assertIn(":20:3", output)

    def test_verbose_output_redacts_external_url_query_and_fragment_in_stack_frame(self):
        """Query strings and fragments are stripped from external URLs in stack frames."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at load (https://evil.invalid/page.js"
            f"?secret_param=secret_value#section1:42:7)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://evil.invalid/page.js",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("evil.invalid", output)
        self.assertNotIn("secret_param", output)
        self.assertNotIn("secret_value", output)
        self.assertNotIn("#section1", output)
        self.assertIn("<external-origin>", output)
        # Line:column info must be preserved.
        self.assertIn(":42:7", output)

    def test_verbose_output_redacts_colon_in_external_url_path_query_fragment(self):
        """External URLs with colons in path, query, and fragment are fully
        sanitized, including sensitive values that appear after a colon."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed to fetch https://example.invalid/path"
                f"?token=secret:tail#fragment:more"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("secret", output)
        self.assertNotIn("secret:tail", output)
        self.assertNotIn("fragment:more", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_ipv6_external_url_with_port(self):
        """External URLs with IPv6 hosts and explicit ports are fully sanitized."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed to fetch https://[::1]:8443/secret/path"
                f"?token={SYNTHETIC_PRIVATE_MARKER}"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("::1", output)
        self.assertNotIn("8443", output)
        self.assertNotIn("secret/path", output)
        self.assertNotIn(SYNTHETIC_PRIVATE_MARKER, output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_userinfo_external_url(self):
        """External URLs with userinfo (username:password@host) do not expose
        credentials, even when sensitive markers appear after a colon."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed to fetch https://user:pass@example.invalid/path"
                f"?token=secret:tail"
            ),
            scope=SCOPE_PAGE,
            source_url="https://user:pass@example.invalid/path",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("user", output)
        self.assertNotIn("pass", output)
        self.assertNotIn("secret:tail", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_parentheses_in_external_url_path_in_message(self):
        """Parentheses in external URL paths are fully sanitized in messages."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed to fetch https://example.invalid/private(foo)/secret-segment"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("private(foo)", output)
        self.assertNotIn("secret-segment", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_apostrophe_in_external_url_path_in_message(self):
        """Apostrophes in external URL paths are fully sanitized in messages."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed to fetch https://example.invalid/user's/private-segment"
            ),
            scope=SCOPE_SERVICE_WORKER,
            source_url=f"chrome-extension://{EXT_ID}/background.js",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event, collector.classifier)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("user's", output)
        self.assertNotIn("private-segment", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_parentheses_and_query_in_external_url_in_message(self):
        """Parentheses and query strings in external URLs are fully sanitized in messages."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed https://example.invalid/path(foo)?arbitrary_parameter=secret"
            ),
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/path",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("path(foo)", output)
        self.assertNotIn("arbitrary_parameter", output)
        self.assertNotIn("secret", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_apostrophe_query_fragment_in_external_url_in_message(self):
        """Apostrophes with query and fragment in external URLs are fully sanitized in messages."""
        collector = make_collector()
        collector.mark("a test")
        collector.record(
            severity="error",
            text=(
                f"Failed https://example.invalid/path's?another_parameter=secret#fragment"
            ),
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/path",
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("path's", output)
        self.assertNotIn("another_parameter", output)
        self.assertNotIn("secret", output)
        self.assertNotIn("#fragment", output)
        self.assertIn("<external-origin>", output)

    def test_verbose_output_redacts_parentheses_in_external_url_stack_frame(self):
        """Parentheses in external URLs in stack frames are fully sanitized,
        with :line:column info preserved."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at load (https://example.invalid/private(foo)/secret-segment:42:7)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/private/path",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("private(foo)", output)
        self.assertNotIn("secret-segment", output)
        self.assertIn("<external-origin>", output)
        self.assertIn(":42:7", output)

    def test_verbose_output_redacts_apostrophe_in_external_url_stack_frame(self):
        """Apostrophes in external URLs in stack frames are fully sanitized,
        with :line:column info preserved."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at load (https://example.invalid/user's/private-segment:10:5)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/user/path",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("user's", output)
        self.assertNotIn("private-segment", output)
        self.assertIn("<external-origin>", output)
        self.assertIn(":10:5", output)

    def test_verbose_output_redacts_parentheses_query_in_external_url_stack_frame(self):
        """Parentheses and query strings in external URLs in stack frames
        are fully sanitized, with :line:column preserved."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at load (https://example.invalid/path(foo)?arbitrary_parameter=secret:42:7)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/path",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("path(foo)", output)
        self.assertNotIn("arbitrary_parameter", output)
        self.assertNotIn("secret", output)
        self.assertIn("<external-origin>", output)
        self.assertIn(":42:7", output)

    def test_verbose_output_redacts_apostrophe_query_fragment_in_external_url_stack_frame(self):
        """Apostrophes with query and fragment in external URLs in stack frames
        are fully sanitized, with :line:column preserved."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at load (https://example.invalid/path's?another_parameter=secret#fragment:42:7)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://example.invalid/path",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("example.invalid", output)
        self.assertNotIn("path's", output)
        self.assertNotIn("another_parameter", output)
        self.assertNotIn("secret", output)
        self.assertNotIn("#fragment", output)
        self.assertIn("<external-origin>", output)
        self.assertIn(":42:7", output)

    def test_verbose_output_redacts_trailing_paren_after_line_column(self):
        """Trailing ) after :line:column is trimmed so location info is preserved."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at load (https://evil.invalid/page.js"
            f"?secret_param=secret_value#section1:42:7)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://evil.invalid/page.js",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("evil.invalid", output)
        self.assertNotIn("secret_param", output)
        self.assertNotIn("secret_value", output)
        self.assertIn("<external-origin>", output)
        self.assertIn(":42:7", output)

    def test_verbose_output_redacts_trailing_dot_after_line_column(self):
        """Trailing . after :line:column is trimmed so location info is preserved."""
        collector = make_collector()
        collector.mark("a test")
        raw_stack = (
            f"at load (https://evil.invalid/page.js?secret=1:42:7.)"
        )
        collector.record(
            severity="error",
            text="External script error",
            scope=SCOPE_PAGE,
            source_url="https://evil.invalid/page.js",
            stack=raw_stack,
        )
        event = collector.events[-1]

        with self._verbose_on():
            output = format_debug_event(event)

        self.assertNotIn("evil.invalid", output)
        self.assertIn("<external-origin>", output)
        self.assertIn(":42:7", output)


if __name__ == "__main__":
    unittest.main(verbosity=2)

