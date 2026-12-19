#!/usr/bin/env python3
"""
Playwright test script for Font Changer extension

Tests the extension with the Milestone 2 test fixtures.
"""

import asyncio
from playwright.async_api import async_playwright
from pathlib import Path

EXTENSION_PATH = str(Path(__file__).resolve().parents[1])
BASE_URL = 'http://localhost:8080'
CROSS_ORIGIN_URL = 'http://localhost:8081'

async def run_tests():
    async with async_playwright() as p:
        # Launch Chrome with the extension loaded
        import tempfile
        user_data_dir = tempfile.mkdtemp(prefix='chrome-test-')
        browser = await p.chromium.launch_persistent_context(
            user_data_dir,
            headless=True,
            executable_path='/usr/bin/google-chrome',
            args=[
                f'--disable-extensions-except={EXTENSION_PATH}',
                f'--load-extension={EXTENSION_PATH}',
                '--disable-web-security',
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-gpu',
                '--disable-software-rasterizer',
                '--disable-dev-shm-usage',
                '--headless=new',
            ],
        )

        page = await browser.new_page()

        # Enable console logging
        page.on('console', lambda msg: print(f"[CONSOLE] {msg.text}"))
        page.on('pageerror', lambda err: print(f"[PAGE ERROR] {err}"))

        try:
            # Wait for extension to load
            await page.wait_for_timeout(3000)

            # Check if extension is loaded by looking at the page's scripts
            extension_check = await page.evaluate('''() => {
                // Check for chrome.runtime
                return typeof chrome !== 'undefined' && typeof chrome.runtime !== 'undefined';
            }''')
            print(f'Chrome runtime available: {extension_check}')

            print('=== Testing Shadow DOM Fixtures ===')

            # Test 1: Light DOM Only
            print('\n--- Test 1: Light DOM Only ---')
            await page.goto(f'{BASE_URL}/shadow-dom-light.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            # Check for extension injected styles
            injected_styles = await page.evaluate('''() => {
                const sheets = document.styleSheets;
                const results = [];
                for (let i = 0; i < sheets.length; i++) {
                    try {
                        const sheet = sheets[i];
                        if (sheet.ownerNode && sheet.ownerNode.id) {
                            results.push({ id: sheet.ownerNode.id, href: sheet.href, title: sheet.title });
                        }
                        const rules = sheet.cssRules || sheet.rules;
                        if (rules) {
                            for (let j = 0; j < rules.length; j++) {
                                if (rules[j].cssText && rules[j].cssText.includes('vazirmatn')) {
                                    results.push({ rule: rules[j].cssText.substring(0, 200) });
                                }
                            }
                        }
                    } catch (e) {
                        // Cross-origin stylesheet
                    }
                }
                return results;
            }''')
            print(f'Injected styles: {injected_styles}')

            body_font = await page.evaluate('() => getComputedStyle(document.body).fontFamily')
            print(f'Body font-family: {body_font}')

            # Test 2: Existing Open Shadow Roots
            print('\n--- Test 2: Existing Open Shadow Roots ---')
            await page.goto(f'{BASE_URL}/shadow-dom-existing.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            shadow_status = await page.evaluate('''() => {
                const hosts = document.querySelectorAll('[shadow-root-host]');
                const results = [];
                for (const host of hosts) {
                    if (host.shadowRoot) {
                        const p = host.shadowRoot.querySelector('p');
                        const font = p ? getComputedStyle(p).fontFamily : 'N/A';
                        results.push({ host: host.id, text: p?.textContent, font });
                    }
                }
                return results;
            }''')
            print('Shadow roots:', shadow_status)

            # Test 3: Dynamic Shadow Roots
            print('\n--- Test 3: Dynamic Shadow Roots ---')
            await page.goto(f'{BASE_URL}/shadow-dom-dynamic.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            for btn_id in ['#create-shadow-root', '#attach-to-existing', '#create-nested', '#create-multiple', '#add-to-styled']:
                await page.click(btn_id)
                await page.wait_for_timeout(500)

            dynamic_results = await page.evaluate('''() => {
                const hosts = document.querySelectorAll('[shadow-root-host]');
                const results = [];
                for (const host of hosts) {
                    if (host.shadowRoot) {
                        const ps = host.shadowRoot.querySelectorAll('p');
                        const fonts = Array.from(ps).map(p => getComputedStyle(p).fontFamily);
                        results.push({ host: host.id, count: ps.length, fonts });
                    }
                }
                return results;
            }''')
            print('Dynamic shadow roots:', dynamic_results)

            # Test 4: Closed Shadow Root (should NOT be styled)
            print('\n--- Test 4: Closed Shadow Root (Unsupported) ---')
            await page.goto(f'{BASE_URL}/shadow-dom-closed.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            closed_results = await page.evaluate('''() => {
                const openHost = document.getElementById('open-host');
                const closedHost = document.getElementById('closed-host');
                const results = {};
                if (openHost?.shadowRoot) {
                    const p = openHost.shadowRoot.querySelector('p');
                    results.open = p ? getComputedStyle(p).fontFamily : 'N/A';
                }
                if (closedHost?.shadowRoot) {
                    const p = closedHost.shadowRoot.querySelector('p');
                    results.closed = p ? getComputedStyle(p).fontFamily : 'N/A';
                }
                return results;
            }''')
            print('Closed shadow root test:', closed_results)

            # Test 5: CSP script-src
            print('\n--- Test 5: CSP script-src ---')
            await page.goto(f'{BASE_URL}/csp-script-src.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            await page.click('#create-dynamic-shadow')
            await page.wait_for_timeout(500)

            csp_script_results = await page.evaluate('''() => {
                const hosts = document.querySelectorAll('[shadow-root-host]');
                const results = [];
                for (const host of hosts) {
                    if (host.shadowRoot) {
                        const p = host.shadowRoot.querySelector('p');
                        results.push({ host: host.id, font: p ? getComputedStyle(p).fontFamily : 'N/A' });
                    }
                }
                return results;
            }''')
            print('CSP script-src test:', csp_script_results)

            # Test 6: CSP style-src
            print('\n--- Test 6: CSP style-src ---')
            await page.goto(f'{BASE_URL}/csp-style-src.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            await page.click('#create-dynamic-shadow')
            await page.wait_for_timeout(500)

            csp_style_results = await page.evaluate('''() => {
                const hosts = document.querySelectorAll('[shadow-root-host]');
                const results = [];
                for (const host of hosts) {
                    if (host.shadowRoot) {
                        const p = host.shadowRoot.querySelector('p');
                        results.push({ host: host.id, font: p ? getComputedStyle(p).fontFamily : 'N/A' });
                    }
                }
                // Also check light DOM
                const bodyFont = getComputedStyle(document.body).fontFamily;
                results.unshift({ host: 'light-dom', font: bodyFont });
                return results;
            }''')
            print('CSP style-src test:', csp_style_results)

            print('\n=== Testing Iframe Fixtures ===')

            # Test 7: Initial Iframes
            print('\n--- Test 7: Initial Iframes ---')
            await page.goto(f'{BASE_URL}/iframe-initial.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(2000)

            iframe_results = await page.evaluate('''() => {
                const iframes = document.querySelectorAll('iframe');
                const results = [];
                for (const iframe of iframes) {
                    try {
                        const doc = iframe.contentDocument;
                        if (doc) {
                            const bodyFont = getComputedStyle(doc.body).fontFamily;
                            results.push({ src: iframe.src, font: bodyFont, origin: new URL(iframe.src).origin });
                        }
                    } catch (e) {
                        results.push({ src: iframe.src, font: 'CROSS-ORIGIN (access denied)', origin: 'cross-origin' });
                    }
                }
                return results;
            }''')
            print('Initial iframes:', iframe_results)

            # Test 8: Dynamic Iframes
            print('\n--- Test 8: Dynamic Iframes ---')
            await page.goto(f'{BASE_URL}/iframe-dynamic.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            for btn_id in ['#add-same-origin', '#add-cross-origin', '#add-blank', '#add-nested']:
                await page.click(btn_id)
                await page.wait_for_timeout(1000)

            dynamic_iframe_results = await page.evaluate('''() => {
                const iframes = document.querySelectorAll('iframe');
                const results = [];
                for (const iframe of iframes) {
                    try {
                        const doc = iframe.contentDocument;
                        if (doc) {
                            const bodyFont = getComputedStyle(doc.body).fontFamily;
                            results.push({ src: iframe.src, font: bodyFont });
                        }
                    } catch (e) {
                        results.push({ src: iframe.src, font: 'CROSS-ORIGIN (access denied)' });
                    }
                }
                return results;
            }''')
            print('Dynamic iframes:', dynamic_iframe_results)

            # Test 9: srcdoc Iframes
            print('\n--- Test 9: srcdoc Iframes ---')
            await page.goto(f'{BASE_URL}/iframe-srcdoc.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(1000)

            await page.click('#create-dynamic-srcdoc')
            await page.wait_for_timeout(500)
            await page.click('#create-srcdoc-shadow')
            await page.wait_for_timeout(500)

            srcdoc_results = await page.evaluate('''() => {
                const iframes = document.querySelectorAll('iframe');
                const results = [];
                for (const iframe of iframes) {
                    try {
                        const doc = iframe.contentDocument;
                        if (doc) {
                            const bodyFont = getComputedStyle(doc.body).fontFamily;
                            // Check for shadow roots in srcdoc
                            let shadowFont = 'N/A';
                            const hosts = doc.querySelectorAll('[shadow-root-host]');
                            if (hosts.length > 0) {
                                const host = hosts[0];
                                if (host.shadowRoot) {
                                    const p = host.shadowRoot.querySelector('p');
                                    shadowFont = p ? getComputedStyle(p).fontFamily : 'N/A';
                                }
                            }
                            results.push({ src: 'srcdoc', font: bodyFont, shadowFont });
                        }
                    } catch (e) {
                        results.push({ src: 'srcdoc', font: 'ERROR', error: e.message });
                    }
                }
                return results;
            }''')
            print('srcdoc iframes:', srcdoc_results)

            # Test 10: Cross-origin iframes
            print('\n--- Test 10: Cross-Origin Iframes ---')
            await page.goto(f'{BASE_URL}/iframe-initial.html')
            await page.wait_for_load_state('networkidle')
            await page.wait_for_timeout(2000)

            cross_origin_results = await page.evaluate('''() => {
                const iframes = document.querySelectorAll('iframe');
                const results = [];
                for (const iframe of iframes) {
                    try {
                        const origin = new URL(iframe.src).origin;
                        const doc = iframe.contentDocument;
                        if (doc) {
                            const bodyFont = getComputedStyle(doc.body).fontFamily;
                            results.push({ src: iframe.src, origin, font: bodyFont });
                        }
                    } catch (e) {
                        results.push({ src: iframe.src, font: 'CROSS-ORIGIN (access denied)' });
                    }
                }
                return results;
            }''')
            print('Cross-origin iframes:', cross_origin_results)

            print('\n=== All tests completed ===')

        except Exception as err:
            print(f'Test error: {err}')
            import traceback
            traceback.print_exc()
        finally:
            await browser.close()

if __name__ == '__main__':
    asyncio.run(run_tests())
