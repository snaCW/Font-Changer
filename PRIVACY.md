# Privacy — Font Changer

## Overview

Font Changer is a browser extension that lets you customize how websites look by changing their fonts. You create font profiles, define website-specific rules, and apply your preferred typography across regular pages, iframes, and open Shadow DOM roots.

Font Changer's privacy approach is straightforward: the extension works with your browser's own storage, does not collect analytics or telemetry, and does not send your browsing data to the project maintainers. Your font profiles, settings, and font library are stored in your browser, not on a developer-operated server.

This document describes what information the extension processes, where it is stored, and how it may leave your device through browser synchronization or external font loading.

## Information processed

Font Changer processes the following categories of information to operate:

**Current website hostnames**
The extension needs to know the hostname of the website you are visiting so it can match website-specific font rules. Only the hostname (for example, `example.com`) is used — paths, query parameters, fragments, and URL credentials are never stored.

**Frame origins**
When styling iframes, the extension works with the origin of each frame (scheme, hostname, and port) to apply the correct font. Complete iframe URLs are never sent to the extension's background service worker.

**User-created website rules**
Website-specific rules you create contain a hostname pattern (exact hostname or wildcard), a font family or disable action, an enabled flag, and timestamps. These rules determine which font is applied on which websites.

**Font profiles and settings**
Profiles contain a name, description, default font, icon, color, favorite flag, and the website rules belonging to that profile. Settings control extension behavior, including whether to automatically load web fonts and whether to apply fonts to iframes.

**Font library entries**
Custom font names you add to the font library are stored so they can be selected as default fonts or rule fonts.

**Extension injection registry metadata**
The extension keeps a per-frame registry of injected font styles so it can reapply or remove them as you navigate. Each entry records the tab ID, frame ID, hostname, the injected CSS strings, an origin marker, a transaction state, a timestamp, and a revision number. Complete URLs are not retained in the persistent registry; paths, query parameters, fragments and URL credentials are never stored.

Information is processed in three ways:

- **Temporarily:** Frame and tab URLs are queried through browser APIs during navigation and reconciliation, but are used only to extract the hostname and are never written to storage or logged.
- **Stored locally:** The injection registry is kept in the browser's local storage (hostname only, no complete URLs).
- **Synchronized:** Your profiles, settings, font library, and active profile are stored in the browser's sync storage (described below).

## Storage

Font Changer uses three browser storage areas. None of them belongs to Font Changer's own servers.

### chrome.storage.sync

The following configuration is stored in Chrome's sync storage:

- **Profiles** — your custom font profiles and the two built-in profiles (Disabled and Default (Vazirmatn)). Profiles are split across chunked items (`fontChangerProfiles:0`, `fontChangerProfiles:1`, etc.) because Chrome limits each storage item to 8 KB.
- **Settings** — `autoLoadFonts` (whether web fonts are automatically loaded) and `applyToIframes` (whether fonts are applied to iframes).
- **Font library** — your custom font library entries.
- **Active profile** — the ID of the currently active profile.

When you have browser synchronization enabled, Chrome synchronizes this information with your other signed-in Chrome browsers. When synchronization is disabled, the sync storage API behaves like local storage and nothing is sent to Google's sync servers. This synchronization is performed by your browser, not by Font Changer's own servers. Font Changer does not operate a backend and does not receive your synced data.

### chrome.storage.local

The following durable data is stored in the browser's local storage:

- **Injection registry** — per-frame records of injected font styles (tab ID, frame ID, hostname, font CSS, font-face CSS, origin marker, transaction state, timestamp, revision).

Hostname metadata is retained because the extension needs it to detect when a frame has navigated to a different website and reapply or remove fonts accordingly. Complete URLs, paths, query parameters, fragments, and URL credentials are never stored. Legacy records that previously contained complete URLs are migrated so that only the hostname is kept.

### chrome.storage.session

The following information is cached in the browser's session storage:

- **Injection cache** — only the font CSS and font-face CSS strings for each frame, stored as a rebuildable cache. Hostnames are not stored in the session cache.

Session storage lasts only for the current browser session. It is cleared when the browser restarts, when the extension is disabled, when the extension is reloaded, and when the extension is updated. It is a cache only and never overrides the authoritative local storage data.

## Network communication

A complete inspection of the extension's runtime code found the following:

**No analytics, tracking, or telemetry.** The extension does not contain any `fetch`, `XMLHttpRequest`, or `sendBeacon` calls, and does not contact any analytics or tracking endpoint.

**No user-configurable external font URLs.** Font Changer does not support loading fonts from URLs you provide.

**Built-in web fonts from a CDN.** The only external resources the extension loads are built-in web font files (Vazirmatn, Inter, JetBrains Mono, and Fira Code) served from the jsDelivr CDN (`https://cdn.jsdelivr.net/*`). These are loaded only when a profile using one of those built-in fonts is active and automatic font loading is enabled. The browser fetches the font files directly from the CDN; Font Changer does not see or receive the content of those requests.

**Browser synchronization vs. external font providers.** Browser synchronization (Chrome sync) and requests to external font providers are two different things. Synchronization is handled by your browser to move your configuration across your signed-in devices. External font requests are made by your browser to the font provider's CDN when a built-in web font is applied. Font Changer controls neither.

## Permissions and website access

Font Changer requests broad access so it can apply fonts across the websites you visit:

- **`scripting`** — inject font styles into pages and frames without modifying the website's own code.
- **`storage`** — save your profiles, settings, font library, and active profile in browser storage.
- **`webNavigation`** — inspect tab and frame navigation to detect when a page or iframe moves to a different website.
- **`<all_urls>`** — run on any website you visit, not only on tabs where you click the extension icon. This broad access is required because the extension processes website hostnames and frame origins to determine where font rules apply, including in cross-origin iframes. The extension's storage retains hostnames and an internal origin marker (the CSS author origin used when injecting styles) rather than complete page URLs. Website origins are processed at runtime for iframe handling but are not persisted; complete URLs, paths, query parameters, fragments and URL credentials are not retained.

Font Changer does not access browser-internal pages (such as `chrome://` settings). Tab and frame URL values are obtained temporarily through browser APIs only to extract hostnames for matching and navigation reconciliation. Complete URLs are not retained — paths, query parameters, fragments and URL credentials are not stored.

## Data sharing

Font Changer does not transmit your information to the project maintainers or to any developer-operated backend. The reviewed extension implementation does not contain functionality that sends user configuration or browsing information to a project-maintainer endpoint or developer-operated backend.

This is different from browser synchronization, which moves your synced configuration across your own signed-in devices through your browser's own mechanism, and different from external font requests, which your browser makes directly to a font provider's CDN. Font Changer is not involved in either beyond requesting the browser features that make them possible.

## User control

You have the following controls over your data and the extension:

- **Disabling the extension:** Switch to the built-in "Disabled" profile at any time. This turns font styling off for every site without removing your configuration.
- **Removing the extension:** Uninstall Font Changer through your browser's extensions management page. Uninstalling clears the extension's storage.
- **Managing profiles:** Create, edit, duplicate, and delete custom profiles through the options page. The two built-in profiles (Disabled and Default (Vazirmatn)) cannot be deleted, but they can be duplicated into editable custom profiles.
- **Exporting and deleting configuration:** Export individual profiles or a full backup (profiles, settings, font library, and active profile) through the options page. Imported files are fully validated before anything is written, and malformed or oversized imports are rejected without changing your existing configuration.
- **Controlling browser synchronization:** Turn Chrome synchronization on or off in your browser's settings. When disabled, your extension configuration is stored locally and is not synchronized across devices.

## Third-party services

**Chrome / browser synchronization.** Your synced configuration is managed by your browser's synchronization feature (for example, Chrome sync when you are signed in to a Google account). Font Changer does not operate or access this synchronization, and cannot make promises about the third-party privacy practices of your browser or its sync provider.

**External font providers.** Built-in web fonts are loaded from the jsDelivr CDN. Font Changer does not control jsDelivr or any other font provider, and cannot make promises about their privacy practices. If you wish to avoid external font requests entirely, disable the "Automatic font loading" setting or use a profile whose default font is a system font.

## Questions

This project does not provide an email address or other contact mechanism. Security concerns may be reported through GitHub's private vulnerability reporting feature from the repository's Security tab, if it has been enabled by a maintainer. Otherwise, maintainers must establish an appropriate private reporting channel before vulnerabilities can be reported through it. Do not disclose security vulnerabilities through public GitHub issues or discussions.
