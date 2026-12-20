
# Contributing to Font Changer

Thank you for considering contributing to Font Changer!

Bug reports, feature suggestions, documentation improvements, and code contributions are welcome.

## Before Contributing

- Check existing issues and pull requests to avoid duplicate work.
- For significant changes, open an issue or discussion first so the proposed direction can be discussed.
- Keep contributions focused and avoid unrelated changes.

## Development Environment

Requirements:

- Node.js 24 or compatible.
- Python 3.12.
- Chromium.
- Playwright 1.64.0 for browser tests.

Clone the repository:

```bash
git clone <repository-url>
cd font-changer
```

Create and activate a Python virtual environment:

```bash
python3.12 -m venv .venv
source .venv/bin/activate
```

Install Playwright:

```bash
python -m pip install "playwright==1.64.0"
```

Install Chromium. On Linux, use `--with-deps` so Playwright also installs the
system libraries Chromium needs:

```bash
python -m playwright install --with-deps chromium
```

On macOS and Windows, the regular browser installation command is sufficient:

```bash
python -m playwright install chromium
```

## Running Tests

Run the Node.js regression suite:

```bash
node --test test-registry.mjs
```

Run the Python tests:

```bash
python -m unittest discover -s tests -v
```

Run the browser harness self-tests:

```bash
python tests/e2e_harness_selftest.py
```

Run the real-browser end-to-end suite:

```bash
python tests/e2e_browser_test.py
```

See [BROWSER_TESTING.md](BROWSER_TESTING.md) for detailed test coverage and troubleshooting.

## Code Contributions

Please:

- Preserve existing project conventions.
- Keep changes focused and readable.
- Validate user input and imported data.
- Consider browser permissions and security implications.
- Avoid exposing personal information, credentials, or sensitive diagnostic data.
- Add or update tests when changing behavior.
- Update documentation when user-visible behavior changes.

## Pull Requests

A good pull request should:

1. Explain the problem or motivation.
2. Describe the implemented changes.
3. Include relevant test results.
4. Mention any limitations or compatibility considerations.
5. Include screenshots for changes to the popup or options interface, when useful.

Pull requests should be ready for review and should not include generated browser profiles, virtual environments, caches, or unrelated files.

## Reporting Bugs

Use the bug report issue template and include:

- Browser and version.
- Extension version.
- Steps to reproduce.
- Expected behavior.
- Actual behavior.
- Relevant error messages, with personal information and sensitive values removed.

Please do not attach browser profiles, private browsing data, credentials, or unredacted diagnostic reports.

## License

By contributing to Font Changer, you agree that your contributions will be distributed under the project's [MIT License](LICENSE).

