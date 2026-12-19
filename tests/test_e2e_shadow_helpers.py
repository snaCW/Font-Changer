#!/usr/bin/env python3
"""Unit tests for the Shadow DOM assertion logic of the browser runner.

These are *not* browser tests — they pin down the rules the real-browser
suite uses to decide whether a shadow root was styled by the extension:

  * an adopted stylesheet only counts when it contains the extension's own
    `font-family: vazirmatn !important` rule (a non-empty
    `adoptedStyleSheets` array is not enough, and an `@font-face` block is
    not enough either);
  * the *computed* font of the root's real descendants has to be checked,
    separately for each kind of descendant;
  * the host element's own font is recorded but never used as the evidence,
    because a host that merely inherits Vazirmatn from the light DOM says
    nothing about the shadow root.

The browser suite (``tests/e2e_browser_test.py``) is what actually verifies
the rendered styles in Chromium; these tests keep the decision logic honest
and run in milliseconds.

Standard library only. If Playwright is not installed the whole module is
skipped, so ``python3 -m unittest discover -s tests`` keeps working without
the project's virtualenv.
"""

from __future__ import annotations

import unittest

try:
    import e2e_browser_test as runner
except SystemExit as exc:  # pragma: no cover - depends on the environment
    raise unittest.SkipTest(f"playwright is not available: {exc}")


EXTENSION_RULE = 'html, body, * { font-family: vazirmatn !important; }'

FONT_FACE_RULE = (
    '@font-face { font-family: vazirmatn; '
    'src: url("https://cdn.jsdelivr.net/Vazirmatn-Regular.woff2") '
    'format("woff2"); }'
)


def adopted(*rules, count=None):
    """An adopted-stylesheet entry as the inspector reports it."""
    text = "\n".join(rules)
    return {
        "count": len(rules) if count is None else count,
        "err": None,
        "text": text,
    }


def root_info(adopted_sheets=(), fonts=None, extra_fonts=None,
              host_font="vazirmatn", fixture_styles=(), slotted=()):
    """A shadow-root inspection result as the inspector returns it."""
    return {
        "where": "#host",
        "hostTag": "DIV",
        "hostFont": host_font,
        "mode": "open",
        "adoptedCount": len(adopted_sheets),
        "adopted": list(adopted_sheets),
        "fixtureStyles": list(fixture_styles),
        "fonts": dict(fonts or {}),
        "extraFonts": dict(extra_fonts or {}),
        "allFonts": [],
        "slotted": list(slotted),
    }


class ExtensionFontRuleTests(unittest.TestCase):
    """The adopted stylesheet has to contain the extension's own rule."""

    def test_finds_the_extension_rule(self):
        info = root_info([adopted(EXTENSION_RULE, FONT_FACE_RULE)])
        self.assertEqual(runner.extension_font_rule(info), EXTENSION_RULE)

    def test_empty_adopted_sheets_is_not_enough(self):
        """A non-empty check would be wrong: an empty array proves nothing."""
        self.assertIsNone(runner.extension_font_rule(root_info([])))

    def test_adopted_sheet_without_the_rule_is_rejected(self):
        info = root_info([adopted(":host { display: block; }")])
        self.assertIsNone(runner.extension_font_rule(info))

    def test_font_face_block_alone_is_rejected(self):
        """An @font-face declaration is not a font-family *assignment*."""
        info = root_info([adopted(FONT_FACE_RULE)])
        self.assertIsNone(runner.extension_font_rule(info))

    def test_rule_without_important_is_rejected(self):
        info = root_info([adopted("html, body, * { font-family: vazirmatn; }")])
        self.assertIsNone(runner.extension_font_rule(info))

    def test_rule_for_another_font_is_rejected(self):
        info = root_info([adopted('html, body, * { font-family: inter !important; }')])
        self.assertIsNone(runner.extension_font_rule(info))

    def test_matching_is_case_insensitive(self):
        info = root_info([adopted("html, body, * { font-family: VazirMatn !IMPORTANT; }")])
        self.assertIsNotNone(runner.extension_font_rule(info))

    def test_rule_is_found_among_several_adopted_sheets(self):
        info = root_info(
            [
                adopted(":host { display: block; }"),
                adopted(EXTENSION_RULE),
            ]
        )
        self.assertEqual(runner.extension_font_rule(info), EXTENSION_RULE)

    def test_missing_key_is_tolerated(self):
        self.assertIsNone(runner.extension_font_rule(None))
        self.assertIsNone(runner.extension_font_rule({}))


class ComputedFontTests(unittest.TestCase):
    """The descendants' computed fonts are checked independently."""

    def test_all_descendants_styled(self):
        info = root_info(
            fonts={"p": "vazirmatn", "button": "vazirmatn", "input": "vazirmatn"}
        )
        ok, bad = runner.fonts_are_styled(info, ("p", "button", "input"))
        self.assertTrue(ok)
        self.assertEqual(bad, [])

    def test_one_wrong_descendant_fails_the_check(self):
        info = root_info(fonts={"p": "vazirmatn", "button": "Courier New"})
        ok, bad = runner.fonts_are_styled(info, ("p", "button"))
        self.assertFalse(ok)
        self.assertEqual(len(bad), 1)
        self.assertIn("button", bad[0])

    def test_missing_descendant_fails_the_check(self):
        info = root_info(fonts={"p": "vazirmatn", "button": None})
        ok, bad = runner.fonts_are_styled(info, ("p", "button"))
        self.assertFalse(ok)
        self.assertEqual(len(bad), 1)

    def test_host_inheritance_is_not_accepted(self):
        """A host that inherits Vazirmatn says nothing about the root."""
        info = root_info(host_font="vazirmatn", fonts={"p": "Courier New"})
        ok, _ = runner.fonts_are_styled(info, ("p",))
        self.assertFalse(ok)

    def test_extra_selectors_are_checked_separately(self):
        info = root_info(
            extra_fonts={"p.nested-deep": "vazirmatn", "p.other": "Georgia"}
        )
        ok, bad = runner.extra_fonts_styled(info, ("p.nested-deep", "p.other"))
        self.assertFalse(ok)
        self.assertEqual(len(bad), 1)
        self.assertIn("p.other", bad[0])

    def test_extra_selectors_all_good(self):
        info = root_info(extra_fonts={"p.nested-deep": "vazirmatn"})
        ok, bad = runner.extra_fonts_styled(info, ("p.nested-deep",))
        self.assertTrue(ok)
        self.assertEqual(bad, [])


class DescribeShadowTests(unittest.TestCase):
    """The report has to separate host-level inheritance from root styling."""

    def test_host_font_is_reported_separately(self):
        info = root_info(
            [adopted(EXTENSION_RULE)],
            fonts={"p": "vazirmatn"},
            host_font="vazirmatn",
        )
        text = runner.describe_shadow(info)
        self.assertIn("hostFont=", text)
        self.assertIn("extension font rule:", text)
        self.assertIn("adoptedStyleSheets=1", text)

    def test_error_is_reported(self):
        text = runner.describe_shadow({"error": "no open shadow root"})
        self.assertIn("ERROR", text)

    def test_missing_data_is_reported(self):
        self.assertIn("no data", runner.describe_shadow(None))


class WaitForShadowStyledTests(unittest.TestCase):
    """The polling helper waits for the rule *and* the rendered fonts."""

    def setUp(self):
        self._original = runner.shadow_root_info
        self._responses = []
        self._calls = []

    def tearDown(self):
        runner.shadow_root_info = self._original

    def _fake(self, responses):
        responses = list(responses)
        self._responses = responses

        def fake(page, path, extras=None):
            self._calls.append((tuple(path), tuple(extras or ())))
            if len(responses) > 1:
                return responses.pop(0)
            return responses[0]

        runner.shadow_root_info = fake

    def test_waits_until_the_fonts_are_right(self):
        self._fake([
            root_info([adopted(EXTENSION_RULE)], fonts={"p": "Georgia"}),
            root_info([adopted(EXTENSION_RULE)], fonts={"p": "vazirmatn"}),
        ])
        info = runner.wait_for_shadow_styled(
            None, ["#host"], timeout=2.0, interval=0.01, font_keys=("p",)
        )
        self.assertIsNotNone(info)
        self.assertEqual(info["fonts"]["p"], "vazirmatn")
        self.assertGreaterEqual(len(self._calls), 2)

    def test_gives_up_when_the_rule_is_missing(self):
        self._fake([root_info([], fonts={"p": "vazirmatn"})])
        info = runner.wait_for_shadow_styled(
            None, ["#host"], timeout=0.2, interval=0.01, font_keys=("p",)
        )
        self.assertIsNone(info)

    def test_gives_up_when_the_font_is_wrong(self):
        self._fake([
            root_info([adopted(EXTENSION_RULE)], fonts={"p": "Georgia"})
        ])
        info = runner.wait_for_shadow_styled(
            None, ["#host"], timeout=0.2, interval=0.01, font_keys=("p",)
        )
        self.assertIsNone(info)

    def test_error_result_is_not_treated_as_styled(self):
        self._fake([{"error": "no open shadow root"}])
        info = runner.wait_for_shadow_styled(
            None, ["#host"], timeout=0.2, interval=0.01
        )
        self.assertIsNone(info)


if __name__ == "__main__":
    unittest.main()
