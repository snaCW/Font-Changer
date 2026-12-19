#!/usr/bin/env node

/**
 * Font Changer — Playwright browser tests
 *
 * Tests the extension against the Milestone 2 fixtures.
 *
 * Privacy and security:
 * - Resolves the extension directory relative to this script.
 * - Uses a unique temporary Chromium profile for each run.
 * - Removes the temporary profile after Chromium closes.
 * - Does not disable the browser's same-origin security policy.
 * - Never prints complete URLs, page text, or arbitrary exception messages.
 * - Reports iframe accessibility without exposing iframe addresses.
 */

import { chromium } from 'playwright';

import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const SCRIPT_DIRECTORY = path.dirname(
  fileURLToPath(import.meta.url)
);

const BASE_URL = 'http://localhost:8080';

const EXTENSION_PATH = findExtensionRoot();

if (!EXTENSION_PATH) {
  throw new Error(
    'Could not locate the Font Changer extension manifest.'
  );
}

/**
 * Find the extension root without embedding a machine-specific path.
 *
 * Supports scripts located either:
 * - In the project root.
 * - In the project's tests/ directory.
 */
function findExtensionRoot() {
  const candidates = [
    SCRIPT_DIRECTORY,
    path.resolve(SCRIPT_DIRECTORY, '..')
  ];

  for (const candidate of candidates) {
    if (
      existsSync(path.join(candidate, 'manifest.json')) &&
      existsSync(path.join(candidate, 'background.js')) &&
      existsSync(path.join(candidate, 'content-shadow.js'))
    ) {
      return candidate;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Safe reporting
// ---------------------------------------------------------------------------

function section(title) {
  console.log(`\n--- ${title} ---`);
}

function reportJson(label, value) {
  console.log(
    `${label}:`,
    JSON.stringify(value, null, 2)
  );
}

/**
 * Do not print browser exception messages.
 *
 * Exception messages can contain page URLs, query parameters, page content,
 * or other dynamic information.
 */
function reportPageError() {
  console.log(
    '[PAGE ERROR] An uncaught page exception occurred. Details suppressed.'
  );
}

/**
 * Do not print raw extension console output.
 *
 * The extension may include dynamically obtained information in diagnostic
 * messages. We only report that an extension message was observed.
 */
function reportExtensionConsole() {
  console.log(
    '[CONSOLE] Font Changer console message observed. Details suppressed.'
  );
}

// ---------------------------------------------------------------------------
// Browser evaluation helpers
// ---------------------------------------------------------------------------

/**
 * Return iframe diagnostics without disclosing its URL.
 *
 * The output includes:
 * - An ordinal index.
 * - A general source category.
 * - Whether the parent page can access the frame document.
 * - The computed font, when accessible.
 *
 * No URL, hostname, path, query parameter, fragment, or page text is returned.
 *
 * This function is serialized and executed inside the browser page.
 */
function inspectIframes() {
  const iframes = document.querySelectorAll('iframe');

  const results = [];

  for (let index = 0; index < iframes.length; index++) {
    const iframe = iframes[index];

    let sourceKind = 'web';

    if (iframe.hasAttribute('srcdoc')) {
      sourceKind = 'srcdoc';
    } else {
      const rawSrc = iframe.getAttribute('src');

      if (rawSrc === null || rawSrc.trim() === '') {
        sourceKind = 'inherited';
      } else {
        try {
          const parsed = new URL(rawSrc, document.baseURI);

          if (parsed.protocol === 'about:') {
            sourceKind = 'inherited';
          } else if (parsed.protocol === 'data:') {
            sourceKind = 'data';
          } else if (parsed.protocol === 'blob:') {
            sourceKind = 'blob';
          }
        } catch {
          sourceKind = 'unknown';
        }
      }
    }

    try {
      const frameDocument = iframe.contentDocument;

      if (frameDocument) {
        results.push({
          index: index + 1,
          sourceKind,
          access: 'accessible',
          font: frameDocument.body
            ? getComputedStyle(frameDocument.body).fontFamily
            : 'N/A'
        });
      } else {
        results.push({
          index: index + 1,
          sourceKind,
          access: 'restricted',
          font: 'Not accessible from parent document'
        });
      }
    } catch {
      results.push({
        index: index + 1,
        sourceKind,
        access: 'restricted',
        font: 'Not accessible from parent document'
      });
    }
  }

  return results;
}

/**
 * Inspect open shadow roots without collecting page text or arbitrary
 * element identifiers.
 */
function inspectExistingShadowRoots() {
  const hosts = document.querySelectorAll('[shadow-root-host]');
  const results = [];

  let index = 0;

  for (const host of hosts) {
    index++;

    if (!host.shadowRoot) {
      results.push({
        hostIndex: index,
        accessible: false
      });

      continue;
    }

    const paragraph = host.shadowRoot.querySelector('p');

    results.push({
      hostIndex: index,
      accessible: true,
      font: paragraph
        ? getComputedStyle(paragraph).fontFamily
        : 'N/A'
    });
  }

  return results;
}

/**
 * Inspect dynamically created open shadow roots.
 */
function inspectDynamicShadowRoots() {
  const hosts = document.querySelectorAll('[shadow-root-host]');
  const results = [];

  let index = 0;

  for (const host of hosts) {
    index++;

    if (!host.shadowRoot) {
      continue;
    }

    const paragraphs = host.shadowRoot.querySelectorAll('p');

    results.push({
      hostIndex: index,
      paragraphCount: paragraphs.length,
      fonts: Array.from(paragraphs).map(paragraph =>
        getComputedStyle(paragraph).fontFamily
      )
    });
  }

  return results;
}

/**
 * Inspect open and closed shadow-root availability.
 *
 * Closed roots are intentionally not inspected.
 */
function inspectClosedShadowRoots() {
  const openHost = document.getElementById('open-host');
  const closedHost = document.getElementById('closed-host');

  const result = {
    openRootAccessible: Boolean(openHost?.shadowRoot),
    closedRootAccessible: Boolean(closedHost?.shadowRoot)
  };

  if (openHost?.shadowRoot) {
    const paragraph = openHost.shadowRoot.querySelector('p');

    result.openFont = paragraph
      ? getComputedStyle(paragraph).fontFamily
      : 'N/A';
  }

  return result;
}

/**
 * Inspect srcdoc frames without collecting their contents or error messages.
 */
function inspectSrcdocIframes() {
  const iframes = document.querySelectorAll('iframe');
  const results = [];

  for (let index = 0; index < iframes.length; index++) {
    const iframe = iframes[index];

    try {
      const doc = iframe.contentDocument;

      if (!doc) {
        results.push({
          index: index + 1,
          accessible: false
        });

        continue;
      }

      let bodyFont = 'N/A';
      let shadowFont = 'N/A';

      if (doc.body) {
        bodyFont = getComputedStyle(doc.body).fontFamily;
      }

      const hosts = doc.querySelectorAll('[shadow-root-host]');

      if (hosts.length > 0 && hosts[0].shadowRoot) {
        const paragraph = hosts[0].shadowRoot.querySelector('p');

        shadowFont = paragraph
          ? getComputedStyle(paragraph).fontFamily
          : 'N/A';
      }

      results.push({
        index: index + 1,
        accessible: true,
        bodyFont,
        shadowFont
      });
    } catch {
      results.push({
        index: index + 1,
        accessible: false,
        error: 'Frame inspection failed; details suppressed'
      });
    }
  }

  return results;
}

/**
 * Inspect CSP fixture shadow roots.
 */
function inspectCspShadowRoots() {
  const hosts = document.querySelectorAll('[shadow-root-host]');
  const results = [];

  let index = 0;

  for (const host of hosts) {
    index++;

    if (!host.shadowRoot) {
      results.push({
        hostIndex: index,
        accessible: false
      });

      continue;
    }

    const paragraph = host.shadowRoot.querySelector('p');

    results.push({
      hostIndex: index,
      accessible: true,
      font: paragraph
        ? getComputedStyle(paragraph).fontFamily
        : 'N/A'
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

async function navigateTo(page, fixture) {
  await page.goto(`${BASE_URL}/${fixture}`);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1000);
}

async function clickAndWait(page, selector, delay = 500) {
  await page.click(selector);
  await page.waitForTimeout(delay);
}

// ---------------------------------------------------------------------------
// Main test runner
// ---------------------------------------------------------------------------

async function runTests() {
  let browser = null;
  let userDataDirectory = null;

  try {
    // Create a unique browser profile for this run.
    userDataDirectory = await mkdtemp(
      path.join(os.tmpdir(), 'font-changer-test-')
    );

    console.log('Starting Font Changer browser tests.');
    console.log('Using an isolated temporary browser profile.');

    // Launch Chromium with the unpacked extension.
    //
    // Same-origin security remains enabled.
    // No persistent real-user Chrome profile is used.
    browser = await chromium.launchPersistentContext(
      userDataDirectory,
      {
        headless: false,

        args: [
          `--disable-extensions-except=${EXTENSION_PATH}`,
          `--load-extension=${EXTENSION_PATH}`
        ]
      }
    );

    const page = await browser.newPage();

    // ---------------------------------------------------------------
    // Diagnostics
    // ---------------------------------------------------------------

    page.on('console', message => {
      if (message.text().includes('[Font Changer]')) {
        reportExtensionConsole();
      }
    });

    page.on('pageerror', reportPageError);

    await page.waitForTimeout(3000);

    // ---------------------------------------------------------------
    // Test 1: Light DOM Only
    // ---------------------------------------------------------------

    section('Test 1: Light DOM Only');

    await navigateTo(page, 'shadow-dom-light.html');

    const bodyFont = await page.evaluate(() =>
      getComputedStyle(document.body).fontFamily
    );

    console.log('Body font-family:', bodyFont);

    // ---------------------------------------------------------------
    // Test 2: Existing Open Shadow Roots
    // ---------------------------------------------------------------

    section('Test 2: Existing Open Shadow Roots');

    await navigateTo(page, 'shadow-dom-existing.html');

    const shadowStatus = await page.evaluate(
      inspectExistingShadowRoots
    );

    reportJson('Shadow roots', shadowStatus);

    // ---------------------------------------------------------------
    // Test 3: Dynamic Shadow Roots
    // ---------------------------------------------------------------

    section('Test 3: Dynamic Shadow Roots');

    await navigateTo(page, 'shadow-dom-dynamic.html');

    await clickAndWait(page, '#create-shadow-root');
    await clickAndWait(page, '#attach-to-existing');
    await clickAndWait(page, '#create-nested');
    await clickAndWait(page, '#create-multiple');
    await clickAndWait(page, '#add-to-styled');

    const dynamicResults = await page.evaluate(
      inspectDynamicShadowRoots
    );

    reportJson('Dynamic shadow roots', dynamicResults);

    // ---------------------------------------------------------------
    // Test 4: Closed Shadow Root
    // ---------------------------------------------------------------

    section('Test 4: Closed Shadow Root (Unsupported)');

    await navigateTo(page, 'shadow-dom-closed.html');

    const closedResults = await page.evaluate(
      inspectClosedShadowRoots
    );

    reportJson('Closed shadow root test', closedResults);

    // ---------------------------------------------------------------
    // Test 5: CSP script-src
    // ---------------------------------------------------------------

    section('Test 5: CSP script-src');

    await navigateTo(page, 'csp-script-src.html');

    await clickAndWait(page, '#create-dynamic-shadow');

    const cspScriptResults = await page.evaluate(
      inspectCspShadowRoots
    );

    reportJson('CSP script-src test', cspScriptResults);

    // ---------------------------------------------------------------
    // Test 6: CSP style-src
    // ---------------------------------------------------------------

    section('Test 6: CSP style-src');

    await navigateTo(page, 'csp-style-src.html');

    await clickAndWait(page, '#create-dynamic-shadow');

    const cspStyleResults = await page.evaluate(() => {
      const results = [];

      const hosts = document.querySelectorAll(
        '[shadow-root-host]'
      );

      let index = 0;

      for (const host of hosts) {
        index++;

        if (!host.shadowRoot) {
          results.push({
            hostIndex: index,
            accessible: false
          });

          continue;
        }

        const paragraph = host.shadowRoot.querySelector('p');

        results.push({
          hostIndex: index,
          accessible: true,
          font: paragraph
            ? getComputedStyle(paragraph).fontFamily
            : 'N/A'
        });
      }

      results.unshift({
        host: 'light-dom',
        font: getComputedStyle(document.body).fontFamily
      });

      return results;
    });

    reportJson('CSP style-src test', cspStyleResults);

    // ---------------------------------------------------------------
    // Test 7: Initial Iframes
    // ---------------------------------------------------------------

    section('Test 7: Initial Iframes');

    await navigateTo(page, 'iframe-initial.html');

    await page.waitForTimeout(1000);

    const iframeResults = await page.evaluate(
      inspectIframes
    );

    reportJson('Initial iframe inspection', iframeResults);

    // ---------------------------------------------------------------
    // Test 8: Dynamic Iframes
    // ---------------------------------------------------------------

    section('Test 8: Dynamic Iframes');

    await navigateTo(page, 'iframe-dynamic.html');

    await clickAndWait(page, '#add-same-origin', 1000);
    await clickAndWait(page, '#add-cross-origin', 1000);
    await clickAndWait(page, '#add-blank', 1000);
    await clickAndWait(page, '#add-nested', 1000);

    const dynamicIframeResults = await page.evaluate(
      inspectIframes
    );

    reportJson('Dynamic iframe inspection', dynamicIframeResults);

    // ---------------------------------------------------------------
    // Test 9: srcdoc Iframes
    // ---------------------------------------------------------------

    section('Test 9: srcdoc Iframes');

    await navigateTo(page, 'iframe-srcdoc.html');

    await clickAndWait(page, '#create-dynamic-srcdoc');
    await clickAndWait(page, '#create-srcdoc-shadow');

    const srcdocResults = await page.evaluate(
      inspectSrcdocIframes
    );

    reportJson('srcdoc iframe inspection', srcdocResults);

    // ---------------------------------------------------------------
    // Test 10: Cross-Origin Iframes
    // ---------------------------------------------------------------

    section('Test 10: Cross-Origin Iframes');

    await navigateTo(page, 'iframe-initial.html');

    await page.waitForTimeout(1000);

    const crossOriginResults = await page.evaluate(
      inspectIframes
    );

    reportJson(
      'Cross-origin iframe accessibility inspection',
      crossOriginResults
    );

    console.log('\n=== All browser test scenarios completed ===');

  } catch {
    // Do not print arbitrary error messages or stack traces.
    console.error(
      '[TEST ERROR] Browser test execution failed. Detailed error output suppressed.'
    );

    process.exitCode = 1;

  } finally {
    // Close Chromium before removing its temporary profile.
    if (browser) {
      try {
        await browser.close();
      } catch {
        console.debug(
          '[Font Changer] Chromium shutdown encountered an error.'
        );
      }
    }

    // Always remove the temporary browser profile.
    if (userDataDirectory) {
      try {
        await rm(userDataDirectory, {
          recursive: true,
          force: true
        });

        console.log(
          'Temporary browser profile removed.'
        );
      } catch {
        console.error(
          '[Font Changer] Could not remove the temporary browser profile.'
        );

        process.exitCode = 1;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

runTests().catch(() => {
  console.error(
    '[TEST ERROR] Unexpected test-runner failure. Details suppressed.'
  );

  process.exitCode = 1;
});
