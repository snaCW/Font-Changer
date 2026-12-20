# Changelog

All notable changes to Font Changer are documented here.

## [2.0] - 2026-12-19

### Added

- Custom font profiles with creation, editing, duplication, deletion, and activation.
- Built-in profiles for Default (Vazirmatn) and Disabled.
- Profile favourites, searching, filtering, and sorting.
- Website-specific font rules with exact hostname and wildcard matching.
- Rule precedence handling and overlapping-rule detection.
- Font library supporting system fonts, web fonts, and custom entries.
- Profile templates for different typography preferences.
- Profile import and export with conflict resolution.
- Full configuration backup and restore.
- Profile synchronization through Chrome Storage Sync.
- Chunked profile storage to accommodate Chrome's per-item storage quota.
- Storage quota estimation and usage reporting.
- Automatic font application across regular web pages and supported iframes.
- Support for existing, dynamically attached, and nested open Shadow DOM roots.
- MAIN-world hook for detecting Shadow DOM roots attached to already-connected hosts.
- Constructable stylesheet support for Shadow DOM styling.
- Content Security Policy compatibility testing.

### Improved

- Profile and rule validation, migration, and data integrity.
- Import safety, including validation before writing and rejection of malformed or oversized files.
- Profile switching across open tabs.
- Cleanup of injected styles during frame navigation and removal.
- Synchronization between the popup, options page, and browser storage.
- Error detection and diagnostic reporting with privacy-conscious redaction.

### Testing

- 166 Node.js regression tests across 25 suites.
- 88 Python unit tests (40 diagnostic, 12 extension-path, 22 Shadow DOM helper, 14 package-extension).
- 6 browser harness self-tests.
- 46 real-browser end-to-end checks against the development extension.
- 46 real-browser end-to-end checks against the packaged extension.

### Known limitations

- Closed Shadow DOM roots cannot be accessed or styled.
- Browser-internal and otherwise restricted pages cannot be modified.
- Cross-origin frame access depends on browser permissions.
- External web fonts require access to their respective font providers.

