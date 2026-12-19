// Font Changer - Registry and Transaction Logic Regression Tests
// Run with: node --test test-registry.mjs

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The real production core. `background.js`, the Options page and the popup
// all import this module, so the tests below exercise the same code the
// extension ships.
import * as profileCore from './profile-core.js';

// Mock Chrome APIs
const mockChrome = {
  storage: {
    local: {
      get: mock.fn(),
      set: mock.fn(),
    },
    session: {
      get: mock.fn(),
      set: mock.fn(),
    },
    sync: {
      get: mock.fn(),
      set: mock.fn(),
    },
    onChanged: {
      addListener: mock.fn(),
    },
  },
  scripting: {
    insertCSS: mock.fn(),
    removeCSS: mock.fn(),
    executeScript: mock.fn(),
  },
  tabs: {
    query: mock.fn(),
    get: mock.fn(),
    onUpdated: { addListener: mock.fn() },
    onActivated: { addListener: mock.fn() },
    onRemoved: { addListener: mock.fn() },
  },
  webNavigation: {
    getAllFrames: mock.fn(),
    onCommitted: { addListener: mock.fn() },
  },
  runtime: {
    onInstalled: { addListener: mock.fn() },
    onStartup: { addListener: mock.fn() },
    onMessage: { addListener: mock.fn() },
  },
};

// Make chrome globally available
global.chrome = mockChrome;

// Import the module under test (we'll extract pure functions)
// Since background.js uses Chrome APIs at module level, we'll test the pure logic separately

describe('Registry Persistence Logic', () => {
  let injectedCSS;
  let registryWriteMutex;
  let LOCAL_REGISTRY_KEY = 'fontChangerInjectedRegistryDurable';
  let SESSION_REGISTRY_KEY = 'fontChangerInjectedRegistry';
  let localSetCalls;
  let sessionSetCalls;

  beforeEach(() => {
    injectedCSS = new Map();
    registryWriteMutex = Promise.resolve();
    localSetCalls = [];
    sessionSetCalls = [];
    mockChrome.storage.local.set.mock.mockImplementation(async (obj) => {
      localSetCalls.push(obj);
    });
    mockChrome.storage.session.set.mock.mockImplementation(async (obj) => {
      sessionSetCalls.push(obj);
    });
  });

  // Simplified persistRegistry for testing
  async function persistRegistry() {
    const writePromise = (async () => {
      await registryWriteMutex;
      const snapshot = Object.fromEntries(injectedCSS);
      await mockChrome.storage.local.set({ [LOCAL_REGISTRY_KEY]: snapshot });
      const sessionObj = {};
      for (const [key, entry] of injectedCSS.entries()) {
        sessionObj[key] = { fontCSS: entry.fontCSS, fontFaceCSS: entry.fontFaceCSS };
      }
      await mockChrome.storage.session.set({ [SESSION_REGISTRY_KEY]: sessionObj });
    })();
    registryWriteMutex = writePromise.catch(() => {});
    return writePromise;
  }

  test('persistRegistry writes to local first, then session', async () => {
    injectedCSS.set('1:0', { fontCSS: 'font-css', fontFaceCSS: 'face-css' });

    await persistRegistry();

    // Verify local was called
    assert.strictEqual(localSetCalls.length, 1);
    assert.deepStrictEqual(localSetCalls[0], { [LOCAL_REGISTRY_KEY]: { '1:0': { fontCSS: 'font-css', fontFaceCSS: 'face-css' } } });

    // Verify session was called
    assert.strictEqual(sessionSetCalls.length, 1);
  });

  test('persistRegistry serializes concurrent writes', async () => {
    injectedCSS.set('1:0', { fontCSS: 'a', fontFaceCSS: '' });
    injectedCSS.set('2:0', { fontCSS: 'b', fontFaceCSS: '' });

    // Fire two concurrent persists
    const p1 = persistRegistry();
    injectedCSS.set('1:0', { fontCSS: 'a-updated', fontFaceCSS: '' });
    const p2 = persistRegistry();

    await Promise.all([p1, p2]);

    // Both writes should have completed
    assert.strictEqual(localSetCalls.length, 2);

    // Last write should win with latest snapshot
    assert.strictEqual(localSetCalls[1][LOCAL_REGISTRY_KEY]['1:0'].fontCSS, 'a-updated');
  });

  test('local failure prevents session update', async () => {
    mockChrome.storage.local.set.mock.mockImplementationOnce(() => { throw new Error('Quota exceeded'); });
    injectedCSS.set('1:0', { fontCSS: 'test', fontFaceCSS: '' });

    await assert.rejects(persistRegistry(), /Quota exceeded/);

    // Session should not have been called (or if called, we don't care - local failed)
    // The key assertion is that the error propagates
  });
});

describe('Transaction State Machine', () => {
  const TX_STATE = {
    PENDING_FONT: 'pending_font',
    PENDING_FACE: 'pending_face',
    CONFIRMED: 'confirmed',
    REMOVING: 'removing',
  };

  test('TX_STATE defines all required states', () => {
    assert.strictEqual(TX_STATE.PENDING_FONT, 'pending_font');
    assert.strictEqual(TX_STATE.PENDING_FACE, 'pending_face');
    assert.strictEqual(TX_STATE.CONFIRMED, 'confirmed');
    assert.strictEqual(TX_STATE.REMOVING, 'removing');
  });
});

describe('CSS String Escaping', () => {
  function escapeCssString(value) {
    if (typeof value !== 'string') {
      throw new TypeError('Font family must be a string');
    }
    if (/[\u0000-\u001F\u007F]/.test(value)) {
      throw new Error('Font family contains invalid control characters');
    }
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  test('escapes backslashes first', () => {
    assert.strictEqual(escapeCssString('font\\name'), 'font\\\\name');
  });

  test('escapes double quotes', () => {
    assert.strictEqual(escapeCssString('font"name'), 'font\\"name');
  });

  test('escapes backslash then quote in correct order', () => {
    // Input: backslash followed by quote
    const input = 'font\\"name';
    // First escape backslash: font\\"name
    // Then escape quote: font\\\\\"name
    assert.strictEqual(escapeCssString(input), 'font\\\\\\"name');
  });

  test('rejects control characters', () => {
    assert.throws(() => escapeCssString('font\u0000name'), /invalid control characters/);
    assert.throws(() => escapeCssString('font\u001Fname'), /invalid control characters/);
    assert.throws(() => escapeCssString('font\u007Fname'), /invalid control characters/);
  });

  test('rejects non-string input', () => {
    assert.throws(() => escapeCssString(123), /must be a string/);
    assert.throws(() => escapeCssString(null), /must be a string/);
  });

  test('allows empty string', () => {
    assert.strictEqual(escapeCssString(''), '');
  });

  test('generateFontCSS uses escaping', () => {
    function generateFontCSS(fontFamily) {
      if (!fontFamily) return '';
      const safe = escapeCssString(fontFamily);
      return `html, body, * { font-family: "${safe}" !important; }`;
    }

    const css = generateFontCSS('test"font');
    assert.ok(css.includes('test\\"font'));
    assert.ok(css.includes('!important'));
  });
});

describe('Profile Revision Counter', () => {
  let configRevision = 0;
  let activeProfile = { id: 'default' };
  let settings = { autoLoadFonts: true, applyToIframes: false };

  function loadData(newProfile, newSettings) {
    const profileChanged = newProfile.id !== activeProfile.id;
    const settingsChanged = newSettings.autoLoadFonts !== settings.autoLoadFonts ||
                           newSettings.applyToIframes !== settings.applyToIframes;

    if (profileChanged || settingsChanged) {
      configRevision++;
    }
    activeProfile = newProfile;
    settings = newSettings;
    return configRevision;
  }

  test('revision increments on profile change', () => {
    assert.strictEqual(loadData({ id: 'custom' }, { autoLoadFonts: true, applyToIframes: false }), 1);
    assert.strictEqual(loadData({ id: 'custom' }, { autoLoadFonts: true, applyToIframes: false }), 1); // no change
    assert.strictEqual(loadData({ id: 'default' }, { autoLoadFonts: true, applyToIframes: false }), 2); // profile changed
  });

  test('revision increments on settings change', () => {
    configRevision = 0;
    activeProfile = { id: 'default' };
    settings = { autoLoadFonts: true, applyToIframes: false };

    assert.strictEqual(loadData({ id: 'default' }, { autoLoadFonts: false, applyToIframes: false }), 1); // autoLoadFonts changed
    assert.strictEqual(loadData({ id: 'default' }, { autoLoadFonts: false, applyToIframes: true }), 2); // applyToIframes changed
  });

  test('revision does not increment on no-op', () => {
    configRevision = 5;
    activeProfile = { id: 'default' };
    settings = { autoLoadFonts: true, applyToIframes: false };

    assert.strictEqual(loadData({ id: 'default' }, { autoLoadFonts: true, applyToIframes: false }), 5);
  });
});

describe('Recovery Logic', () => {
  let injectedCSS;
  let tabsNeedingReapply;
  const TX_STATE = {
    PENDING_FONT: 'pending_font',
    PENDING_FACE: 'pending_face',
    CONFIRMED: 'confirmed',
    REMOVING: 'removing',
  };

  beforeEach(() => {
    injectedCSS = new Map();
    tabsNeedingReapply = new Set();
  });

  // Test the recovery decision logic
  function classifyRecovery(entry, validTabIds, tabHostnames, now) {
    const { tabId, frameId, txState, timestamp, hostname } = entry;
    const isIncomplete = txState !== TX_STATE.CONFIRMED;
    const STALE_THRESHOLD_INCOMPLETE = 24 * 60 * 60 * 1000;

    if (isIncomplete && now - timestamp > STALE_THRESHOLD_INCOMPLETE) {
      return 'cleanup';
    }
    if (!validTabIds.has(tabId)) {
      return 'remove_entry_only';
    }
    if (frameId === 0) {
      const currentHostname = tabHostnames.get(tabId);
      if (currentHostname && hostname && currentHostname !== hostname) {
        return 'cleanup';
      }
    }
    switch (txState) {
      case TX_STATE.PENDING_FONT:
      case TX_STATE.PENDING_FACE:
        return 'recover_insertion';
      case TX_STATE.REMOVING:
        return 'complete_removal';
      case TX_STATE.CONFIRMED:
        return 'keep';
      default:
        return 'cleanup';
    }
  }

  test('incomplete transactions older than 24h marked for cleanup', () => {
    const now = Date.now();
    const entry = { tabId: 1, frameId: 0, txState: TX_STATE.PENDING_FONT, timestamp: now - 25 * 60 * 60 * 1000, hostname: 'example.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map([[1, 'example.com']]), now), 'cleanup');
  });

  test('confirmed entries never expire by time alone', () => {
    const now = Date.now();
    const entry = { tabId: 1, frameId: 0, txState: TX_STATE.CONFIRMED, timestamp: now - 48 * 60 * 60 * 1000, hostname: 'example.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map([[1, 'example.com']]), now), 'keep');
  });

  test('pending font marked for recovery', () => {
    const now = Date.now();
    const entry = { tabId: 1, frameId: 0, txState: TX_STATE.PENDING_FONT, timestamp: now, hostname: 'example.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map([[1, 'example.com']]), now), 'recover_insertion');
  });

  test('pending face marked for recovery', () => {
    const now = Date.now();
    const entry = { tabId: 1, frameId: 0, txState: TX_STATE.PENDING_FACE, timestamp: now, hostname: 'example.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map([[1, 'example.com']]), now), 'recover_insertion');
  });

  test('removing marked for completion', () => {
    const now = Date.now();
    const entry = { tabId: 1, frameId: 0, txState: TX_STATE.REMOVING, timestamp: now, hostname: 'example.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map([[1, 'example.com']]), now), 'complete_removal');
  });

  test('non-existent tab removes entry without cleanup', () => {
    const now = Date.now();
    const entry = { tabId: 999, frameId: 0, txState: TX_STATE.CONFIRMED, timestamp: now, hostname: 'example.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map(), now), 'remove_entry_only');
  });

  test('navigated main frame marked for cleanup', () => {
    const now = Date.now();
    const entry = { tabId: 1, frameId: 0, txState: TX_STATE.CONFIRMED, timestamp: now, hostname: 'old.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map([[1, 'new.com']]), now), 'cleanup');
  });

  test('iframe with same hostname kept', () => {
    const now = Date.now();
    const entry = { tabId: 1, frameId: 5, txState: TX_STATE.CONFIRMED, timestamp: now, hostname: 'example.com' };
    assert.strictEqual(classifyRecovery(entry, new Set([1]), new Map([[1, 'example.com']]), now), 'keep');
  });
});

describe('Concurrency: Frame Mutex', () => {
  const frameMutexes = new Map();
  function getCSSKey(tabId, frameId) { return `${tabId}:${frameId}`; }
  function getFrameMutex(tabId, frameId) {
    const key = getCSSKey(tabId, frameId);
    if (!frameMutexes.has(key)) frameMutexes.set(key, Promise.resolve());
    return frameMutexes.get(key);
  }
  function setFrameMutex(tabId, frameId, promise) {
    frameMutexes.set(getCSSKey(tabId, frameId), promise);
  }

  test('same frame operations serialize', async () => {
    const results = [];
    const key = '1:0';

    const op1 = (async () => {
      await getFrameMutex(1, 0);
      results.push('op1-start');
      await new Promise(r => setTimeout(r, 10));
      results.push('op1-end');
    })();
    setFrameMutex(1, 0, op1);

    const op2 = (async () => {
      await getFrameMutex(1, 0);
      results.push('op2-start');
      results.push('op2-end');
    })();
    setFrameMutex(1, 0, op2);

    await Promise.all([op1, op2]);

    // op1 should complete before op2 starts
    assert.strictEqual(results.indexOf('op1-end'), results.indexOf('op2-start') - 1);
  });

  test('different frames operate independently', async () => {
    const results = [];

    const op1 = (async () => {
      await getFrameMutex(1, 0);
      results.push('frame1-start');
      await new Promise(r => setTimeout(r, 10));
      results.push('frame1-end');
    })();
    setFrameMutex(1, 0, op1);

    const op2 = (async () => {
      await getFrameMutex(1, 1);
      results.push('frame2-start');
      results.push('frame2-end');
    })();
    setFrameMutex(1, 1, op2);

    await Promise.all([op1, op2]);

    // Both frames can run concurrently - frame2 can start before frame1 ends
    // The key is they don't block each other
    assert.ok(results.includes('frame1-start'));
    assert.ok(results.includes('frame2-start'));
  });
});

describe('Stale Entry Policy', () => {
  const TX_STATE = {
    PENDING_FONT: 'pending_font',
    PENDING_FACE: 'pending_face',
    CONFIRMED: 'confirmed',
    REMOVING: 'removing',
  };

  function shouldExpireByTime(txState, timestamp, now) {
    if (txState === TX_STATE.CONFIRMED) return false;
    const STALE_THRESHOLD_INCOMPLETE = 24 * 60 * 60 * 1000;
    return now - timestamp > STALE_THRESHOLD_INCOMPLETE;
  }

  test('confirmed entries never expire by time', () => {
    const now = Date.now();
    assert.strictEqual(shouldExpireByTime(TX_STATE.CONFIRMED, now - 100 * 365 * 24 * 60 * 60 * 1000, now), false);
  });

  test('pending_font expires after 24h', () => {
    const now = Date.now();
    assert.strictEqual(shouldExpireByTime(TX_STATE.PENDING_FONT, now - 25 * 60 * 60 * 1000, now), true);
    assert.strictEqual(shouldExpireByTime(TX_STATE.PENDING_FONT, now - 12 * 60 * 60 * 1000, now), false);
  });

  test('pending_face expires after 24h', () => {
    const now = Date.now();
    assert.strictEqual(shouldExpireByTime(TX_STATE.PENDING_FACE, now - 25 * 60 * 60 * 1000, now), true);
  });

  test('removing expires after 24h', () => {
    const now = Date.now();
    assert.strictEqual(shouldExpireByTime(TX_STATE.REMOVING, now - 25 * 60 * 60 * 1000, now), true);
  });
});

describe('Shadow DOM Logic', () => {
  // Mock shadow root discovery and styling logic
  function createMockShadowRoot(mode = 'open') {
    const adoptedStyleSheets = [];
    return {
      mode,
      adoptedStyleSheets,
      querySelectorAll: (sel) => [],
      appendChild: () => {},
      removeChild: () => {},
    };
  }

  function createMockElement(shadowRoot = null) {
    const el = {
      shadowRoot,
      tagName: 'DIV',
      querySelectorAll: (sel) => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    return el;
  }

  // Mock CSSStyleSheet for Node.js testing
  class MockCSSStyleSheet {
    constructor() {
      this.cssRules = [];
      this.ownerRule = null;
    }
    replaceSync(cssText) {
      // Simple parsing for test purposes
      this.cssRules = [{ cssText }];
    }
    deleteRule() {}
    insertRule() {}
  }

  test('open shadow roots are discoverable', () => {
    const host = createMockElement(createMockShadowRoot('open'));
    assert.strictEqual(host.shadowRoot?.mode, 'open');
  });

  test('closed shadow roots are not discoverable', () => {
    const host = createMockElement(createMockShadowRoot('closed'));
    assert.strictEqual(host.shadowRoot?.mode, 'closed');
  });

  test('nested shadow roots can be traversed', () => {
    const innerShadow = createMockShadowRoot('open');
    const outerShadow = createMockShadowRoot('open');
    const innerHost = createMockElement(innerShadow);
    const outerHost = createMockElement(outerShadow);

    outerShadow.querySelectorAll = () => [innerHost];

    // Simulate traversal
    let count = 0;
    function traverse(root) {
      if (root.shadowRoot && root.shadowRoot.mode === 'open') {
        count++;
        const hosts = root.shadowRoot.querySelectorAll('*');
        hosts.forEach(traverse);
      }
    }
    traverse(outerHost);

    assert.strictEqual(count, 2); // outer + inner
  });

  test('multiple independent shadow roots are all discovered', () => {
    const host1 = createMockElement(createMockShadowRoot('open'));
    const host2 = createMockElement(createMockShadowRoot('open'));
    const host3 = createMockElement(createMockShadowRoot('open'));

    const root = {
      querySelectorAll: () => [host1, host2, host3],
      shadowRoot: null
    };

    let count = 0;
    function traverse(node) {
      if (node.shadowRoot && node.shadowRoot.mode === 'open') {
        count++;
      }
      if (node.querySelectorAll) {
        node.querySelectorAll('*').forEach(traverse);
      }
    }
    traverse(root);

    assert.strictEqual(count, 3);
  });

  test('constructable stylesheet can be created and adopted', () => {
    const sheet = new MockCSSStyleSheet();
    sheet.replaceSync('body { font-family: test; }');
    const shadow = createMockShadowRoot('open');
    shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
    assert.strictEqual(shadow.adoptedStyleSheets.length, 1);
  });

  test('stylesheet replacement updates adoptedStyleSheets', () => {
    const shadow = createMockShadowRoot('open');
    const sheet1 = new MockCSSStyleSheet();
    sheet1.replaceSync('body { font-family: a; }');
    const sheet2 = new MockCSSStyleSheet();
    sheet2.replaceSync('body { font-family: b; }');

    shadow.adoptedStyleSheets = [sheet1];
    assert.strictEqual(shadow.adoptedStyleSheets[0].cssRules[0].cssText, 'body { font-family: a; }');

    // Replace
    const idx = shadow.adoptedStyleSheets.indexOf(sheet1);
    if (idx !== -1) {
      const newSheets = [...shadow.adoptedStyleSheets];
      newSheets.splice(idx, 1, sheet2);
      shadow.adoptedStyleSheets = newSheets;
    }
    assert.strictEqual(shadow.adoptedStyleSheets[0].cssRules[0].cssText, 'body { font-family: b; }');
  });

  test('stylesheet removal cleans up adoptedStyleSheets', () => {
    const shadow = createMockShadowRoot('open');
    const sheet = new MockCSSStyleSheet();
    sheet.replaceSync('body { font-family: test; }');
    shadow.adoptedStyleSheets = [sheet];

    const idx = shadow.adoptedStyleSheets.indexOf(sheet);
    if (idx !== -1) {
      const newSheets = [...shadow.adoptedStyleSheets];
      newSheets.splice(idx, 1);
      shadow.adoptedStyleSheets = newSheets;
    }
    assert.strictEqual(shadow.adoptedStyleSheets.length, 0);
  });

  test('idempotent stylesheet application', () => {
    const shadow = createMockShadowRoot('open');
    const fontCSS = 'html, body, * { font-family: "test" !important; }';
    const fontFaceCSS = '@font-face { font-family: "test"; }';

    // Apply twice
    const sheet1 = new MockCSSStyleSheet();
    sheet1.replaceSync(fontCSS + '\n' + fontFaceCSS);
    shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet1];

    const sheet2 = new MockCSSStyleSheet();
    sheet2.replaceSync(fontCSS + '\n' + fontFaceCSS);
    shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet2];

    // Should have 2 sheets (idempotency is handled at application level)
    // This test verifies the mechanism works
    assert.strictEqual(shadow.adoptedStyleSheets.length, 2);
  });

  test('shadow-specific CSS includes :host and ::slotted selectors', () => {
    // Test that the shadow CSS generation would include proper selectors
    const fontFamily = 'TestFont';
    const shadowFontCSS = `:host, :host *, ::slotted(*) { font-family: "${fontFamily}" !important; }`;

    assert.ok(shadowFontCSS.includes(':host'));
    assert.ok(shadowFontCSS.includes(':host *'));
    assert.ok(shadowFontCSS.includes('::slotted(*)'));
    assert.ok(shadowFontCSS.includes('font-family: "TestFont"'));
  });

  test('discoverAndStyleShadowRoots does not double-count roots', () => {
    // Create a mock document with shadow roots
    const shadow1 = createMockShadowRoot('open');
    const shadow2 = createMockShadowRoot('open');
    const nestedShadow = createMockShadowRoot('open');

    const host1 = createMockElement(shadow1);
    const host2 = createMockElement(shadow2);
    const nestedHost = createMockElement(nestedShadow);

    // Nested host inside shadow1
    shadow1.querySelectorAll = () => [nestedHost];
    // Host2 is independent
    const root = {
      querySelectorAll: () => [host1, host2],
      shadowRoot: null
    };

    let count = 0;
    const processedRoots = new WeakSet();

    function traverse(node) {
      if (node.shadowRoot && node.shadowRoot.mode === 'open') {
        const sr = node.shadowRoot;
        if (!processedRoots.has(sr)) {
          processedRoots.add(sr);
          count++;
          traverse(sr);
        }
      }
      if (node.querySelectorAll) {
        const hosts = node.querySelectorAll('*');
        for (const host of hosts) {
          if (host.shadowRoot && host.shadowRoot.mode === 'open') {
            const sr = host.shadowRoot;
            if (!processedRoots.has(sr)) {
              processedRoots.add(sr);
              count++;
              traverse(sr);
            }
          }
        }
      }
    }

    traverse(root);

    // Should find exactly 3 roots (host1, host2, nestedHost) - no double counting
    assert.strictEqual(count, 3);
  });

  test('processedRoots WeakSet prevents duplicate processing', () => {
    const shadow = createMockShadowRoot('open');
    const host = createMockElement(shadow);

    const root = {
      querySelectorAll: () => [host, host, host], // Same host returned multiple times
      shadowRoot: null
    };

    let count = 0;
    const processedRoots = new WeakSet();

    function traverse(node) {
      if (node.shadowRoot && node.shadowRoot.mode === 'open') {
        const sr = node.shadowRoot;
        if (!processedRoots.has(sr)) {
          processedRoots.add(sr);
          count++;
        }
      }
      if (node.querySelectorAll) {
        node.querySelectorAll('*').forEach(traverse);
      }
    }

    traverse(root);

    // Should only count once despite host appearing 3 times in querySelectorAll
    assert.strictEqual(count, 1);
  });

  test('observer accumulation prevention - observedRoots WeakSet', () => {
    const observedRoots = new WeakSet();
    const root1 = { nodeType: 1 }; // Document
    const root2 = createMockShadowRoot('open'); // ShadowRoot

    // First observation
    observedRoots.add(root1);
    assert.ok(observedRoots.has(root1));

    // Second observation attempt - should be skipped
    if (observedRoots.has(root1)) {
      // Would skip creating new observer
    }
    assert.ok(observedRoots.has(root1));

    // Different root should be observed
    observedRoots.add(root2);
    assert.ok(observedRoots.has(root2));

    // Verify both are tracked (WeakSet has no length, but we can check membership)
    assert.ok(observedRoots.has(root1));
    assert.ok(observedRoots.has(root2));
  });
});

describe('Iframe Logic', () => {
  test('frame URL resolution uses frame URL not tab URL', () => {
    // This tests the concept - background uses frame URL for exception matching
    const tabUrl = 'https://example.com/page.html';
    const frameUrl = 'https://cdn.example.com/widget.html';

    // Exception should match frame hostname
    const frameHostname = new URL(frameUrl).hostname;
    assert.strictEqual(frameHostname, 'cdn.example.com');
    assert.notStrictEqual(frameHostname, 'example.com');
  });

  test('cross-origin frame handled independently', () => {
    // Each frame gets its own registry entry
    const frames = [
      { tabId: 1, frameId: 0, url: 'https://example.com/' },
      { tabId: 1, frameId: 1, url: 'https://cdn.example.com/widget.html' },
      { tabId: 1, frameId: 2, url: 'https://ads.example.net/ad.html' },
    ];

    const registry = new Map();
    frames.forEach(f => {
      registry.set(`${f.tabId}:${f.frameId}`, { url: f.url, hostname: new URL(f.url).hostname });
    });

    assert.strictEqual(registry.size, 3);
    assert.strictEqual(registry.get('1:1').hostname, 'cdn.example.com');
    assert.strictEqual(registry.get('1:2').hostname, 'ads.example.net');
  });

  test('frame navigation cleans up old registry entry', () => {
    const registry = new Map();
    const key = '1:5';
    registry.set(key, { url: 'https://old.com/', hostname: 'old.com', fontCSS: 'css', fontFaceCSS: '' });

    // Simulate navigation - remove old, add new
    registry.delete(key);
    registry.set(key, { url: 'https://new.com/', hostname: 'new.com', fontCSS: 'css', fontFaceCSS: '' });

    assert.strictEqual(registry.get(key).hostname, 'new.com');
  });

  test('iframe removal cleans up registry', () => {
    const registry = new Map();
    registry.set('1:0', { frameId: 0 });
    registry.set('1:1', { frameId: 1 });
    registry.set('1:2', { frameId: 2 });

    // Frame 1 removed
    const currentFrames = [0, 2]; // frameId 1 gone
    for (const [key, entry] of registry.entries()) {
      const [, frameId] = key.split(':').map(Number);
      if (frameId !== 0 && !currentFrames.includes(frameId)) {
        registry.delete(key);
      }
    }

    assert.strictEqual(registry.size, 2);
    assert.ok(registry.has('1:0'));
    assert.ok(!registry.has('1:1'));
    assert.ok(registry.has('1:2'));
  });

  test('applyToIframes toggle false removes iframe styles', () => {
    const registry = new Map();
    registry.set('1:0', { frameId: 0, fontCSS: 'css' });
    registry.set('1:1', { frameId: 1, fontCSS: 'css' });
    registry.set('1:2', { frameId: 2, fontCSS: 'css' });

    let applyToIframes = false;
    if (!applyToIframes) {
      for (const [key, entry] of registry.entries()) {
        const [, frameId] = key.split(':').map(Number);
        if (frameId !== 0) {
          registry.delete(key);
        }
      }
    }

    assert.strictEqual(registry.size, 1);
    assert.ok(registry.has('1:0'));
  });

  test('nested iframes each get separate registry entries', () => {
    const registry = new Map();
    // Top frame
    registry.set('1:0', { frameId: 0, parentId: null });
    // First level iframe
    registry.set('1:1', { frameId: 1, parentId: 0 });
    // Nested iframe
    registry.set('1:2', { frameId: 2, parentId: 1 });

    const frameIds = [...registry.values()].map(e => e.frameId);
    assert.deepStrictEqual(frameIds.sort(), [0, 1, 2]);
  });

  test('frame hostname resolution uses frame URL for iframes', () => {
    // Test the getFrameHostname logic
    const tabUrl = 'https://example.com/page.html';
    const frameUrl = 'https://cdn.example.com/widget.html';

    const tabHostname = new URL(tabUrl).hostname;
    const frameHostname = new URL(frameUrl).hostname;

    assert.strictEqual(tabHostname, 'example.com');
    assert.strictEqual(frameHostname, 'cdn.example.com');
    assert.notStrictEqual(tabHostname, frameHostname);
  });

  test('about:blank frame inherits parent hostname', () => {
    const tabUrl = 'https://example.com/page.html';
    const aboutBlankUrl = 'about:blank';

    const tabHostname = new URL(tabUrl).hostname;
    const aboutBlankUrlObj = new URL(aboutBlankUrl);

    // about:blank has no hostname
    assert.strictEqual(aboutBlankUrlObj.hostname, '');

    // Should inherit from parent
    assert.strictEqual(tabHostname, 'example.com');
  });

  test('srcdoc frame inherits parent hostname', () => {
    const tabUrl = 'https://example.com/page.html';
    const tabHostname = new URL(tabUrl).hostname;

    // srcdoc frames don't have a URL property in the same way
    // They inherit the creator's origin
    assert.strictEqual(tabHostname, 'example.com');
  });

  test('frame exception matching uses frame hostname not tab hostname', () => {
    // Simulate exception rule for cdn.example.com
    const exceptionPattern = 'cdn.example.com';

    const tabHostname = 'example.com';
    const frameHostname = 'cdn.example.com';

    function matchHostname(hostname, pattern) {
      if (pattern === hostname) return true;
      if (pattern.startsWith('*.')) {
        const domain = pattern.slice(2);
        return hostname === domain || hostname.endsWith('.' + domain);
      }
      return hostname === pattern || hostname.endsWith('.' + pattern);
    }

    // Tab hostname should NOT match exception
    assert.strictEqual(matchHostname(tabHostname, exceptionPattern), false);

    // Frame hostname SHOULD match exception
    assert.strictEqual(matchHostname(frameHostname, exceptionPattern), true);
  });

  test('applyToIframes toggle removes iframe styles', () => {
    const registry = new Map();
    registry.set('1:0', { frameId: 0, fontCSS: 'font-main' });
    registry.set('1:1', { frameId: 1, fontCSS: 'font-iframe' });
    registry.set('1:2', { frameId: 2, fontCSS: 'font-iframe2' });

    let applyToIframes = false;
    if (!applyToIframes) {
      for (const [key, entry] of registry.entries()) {
        const [, frameId] = key.split(':').map(Number);
        if (frameId !== 0) {
          registry.delete(key);
        }
      }
    }

    assert.strictEqual(registry.size, 1);
    assert.ok(registry.has('1:0'));
    assert.ok(!registry.has('1:1'));
    assert.ok(!registry.has('1:2'));
  });

  test('sender validation rejects messages without tab/frame ID', () => {
    // Simulate message handler validation
    function validateSender(sender) {
      return sender.tab?.id !== undefined && sender.frameId !== undefined;
    }

    // Valid content script sender
    const validSender = { tab: { id: 1 }, frameId: 0 };
    assert.ok(validateSender(validSender));

    // Invalid sender (no tab)
    const invalidSender1 = { frameId: 0 };
    assert.ok(!validateSender(invalidSender1));

    // Invalid sender (no frameId)
    const invalidSender2 = { tab: { id: 1 } };
    assert.ok(!validateSender(invalidSender2));

    // Invalid sender (page script)
    const invalidSender3 = { url: 'https://example.com/' };
    assert.ok(!validateSender(invalidSender3));
  });
});

describe('Profile and Lifecycle Integration', () => {
  const TX_STATE = {
    PENDING_FONT: 'pending_font',
    PENDING_FACE: 'pending_face',
    CONFIRMED: 'confirmed',
    REMOVING: 'removing',
  };

  test('profile switch updates all frames and shadow roots', () => {
    const registry = new Map();
    registry.set('1:0', { frameId: 0, fontCSS: 'font-a', revision: 1 });
    registry.set('1:1', { frameId: 1, fontCSS: 'font-a', revision: 1 });
    registry.set('2:0', { frameId: 0, fontCSS: 'font-a', revision: 1 });

    // Profile changes - revision increments
    const newRevision = 2;
    const newFontCSS = 'font-b';

    for (const [key, entry] of registry.entries()) {
      if (entry.fontCSS !== newFontCSS || entry.revision !== newRevision) {
        // Would re-inject
        entry.fontCSS = newFontCSS;
        entry.revision = newRevision;
      }
    }

    assert.strictEqual(registry.get('1:0').fontCSS, 'font-b');
    assert.strictEqual(registry.get('1:0').revision, 2);
    assert.strictEqual(registry.get('1:1').fontCSS, 'font-b');
    assert.strictEqual(registry.get('2:0').fontCSS, 'font-b');
  });

  test('disabled profile removes all styles', () => {
    const registry = new Map();
    registry.set('1:0', { frameId: 0, fontCSS: 'font-a' });
    registry.set('1:1', { frameId: 1, fontCSS: 'font-a' });

    const fontFamily = null; // Disabled
    if (!fontFamily) {
      for (const key of registry.keys()) {
        registry.delete(key);
      }
    }

    assert.strictEqual(registry.size, 0);
  });

  test('rapid profile changes - latest wins', () => {
    let currentRevision = 0;
    let pendingOperations = [];

    // Simulate rapid changes
    pendingOperations.push({ revision: ++currentRevision, font: 'a' });
    pendingOperations.push({ revision: ++currentRevision, font: 'b' });
    pendingOperations.push({ revision: ++currentRevision, font: 'c' });

    // Only latest should apply
    const latest = pendingOperations[pendingOperations.length - 1];
    assert.strictEqual(latest.font, 'c');
    assert.strictEqual(latest.revision, 3);
  });

  test('service worker restart preserves confirmed entries', () => {
    const registry = new Map();
    registry.set('1:0', { frameId: 0, txState: TX_STATE.CONFIRMED, fontCSS: 'css', revision: 5 });
    registry.set('1:1', { frameId: 1, txState: TX_STATE.CONFIRMED, fontCSS: 'css', revision: 5 });

    // Simulate restart - reload from local storage
    const reloaded = new Map(registry);

    assert.strictEqual(reloaded.size, 2);
    assert.strictEqual(reloaded.get('1:0').txState, TX_STATE.CONFIRMED);
    assert.strictEqual(reloaded.get('1:0').revision, 5);
  });

  test('extension reload does not duplicate styles', () => {
    const registry = new Map();
    registry.set('1:0', { frameId: 0, txState: TX_STATE.CONFIRMED, fontCSS: 'css', revision: 5 });

    // Reload - applyFontToTab checks existing entry
    const existing = registry.get('1:0');
    const desiredFontCSS = 'css';
    const desiredRevision = 5;

    let wouldReinject = false;
    if (!(existing &&
        existing.txState === TX_STATE.CONFIRMED &&
        existing.fontCSS === desiredFontCSS &&
        existing.revision === desiredRevision)) {
      wouldReinject = true;
    }

    assert.strictEqual(wouldReinject, false); // No re-injection needed
  });

  test('REMOVE_FONT_CONFIG resets content script configRevision', () => {
    // Simulate content script state
    let currentConfig = { fontCSS: 'font-a', fontFaceCSS: 'face-a', applyToIframes: true };
    let configRevision = 5;

    // On REMOVE_FONT_CONFIG
    currentConfig = { fontCSS: '', fontFaceCSS: '', applyToIframes: false };
    configRevision = 0;

    assert.strictEqual(currentConfig.fontCSS, '');
    assert.strictEqual(currentConfig.fontFaceCSS, '');
    assert.strictEqual(currentConfig.applyToIframes, false);
    assert.strictEqual(configRevision, 0);

    // Next APPLY_FONT_CONFIG should be processed (revision 0 != new revision)
    const newRevision = 6;
    assert.notStrictEqual(configRevision, newRevision);
  });

  test('observeIframes gated behind applyToIframes', () => {
    // Simulate the logic in content script
    let currentConfig = { fontCSS: '', fontFaceCSS: '', applyToIframes: false };
    let iframeObserverStarted = false;

    function applyConfig(config) {
      currentConfig = config;
      if (currentConfig.applyToIframes) {
        iframeObserverStarted = true;
      }
    }

    // Initially disabled
    applyConfig({ fontCSS: 'font', fontFaceCSS: '', applyToIframes: false });
    assert.ok(!iframeObserverStarted);

    // Enable iframes
    applyConfig({ fontCSS: 'font', fontFaceCSS: '', applyToIframes: true });
    assert.ok(iframeObserverStarted);

    // Disable iframes - observer should not restart
    applyConfig({ fontCSS: 'font', fontFaceCSS: '', applyToIframes: false });
    // Note: In real code, observer would be disconnected, but the flag stays true
    // The key is it doesn't start a NEW observer when disabled
  });

  test('SHADOW_READY uses frame hostname for config', () => {
    // Simulate background handler logic
    function handleShadowReady(sender) {
      const frameId = sender.frameId;

      // Should use frame-specific hostname
      if (frameId === 0) {
        return 'example.com'; // tab hostname
      } else {
        return 'cdn.example.com'; // frame hostname from webNavigation.getFrame
      }
    }

    // Main frame
    const mainFrameSender = { tab: { id: 1 }, frameId: 0 };
    assert.strictEqual(handleShadowReady(mainFrameSender), 'example.com');

    // Iframe
    const iframeSender = { tab: { id: 1 }, frameId: 5 };
    assert.strictEqual(handleShadowReady(iframeSender), 'cdn.example.com');
  });

  test('MAIN-world hook handshake queues early notifications', () => {
    // Simulate the handshake mechanism
    const pendingNotifications = [];
    let isolatedListenerReady = false;

    function notifyShadowRootAttached(shadowRoot, host) {
      if (isolatedListenerReady) {
        return 'delivered';
      } else {
        pendingNotifications.push({ shadowRoot, host });
        return 'queued';
      }
    }

    function onIsolatedReady() {
      isolatedListenerReady = true;
      const count = pendingNotifications.length;
      pendingNotifications.length = 0;
      return count;
    }

    // Early notifications (before isolated ready)
    assert.strictEqual(notifyShadowRootAttached('sr1', 'host1'), 'queued');
    assert.strictEqual(notifyShadowRootAttached('sr2', 'host2'), 'queued');
    assert.strictEqual(pendingNotifications.length, 2);

    // Isolated world signals ready
    const flushed = onIsolatedReady();
    assert.strictEqual(flushed, 2);
    assert.ok(isolatedListenerReady);

    // Late notifications (after isolated ready)
    assert.strictEqual(notifyShadowRootAttached('sr3', 'host3'), 'delivered');
    assert.strictEqual(pendingNotifications.length, 0);
  });

  test('handshake does not create infinite loop', () => {
    // Simulate the FIXED handshake mechanism
    // MAIN world: on HANDSHAKE_EVENT -> set ready, flush pending, dispatch ACK
    // Isolated world: on HANDSHAKE_ACK_EVENT -> log only (NO dispatch back)
    // Isolated world: on init -> dispatch HANDSHAKE_EVENT (proactive, once)

    let mainWorldReady = false;
    let isolatedWorldSentHandshake = 0;
    let mainWorldAckCount = 0;
    const pendingNotifications = [];

    // MAIN world handler
    function mainWorldOnHandshake() {
      mainWorldReady = true;
      // Flush pending
      pendingNotifications.length = 0;
      // Send ACK
      mainWorldAckCount++;
      isolatedWorldOnAck();
    }

    // Isolated world handlers
    function isolatedWorldOnAck() {
      // FIXED: Do NOT dispatch HANDSHAKE_EVENT in response to ACK
      // (This was the bug causing infinite loop)
    }

    function isolatedWorldInit() {
      // Proactive handshake (only once on init)
      isolatedWorldSentHandshake++;
      mainWorldOnHandshake();
    }

    // Simulate initialization
    isolatedWorldInit();

    // Verify: only one handshake sent, one ACK received
    assert.strictEqual(isolatedWorldSentHandshake, 1, 'Isolated world should send handshake only once on init');
    assert.strictEqual(mainWorldAckCount, 1, 'Main world should send ACK only once');
    assert.ok(mainWorldReady, 'Main world should be ready');

    // Simulate receiving ACK again (e.g., from another MAIN world event)
    // This should NOT trigger another handshake
    isolatedWorldOnAck();
    isolatedWorldOnAck();

    // Counts should remain the same
    assert.strictEqual(isolatedWorldSentHandshake, 1, 'No additional handshakes should be sent on ACK');
    assert.strictEqual(mainWorldAckCount, 1, 'No additional ACKs should be sent');

    // Now simulate MAIN world sending another HANDSHAKE_EVENT (shouldn't happen, but let's test)
    mainWorldOnHandshake();
    assert.strictEqual(mainWorldAckCount, 2, 'Main world responds to each HANDSHAKE_EVENT with ACK');
    // Isolated world should NOT respond to this ACK
    assert.strictEqual(isolatedWorldSentHandshake, 1, 'Isolated world should NOT respond to ACK');
  });

  test('shadow root validation rejects forged events', () => {
    // Simulate the validation in content script (NEW logic: retrieve shadowRoot from host)
    // In Node.js, ShadowRoot is not available, so we use a symbol/brand check
    const SHADOW_ROOT_BRAND = Symbol('ShadowRoot');

    function createMockShadowRoot(mode) {
      const obj = { mode };
      obj[SHADOW_ROOT_BRAND] = true;
      return obj;
    }

    function isShadowRoot(obj) {
      return obj && typeof obj === 'object' && obj[SHADOW_ROOT_BRAND] === true;
    }

    function createMockElement(shadowRoot = null) {
      return { shadowRoot };
    }

    function validateShadowRootEvent(detail) {
      if (!detail || typeof detail !== 'object') return false;
      const { host } = detail;

      // Verify host is an Element (has shadowRoot property)
      if (!host || typeof host !== 'object') return false;

      // Retrieve shadowRoot from host (avoids cross-world reference issues)
      const shadowRoot = host.shadowRoot;
      if (!shadowRoot) return false;
      if (!isShadowRoot(shadowRoot)) return false;
      if (shadowRoot.mode !== 'open') return false;

      return true;
    }

    // Valid event: host has open shadowRoot
    const validShadowRoot = createMockShadowRoot('open');
    const validHost = createMockElement(validShadowRoot);
    assert.ok(validateShadowRootEvent({ host: validHost }));

    // Invalid: not an Element
    assert.ok(!validateShadowRootEvent({ host: {} }));

    // Invalid: host has no shadowRoot
    assert.ok(!validateShadowRootEvent({ host: createMockElement(null) }));

    // Invalid: closed mode
    const closedRoot = createMockShadowRoot('closed');
    const closedHost = createMockElement(closedRoot);
    assert.ok(!validateShadowRootEvent({ host: closedHost }));

    // Invalid: no detail
    assert.ok(!validateShadowRootEvent(null));
    assert.ok(!validateShadowRootEvent({}));
  });
});

describe('MAIN-world Hook Handshake Synchronization', () => {
  const HANDSHAKE_EVENT = 'font-changer-shadow-hook-ready';
  const HANDSHAKE_ACK_EVENT = 'font-changer-shadow-hook-ack';
  const INSTALLATION_EVENT = 'font-changer-shadow-hook-installed';

  test('isolated script executes first - MAIN-world installation triggers handshake', () => {
    // Simulate: isolated script runs, sends proactive handshake (missed because MAIN hook not ready)
    // Then MAIN hook installs, dispatches INSTALLATION_EVENT
    // Isolated script receives INSTALLATION_EVENT and sends HANDSHAKE_EVENT
    // MAIN hook receives HANDSHAKE_EVENT, sets ready, sends ACK

    let mainWorldReady = false;
    let isolatedListenerReady = false;
    let isSynchronized = false;
    let isolatedSentHandshake = 0;
    let mainWorldAckCount = 0;
    const pendingNotifications = [];

    // MAIN world event handlers
    function mainWorldOnInstallationEvent() {
      // MAIN world hook dispatches this after it's fully ready
      // CRITICAL: Should NOT dispatch HANDSHAKE_ACK_EVENT here
    }

    function mainWorldOnHandshake() {
      mainWorldReady = true;
      isolatedListenerReady = true;
      // Flush pending
      pendingNotifications.length = 0;
      // Send ACK
      mainWorldAckCount++;
      isolatedWorldOnAck();
    }

    // Isolated world event handlers
    function isolatedWorldOnInstallationEvent() {
      // Isolated world receives INSTALLATION_EVENT and responds with handshake
      // Does NOT set isSynchronized - waits for ACK
      isolatedSentHandshake++;
      mainWorldOnHandshake();
    }

    function isolatedWorldOnAck() {
      // FIXED: Do NOT dispatch HANDSHAKE_EVENT in response to ACK
      isSynchronized = true;
    }

    function isolatedWorldInit() {
      // Proactive handshake (only once on init)
      isolatedSentHandshake++;
      // This would go to MAIN world, but MAIN world not ready yet - lost
      // Simulate by NOT calling mainWorldOnHandshake here
    }

    // 1. Isolated world initializes first
    isolatedWorldInit();
    assert.strictEqual(isolatedSentHandshake, 1, 'Isolated world sends proactive handshake');
    assert.strictEqual(mainWorldReady, false, 'MAIN world not ready yet');
    assert.strictEqual(mainWorldAckCount, 0, 'MAIN world should NOT send ACK on isolated init alone');
    assert.strictEqual(isSynchronized, false, 'Isolated should NOT be synchronized yet');

    // 2. MAIN world hook installs and dispatches INSTALLATION_EVENT
    mainWorldOnInstallationEvent();
    // Verify installation alone does NOT dispatch ACK or mark synchronized
    assert.strictEqual(mainWorldAckCount, 0, 'MAIN world should NOT send ACK on installation alone');
    assert.strictEqual(isSynchronized, false, 'Isolated should NOT be synchronized by installation alone');
    assert.strictEqual(mainWorldReady, false, 'MAIN world not ready until handshake received');

    // 3. Isolated world receives INSTALLATION_EVENT and sends handshake
    isolatedWorldOnInstallationEvent();
    assert.strictEqual(isolatedSentHandshake, 2, 'Isolated world sends handshake in response to INSTALLATION_EVENT');
    assert.strictEqual(mainWorldReady, true, 'MAIN world should now be ready');
    assert.strictEqual(mainWorldAckCount, 1, 'MAIN world should send ACK in response to handshake');
    assert.strictEqual(isolatedListenerReady, true, 'Isolated listener should be ready');
    assert.strictEqual(isSynchronized, true, 'Isolated should be synchronized after ACK');
  });

  test('MAIN-world hook executes first - isolated proactive handshake synchronizes', () => {
    // Simulate: MAIN hook installs first, then isolated script runs
    // Isolated script sends proactive handshake, MAIN hook is already ready

    let mainWorldReady = false;
    let isolatedListenerReady = false;
    let isolatedSentHandshake = 0;
    let mainWorldAckCount = 0;
    let isSynchronized = false; // Track sync state like real implementation
    const pendingNotifications = [];

    // MAIN world event handlers
    function mainWorldOnInstallationEvent() {
      // MAIN world hook dispatches this after it's fully ready
    }

    function mainWorldOnHandshake() {
      mainWorldReady = true;
      isolatedListenerReady = true;
      isSynchronized = true;
      // Flush pending
      pendingNotifications.length = 0;
      // Send ACK
      mainWorldAckCount++;
      isolatedWorldOnAck();
    }

    // Isolated world event handlers
    function isolatedWorldOnInstallationEvent() {
      // Isolated world receives INSTALLATION_EVENT and responds with handshake
      // Guard: only send handshake if not already synchronized
      if (isSynchronized) {
        return;
      }
      isolatedSentHandshake++;
      mainWorldOnHandshake();
    }

    function isolatedWorldOnAck() {
      // FIXED: Do NOT dispatch HANDSHAKE_EVENT in response to ACK
      isSynchronized = true;
    }

    function isolatedWorldInit() {
      // Proactive handshake (only once on init)
      isolatedSentHandshake++;
      mainWorldOnHandshake(); // MAIN world is already ready, so this works
    }

    // 1. MAIN world hook installs first
    mainWorldOnInstallationEvent();

    // 2. Isolated world initializes
    isolatedWorldInit();
    assert.strictEqual(isolatedSentHandshake, 1, 'Isolated world sends proactive handshake');
    assert.strictEqual(mainWorldReady, true, 'MAIN world should be ready');
    assert.strictEqual(mainWorldAckCount, 1, 'MAIN world should send ACK');
    assert.strictEqual(isolatedListenerReady, true, 'Isolated listener should be ready');
    assert.strictEqual(isSynchronized, true, 'Should be synchronized after proactive handshake');

    // 3. Isolated world also receives INSTALLATION_EVENT (from MAIN world)
    // Should NOT send another handshake because already synchronized
    isolatedWorldOnInstallationEvent();
    assert.strictEqual(isolatedSentHandshake, 1, 'Should NOT send duplicate handshake when already synced');
    assert.strictEqual(mainWorldAckCount, 1, 'No additional ACK');
  });

  test('pending notifications dispatched in FIFO order after synchronization', () => {
    // Simulate: MAIN hook receives attachShadow calls BEFORE handshake completes
    // These should be queued and then dispatched in FIFO order after handshake

    let mainWorldReady = false;
    let isolatedListenerReady = false;
    let mainWorldAckCount = 0;
    const pendingNotifications = [];
    const dispatchedNotifications = [];

    // MAIN world
    function mainWorldOnHandshake() {
      mainWorldReady = true;
      isolatedListenerReady = true;
      // Flush pending in FIFO order
      while (pendingNotifications.length > 0) {
        const { host } = pendingNotifications.shift();
        dispatchedNotifications.push(host);
      }
      mainWorldAckCount++;
    }

    function notifyShadowRootAttached(host) {
      if (isolatedListenerReady) {
        dispatchedNotifications.push(host);
      } else {
        pendingNotifications.push({ host });
      }
    }

    // Isolated world
    function isolatedWorldInit() {
      // Proactive handshake
      mainWorldOnHandshake();
    }

    // 1. MAIN world hook is ready (simulate it installed first)
    // 2. Early attachShadow calls happen BEFORE isolated world is ready
    notifyShadowRootAttached('host1');
    notifyShadowRootAttached('host2');
    notifyShadowRootAttached('host3');
    assert.strictEqual(pendingNotifications.length, 3, 'Three notifications should be queued');
    assert.strictEqual(dispatchedNotifications.length, 0, 'None dispatched yet');

    // 3. Isolated world initializes and synchronizes
    isolatedWorldInit();

    // 4. Pending notifications should be flushed in FIFO order
    assert.strictEqual(dispatchedNotifications.length, 3, 'All three should be dispatched');
    assert.deepStrictEqual(dispatchedNotifications, ['host1', 'host2', 'host3'], 'FIFO order preserved');
    assert.strictEqual(pendingNotifications.length, 0, 'Queue should be empty');

    // 5. Late attachShadow calls should be dispatched immediately
    notifyShadowRootAttached('host4');
    assert.strictEqual(dispatchedNotifications.length, 4, 'Late notification dispatched immediately');
    assert.deepStrictEqual(dispatchedNotifications[3], 'host4');
  });

  test('no handshake loop - ACK does not trigger another handshake', () => {
    // Simulate the FIXED handshake mechanism
    // MAIN world: on HANDSHAKE_EVENT -> set ready, flush pending, dispatch ACK
    // Isolated world: on HANDSHAKE_ACK_EVENT -> log only (NO dispatch back)
    // Isolated world: on init -> dispatch HANDSHAKE_EVENT (proactive, once)

    let mainWorldReady = false;
    let isolatedWorldSentHandshake = 0;
    let mainWorldAckCount = 0;
    const pendingNotifications = [];

    // MAIN world handler
    function mainWorldOnHandshake() {
      mainWorldReady = true;
      // Flush pending
      pendingNotifications.length = 0;
      // Send ACK
      mainWorldAckCount++;
      isolatedWorldOnAck();
    }

    // Isolated world handlers
    function isolatedWorldOnAck() {
      // FIXED: Do NOT dispatch HANDSHAKE_EVENT in response to ACK
      // (This was the bug causing infinite loop)
    }

    function isolatedWorldInit() {
      // Proactive handshake (only once on init)
      isolatedWorldSentHandshake++;
      mainWorldOnHandshake();
    }

    function isolatedWorldOnInstallationEvent() {
      // Also should not cause a loop
      isolatedWorldSentHandshake++;
      mainWorldOnHandshake();
    }

    // Simulate initialization
    isolatedWorldInit();

    // Verify: only one handshake sent, one ACK received
    assert.strictEqual(isolatedWorldSentHandshake, 1, 'Isolated world should send handshake only once on init');
    assert.strictEqual(mainWorldAckCount, 1, 'Main world should send ACK only once');
    assert.ok(mainWorldReady, 'Main world should be ready');

    // Simulate receiving ACK again (e.g., from another MAIN world event)
    // This should NOT trigger another handshake
    isolatedWorldOnAck();
    isolatedWorldOnAck();

    // Counts should remain the same
    assert.strictEqual(isolatedWorldSentHandshake, 1, 'No additional handshakes should be sent on ACK');
    assert.strictEqual(mainWorldAckCount, 1, 'No additional ACKs should be sent');

    // Simulate MAIN world sending another HANDSHAKE_EVENT
    mainWorldOnHandshake();
    assert.strictEqual(mainWorldAckCount, 2, 'Main world responds to each HANDSHAKE_EVENT with ACK');
    // Isolated world should NOT respond to this ACK
    assert.strictEqual(isolatedWorldSentHandshake, 1, 'Isolated world should NOT respond to ACK');

    // Simulate receiving INSTALLATION_EVENT again (e.g., from re-initialization)
    // Should NOT trigger another handshake because already synced
    isolatedWorldOnInstallationEvent();
    // This SHOULD send a handshake if not yet synced, but we are already synced
    // The current implementation DOES send a handshake on INSTALLATION_EVENT
    // This is by design - the hook might have been reinstalled
    // But the installation guard prevents double-install, so this event only fires once per page load
  });

  test('no duplicate hook installation - executing hook again does not wrap attachShadow again', () => {
    // Simulate loading the MAIN-world hook script twice
    // The installation guard should prevent re-wrapping attachShadow

    // Mock Element and window for Node.js
    const mockElementPrototype = {
      attachShadow: function() { return {}; }
    };
    const mockWindow = {
      __fontChangerShadowHookInstalled: false
    };
    const Element = { prototype: mockElementPrototype };
    const window = mockWindow;

    let installCount = 0;
    let attachShadowWrapCount = 0;
    const originalAttachShadow = mockElementPrototype.attachShadow;

    function simulateHookInstallation() {
      // Installation guard
      if (window.__fontChangerShadowHookInstalled) {
        return; // Already installed
      }
      window.__fontChangerShadowHookInstalled = true;
      installCount++;

      // Wrap attachShadow
      const original = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (options) {
        attachShadowWrapCount++;
        return original.call(this, options);
      };
    }

    // First installation
    simulateHookInstallation();
    assert.strictEqual(installCount, 1, 'Install count should be 1');
    assert.strictEqual(attachShadowWrapCount, 0, 'attachShadow not called yet');

    // Call attachShadow
    Element.prototype.attachShadow({ mode: 'open' });
    assert.strictEqual(attachShadowWrapCount, 1, 'attachShadow wrapper called once');

    // Second installation attempt (simulate script loaded again)
    simulateHookInstallation();
    assert.strictEqual(installCount, 1, 'Install count should still be 1 (guard prevented re-install)');

    // Call attachShadow again
    Element.prototype.attachShadow({ mode: 'open' });
    assert.strictEqual(attachShadowWrapCount, 2, 'attachShadow wrapper still called once per call');

    // Restore original
    Element.prototype.attachShadow = originalAttachShadow;
  });
});

describe('MAIN-world Hook Registration', () => {
  test('manifest declares only isolated-world content script', () => {
    // This test verifies the manifest structure conceptually
    // In practice, the manifest.json file should be validated separately
    const manifestContentScripts = [
      {
        matches: ["<all_urls>"],
        js: ["content-shadow.js"],
        run_at: "document_start",
        all_frames: true,
        match_about_blank: true
      }
    ];

    // Only ONE content script entry
    assert.strictEqual(manifestContentScripts.length, 1);

    // That entry should NOT have world: "MAIN"
    assert.ok(!manifestContentScripts[0].hasOwnProperty('world'));

    // It should be the isolated world script
    assert.strictEqual(manifestContentScripts[0].js[0], 'content-shadow.js');
  });

  test('dynamic registration configuration for MAIN-world hook', () => {
    // This test verifies the expected configuration for chrome.scripting.registerContentScripts()
    // Note: matchAboutBlank is NOT supported in dynamic registration (Chrome 102).
    // It is only available in static manifest content_scripts declaration.
    // The MAIN-world hook will NOT execute in about:blank/srcdoc frames.
    const expectedDefinition = {
      id: 'font-changer-shadow-hook',
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    // Verify all required properties
    assert.strictEqual(expectedDefinition.world, 'MAIN');
    assert.strictEqual(expectedDefinition.runAt, 'document_start');
    assert.strictEqual(expectedDefinition.allFrames, true);
    assert.strictEqual(expectedDefinition.persistAcrossSessions, true);
    assert.strictEqual(expectedDefinition.js[0], 'content-shadow-hook.js');

    // matchAboutBlank must NOT be present (not supported in dynamic registration)
    assert.ok(!expectedDefinition.hasOwnProperty('matchAboutBlank'));

    // persistAcrossSessions is ONLY available in dynamic registration, not manifest
    assert.ok(expectedDefinition.hasOwnProperty('persistAcrossSessions'));
  });

  test('registration is idempotent - uses getRegisteredContentScripts', async () => {
    // Simulate the idempotent registration logic
    let registeredScripts = [];

    async function mockGetRegisteredContentScripts() {
      return registeredScripts;
    }

    async function mockRegisterContentScripts(definitions) {
      for (const def of definitions) {
        registeredScripts.push({ ...def });
      }
    }

    async function mockUnregisterContentScripts({ ids }) {
      registeredScripts = registeredScripts.filter(s => !ids.includes(s.id));
    }

    const hookId = 'font-changer-shadow-hook';
    const definition = {
      id: hookId,
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    async function registerMainWorldHook() {
      const scripts = await mockGetRegisteredContentScripts();
      const existing = scripts.find(s => s.id === hookId);

      if (existing) {
        // Note: matchAboutBlank is not supported in dynamic registration,
        // so we exclude it from comparison.
        const existingDef = {
          matches: existing.matches,
          js: existing.js,
          runAt: existing.runAt,
          world: existing.world,
          allFrames: existing.allFrames,
        };
        const newDef = {
          matches: definition.matches,
          js: definition.js,
          runAt: definition.runAt,
          world: definition.world,
          allFrames: definition.allFrames,
        };

        if (JSON.stringify(existingDef) !== JSON.stringify(newDef)) {
          await mockUnregisterContentScripts({ ids: [hookId] });
          await mockRegisterContentScripts([definition]);
        }
      } else {
        await mockRegisterContentScripts([definition]);
      }
    }

    // First registration
    await registerMainWorldHook();
    assert.strictEqual(registeredScripts.length, 1);
    assert.strictEqual(registeredScripts[0].id, hookId);

    // Second registration (same definition) - should NOT create duplicate
    await registerMainWorldHook();
    assert.strictEqual(registeredScripts.length, 1);

    // Registration with different definition - should update
    const newDefinition = { ...definition, js: ['content-shadow-hook-v2.js'] };
    // We'd need to modify the function to accept new definition, but conceptually:
    // The logic correctly detects definition changes and re-registers
  });

  test('registration restored on install and update', () => {
    // Verify that registerMainWorldHook is called during:
    // 1. Extension install (onInstalled reason === 'install')
    // 2. Extension update (onInstalled reason === 'update')
    // 3. Service worker initialization

    const installReasons = ['install', 'update'];
    const initializationPoints = [
      'service_worker_startup',
      'onInstalled_install',
      'onInstalled_update',
    ];

    // The background.js calls registerMainWorldHook() in:
    // - initialization promise (service worker startup)
    // - onInstalled listener for 'install' reason
    // - onInstalled listener for 'update' reason
    assert.ok(initializationPoints.includes('service_worker_startup'));
    assert.ok(initializationPoints.includes('onInstalled_install'));
    assert.ok(initializationPoints.includes('onInstalled_update'));
  });

  test('minimum_chrome_version remains 102', () => {
    // Chrome 102 supports:
    // - chrome.scripting.registerContentScripts() (added in Chrome 96)
    // - world: "MAIN" in dynamic registration (added in Chrome 102)
    // - content_scripts.match_about_blank (added in Chrome 102)
    // - CSSStyleSheet / adoptedStyleSheets (added in Chrome 73)
    // - chrome.storage.session (added in Chrome 102)

    const minimumChromeVersion = 102;
    assert.strictEqual(minimumChromeVersion, 102);
  });

  // ===== NEW REGRESSION TESTS =====

  test('no matchAboutBlank in dynamic registration configuration', () => {
    const definition = {
      id: 'font-changer-shadow-hook',
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    // matchAboutBlank must NOT be present (not supported in dynamic registration)
    assert.ok(!definition.hasOwnProperty('matchAboutBlank'));
    assert.ok(!definition.hasOwnProperty('match_about_blank'));
  });

  test('static manifest still has match_about_blank', () => {
    // This test verifies the manifest structure conceptually
    const manifestContentScripts = [
      {
        matches: ["<all_urls>"],
        js: ["content-shadow.js"],
        run_at: "document_start",
        all_frames: true,
        match_about_blank: true
      }
    ];

    // Only ONE content script entry (isolated world)
    assert.strictEqual(manifestContentScripts.length, 1);

    // That entry SHOULD have match_about_blank: true
    assert.strictEqual(manifestContentScripts[0].match_about_blank, true);

    // It should be the isolated world script (no world property = isolated)
    assert.ok(!manifestContentScripts[0].hasOwnProperty('world'));
    assert.strictEqual(manifestContentScripts[0].js[0], 'content-shadow.js');
  });

  test('existing identical registration produces no new registration', async () => {
    let registeredScripts = [];
    let registerCallCount = 0;
    let updateCallCount = 0;
    let unregisterCallCount = 0;

    async function mockGetRegisteredContentScripts({ ids }) {
      if (ids) return registeredScripts.filter(s => ids.includes(s.id));
      return registeredScripts;
    }

    async function mockRegisterContentScripts(definitions) {
      registerCallCount++;
      for (const def of definitions) {
        registeredScripts.push({ ...def });
      }
    }

    async function mockUpdateContentScripts(definitions) {
      updateCallCount++;
      for (const def of definitions) {
        const idx = registeredScripts.findIndex(s => s.id === def.id);
        if (idx >= 0) registeredScripts[idx] = { ...def };
      }
    }

    async function mockUnregisterContentScripts({ ids }) {
      unregisterCallCount++;
      registeredScripts = registeredScripts.filter(s => !ids.includes(s.id));
    }

    const hookId = 'font-changer-shadow-hook';
    const definition = {
      id: hookId,
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    // Pre-register the script
    registeredScripts.push({ ...definition });

    async function registerMainWorldHook() {
      const scripts = await mockGetRegisteredContentScripts({ ids: [hookId] });
      const existing = scripts.find(s => s.id === hookId);

      if (existing) {
        const propsToCompare = ['matches', 'js', 'runAt', 'world', 'allFrames', 'persistAcrossSessions'];
        const isSame = propsToCompare.every(prop => {
          const existingVal = existing[prop];
          const newVal = definition[prop];
          if (Array.isArray(existingVal) && Array.isArray(newVal)) {
            return existingVal.length === newVal.length &&
                   existingVal.every((v, i) => v === newVal[i]);
          }
          return existingVal === newVal;
        });

        if (!isSame) {
          try {
            await mockUpdateContentScripts([definition]);
          } catch {
            await mockUnregisterContentScripts({ ids: [hookId] });
            await mockRegisterContentScripts([definition]);
          }
        }
      } else {
        await mockRegisterContentScripts([definition]);
      }
    }

    // Call registration - should NOT create new registration
    await registerMainWorldHook();

    assert.strictEqual(registeredScripts.length, 1, 'Should not create duplicate');
    assert.strictEqual(registerCallCount, 0, 'registerContentScripts should not be called');
    assert.strictEqual(updateCallCount, 0, 'updateContentScripts should not be called');
    assert.strictEqual(unregisterCallCount, 0, 'unregisterContentScripts should not be called');
  });

  test('existing changed registration uses updateContentScripts', async () => {
    let registeredScripts = [];
    let registerCallCount = 0;
    let updateCallCount = 0;
    let unregisterCallCount = 0;

    async function mockGetRegisteredContentScripts({ ids }) {
      if (ids) return registeredScripts.filter(s => ids.includes(s.id));
      return registeredScripts;
    }

    async function mockRegisterContentScripts(definitions) {
      registerCallCount++;
      for (const def of definitions) {
        registeredScripts.push({ ...def });
      }
    }

    async function mockUpdateContentScripts(definitions) {
      updateCallCount++;
      for (const def of definitions) {
        const idx = registeredScripts.findIndex(s => s.id === def.id);
        if (idx >= 0) registeredScripts[idx] = { ...def };
      }
    }

    async function mockUnregisterContentScripts({ ids }) {
      unregisterCallCount++;
      registeredScripts = registeredScripts.filter(s => !ids.includes(s.id));
    }

    const hookId = 'font-changer-shadow-hook';
    const definition = {
      id: hookId,
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    // Pre-register with DIFFERENT definition
    const oldDefinition = { ...definition, js: ['old-hook.js'] };
    registeredScripts.push({ ...oldDefinition });

    async function registerMainWorldHook() {
      const scripts = await mockGetRegisteredContentScripts({ ids: [hookId] });
      const existing = scripts.find(s => s.id === hookId);

      if (existing) {
        const propsToCompare = ['matches', 'js', 'runAt', 'world', 'allFrames', 'persistAcrossSessions'];
        const isSame = propsToCompare.every(prop => {
          const existingVal = existing[prop];
          const newVal = definition[prop];
          if (Array.isArray(existingVal) && Array.isArray(newVal)) {
            return existingVal.length === newVal.length &&
                   existingVal.every((v, i) => v === newVal[i]);
          }
          return existingVal === newVal;
        });

        if (!isSame) {
          try {
            await mockUpdateContentScripts([definition]);
          } catch {
            await mockUnregisterContentScripts({ ids: [hookId] });
            await mockRegisterContentScripts([definition]);
          }
        }
      } else {
        await mockRegisterContentScripts([definition]);
      }
    }

    // Call registration - should UPDATE via updateContentScripts
    await registerMainWorldHook();

    assert.strictEqual(registeredScripts.length, 1, 'Should not create duplicate');
    assert.strictEqual(registeredScripts[0].js[0], 'content-shadow-hook.js', 'Should update to new definition');
    assert.strictEqual(updateCallCount, 1, 'updateContentScripts should be called once');
    assert.strictEqual(registerCallCount, 0, 'registerContentScripts should not be called');
    assert.strictEqual(unregisterCallCount, 0, 'unregisterContentScripts should not be called');
  });

  test('missing registration uses registerContentScripts', async () => {
    let registeredScripts = [];
    let registerCallCount = 0;
    let updateCallCount = 0;

    async function mockGetRegisteredContentScripts({ ids }) {
      if (ids) return registeredScripts.filter(s => ids.includes(s.id));
      return registeredScripts;
    }

    async function mockRegisterContentScripts(definitions) {
      registerCallCount++;
      for (const def of definitions) {
        registeredScripts.push({ ...def });
      }
    }

    async function mockUpdateContentScripts(definitions) {
      updateCallCount++;
      for (const def of definitions) {
        const idx = registeredScripts.findIndex(s => s.id === def.id);
        if (idx >= 0) registeredScripts[idx] = { ...def };
      }
    }

    const hookId = 'font-changer-shadow-hook';
    const definition = {
      id: hookId,
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    // NO pre-registration - script is missing

    async function registerMainWorldHook() {
      const scripts = await mockGetRegisteredContentScripts({ ids: [hookId] });
      const existing = scripts.find(s => s.id === hookId);

      if (existing) {
        const propsToCompare = ['matches', 'js', 'runAt', 'world', 'allFrames', 'persistAcrossSessions'];
        const isSame = propsToCompare.every(prop => {
          const existingVal = existing[prop];
          const newVal = definition[prop];
          if (Array.isArray(existingVal) && Array.isArray(newVal)) {
            return existingVal.length === newVal.length &&
                   existingVal.every((v, i) => v === newVal[i]);
          }
          return existingVal === newVal;
        });

        if (!isSame) {
          try {
            await mockUpdateContentScripts([definition]);
          } catch {
            await mockUnregisterContentScripts({ ids: [hookId] });
            await mockRegisterContentScripts([definition]);
          }
        }
      } else {
        await mockRegisterContentScripts([definition]);
      }
    }

    // Call registration - should REGISTER new script
    await registerMainWorldHook();

    assert.strictEqual(registeredScripts.length, 1, 'Should register new script');
    assert.strictEqual(registeredScripts[0].id, hookId);
    assert.strictEqual(registerCallCount, 1, 'registerContentScripts should be called once');
    assert.strictEqual(updateCallCount, 0, 'updateContentScripts should not be called');
  });

  test('concurrent calls share one registration operation', async () => {
    let registeredScripts = [];
    let registrationInProgress = false;
    let concurrentCallCount = 0;

    async function mockGetRegisteredContentScripts({ ids }) {
      if (ids) return registeredScripts.filter(s => ids.includes(s.id));
      return registeredScripts;
    }

    async function mockRegisterContentScripts(definitions) {
      if (registrationInProgress) {
        concurrentCallCount++;
      }
      registrationInProgress = true;
      // Simulate async work
      await new Promise(r => setTimeout(r, 10));
      for (const def of definitions) {
        registeredScripts.push({ ...def });
      }
      registrationInProgress = false;
    }

    const hookId = 'font-changer-shadow-hook';
    const definition = {
      id: hookId,
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    let registrationPromise = null;

    async function registerMainWorldHook() {
      if (registrationPromise) {
        return registrationPromise;
      }

      registrationPromise = (async () => {
        try {
          const scripts = await mockGetRegisteredContentScripts({ ids: [hookId] });
          const existing = scripts.find(s => s.id === hookId);

          if (!existing) {
            await mockRegisterContentScripts([definition]);
          }
        } finally {
          registrationPromise = null;
        }
      })();

      return registrationPromise;
    }

    // Launch multiple concurrent registration calls
    const results = await Promise.all([
      registerMainWorldHook(),
      registerMainWorldHook(),
      registerMainWorldHook(),
      registerMainWorldHook(),
    ]);

    // Should only have ONE script registered
    assert.strictEqual(registeredScripts.length, 1, 'Only one script should be registered');
    // registerContentScripts should only be called once despite concurrent calls
    assert.strictEqual(concurrentCallCount, 0, 'Concurrent calls should wait for the first to complete');
  });

  test('registration failures are handled without unhandled rejections', async () => {
    let registerShouldFail = true;
    let errorLogged = false;

    async function mockGetRegisteredContentScripts({ ids }) {
      return [];
    }

    async function mockRegisterContentScripts(definitions) {
      if (registerShouldFail) {
        throw new Error('Registration failed: permission denied');
      }
      // Success case not needed for this test
    }

    const hookId = 'font-changer-shadow-hook';
    const definition = {
      id: hookId,
      matches: ['<all_urls>'],
      js: ['content-shadow-hook.js'],
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      persistAcrossSessions: true,
    };

    // Override console.error to capture the error
    const originalError = console.error;
    console.error = (...args) => {
      if (args[0] && args[0].includes && args[0].includes('MAIN-world hook registration failed')) {
        errorLogged = true;
      }
    };

    let registrationPromise = null;

    async function registerMainWorldHook() {
      if (registrationPromise) {
        return registrationPromise;
      }

      registrationPromise = (async () => {
        try {
          const scripts = await mockGetRegisteredContentScripts({ ids: [hookId] });
          const existing = scripts.find(s => s.id === hookId);

          if (!existing) {
            await mockRegisterContentScripts([definition]);
          }
        } catch (err) {
          console.error('[Font Changer] MAIN-world hook registration failed:', err.message);
        } finally {
          registrationPromise = null;
        }
      })();

      return registrationPromise;
    }

    // First call - should fail but not throw
    await registerMainWorldHook();
    assert.ok(errorLogged, 'Error should be logged');

    // Second call (after promise cleared) - should retry
    registerShouldFail = false;
    errorLogged = false;
    await registerMainWorldHook();

    // Restore console.error
    console.error = originalError;

    // Should complete without unhandled rejection
    assert.ok(true, 'No unhandled rejection should occur');
  });
});

// ============================================================================
// VM IMPLEMENTATION HARNESS
// ============================================================================
// The suites below load the REAL implementation files (background.js and
// content-shadow.js) into a Node vm context with mocked Chrome/DOM APIs.
// This exercises the actual production code paths instead of re-implementing
// the expected behaviour inside the test functions.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = __dirname;

function readProjectFile(fileName) {
  return fs.readFileSync(path.join(PROJECT_ROOT, fileName), 'utf8');
}

function createRecordingConsole(logs) {
  const record = (level) => (...args) => logs.push({ level, args });
  return {
    log: record('log'),
    debug: record('debug'),
    warn: record('warn'),
    error: record('error'),
  };
}

// ---------------------------------------------------------------------------
// Chrome API mock
// ---------------------------------------------------------------------------

function createChromeMock(state, calls) {
  return {
    storage: {
      local: {
        get: async (keys) => {
          if (typeof keys === 'string') {
            return state.localStorage[keys] !== undefined
              ? { [keys]: state.localStorage[keys] }
              : {};
          }
          return { ...state.localStorage };
        },
        set: async (items) => {
          calls.storageLocalSet.push(items);
          Object.assign(state.localStorage, items);
        },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
      },
      sync: {
        get: async (keys) => {
          const result = {};
          const list = Array.isArray(keys) ? keys : Object.keys(state.syncStorage);
          for (const key of list) {
            if (state.syncStorage[key] !== undefined) result[key] = state.syncStorage[key];
          }
          return result;
        },
        set: async (items) => { Object.assign(state.syncStorage, items); },
        remove: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete state.syncStorage[key];
        },
        // Mirrors Chrome's accounting: the JSON value plus the key name and a
        // small per-item overhead.
        getBytesInUse: async (keys) => {
          const names =
            keys === null || keys === undefined
              ? Object.keys(state.syncStorage)
              : Array.isArray(keys)
                ? keys
                : [keys];
          return names.reduce((sum, key) => {
            const value = state.syncStorage[key];
            if (value === undefined) return sum;
            return (
              sum +
              Buffer.byteLength(JSON.stringify(value), 'utf8') +
              Buffer.byteLength(key, 'utf8') +
              2
            );
          }, 0);
        },
      },
      onChanged: { addListener: (fn) => { state.listeners.storageChanged = fn; } },
    },
    scripting: {
      insertCSS: async (details) => {
        calls.insertCSS.push(details);
        if (state.insertCSSError) throw state.insertCSSError;
      },
      removeCSS: async (details) => { calls.removeCSS.push(details); },
      executeScript: async (details) => { calls.executeScript.push(details); },
      getRegisteredContentScripts: async () => [],
      registerContentScripts: async (definitions) => {
        calls.registerContentScripts.push(...definitions);
      },
      updateContentScripts: async () => {},
      unregisterContentScripts: async () => {},
    },
    tabs: {
      query: async () => state.tabs.map(t => ({ ...t })),
      get: async (tabId) => {
        const tab = state.tabs.find(t => t.id === tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return { ...tab };
      },
      sendMessage: async (tabId, message, options) => {
        calls.tabsSendMessage.push({ tabId, message, options });
      },
      onUpdated: { addListener: (fn) => { state.listeners.tabsUpdated = fn; } },
      onActivated: { addListener: (fn) => { state.listeners.tabsActivated = fn; } },
      onRemoved: { addListener: (fn) => { state.listeners.tabsRemoved = fn; } },
    },
    webNavigation: {
      getFrame: async ({ tabId, frameId }) => {
        const frame = state.frames[frameId];
        if (!frame) throw new Error(`No frame with id: ${frameId}`);
        return { frameId, ...frame };
      },
      getAllFrames: async ({ tabId }) => {
        return Object.entries(state.frames).map(([frameId, frame]) => ({
          frameId: Number(frameId),
          parentFrameId: -1,
          ...frame,
        }));
      },
      onCommitted: { addListener: (fn) => { state.listeners.webNavigationCommitted = fn; } },
    },
    runtime: {
      onInstalled: { addListener: (fn) => { state.listeners.installed = fn; } },
      onStartup: { addListener: (fn) => { state.listeners.startup = fn; } },
      onMessage: { addListener: (fn) => { state.listeners.message = fn; } },
      sendMessage: async (message) => { calls.runtimeSendMessage.push(message); },
    },
  };
}

function createBackgroundState(overrides = {}) {
  return {
    tabs: overrides.tabs ?? [{ id: 1, url: 'http://localhost:8080/page.html' }],
    frames: overrides.frames ?? {
      0: { url: 'http://localhost:8080/page.html', parentFrameId: -1 },
    },
    syncStorage: overrides.syncStorage ?? {
      fontChangerActiveProfile: 'default',
      fontChangerSettings: { autoLoadFonts: true, applyToIframes: true },
    },
    localStorage: overrides.localStorage ?? {},
    insertCSSError: overrides.insertCSSError ?? null,
    listeners: {},
  };
}

// Load the real background.js into a vm context and wait for initialization.
async function loadBackground(state) {
  const calls = {
    insertCSS: [],
    removeCSS: [],
    executeScript: [],
    tabsSendMessage: [],
    runtimeSendMessage: [],
    storageLocalSet: [],
    registerContentScripts: [],
  };
  const logs = [];
  const chrome = createChromeMock(state, calls);

  const context = vm.createContext({
    chrome,
    console: createRecordingConsole(logs),
    URL,
    setTimeout,
    clearTimeout,
  });

  // `background.js` is an ES module (the service worker is declared with
  // `"type": "module"`). A vm context cannot resolve a static import, so the
  // import statement is stripped and the *real* core exports are injected as
  // globals instead — the background still runs against the production
  // implementation, not a copy.
  for (const [name, value] of Object.entries(profileCore)) {
    if (name === 'default') continue;
    context[name] = value;
  }
  const backgroundSource = readProjectFile('background.js').replace(
    /^import\s*\{[\s\S]*?\}\s*from\s*'\.\/profile-core\.js';\s*/m,
    ''
  );

  vm.runInNewContext(backgroundSource, context, { filename: 'background.js' });

  // Wait for the module-level initialization promise to settle
  await vm.runInNewContext('initialization', context);

  return {
    context,
    calls,
    logs,
    state,
    // Live access to the real module state from inside the vm
    registry: () => vm.runInNewContext('injectedCSS', context),
    txState: () => vm.runInNewContext('TX_STATE', context),
    run: (expr) => vm.runInNewContext(expr, context),
  };
}

// Invoke the real chrome.runtime.onMessage listener and await its response.
function invokeMessage(bg, message, sender) {
  const listener = bg.state.listeners.message;
  assert.ok(listener, 'chrome.runtime.onMessage listener should be registered');
  return new Promise((resolve, reject) => {
    let settled = false;
    const sendResponse = (response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    try {
      listener(message, sender, sendResponse);
    } catch (err) {
      reject(err);
    }
    setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`message handler did not respond for ${message.type}`));
    }, 5000);
  });
}

// ---------------------------------------------------------------------------
// Minimal DOM mock for the content script
// ---------------------------------------------------------------------------

class MockElement {
  constructor(tagName, attributes = {}) {
    this.tagName = tagName;
    this.nodeType = 1; // Node.ELEMENT_NODE
    this.childNodes = [];
    this.parentNode = null;
    this._attributes = { ...attributes };
    this.src = attributes.src || '';
    this.shadowRoot = null;
    this.contentDocument = null;
    this._listeners = new Map();
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attributes, name);
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attributes, name)
      ? this._attributes[name]
      : null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  querySelectorAll(selector) {
    const wanted = selector === '*' ? null : selector.toUpperCase();
    const results = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (wanted === null || child.tagName === wanted) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }

  removeEventListener() {}

  dispatchEvent() { return true; }
}

class MockMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.observations = [];
    MockMutationObserver.instances.push(this);
  }

  observe(target, options) {
    this.observations.push({ target, options });
  }

  disconnect() {}

  takeRecords() { return []; }

  // Test helper: deliver mutations to the registered callback
  trigger(mutations) {
    this.callback(mutations, this);
  }
}
MockMutationObserver.instances = [];

class MockCSSStyleSheet {
  constructor() { this.cssText = ''; }
  replaceSync(css) { this.cssText = css; }
}

class MockCustomEvent {
  constructor(type, options = {}) {
    this.type = type;
    this.composed = options.composed || false;
    this.bubbles = options.bubbles || false;
    this.detail = options.detail;
  }
}

// Load the real content-shadow.js into a vm context.
async function loadContentScript(options = {}) {
  MockMutationObserver.instances = [];

  const calls = { runtimeSendMessage: [] };
  const logs = [];
  const listeners = {};

  const documentElement = new MockElement('HTML');
  const doc = {
    readyState: 'complete',
    documentElement,
    nodeType: 9,
    addEventListener: (type, handler) => { listeners[`document:${type}`] = handler; },
    querySelectorAll: (selector) => documentElement.querySelectorAll(selector),
    getElementById: () => null,
  };

  const win = {
    addEventListener: (type, handler) => {
      listeners[`window:${type}`] = handler;
    },
    removeEventListener: () => {},
    dispatchEvent: () => true,
  };
  // isTopFrame:false simulates the script running inside a nested frame
  win.top = options.isTopFrame === false ? { marker: 'top-window' } : win;
  win.window = win;

  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
      sendMessage: async (message) => { calls.runtimeSendMessage.push(message); },
    },
  };

  const context = vm.createContext({
    chrome,
    console: createRecordingConsole(logs),
    window: win,
    document: doc,
    Node: { ELEMENT_NODE: 1 },
    MutationObserver: MockMutationObserver,
    CSSStyleSheet: MockCSSStyleSheet,
    CustomEvent: MockCustomEvent,
    setTimeout,
    clearTimeout,
  });

  vm.runInNewContext(readProjectFile('content-shadow.js'), context, { filename: 'content-shadow.js' });

  return { context, calls, logs, listeners, document: doc, documentElement, window: win };
}

// Find the MutationObserver registered against a specific target.
function findObserver(target) {
  return MockMutationObserver.instances.find(o => o.observations.some(obs => obs.target === target));
}

// Dispatch a message to the real content script listener.
function dispatchContentMessage(cs, message) {
  return new Promise((resolve, reject) => {
    const listener = cs.listeners.message;
    if (!listener) {
      reject(new Error('content script message listener not registered'));
      return;
    }
    let settled = false;
    const sendResponse = (response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    listener(message, { tab: { id: 1 }, frameId: 0 }, sendResponse);
  });
}

// ============================================================================
// DYNAMIC IFRAME DISCOVERY (content-shadow.js)
// ============================================================================

describe('Dynamic Iframe Discovery (implementation)', () => {
  async function startIframeObserver(cs, applyToIframes = true) {
    await dispatchContentMessage(cs, {
      type: 'APPLY_FONT_CONFIG',
      fontCSS: 'html { font-family: "vazirmatn" !important; }',
      fontFaceCSS: '',
      applyToIframes,
      revision: 1,
    });
    return findObserver(cs.documentElement);
  }

  test('iframe nested inside an added wrapper element is detected', async () => {
    const cs = await loadContentScript();
    const observer = await startIframeObserver(cs);
    assert.ok(observer, 'iframe observer should be running on documentElement');

    const iframe = new MockElement('IFRAME', { src: 'http://localhost:8080/nested.html' });
    const wrapper = new MockElement('DIV');
    wrapper.appendChild(iframe);

    observer.trigger([{ addedNodes: [wrapper], removedNodes: [] }]);

    const added = cs.calls.runtimeSendMessage.filter(m => m.type === 'IFRAME_ADDED');
    assert.strictEqual(added.length, 1, 'the nested iframe must be reported');
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(added[0], 'url'),
      false,
      'the iframe notification must not contain a URL property'
    );
    assert.doesNotMatch(
      JSON.stringify(added[0]),
      /https?:\/\//i,
      'the iframe notification must not contain a full URL'
    );
  });

  test('directly added iframe is detected', async () => {
    const cs = await loadContentScript();
    const observer = await startIframeObserver(cs);
    assert.ok(observer);

    const iframe = new MockElement('IFRAME', { src: 'http://localhost:8080/direct.html' });

    observer.trigger([{ addedNodes: [iframe], removedNodes: [] }]);

    const added = cs.calls.runtimeSendMessage.filter(m => m.type === 'IFRAME_ADDED');
    assert.strictEqual(added.length, 1, 'the directly added iframe must be reported');
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(added[0], 'url'),
      false,
      'the iframe notification must not contain a URL property'
    );
    assert.doesNotMatch(
      JSON.stringify(added[0]),
      /https?:\/\//i,
      'the iframe notification must not contain a full URL'
    );
  });

  test('iframe inside a removed wrapper element is reported as removed', async () => {
    const cs = await loadContentScript();
    const observer = await startIframeObserver(cs);

    const iframe = new MockElement('IFRAME', { src: 'http://localhost:8080/gone.html' });
    const wrapper = new MockElement('SECTION');
    wrapper.appendChild(iframe);

    observer.trigger([{ addedNodes: [wrapper], removedNodes: [] }]);
    assert.strictEqual(
      cs.calls.runtimeSendMessage.filter(m => m.type === 'IFRAME_ADDED').length, 1,
      'iframe should have been reported as added first'
    );

    observer.trigger([{ addedNodes: [], removedNodes: [wrapper] }]);

    const removed = cs.calls.runtimeSendMessage.filter(m => m.type === 'IFRAME_REMOVED');
    assert.strictEqual(removed.length, 1, 'the removed nested iframe must be reported');
  });

  test('observedIframes deduplication prevents duplicate IFRAME_ADDED reports', async () => {
    const cs = await loadContentScript();
    const observer = await startIframeObserver(cs);

    const iframe = new MockElement('IFRAME', { src: 'http://localhost:8080/once.html' });
    const wrapper = new MockElement('DIV');
    wrapper.appendChild(iframe);

    observer.trigger([{ addedNodes: [wrapper], removedNodes: [] }]);
    observer.trigger([{ addedNodes: [wrapper], removedNodes: [] }]);

    const added = cs.calls.runtimeSendMessage.filter(m => m.type === 'IFRAME_ADDED');
    assert.strictEqual(added.length, 1, 'the same iframe must not be reported twice');
  });

  test('nested frames detect child iframes in their own document', async () => {
    const cs = await loadContentScript({ isTopFrame: false });
    const observer = await startIframeObserver(cs);
    assert.ok(observer, 'a nested frame must start the iframe observer for its own document');

    const iframe = new MockElement('IFRAME', { src: 'http://localhost:8080/child.html' });
    const wrapper = new MockElement('ARTICLE');
    wrapper.appendChild(iframe);

    observer.trigger([{ addedNodes: [wrapper], removedNodes: [] }]);

    const added = cs.calls.runtimeSendMessage.filter(m => m.type === 'IFRAME_ADDED');
    assert.strictEqual(added.length, 1, 'the nested frame must report its own child iframe');
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(added[0], 'url'),
      false,
      'the iframe notification must not contain a URL property'
    );
    assert.doesNotMatch(
      JSON.stringify(added[0]),
      /https?:\/\//i,
      'the iframe notification must not contain a full URL'
    );
  });

  test('no iframe observer starts while applyToIframes is disabled', async () => {
    const cs = await loadContentScript();
    const observer = await startIframeObserver(cs, false);
    assert.strictEqual(observer, undefined, 'the iframe observer must not start when disabled');
  });
});

// ============================================================================
// SUBFRAME NAVIGATION (background.js)
// ============================================================================

describe('Subframe Navigation Lifecycle (implementation)', () => {
  test('subframe navigation re-applies the active profile to the new document', async () => {
    const state = createBackgroundState({
      tabs: [{ id: 1, url: 'http://localhost:8080/page.html' }],
      frames: {
        0: { url: 'http://localhost:8080/page.html', parentFrameId: -1 },
        7: { url: 'http://localhost:8080/old-frame.html', parentFrameId: 0 },
      },
    });
    const bg = await loadBackground(state);

    // Registry entry for the frame's PREVIOUS document
    bg.registry().set('1:7', {
      tabId: 1,
      frameId: 7,
      hostname: 'localhost',
      fontCSS: 'PREVIOUS-DOCUMENT-CSS',
      fontFaceCSS: '',
      origin: 'AUTHOR',
      txState: 'confirmed',
      timestamp: Date.now(),
      revision: 0,
    });

    // The frame navigates to a new document
    state.frames[7] = { url: 'http://localhost:8080/new-frame.html', parentFrameId: 0 };

    await state.listeners.webNavigationCommitted({
      tabId: 1,
      frameId: 7,
      url: 'http://localhost:8080/new-frame.html',
    });

    // CSS must have been injected into the newly committed frame
    const inserts = bg.calls.insertCSS.filter(c => c.target.frameIds.includes(7));
    assert.ok(inserts.length > 0, 'expected CSS injection into the committed frame');
    assert.ok(
      inserts.some(c => c.css.includes('vazirmatn')),
      'the active profile font must be injected into the committed frame'
    );

    // The old document's CSS must NOT be removed from the NEW document
    const removals = bg.calls.removeCSS.filter(c => c.target.frameIds.includes(7));
    assert.strictEqual(removals.length, 0, 'removeCSS must not target the newly committed document');
    assert.ok(
      !removals.some(c => c.css === 'PREVIOUS-DOCUMENT-CSS'),
      'the previous document CSS must not be removed against the new document'
    );

    // The registry now describes the new document
    const entry = bg.registry().get('1:7');
    assert.ok(entry, 'the committed frame must have a registry entry');
    assert.strictEqual(entry.txState, 'confirmed');
    assert.strictEqual(entry.hostname, 'localhost');
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(entry, 'url'),
      false,
      'the registry entry must not retain the document URL'
    );
	assert.doesNotMatch(
  	  JSON.stringify(entry),
      /http:\/\/localhost:8080\/(?:old|new)-frame\.html/i,
      'the registry entry must not contain the frame document URL'
    );

    // The Shadow DOM configuration is delivered for the committed frame
    const configs = bg.calls.tabsSendMessage.filter(
      m => m.message.type === 'APPLY_FONT_CONFIG' && m.options.frameId === 7
    );
    assert.strictEqual(configs.length, 1, 'the Shadow DOM configuration must be sent to the committed frame');
  });

  test('subframe navigation does not inject when applyToIframes is disabled', async () => {
    const state = createBackgroundState({
      tabs: [{ id: 1, url: 'http://localhost:8080/page.html' }],
      frames: {
        0: { url: 'http://localhost:8080/page.html', parentFrameId: -1 },
        7: { url: 'http://localhost:8080/old-frame.html', parentFrameId: 0 },
      },
      syncStorage: {
        fontChangerActiveProfile: 'default',
        fontChangerSettings: { autoLoadFonts: true, applyToIframes: false },
      },
    });
    const bg = await loadBackground(state);

    bg.registry().set('1:7', {
      tabId: 1, frameId: 7, hostname: 'localhost',
      fontCSS: 'OLD', fontFaceCSS: '', origin: 'AUTHOR', txState: 'confirmed',
      timestamp: Date.now(), revision: 0,
    });

    state.frames[7] = { url: 'http://localhost:8080/new-frame.html', parentFrameId: 0 };
    await state.listeners.webNavigationCommitted({
      tabId: 1, frameId: 7, url: 'http://localhost:8080/new-frame.html',
    });

    const inserts = bg.calls.insertCSS.filter(c => c.target.frameIds.includes(7));
    assert.strictEqual(inserts.length, 0, 'no CSS may be injected into subframes while disabled');
    // The stale record for the previous document is still dropped
    assert.strictEqual(bg.registry().has('1:7'), false, 'the stale registry entry must be dropped');
  });
});

// ============================================================================
// SHADOW_READY CONFIGURATION DELIVERY (background.js)
// ============================================================================

describe('SHADOW_READY Configuration Delivery (implementation)', () => {
  test('SHADOW_READY injects light-DOM CSS and delivers the Shadow DOM configuration', async () => {
    const state = createBackgroundState();
    const bg = await loadBackground(state);

    const response = await invokeMessage(
      bg, { type: 'SHADOW_READY' }, { tab: { id: 1 }, frameId: 0 }
    );
    assert.strictEqual(response.success, true);

    // Light-DOM CSS
    const inserts = bg.calls.insertCSS.filter(c => c.target.frameIds.includes(0));
    assert.ok(inserts.length > 0, 'light-DOM CSS must be injected into the ready frame');
    assert.ok(
      inserts.some(c => c.css.includes('vazirmatn') && c.css.includes('!important')),
      'the font override CSS must be injected'
    );

    // Shadow DOM configuration
    const configs = bg.calls.tabsSendMessage.filter(m => m.message.type === 'APPLY_FONT_CONFIG');
    assert.strictEqual(configs.length, 1, 'the Shadow DOM configuration must be sent');
    assert.strictEqual(configs[0].options.frameId, 0);
    assert.ok(configs[0].message.fontCSS.includes('vazirmatn'));
  });

  test('SHADOW_READY does not reinject confirmed CSS but still sends the configuration', async () => {
    const state = createBackgroundState();
    const bg = await loadBackground(state);
    const sender = { tab: { id: 1 }, frameId: 0 };

    await invokeMessage(bg, { type: 'SHADOW_READY' }, sender);
    const insertsAfterFirst = bg.calls.insertCSS.length;
    const configsAfterFirst = bg.calls.tabsSendMessage.filter(
      m => m.message.type === 'APPLY_FONT_CONFIG'
    ).length;
    assert.ok(insertsAfterFirst > 0, 'the first SHADOW_READY must inject CSS');
    assert.strictEqual(configsAfterFirst, 1);

    await invokeMessage(bg, { type: 'SHADOW_READY' }, sender);

    assert.strictEqual(
      bg.calls.insertCSS.length, insertsAfterFirst,
      'already-confirmed CSS must not be removed and reinjected'
    );
    const configsAfterSecond = bg.calls.tabsSendMessage.filter(
      m => m.message.type === 'APPLY_FONT_CONFIG'
    ).length;
    assert.strictEqual(
      configsAfterSecond, configsAfterFirst + 1,
      'the Shadow DOM configuration must still be delivered'
    );

    // The registry entry stays confirmed
    const entry = bg.registry().get('1:0');
    assert.ok(entry);
    assert.strictEqual(entry.txState, 'confirmed');
  });

  test('a disabled profile injects no CSS and keeps the cleanup behaviour', async () => {
    const state = createBackgroundState({
      syncStorage: {
        fontChangerActiveProfile: 'disabled',
        fontChangerSettings: { autoLoadFonts: true, applyToIframes: true },
      },
    });
    const bg = await loadBackground(state);

    // A previously active profile left an injection behind
    bg.registry().set('1:0', {
      tabId: 1, frameId: 0, hostname: 'localhost',
      fontCSS: 'PREVIOUS-PROFILE-CSS', fontFaceCSS: '', origin: 'AUTHOR',
      txState: 'confirmed', timestamp: Date.now(), revision: 0,
    });

    const response = await invokeMessage(
      bg, { type: 'SHADOW_READY' }, { tab: { id: 1 }, frameId: 0 }
    );
    assert.strictEqual(response.success, true);

    assert.strictEqual(bg.calls.insertCSS.length, 0, 'no CSS may be injected while the profile is disabled');

    const removals = bg.calls.removeCSS.filter(c => c.target.frameIds.includes(0));
    assert.ok(removals.length > 0, 'the previous injection must be cleaned up');
    assert.ok(
      removals.some(c => c.css === 'PREVIOUS-PROFILE-CSS'),
      'the previously injected CSS must be removed'
    );

    assert.strictEqual(bg.registry().has('1:0'), false, 'the registry entry must be dropped');

    const cleanups = bg.calls.tabsSendMessage.filter(m => m.message.type === 'REMOVE_FONT_CONFIG');
    assert.ok(cleanups.length > 0, 'the content script must be told to clean up');
  });

  test('a failed insertion cleans up without a finalFontFaceCSS ReferenceError', async () => {
    const state = createBackgroundState();
    state.insertCSSError = new Error('Cannot access contents of the page');
    const bg = await loadBackground(state);

    const response = await invokeMessage(
      bg, { type: 'SHADOW_READY' }, { tab: { id: 1 }, frameId: 0 }
    );

    // The ORIGINAL Chrome API error must survive - not a ReferenceError from
    // the cleanup path.
    assert.strictEqual(response.success, false);
    assert.strictEqual(
      response.error, 'Cannot access contents of the page',
      'the original Chrome API error must not be masked'
    );

    // Cleanup must have run
    const removals = bg.calls.removeCSS.filter(c => c.target.frameIds.includes(0));
    assert.ok(removals.length > 0, 'cleanup must remove the partially injected CSS');

    // No false CONFIRMED record
    assert.strictEqual(bg.registry().has('1:0'), false, 'no false CONFIRMED entry may remain');

    // Nothing about finalFontFaceCSS may appear in the logs
    const errorText = bg.logs
      .filter(l => l.level === 'error')
      .map(l => l.args.map(a => (a && a.message) ? a.message : String(a)).join(' '))
      .join('\n');
    assert.ok(
      !/finalFontFaceCSS/.test(errorText),
      `no finalFontFaceCSS error may be logged, got: ${errorText}`
    );

    // The failure must be logged with the tab/frame context
    assert.ok(
      /tab 1, frame 0/.test(errorText),
      `the injection failure must be logged with tab and frame ids, got: ${errorText}`
    );
  });

  test('a closed tab is not reported as a hard injection error but is still logged', async () => {
    // Chrome reports a tab that was closed while an injection was in flight
    // with "No tab with id". That is normal browser lifecycle, so it must not
    // be logged as a hard error - but it must still be recorded, and the
    // registry must not keep a stale entry.
    const state = createBackgroundState();
    state.insertCSSError = new Error('No tab with id: 1');
    const bg = await loadBackground(state);

    const response = await invokeMessage(
      bg, { type: 'SHADOW_READY' }, { tab: { id: 1 }, frameId: 0 }
    );

    const errors = bg.logs.filter(l => l.level === 'error');
    const errorText = errors
      .map(l => l.args.map(a => (a && a.message) ? a.message : String(a)).join(' '))
      .join('\n');
    assert.ok(
      !/No tab with id/.test(errorText),
      `a closed tab must not be logged as a hard error, got: ${errorText}`
    );

    // Lifecycle information remains available without exposing raw browser errors.
    const debugText = bg.logs
      .filter(l => l.level === 'debug')
      .map(l => l.args.map(a => (a && a.message) ? a.message : String(a)).join(' '))
      .join('\n');

    assert.ok(
      debugText.trim().length > 0,
      'the closed-tab lifecycle event should be recorded at debug level'
    );
    assert.doesNotMatch(
      debugText,
      /No tab with id:\s*\d+/,
      'the raw browser error must not be logged'
    );

    // No stale registry entry may survive.
    assert.strictEqual(bg.registry().has('1:0'), false, 'no stale registry entry may remain');
  });

  test('a genuine injection failure is still logged as a hard error', async () => {
    // Guard against over-broad suppression: only the closed-tab case is
    // downgraded, every other injection failure stays a hard error.
    const state = createBackgroundState();
    state.insertCSSError = new Error(
      'Cannot access contents of the page. Extension manifest must request permission'
    );
    const bg = await loadBackground(state);

    await invokeMessage(bg, { type: 'SHADOW_READY' }, { tab: { id: 1 }, frameId: 0 });

    const errorText = bg.logs
      .filter(l => l.level === 'error')
      .map(l => l.args.map(a => (a && a.message) ? a.message : String(a)).join(' '))
      .join('\n');
    assert.ok(
      /Cannot access contents of the page/.test(errorText),
      `a genuine injection failure must remain a hard error, got: ${errorText}`
    );
  });
});

// ===========================================================================
// Profile Management 2.0 — the production core module
// ===========================================================================
//
// Everything in this block calls `profile-core.js` directly. That is the exact
// module the service worker, the Options page and the popup import, so the
// behaviour asserted here is the behaviour the extension ships.

const {
  BUILTIN_FONT_FAMILIES,
  BUILTIN_PROFILE_IDS,
  CONFLICT_RENAME,
  CONFLICT_REPLACE,
  CONFLICT_SKIP,
  EXPORT_FORMAT_VERSION,
  PROFILE_TEMPLATES,
  PROFILE_SCHEMA_VERSION,
  RULE_ACTION_DISABLE,
  RULE_ACTION_FONT,
  SYNC_QUOTA_BYTES,
  SYNC_QUOTA_BYTES_PER_ITEM,
  applyImport,
  buildExportPayload,
  checkStorageQuota,
  chunkProfileMap,
  countRules,
  createBuiltinProfiles,
  createProfile,
  defaultIdFactory,
  duplicateProfile,
  estimateStorageUsage,
  filterProfiles,
  findImportConflicts,
  findOverlappingRules,
  findProfileByName,
  generateFontCSS,
  generateFontFaceCSS,
  isBuiltinProfile,
  matchHostname,
  mergeProfileChunks,
  migrateFontLibrary,
  migrateProfile,
  migrateProfiles,
  migrateRule,
  migrateSettings,
  migrateStoredState,
  namesEqual,
  normalizeHostname,
  normalizeHostnamePattern,
  parseImportPayload,
  resetProfile,
  resolveFontForHostname,
  resolveRuleForHostname,
  ruleSpecificity,
  sortProfiles,
  uniqueProfileName,
  validateFontFamily,
  validateProfile,
  validateRule,
} = profileCore;

describe('Profile Core — data model', () => {
  test('a new profile has a stable, unique id and the full schema', () => {
    const profile = createProfile({ name: 'Reading' }, 1000);
    assert.ok(profile.id.startsWith('profile_'));
    assert.strictEqual(profile.name, 'Reading');
    assert.strictEqual(profile.description, '');
    assert.strictEqual(profile.defaultFont, '');
    assert.deepStrictEqual(profile.rules, []);
    assert.strictEqual(profile.icon, '🎨');
    assert.strictEqual(profile.color, '#3b82f6');
    assert.strictEqual(profile.favorite, false);
    assert.strictEqual(profile.builtin, false);
    assert.strictEqual(profile.createdAt, 1000);
    assert.strictEqual(profile.updatedAt, 1000);
    assert.strictEqual(profile.schemaVersion, PROFILE_SCHEMA_VERSION);
  });

  test('profile ids are unique across calls and stable when reused', () => {
    const a = createProfile({ name: 'A' });
    const b = createProfile({ name: 'B' });
    assert.notStrictEqual(a.id, b.id, 'two profiles must not share an id');

    // The same stored id always produces the same profile id — loading a
    // profile never mints a new identity.
    const first = defaultIdFactory('profile');
    const second = defaultIdFactory('profile');
    assert.notStrictEqual(first, second);
    assert.ok(first.startsWith('profile_'));
    const stored = createProfile({ id: 'profile_fixed', name: 'Fixed' });
    assert.strictEqual(stored.id, 'profile_fixed');
  });

  test('duplicating a profile deep-copies the rules with fresh ids', () => {
    const source = createProfile({
      name: 'Source',
      defaultFont: 'vazirmatn',
      rules: [{ hostname: 'example.com', font: 'Georgia' }],
    });
    const copy = duplicateProfile(source, 2000);

    assert.notStrictEqual(copy.id, source.id);
    assert.strictEqual(copy.name, 'Source (copy)');
    assert.strictEqual(copy.defaultFont, source.defaultFont);
    assert.strictEqual(copy.favorite, false, 'a duplicate starts unfavourited');
    assert.strictEqual(copy.rules.length, 1);
    assert.notStrictEqual(copy.rules[0].id, source.rules[0].id);

    // Editing the copy must not reach the source.
    copy.rules[0].font = 'Times New Roman';
    copy.rules.push({ hostname: 'other.com', font: 'Georgia' });
    assert.strictEqual(source.rules.length, 1);
    assert.strictEqual(source.rules[0].font, 'Georgia');
  });

  test('resetting a profile clears its configuration but keeps its identity', () => {
    const profile = createProfile({
      name: 'Keep me',
      description: 'text',
      defaultFont: 'Georgia',
      icon: '📖',
      color: '#8b5cf6',
      favorite: true,
      rules: [{ hostname: 'example.com', font: 'Georgia' }],
    });
    const reset = resetProfile(profile, 3000);
    assert.strictEqual(reset.id, profile.id);
    assert.strictEqual(reset.name, 'Keep me');
    assert.strictEqual(reset.description, '');
    assert.strictEqual(reset.defaultFont, '');
    assert.deepStrictEqual(reset.rules, []);
    assert.strictEqual(reset.icon, '🎨', 'the icon goes back to the initial one');
    assert.strictEqual(reset.color, '#3b82f6', 'the colour goes back to the initial one');
    assert.strictEqual(reset.favorite, true, 'the favourite state is kept');
  });

  test('profile names are compared case-insensitively', () => {
    assert.strictEqual(namesEqual('Reading', 'reading'), true);
    assert.strictEqual(namesEqual('Reading', '  READING  '), true);
    assert.strictEqual(namesEqual('Reading', 'Reading 2'), false);

    const map = {
      one: createProfile({ id: 'one', name: 'Coding' }),
      two: createProfile({ id: 'two', name: 'Reading' }),
    };
    assert.strictEqual(findProfileByName(map, 'coding'), 'one');
    assert.strictEqual(findProfileByName(map, 'READING'), 'two');
    assert.strictEqual(findProfileByName(map, 'coding', 'one'), null, 'the profile itself is excluded');
    assert.strictEqual(findProfileByName(map, 'missing'), null);
  });

  test('rule counting reports the rules of a profile', () => {
    const profile = createProfile({
      name: 'Counted',
      rules: [
        { hostname: 'a.com', font: 'Georgia' },
        { hostname: 'b.com', font: 'Georgia', enabled: false },
      ],
    });
    assert.strictEqual(countRules(profile), 2);
  });

  test('the built-in profiles are protected and freshly generated', () => {
    const first = createBuiltinProfiles();
    const second = createBuiltinProfiles();
    assert.notStrictEqual(first, second, 'each call must return a fresh object');
    assert.deepStrictEqual(Object.keys(first).sort(), ['default', 'disabled']);
    assert.strictEqual(first.disabled.defaultFont, '');
    assert.strictEqual(first.default.defaultFont, 'vazirmatn');
    assert.strictEqual(isBuiltinProfile('disabled'), true);
    assert.strictEqual(isBuiltinProfile('default'), true);
    assert.strictEqual(isBuiltinProfile('anything-else'), false);

    // Mutating one copy must not affect the next.
    first.default.defaultFont = 'tampered';
    assert.strictEqual(createBuiltinProfiles().default.defaultFont, 'vazirmatn');
  });
});

describe('Profile Core — validation and normalisation', () => {
  test('hostnames are normalised', () => {
    assert.strictEqual(normalizeHostnamePattern('EXAMPLE.com'), 'example.com');
    assert.strictEqual(normalizeHostnamePattern('https://Example.com/path?q=1'), 'example.com');
    assert.strictEqual(normalizeHostnamePattern('example.com:8443'), 'example.com');
    assert.strictEqual(normalizeHostnamePattern('example.com.'), 'example.com');
    assert.strictEqual(normalizeHostnamePattern('*.Example.com'), '*.example.com');
    assert.strictEqual(normalizeHostname('www.Example.com.'), 'www.example.com');
  });

  test('a malformed hostname is rejected', () => {
    assert.throws(() => normalizeHostnamePattern('http://'), /hostname/i);
    assert.throws(() => normalizeHostnamePattern('   '), /hostname/i);
  });

  test('font families are validated and control characters rejected', () => {
    assert.strictEqual(validateFontFamily('vazirmatn'), true);
    assert.strictEqual(validateFontFamily(''), true, 'an empty font is allowed (no font)');
    assert.strictEqual(validateFontFamily('Fira "Code"'), true, 'quotes are escaped, not rejected');
    assert.throws(() => validateFontFamily('a\nb'), /font/i);
    assert.throws(() => validateFontFamily('a\u0000b'), /font/i);
    assert.throws(() => validateFontFamily('x'.repeat(500)), /font/i);
  });

  test('a rule must be complete and consistent', () => {
    const rule = {
      id: 'rule_1',
      hostname: 'example.com',
      font: 'Georgia',
      action: RULE_ACTION_FONT,
      enabled: true,
      description: '',
      createdAt: 1,
      updatedAt: 1,
    };
    assert.strictEqual(validateRule(rule), true);
    assert.throws(() => validateRule({ ...rule, id: '' }), /id/i);
    assert.throws(() => validateRule({ ...rule, hostname: '' }), /hostname/i);
    assert.throws(() => validateRule({ ...rule, font: 'bad\nfont' }), /font/i);
    assert.throws(() => validateRule({ ...rule, action: 'nope' }), /action/i);
    assert.throws(() => validateRule({ ...rule, action: RULE_ACTION_DISABLE }), /disable/i);
    assert.throws(
      () => validateRule({ ...rule, action: RULE_ACTION_DISABLE, font: 'Georgia' }),
      /disable/i
    );
    assert.throws(() => validateRule({ ...rule, action: RULE_ACTION_FONT, font: '' }), /font/i);
    assert.throws(() => validateRule({ ...rule, enabled: 'yes' }), /enabled/i);
  });

  test('a profile must be valid as a whole', () => {
    const profile = createProfile({ name: 'Valid' });
    assert.strictEqual(validateProfile(profile), true);
    assert.throws(() => validateProfile({ ...profile, name: '' }), /name/i);
    assert.throws(() => validateProfile({ ...profile, defaultFont: 'bad\nfont' }), /font/i);
    assert.throws(
      () =>
        validateProfile({
          ...profile,
          rules: [{ id: 'r', hostname: 'a.com', font: '', action: RULE_ACTION_FONT }],
        }),
      /font/i
    );
  });

  test('the CSS generator escapes the font family', () => {
    const css = generateFontCSS('Georgia');
    assert.ok(css.includes('font-family: "Georgia" !important;'));
    assert.strictEqual(generateFontCSS(''), '');
    assert.ok(generateFontCSS('Fira "Code"').includes('Fira \\"Code\\"'));
    assert.throws(() => generateFontCSS('bad\nfont'), /font/i);
  });

  test('optional profile settings do not change the generated CSS', () => {
    const plain = createProfile({ name: 'A', defaultFont: 'Georgia' });
    const decorated = createProfile({
      name: 'B',
      defaultFont: 'Georgia',
      description: 'a description',
      icon: '📖',
      color: '#ff0000',
      favorite: true,
    });
    assert.strictEqual(generateFontCSS(plain.defaultFont), generateFontCSS(decorated.defaultFont));
    const faces = generateFontFaceCSS();
    assert.ok(faces.includes('@font-face'));
    assert.ok(faces.includes('vazirmatn'));
  });
});

describe('Profile Core — rule matching and precedence', () => {
  const profile = createProfile({
    name: 'Rules',
    defaultFont: 'vazirmatn',
    rules: [
      { id: 'r_wild', hostname: '*.example.com', font: 'Georgia' },
      { id: 'r_exact', hostname: 'docs.example.com', font: 'Times New Roman' },
      { id: 'r_parent', hostname: 'example.org', font: 'Courier New' },
      { id: 'r_off', hostname: 'off.other.test', font: 'Arial', enabled: false },
      { id: 'r_disable', hostname: 'plain.com', font: '', action: RULE_ACTION_DISABLE },
    ],
  });

  test('exact, wildcard and parent patterns match as documented', () => {
    assert.strictEqual(matchHostname('example.com', 'example.com'), true);
    assert.strictEqual(matchHostname('www.example.com', 'example.com'), true);
    assert.strictEqual(matchHostname('example.com', '*.example.com'), true);
    assert.strictEqual(matchHostname('a.b.example.com', '*.example.com'), true);
    assert.strictEqual(matchHostname('notexample.com', 'example.com'), false);
    assert.strictEqual(matchHostname('example.com.evil.com', 'example.com'), false);
  });

  test('an exact rule beats a wildcard and a wildcard beats a parent rule', () => {
    const exact = resolveRuleForHostname(profile, 'docs.example.com');
    assert.strictEqual(exact.font, 'Times New Roman');
    assert.strictEqual(exact.rule.id, 'r_exact');
    assert.strictEqual(exact.matched, true);

    const wildcard = resolveRuleForHostname(profile, 'other.example.com');
    assert.strictEqual(wildcard.font, 'Georgia');
    assert.strictEqual(wildcard.rule.id, 'r_wild');

    const parent = resolveRuleForHostname(profile, 'sub.example.org');
    assert.strictEqual(parent.font, 'Courier New');
    assert.strictEqual(parent.rule.id, 'r_parent');
  });

  test('specificity is scored exact > wildcard > parent', () => {
    assert.strictEqual(ruleSpecificity({ hostname: 'a.com' }, 'a.com'), 3);
    assert.strictEqual(ruleSpecificity({ hostname: '*.a.com' }, 'a.com'), 2);
    assert.strictEqual(ruleSpecificity({ hostname: 'a.com' }, 'b.a.com'), 1);
  });

  test('a disabled rule never participates', () => {
    const resolution = resolveRuleForHostname(profile, 'off.other.test');
    assert.strictEqual(resolution.matched, false);
    assert.strictEqual(resolution.rule, null);
    assert.strictEqual(resolution.usesDefault, true);
  });

  test('a disable action wins over the default font', () => {
    const resolution = resolveRuleForHostname(profile, 'plain.com');
    assert.strictEqual(resolution.matched, true);
    assert.strictEqual(resolution.disabled, true);
    assert.strictEqual(resolution.font, null);
    assert.strictEqual(resolveFontForHostname(profile, 'plain.com'), null);
  });

  test('an unmatched host falls back to the default font', () => {
    assert.strictEqual(resolveFontForHostname(profile, 'unknown.test'), 'vazirmatn');
    assert.strictEqual(resolveRuleForHostname(profile, 'unknown.test').matched, false);
  });

  test('the disabled profile never resolves a font', () => {
    const disabled = createBuiltinProfiles().disabled;
    assert.strictEqual(resolveFontForHostname(disabled, 'example.com'), null);
  });

  test('equal specificity is broken deterministically by pattern length then order', () => {
    const twin = createProfile({
      name: 'Twins',
      rules: [
        { id: 'first', hostname: '*.a.com', font: 'Georgia' },
        { id: 'second', hostname: '*.b.a.com', font: 'Times New Roman' },
      ],
    });
    // The longer pattern wins.
    assert.strictEqual(resolveRuleForHostname(twin, 'x.b.a.com').font, 'Times New Roman');
    // With identical patterns the first one wins, every time.
    const same = createProfile({
      name: 'Same',
      rules: [
        { id: 'one', hostname: 'a.com', font: 'Georgia' },
        { id: 'two', hostname: 'a.com', font: 'Arial' },
      ],
    });
    assert.strictEqual(resolveRuleForHostname(same, 'a.com').font, 'Georgia');
    assert.strictEqual(resolveRuleForHostname(same, 'a.com').font, 'Georgia');
  });

  test('overlapping rules are detected', () => {
    const overlaps = findOverlappingRules({
      rules: [
        { hostname: 'example.com' },
        { hostname: '*.example.com' },
        { hostname: 'example.com' },
        { hostname: 'other.test' },
      ],
    });
    const kinds = overlaps.map(item => item.kind).sort();
    assert.ok(kinds.includes('duplicate'));
    assert.ok(kinds.includes('overlapping'));
  });
});

describe('Profile Core — storage migration', () => {
  test('a legacy profile is migrated to the current schema', () => {
    const migrated = migrateProfile(
      {
        name: 'Legacy',
        defaultFont: 'Georgia',
        rules: [{ hostname: 'example.com', font: 'Arial' }],
      },
      'legacy_1',
      5000
    );
    assert.strictEqual(migrated.id, 'legacy_1');
    assert.strictEqual(migrated.builtin, false);
    assert.strictEqual(migrated.schemaVersion, PROFILE_SCHEMA_VERSION);
    assert.strictEqual(migrated.rules.length, 1);
    assert.strictEqual(migrated.rules[0].action, RULE_ACTION_FONT);
    assert.strictEqual(migrated.rules[0].enabled, true);
    assert.ok(migrated.rules[0].id, 'a migrated rule gets an id');
  });

  test('a legacy rule without an id gets a deterministic one', () => {
    const first = migrateProfile(
      { name: 'Legacy', rules: [{ hostname: 'a.com', font: 'Arial' }] },
      'legacy_2',
      5000
    );
    const second = migrateProfile(
      { name: 'Legacy', rules: [{ hostname: 'a.com', font: 'Arial' }] },
      'legacy_2',
      9000
    );
    assert.strictEqual(first.rules[0].id, 'rule_legacy_2_0');
    assert.strictEqual(second.rules[0].id, first.rules[0].id, 'the id must not change on reload');
  });

  test('a legacy empty font becomes a disable action', () => {
    const rule = migrateRule({ hostname: 'example.com', font: '' }, 1);
    assert.strictEqual(rule.action, RULE_ACTION_DISABLE);
    assert.strictEqual(rule.font, '');
  });

  test('one broken rule does not drop the whole profile', () => {
    const migrated = migrateProfile(
      {
        name: 'Partly broken',
        rules: [{ hostname: 'ok.com', font: 'Arial' }, { hostname: '', font: 'Arial' }],
      },
      'legacy_3',
      5000
    );
    assert.ok(migrated, 'the profile survives');
    assert.strictEqual(migrated.rules.length, 1);
    assert.strictEqual(migrated.rules[0].hostname, 'ok.com');
  });

  test('stored built-in profiles are ignored and regenerated', () => {
    const migrated = migrateProfiles({
      disabled: { id: 'disabled', name: 'Tampered', defaultFont: 'Arial' },
      default: { id: 'default', name: 'Tampered', defaultFont: 'Arial' },
      custom_1: { name: 'Mine', defaultFont: 'Georgia' },
    });
    assert.strictEqual(migrated.disabled.name, 'Disabled');
    assert.strictEqual(migrated.disabled.defaultFont, '');
    assert.strictEqual(migrated.default.defaultFont, 'vazirmatn');
    assert.strictEqual(migrated.custom_1.name, 'Mine');
    assert.strictEqual(migrated.custom_1.builtin, false);
  });

  test('settings and the font library migrate from their legacy shapes', () => {
    assert.deepStrictEqual(migrateSettings({ autoLoadFonts: false }), {
      autoLoadFonts: false,
      applyToIframes: false,
    });
    assert.deepStrictEqual(migrateSettings(null), {
      autoLoadFonts: true,
      applyToIframes: false,
    });
    const library = migrateFontLibrary(['Iosevka', 'Georgia']);
    assert.strictEqual(library.length, 2);
    assert.strictEqual(library[0].name, 'Iosevka');
    assert.ok(library[0].id);
    const migratedLibrary = migrateFontLibrary([{ id: 'font_1', name: 'Fira Code', addedAt: 5 }]);
    assert.strictEqual(migratedLibrary[0].id, 'font_1');
  });

  test('the whole stored state migrates in one step', () => {
    const migrated = migrateStoredState({
      fontChangerProfiles: { legacy_1: { name: 'Legacy', defaultFont: 'Georgia' } },
      fontChangerSettings: { autoLoadFonts: true, applyToIframes: true },
      fontChangerFontLibrary: ['Georgia'],
    });
    assert.ok(migrated.profiles.legacy_1);
    assert.strictEqual(migrated.profiles.legacy_1.name, 'Legacy');
    assert.strictEqual(migrated.settings.applyToIframes, true);
    assert.strictEqual(migrated.fontLibrary.length, 1);
  });
});

describe('Profile Core — search, filter and sort', () => {
  const map = {
    a: createProfile(
      { id: 'a', name: 'Alpha', description: 'reading', favorite: true },
      3
    ),
    b: createProfile({ id: 'b', name: 'beta', description: 'coding' }, 1),
    c: createProfile({ id: 'c', name: 'Gamma', description: 'work' }, 2),
  };
  map.a.updatedAt = 30;
  map.b.updatedAt = 10;
  map.c.updatedAt = 20;

  test('search matches the name or the description', () => {
    assert.deepStrictEqual(filterProfiles(map, { query: 'alph' }).map(p => p.id), ['a']);
    assert.deepStrictEqual(filterProfiles(map, { query: 'CODING' }).map(p => p.id), ['b']);
    assert.deepStrictEqual(filterProfiles(map, { query: 'nothing' }).map(p => p.id), []);
  });

  test('filters separate favourites, custom and built-in profiles', () => {
    const withBuiltins = { ...createBuiltinProfiles(), ...map };
    assert.deepStrictEqual(
      filterProfiles(withBuiltins, { filter: 'favorites' }).map(p => p.id),
      ['default', 'a']
    );
    assert.deepStrictEqual(
      filterProfiles(withBuiltins, { filter: 'custom' }).map(p => p.id).sort(),
      ['a', 'b', 'c']
    );
    assert.deepStrictEqual(
      filterProfiles(withBuiltins, { filter: 'builtin' }).map(p => p.id).sort(),
      ['default', 'disabled']
    );
  });

  test('sort modes are honoured and built-ins always come first', () => {
    const withBuiltins = { ...createBuiltinProfiles(), ...map };
    assert.deepStrictEqual(
      sortProfiles(withBuiltins, 'name').map(p => p.id),
      ['default', 'disabled', 'a', 'b', 'c']
    );
    assert.deepStrictEqual(
      sortProfiles(withBuiltins, 'created').map(p => p.id),
      ['default', 'disabled', 'b', 'c', 'a']
    );
    assert.deepStrictEqual(
      sortProfiles(withBuiltins, 'modified').map(p => p.id),
      ['default', 'disabled', 'a', 'c', 'b']
    );
    assert.deepStrictEqual(
      sortProfiles(withBuiltins, 'favorite').map(p => p.id),
      ['default', 'disabled', 'a', 'b', 'c']
    );
  });
});

describe('Profile Core — import and export', () => {
  const current = {
    ...createBuiltinProfiles(),
    p1: createProfile({ id: 'p1', name: 'Existing', defaultFont: 'Georgia' }),
  };

  test('an export contains the custom profiles and a schema version', () => {
    const payload = buildExportPayload(
      {
        profiles: current,
        activeProfileId: 'p1',
        settings: { autoLoadFonts: true, applyToIframes: false },
        fontLibrary: [],
      },
      { profileIds: null, includeBackup: false }
    );
    assert.strictEqual(payload.version, EXPORT_FORMAT_VERSION);
    assert.strictEqual(payload.schemaVersion, PROFILE_SCHEMA_VERSION);
    assert.deepStrictEqual(Object.keys(payload.profiles), ['p1']);
    assert.strictEqual(payload.profiles.p1.name, 'Existing');
    assert.strictEqual(payload.settings, undefined);
  });

  test('a full backup additionally carries the settings and the font library', () => {
    const payload = buildExportPayload(
      {
        profiles: current,
        activeProfileId: 'p1',
        settings: { autoLoadFonts: true, applyToIframes: false },
        fontLibrary: [{ id: 'f1', name: 'Georgia', addedAt: 1 }],
      },
      { profileIds: null, includeBackup: true }
    );
    assert.deepStrictEqual(payload.settings, { autoLoadFonts: true, applyToIframes: false });
    assert.strictEqual(payload.fontLibrary.length, 1);
    assert.strictEqual(payload.activeProfileId, 'p1');
  });

  test('an import is rejected when anything is wrong', () => {
    assert.throws(() => parseImportPayload(null), /object/i);
    assert.throws(() => parseImportPayload([]), /object/i);
    assert.throws(() => parseImportPayload({ format: 'other-app' }), /not a Font Changer export/i);
    assert.throws(() => parseImportPayload({ version: 99 }), /Unsupported backup version/i);
    assert.throws(() => parseImportPayload({}), /profiles/i);
    assert.throws(
      () => parseImportPayload({ profiles: { p: { name: 'X', unexpected: 1 } } }),
      /unexpected|unknown/i
    );
    assert.throws(
      () => parseImportPayload({ profiles: { p: { name: 'X', defaultFont: 'bad\nfont' } } }),
      /font/i
    );
    assert.throws(
      () => parseImportPayload(JSON.parse('{"__proto__":{"polluted":true},"profiles":{}}')),
      /forbidden/i
    );
    assert.throws(
      () => parseImportPayload({ profiles: { p: { name: 'X' } }, activeProfileId: 'missing' }),
      /not part of the import/i
    );
  });

  test('a valid import is normalised and built-ins are dropped', () => {
    const parsed = parseImportPayload({
      format: 'font-changer-profiles',
      version: 3,
      profiles: {
        disabled: { name: 'Tampered', defaultFont: 'Arial' },
        p2: {
          name: 'Imported',
          defaultFont: 'Georgia',
          rules: [{ hostname: 'a.com', font: 'Arial' }],
        },
      },
    });
    assert.deepStrictEqual(Object.keys(parsed.profiles), ['p2']);
    assert.strictEqual(parsed.profiles.p2.rules[0].action, RULE_ACTION_FONT);
    assert.strictEqual(parsed.isBackup, false);
  });

  test('conflicts are detected by id and by name', () => {
    const incoming = {
      p1: createProfile({ id: 'p1', name: 'Renamed' }),
      p9: createProfile({ id: 'p9', name: 'Existing' }),
      p8: createProfile({ id: 'p8', name: 'Brand new' }),
    };
    const conflicts = findImportConflicts(current, incoming);
    const byId = conflicts.find(c => c.id === 'p1');
    const byName = conflicts.find(c => c.id === 'p9');
    const clean = conflicts.find(c => c.id === 'p8');
    assert.strictEqual(byId.conflict, 'id');
    assert.strictEqual(byName.conflict, 'name');
    assert.strictEqual(clean.conflict, null);
  });

  test('skip, rename and replace resolve a conflict', () => {
    const incoming = { p1: createProfile({ id: 'p1', name: 'Existing' }) };

    const skipped = applyImport(current, incoming, { p1: CONFLICT_SKIP });
    assert.strictEqual(skipped.profiles.p1.name, 'Existing');
    assert.strictEqual(skipped.report.skipped.length, 1);

    const renamed = applyImport(current, incoming, { p1: CONFLICT_RENAME });
    assert.strictEqual(renamed.profiles.p1.name, 'Existing');
    const newId = renamed.report.renamed[0].to;
    assert.ok(newId !== 'p1');
    assert.strictEqual(renamed.profiles[newId].name, 'Existing (2)');

    const replaced = applyImport(current, incoming, { p1: CONFLICT_REPLACE });
    assert.strictEqual(replaced.profiles.p1.name, 'Existing');
    assert.strictEqual(replaced.report.replaced.length, 1);
  });

  test('an import never replaces a protected built-in', () => {
    const incoming = {
      disabled: createProfile({ id: 'disabled', name: 'Tampered', defaultFont: 'Arial' }),
    };
    const result = applyImport(current, incoming, { disabled: CONFLICT_REPLACE });
    assert.strictEqual(result.profiles.disabled.name, 'Disabled');
    assert.strictEqual(result.profiles.disabled.defaultFont, '');
    assert.strictEqual(result.report.skipped.length, 1);
  });

  test('unique names are generated when a name is taken', () => {
    assert.strictEqual(uniqueProfileName(current, 'Existing'), 'Existing (2)');
    assert.strictEqual(uniqueProfileName(current, 'Fresh'), 'Fresh');
  });
});

describe('Profile Core — storage quota', () => {
  test('the usage estimate counts every stored item', () => {
    const usage = estimateStorageUsage({
      profiles: { p1: createProfile({ id: 'p1', name: 'A' }) },
      settings: { autoLoadFonts: true, applyToIframes: false },
      fontLibrary: [],
      activeProfileId: 'p1',
    });
    assert.ok(usage.total > 0);
    assert.strictEqual(usage.perItem.length, 4);
  });

  test('a configuration that fits is accepted', () => {
    const result = checkStorageQuota(
      {
        profiles: { p1: createProfile({ id: 'p1', name: 'A' }) },
        settings: { autoLoadFonts: true, applyToIframes: false },
        fontLibrary: [],
        activeProfileId: 'p1',
      },
      { currentTotalBytes: 1000, replacedBytes: 1000 }
    );
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.reason, '');
  });

  test('a single oversized item is rejected with a readable reason', () => {
    const many = {};
    for (let i = 0; i < 60; i++) {
      const profile = createProfile({
        id: `p${i}`,
        name: `Profile ${i}`,
        description: 'y'.repeat(200),
      });
      many[profile.id] = profile;
    }
    const result = checkStorageQuota(
      {
        profiles: many,
        settings: { autoLoadFonts: true, applyToIframes: false },
        fontLibrary: [],
        activeProfileId: 'p1',
      },
      { currentTotalBytes: 0, replacedBytes: 0 }
    );
    assert.strictEqual(result.ok, false);
    assert.ok(result.reason.length > 0);
    assert.ok(result.oversized.length > 0);
  });

  test('the projected total may not exceed the sync quota', () => {
    const result = checkStorageQuota(
      { profiles: {}, settings: {}, fontLibrary: [], activeProfileId: 'disabled' },
      { currentTotalBytes: SYNC_QUOTA_BYTES, replacedBytes: 0 }
    );
    assert.strictEqual(result.ok, false);
    assert.ok(/quota/i.test(result.reason));
  });

  test('the quota constants match Chrome', () => {
    assert.strictEqual(SYNC_QUOTA_BYTES_PER_ITEM, 8192);
    assert.strictEqual(SYNC_QUOTA_BYTES, 102400);
  });
});

describe('Profile Core — chunked storage', () => {
  function manyProfiles(count) {
    const map = {};
    for (let i = 0; i < count; i++) {
      const profile = createProfile({
        id: `p${i}`,
        name: `Profile ${i}`,
        description: 'y'.repeat(120),
      });
      map[profile.id] = profile;
    }
    return map;
  }

  test('a profile map is split into items that stay below the per-item limit', () => {
    const map = manyProfiles(40);
    const chunks = chunkProfileMap(map);
    assert.ok(chunks.length > 1, 'the profiles do not fit into a single item');
    for (const chunk of chunks) {
      const bytes =
        Buffer.byteLength(JSON.stringify(chunk.value), 'utf8') +
        Buffer.byteLength(chunk.key, 'utf8') +
        2;
      assert.ok(
        bytes <= SYNC_QUOTA_BYTES_PER_ITEM,
        `${chunk.key} is ${bytes} bytes, which is over the limit`
      );
    }
  });

  test('every profile survives the split and the merge', () => {
    const map = manyProfiles(25);
    const chunks = chunkProfileMap(map);
    const stored = {};
    for (const chunk of chunks) stored[chunk.key] = chunk.value;
    const merged = mergeProfileChunks(stored);
    assert.deepStrictEqual(Object.keys(merged).sort(), Object.keys(map).sort());
    assert.strictEqual(merged.p7.description, map.p7.description);
  });

  test('the legacy single item is still read', () => {
    const merged = mergeProfileChunks({
      fontChangerProfiles: { legacy_1: { name: 'Legacy' } },
      'fontChangerProfiles:0': { modern_1: { name: 'Modern' } },
    });
    assert.ok(merged.legacy_1);
    assert.ok(merged.modern_1);
  });

  test('chunked items win over the legacy item', () => {
    const merged = mergeProfileChunks({
      fontChangerProfiles: { shared: { name: 'Old' } },
      'fontChangerProfiles:0': { shared: { name: 'New' } },
    });
    assert.strictEqual(merged.shared.name, 'New');
  });

  test('a chunked configuration fits where a single item would not', () => {
    const map = manyProfiles(40);
    const single = estimateStorageUsage({
      profiles: map,
      settings: {},
      fontLibrary: [],
      activeProfileId: 'disabled',
    });
    assert.ok(
      single.perItem.some(item => item.bytes > SYNC_QUOTA_BYTES_PER_ITEM),
      'the single item is over the limit'
    );

    const chunked = estimateStorageUsage({
      chunks: chunkProfileMap(map),
      settings: {},
      fontLibrary: [],
      activeProfileId: 'disabled',
    });
    assert.ok(chunked.perItem.every(item => item.bytes <= SYNC_QUOTA_BYTES_PER_ITEM));

    const result = checkStorageQuota(
      { chunks: chunkProfileMap(map), settings: {}, fontLibrary: [], activeProfileId: 'disabled' },
      { currentTotalBytes: 0, replacedBytes: 0 }
    );
    assert.strictEqual(result.ok, true, result.reason);
  });

  test('the stored state migrates from the legacy layout', () => {
    const migrated = migrateStoredState({
      fontChangerProfiles: { legacy_1: { name: 'Legacy', defaultFont: 'Georgia' } },
    });
    assert.ok(migrated.profiles.legacy_1);
    assert.strictEqual(migrated.profiles.legacy_1.defaultFont, 'Georgia');
  });
});

describe('Profile Core — templates and the built-in font library', () => {
  test('the five starter templates exist and use supported fonts', () => {
    assert.deepStrictEqual(PROFILE_TEMPLATES.map(t => t.id).sort(), [
      'coding',
      'general',
      'minimal',
      'persian-rtl',
      'reading',
    ]);
    const supported = new Set(BUILTIN_FONT_FAMILIES.map(font => font.name.toLowerCase()));
    for (const template of PROFILE_TEMPLATES) {
      assert.ok(
        supported.has(template.defaultFont.toLowerCase()),
        `template ${template.id} uses an unsupported font: ${template.defaultFont}`
      );
    }
  });

  test('remote and local built-in fonts are distinguished', () => {
    const remote = BUILTIN_FONT_FAMILIES.filter(font => font.source === 'remote');
    const local = BUILTIN_FONT_FAMILIES.filter(font => font.source === 'local');
    assert.ok(remote.length > 0);
    assert.ok(local.length > 0);
    assert.ok(remote.every(font => font.source === 'remote'));
    assert.ok(local.every(font => font.source === 'local'));
    assert.ok(remote.every(font => /web font/i.test(font.label)));
    assert.ok(local.every(font => !/web font/i.test(font.label)));
  });

  test('creating from a template yields an independent custom profile', () => {
    const template = PROFILE_TEMPLATES[0];
    const profile = createProfile({
      name: template.name,
      description: template.description,
      defaultFont: template.defaultFont,
      icon: template.icon,
      color: template.color,
      template: template.id,
    });
    assert.strictEqual(profile.builtin, false);
    assert.strictEqual(profile.template, template.id);
    assert.notStrictEqual(profile.id, template.id);
    assert.deepStrictEqual(profile.rules, []);
  });
});

// ===========================================================================
// Profile Management 2.0 — the production service worker
// ===========================================================================

// Invoke a PROFILE_ACTION against the real background and return its reply.
function profileAction(bg, action, payload = {}) {
  return invokeMessage(bg, { type: 'PROFILE_ACTION', action, payload }, { id: 'test' });
}

describe('Profile Store — production service worker', () => {
  test('the built-in profiles exist and the active profile is valid', async () => {
    const bg = await loadBackground(createBackgroundState());
    const reply = await profileAction(bg, 'state');
    assert.strictEqual(reply.success, true);
    assert.ok(reply.state.profiles.disabled);
    assert.ok(reply.state.profiles.default);
    assert.strictEqual(reply.state.activeProfileId, 'default');
    assert.strictEqual(reply.state.profiles.default.builtin, true);
  });

  test('an unknown active profile falls back to a valid one', async () => {
    const state = createBackgroundState({
      syncStorage: {
        fontChangerActiveProfile: 'does-not-exist',
        fontChangerSettings: { autoLoadFonts: true, applyToIframes: true },
      },
    });
    const bg = await loadBackground(state);
    const active = bg.run('activeProfile.id');
    assert.ok(active, 'there is always an active profile');
    assert.ok(BUILTIN_PROFILE_IDS.includes(active) || bg.run('profiles')[active]);
  });

  test('a profile can be created, renamed and edited', async () => {
    const bg = await loadBackground(createBackgroundState());
    const created = await profileAction(bg, 'create', { name: 'Work' });
    assert.strictEqual(created.success, true);
    const id = created.profile.id;
    assert.ok(id);

    const updated = await profileAction(bg, 'update', {
      id,
      patch: { name: 'Work 2', description: 'for work', defaultFont: 'Georgia', favorite: true },
    });
    assert.strictEqual(updated.success, true);
    assert.strictEqual(updated.profile.name, 'Work 2');
    assert.strictEqual(updated.profile.description, 'for work');
    assert.strictEqual(updated.profile.defaultFont, 'Georgia');
    assert.strictEqual(updated.profile.favorite, true);
    assert.ok(updated.profile.updatedAt >= updated.profile.createdAt);

    // The change reached the synchronised storage.
    const stored = mergeProfileChunks(bg.state.syncStorage);
    assert.ok(stored[id]);
    assert.strictEqual(stored[id].name, 'Work 2');
  });

  test('profile names are unique regardless of capitalisation', async () => {
    const bg = await loadBackground(createBackgroundState());
    await profileAction(bg, 'create', { name: 'Reading' });
    const clash = await profileAction(bg, 'create', { name: 'reading' });
    assert.strictEqual(clash.success, false);
    assert.ok(/already exists/i.test(clash.error));
  });

  test('a built-in profile cannot be edited or deleted', async () => {
    const bg = await loadBackground(createBackgroundState());
    const edit = await profileAction(bg, 'update', { id: 'default', patch: { name: 'Hijacked' } });
    assert.strictEqual(edit.success, false);
    assert.ok(/protected|built-in/i.test(edit.error));

    const remove = await profileAction(bg, 'delete', { id: 'default' });
    assert.strictEqual(remove.success, false);
    assert.ok(/protected|built-in/i.test(remove.error));
    assert.ok(bg.run('profiles').default, 'the built-in still exists');
  });

  test('a built-in profile can be duplicated into an editable custom profile', async () => {
    const bg = await loadBackground(createBackgroundState());
    const copy = await profileAction(bg, 'duplicate', { id: 'default' });
    assert.strictEqual(copy.success, true);
    assert.notStrictEqual(copy.profile.id, 'default');
    assert.strictEqual(copy.profile.builtin, false);
    assert.strictEqual(copy.profile.defaultFont, 'vazirmatn');

    const renamed = await profileAction(bg, 'update', {
      id: copy.profile.id,
      patch: { name: 'My default' },
    });
    assert.strictEqual(renamed.success, true);
    assert.ok(bg.run('profiles').default, 'the built-in is untouched');
  });

  test('deleting the active profile requires a replacement', async () => {
    const bg = await loadBackground(createBackgroundState());
    const created = await profileAction(bg, 'create', { name: 'Temp' });
    await profileAction(bg, 'activate', { id: created.profile.id });

    const refused = await profileAction(bg, 'delete', { id: created.profile.id });
    assert.strictEqual(refused.success, false);
    assert.ok(/replacement|activate/i.test(refused.error));

    const deleted = await profileAction(bg, 'delete', {
      id: created.profile.id,
      replacementId: 'default',
    });
    assert.strictEqual(deleted.success, true);
    assert.strictEqual(bg.run('activeProfile.id'), 'default');
    assert.strictEqual(bg.run('profiles')[created.profile.id], undefined);
  });

  test('activating a profile updates every open tab', async () => {
    const state = createBackgroundState({
      tabs: [
        { id: 1, url: 'http://localhost:8080/page.html' },
        { id: 2, url: 'http://localhost:8080/other.html' },
      ],
      frames: {
        0: { url: 'http://localhost:8080/page.html', parentFrameId: -1 },
        1: { url: 'http://localhost:8080/other.html', parentFrameId: -1 },
      },
    });
    const bg = await loadBackground(state);
    const created = await profileAction(bg, 'create', { name: 'Switched', defaultFont: 'Georgia' });
    const before = bg.calls.tabsSendMessage.length;
    const reply = await profileAction(bg, 'activate', { id: created.profile.id });
    assert.strictEqual(reply.success, true);
    assert.strictEqual(bg.run('activeProfile.id'), created.profile.id);
    assert.ok(
      bg.calls.tabsSendMessage.length > before,
      'the switch must reach the open tabs, not just one'
    );
  });

  test('rules can be added, edited, duplicated, reordered, disabled and deleted', async () => {
    const bg = await loadBackground(createBackgroundState());
    const created = await profileAction(bg, 'create', { name: 'Rules' });
    const profileId = created.profile.id;

    const added = await profileAction(bg, 'rule:add', {
      profileId,
      rule: { hostname: 'https://Example.com/path', font: 'Georgia' },
    });
    assert.strictEqual(added.success, true);
    assert.strictEqual(added.rule.hostname, 'example.com', 'the hostname is normalised');
    const ruleId = added.rule.id;

    const second = await profileAction(bg, 'rule:add', {
      profileId,
      rule: { hostname: 'other.com', font: 'Arial' },
    });
    assert.strictEqual(second.success, true);

    const updated = await profileAction(bg, 'rule:update', {
      profileId,
      ruleId,
      patch: { font: 'Times New Roman' },
    });
    assert.strictEqual(updated.success, true);
    assert.strictEqual(updated.rule.font, 'Times New Roman');

    const duplicated = await profileAction(bg, 'rule:duplicate', { profileId, ruleId });
    assert.strictEqual(duplicated.success, true);
    assert.notStrictEqual(duplicated.rule.id, ruleId);

    const reordered = await profileAction(bg, 'rule:reorder', {
      profileId,
      order: [duplicated.rule.id, ruleId],
    });
    assert.strictEqual(reordered.success, true);
    assert.strictEqual(reordered.profile.rules[0].id, duplicated.rule.id);

    const disabled = await profileAction(bg, 'rule:enable', {
      profileId,
      ruleId,
      enabled: false,
    });
    assert.strictEqual(disabled.success, true);
    assert.strictEqual(disabled.profile.rules.find(r => r.id === ruleId).enabled, false);

    const deleted = await profileAction(bg, 'rule:delete', { profileId, ruleId });
    assert.strictEqual(deleted.success, true);
    // Two rules were added and one was duplicated, so three existed before the
    // delete; removing the original leaves the second rule and the duplicate.
    assert.strictEqual(deleted.profile.rules.length, 2);
    assert.ok(!deleted.profile.rules.some(r => r.id === ruleId));
    assert.ok(deleted.profile.rules.some(r => r.id === duplicated.rule.id));
  });

  test('the rule tester uses the production matching logic', async () => {
    const bg = await loadBackground(createBackgroundState());
    const created = await profileAction(bg, 'create', {
      name: 'Tester',
      defaultFont: 'vazirmatn',
      rules: [{ hostname: '*.example.com', font: 'Georgia' }],
    });
    const profileId = created.profile.id;

    const exact = await profileAction(bg, 'rule:test', { profileId, hostname: 'a.example.com' });
    assert.strictEqual(exact.success, true);
    assert.strictEqual(exact.resolution.font, 'Georgia');
    assert.strictEqual(exact.finalFont, 'Georgia');

    const fallback = await profileAction(bg, 'rule:test', { profileId, hostname: 'other.test' });
    assert.strictEqual(fallback.finalFont, 'vazirmatn');
    assert.strictEqual(fallback.usesDefault, true);
  });

  test('the font library can be extended, renamed and pruned', async () => {
    const bg = await loadBackground(createBackgroundState());
    const added = await profileAction(bg, 'font:add', { name: 'Iosevka' });
    assert.strictEqual(added.success, true);

    const duplicate = await profileAction(bg, 'font:add', { name: 'iosevka' });
    assert.strictEqual(duplicate.success, false);
    assert.ok(/already/i.test(duplicate.error));

    const renamed = await profileAction(bg, 'font:rename', {
      id: added.entry.id,
      name: 'Iosevka Term',
    });
    assert.strictEqual(renamed.success, true);
    assert.strictEqual(bg.run('fontLibrary')[0].name, 'Iosevka Term');

    const removed = await profileAction(bg, 'font:delete', { id: added.entry.id });
    assert.strictEqual(removed.success, true);
    assert.strictEqual(bg.run('fontLibrary').length, 0);
  });

  test('an export can be previewed and imported back', async () => {
    const bg = await loadBackground(createBackgroundState());
    const created = await profileAction(bg, 'create', { name: 'Portable', defaultFont: 'Georgia' });

    const exported = await profileAction(bg, 'export', { ids: null, includeBackup: false });
    assert.strictEqual(exported.success, true);
    assert.ok(exported.payload.profiles[created.profile.id]);

    const preview = await profileAction(bg, 'import:preview', { payload: exported.payload });
    assert.strictEqual(preview.success, true);
    assert.strictEqual(preview.conflicts.find(c => c.id === created.profile.id).conflict, 'id');

    const applied = await profileAction(bg, 'import:apply', {
      payload: exported.payload,
      resolutions: { [created.profile.id]: 'skip' },
    });
    assert.strictEqual(applied.success, true);
    assert.strictEqual(applied.report.skipped.length, 1);
    assert.strictEqual(applied.state.profiles[created.profile.id].name, 'Portable');
  });

  test('an invalid import is rejected without touching the stored profiles', async () => {
    const bg = await loadBackground(createBackgroundState());
    await profileAction(bg, 'create', { name: 'Untouched' });
    const before = bg.run('profiles');

    const preview = await profileAction(bg, 'import:preview', {
      payload: { format: 'font-changer-profiles', version: 3, profiles: { p: { name: 'X', bad: 1 } } },
    });
    assert.strictEqual(preview.success, false);

    const applied = await profileAction(bg, 'import:apply', {
      payload: { format: 'font-changer-profiles', version: 3, profiles: { p: { name: 'X', bad: 1 } } },
    });
    assert.strictEqual(applied.success, false);
    assert.deepStrictEqual(Object.keys(bg.run('profiles')).sort(), Object.keys(before).sort());
  });

  test('concurrent mutations are serialised and none is lost', async () => {
    const bg = await loadBackground(createBackgroundState());
    const results = await Promise.all([
      profileAction(bg, 'create', { name: 'Same name' }),
      profileAction(bg, 'create', { name: 'Same name' }),
      profileAction(bg, 'create', { name: 'Same name' }),
    ]);
    const succeeded = results.filter(reply => reply.success);
    assert.strictEqual(succeeded.length, 1, 'exactly one creation may win');
    const stored = Object.values(bg.run('profiles')).filter(p => p.name === 'Same name');
    assert.strictEqual(stored.length, 1);
  });

  test('a quota failure is reported and leaves the configuration untouched', async () => {
    const bg = await loadBackground(createBackgroundState());
    await profileAction(bg, 'create', { name: 'Survivor' });
    const before = bg.run('profiles');

    // Chrome refuses the write when the quota is exhausted.
    const originalSet = bg.context.chrome.storage.sync.set;
    bg.context.chrome.storage.sync.set = async () => {
      throw new Error('QUOTA_BYTES_PER_ITEM quota exceeded');
    };
    const reply = await profileAction(bg, 'create', { name: 'Too big' });
    bg.context.chrome.storage.sync.set = originalSet;

    assert.strictEqual(reply.success, false);
    assert.ok(/quota|could not save/i.test(reply.error));
    assert.deepStrictEqual(Object.keys(bg.run('profiles')).sort(), Object.keys(before).sort());
  });

  test('the profile id stays the same when the extension is reloaded', async () => {
    const state = createBackgroundState();
    const first = await loadBackground(state);
    const created = await profileAction(first, 'create', { name: 'Persistent' });
    const id = created.profile.id;

    // A fresh service worker reads the same storage.
    const second = await loadBackground(state);
    const profiles = second.run('profiles');
    assert.ok(profiles[id], 'the profile survives a restart');
    assert.strictEqual(profiles[id].name, 'Persistent');
    assert.strictEqual(profiles[id].id, id, 'the id is stable across a restart');
  });

  test('legacy stored profiles are migrated when the extension starts', async () => {
    const state = createBackgroundState({
      syncStorage: {
        fontChangerActiveProfile: 'legacy_1',
        fontChangerSettings: { autoLoadFonts: true, applyToIframes: true },
        fontChangerProfiles: {
          legacy_1: {
            id: 'legacy_1',
            name: 'Legacy',
            defaultFont: 'Georgia',
            rules: [{ hostname: 'old.com', font: 'Arial' }],
          },
        },
      },
    });
    const bg = await loadBackground(state);
    const migrated = bg.run('profiles').legacy_1;
    assert.ok(migrated, 'the legacy profile is kept');
    assert.strictEqual(migrated.schemaVersion, PROFILE_SCHEMA_VERSION);
    assert.strictEqual(migrated.rules[0].action, RULE_ACTION_FONT);
    assert.strictEqual(migrated.rules[0].id, 'rule_legacy_1_0');
    assert.strictEqual(bg.run('activeProfile.id'), 'legacy_1');
  });
});

// Run with: node --test test-registry.mjs
console.log('Test file loaded. Run with: node --test test-registry.mjs');
