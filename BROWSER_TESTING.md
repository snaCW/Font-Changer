# Font Changer Milestone 2 — Browser Testing Guide

## Overview

The Node regression suite (`node --test test-registry.mjs`) passes **166 tests across 25 suites**. Those are **mocked** Chrome-API tests: they load the real `background.js` / `content-shadow.js` into a `node:vm` context, but they do not run a browser. They cover the core profile data model, validation, migration, import/export, rule matching, CSS generation and storage logic — the exact production functions the service worker uses.

**Real-browser testing is automated** by `tests/e2e_browser_test.py`, which loads the unpacked extension into Chromium via Playwright's persistent context, runs the iframe, Shadow DOM **and profile-management** fixtures, and asserts on the *computed font* in each frame, inside each open shadow root, and on the extension's own injection registry. Manual testing below is still useful for eyeballing behaviour, but it is no longer the only option.

**Profile Management 2.0** adds 29 new real-browser E2E tests covering:

- Profile CRUD (create, rename, duplicate, edit settings, delete)
- Built-in profile protection (Disabled, Default (Vazirmatn) cannot be deleted/edited)
- Favourite toggle, search/filter/sort
- Profile activation and cross-tab switching
- Website rules (add, edit, delete, exact vs wildcard precedence, disable/enable)
- Rule tester (shares production matching logic)
- Popup quick switching and current-site actions (add rule, disable, remove exception)
- Import/export/backup (single profile, multiple, full config, conflict resolution)
- Font library (custom entries, built-in web/system font distinction, templates)
- Browser-restart persistence and cross-surface sync updates

## Automated browser test (real Chromium)

From the project root:

```bash
.venv/bin/python tests/e2e_browser_test.py
```

The script:

- starts `node tests/fixtures/server.js` as a **child process it owns** (waits for ports 8080 **and** 8081, captures output, terminates it in cleanup);
- launches Chromium with `--load-extension=<project>` / `--disable-extensions-except=<project>` using the Playwright build already in `.venv` (nothing is downloaded);
- uses a throw-away temporary profile (`--user-data-dir` + a redirected `XDG_CONFIG_HOME`), so the normal Chrome profile is never touched;
- uses `--host-resolver-rules="MAP example.test 127.0.0.1, MAP *.example.test 127.0.0.1"` so the rule tests get real, distinct hostnames (`example.test`, `shop.example.test`, `blog.example.test`) without touching `/etc/hosts`;
- configures the extension through the real storage API (`chrome.storage.sync`: active profile `default`, `autoLoadFonts: true`, `applyToIframes: true`) and verifies the background picked the values up before testing;
- retrieves the service worker (and therefore the extension ID) dynamically;
- runs **18 iframe/Shadow DOM tests + 29 profile-management tests** in that one browser session;
- prints `PASS` / `FAIL` / `BLOCKED` per test plus browser version, Playwright version, console output, frame IDs/URLs, shadow-root inspection dumps and registry state.

Options: `--headed`, `--keep-profile`, `--time`, `--json <path>`.

> **Sandbox note:** Chromium creates a Unix-domain socket for its process-singleton lock. If the environment blocks `AF_UNIX` sockets, Chromium dies with
> `process_singleton_posix.cc: Check failed: . socket() failed: Operation not permitted`.
> Run the script outside such a sandbox (or use the `dangerouslyDisableSandbox: true` Playwright option).

## Critical-error detection (errors fail tests, they are not just printed)

A green browser run is only meaningful if the runner would actually have
noticed a failure. The suite therefore treats certain extension errors as
**critical**: if one occurs while a test is running, that test is forced to
`FAIL` even when its font and registry assertions passed, and the complete
error details are appended to the failure report.

| Concern | Where it lives |
|---------|----------------|
| Classifier + attribution + result logic (standard library only) | `tests/e2e_diagnostics.py` |
| Regression tests for the above (25 cases, `unittest`) | `tests/test_e2e_diagnostics.py` |
| Playwright capture, per-test windows, suite-wide check | `tests/e2e_browser_test.py` |
| Real-browser proof that the detector fires (6 checks) | `tests/e2e_harness_selftest.py` |

```bash
.venv/bin/python tests/test_e2e_diagnostics.py     # 25 classifier/result tests
.venv/bin/python tests/e2e_harness_selftest.py     # 6 checks in a real browser
```

### Extension errors vs. ordinary webpage errors

Errors are separated by **origin**, never by text alone:

| Origin | Examples | Critical? |
|--------|----------|-----------|
| `extension` | service-worker console errors/exceptions, anything served from `chrome-extension://<discovered-id>/` | yes, when a rule matches |
| `other-extension` | a different extension's resource | no |
| `fixture-page` | `localhost:8080` / `localhost:8081`, ordinary page JS errors | **no** — a broken fixture must not fail an extension test |
| `unknown` | origin could not be confirmed | yes when a rule matches, and the report says the origin was unconfirmed |

A fixture page that prints `Cannot access contents of the page` verbatim is
still a *webpage* error and does not fail the extension suite.

### Critical error classes

`tests/e2e_diagnostics.py` holds the rules in `DEFAULT_RULES`; adding a class
means appending a `CriticalErrorRule` (named, with case-insensitive regex
patterns) — no changes to the runner are needed.

| Rule | Matches |
|------|---------|
| `host_permission_denied` | `Cannot access contents of the page`, `Extension manifest must request permission…` |
| `font_face_cleanup_scope` | `finalFontFaceCSS is not defined`, `Cannot access 'finalFontFaceCSS' before initialization` |

The patterns are resilient to capitalisation, stack-trace formatting and small
wording variations around the error text.

### Per-test windows and the final suite-wide check

Each test opens a **diagnostic window** (`diag.mark(name)`) before it starts
and closes it when it finishes. Errors captured inside the window are
attributed to that test; errors captured before the baseline are *not* blamed
on the test that follows. After the last test the windows stay closed, so an
asynchronous service-worker error that arrives late belongs to no test — the
final **suite-wide check** scans for those and fails the run if any critical
error is not already accounted for by a failed test.

### Playwright channel notes

- `context.on("weberror", …)` is the working context-level channel for
  uncaught exceptions and carries the source URL, line and column.
  `context.on("pageerror", …)` **never fires on a `BrowserContext`** in
  Playwright 1.64 (only `page.on("pageerror")` exists), so it is kept merely
  as a legacy fallback.
- Playwright's Chromium backend hooks `Runtime.consoleAPICalled` for service
  workers but **not** `Runtime.exceptionThrown`, so an *uncaught* exception in
  the extension's service worker is never delivered to the client. To close
  that gap the runner installs a forwarder inside the running worker
  (`sw.evaluate`) that re-reports uncaught errors and unhandled rejections via
  `console.error` — the one channel Playwright does deliver for workers. This is
  **test instrumentation only**: it changes no file in the extension, and it
  is re-installed before every test because an MV3 worker restart drops it.

## Automated Shadow DOM coverage (real Chromium)

Eight Shadow DOM tests run in the same browser session as the iframe tests
(one launcher, one throw-away profile, one fixture server). They use these
fixtures: `shadow-dom-existing.html`, `shadow-dom-dynamic.html`,
`shadow-existing-host.html`, `shadow-early-notify.html`,
`shadow-dom-closed.html` and `csp-style-src.html`.

| # | Test | What it verifies |
|---|------|------------------|
| A | existing open roots | `#shadow-host-1/2/3` are discovered; the extension's rule is **adopted**; paragraphs, **buttons and inputs** use Vazirmatn; the result survives a tab switch and a navigate-away-and-back |
| B | dynamically attached roots | a root attached to a brand-new host and a root attached to an already-connected host are styled **immediately** — no tab switch, reload or later rescan |
| C | already-connected hosts | `shadow-existing-host.html`: Host 1, Host 2 (incl. **slotted** content) and Host 3's **nested** root; host-level inheritance is explicitly *not* accepted as evidence |
| D | early and late notifications | the two roots the fixture's own script attaches **and** the root created by clicking *Attach Late Shadow Root*; the page's own `<style>` inside each root stays intact |
| E | handshake synchronisation | the MAIN-world hook installs exactly once, the isolated script acknowledges, no handshake loop, no notification is lost, over **three fresh navigations** |
| F | nested open roots | each nested open root carries its **own** adopted stylesheet; the **innermost** `p` and `p.nested-deep` (inline `Courier New`) are checked, not just the outer host — statically and dynamically created |
| G | CSP `style-src 'self'` | the constructable stylesheet still works under the restrictive CSP; the fixture's CSP is **not** weakened — its own inline `<style>` is verified to be blocked |
| H | closed shadow root (negative) | the page keeps running, the closed root is *not* reachable and is never inspected, no extension exception is raised, and the open root on the same page is still styled |

### What counts as evidence

For every accessible **open** shadow root the runner collects three
independent pieces of evidence:

1. `shadowRoot.adoptedStyleSheets`;
2. the CSS rules inside those sheets — the test looks for the extension's own
   `html, body, * { font-family: vazirmatn !important; }` rule, *not* for
   "some stylesheet is present" (a page may adopt stylesheets of its own);
3. the **computed** `font-family` of the root's real descendants —
   paragraphs, buttons, inputs, slotted elements and nested-root descendants
   are each checked independently.

The host element's own font is recorded for the report but is never used as
the assertion: a host that merely inherits Vazirmatn from the light DOM
proves nothing about the shadow root.

`page.evaluate()` runs in the page's MAIN world, but constructable
stylesheets live on the shared DOM node, so the MAIN world can read both
`adoptedStyleSheets` and the `cssRules` of a sheet the ISOLATED-world
content script created.

### The MAIN-world observer

The handshake test installs a small observer through
`page.add_init_script()` — it runs before any page script. It records the
extension's handshake events (`font-changer-shadow-hook-installed`,
`-ready`, `-ack`, `-root-attached`), every `attachShadow()` call and whether
the extension's hook was installed at that moment. It also attaches **one**
shadow root *inside* the init script, i.e. before any page script and before
the extension's hook exists, and only attaches it to the document later. That
root is therefore never notified about — it has to be picked up by the
content script's mutation observer instead, which is exactly the "lost
notification" fallback the extension has to survive.

## Profile Data Model

### Profile schema (version 3)

```json
{
  "id": "profile_mxr620bi_1_l8b388",
  "name": "Reading",
  "description": "Long-form friendly serif",
  "defaultFont": "Georgia",
  "rules": [],
  "icon": "📖",
  "color": "#8b5cf6",
  "favorite": false,
  "builtin": false,
  "createdAt": 1735689600000,
  "updatedAt": 1735689600000,
  "template": "reading",
  "schemaVersion": 3
}
```

| Field | Type | Notes |
|-------|------|-------|
| `id` | string | Stable across restarts and sync. Generated **once** at creation, never regenerated on load. |
| `name` | string | 1–50 chars, unique case-insensitively |
| `description` | string | 0–200 chars |
| `defaultFont` | string | Font family name; empty means "no font" |
| `rules` | array | Website rules, see below |
| `icon` | string | Emoji, optional |
| `color` | string | Hex colour `#rrggbb`, optional |
| `favorite` | boolean | Pinned in the popup and the favourites filter |
| `builtin` | boolean | `true` for Disabled and Default (Vazirmatn) — protected |
| `createdAt` | number | Epoch ms |
| `updatedAt` | number | Epoch ms |
| `template` | string \| null | Template id the profile was created from |
| `schemaVersion` | number | `3` for the current schema |

### Rule schema

```json
{
  "id": "rule_mxr9jnj_p_icsb2n",
  "hostname": "*.example.com",
  "font": "Courier New",
  "action": "font",
  "enabled": true,
  "description": "",
  "createdAt": 1735689600000,
  "updatedAt": 1735689600000
}
```

`action` is either `font` (apply `font`) or `disable` (turn font styling off for that site).

### Built-in profiles

| Id | Name | Default font | Behaviour |
|----|------|--------------|-----------|
| `disabled` | Disabled | — | Turns the extension off for every site |
| `default` | Default (Vazirmatn) | `vazirmatn` | Applies the Vazirmatn web font to every site |

Built-in profiles **cannot be deleted or overwritten by an import**. They can be duplicated into an editable custom profile — the copy is a normal custom profile with a new id and a unique name.

## Rule Matching Semantics

`resolveRuleForHostname(profile, hostname)` in `profile-core.js` is the single production matcher. The Options rule tester calls the **same function**, so the preview can never drift from reality.

### Hostname normalisation

- Lower-cased
- Leading `www.` is **not** stripped (an explicit rule for `www.example.com` is distinct)
- Trailing dot removed
- Port and path ignored

### Pattern kinds

| Pattern | Matches |
|---------|---------|
| `example.com` | `example.com` **and** every subdomain (`shop.example.com`, `a.b.example.com`) |
| `*.example.com` | `example.com` **and** every subdomain |
| `shop.example.com` | `shop.example.com` only |

### Precedence (highest first)

1. **Exact** hostname match — score 3
2. **Wildcard** pattern (`*.example.com`) — score 2
3. **Parent domain** match (bare `example.com` matching a subdomain) — score 1

Ties are broken by the longer pattern, then by the order the rules appear in the profile. A broad wildcard therefore **never** overrides a more specific exact-domain rule.

### Disabled rules

A rule with `enabled: false` never participates in matching. An enabled rule with `action: "disable"` wins the match and **removes** the font styling for that site.

### Result

```js
{ font, rule, reason, usesDefault, matched, disabled }
```

## Import / Export Formats

### Profile export (`kind: "profiles"`)

```json
{
  "format": "font-changer-profiles",
  "kind": "profiles",
  "version": 3,
  "schemaVersion": 3,
  "exportedAt": 1735689600000,
  "profiles": { "<id>": { /* profile object */ } }
}
```

### Full backup (`kind: "backup"`)

```json
{
  "format": "font-changer-profiles",
  "kind": "backup",
  "version": 3,
  "schemaVersion": 3,
  "exportedAt": 1735689600000,
  "profiles": { "<id>": { /* profile object */ } },
  "settings": { "autoLoadFonts": true, "applyToIframes": true },
  "fontLibrary": [{ "id": "…", "name": "Iosevka" }],
  "activeProfileId": "default"
}
```

### Import safety

- The **whole file** is validated before anything is written. A single invalid field rejects the entire import.
- Schema version and field types are checked; unexpected properties are rejected.
- Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) are rejected.
- Font names, rules, ids and metadata are all validated.
- Files over **100 KB** are rejected with a clear message.
- Built-in profiles are never replaced, whatever the resolution says.
- If validation fails, the existing configuration is left completely untouched — no partial updates.

### Conflict resolution

When an imported profile's id **or** name already exists, the import preview offers three choices:

| Choice | Effect |
|--------|--------|
| **Skip** | The imported profile is ignored (the default for conflicts) |
| **Rename** | The imported profile is added under a new id and a unique name (`Existing` → `Existing (2)`) |
| **Replace** | The existing profile is overwritten by the imported one, keeping its id |

## Storage and Migration

### Keys

| Key | Contents |
|-----|----------|
| `fontChangerProfiles` | Legacy single-item profile map (read for backwards compatibility, migrated on start) |
| `fontChangerProfiles:0`, `:1`, … | Chunked profile map (the current layout) |
| `fontChangerActiveProfile` | Id of the active profile |
| `fontChangerSettings` | `{ autoLoadFonts, applyToIframes }` |
| `fontChangerFontLibrary` | User-defined font names |

### Why chunked storage

`chrome.storage.sync` caps a **single item** at 8 KB. A profile map in one item therefore topped out at roughly sixteen profiles. The map is now split across `fontChangerProfiles:N` items of at most 7 KB each. The legacy `fontChangerProfiles` key is still read on start and only removed once the chunked write has succeeded, so existing installs keep their data.

### Migration behaviour

- `migrateStoredState()` merges the legacy item and all chunks, then brings every profile up to the current schema version.
- Missing optional fields are filled with defaults (icon `""`, colour `""`, `favorite: false`, `template: null`, timestamps).
- Legacy rule objects without `enabled`/`description`/`action` are upgraded to the current shape.
- **Ids are never regenerated** during migration — a profile keeps its id across the upgrade.
- The active profile id is validated after migration; if it no longer exists, the extension falls back to `default`.

### Quotas

`chrome.storage.sync` allows 102,400 bytes in total and 8,192 bytes per item. The extension checks the projected usage (including key overhead) **before** writing and reports a clear error if the configuration would not fit. The existing configuration is left untouched when a quota error occurs.

## Manual browser testing

## Prerequisites

1. Chrome browser (version 102+)
2. Extension loaded unpacked from the project root directory
3. Test fixture servers running on ports 8080 and 8081

> The **"Apply to iframes"** option is **off by default** (`applyToIframes: false`).
> Without it, dynamically added iframes are never styled and keep their own font
> (e.g. Times New Roman). Enable it in the extension options before testing
> the iframe fixtures.

## Quick Start

### 1. Start Test Fixture Servers

From the project root:

```bash
node tests/fixtures/server.js
```

This starts two servers:

- **Main origin**: http://localhost:8080/ (test fixtures)
- **Cross-origin**: http://localhost:8081/ (cross-origin iframe content)

### 2. Load Extension in Chrome

1. Open `chrome://extensions/`
2. Enable "Developer mode" (top right)
3. Click "Load unpacked"
4. Select the project's root directory
5. Pin the extension for easy access

### 3. Configure Extension

1. Click the extension icon → Options
2. Enable "Apply to iframes" for iframe tests
3. Activate "Default (Vazirmatn)" profile

## Test Fixtures (17 files)

### Shadow DOM Fixtures

| Fixture | URL | Description |
|---------|-----|-------------|
| `shadow-dom-light.html` | http://localhost:8080/shadow-dom-light.html | Light DOM only (baseline) |
| `shadow-dom-existing.html` | http://localhost:8080/shadow-dom-existing.html | Open shadow roots attached before extension loads |
| `shadow-dom-dynamic.html` | http://localhost:8080/shadow-dom-dynamic.html | Shadow roots created after page load |
| `shadow-dom-closed.html` | http://localhost:8080/shadow-dom-closed.html | Closed shadow root (unsupported) |
| `shadow-existing-host.html` | http://localhost:8080/shadow-existing-host.html | Attach shadow root to already-connected host (MAIN-world hook) |
| `shadow-early-notify.html` | http://localhost:8080/shadow-early-notify.html | attachShadow called before content script ready (handshake) |

### CSP Compatibility Fixtures

| Fixture | URL | Description |
|---------|-----|-------------|
| `csp-script-src.html` | http://localhost:8080/csp-script-src.html | Strict `script-src 'self'` - MAIN-world hook works |
| `csp-style-src.html` | http://localhost:8080/csp-style-src.html | Strict `style-src 'self'` - adoptedStyleSheets bypasses CSP |

### Iframe Fixtures

| Fixture | URL | Description |
|---------|-----|-------------|
| `iframe-initial.html` | http://localhost:8080/iframe-initial.html | Iframes present at page load |
| `iframe-dynamic.html` | http://localhost:8080/iframe-dynamic.html | Dynamic iframes appended after load |
| `iframe-content.html` | http://localhost:8080/iframe-content.html | Standalone iframe content (same origin) |
| `iframe-srcdoc.html` | http://localhost:8080/iframe-srcdoc.html | srcdoc iframes with shadow roots |
| `iframe-multi-host.html` | http://localhost:8080/iframe-multi-host.html | Multiple hostnames (localhost vs 127.0.0.1) |
| `iframe-exception.html` | http://localhost:8080/iframe-exception.html | Frame-specific exception rules |

### Cross-Origin Fixture

| Fixture | URL | Description |
|---------|-----|-------------|
| `cross-origin.html` | http://localhost:8081/cross-origin.html | Cross-origin iframe content (requires both servers) |

### Lifecycle/Stress Fixture

| Fixture | URL | Description |
|---------|-----|-------------|
| `rapid-profile.html` | http://localhost:8080/rapid-profile.html | Rapid profile changes during frame init |

## Test Procedures (46 total)

### Profile Management Tests (29 automated)

These run automatically in the same browser session as the iframe/Shadow DOM tests.

| # | Test | What it verifies |
|---|------|------------------|
| 1 | Extension configuration | Extension settings applied, active profile `default` |
| 2 | Create profile | New profile appears in list, stored in sync, editor opens |
| 3 | Rename profile | Name changes, id stable, stored state updated |
| 4 | Duplicate profile | Deep copy — editing copy doesn't affect original |
| 5 | Edit settings | Icon, color, default font, description saved |
| 6 | Delete custom profile | Confirmation dialog, profile removed from list and storage |
| 7 | Built-in protection | Disabled and Default (Vazirmatn) cannot be edited/deleted; duplicate is custom |
| 8 | Favourite toggle | Star persists in storage, filter shows favourites |
| 9 | Search/filter/sort | By name/description, custom/built-in/favourite, name/created/modified/favourite |
| 10 | Activate profile | Page font changes to profile's default font |
| 11 | Switch updates all tabs | Profile change applies to every open frame, not just active tab |
| 12 | Add/edit/delete rule | Rule appears in editor, renders on target host |
| 13 | Exact beats wildcard | `shop.example.test` rule wins over `*.example.test` |
| 14 | Disable/enable rule | Disabled rule skipped; re-enabled rule applies again |
| 15 | Rule tester = production | Tester output matches `resolveRuleForHostname` exactly |
| 16 | Overlap warning | Warning shown before saving conflicting rules |
| 17 | Popup switch profile | Active profile badge, font on page updates |
| 18 | Popup current-site rule | Add rule for active tab's hostname, page updates |
| 19 | Popup disable/remove | Disable → `disable` action; Remove → rule deleted |
| 20 | Popup internal page | chrome:// URLs show "cannot be modified" message |
| 21 | Import profile | File → preview → import → profile appears |
| 22 | Import conflict rename | Same name → rename creates "Existing (2)" |
| 23 | Malformed import rejected | Invalid JSON/structure → error, no data changed |
| 24 | Oversized import rejected | >100 KB → error, no data changed |
| 25 | Export + reimport | Exported file imports back with same data |
| 26 | Full backup restore | Restore profiles + settings + font library + active profile |
| 27 | Font library + template | Add custom font, create profile from Coding template, set custom font as default |
| 28 | Browser restart persistence | Profile survives full browser restart with same id |
| 29 | Sync updates both surfaces | `chrome.storage.sync.set` from another device updates Options and Popup |

---

### 1. Baseline — Light DOM Only

1. Open http://localhost:8080/shadow-dom-light.html
2. Activate "Default (Vazirmatn)" profile
3. Verify: All text (headings, paragraphs, buttons, inputs) uses Vazirmatn
4. Click "Add Paragraph" / "Add Button" → new elements should also use Vazirmatn

### 2. Existing Open Shadow Roots

1. Open http://localhost:8080/shadow-dom-existing.html
2. Activate "Default (Vazirmatn)" profile
3. Verify: Light DOM text uses Vazirmatn
4. Verify: All 3 shadow roots' content uses Vazirmatn (including nested)
5. Verify: Inline `font-family: 'Courier New'` overridden by extension's `!important`

### 3. Dynamic Shadow Roots

1. Open http://localhost:8080/shadow-dom-dynamic.html
2. Activate "Default (Vazirmatn)" profile
3. Click "Create Shadow Root on New Host" → new root should use Vazirmatn
4. Click "Attach Shadow Root to Existing Host" → late-attached root should use Vazirmatn
5. Click "Create Nested Shadow Root" → nested root should use Vazirmatn
6. Click "Create Multiple Independent Roots" → all 3 should use Vazirmatn
7. Click "Add Element to Already-Styled Root" → new paragraph should use Vazirmatn

### 4. Closed Shadow Root (Unsupported)

1. Open http://localhost:8080/shadow-dom-closed.html
2. Activate "Default (Vazirmatn)" profile
3. Verify: Light DOM and open shadow root use Vazirmatn
4. Verify: Closed shadow root content **unchanged** (Courier New, red)
5. Verify: Nested closed root inside open root **unchanged**

### 5. Attach to Existing Host (MAIN-world hook test)

1. Open http://localhost:8080/shadow-existing-host.html
2. Activate "Default (Vazirmatn)" profile
3. Click "Attach Shadow to Host 1" → root should use Vazirmatn
4. Click "Attach Shadow to Host 2" → root with slotted content should use Vazirmatn (slotted content too)
5. Click "Attach Nested Shadow to Host 3" → both outer and nested should use Vazirmatn

### 6. Early Notification Handshake

1. Open http://localhost:8080/shadow-early-notify.html
2. Activate "Default (Vazirmatn)" profile
3. Verify: Both early shadow roots (attached at script execution) use Vazirmatn
4. Click "Attach Late Shadow Root" → late root should also use Vazirmatn

### 7. CSP — Strict script-src

1. Open http://localhost:8080/csp-script-src.html
2. Activate "Default (Vazirmatn)" profile
3. Verify: Light DOM uses Vazirmatn
4. Verify: Shadow roots (existing + dynamic) use Vazirmatn
5. Click "Create Dynamic Shadow Root" → new root should use Vazirmatn

### 8. CSP — Strict style-src

1. Open http://localhost:8080/csp-style-src.html
2. Activate "Default (Vazirmatn)" profile
3. Verify: Light DOM uses Vazirmatn (insertCSS bypasses CSP)
4. Verify: Shadow roots use Vazirmatn (adoptedStyleSheets bypasses CSP)
5. Click "Create Dynamic Shadow Root" → new root should use Vazirmatn

### 9. Initial Iframes (applyToIframes: true)

1. Open extension options → Enable "Apply to iframes"
2. Open http://localhost:8080/iframe-initial.html
3. Activate "Default (Vazirmatn)" profile
4. Verify: Parent page uses Vazirmatn
5. Verify: Same-origin iframe uses Vazirmatn
6. Verify: Cross-origin iframe (port 8081) uses Vazirmatn

### 10. Dynamic Iframes

1. Open http://localhost:8080/iframe-dynamic.html
2. Activate "Default (Vazirmatn)" profile
3. Click "Add Same-Origin Iframe" → new iframe uses Vazirmatn
4. Click "Add Cross-Origin Iframe" → new cross-origin iframe uses Vazirmatn
5. Click "Add about:blank Iframe" → about:blank iframe uses Vazirmatn
6. Click "Add Nested Iframe" → nested iframe uses Vazirmatn
7. Click "Navigate First Iframe" → navigated iframe updates to new content's font
8. Click "Remove Last Iframe" → removed iframe's registry state cleaned up

### 11. srcdoc Iframes

1. Open http://localhost:8080/iframe-srcdoc.html
2. Activate "Default (Vazirmatn)" profile
3. Verify: Static srcdoc iframe content uses Vazirmatn
4. Verify: Shadow root in static srcdoc uses Vazirmatn
5. Click "Create Dynamic srcdoc Iframe" → new iframe uses Vazirmatn
6. Click "Create srcdoc Iframe with Shadow Root" → shadow root uses Vazirmatn

### 12. Multiple Hostnames (localhost vs 127.0.0.1)

1. Configure exception rule for `127.0.0.1` in options (different font from default)
2. Open http://localhost:8080/iframe-multi-host.html
3. Activate "Default (Vazirmatn)" profile
4. Verify: Main frame (localhost) uses DEFAULT font
5. Verify: 127.0.0.1 iframes use EXCEPTION font
6. Verify: localhost iframes use DEFAULT font

### 13. Frame-Specific Exception Rules

1. Configure exception rule for `127.0.0.1` in options
2. Open http://localhost:8080/iframe-exception.html
3. Activate "Default (Vazirmatn)" profile
4. Verify: Main frame uses DEFAULT font
5. Verify: Cross-origin iframe (127.0.0.1) uses EXCEPTION font
6. Verify: Same-origin iframe uses DEFAULT font

### 14. Iframe Toggle Off

1. Open http://localhost:8080/iframe-initial.html with profile active
2. Open options → Disable "Apply to iframes"
3. Verify: Parent page still uses Vazirmatn
4. Verify: Iframe content reverts to original fonts

### 15. Profile Switching

1. Open any test page with "Default (Vazirmatn)" active
2. Create a custom profile in options with different font (e.g., Inter)
3. Switch to custom profile → all styled content (light DOM, shadow roots, iframes) updates
4. Switch to "Disabled" → all extension styles removed

### 16. Rapid Profile Changes During Frame Init

1. Open http://localhost:8080/rapid-profile.html
2. Rapidly switch profiles in extension popup (Disabled → Default → Custom → Default)
3. Verify: Latest profile wins; no duplicate styles; log shows changes

### 17. Service Worker Restart

1. Open test page with profile active
2. Go to `chrome://extensions/` → Click refresh button on Font Changer extension
3. Verify: All styling persists correctly after SW restart

### 18. Extension Reload

1. Open test page with profile active
2. Go to `chrome://extensions/` → Click reload (circular arrow) on Font Changer
3. Verify: No duplicate styles, all content correctly styled

## Verification Checklist

### Shadow DOM

- [ ] Light DOM elements styled
- [ ] Existing open shadow roots styled
- [ ] Dynamically created open shadow roots styled
- [ ] Nested open shadow roots styled
- [ ] Multiple independent shadow roots styled
- [ ] Dynamic elements added to styled roots inherit font
- [ ] Closed shadow roots NOT styled (expected)
- [ ] Profile change updates all roots
- [ ] Disabled profile removes all root styles
- [ ] Shadow root attached to existing host styled (MAIN-world hook)
- [ ] Early attachShadow before content script ready handled (handshake)
- [ ] :host element styled
- [ ] ::slotted(*) content styled
- [ ] Nested custom element hosts styled

### CSP Compatibility

- [ ] Strict script-src 'self' — MAIN-world hook works (no inline script)
- [ ] Strict style-src 'self' — Light DOM insertCSS bypasses CSP
- [ ] Strict style-src 'self' — Shadow DOM adoptedStyleSheets bypasses CSP

### Iframes

- [ ] Initial same-origin iframes styled
- [ ] Initial cross-origin iframes styled
- [ ] Dynamically appended same-origin iframes styled
- [ ] Dynamically appended cross-origin iframes styled
- [ ] about:blank iframes styled
- [ ] srcdoc iframes styled
- [ ] Nested iframes styled
- [ ] Frame navigation updates styling
- [ ] Frame removal cleans registry
- [ ] applyToIframes=false removes iframe styles, keeps main frame
- [ ] Profile change updates iframe styles
- [ ] Disabled profile removes iframe styles
- [ ] SW restart preserves iframe styling
- [ ] Extension reload preserves iframe styling
- [ ] Multiple hostnames — exception matches FRAME hostname
- [ ] Frame-specific exception — frame gets exception font, main gets default

### Cross-Origin

- [ ] Cross-origin iframe receives font (requires `<all_urls>` permission)
- [ ] Cross-origin iframe profile switching works
- [ ] Cross-origin iframe cleanup on navigation

### Lifecycle

- [ ] Rapid profile changes — latest wins, no duplicates
- [ ] SW restart — all styling persists
- [ ] Extension reload — no duplicate styles

## Debugging

Open DevTools on the test page and check:

- Console for `[Font Changer]` logs
- Elements panel → look for injected stylesheets (Author origin)
- Application tab → Storage → Local Storage → `fontChangerInjectedRegistryDurable`

## Known Limitations

1. **Closed shadow roots**: Cannot be penetrated — explicit design decision.
   The automated suite verifies that a closed root stays unreachable, that
   the page keeps running and that the extension raises no exception; it does
   **not** claim that the content inside a closed root receives Vazirmatn.

2. **CSP with `style-src 'self'`**: `insertCSS` with `origin: 'AUTHOR'` and
   constructable stylesheets bypass the CSP, but verify on restrictive sites.
   The CSP fixture's *own* inline `<style>` is (correctly) blocked.

3. **about:blank iframes**: May need explicit navigation to trigger content script.

4. **Top-level `about:blank` is not covered by the host permission.** An
   `about:blank` **iframe** inherits the parent's origin and is styled
   normally (the automated suite verifies this). A **top-level** `about:blank`
   tab does not: `<all_urls>` does not match it, so the background's
   `insertCSS` is refused by Chrome with *"Cannot access contents of the
   page. Extension manifest must request permission to access the respective
   host."* The extension catches the refusal, cleans up its registry entry
   and keeps working, but the refusal is logged as a hard error — and the
   critical-error detector correctly treats it as one. The Shadow DOM tests
   therefore navigate away to another fixture page on the same origin rather
   than to `about:blank`.

5. **Cross-origin iframes**: Require host permission; extension has `<all_urls>` so should work.

6. **Shadow DOM styling**: Uses `adoptedStyleSheets` / direct stylesheet insertion; verify under strict CSP.

7. **attachShadow on connected host**: Detected by MAIN-world hook; without it, detected on next profile change/re-scan.

8. **Only one script-execution order is reachable in Chromium.** Chromium
   injects the extension's `document_start` content scripts *before* any page
   script runs, so in every observed load the order was
   `hook-ready → hook-installed → hook-ready → hook-ack` — the isolated
   content script always spoke first. The reverse order
   (MAIN-world hook first, isolated script second) could **not** be
   deterministically produced in the real browser, so it is **not** covered
   by the automated suite; the suite reports the order it actually observed
   instead of assuming one.

## Regression Test Results

### Node — mocked Chrome-API suite (166 tests across 25 suites)

Run with:

```bash
node --test test-registry.mjs
```

These load the real `background.js` / `content-shadow.js` into a `node:vm`
context; they do **not** run a browser. They cover:

- Profile CRUD, validation, migration, schema versioning
- Deep duplication, unique name generation, built-in protection
- Rule CRUD, exact/wildcard precedence, disable/enable, overlap detection
- CSS generation for profile settings (icon, color, default font)
- Import/export formats, conflict resolution (skip/rename/replace)
- Chunked storage layout, quota checking, legacy migration
- Concurrent mutation serialisation, active-profile fallback
- Font library management (custom entries, built-in web/system font distinction)
- Template application (creates independent custom profiles)

### Python — diagnostic classifier + Shadow DOM assertion suites (47 tests, standard library only)

Run with:

```bash
.venv/bin/python -m unittest discover -s tests
```

(or `.venv/bin/python tests/test_e2e_diagnostics.py` for the classifier alone)

| File | Tests | Covers |
|------|-------|--------|
| `tests/test_e2e_diagnostics.py` | 25 | the critical-error classifier (what counts as a critical extension error) and the result logic (how a critical error changes the final test result, how the baseline attributes errors to tests, how the suite-wide check catches asynchronous errors) |
| `tests/test_e2e_shadow_helpers.py` | 22 | the Shadow DOM decision logic: an adopted sheet only counts when it contains the extension's own `font-family: vazirmatn !important` rule, each descendant kind is checked independently, and host-level inheritance is never accepted as evidence |

`tests/test_e2e_shadow_helpers.py` imports the Playwright-backed runner, so it
is skipped automatically when Playwright is not installed (the module is
still discovered by `unittest discover`).

### Real browser — 46 entries (run twice)

Run with:

```bash
.venv/bin/python tests/e2e_browser_test.py
```

1 extension-configuration check + 8 iframe tests + 8 Shadow DOM tests + 29
profile-management tests + 1 suite-wide critical-error check. Each entry
reports `PASS` / `FAIL` / `BLOCKED`. A `FAIL` caused by a critical extension
error prints the full error text, its source URL, line/column and the test
it was attributed to.

Verified against **Chromium 156.0.8078.4** (Playwright 1.64.0, bundled
browser — nothing is downloaded).
