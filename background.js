import {
  ACTIVE_PROFILE_KEY,
  BUILTIN_FONT_FAMILIES,
  BUILTIN_PROFILE_IDS,
  DEFAULT_SETTINGS,
  FONT_LIBRARY_KEY,
  PROFILE_TEMPLATES,
  RULE_ACTION_DISABLE,
  RULE_ACTION_FONT,
  SETTINGS_KEY,
  STORAGE_CHUNK_PREFIX,
  STORAGE_KEY,
  applyImport,
  buildExportPayload,
  checkStorageQuota,
  chunkProfileMap,
  createBuiltinProfiles,
  createProfile,
  defaultIdFactory,
  duplicateProfile,
  findImportConflicts,
  findProfileByName,
  generateFontCSS,
  generateFontFaceCSS,
  isBuiltinProfile,
  mergeProfileChunks,
  migrateFontLibrary,
  migrateProfiles,
  migrateSettings,
  migratedCustomProfiles,
  normalizeHostnamePattern,
  parseImportPayload,
  resetProfile,
  resolveFontForHostname,
  resolveRuleForHostname,
  stableStringify,
  uniqueProfileName,
  validateFontFamily,
  validateProfile,
  validateRule,
  validateSettings,
} from './profile-core.js';

// ---------------------------------------------------------------------------
// Storage keys
// ---------------------------------------------------------------------------

const SESSION_REGISTRY_KEY = 'fontChangerInjectedRegistry';
const LOCAL_REGISTRY_KEY = 'fontChangerInjectedRegistryDurable';

const BUILTIN_PROFILES = createBuiltinProfiles();

// ---------------------------------------------------------------------------
// Application state
// ---------------------------------------------------------------------------

/**
 * Every profile, built-ins included, keyed by id.
 *
 * The service worker is the single writer for profile data. The Options page
 * and popup send PROFILE_ACTION messages instead of writing to chrome.storage
 * themselves.
 */
let profiles = createBuiltinProfiles();
let activeProfile = BUILTIN_PROFILES.disabled;
let settings = { ...DEFAULT_SETTINGS };
let fontLibrary = [];

/**
 * Serializes every profile mutation.
 */
let profileMutationMutex = Promise.resolve();

function withProfileLock(task) {
  const promise = (async () => {
    await profileMutationMutex;
    return task();
  })();

  profileMutationMutex = promise.catch(() => {});
  return promise;
}

// Profile/settings revision counter.
let configRevision = 0;

// ---------------------------------------------------------------------------
// Safe diagnostics
// ---------------------------------------------------------------------------

/**
 * Convert an error into a message that cannot expose URLs, hostnames,
 * credentials, page content, or arbitrary user-provided values.
 *
 * A small number of known diagnostic messages are retained because the
 * browser test suite uses them to classify critical extension errors.
 */
function safeErrorSummary(error) {
  const message =
    error && typeof error.message === 'string'
      ? error.message
      : '';

  if (
    /Cannot access contents of the page|Extension manifest must request permission/i.test(
      message
    )
  ) {
    return (
      'Cannot access contents of the page. ' +
      'Extension manifest must request permission to access the respective host.'
    );
  }

  if (/finalFontFaceCSS is not defined/i.test(message)) {
    return 'finalFontFaceCSS is not defined';
  }

  if (/Cannot access ['"]finalFontFaceCSS['"] before initialization/i.test(message)) {
    return "Cannot access 'finalFontFaceCSS' before initialization";
  }

  if (isTargetGoneError(error)) {
    return 'Browser target is no longer available.';
  }

  if (
    error &&
    typeof error.name === 'string' &&
    error.name
  ) {
    return error.name;
  }

  return 'Unknown error';
}

function logSafeError(context, error, level = 'error') {
  const logger =
    typeof console[level] === 'function'
      ? console[level]
      : console.error;

  logger(`[Font Changer] ${context}: ${safeErrorSummary(error)}`);
}

// ---------------------------------------------------------------------------
// Debug / test handles
// ---------------------------------------------------------------------------

/**
 * The service worker is an ES module. Module-level declarations are not
 * automatically exposed on the worker global object.
 *
 * These read-only handles allow the real implementation to be exercised
 * by the project's end-to-end regression tests.
 */

Object.defineProperties(globalThis, {
  settings: {
    get: () => settings,
    configurable: true
  },
  activeProfile: {
    get: () => activeProfile,
    configurable: true
  },
  profiles: {
    get: () => profiles,
    configurable: true
  },
  fontLibrary: {
    get: () => fontLibrary,
    configurable: true
  },
  configRevision: {
    get: () => configRevision,
    configurable: true
  },
});

globalThis.handleFrameCommitted = handleFrameCommitted;
globalThis.getFontForHostname = getFontForHostname;
globalThis.resolveRuleForHostname = resolveRuleForHostname;
globalThis.chunkProfileMap = chunkProfileMap;
globalThis.mergeProfileChunks = mergeProfileChunks;

/**
 * Run a profile action through the production action handler.
 */
globalThis.runProfileAction = (action, payload) =>
  withProfileLock(() => handleProfileAction(action, payload || {}))
    .then(result => ({
      success: true,
      state: profileStatePayload(),
      ...result
    }))
    .catch(err => ({
      success: false,
      error: err.message
    }));

// ---------------------------------------------------------------------------
// CSS injection tracking
// ---------------------------------------------------------------------------

// Key format: "tabId:frameId" -> RegistryEntry.
const injectedCSS = new Map();

// Per-frame mutexes.
const frameMutexes = new Map();

// Global registry write mutex.
let registryWriteMutex = Promise.resolve();

// Track in-flight injection operations.
let inFlightInjections = 0;

// Track tabs that have content script ready.
const tabsWithContentScript = new Set();

// ---------------------------------------------------------------------------
// Transaction states
// ---------------------------------------------------------------------------

const TX_STATE = {
  PENDING_FONT: 'pending_font',
  PENDING_FACE: 'pending_face',
  CONFIRMED: 'confirmed',
  REMOVING: 'removing'
};

// ---------------------------------------------------------------------------
// Registry schema and privacy
// ---------------------------------------------------------------------------

/**
 * Durable registry entry structure:
 *
 * {
 *   tabId: number,
 *   frameId: number,
 *   hostname: string,
 *   fontCSS: string,
 *   fontFaceCSS: string,
 *   origin: 'AUTHOR',
 *   txState: string,
 *   timestamp: number,
 *   revision: number
 * }
 *
 * Complete URLs are deliberately excluded.
 *
 * The hostname is retained because reconciliation needs to determine whether
 * a frame has navigated to a different website.
 *
 * Paths, query parameters, fragments and URL credentials are never stored.
 */

const REGISTRY_FIELDS = Object.freeze([
  'tabId',
  'frameId',
  'hostname',
  'fontCSS',
  'fontFaceCSS',
  'origin',
  'txState',
  'timestamp',
  'revision',
]);

/**
 * Extract only a hostname from an arbitrary stored hostname or URL.
 *
 * This function never returns paths, query parameters, fragments or
 * credentials.
 */
function sanitizeHostname(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return '';
  }

  try {
    const input = value.trim();
    const candidate = input.includes('://')
      ? input
      : `https://${input}`;

    return new URL(candidate).hostname;
  } catch {
    return '';
  }
}

/**
 * Recover a hostname from a legacy URL.
 *
 * Used only while migrating existing registry entries. The original URL is
 * never copied into the new registry.
 */
function hostnameFromLegacyUrl(value) {
  if (typeof value !== 'string' || !value) {
    return '';
  }

  try {
    return new URL(value).hostname;
  } catch {
    return '';
  }
}

/**
 * Construct a new registry entry using only explicitly allowed fields.
 *
 * This function intentionally does not spread the supplied object.
 * Consequently, a legacy `url` property or any other unexpected property
 * cannot accidentally be persisted.
 */
function sanitizeRegistryEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return null;
  }

  if (
    typeof entry.tabId !== 'number' ||
    typeof entry.frameId !== 'number' ||
    typeof entry.fontCSS !== 'string' ||
    typeof entry.fontFaceCSS !== 'string' ||
    typeof entry.txState !== 'string' ||
    typeof entry.timestamp !== 'number'
  ) {
    return null;
  }

  const hostname = sanitizeHostname(entry.hostname);

  return {
    tabId: entry.tabId,
    frameId: entry.frameId,
    hostname,
    fontCSS: entry.fontCSS,
    fontFaceCSS: entry.fontFaceCSS,
    origin: 'AUTHOR',
    txState: entry.txState,
    timestamp: entry.timestamp,
    revision: Number.isFinite(entry.revision)
      ? entry.revision
      : 0,
  };
}

// ---------------------------------------------------------------------------
// Frame mutexes
// ---------------------------------------------------------------------------

function getCSSKey(tabId, frameId) {
  return `${tabId}:${frameId}`;
}

function getFrameMutex(tabId, frameId) {
  const key = getCSSKey(tabId, frameId);

  if (!frameMutexes.has(key)) {
    frameMutexes.set(key, Promise.resolve());
  }

  return frameMutexes.get(key);
}

function setFrameMutex(tabId, frameId, promise) {
  const key = getCSSKey(tabId, frameId);
  frameMutexes.set(key, promise);
}

// ---------------------------------------------------------------------------
// Registry persistence
// ---------------------------------------------------------------------------

/**
 * Serialize registry writes through one global mutex.
 *
 * Local storage is authoritative. Session storage is only a rebuildable
 * cache.
 */
async function persistRegistry() {
  const writePromise = (async () => {
    await registryWriteMutex;

    // Create a sanitized snapshot.
    const snapshot = {};

    for (const [key, entry] of injectedCSS.entries()) {
      const safeEntry = sanitizeRegistryEntry(entry);

      if (safeEntry) {
        snapshot[key] = safeEntry;
      }
    }

    // Write authoritative local storage first.
    try {
      await chrome.storage.local.set({
        [LOCAL_REGISTRY_KEY]: snapshot
      });
    } catch (err) {
      logSafeError('Failed to persist local registry', err);
      throw err;
    }

    // Session is a rebuildable cache.
    try {
      const sessionObj = {};

      for (const [key, entry] of Object.entries(snapshot)) {
        sessionObj[key] = {
          fontCSS: entry.fontCSS,
          fontFaceCSS: entry.fontFaceCSS
        };
      }

      await chrome.storage.session.set({
        [SESSION_REGISTRY_KEY]: sessionObj
      });
    } catch (err) {
      logSafeError('Failed to persist session registry', err, 'debug');
    }
  })();

  registryWriteMutex = writePromise.catch(() => {});

  return writePromise;
}

/**
 * Load the authoritative registry.
 *
 * This also migrates old entries that contained complete URLs.
 *
 * Old URLs are parsed only to recover the hostname needed for reconciliation.
 * The rewritten registry contains no URL property.
 */
async function loadRegistryFromLocal() {
  let needsSanitization = false;

  try {
    const data = await chrome.storage.local.get(LOCAL_REGISTRY_KEY);
    const storedRegistry = data[LOCAL_REGISTRY_KEY];

    if (
      !storedRegistry ||
      typeof storedRegistry !== 'object' ||
      Array.isArray(storedRegistry)
    ) {
      return;
    }

    for (const [key, entry] of Object.entries(storedRegistry)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        needsSanitization = true;
        continue;
      }

      // Preserve the hostname if the modern field already exists.
      let hostname = sanitizeHostname(entry.hostname);

      // Migrate old records that stored only a complete URL.
      if (!hostname && typeof entry.url === 'string') {
        hostname = hostnameFromLegacyUrl(entry.url);
      }

      const migratedEntry = sanitizeRegistryEntry({
        ...entry,
        hostname
      });

      if (!migratedEntry) {
        needsSanitization = true;
        continue;
      }

      // Detect legacy URLs and any unexpected fields.
      const hasUnexpectedFields = Object.keys(entry).some(
        field => !REGISTRY_FIELDS.includes(field)
      );

      if (
        hasUnexpectedFields ||
        entry.hostname !== hostname ||
        entry.origin !== 'AUTHOR' ||
        !Number.isFinite(entry.revision)
      ) {
        needsSanitization = true;
      }

      injectedCSS.set(key, migratedEntry);
    }

    // Rewrite the authoritative registry without legacy URL fields.
    if (needsSanitization) {
      try {
        await persistRegistry();

        console.info(
          '[Font Changer] Legacy registry metadata sanitized.'
        );
      } catch {
        console.error(
          '[Font Changer] Could not sanitize legacy registry metadata.'
        );
      }
    }
  } catch (err) {
    logSafeError('Failed to load local registry', err, 'debug');
  }
}

/**
 * Session storage is a cache only. It never overrides local data.
 *
 * Only CSS strings are restored from the session cache.
 */
async function loadRegistryFromSession() {
  try {
    const data = await chrome.storage.session.get(SESSION_REGISTRY_KEY);
    const storedSession = data[SESSION_REGISTRY_KEY];

    if (
      !storedSession ||
      typeof storedSession !== 'object' ||
      Array.isArray(storedSession)
    ) {
      return;
    }

    for (const [key, value] of Object.entries(storedSession)) {
      if (
        !value ||
        typeof value !== 'object' ||
        typeof value.fontCSS !== 'string' ||
        typeof value.fontFaceCSS !== 'string'
      ) {
        continue;
      }

      // Never replace an authoritative local entry.
      if (!injectedCSS.has(key)) {
        const [tabId, frameId] = key.split(':').map(Number);

        if (
          !Number.isFinite(tabId) ||
          !Number.isFinite(frameId)
        ) {
          continue;
        }

        injectedCSS.set(key, {
          tabId,
          frameId,
          hostname: '',
          fontCSS: value.fontCSS,
          fontFaceCSS: value.fontFaceCSS,
          origin: 'AUTHOR',
          txState: TX_STATE.CONFIRMED,
          timestamp: Date.now(),
          revision: configRevision
        });
      }
    }
  } catch (err) {
    logSafeError('Failed to load session registry', err, 'debug');
  }
}

function updateRegistryEntry(tabId, frameId, entry) {
  const key = getCSSKey(tabId, frameId);

  if (entry) {
    const safeEntry = sanitizeRegistryEntry(entry);

    if (safeEntry) {
      injectedCSS.set(key, safeEntry);
    } else {
      injectedCSS.delete(key);
    }
  } else {
    injectedCSS.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Recovery and reconciliation
// ---------------------------------------------------------------------------

const tabsNeedingReapply = new Set();

/**
 * Reconcile persisted CSS records against currently open tabs and frames.
 *
 * Only hostnames are retained for comparison. Complete URLs are used
 * transiently when querying Chrome APIs, but are never persisted or logged.
 */
async function reconcileRegistry() {
  const tabs = await chrome.tabs.query({});

  const validTabIds = new Set(
    tabs
      .map(tab => tab.id)
      .filter(id => id !== undefined)
  );

  const tabHostnames = new Map();

  for (const tab of tabs) {
    if (tab.id !== undefined && tab.url) {
      try {
        if (isStyleableUrl(tab.url)) {
          tabHostnames.set(tab.id, new URL(tab.url).hostname);
        }
      } catch {
        // Ignore inaccessible or malformed tab URLs.
      }
    }
  }

  const now = Date.now();
  const keysToRemove = [];
  const recoveryActions = [];

  for (const [key, entry] of injectedCSS.entries()) {
    const {
      tabId,
      frameId,
      txState,
      timestamp,
      hostname,
      fontCSS,
      fontFaceCSS
    } = entry;

    const isIncomplete = txState !== TX_STATE.CONFIRMED;
    const STALE_THRESHOLD_INCOMPLETE = 24 * 60 * 60 * 1000;

    if (
      isIncomplete &&
      now - timestamp > STALE_THRESHOLD_INCOMPLETE
    ) {
      console.debug(
        '[Font Changer] Removing stale incomplete registry entry:',
        key
      );

      recoveryActions.push({
        type: 'cleanup',
        tabId,
        frameId,
        entry
      });

      keysToRemove.push(key);
      continue;
    }

    // Check whether the tab still exists.
    if (!validTabIds.has(tabId)) {
      console.debug(
        '[Font Changer] Tab no longer exists; cleaning registry entry:',
        key
      );

      keysToRemove.push(key);
      continue;
    }

    // Determine the current hostname.
    let currentHostname = null;

    if (frameId === 0) {
      currentHostname = tabHostnames.get(tabId);
    } else {
      try {
        const frame = await chrome.webNavigation.getFrame({
          tabId,
          frameId
        });

        if (frame.url) {
          const frameUrl = new URL(frame.url);

          // about:blank, blob: and data: inherit their parent's hostname
          // for the purpose of font-rule matching.
          if (
            frameUrl.protocol === 'about:' ||
            frameUrl.protocol === 'blob:' ||
            frameUrl.protocol === 'data:'
          ) {
            if (
              frame.parentFrameId !== undefined &&
              frame.parentFrameId !== -1
            ) {
              const parentFrame = await chrome.webNavigation.getFrame({
                tabId,
                frameId: frame.parentFrameId
              });

              if (parentFrame.url) {
                currentHostname = new URL(parentFrame.url).hostname;
              }
            } else {
              currentHostname = tabHostnames.get(tabId);
            }
          } else if (isStyleableUrl(frame.url)) {
            currentHostname = frameUrl.hostname;
          }
        }
      } catch {
        // Frame might be gone. onCommitted handles its cleanup.
      }
    }

    if (
      currentHostname &&
      hostname &&
      currentHostname !== hostname
    ) {
      console.debug(
        '[Font Changer] Frame hostname changed; cleaning registry entry:',
        key
      );

      recoveryActions.push({
        type: 'cleanup',
        tabId,
        frameId,
        entry
      });

      keysToRemove.push(key);
      continue;
    }

    // Recover incomplete transactions from an earlier session.
    switch (txState) {
      case TX_STATE.PENDING_FONT:
      case TX_STATE.PENDING_FACE:
        recoveryActions.push({
          type: 'recover_insertion',
          tabId,
          frameId,
          entry
        });
        break;

      case TX_STATE.REMOVING:
        recoveryActions.push({
          type: 'complete_removal',
          tabId,
          frameId,
          entry
        });
        break;

      case TX_STATE.CONFIRMED:
        break;

      default:
        console.warn(
          '[Font Changer] Unknown registry transaction state:',
          key
        );

        recoveryActions.push({
          type: 'cleanup',
          tabId,
          frameId,
          entry
        });
        break;
    }
  }

  // Remove stale and invalid in-memory entries.
  for (const key of keysToRemove) {
    injectedCSS.delete(key);
  }

  // Execute recovery actions.
  for (const action of recoveryActions) {
    try {
      await executeRecovery(action);
    } catch (err) {
      logSafeError(
        `Recovery action failed (${action.type})`,
        err
      );
    }
  }

  if (keysToRemove.length > 0 || recoveryActions.length > 0) {
    await persistRegistry();
  }
}

async function executeRecovery(action) {
  const { type, tabId, frameId, entry } = action;
  const { fontCSS, fontFaceCSS } = entry;

  switch (type) {
    case 'recover_insertion': {
      try {
        await removeCSSFromPage(
          tabId,
          frameId,
          fontCSS,
          fontFaceCSS
        );
      } catch (err) {
        logSafeError(
          'Failed to remove CSS during insertion recovery',
          err
        );

        await persistRegistry();
        return;
      }

      injectedCSS.delete(getCSSKey(tabId, frameId));
      await persistRegistry();

      tabsNeedingReapply.add(tabId);
      break;
    }

    case 'complete_removal': {
      try {
        await removeCSSFromPage(
          tabId,
          frameId,
          fontCSS,
          fontFaceCSS
        );
      } catch (err) {
        logSafeError(
          'Failed to complete interrupted CSS removal',
          err
        );

        await persistRegistry();
        return;
      }

      injectedCSS.delete(getCSSKey(tabId, frameId));
      await persistRegistry();
      break;
    }

    case 'cleanup': {
      try {
        await removeCSSFromPage(
          tabId,
          frameId,
          fontCSS,
          fontFaceCSS
        );
      } catch (err) {
        logSafeError(
          'Failed to clean up stale CSS',
          err
        );

        await persistRegistry();
        return;
      }

      injectedCSS.delete(getCSSKey(tabId, frameId));
      await persistRegistry();
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// CSS removal
// ---------------------------------------------------------------------------

async function removeCSSFromPage(tabId, frameId, fontCSS, fontFaceCSS) {
  try {
    if (fontCSS) {
      await chrome.scripting.removeCSS({
        target: {
          tabId,
          frameIds: [frameId]
        },
        css: fontCSS,
        origin: 'AUTHOR'
      });
    }

    if (fontFaceCSS) {
      await chrome.scripting.removeCSS({
        target: {
          tabId,
          frameIds: [frameId]
        },
        css: fontFaceCSS,
        origin: 'AUTHOR'
      });
    }
  } catch (err) {
    // The stylesheet may no longer exist, or the tab/frame may be gone.
    logSafeError('CSS removal during recovery failed', err, 'debug');
  }
}

// ---------------------------------------------------------------------------
// CSS injection with transaction tracking
// ---------------------------------------------------------------------------

function isTargetGoneError(err) {
  const message =
    err && err.message
      ? err.message
      : String(err || '');

  return /No tab with id|No frame with id|was removed|Tab closed|Invalid tab ID/i.test(
    message
  );
}

async function removeInjectedCSS(tabId, frameId) {
  const key = getCSSKey(tabId, frameId);
  const tracked = injectedCSS.get(key);

  if (!tracked) return;

  updateRegistryEntry(tabId, frameId, {
    ...tracked,
    txState: TX_STATE.REMOVING,
    timestamp: Date.now(),
    revision: configRevision
  });

  await persistRegistry();

  try {
    if (tracked.fontCSS) {
      await chrome.scripting.removeCSS({
        target: {
          tabId,
          frameIds: [frameId]
        },
        css: tracked.fontCSS,
        origin: 'AUTHOR'
      });
    }

    if (tracked.fontFaceCSS) {
      await chrome.scripting.removeCSS({
        target: {
          tabId,
          frameIds: [frameId]
        },
        css: tracked.fontFaceCSS,
        origin: 'AUTHOR'
      });
    }

    await notifyContentScriptRemove(tabId, frameId);
  } catch (err) {
    logSafeError('CSS removal failed', err, 'debug');
  } finally {
    updateRegistryEntry(tabId, frameId, null);
    await persistRegistry();
  }
}

async function notifyContentScriptRemove(tabId, frameId) {
  try {
    await chrome.tabs.sendMessage(
      tabId,
      {
        type: 'REMOVE_FONT_CONFIG'
      },
      {
        frameId
      }
    );
  } catch {
    // The content script might not be present.
    console.debug(
      '[Font Changer] Content-script removal notification was unavailable.'
    );
  }
}

async function cleanupLegacyStyles(tabId, frameId) {
  try {
    await chrome.scripting.executeScript({
      target: {
        tabId,
        frameIds: [frameId]
      },
      func: () => {
        const styleIds = [
          'font-changer-styles',
          'font-changer-fontfaces'
        ];

        styleIds.forEach(id => {
          const element = document.getElementById(id);
          if (element) element.remove();
        });
      }
    });
  } catch {
    // The frame may not be accessible.
  }
}

/**
 * Run a task while holding the per-frame lock.
 */
function withFrameLock(tabId, frameId, task) {
  const previousMutex = getFrameMutex(tabId, frameId);

  const promise = (async () => {
    await previousMutex;
    return task();
  })();

  setFrameMutex(
    tabId,
    frameId,
    promise.catch(() => {})
  );

  return promise;
}

/**
 * Inject font styles using chrome.scripting.insertCSS.
 *
 * Complete URLs are only read transiently when obtaining the hostname.
 * The registry stores the hostname, not the URL.
 */
async function injectFontStyles(tabId, frameId = 0, options = {}) {
  const { skipIfCurrent = false } = options;

  const previousMutex = getFrameMutex(tabId, frameId);

  const injectionPromise = (async () => {
    await previousMutex;

    // Resolve the latest desired state at execution time.
    const hostname = await getFrameHostname(tabId, frameId);

    if (!hostname) return null;

    const fontFamily = getFontForHostname(hostname);

    await cleanupLegacyStyles(tabId, frameId);

    if (!fontFamily) {
      await removeInjectedCSS(tabId, frameId);
      await notifyContentScriptRemove(tabId, frameId);
      return null;
    }

    const fontCSS = generateFontCSS(fontFamily);
    const fontFaceCSS = generateFontFaceCSS();
    const desiredFontFaceCSS = settings.autoLoadFonts
      ? fontFaceCSS
      : '';

    const key = getCSSKey(tabId, frameId);

    if (skipIfCurrent) {
      const existing = injectedCSS.get(key);

      if (
        existing &&
        existing.txState === TX_STATE.CONFIRMED &&
        existing.fontCSS === fontCSS &&
        existing.fontFaceCSS === desiredFontFaceCSS
      ) {
        updateRegistryEntry(tabId, frameId, {
          ...existing,
          revision: configRevision,
          timestamp: Date.now()
        });

        await persistRegistry();

        await sendConfigToFrame(
          tabId,
          frameId,
          fontCSS,
          desiredFontFaceCSS
        );

        return {
          skipped: true,
          fontCSS,
          fontFaceCSS: desiredFontFaceCSS
        };
      }
    }

    // Remove any previously injected CSS for this tab/frame.
    await removeInjectedCSS(tabId, frameId);

    // Record intent before injection.
    const pendingEntry = {
      tabId,
      frameId,
      hostname,
      fontCSS,
      fontFaceCSS: '',
      origin: 'AUTHOR',
      txState: TX_STATE.PENDING_FONT,
      timestamp: Date.now(),
      revision: configRevision
    };

    updateRegistryEntry(tabId, frameId, pendingEntry);
    await persistRegistry();

    inFlightInjections++;

    // Declared outside the try block so cleanup can always read it.
    let finalFontFaceCSS = '';

    try {
      // Step 1: Inject font override styles.
      await chrome.scripting.insertCSS({
        target: {
          tabId,
          frameIds: [frameId]
        },
        css: fontCSS,
        origin: 'AUTHOR'
      });

      // Step 2: Inject font-face styles if enabled.
      if (settings.autoLoadFonts) {
        updateRegistryEntry(tabId, frameId, {
          ...pendingEntry,
          txState: TX_STATE.PENDING_FACE,
          timestamp: Date.now(),
          revision: configRevision
        });

        await persistRegistry();

        await chrome.scripting.insertCSS({
          target: {
            tabId,
            frameIds: [frameId]
          },
          css: fontFaceCSS,
          origin: 'AUTHOR'
        });

        finalFontFaceCSS = fontFaceCSS;
      } else {
        updateRegistryEntry(tabId, frameId, {
          ...pendingEntry,
          txState: TX_STATE.PENDING_FACE,
          timestamp: Date.now(),
          revision: configRevision
        });

        await persistRegistry();
      }

      // Confirm the completed injection.
      updateRegistryEntry(tabId, frameId, {
        tabId,
        frameId,
        hostname,
        fontCSS,
        fontFaceCSS: finalFontFaceCSS,
        origin: 'AUTHOR',
        txState: TX_STATE.CONFIRMED,
        timestamp: Date.now(),
        revision: configRevision
      });

      await persistRegistry();

      await sendConfigToFrame(
        tabId,
        frameId,
        fontCSS,
        finalFontFaceCSS
      );

      return {
        skipped: false,
        fontCSS,
        fontFaceCSS: finalFontFaceCSS
      };
    } catch (err) {
      const level = isTargetGoneError(err)
        ? 'debug'
        : 'error';

      logSafeError(
        `CSS injection failed for tab ${tabId}, frame ${frameId}`,
        err,
        level
      );

      // Remove any partially injected CSS.
      await removeCSSFromPage(
        tabId,
        frameId,
        fontCSS,
        finalFontFaceCSS
      );

      // Never leave a false CONFIRMED record behind.
      updateRegistryEntry(tabId, frameId, null);

      try {
        await persistRegistry();
      } catch (persistErr) {
        logSafeError(
          'Failed to persist registry after injection failure',
          persistErr
        );
      }

      throw err;
    } finally {
      inFlightInjections--;
    }
  })();

  setFrameMutex(
    tabId,
    frameId,
    injectionPromise.catch(() => {})
  );

  return injectionPromise;
}

async function ensureFrameConfigured(tabId, frameId) {
  return injectFontStyles(tabId, frameId, {
    skipIfCurrent: true
  });
}

// ---------------------------------------------------------------------------
// URL eligibility and hostname extraction
// ---------------------------------------------------------------------------

/**
 * Only ordinary HTTP and HTTPS pages can be styled.
 */
function isStyleableUrl(url) {
  if (typeof url !== 'string' || !url) {
    return false;
  }

  try {
    const protocol = new URL(url).protocol;

    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Get only the hostname of a tab.
 *
 * The full URL is not returned, stored or logged.
 */
async function getTabHostname(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);

    if (tab.url && isStyleableUrl(tab.url)) {
      return new URL(tab.url).hostname;
    }
  } catch {
    // The tab might be closed or inaccessible.
  }

  return null;
}

/**
 * Get only the hostname of a specific frame.
 *
 * about:blank, blob: and data: frames inherit their parent's hostname.
 */
async function getFrameHostname(tabId, frameId) {
  if (frameId === 0) {
    return getTabHostname(tabId);
  }

  try {
    const frame = await chrome.webNavigation.getFrame({
      tabId,
      frameId
    });

    if (frame.url) {
      const parsed = new URL(frame.url);

      if (
        parsed.protocol === 'about:' ||
        parsed.protocol === 'blob:' ||
        parsed.protocol === 'data:'
      ) {
        if (
          frame.parentFrameId !== undefined &&
          frame.parentFrameId !== -1
        ) {
          return getFrameHostname(tabId, frame.parentFrameId);
        }

        return getTabHostname(tabId);
      }

      if (!isStyleableUrl(frame.url)) {
        return null;
      }

      return parsed.hostname;
    }
  } catch {
    // Frame might not exist or might be inaccessible.
  }

  return getTabHostname(tabId);
}

// ---------------------------------------------------------------------------
// Tab and iframe application
// ---------------------------------------------------------------------------

async function applyFontToTab(tabId) {
  // Always handle the main frame.
  await injectFontStyles(tabId, 0);

  if (settings.applyToIframes) {
    try {
      const frames = await chrome.webNavigation.getAllFrames({
        tabId
      });

      for (const frame of frames) {
        if (frame.frameId !== 0) {
          await injectFontStyles(tabId, frame.frameId);
        }
      }
    } catch (err) {
      logSafeError(
        'Could not enumerate frames for styling',
        err,
        'debug'
      );
    }
  } else {
    await cleanupIframeInjections(tabId);
  }
}

async function cleanupIframeInjections(tabId) {
  const keysToRemove = [];

  for (const [key, value] of injectedCSS.entries()) {
    const [storedTabId, frameId] = key.split(':').map(Number);

    if (storedTabId === tabId && frameId !== 0) {
      keysToRemove.push({
        tabId,
        frameId,
        key,
        entry: value
      });
    }
  }

  for (const { tabId, frameId, key, entry } of keysToRemove) {
    try {
      await removeCSSFromPage(
        tabId,
        frameId,
        entry.fontCSS,
        entry.fontFaceCSS
      );

      await notifyContentScriptRemove(tabId, frameId);
    } catch (err) {
      logSafeError(
        'Iframe cleanup failed',
        err,
        'debug'
      );
    } finally {
      injectedCSS.delete(key);
    }
  }

  if (keysToRemove.length > 0) {
    await persistRegistry();
  }
}

async function cleanupAllIframeInjections() {
  const keysToRemove = [];

  for (const [key, value] of injectedCSS.entries()) {
    const [tabId, frameId] = key.split(':').map(Number);

    if (frameId !== 0) {
      keysToRemove.push({
        tabId,
        frameId,
        key,
        entry: value
      });
    }
  }

  for (const { tabId, frameId, key, entry } of keysToRemove) {
    try {
      await removeCSSFromPage(
        tabId,
        frameId,
        entry.fontCSS,
        entry.fontFaceCSS
      );

      await notifyContentScriptRemove(tabId, frameId);
    } catch (err) {
      logSafeError(
        'Global iframe cleanup failed',
        err,
        'debug'
      );
    } finally {
      injectedCSS.delete(key);
    }
  }

  if (keysToRemove.length > 0) {
    await persistRegistry();
  }
}

async function reapplyProfileToFrame(tabId, frameId, currentHostname) {
  const fontFamily = getFontForHostname(currentHostname);
  const key = getCSSKey(tabId, frameId);
  const existing = injectedCSS.get(key);

  if (!fontFamily) {
    if (existing) {
      await removeInjectedCSS(tabId, frameId);
    }

    return;
  }

  const desiredFontCSS = generateFontCSS(fontFamily);
  const desiredFontFaceCSS = settings.autoLoadFonts
    ? generateFontFaceCSS()
    : '';

  if (
    existing &&
    existing.txState === TX_STATE.CONFIRMED &&
    existing.fontCSS === desiredFontCSS &&
    existing.fontFaceCSS === desiredFontFaceCSS &&
    existing.revision === configRevision
  ) {
    updateRegistryEntry(tabId, frameId, {
      ...existing,
      timestamp: Date.now()
    });

    await persistRegistry();
    return;
  }

  await injectFontStyles(tabId, frameId);
}

// ---------------------------------------------------------------------------
// Tab lifecycle events
// ---------------------------------------------------------------------------

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    try {
      await applyFontToTab(tabId);
    } catch (err) {
      logSafeError(
        `Could not apply profile to tab ${tabId}`,
        err,
        'debug'
      );
    }
  }
});

chrome.tabs.onActivated.addListener(async activeInfo => {
  try {
    await applyFontToTab(activeInfo.tabId);
  } catch (err) {
    logSafeError(
      `Could not apply profile to tab ${activeInfo.tabId}`,
      err,
      'debug'
    );
  }
});

// ---------------------------------------------------------------------------
// Frame navigation handling
// ---------------------------------------------------------------------------

let webNavigationListenerRegistered = false;

function registerWebNavigationListener() {
  if (webNavigationListenerRegistered) return;

  if (
    !chrome.webNavigation ||
    !chrome.webNavigation.onCommitted
  ) {
    console.debug(
      '[Font Changer] webNavigation API is not yet available; registration will be retried.'
    );

    return;
  }

  try {
    chrome.webNavigation.onCommitted.addListener(async details => {
      if (details.frameId > 0) {
        try {
          await handleFrameCommitted(details);
        } catch (err) {
          logSafeError(
            `Frame navigation handler failed for tab ${details.tabId}, frame ${details.frameId}`,
            err
          );
        }
      }
    });

    webNavigationListenerRegistered = true;

    console.debug(
      '[Font Changer] webNavigation.onCommitted listener registered.'
    );
  } catch (err) {
    logSafeError(
      'Failed to register webNavigation listener',
      err
    );
  }
}

/**
 * Handle a subframe navigation commit.
 *
 * The committed frame is a new document. CSS tracked for its previous
 * document is no longer present, so the stale record is dropped without
 * attempting to remove CSS from the new document.
 */
async function handleFrameCommitted(details) {
  const { tabId, frameId } = details;

  await ensureInitialized();

  await withFrameLock(tabId, frameId, async () => {
    const key = getCSSKey(tabId, frameId);

    if (injectedCSS.delete(key)) {
      await persistRegistry();
    }
  });

  if (!settings.applyToIframes) return;

  try {
    await injectFontStyles(tabId, frameId);
  } catch (err) {
    if (isTargetGoneError(err)) {
      console.debug(
        `[Font Changer] Committed frame (tab ${tabId}, frame ${frameId}) disappeared before configuration.`
      );

      return;
    }

    logSafeError(
      `Failed to apply profile to committed frame (tab ${tabId}, frame ${frameId})`,
      err
    );
  }
}

registerWebNavigationListener();

// ---------------------------------------------------------------------------
// Tab removal
// ---------------------------------------------------------------------------

chrome.tabs.onRemoved.addListener(tabId => {
  let hasChanges = false;

  for (const key of injectedCSS.keys()) {
    if (key.startsWith(`${tabId}:`)) {
      injectedCSS.delete(key);
      hasChanges = true;
    }
  }

  if (hasChanges) {
    persistRegistry().catch(err => {
      logSafeError(
        'Failed to persist registry after tab removal',
        err
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Background message handling
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await ensureInitialized();

    if (
      !message ||
      typeof message !== 'object' ||
      Array.isArray(message)
    ) {
      return {
        success: false,
        error: 'Invalid message'
      };
    }

    // Validate sender for content-script notifications.
    const senderTabId = sender.tab?.id;
    const senderFrameId = sender.frameId;

    const isContentScriptMessage =
      senderTabId !== undefined &&
      senderFrameId !== undefined;

    // ---------------------------------------------------------------
    // Content script ready
    // ---------------------------------------------------------------

    if (message.type === 'SHADOW_READY') {
      if (!isContentScriptMessage) {
        return {
          success: false,
          error: 'Invalid sender'
        };
      }

      try {
        await ensureFrameConfigured(
          senderTabId,
          senderFrameId
        );
      } catch (err) {
        if (isTargetGoneError(err)) {
          console.debug(
            `[Font Changer] Ready frame (tab ${senderTabId}, frame ${senderFrameId}) disappeared before configuration.`
          );

          return {
            success: true
          };
        }

        logSafeError(
          `Failed to configure ready frame (tab ${senderTabId}, frame ${senderFrameId})`,
          err
        );

        return {
          success: false,
          error: err.message
        };
      }

      return {
        success: true
      };
    }

    // ---------------------------------------------------------------
    // Iframe added
    // ---------------------------------------------------------------

    if (message.type === 'IFRAME_ADDED') {
      if (!isContentScriptMessage) {
        return {
          success: false,
          error: 'Invalid sender'
        };
      }

      /*
       * No URL is accepted or used from this message.
       *
       * The background discovers frame IDs through webNavigation and
       * retrieves only the hostname it needs for rule matching.
       *
       * Older content scripts may still include a `url` property. It is
       * deliberately ignored and never persisted or logged.
       */
      if (
        senderTabId !== undefined &&
        settings.applyToIframes
      ) {
        try {
          const frames = await chrome.webNavigation.getAllFrames({
            tabId: senderTabId
          });

          for (const frame of frames) {
            if (frame.frameId !== 0) {
              const key = getCSSKey(
                senderTabId,
                frame.frameId
              );

              if (!injectedCSS.has(key)) {
                await ensureFrameConfigured(
                  senderTabId,
                  frame.frameId
                );
              }
            }
          }
        } catch (err) {
          logSafeError(
            'Dynamic iframe injection failed',
            err,
            'debug'
          );
        }
      }

      return {
        success: true
      };
    }

    // ---------------------------------------------------------------
    // Iframe removed
    // ---------------------------------------------------------------

    if (message.type === 'IFRAME_REMOVED') {
      if (!isContentScriptMessage) {
        return {
          success: false,
          error: 'Invalid sender'
        };
      }

      if (senderTabId !== undefined) {
        try {
          const frames = await chrome.webNavigation.getAllFrames({
            tabId: senderTabId
          });

          const currentFrameIds = new Set(
            frames.map(frame => frame.frameId)
          );

          for (const [key, entry] of injectedCSS.entries()) {
            const [tabId, frameId] = key.split(':').map(Number);

            if (
              tabId === senderTabId &&
              frameId !== 0 &&
              !currentFrameIds.has(frameId)
            ) {
              try {
                await removeCSSFromPage(
                  tabId,
                  frameId,
                  entry.fontCSS,
                  entry.fontFaceCSS
                );
              } catch (err) {
                logSafeError(
                  'Iframe removal cleanup failed',
                  err,
                  'debug'
                );
              } finally {
                injectedCSS.delete(key);
              }
            }
          }

          await persistRegistry();
        } catch (err) {
          logSafeError(
            'IFRAME_REMOVED cleanup failed',
            err,
            'debug'
          );
        }
      }

      return {
        success: true
      };
    }

    // ---------------------------------------------------------------
    // Profile/settings update notification
    // ---------------------------------------------------------------

    if (message.type === 'FONT_PROFILE_CHANGED') {
      await loadData();

      if (sender.tab?.id !== undefined) {
        try {
          await applyFontToTab(sender.tab.id);
        } catch (err) {
          logSafeError(
            'Could not apply profile to the sender tab',
            err,
            'debug'
          );
        }
      }

      return {
        success: true
      };
    }

    // ---------------------------------------------------------------
    // Profile mutation
    // ---------------------------------------------------------------

    if (message.type === 'PROFILE_ACTION') {
      try {
        const result = await withProfileLock(() =>
          handleProfileAction(
            message.action,
            message.payload || {}
          )
        );

        return {
          success: true,
          state: profileStatePayload(),
          ...result
        };
      } catch (err) {
        // Do not write profile names, descriptions, or other user-provided
        // values into diagnostic logs.
        logSafeError('Profile action failed', err);

        return {
          success: false,
          error: err.message
        };
      }
    }

    // ---------------------------------------------------------------
    // Read operations
    // ---------------------------------------------------------------

    if (message.type === 'GET_ACTIVE_PROFILE') {
      return {
        profile: activeProfile,
        settings,
        ...profileStatePayload()
      };
    }

    if (message.type === 'GET_FONT_FOR_HOST') {
      const font = getFontForHostname(message.hostname);

      return {
        font
      };
    }

    return {
      success: false,
      error: 'Unknown message type'
    };
  })()
    .then(sendResponse)
    .catch(err => {
      logSafeError('Message handler failed', err);

      sendResponse({
        success: false,
        error: err.message
      });
    });

  return true;
});

// ---------------------------------------------------------------------------
// Content-script configuration
// ---------------------------------------------------------------------------

async function sendConfigToFrame(
  tabId,
  frameId,
  fontCSS,
  fontFaceCSS
) {
  try {
    await chrome.tabs.sendMessage(
      tabId,
      {
        type: 'APPLY_FONT_CONFIG',
        fontCSS,
        fontFaceCSS,
        applyToIframes: settings.applyToIframes,
        revision: configRevision
      },
      {
        frameId
      }
    );
  } catch (err) {
    // The content script may not be ready yet. It will send SHADOW_READY.
    logSafeError(
      `Could not deliver configuration to tab ${tabId}, frame ${frameId}`,
      err,
      'debug'
    );
  }
}

// ---------------------------------------------------------------------------
// MAIN-world hook registration
// ---------------------------------------------------------------------------

let mainWorldHookRegistrationPromise = null;

async function registerMainWorldHook() {
  if (mainWorldHookRegistrationPromise) {
    return mainWorldHookRegistrationPromise;
  }

  mainWorldHookRegistrationPromise = (async () => {
    try {
      const hookId = 'font-changer-shadow-hook';

      const scripts = await chrome.scripting.getRegisteredContentScripts({
        ids: [hookId]
      });

      const existing = scripts.find(script => script.id === hookId);

      const definition = {
        id: hookId,
        matches: ['<all_urls>'],
        js: ['content-shadow-hook.js'],
        runAt: 'document_start',
        world: 'MAIN',
        allFrames: true,
        persistAcrossSessions: true
      };

      if (existing) {
        const propsToCompare = [
          'matches',
          'js',
          'runAt',
          'world',
          'allFrames',
          'persistAcrossSessions'
        ];

        const isSame = propsToCompare.every(prop => {
          const existingValue = existing[prop];
          const newValue = definition[prop];

          if (
            Array.isArray(existingValue) &&
            Array.isArray(newValue)
          ) {
            return (
              existingValue.length === newValue.length &&
              existingValue.every(
                (value, index) => value === newValue[index]
              )
            );
          }

          return existingValue === newValue;
        });

        if (!isSame) {
          try {
            await chrome.scripting.updateContentScripts([
              definition
            ]);

            console.log(
              '[Font Changer] MAIN-world hook updated.'
            );
          } catch (updateErr) {
            logSafeError(
              'Could not update MAIN-world hook; attempting re-registration',
              updateErr,
              'debug'
            );

            await chrome.scripting.unregisterContentScripts({
              ids: [hookId]
            });

            await chrome.scripting.registerContentScripts([
              definition
            ]);

            console.log(
              '[Font Changer] MAIN-world hook re-registered.'
            );
          }
        } else {
          console.debug(
            '[Font Changer] MAIN-world hook already registered.'
          );
        }
      } else {
        await chrome.scripting.registerContentScripts([
          definition
        ]);

        console.log(
          '[Font Changer] MAIN-world hook registered.'
        );
      }
    } catch (err) {
      logSafeError(
        'MAIN-world hook registration failed',
        err
      );
    } finally {
      mainWorldHookRegistrationPromise = null;
    }
  })();

  return mainWorldHookRegistrationPromise;
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

let initialization = (async () => {
  try {
    // 1. Load and sanitize authoritative durable registry.
    await loadRegistryFromLocal();

    // 2. Load profiles, settings and font library.
    const data = await chrome.storage.sync.get(null);

    const storedProfiles = mergeProfileChunks(data);

    profiles = migrateProfiles(storedProfiles);

    const activeProfileId = data[ACTIVE_PROFILE_KEY] || 'disabled';

    activeProfile =
      profiles[activeProfileId] ||
      profiles.disabled;

    settings = migrateSettings(data[SETTINGS_KEY]);

    fontLibrary = migrateFontLibrary(data[FONT_LIBRARY_KEY]);

    // 2b. Write migrated profile data back once.
    await persistMigratedProfiles(storedProfiles);

    // 3. Register MAIN-world attachShadow hook.
    await registerMainWorldHook();

    // 3b. Register webNavigation listener.
    registerWebNavigationListener();

    // 4. Load session cache.
    await loadRegistryFromSession();

    // 5. Reconcile incomplete transactions.
    await reconcileRegistry();

    // 6. Re-apply current profile after recovery.
    for (const tabId of tabsNeedingReapply) {
      try {
        await applyFontToTab(tabId);
      } catch (err) {
        logSafeError(
          'Recovery reapplication failed',
          err,
          'debug'
        );
      }
    }

    tabsNeedingReapply.clear();

    // 7. Re-apply confirmed entries that need updating.
    await reapplyConfirmedEntries();
  } catch (err) {
    logSafeError('Initialization failed', err);

    // Keep safe defaults. The service worker must remain available.
  }
})();

async function ensureInitialized() {
  await initialization;
}

// ---------------------------------------------------------------------------
// Re-apply confirmed entries
// ---------------------------------------------------------------------------

async function reapplyConfirmedEntries() {
  const tabs = await chrome.tabs.query({});

  for (const [key, entry] of injectedCSS.entries()) {
    if (entry.txState !== TX_STATE.CONFIRMED) {
      continue;
    }

    const { tabId, frameId } = entry;

    let currentHostname = null;

    if (frameId === 0) {
      const tab = tabs.find(item => item.id === tabId);

      if (tab?.url && isStyleableUrl(tab.url)) {
        try {
          currentHostname = new URL(tab.url).hostname;
        } catch {
          currentHostname = null;
        }
      }
    } else {
      try {
        const frame = await chrome.webNavigation.getFrame({
          tabId,
          frameId
        });

        if (frame?.url) {
          const frameUrl = new URL(frame.url);

          if (
            frameUrl.protocol === 'about:' ||
            frameUrl.protocol === 'blob:' ||
            frameUrl.protocol === 'data:'
          ) {
            if (
              frame.parentFrameId !== undefined &&
              frame.parentFrameId !== -1
            ) {
              const parentFrame = await chrome.webNavigation.getFrame({
                tabId,
                frameId: frame.parentFrameId
              });

              if (
                parentFrame?.url &&
                isStyleableUrl(parentFrame.url)
              ) {
                currentHostname = new URL(parentFrame.url).hostname;
              }
            } else {
              const tab = tabs.find(item => item.id === tabId);

              if (tab?.url && isStyleableUrl(tab.url)) {
                currentHostname = new URL(tab.url).hostname;
              }
            }
          } else if (isStyleableUrl(frame.url)) {
            currentHostname = frameUrl.hostname;
          }
        }
      } catch {
        // The frame might no longer exist.
      }
    }

    if (!currentHostname) {
      continue;
    }

    if (
      frameId === 0 ||
      entry.hostname === currentHostname
    ) {
      await reapplyProfileToFrame(
        tabId,
        frameId,
        currentHostname
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Storage refresh
// ---------------------------------------------------------------------------

async function loadData() {
  await withProfileLock(async () => {
    initialization = (async () => {
      try {
        const data = await chrome.storage.sync.get(null);

        profiles = migrateProfiles(
          mergeProfileChunks(data)
        );

        const activeProfileId =
          data[ACTIVE_PROFILE_KEY] || 'disabled';

        const newActiveProfile =
          profiles[activeProfileId] ||
          profiles.disabled;

        const newSettings = migrateSettings(
          data[SETTINGS_KEY]
        );

        const newFontLibrary = migrateFontLibrary(
          data[FONT_LIBRARY_KEY]
        );

        const iframeSettingChanged =
          settings.applyToIframes === true &&
          newSettings.applyToIframes === false;

        const profileChanged =
          fingerprintProfile(newActiveProfile) !==
          fingerprintProfile(activeProfile);

        const settingsChanged =
          newSettings.autoLoadFonts !== settings.autoLoadFonts ||
          iframeSettingChanged;

        if (profileChanged || settingsChanged) {
          configRevision++;
        }

        activeProfile = newActiveProfile;
        settings = newSettings;
        fontLibrary = newFontLibrary;

        if (iframeSettingChanged) {
          await cleanupAllIframeInjections();
        }
      } catch (err) {
        logSafeError('Data reload failed', err);
      }
    })();

    await initialization;
  });

  // Wait for in-flight injections from before the profile change.
  while (inFlightInjections > 0) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  const tabs = await chrome.tabs.query({});

  await Promise.all(
    tabs.map(tab => {
      if (
        !tab ||
        tab.id === undefined ||
        !isStyleableUrl(tab.url)
      ) {
        return undefined;
      }

      return applyFontToTab(tab.id).catch(err => {
        logSafeError(
          'Reapplication after storage change failed',
          err,
          'debug'
        );
      });
    })
  );
}

// ---------------------------------------------------------------------------
// Storage change listener
// ---------------------------------------------------------------------------

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'sync') return;

  const touched = Object.keys(changes || {});

  if (
    changes[STORAGE_KEY] ||
    changes[ACTIVE_PROFILE_KEY] ||
    changes[SETTINGS_KEY] ||
    changes[FONT_LIBRARY_KEY] ||
    touched.some(key => key.startsWith(STORAGE_CHUNK_PREFIX))
  ) {
    await loadData();
  }
});

// ---------------------------------------------------------------------------
// Install and update lifecycle
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async details => {
  if (details.reason === 'install') {
    await chrome.storage.sync.set({
      [ACTIVE_PROFILE_KEY]: 'default'
    });

    await registerMainWorldHook();
    await loadData();
  } else if (details.reason === 'update') {
    await registerMainWorldHook();
    await ensureInitialized();

    const tabs = await chrome.tabs.query({});

    for (const tab of tabs) {
      if (tab.id !== undefined && isStyleableUrl(tab.url)) {
        try {
          await applyFontToTab(tab.id);
        } catch (err) {
          logSafeError(
            'Update reconciliation failed',
            err,
            'debug'
          );
        }
      }
    }
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureInitialized();

  const tabs = await chrome.tabs.query({});

  for (const tab of tabs) {
    if (tab.id === undefined) continue;

    if (!isStyleableUrl(tab.url)) continue;

    try {
      await applyFontToTab(tab.id);
    } catch (err) {
      logSafeError(
        'Startup application failed',
        err,
        'debug'
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Font resolution
// ---------------------------------------------------------------------------

function getFontForHostname(hostname) {
  return resolveFontForHostname(
    activeProfile,
    hostname
  );
}

// ---------------------------------------------------------------------------
// Profile store
// ---------------------------------------------------------------------------

function fingerprintProfile(profile) {
  if (!profile) return 'none';

  return stableStringify({
    id: profile.id,
    defaultFont: profile.defaultFont,
    rules: (profile.rules || []).map(rule => ({
      hostname: rule.hostname,
      font: rule.font,
      action: rule.action,
      enabled: rule.enabled
    }))
  });
}

function customProfilesMap(source = profiles) {
  const custom = {};

  for (const [id, profile] of Object.entries(source || {})) {
    if (!isBuiltinProfile(id)) {
      custom[id] = profile;
    }
  }

  return custom;
}

async function profileStorageKeys() {
  let all = {};

  try {
    all = await chrome.storage.sync.get(null);
  } catch {
    all = {};
  }

  return Object.keys(all).filter(
    key =>
      key === STORAGE_KEY ||
      key.startsWith(STORAGE_CHUNK_PREFIX)
  );
}

async function persistProfileState(state = {}) {
  const nextProfiles = state.profiles || profiles;
  const nextActiveId = state.activeProfileId || activeProfile.id;
  const nextSettings = state.settings || settings;
  const nextFontLibrary = state.fontLibrary || fontLibrary;

  const custom = customProfilesMap(nextProfiles);
  const chunks = chunkProfileMap(custom);

  let currentTotal = 0;
  let replaced = 0;

  try {
    currentTotal = await chrome.storage.sync.getBytesInUse(null);

    const replacedKeys = await profileStorageKeys();

    if (replacedKeys.length) {
      replaced = await chrome.storage.sync.getBytesInUse(
        replacedKeys
      );
    }

    replaced += await chrome.storage.sync.getBytesInUse([
      ACTIVE_PROFILE_KEY,
      SETTINGS_KEY,
      FONT_LIBRARY_KEY
    ]);
  } catch {
    currentTotal = 0;
    replaced = 0;
  }

  const quota = checkStorageQuota(
    {
      chunks,
      settings: nextSettings,
      fontLibrary: nextFontLibrary,
      activeProfileId: nextActiveId
    },
    {
      currentTotalBytes: currentTotal,
      replacedBytes: replaced
    }
  );

  if (!quota.ok) {
    throw new Error(quota.reason);
  }

  const updates = {
    [ACTIVE_PROFILE_KEY]: nextActiveId,
    [SETTINGS_KEY]: nextSettings,
    [FONT_LIBRARY_KEY]: nextFontLibrary
  };

  for (const chunk of chunks) {
    updates[chunk.key] = chunk.value;
  }

  try {
    await chrome.storage.sync.set(updates);

    const stale = (await profileStorageKeys()).filter(
      key => !chunks.some(chunk => chunk.key === key)
    );

    if (stale.length) {
      await chrome.storage.sync.remove(stale);
    }
  } catch (err) {
    throw new Error(
      `Could not save the configuration: ${err.message}`
    );
  }

  profiles = nextProfiles;
  activeProfile = nextProfiles[nextActiveId] || nextProfiles.disabled;
  settings = nextSettings;
  fontLibrary = nextFontLibrary;

  configRevision++;
}

async function persistMigratedProfiles(stored) {
  try {
    const migrated = migratedCustomProfiles(stored);

    const before =
      stored &&
      typeof stored === 'object' &&
      !Array.isArray(stored)
        ? stored
        : {};

    if (
      stableStringify(migrated) ===
      stableStringify(before)
    ) {
      return;
    }

    const chunks = chunkProfileMap(migrated);
    const updates = {};

    for (const chunk of chunks) {
      updates[chunk.key] = chunk.value;
    }

    await chrome.storage.sync.set(updates);

    const stale = (await profileStorageKeys()).filter(
      key => !chunks.some(chunk => chunk.key === key)
    );

    if (stale.length) {
      await chrome.storage.sync.remove(stale);
    }
  } catch (err) {
    logSafeError(
      'Profile migration was not written back',
      err,
      'debug'
    );
  }
}

async function applyProfileToAllTabs() {
  let tabs = [];

  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return;
  }

  await Promise.all(
    tabs.map(tab => {
      if (
        !tab ||
        tab.id === undefined ||
        !isStyleableUrl(tab.url)
      ) {
        return undefined;
      }

      return applyFontToTab(tab.id).catch(err => {
        logSafeError(
          'Reapplication after profile change failed',
          err,
          'debug'
        );
      });
    })
  );
}

function profileStatePayload() {
  return {
    profiles,
    activeProfileId: activeProfile.id,
    settings,
    fontLibrary,
    templates: PROFILE_TEMPLATES.map(template => ({
      ...template
    })),
    builtinFonts: BUILTIN_FONT_FAMILIES.map(font => ({
      ...font
    }))
  };
}

function requireProfile(profileId, { allowBuiltin = true } = {}) {
  const profile = profiles[profileId];

  if (!profile) {
    throw new Error(`Unknown profile: ${profileId}`);
  }

  if (!allowBuiltin && isBuiltinProfile(profile)) {
    throw new Error(
      'Built-in profiles are protected and cannot be modified.'
    );
  }

  return profile;
}

function buildRuleFromInput(input, existing = null) {
  const hostname = normalizeHostnamePattern(
    input && typeof input.hostname === 'string'
      ? input.hostname
      : existing
        ? existing.hostname
        : ''
  );

  const action =
    input && input.action !== undefined
      ? input.action
      : existing
        ? existing.action
        : RULE_ACTION_FONT;

  if (
    action !== RULE_ACTION_FONT &&
    action !== RULE_ACTION_DISABLE
  ) {
    throw new Error('Unknown rule action');
  }

  const font =
    action === RULE_ACTION_DISABLE
      ? ''
      : input && typeof input.font === 'string'
        ? input.font
        : existing
          ? existing.font
          : '';

  validateFontFamily(font, 'Rule font');

  const now = Date.now();

  const rule = {
    id: existing
      ? existing.id
      : defaultIdFactory('rule'),

    hostname,
    font,
    action,

    enabled:
      input && input.enabled !== undefined
        ? !!input.enabled
        : existing
          ? existing.enabled
          : true,

    description:
      input && typeof input.description === 'string'
        ? input.description
        : existing
          ? existing.description || ''
          : '',

    createdAt: existing
      ? existing.createdAt || now
      : now,

    updatedAt: now
  };

  validateRule(rule);

  return rule;
}

// ---------------------------------------------------------------------------
// Profile actions
// ---------------------------------------------------------------------------

async function handleProfileAction(action, payload = {}) {
  await ensureInitialized();

  switch (action) {
    case 'state': {
      return {};
    }

    case 'create': {
      const name =
        typeof payload.name === 'string'
          ? payload.name.trim()
          : '';

      if (!name) {
        throw new Error('A profile name is required.');
      }

      if (name.length > 50) {
        throw new Error(
          'Profile name too long (max 50 characters)'
        );
      }

      const clash = findProfileByName(profiles, name);

      if (clash) {
        throw new Error(
          `A profile called "${name}" already exists.`
        );
      }

      const defaultFont =
        typeof payload.defaultFont === 'string'
          ? payload.defaultFont
          : '';

      validateFontFamily(defaultFont, 'Default font');

      const profile = createProfile({
        name,
        description: payload.description,
        defaultFont,
        icon: payload.icon,
        color: payload.color,
        favorite: payload.favorite,
        template: payload.template,
        rules: payload.rules
      });

      const next = {
        ...profiles,
        [profile.id]: profile
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile
      };
    }

    case 'update': {
      const existing = requireProfile(
        payload.id,
        {
          allowBuiltin: false
        }
      );

      const patch =
        payload.patch &&
        typeof payload.patch === 'object'
          ? payload.patch
          : {};

      if (patch.name !== undefined) {
        const name = String(patch.name).trim();

        if (!name) {
          throw new Error('A profile name is required.');
        }

        if (name.length > 50) {
          throw new Error(
            'Profile name too long (max 50 characters)'
          );
        }

        const clash = findProfileByName(
          profiles,
          name,
          existing.id
        );

        if (clash) {
          throw new Error(
            `A profile called "${name}" already exists.`
          );
        }
      }

      if (patch.defaultFont !== undefined) {
        validateFontFamily(
          String(patch.defaultFont),
          'Default font'
        );
      }

      let rules = existing.rules;

      if (patch.rules !== undefined) {
        if (!Array.isArray(patch.rules)) {
          throw new Error('Rules must be an array');
        }

        rules = patch.rules.map(rule =>
          buildRuleFromInput(
            rule,
            rule && rule.id ? rule : null
          )
        );

        const seen = new Set();

        for (const rule of rules) {
          if (seen.has(rule.id)) {
            throw new Error(
              `Duplicate rule id: ${rule.id}`
            );
          }

          seen.add(rule.id);
        }
      }

      const updated = {
        ...existing,

        name:
          patch.name !== undefined
            ? String(patch.name).trim()
            : existing.name,

        description:
          patch.description !== undefined
            ? String(patch.description)
            : existing.description || '',

        defaultFont:
          patch.defaultFont !== undefined
            ? String(patch.defaultFont)
            : existing.defaultFont,

        icon:
          patch.icon !== undefined
            ? String(patch.icon)
            : existing.icon,

        color:
          patch.color !== undefined
            ? String(patch.color)
            : existing.color,

        favorite:
          patch.favorite !== undefined
            ? !!patch.favorite
            : existing.favorite,

        rules,
        updatedAt: Date.now()
      };

      validateProfile(updated);

      const next = {
        ...profiles,
        [existing.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile: updated
      };
    }

    case 'duplicate': {
      const existing = requireProfile(payload.id);

      const name = payload.name
        ? String(payload.name).trim()
        : uniqueProfileName(
            profiles,
            `${existing.name} (copy)`
          );

      const copy = duplicateProfile(
        existing,
        Date.now(),
        defaultIdFactory,
        name
      );

      if (findProfileByName(profiles, copy.name)) {
        throw new Error(
          `A profile called "${copy.name}" already exists.`
        );
      }

      const next = {
        ...profiles,
        [copy.id]: copy
      };

      await persistProfileState({
        profiles: next
      });

      return {
        profile: copy
      };
    }

    case 'reset': {
      const existing = requireProfile(
        payload.id,
        {
          allowBuiltin: false
        }
      );

      const reset = resetProfile(
        existing,
        Date.now(),
        defaultIdFactory
      );

      const next = {
        ...profiles,
        [existing.id]: reset
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile: reset
      };
    }

    case 'delete': {
      const existing = requireProfile(
        payload.id,
        {
          allowBuiltin: false
        }
      );

      let nextActiveId = activeProfile.id;

      if (activeProfile.id === existing.id) {
        const replacement = payload.replacementId;

        if (!replacement || !profiles[replacement]) {
          throw new Error(
            'Choose another profile to activate before deleting this one.'
          );
        }

        nextActiveId = replacement;
      }

      const next = {
        ...profiles
      };

      delete next[existing.id];

      await persistProfileState({
        profiles: next,
        activeProfileId: nextActiveId
      });

      await applyProfileToAllTabs();

      return {};
    }

    case 'activate': {
      const target = requireProfile(payload.id);

      await persistProfileState({
        activeProfileId: target.id
      });

      await applyProfileToAllTabs();

      return {};
    }

    case 'favorite': {
      const existing = requireProfile(
        payload.id,
        {
          allowBuiltin: false
        }
      );

      const updated = {
        ...existing,
        favorite: !!payload.favorite,
        updatedAt: Date.now()
      };

      const next = {
        ...profiles,
        [existing.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      return {
        profile: updated
      };
    }

    case 'settings:update': {
      const patch =
        payload.settings &&
        typeof payload.settings === 'object'
          ? payload.settings
          : {};

      const next = {
        autoLoadFonts:
          patch.autoLoadFonts !== undefined
            ? !!patch.autoLoadFonts
            : settings.autoLoadFonts,

        applyToIframes:
          patch.applyToIframes !== undefined
            ? !!patch.applyToIframes
            : settings.applyToIframes
      };

      validateSettings(next);

      await persistProfileState({
        settings: next
      });

      await applyProfileToAllTabs();

      return {
        settings: next
      };
    }

    case 'rule:add': {
      const profile = requireProfile(
        payload.profileId,
        {
          allowBuiltin: false
        }
      );

      const rule = buildRuleFromInput(payload.rule);

      const updated = {
        ...profile,
        rules: [...profile.rules, rule],
        updatedAt: Date.now()
      };

      validateProfile(updated);

      const next = {
        ...profiles,
        [profile.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile: updated,
        rule
      };
    }

    case 'rule:update': {
      const profile = requireProfile(
        payload.profileId,
        {
          allowBuiltin: false
        }
      );

      const existing = profile.rules.find(
        rule => rule.id === payload.ruleId
      );

      if (!existing) {
        throw new Error('Unknown rule');
      }

      const rule = buildRuleFromInput(
        payload.patch || {},
        existing
      );

      const rules = profile.rules.map(item =>
        item.id === existing.id ? rule : item
      );

      const updated = {
        ...profile,
        rules,
        updatedAt: Date.now()
      };

      validateProfile(updated);

      const next = {
        ...profiles,
        [profile.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile: updated,
        rule
      };
    }

    case 'rule:delete': {
      const profile = requireProfile(
        payload.profileId,
        {
          allowBuiltin: false
        }
      );

      const rules = profile.rules.filter(
        rule => rule.id !== payload.ruleId
      );

      if (rules.length === profile.rules.length) {
        throw new Error('Unknown rule');
      }

      const updated = {
        ...profile,
        rules,
        updatedAt: Date.now()
      };

      const next = {
        ...profiles,
        [profile.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile: updated
      };
    }

    case 'rule:duplicate': {
      const profile = requireProfile(
        payload.profileId,
        {
          allowBuiltin: false
        }
      );

      const existing = profile.rules.find(
        rule => rule.id === payload.ruleId
      );

      if (!existing) {
        throw new Error('Unknown rule');
      }

      const copy = {
        ...existing,
        id: defaultIdFactory('rule'),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      const index = profile.rules.findIndex(
        rule => rule.id === existing.id
      );

      const rules = [...profile.rules];

      rules.splice(index + 1, 0, copy);

      const updated = {
        ...profile,
        rules,
        updatedAt: Date.now()
      };

      const next = {
        ...profiles,
        [profile.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      return {
        profile: updated,
        rule: copy
      };
    }

    case 'rule:enable': {
      const profile = requireProfile(
        payload.profileId,
        {
          allowBuiltin: false
        }
      );

      const existing = profile.rules.find(
        rule => rule.id === payload.ruleId
      );

      if (!existing) {
        throw new Error('Unknown rule');
      }

      const rules = profile.rules.map(rule =>
        rule.id === existing.id
          ? {
              ...rule,
              enabled: !!payload.enabled,
              updatedAt: Date.now()
            }
          : rule
      );

      const updated = {
        ...profile,
        rules,
        updatedAt: Date.now()
      };

      const next = {
        ...profiles,
        [profile.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile: updated
      };
    }

    case 'rule:reorder': {
      const profile = requireProfile(
        payload.profileId,
        {
          allowBuiltin: false
        }
      );

      const order = Array.isArray(payload.order)
        ? payload.order
        : [];

      const byId = new Map(
        profile.rules.map(rule => [rule.id, rule])
      );

      const rules = [];

      for (const id of order) {
        if (byId.has(id)) {
          rules.push(byId.get(id));
          byId.delete(id);
        }
      }

      for (const rule of profile.rules) {
        if (byId.has(rule.id)) {
          rules.push(rule);
        }
      }

      const updated = {
        ...profile,
        rules,
        updatedAt: Date.now()
      };

      const next = {
        ...profiles,
        [profile.id]: updated
      };

      await persistProfileState({
        profiles: next
      });

      await applyProfileToAllTabs();

      return {
        profile: updated
      };
    }

    case 'rule:test': {
      const profile = requireProfile(payload.profileId);

      const hostname =
        typeof payload.hostname === 'string'
          ? payload.hostname.trim().toLowerCase()
          : '';

      if (!hostname) {
        return {
          resolution: null,
          normalized: '',
          reason: 'Enter a hostname to test.'
        };
      }

      let normalized = hostname;

      try {
        normalized = normalizeHostnamePattern(hostname);
      } catch {
        // Keep the raw value so the tester can report on it.
      }

      const resolution = resolveRuleForHostname(
        profile,
        normalized
      );

      const defaultFont = profile.defaultFont || null;

      return {
        normalized,
        resolution,
        defaultFont,
        finalFont: resolution.matched
          ? resolution.font
          : defaultFont,
        usesDefault: !resolution.matched,
        disabled:
          resolution.matched &&
          resolution.action === RULE_ACTION_DISABLE
      };
    }

    case 'font:add': {
      const name =
        typeof payload.name === 'string'
          ? payload.name.trim()
          : '';

      if (!name) {
        throw new Error('A font name is required.');
      }

      validateFontFamily(name, 'Font name');

      const exists = fontLibrary.some(
        entry => entry.name.toLowerCase() === name.toLowerCase()
      );

      if (exists) {
        throw new Error(
          `"${name}" is already in the font library.`
        );
      }

      const entry = {
        id: defaultIdFactory('font'),
        name,
        addedAt: Date.now()
      };

      await persistProfileState({
        fontLibrary: [...fontLibrary, entry]
      });

      return {
        entry
      };
    }

    case 'font:rename': {
      const entry = fontLibrary.find(
        item => item.id === payload.id
      );

      if (!entry) {
        throw new Error('Unknown font library entry');
      }

      const name =
        typeof payload.name === 'string'
          ? payload.name.trim()
          : '';

      if (!name) {
        throw new Error('A font name is required.');
      }

      validateFontFamily(name, 'Font name');

      const clash = fontLibrary.some(
        item =>
          item.id !== entry.id &&
          item.name.toLowerCase() === name.toLowerCase()
      );

      if (clash) {
        throw new Error(
          `"${name}" is already in the font library.`
        );
      }

      const updated = fontLibrary.map(item =>
        item.id === entry.id
          ? {
              ...item,
              name
            }
          : item
      );

      await persistProfileState({
        fontLibrary: updated
      });

      return {};
    }

    case 'font:delete': {
      const exists = fontLibrary.some(
        item => item.id === payload.id
      );

      if (!exists) {
        throw new Error('Unknown font library entry');
      }

      await persistProfileState({
        fontLibrary: fontLibrary.filter(
          item => item.id !== payload.id
        )
      });

      return {};
    }

    case 'export': {
      const ids = Array.isArray(payload.ids)
        ? payload.ids
        : null;

      const includeBackup = !!payload.includeBackup;

      const exportPayload = buildExportPayload(
        {
          profiles,
          activeProfileId: activeProfile.id,
          settings,
          fontLibrary
        },
        {
          profileIds: ids,
          includeBackup
        }
      );

      return {
        payload: exportPayload
      };
    }

    case 'import:preview': {
      const parsed = parseImportPayload(payload.payload);

      const conflicts = findImportConflicts(
        profiles,
        parsed.profiles
      );

      return {
        profiles: parsed.profiles,
        settings: parsed.settings,
        fontLibrary: parsed.fontLibrary,
        activeProfileId: parsed.activeProfileId,
        isBackup: parsed.isBackup,
        conflicts
      };
    }

    case 'import:apply': {
      const parsed = parseImportPayload(payload.payload);

      const resolutions =
        payload.resolutions &&
        typeof payload.resolutions === 'object'
          ? payload.resolutions
          : {};

      const {
        profiles: merged,
        report
      } = applyImport(
        profiles,
        parsed.profiles,
        resolutions,
        Date.now(),
        defaultIdFactory
      );

      let nextActiveId = activeProfile.id;

      if (
        parsed.activeProfileId &&
        merged[parsed.activeProfileId]
      ) {
        nextActiveId = parsed.activeProfileId;
      }

      let nextSettings = settings;

      if (parsed.settings) {
        nextSettings = parsed.settings;
      }

      let nextFontLibrary = fontLibrary;

      if (parsed.fontLibrary) {
        const mergedLibrary = [...fontLibrary];

        for (const entry of parsed.fontLibrary) {
          if (
            !mergedLibrary.some(
              item =>
                item.name.toLowerCase() ===
                entry.name.toLowerCase()
            )
          ) {
            mergedLibrary.push(entry);
          }
        }

        nextFontLibrary = mergedLibrary;
      }

      await persistProfileState({
        profiles: merged,
        activeProfileId: nextActiveId,
        settings: nextSettings,
        fontLibrary: nextFontLibrary
      });

      await applyProfileToAllTabs();

      return {
        report
      };
    }

    default:
      throw new Error(`Unknown profile action: ${action}`);
  }
}
