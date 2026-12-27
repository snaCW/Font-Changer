# Font Changer

**Take control of typography on the web.**

Font Changer is a browser extension that lets you customize how websites look by changing their fonts. Create font profiles, define website-specific rules, and apply your preferred typography across regular pages, iframes, and open Shadow DOM roots.

## Screenshots

### Extension popup

Quickly switch between profiles and control font styling for the current website.

<p align="center">
  <img src="docs/images/extension_popup_profile_vazirmatn.png" alt="Font Changer popup with Vazirmatn profile active" width="45%">
  <img src="docs/images/extension_popup_profile_disabled.png" alt="Font Changer popup with styling disabled" width="45%">
</p>

### Profiles and customization

Manage your profiles, create new ones, and configure website-specific font rules.

<p align="center">
  <img src="docs/images/profiles_page.png" alt="Profile management page" width="70%">
</p>

<p align="center">
  <img src="docs/images/new_profile.png" alt="Creating a new font profile" width="70%">
</p>

<p align="center">
  <img src="docs/images/rules_and_test_in_profile.png" alt="Website rules and rule tester in a profile" width="70%">
</p>

### Fonts, settings, and backup

Manage your font library, configure extension behavior, and protect your profile configurations with backups.

<p align="center">
  <img src="docs/images/fonts_page.png" alt="Font library page" width="70%">
</p>

<p align="center">
  <img src="docs/images/backup_page.png" alt="Backup and restore page" width="70%">
</p>

<p align="center">
  <img src="docs/images/settings_page.png" alt="Extension settings page" width="70%">
</p>

## Features

### Font profiles
- Create, edit, duplicate, and delete custom profiles.
- Choose default fonts and organize profiles with names, descriptions, icons, and colours.
- Favourite, search, filter, and sort profiles.
- Switch between profiles without losing your configuration.

### Website-specific rules
- Set custom fonts for individual websites.
- Support exact hostname and wildcard rules.
- Enable or disable individual rules.
- Resolve overlapping rules by prioritizing more specific hostnames.

### Extended page support
- Apply font styling inside same-origin and cross-origin iframes, subject to browser permissions.
- Support dynamically created, nested, and existing open Shadow DOM roots.
- Handle iframe navigation and dynamically inserted content.
- Use constructable stylesheets for Shadow DOM styling.

### Font library and settings
- Work with system fonts and web fonts.
- Configure iframe support and automatic font loading.
- Synchronize profile and settings changes through browser storage.
- Monitor profile storage usage against the browser's sync quota.

### Backup and restore
- Import and export profiles.
- Create and restore full backups.
- Preview imports and resolve naming conflicts.
- Reject malformed or oversized imports.

## Installation

Font Changer can be loaded as an unpacked extension.

1. Download or clone this repository.
2. Open your Chromium-based browser's extensions page (`chrome://extensions` in Chrome).
3. Enable **Developer mode**.
4. Select **Load unpacked**.
5. Choose the project directory containing `manifest.json`.
6. Pin Font Changer to your toolbar for convenient access.

The browser will display the permissions requested by the extension during installation.

### Installing from a GitHub Release

You can also install Font Changer from an official release ZIP published on GitHub. The ZIP archive itself cannot be loaded directly — it must be extracted first.

1. Open the [GitHub Releases page](https://github.com/snaCW/Font-Changer/releases).
2. Download `Font-Changer-v2.0.zip`.
3. Extract the archive to a folder on your computer.
4. Open your Chromium-based browser's extensions page (`chrome://extensions` in Chrome).
5. Enable **Developer mode**.
6. Select **Load unpacked**.
7. Choose the **extracted folder** that contains `manifest.json`.
8. Pin Font Changer to your toolbar for convenient access.

The browser will display the permissions requested by the extension during installation.

These steps are for end users who download a release ZIP. If you cloned or downloaded the repository source code, use the unpacked steps above, choosing the project directory that contains `manifest.json`.

Font Changer is not available through the Chrome Web Store or Microsoft Edge Add-ons.

## Getting started

1. Open Font Changer from your browser toolbar.
2. Select an existing profile or open the options page to create a new one.
3. Choose your preferred default font.
4. Add website-specific rules when certain websites need different typography.
5. Activate the profile.
6. Adjust the extension settings to control iframe support and automatic font loading.

You can create multiple profiles for different reading environments, coding sessions, or personal preferences.

## Compatibility and limitations

Font Changer is developed and tested with Chromium-based browsers.

Some browser restrictions still apply:

- **Closed Shadow DOM:** Closed shadow roots are unsupported because their contents are inaccessible to ordinary page scripts.
- **Browser-internal pages:** Pages such as browser settings and other restricted browser interfaces cannot be modified.
- **Cross-origin frames:** Access depends on the browser's extension permission model and the relevant host permissions.
- **Web fonts:** Loading external font resources depends on network availability and the resource provider.

## Permissions

Font Changer requests the following permissions and host access:

- **`scripting`** — Lets the extension inject font styles into web pages and frames. This is how Font Changer applies your chosen font without modifying the website's own code.
- **`storage`** — Lets the extension save your profiles, settings, font library, and active profile in the browser's storage so they persist across sessions.
- **`webNavigation`** — Lets the extension inspect tab and frame navigation so it can detect when a page or iframe navigates to a different website and reapply or remove fonts accordingly.
- **`<all_urls>`** — Lets the extension run on any website you visit, not only on tabs where you click the extension icon. This broad access is required because Font Changer processes website hostnames and frame origins to determine where font rules apply, including in cross-origin iframes. The extension's storage retains hostnames and an internal origin marker (the CSS author origin used when injecting styles) rather than complete page URLs. Website origins are processed at runtime for iframe handling but are not persisted; complete URLs, paths, query parameters, fragments and URL credentials are not retained.

Font Changer does not access browser-internal pages (such as `chrome://` settings). Tab and frame URL values are obtained temporarily through browser APIs only to extract hostnames for matching and navigation reconciliation. Complete URLs are not retained — paths, query parameters, fragments and URL credentials are not stored.

## Privacy

Font Changer is designed to keep your data in your browser. Your profiles, settings, and font library are stored using the browser's own storage APIs, and no browsing data is sent to the project maintainers. When browser synchronization is enabled, your synced configuration is managed by your browser — not by Font Changer's own servers.

For details, see [PRIVACY.md](PRIVACY.md).

## Development and testing

The project includes automated tests and a real-browser end-to-end test suite.

The tests cover:

- Profile creation, editing, duplication, deletion, and persistence.
- Website-specific and wildcard rules.
- Popup and options-page interactions.
- Import, export, backup, and restore.
- Browser storage synchronization.
- Same-origin, cross-origin, nested, and dynamically created iframes.
- Existing, nested, and dynamically attached open Shadow DOM roots.
- Content Security Policy scenarios.
- Extension error detection and diagnostics.

### Running the tests

The test environment requires Python, Playwright, and Node.js.

Run the diagnostic unit tests:

```bash
python tests/test_e2e_diagnostics.py
```

Run the harness self-tests:

```bash
python tests/e2e_harness_selftest.py
```

Run the real-browser end-to-end suite:

```bash
python tests/e2e_browser_test.py
```

For additional browser-test setup details, see [BROWSER_TESTING.md](BROWSER_TESTING.md).

The fixture pages used by the browser tests are documented in [tests/fixtures/README.md](tests/fixtures/README.md).

---

## Project status

The project has a working profile-management interface, website-specific font rules, iframe and open Shadow DOM support, and backup and synchronization functionality.

The real-browser test suite has passed **46 tests** in the current verified run.

---
