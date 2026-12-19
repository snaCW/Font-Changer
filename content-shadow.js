/**
 * Font Changer — Shadow DOM Content Script
 *
 * Handles font application inside open shadow roots.
 * Runs in ISOLATED world (content script).
 * Communicates with background via runtime.sendMessage.
 * Receives attachShadow notifications from MAIN-world hook via CustomEvent.
 *
 * Privacy:
 * - Never sends complete iframe URLs to the background.
 * - Sends only the iframe origin (scheme, hostname and port).
 * - Redacts paths, query parameters, fragments and URL credentials.
 * - Uses generic error logging to avoid exposing dynamic exception details.
 */

// ---------------------------------------------------------------------------
// Shadow root tracking
// ---------------------------------------------------------------------------

const styledShadowRoots = new Map();
// ShadowRoot -> { stylesheet, fontCSS, fontFaceCSS }

const observedRoots = new WeakSet();
// Document/ShadowRoot nodes that have MutationObservers

let currentConfig = {
  fontCSS: '',
  fontFaceCSS: '',
  applyToIframes: false
};

let configRevision = 0;

// ---------------------------------------------------------------------------
// Iframe tracking
// ---------------------------------------------------------------------------

const observedIframes = new WeakSet();
let iframeObserver = null;

// Debug flag - set to true for troubleshooting
const DEBUG = false;

function log(...args) {
  if (DEBUG) console.log('[Font Changer ISOLATED]', ...args);
}

// ---------------------------------------------------------------------------
// Privacy-safe iframe URL handling
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Shadow DOM stylesheet handling
// ---------------------------------------------------------------------------

/**
 * Create a constructable stylesheet for a shadow root.
 */
function createShadowStylesheet(fontCSS, fontFaceCSS) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(fontCSS + '\n' + fontFaceCSS);
  return sheet;
}

/**
 * Apply stylesheet to a shadow root.
 */
function applyToShadowRoot(shadowRoot, fontCSS, fontFaceCSS) {
  if (!shadowRoot || shadowRoot.mode !== 'open') {
    return false;
  }

  const key = shadowRoot;
  const existing = styledShadowRoots.get(key);

  const desiredFontCSS = fontCSS || '';
  const desiredFontFaceCSS = fontFaceCSS || '';

  // Check if already applied with same config.
  if (
    existing &&
    existing.fontCSS === desiredFontCSS &&
    existing.fontFaceCSS === desiredFontFaceCSS
  ) {
    return true;
  }

  try {
    // Remove old stylesheet if it exists.
    if (existing && existing.stylesheet) {
      const idx = shadowRoot.adoptedStyleSheets.indexOf(existing.stylesheet);

      if (idx !== -1) {
        const newSheets = [...shadowRoot.adoptedStyleSheets];
        newSheets.splice(idx, 1);
        shadowRoot.adoptedStyleSheets = newSheets;
      }
    }

    // Create and adopt new stylesheet.
    if (desiredFontCSS || desiredFontFaceCSS) {
      const sheet = createShadowStylesheet(
        desiredFontCSS,
        desiredFontFaceCSS
      );

      shadowRoot.adoptedStyleSheets = [
        ...shadowRoot.adoptedStyleSheets,
        sheet
      ];

      styledShadowRoots.set(key, {
        stylesheet: sheet,
        fontCSS: desiredFontCSS,
        fontFaceCSS: desiredFontFaceCSS
      });
    } else {
      // Disabled - remove tracking.
      styledShadowRoots.delete(key);
    }

    return true;
  } catch {
    // Avoid logging dynamic exception messages.
    console.error('[Font Changer] Failed to apply styles to a shadow root.');
    return false;
  }
}

/**
 * Remove stylesheet from a shadow root.
 */
function removeFromShadowRoot(shadowRoot) {
  const key = shadowRoot;
  const existing = styledShadowRoots.get(key);

  if (!existing) return;

  try {
    const idx = shadowRoot.adoptedStyleSheets.indexOf(existing.stylesheet);

    if (idx !== -1) {
      const newSheets = [...shadowRoot.adoptedStyleSheets];
      newSheets.splice(idx, 1);
      shadowRoot.adoptedStyleSheets = newSheets;
    }
  } catch {
    // Avoid logging dynamic exception messages.
    console.debug('[Font Changer] Could not remove a shadow root stylesheet.');
  }

  styledShadowRoots.delete(key);
}

// ---------------------------------------------------------------------------
// Shadow DOM discovery
// ---------------------------------------------------------------------------

/**
 * Discover and style all open shadow roots in a document/shadow tree.
 */
function discoverAndStyleShadowRoots(rootNode, fontCSS, fontFaceCSS) {
  const results = {
    styled: 0,
    skipped: 0
  };

  const processedRoots = new WeakSet();

  function traverse(node) {
    // Check if this node itself is a shadow host with an open shadow root.
    if (node.shadowRoot && node.shadowRoot.mode === 'open') {
      const sr = node.shadowRoot;

      if (!processedRoots.has(sr)) {
        processedRoots.add(sr);

        if (applyToShadowRoot(sr, fontCSS, fontFaceCSS)) {
          results.styled++;
        } else {
          results.skipped++;
        }

        // Recurse into nested shadow roots.
        traverse(sr);
      }
    }

    // querySelectorAll('*') does not cross shadow boundaries.
    if (node.querySelectorAll) {
      const hosts = node.querySelectorAll('*');

      for (const host of hosts) {
        if (host.shadowRoot && host.shadowRoot.mode === 'open') {
          const sr = host.shadowRoot;

          if (!processedRoots.has(sr)) {
            processedRoots.add(sr);

            if (applyToShadowRoot(sr, fontCSS, fontFaceCSS)) {
              results.styled++;
            } else {
              results.skipped++;
            }

            traverse(sr);
          }
        }
      }
    }
  }

  traverse(rootNode);

  return results;
}

// ---------------------------------------------------------------------------
// Dynamic Shadow DOM observation
// ---------------------------------------------------------------------------

/**
 * Observe for dynamically attached shadow roots in a document or shadow tree.
 */
function observeShadowRootAttachment(rootNode) {
  if (observedRoots.has(rootNode)) return;

  const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          // Check if the added node itself has a shadow root.
          if (node.shadowRoot && node.shadowRoot.mode === 'open') {
            applyToShadowRoot(
              node.shadowRoot,
              currentConfig.fontCSS,
              currentConfig.fontFaceCSS
            );

            traverseShadowTree(node.shadowRoot);
          }

          // Check descendants for shadow hosts.
          if (node.querySelectorAll) {
            const hosts = node.querySelectorAll('*');

            for (const host of hosts) {
              if (host.shadowRoot && host.shadowRoot.mode === 'open') {
                applyToShadowRoot(
                  host.shadowRoot,
                  currentConfig.fontCSS,
                  currentConfig.fontFaceCSS
                );

                traverseShadowTree(host.shadowRoot);
              }
            }
          }
        }
      }
    }
  });

  observer.observe(rootNode, {
    childList: true,
    subtree: true
  });

  observedRoots.add(rootNode);
}

/**
 * Recursively discover nested shadow roots.
 */
function traverseShadowTree(shadowRoot) {
  if (shadowRoot.querySelectorAll) {
    const hosts = shadowRoot.querySelectorAll('*');

    for (const host of hosts) {
      if (host.shadowRoot && host.shadowRoot.mode === 'open') {
        applyToShadowRoot(
          host.shadowRoot,
          currentConfig.fontCSS,
          currentConfig.fontFaceCSS
        );

        traverseShadowTree(host.shadowRoot);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// MAIN-world hook communication
// ---------------------------------------------------------------------------

function setupMainWorldListener() {
  const EVENT_NAME = 'font-changer-shadow-root-attached';
  const HANDSHAKE_EVENT = 'font-changer-shadow-hook-ready';
  const HANDSHAKE_ACK_EVENT = 'font-changer-shadow-hook-ack';
  const INSTALLATION_EVENT = 'font-changer-shadow-hook-installed';

  // Track synchronization state to prevent duplicate handshakes.
  let isSynchronized = false;

  // Listen for MAIN-world hook installation.
  window.addEventListener(INSTALLATION_EVENT, () => {
    if (isSynchronized) {
      log('Already synchronized, ignoring duplicate INSTALLATION_EVENT');
      return;
    }

    log('Received INSTALLATION_EVENT from MAIN world, sending handshake');

    // Wait for HANDSHAKE_ACK_EVENT before marking synchronized.
    window.dispatchEvent(
      new CustomEvent(HANDSHAKE_EVENT, {
        composed: true
      })
    );
  });

  // Listen for attachShadow notifications from MAIN world.
  window.addEventListener(
    EVENT_NAME,
    event => {
      // Retrieve host from composed path.
      const path = event.composedPath();

      if (!path || path.length === 0) {
        log('Invalid notification: empty composed path');
        return;
      }

      const host = path[0];

      // Structural check, avoiding cross-world instanceof.
      if (!host || host.nodeType !== Node.ELEMENT_NODE) {
        log('Invalid notification: host is not an Element');
        return;
      }

      if (host.ownerDocument !== document) {
        log('Ignoring notification from different document');
        return;
      }

      const shadowRoot = host.shadowRoot;

      if (!shadowRoot) {
        log('Invalid notification: host has no shadowRoot');
        return;
      }

      if (shadowRoot.mode !== 'open') {
        log('Ignoring closed shadow root');
        return;
      }

      // Idempotent: check if already processed.
      if (styledShadowRoots.has(shadowRoot)) {
        log('Shadow root already styled, skipping');
        return;
      }

      log('Applying styles to newly attached shadow root');

      applyToShadowRoot(
        shadowRoot,
        currentConfig.fontCSS,
        currentConfig.fontFaceCSS
      );

      traverseShadowTree(shadowRoot);
    },
    true
  );

  // Listen for MAIN-world hook readiness acknowledgement.
  window.addEventListener(HANDSHAKE_ACK_EVENT, () => {
    log('Received HANDSHAKE_ACK_EVENT from MAIN world');
    isSynchronized = true;
  });

  // Proactive handshake in case the MAIN-world hook is already installed.
  window.dispatchEvent(
    new CustomEvent(HANDSHAKE_EVENT, {
      composed: true
    })
  );

  log('Proactive HANDSHAKE_EVENT dispatched on init');
}

// ---------------------------------------------------------------------------
// Iframe discovery
// ---------------------------------------------------------------------------

/**
 * Collect iframe elements from a node and all its descendants.
 */
function collectIframes(node, collector = []) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) {
    return collector;
  }

  // The node itself is an iframe.
  if (node.tagName === 'IFRAME') {
    collector.push(node);
    return collector;
  }

  // querySelectorAll does not match the element itself.
  if (node.querySelectorAll) {
    const descendants = node.querySelectorAll('iframe');

    for (const iframe of descendants) {
      collector.push(iframe);
    }
  }

  return collector;
}

/**
 * Observe for dynamically added and removed iframes.
 */
function observeIframes() {
  if (iframeObserver) return;

  iframeObserver = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        for (const iframe of collectIframes(node)) {
          handleIframeAdded(iframe);
        }
      }

      for (const node of mutation.removedNodes) {
        for (const iframe of collectIframes(node)) {
          handleIframeRemoved(iframe);
        }
      }
    }
  });

  iframeObserver.observe(document.documentElement, {
    childList: true,
    subtree: true
  });

  // Also check existing iframes.
  document.querySelectorAll('iframe').forEach(handleIframeAdded);
}

/**
 * Notify background that an iframe was added.
 *
 * The notification deliberately contains no iframe URL.
 */
function handleIframeAdded(iframe) {
  if (observedIframes.has(iframe)) return;

  observedIframes.add(iframe);

  chrome.runtime.sendMessage({
    type: 'IFRAME_ADDED'
  }).catch(() => {
    // Do not log dynamic error details.
    console.debug('[Font Changer] IFRAME_ADDED message could not be delivered.');
  });

  // Observe the iframe's contentDocument when it loads (same-origin only).
  iframe.addEventListener('load', () => {
    try {
      if (iframe.contentDocument) {
        observeShadowRootAttachment(iframe.contentDocument);
      }
    } catch {
      // Cross-origin - access is not available.
    }
  });
}

/**
 * Notify background that an iframe was removed.
 */
function handleIframeRemoved(iframe) {
  observedIframes.delete(iframe);

  chrome.runtime.sendMessage({
    type: 'IFRAME_REMOVED'
  }).catch(() => {
    // Do not log dynamic error details.
    console.debug('[Font Changer] IFRAME_REMOVED message could not be delivered.');
  });
}

// ---------------------------------------------------------------------------
// Background message handling
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Reject malformed messages safely.
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    sendResponse({
      success: false,
      error: 'Invalid message'
    });

    return false;
  }

  if (message.type === 'APPLY_FONT_CONFIG') {
    currentConfig = {
      fontCSS: message.fontCSS || '',
      fontFaceCSS: message.fontFaceCSS || '',
      applyToIframes: message.applyToIframes === true
    };

    configRevision = Number.isFinite(message.revision)
      ? message.revision
      : 0;

    // Apply to all existing shadow roots in this document.
    const results = discoverAndStyleShadowRoots(
      document,
      currentConfig.fontCSS,
      currentConfig.fontFaceCSS
    );

    console.log('[Font Changer] Shadow DOM apply results:', results);

    // Observe for new shadow roots.
    observeShadowRootAttachment(document);

    // Observe for dynamic iframes.
    // Every frame runs this so nested frames can detect their own children.
    if (currentConfig.applyToIframes) {
      observeIframes();
    }

    sendResponse({
      success: true,
      results
    });

    return true;
  }

  if (message.type === 'REMOVE_FONT_CONFIG') {
    // Remove from all tracked shadow roots.
    for (const [shadowRoot] of styledShadowRoots.entries()) {
      removeFromShadowRoot(shadowRoot);
    }

    styledShadowRoots.clear();

    // Reset content script state.
    currentConfig = {
      fontCSS: '',
      fontFaceCSS: '',
      applyToIframes: false
    };

    configRevision = 0;

    sendResponse({
      success: true
    });

    return true;
  }

  if (message.type === 'GET_SHADOW_STATUS') {
    sendResponse({
      styledCount: styledShadowRoots.size,
      revision: configRevision
    });

    return true;
  }

  return false;
});

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

/**
 * Notify background that the content script is ready.
 */
function notifyReady() {
  chrome.runtime.sendMessage({
    type: 'SHADOW_READY'
  }).catch(() => {
    // Do not log dynamic error details.
    console.debug('[Font Changer] SHADOW_READY message could not be delivered.');
  });
}

/**
 * Initialize content script.
 */
(function init() {
  // Set up listener for MAIN-world hook notifications.
  setupMainWorldListener();

  // Initial discovery.
  observeShadowRootAttachment(document);

  // Notify background that this content script is ready.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', notifyReady, {
      once: true
    });
  } else {
    notifyReady();
  }

  console.log('[Font Changer] Shadow DOM content script initialized');
})();
