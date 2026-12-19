# Font Changer Milestone 2 — Test Fixtures

## Quick Start

```bash
# Start both servers (main on 8080, cross-origin on 8081)
node tests/fixtures/server.js

# Or start only the cross-origin server on 8081
node tests/fixtures/server.js 8081
```

Then open in Chrome:

- **Main origin**: http://localhost:8080/
- **Cross-origin**: http://localhost:8081/cross-origin.html

The fixture servers bind to loopback interfaces only and are intended for local development and testing.

## Load the Extension

1. Open `chrome://extensions/`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked**.
4. Select the **Font Changer project root directory**.
5. Pin the extension for easy access.

## Test Matrix

### Shadow DOM Tests

| Fixture | Description | Expected Behavior |
|---|---|---|
| `shadow-dom-light.html` | Light DOM only (baseline) | All text receives the extension font |
| `shadow-dom-existing.html` | Open shadow roots attached before extension loads | All open shadow roots receive the extension font |
| `shadow-dom-dynamic.html` | Shadow roots created after page load | New roots receive the font; added elements in styled roots receive the font |
| `shadow-dom-closed.html` | Closed shadow root | **NOT SUPPORTED** — content inside closed roots remains unchanged |
| `shadow-existing-host.html` | Attach a shadow root to an already-connected host | MAIN-world hook catches `attachShadow`; root receives the font |
| `shadow-early-notify.html` | `attachShadow` called before the content script is ready | Handshake queues notification and delivers it when ready |

### CSP Compatibility Tests

| Fixture | Description | Expected Behavior |
|---|---|---|
| `csp-script-src.html` | Strict `script-src 'self'` | MAIN-world hook works (registered via `registerContentScripts`, not an inline script) |
| `csp-style-src.html` | Strict `style-src 'self'` | `adoptedStyleSheets` is used for Shadow DOM styling |

### Iframe Tests

| Fixture | Description | Expected Behavior |
|---|---|---|
| `iframe-initial.html` | Iframes present at page load | Frames receive the font when `applyToIframes: true` |
| `iframe-dynamic.html` | Iframes appended after load | New frames receive the font; navigation updates the font; removal cleans up |
| `iframe-content.html` | Standalone iframe content | Same behavior as embedded content |
| `iframe-srcdoc.html` | `srcdoc` iframes (same-origin, no network) | Frames receive the font; shadow roots in `srcdoc` work |
| `iframe-multi-host.html` | Multiple hostnames (`localhost` vs `127.0.0.1`) | Exception rules match the FRAME hostname, not the tab hostname |
| `iframe-exception.html` | Frame-specific exception rules | Frame with an exception uses the exception font; main frame uses the default |

### Cross-Origin Tests

- Start both servers using the default command (ports 8080 and 8081).
- The extension has `<all_urls>` host permission, so cross-origin frames should work.
- Test using `iframe-initial.html` and `iframe-dynamic.html`, which embed cross-origin frames.
- The fixture server restricts CORS responses to configured local fixture origins. Ordinary iframe navigation does not require CORS permission.

### Lifecycle & Stress Tests

| Fixture | Description | Expected Behavior |
|---|---|---|
| `rapid-profile.html` | Rapid profile changes during frame initialization | Latest profile wins; no duplicate styles |

## Test Procedures

### 1. Baseline — Light DOM Only

1. Open http://localhost:8080/shadow-dom-light.html.
2. Activate the **Default (Vazirmatn)** profile in the extension popup.
3. Verify: All text (headings, paragraphs, buttons, inputs) uses Vazirmatn.
4. Click **Add Paragraph** or **Add Button**. New elements should also use Vazirmatn.

### 2. Existing Open Shadow Roots

1. Open http://localhost:8080/shadow-dom-existing.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Verify: Light DOM text uses Vazirmatn.
4. Verify: All three shadow roots' content uses Vazirmatn, including nested roots.
5. Verify: Inline `font-family: 'Courier New'` is overridden by the extension's `!important` rule.

### 3. Dynamic Shadow Roots

1. Open http://localhost:8080/shadow-dom-dynamic.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Click **Create Shadow Root on New Host**. The new root should use Vazirmatn.
4. Click **Attach Shadow Root to Existing Host**. The late-attached root should use Vazirmatn.
5. Click **Create Nested Shadow Root**. The nested root should use Vazirmatn.
6. Click **Create Multiple Independent Roots**. All three should use Vazirmatn.
7. Click **Add Element to Already-Styled Root**. The new paragraph should use Vazirmatn.

### 4. Closed Shadow Root (Unsupported)

1. Open http://localhost:8080/shadow-dom-closed.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Verify: Light DOM and open shadow root use Vazirmatn.
4. Verify: Closed shadow root content remains unchanged (Courier New, red).
5. Verify: Nested closed root inside an open root remains unchanged.

### 5. Attach to Existing Host (MAIN-world Hook Test)

1. Open http://localhost:8080/shadow-existing-host.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Click **Attach Shadow to Host 1**. The root should use Vazirmatn.
4. Click **Attach Shadow to Host 2**. The root with slotted content should use Vazirmatn, including the slotted content.
5. Click **Attach Nested Shadow to Host 3**. Both the outer and nested roots should use Vazirmatn.

### 6. Early Notification Handshake

1. Open http://localhost:8080/shadow-early-notify.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Verify: Both early shadow roots (attached at script execution) use Vazirmatn.
4. Click **Attach Late Shadow Root**. The late root should also use Vazirmatn.

### 7. CSP — Strict `script-src`

1. Open http://localhost:8080/csp-script-src.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Verify: Light DOM uses Vazirmatn.
4. Verify: Existing shadow roots use Vazirmatn.
5. Click **Create Dynamic Shadow Root**. The new root should use Vazirmatn.

### 8. CSP — Strict `style-src`

1. Open http://localhost:8080/csp-style-src.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Verify: Light DOM uses Vazirmatn (extension CSS injection is expected to work under the fixture's CSP).
4. Verify: Shadow roots use Vazirmatn through `adoptedStyleSheets`.
5. Click **Create Dynamic Shadow Root**. The new root should use Vazirmatn.

### 9. Initial Iframes (`applyToIframes: true`)

1. Open extension options and enable **Apply to iframes**.
2. Open http://localhost:8080/iframe-initial.html.
3. Activate the **Default (Vazirmatn)** profile.
4. Verify: Parent page uses Vazirmatn.
5. Verify: Same-origin iframe uses Vazirmatn.
6. Verify: Cross-origin iframe (port 8081) uses Vazirmatn.

### 10. Dynamic Iframes

1. Open http://localhost:8080/iframe-dynamic.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Click **Add Same-Origin Iframe**. The new iframe should use Vazirmatn.
4. Click **Add Cross-Origin Iframe**. The new cross-origin iframe should use Vazirmatn.
5. Click **Add about:blank Iframe**. The `about:blank` iframe should use Vazirmatn.
6. Click **Add Nested Iframe**. The nested iframe should use Vazirmatn.
7. Click **Navigate First Iframe**. The navigated iframe should update to the new content's font.
8. Click **Remove Last Iframe**. The removed iframe's registry state should be cleaned up.

### 11. `srcdoc` Iframes

1. Open http://localhost:8080/iframe-srcdoc.html.
2. Activate the **Default (Vazirmatn)** profile.
3. Verify: Static `srcdoc` iframe content uses Vazirmatn.
4. Verify: Shadow root in the static `srcdoc` iframe uses Vazirmatn.
5. Click **Create Dynamic srcdoc Iframe**. The new iframe should use Vazirmatn.
6. Click **Create srcdoc Iframe with Shadow Root**. The shadow root should use Vazirmatn.

### 12. Multiple Hostnames (`localhost` vs `127.0.0.1`)

1. Configure an exception rule for `127.0.0.1` in options, using a different font from the default.
2. Open http://localhost:8080/iframe-multi-host.html.
3. Activate the **Default (Vazirmatn)** profile.
4. Verify: Main frame (`localhost`) uses the default font.
5. Verify: `127.0.0.1` iframes use the exception font.
6. Verify: `localhost` iframes use the default font.

### 13. Frame-Specific Exception Rules

1. Configure an exception rule for `127.0.0.1` in options.
2. Open http://localhost:8080/iframe-exception.html.
3. Activate the **Default (Vazirmatn)** profile.
4. Verify: Main frame uses the default font.
5. Verify: Cross-origin iframe (`127.0.0.1`) uses the exception font.
6. Verify: Same-origin iframe uses the default font.

### 14. Iframe Toggle Off

1. Open http://localhost:8080/iframe-initial.html with a profile active.
2. Open options and disable **Apply to iframes**.
3. Verify: Parent page still uses Vazirmatn.
4. Verify: Iframe content reverts to its original fonts.

### 15. Profile Switching

1. Open any test page with **Default (Vazirmatn)** active.
2. Create a custom profile in options using a different font (for example, Inter).
3. Switch to the custom profile. All styled content (light DOM, shadow roots, and iframes) should update.
4. Switch to **Disabled**. All extension styles should be removed.

### 16. Rapid Profile Changes During Frame Initialization

1. Open http://localhost:8080/rapid-profile.html.
2. Rapidly switch profiles in the extension popup (Disabled → Default → Custom → Default).
3. Verify: The latest profile wins, no duplicate styles are created, and the page log shows the changes.

### 17. Service Worker Restart

1. Open a test page with a profile active.
2. Go to `chrome://extensions/` and click the refresh button on the Font Changer extension.
3. Verify: All styling persists correctly after the service worker restarts.

### 18. Extension Reload

1. Open a test page with a profile active.
2. Go to `chrome://extensions/` and click **Reload** (circular arrow) on Font Changer.
3. Verify: No duplicate styles are created, and all content remains correctly styled.

## Verification Checklist

### Shadow DOM

- [ ] Light DOM elements styled
- [ ] Existing open shadow roots styled
- [ ] Dynamically created open shadow roots styled
- [ ] Nested open shadow roots styled
- [ ] Multiple independent shadow roots styled
- [ ] Dynamic elements added to styled roots receive the font
- [ ] Closed shadow roots NOT styled (expected)
- [ ] Profile change updates all roots
- [ ] Disabled profile removes all root styles
- [ ] Shadow root attached to an existing host styled (MAIN-world hook)
- [ ] Early `attachShadow` before content script readiness handled (handshake)
- [ ] `:host` element styled
- [ ] `::slotted(*)` content styled
- [ ] Nested custom-element hosts styled

### CSP Compatibility

- [ ] Strict `script-src 'self'` — MAIN-world hook works without an inline script
- [ ] Strict `style-src 'self'` — Light DOM CSS injection works under the fixture's CSP
- [ ] Strict `style-src 'self'` — Shadow DOM `adoptedStyleSheets` styling works

### Iframes

- [ ] Initial same-origin iframes styled
- [ ] Initial cross-origin iframes styled
- [ ] Dynamically appended same-origin iframes styled
- [ ] Dynamically appended cross-origin iframes styled
- [ ] `about:blank` iframes styled
- [ ] `srcdoc` iframes styled
- [ ] Nested iframes styled
- [ ] Frame navigation updates styling
- [ ] Frame removal cleans registry state
- [ ] `applyToIframes=false` removes iframe styles while keeping the main frame styled
- [ ] Profile change updates iframe styles
- [ ] Disabled profile removes iframe styles
- [ ] Service worker restart preserves iframe styling
- [ ] Extension reload preserves iframe styling
- [ ] Multiple hostnames — exception matches the FRAME hostname
- [ ] Frame-specific exception — frame gets the exception font; main frame gets the default

### Cross-Origin

- [ ] Cross-origin iframe receives the font (requires host permission)
- [ ] Cross-origin iframe profile switching works
- [ ] Cross-origin iframe cleanup on navigation

### Lifecycle

- [ ] Rapid profile changes — latest wins, no duplicates
- [ ] Service worker restart — styling persists correctly
- [ ] Extension reload — no duplicate styles

## Debugging

Open DevTools on the test page and check:

- Console for `[Font Changer]` logs.
- Elements panel for injected stylesheets (Author origin).
- Extension service worker DevTools and extension storage for the `fontChangerInjectedRegistryDurable` key.

Avoid sharing unredacted diagnostic logs: they may contain page URLs, exception details, or other information from the test environment.

## Known Limitations

1. **Closed shadow roots**: Cannot be penetrated; this is an explicit design decision.
2. **CSP with `style-src 'self'`**: Extension CSS injection and Shadow DOM stylesheet approaches are expected to work, but should be verified against restrictive policies.
3. **`about:blank` iframes**: May need explicit navigation to trigger content script execution.
4. **Cross-origin iframes**: Require the appropriate host permissions. The extension currently has `<all_urls>`, so these fixtures are expected to work.
5. **Shadow DOM styling**: Uses `adoptedStyleSheets` or direct stylesheet insertion; verify behavior under strict CSP.
6. **`attachShadow` on a connected host**: Detected by the MAIN-world hook; without it, detection may occur on the next profile change or re-scan.

