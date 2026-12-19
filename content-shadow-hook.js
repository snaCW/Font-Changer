// Font Changer Shadow DOM Hook - MAIN World
// Detects attachShadow calls and notifies isolated content script

(function () {
  'use strict';

  // Prevent double installation
  if (window.__fontChangerShadowHookInstalled) {
    // Already installed, do nothing
    return;
  }
  window.__fontChangerShadowHookInstalled = true;

  const EVENT_NAME = 'font-changer-shadow-root-attached';
  const HANDSHAKE_EVENT = 'font-changer-shadow-hook-ready';
  const HANDSHAKE_ACK_EVENT = 'font-changer-shadow-hook-ack';
  const INSTALLATION_EVENT = 'font-changer-shadow-hook-installed';

  let isolatedListenerReady = false;
  const pendingNotifications = [];

  // Debug flag - set to true for troubleshooting
  const DEBUG = false;
  function log(...args) {
    if (DEBUG) console.log('[Font Changer MAIN]', ...args);
  }

  // Handshake: listen for isolated world to signal readiness
  window.addEventListener(HANDSHAKE_EVENT, () => {
    log('Handshake received from isolated world');
    isolatedListenerReady = true;
    // Flush any pending notifications
    while (pendingNotifications.length > 0) {
      const { host } = pendingNotifications.shift();
      dispatchNotification(host);
    }
    // Acknowledge handshake
    window.dispatchEvent(new CustomEvent(HANDSHAKE_ACK_EVENT, { composed: true }));
  });

  function dispatchNotification(host) {
    // Dispatch event directly on the host element with composed + bubbling
    // This avoids cross-world issues with CustomEvent.detail
    const event = new CustomEvent(EVENT_NAME, {
      composed: true,
      bubbles: true,
      cancelable: false
    });
    host.dispatchEvent(event);
    log('Dispatched notification for host:', host);
  }

  function notifyShadowRootAttached(host) {
    if (isolatedListenerReady) {
      dispatchNotification(host);
    } else {
      pendingNotifications.push({ host });
      log('Queued notification (isolated not ready):', host);
    }
  }

  // Preserve original attachShadow
  const originalAttachShadow = Element.prototype.attachShadow;

  Element.prototype.attachShadow = function (options) {
    // Call original and capture result
    let shadowRoot;
    try {
      shadowRoot = originalAttachShadow.call(this, options);
    } catch (error) {
      // Preserve original exception behavior
      throw error;
    }

    // Only notify for open shadow roots
    if (shadowRoot && options?.mode === 'open') {
      log('attachShadow intercepted, open root created on:', this);
      notifyShadowRootAttached(this);
    }

    return shadowRoot;
  };

  // Dispatch installation event AFTER the hook is fully ready to receive handshakes
  // This allows the isolated world to synchronize if it loaded first
  window.dispatchEvent(new CustomEvent(INSTALLATION_EVENT, { composed: true }));
  log('Hook installed, dispatched INSTALLATION_EVENT');
})();