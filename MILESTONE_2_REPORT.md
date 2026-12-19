# Font Changer — Milestone 2 Implementation Report

## Summary

Successfully implemented **Milestone 2: Shadow DOM & Dynamic Iframe Support** for the Font Changer browser extension.

The Node.js regression suite passes **47/47 tests**, covering Shadow DOM support, iframe handling, CSS injection, registry persistence, transaction recovery, concurrency, and lifecycle behaviour.

The implementation extends the existing font-injection architecture to support open Shadow DOM roots and dynamically created iframes while preserving the existing profile and rule-management functionality.

---

## Files Created

### Test Fixtures (`tests/fixtures/`)

| File | Purpose |
|------|---------|
| `shadow-dom-light.html` | Baseline light DOM only (no shadow roots) |
| `shadow-dom-existing.html` | Open shadow roots attached before extension loads |
| `shadow-dom-dynamic.html` | Shadow roots created after page load |
| `shadow-dom-closed.html` | Closed shadow root (explicitly unsupported) |
| `iframe-initial.html` | Iframes present at page load (same-origin + cross-origin) |
| `iframe-dynamic.html` | Dynamically appended iframes, navigation, removal, and nesting |
| `iframe-content.html` | Standalone same-origin iframe content |
| `cross-origin.html` | Cross-origin iframe content (port 8081) |
| `server.js` | Node.js HTTP server serving fixtures on ports 8080 and 8081 |
| `README.md` | Test instructions and verification checklist |
| `index.html` | Fixture index page |

### Core Implementation

| File | Description |
|------|-------------|
| `content-shadow.js` | **NEW** — Content script for Shadow DOM styling and dynamic iframe detection |
| `background.js` | **MODIFIED** — Integrated content-script communication and dynamic iframe handling |
| `manifest.json` | **MODIFIED** — Added content-script declaration with `all_frames: true` and `match_about_blank: true` |
| `test-registry.mjs` | **EXTENDED** — Added 19 new regression tests for Shadow DOM, iframe, and lifecycle logic |

---

## Architecture

### Shadow DOM Support (`content-shadow.js`)

**Discovery strategy:**

1. **Initial scan** — Traverses `document` and all discovered shadow trees for existing open shadow roots.
2. **MutationObserver** — Observes DOM changes for newly added shadow hosts.
3. **MAIN-world `attachShadow` hook** — Detects `attachShadow()` calls in the page context and notifies the isolated content script through `CustomEvent`.
4. **Nested traversal** — Recursively discovers nested open shadow roots.

**Styling strategy:**

- Uses **Constructable Stylesheets** (`CSSStyleSheet` and `adoptedStyleSheets`).
- Each shadow root receives an extension-owned stylesheet.
- Idempotent application: applying the same configuration does not create duplicate stylesheets.
- Clean removal: only the extension-owned stylesheet is removed; website stylesheets are preserved.
- CSS scoping is respected: an adopted stylesheet affects only its own shadow tree.

**Supported cases:**

- Existing open shadow roots.
- Dynamically created open shadow roots.
- Shadow roots attached to already-connected hosts.
- Nested open shadow roots.
- Multiple independent shadow roots.
- Dynamic elements inserted into already-styled roots.
- Profile switching updates all discovered roots.
- Disabled profile removes extension styles from tracked roots.

**Explicitly unsupported:**

- Closed shadow roots. They are intentionally unsupported because the extension cannot reliably access their internal contents.

### Dynamic Iframe Support

**Detection:**

- The content script is configured to run in all eligible frames.
- Each running content script can use a `MutationObserver` to detect iframe additions and removals in its own document.
- The content script sends `IFRAME_ADDED` and `IFRAME_REMOVED` messages to the background.
- The background uses `webNavigation.getAllFrames()` to discover frame IDs.

**Injection:**

- The background calls `injectFontStyles(tabId, frameId)` for frames that need styling.
- Existing transaction tracking and the durable registry are reused.
- Profile resolution uses the individual frame's hostname rather than blindly using the top-level tab's hostname.
- Cross-origin frames are handled independently and require the appropriate host permissions. The extension requests `<all_urls>`.

**Cleanup:**

- `webNavigation.onCommitted` handles frame navigation.
- `IFRAME_REMOVED` notifications allow the background to clean up orphaned registry entries.
- Setting `applyToIframes: false` removes iframe styles while keeping the main frame styled.

---

## Key Integration Points

### Background ↔ Content Script Communication

| Message | Direction | Purpose |
|---------|-----------|---------|
| `SHADOW_READY` | Content → Background | Content script initialized and requests its configuration |
| `APPLY_FONT_CONFIG` | Background → Content | Sends `fontCSS`, `fontFaceCSS`, and revision information to a frame |
| `REMOVE_FONT_CONFIG` | Background → Content | Removes Shadow DOM styles |
| `IFRAME_ADDED` | Content → Background | Reports a newly detected iframe |
| `IFRAME_REMOVED` | Content → Background | Reports an iframe removed from the DOM |
| `GET_SHADOW_STATUS` | Background → Content | Debugging: returns the number of styled roots |

### Durable Registry Integration

- Shadow DOM stylesheet configuration is coordinated with the background's per-frame `injectedCSS` Map.
- The same transaction states are used: `PENDING_FONT` → `PENDING_FACE` → `CONFIRMED`, with `REMOVING` for removal.
- Configuration revisions help identify stale operations.
- Recovery logic handles interrupted CSS injection and removal.
- Extension reload, update, and startup trigger reconciliation of the registry and existing tabs.

### CSP Compatibility

| Approach | CSP `style-src 'self'` | Notes |
|----------|------------------------|-------|
| `insertCSS` (light DOM) | Verified to work | Uses `origin: 'AUTHOR'` |
| `adoptedStyleSheets` (Shadow DOM) | Verified to work | Uses constructable stylesheets |
| DOM `<style>` insertion | Blocked under the tested policy | Not used by the extension |

**Verification:** Constructable stylesheets work in the tested restrictive CSP fixture. The fixture's own inline stylesheet remains blocked, demonstrating that its CSP was not weakened for the test.

---

## Test Results

### Automated Regression Tests (Node.js)

The Node.js suite reports **47 tests with zero failures**.

```text
✔ Registry Persistence Logic (3 tests)
✔ Transaction State Machine (1 test)
✔ CSS String Escaping (7 tests)
✔ Profile Revision Counter (3 tests)
✔ Recovery Logic (8 tests)
✔ Concurrency: Frame Mutex (2 tests)
✔ Stale Entry Policy (4 tests)
✔ Shadow DOM Logic (8 tests) — NEW
✔ Iframe Logic (6 tests) — NEW
✔ Profile and Lifecycle Integration (5 tests) — NEW
─────────────────────────────────────────
Total: 47 tests, 0 failures
```

### Browser Test Fixtures Ready

Start the fixture servers:

```bash
node tests/fixtures/server.js
```

The servers provide:

- **Main origin:** `http://localhost:8080/`
- **Cross-origin:** `http://localhost:8081/`

Load the extension unpacked from the project's root directory.

**Verification checklist:**

| Scenario | Fixture | Status |
|----------|---------|--------|
| Light DOM baseline | `shadow-dom-light.html` | Ready |
| Existing open shadow roots | `shadow-dom-existing.html` | Ready |
| Dynamic shadow roots | `shadow-dom-dynamic.html` | Ready |
| Closed shadow root (unsupported) | `shadow-dom-closed.html` | Ready |
| Initial iframes (same-origin and cross-origin) | `iframe-initial.html` | Ready |
| Dynamic iframes | `iframe-dynamic.html` | Ready |
| Cross-origin iframe styling | `cross-origin.html` (port 8081) | Ready |

---

## Manual Tests Required

Run these checks in Chrome with the extension loaded.

### 1. Shadow DOM

- [ ] Activate the Default profile on a page with open shadow roots; verify all accessible roots are styled.
- [ ] Attach a new open shadow root; verify it receives the font.
- [ ] Create nested open shadow roots; verify all are styled.
- [ ] Add dynamic light-DOM elements; verify they use the configured font.
- [ ] Switch profiles; verify all roots update.
- [ ] Activate the Disabled profile; verify all extension styles are removed.
- [ ] Verify that closed shadow roots remain unchanged.

### 2. Iframes

- [ ] Initial same-origin iframe receives the configured font.
- [ ] Initial cross-origin iframe receives the configured font.
- [ ] Dynamically appended iframe receives the configured font.
- [ ] Dynamically appended cross-origin iframe receives the configured font.
- [ ] `about:blank` iframe receives the configured font.
- [ ] Nested iframes receive the configured font.
- [ ] Frame navigation causes the new document to be styled.
- [ ] Frame removal cleans up its registry entry.
- [ ] `applyToIframes: false` removes iframe styles while retaining main-frame styling.
- [ ] Profile switching updates iframe styles.
- [ ] Disabled profile removes iframe styles.

### 3. Lifecycle

- [ ] Service-worker restart preserves the correct styling.
- [ ] Extension reload does not create duplicate styles.
- [ ] Extension update reconciles existing tabs.
- [ ] Browser restart with restored tabs reapplies the active profile.
- [ ] Rapid profile changes leave the latest configuration applied.

---

## Limitations & Known Issues

1. **Closed Shadow DOM** — Explicitly unsupported. The extension cannot reliably access closed shadow-root contents.

2. **MAIN-world hook** — Page scripts may interfere with the `attachShadow` hook. MutationObserver-based discovery provides a fallback for shadow hosts that become observable through DOM changes.

3. **about:blank iframes** — Content-script injection may depend on the parent frame's origin and the document lifecycle. `match_about_blank: true` enables matching for applicable inherited-origin frames.

4. **Cross-origin iframes** — Require host permissions. The extension requests `<all_urls>` to support these frames.

5. **CSP edge cases** — Constructable stylesheets work with the tested configuration in Chrome 102+. Additional restrictive-site testing is advisable.

6. **Frame ID correlation** — The background uses `webNavigation.getAllFrames()` to discover frame IDs after iframe notifications. A short delay between DOM insertion and frame discovery is possible.

---

## Configuration

The following content-script declaration is part of `manifest.json`:

```json
{
  "content_scripts": [
    {
      "matches": ["<all_urls>"],
      "js": ["content-shadow.js"],
      "run_at": "document_start",
      "all_frames": true,
      "match_about_blank": true
    }
  ]
}
```

**Minimum Chrome Version:** 102 (unchanged).

The implementation relies on `CSSStyleSheet`, `adoptedStyleSheets`, and `chrome.storage.session`.

---

## Next Steps (Milestone 3)

- Icon font preservation heuristics.
- Custom font source support (Google Fonts and local files).
- Per-element font controls.
- Performance optimization for large shadow trees.
- Expand and maintain automated real-browser coverage with Playwright.

---

*Generated: 2026-12-10*
