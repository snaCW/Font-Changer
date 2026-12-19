/**
 * Font Changer — Profile Core
 *
 * Pure, DOM-free, Chrome-API-free production logic for the profile system.
 *
 * This module is the single source of truth for
 *   * the profile / rule schema and its validation,
 *   * the migration of legacy (v1/v2) stored data,
 *   * website-rule matching and precedence,
 *   * CSS generation,
 *   * import / export payload construction, validation and conflict handling,
 *   * starter templates and the built-in font library.
 *
 * It is imported by
 *   * background.js  (the service worker — owns all mutations),
 *   * options.js    (the profile manager),
 *   * popup.js      (quick switching),
 *   * test-registry.mjs (Node regression tests execute these very functions).
 *
 * Nothing in here may touch `chrome.*`, `document.*` or `window.*`: keeping the
 * module free of side effects is what makes it directly unit-testable.
 */

// ---------------------------------------------------------------------------
// Storage keys and schema versions
// ---------------------------------------------------------------------------

export const STORAGE_KEY = 'fontChangerProfiles';
export const ACTIVE_PROFILE_KEY = 'fontChangerActiveProfile';
export const SETTINGS_KEY = 'fontChangerSettings';
export const FONT_LIBRARY_KEY = 'fontChangerFontLibrary';

/**
 * Prefix of the chunked profile storage items.
 *
 * `chrome.storage.sync` limits *every item* to 8 KB. A single
 * `fontChangerProfiles` item therefore runs out after roughly sixteen
 * profiles — far too few for a profile manager. The custom profiles are
 * split across `fontChangerProfiles:0`, `fontChangerProfiles:1`, … instead,
 * and the legacy single item is still read so that existing installations
 * keep their data.
 */
export const STORAGE_CHUNK_PREFIX = 'fontChangerProfiles:';

/**
 * The largest a single chunked storage item is allowed to become.
 *
 * Chrome's limit is 8 KB per item; the budget below leaves room for the key
 * name and for the JSON encoding overhead.
 */
export const MAX_PROFILE_CHUNK_BYTES = 7000;

/** Version of the on-disk profile/rule schema. */
export const PROFILE_SCHEMA_VERSION = 3;

/** Version of the export payload format written by this release. */
export const EXPORT_FORMAT_VERSION = 3;

/** Export payload kinds. */
export const EXPORT_KIND_PROFILES = 'profiles';
export const EXPORT_KIND_BACKUP = 'backup';

export const PROFILE_FORMAT_ID = 'font-changer-profiles';

/** IDs of the protected built-in profiles. */
export const BUILTIN_PROFILE_IDS = Object.freeze(['disabled', 'default']);

/** Maximum length of a profile name. */
export const MAX_PROFILE_NAME_LENGTH = 50;
/** Maximum length of a profile description. */
export const MAX_DESCRIPTION_LENGTH = 200;
/** Maximum length of a rule description. */
export const MAX_RULE_DESCRIPTION_LENGTH = 120;
/** Maximum length of a font family value. */
export const MAX_FONT_FAMILY_LENGTH = 200;
/** Maximum length of a hostname pattern. */
export const MAX_HOSTNAME_LENGTH = 253;

/** chrome.storage.sync limits (Chrome's documented defaults). */
export const SYNC_QUOTA_BYTES = 102400;
export const SYNC_QUOTA_BYTES_PER_ITEM = 8192;

/**
 * Property names that must never be copied out of untrusted data: they would
 * let an imported payload reach `Object.prototype`.
 */
export const FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

// ---------------------------------------------------------------------------
// Built-in profiles
// ---------------------------------------------------------------------------

/**
 * The two protected built-in profiles.
 *
 * A fresh object is returned on every call so that no caller can mutate the
 * shared definition.
 */
export function createBuiltinProfiles() {
  return {
    disabled: {
      id: 'disabled',
      name: 'Disabled',
      description: 'Turns the extension off for every site.',
      defaultFont: '',
      rules: [],
      icon: '🚫',
      color: '#868e96',
      favorite: false,
      builtin: true,
      createdAt: 0,
      updatedAt: 0,
      template: null,
      schemaVersion: PROFILE_SCHEMA_VERSION,
    },
    default: {
      id: 'default',
      name: 'Default (Vazirmatn)',
      description: 'Applies the Vazirmatn web font to every site.',
      defaultFont: 'vazirmatn',
      rules: [],
      icon: '🔤',
      color: '#3b82f6',
      favorite: true,
      builtin: true,
      createdAt: 0,
      updatedAt: 0,
      template: null,
      schemaVersion: PROFILE_SCHEMA_VERSION,
    },
  };
}

/** Default global settings. */
export const DEFAULT_SETTINGS = Object.freeze({
  autoLoadFonts: true,
  applyToIframes: false,
});

// ---------------------------------------------------------------------------
// Font library
// ---------------------------------------------------------------------------

/**
 * Fonts the extension knows about.
 *
 * `source: 'remote'` fonts are served by the extension's own `@font-face`
 * rules (they are downloaded from the jsDelivr CDN and work even when the
 * font is not installed locally). `source: 'local'` fonts are ordinary system
 * fonts: they only work if the *user's* operating system provides them, which
 * the extension cannot verify.
 */
export const BUILTIN_FONT_FAMILIES = Object.freeze([
  { name: 'vazirmatn', source: 'remote', label: 'Vazirmatn (web font)' },
  { name: 'Inter', source: 'remote', label: 'Inter (web font)' },
  { name: 'JetBrains Mono', source: 'remote', label: 'JetBrains Mono (web font)' },
  { name: 'Fira Code', source: 'remote', label: 'Fira Code (web font)' },
  { name: 'system-ui', source: 'local', label: 'System UI' },
  { name: 'Georgia', source: 'local', label: 'Georgia' },
  { name: 'Times New Roman', source: 'local', label: 'Times New Roman' },
  { name: 'Arial', source: 'local', label: 'Arial' },
  { name: 'Helvetica', source: 'local', label: 'Helvetica' },
  { name: 'Courier New', source: 'local', label: 'Courier New' },
  { name: 'monospace', source: 'local', label: 'Monospace' },
  { name: 'sans-serif', source: 'local', label: 'Sans serif' },
  { name: 'serif', source: 'local', label: 'Serif' },
  { name: 'monospace', source: 'local', label: 'Monospace' },
]);

// ---------------------------------------------------------------------------
// Starter templates
// ---------------------------------------------------------------------------

/**
 * Starter templates for new custom profiles.
 *
 * Templates are *not* profiles: creating a profile from a template produces an
 * independent, fully editable custom profile. Nothing here is written to
 * storage automatically — profiles are only created when the user asks for it.
 */
export const PROFILE_TEMPLATES = Object.freeze([
  {
    id: 'general',
    name: 'General / Balanced',
    description: 'A comfortable reading font for everyday browsing.',
    icon: '🌐',
    color: '#3b82f6',
    defaultFont: 'vazirmatn',
    rules: [],
  },
  {
    id: 'reading',
    name: 'Reading',
    description: 'Long-form friendly serif for articles and documentation.',
    icon: '📖',
    color: '#8b5cf6',
    defaultFont: 'Georgia',
    rules: [],
  },
  {
    id: 'coding',
    name: 'Coding',
    description: 'Monospace everywhere, so code and terminal output line up.',
    icon: '💻',
    color: '#10b981',
    defaultFont: 'JetBrains Mono',
    rules: [],
  },
  {
    id: 'persian-rtl',
    name: 'Persian / RTL',
    description: 'Persian web font with right-to-left friendly defaults.',
    icon: '🕌',
    color: '#f59e0b',
    defaultFont: 'vazirmatn',
    rules: [],
  },
  {
    id: 'minimal',
    name: 'Minimal / Lightweight',
    description: 'Uses the operating system font — nothing is downloaded.',
    icon: '🍃',
    color: '#64748b',
    defaultFont: 'system-ui',
    rules: [],
  },
]);

/** Characters that may never appear in a CSS string: C0 controls and DEL. */
const CONTROL_CHARS_RE = new RegExp('[\\u0000-\\u001F\\u007F]');

// ---------------------------------------------------------------------------
// CSS generation
// ---------------------------------------------------------------------------

/**
 * Escape a value for a CSS quoted-string context.
 *
 * Throws for non-strings and for control characters, which cannot appear in a
 * CSS string at all.
 */
export function escapeCssString(value) {
  if (typeof value !== 'string') {
    throw new TypeError('Font family must be a string');
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error('Font family contains invalid control characters');
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Validate a font family value.
 *
 * The value is a CSS `font-family` value as typed by the user. It is stored
 * verbatim and later serialised by :func:`escapeCssString` into a quoted CSS
 * string, so the only characters that must be rejected here are control
 * characters (which are illegal in CSS strings) and absurdly long values.
 */
export function validateFontFamily(value, label = 'Font family') {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error(`${label} contains invalid control characters`);
  }
  if (value.length > MAX_FONT_FAMILY_LENGTH) {
    throw new Error(`${label} is too long (max ${MAX_FONT_FAMILY_LENGTH} characters)`);
  }
  return true;
}

/** True when the font family value is safe to store. */
export function isValidFontFamily(value) {
  try {
    validateFontFamily(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate the font-face CSS.
 *
 * These are the only remotely loaded fonts. They are served from the jsDelivr
 * CDN that is already declared in the manifest's host permissions.
 */
export function generateFontFaceCSS() {
  return `
    @font-face {
      font-family: 'vazirmatn';
      src: url('https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/fonts/webfonts/Vazirmatn-Regular.woff2') format('woff2');
      font-weight: 400;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'vazirmatn';
      src: url('https://cdn.jsdelivr.net/gh/rastikerdar/vazirmatn@v33.003/fonts/webfonts/Vazirmatn-Bold.woff2') format('woff2');
      font-weight: 700;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'Inter';
      src: url('https://cdn.jsdelivr.net/gh/rsms/inter@4.0.0/font-files/InterVariable.woff2') format('woff2');
      font-weight: 100 900;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'JetBrains Mono';
      src: url('https://cdn.jsdelivr.net/gh/JetBrains/JetBrainsMono@2.242/fonts/ttf/JetBrainsMono-Regular.woff2') format('woff2');
      font-weight: 400;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'Fira Code';
      src: url('https://cdn.jsdelivr.net/gh/tonsky/FiraCode@6.2/fonts/ttf/FiraCode-Regular.woff2') format('woff2');
      font-weight: 400;
      font-style: normal;
      font-display: swap;
    }
  `;
}

/**
 * Generate the font override CSS with safe serialisation.
 *
 * The family value is placed in a quoted CSS string, so it is escaped first.
 */
export function generateFontCSS(fontFamily) {
  if (!fontFamily) return '';
  const safe = escapeCssString(fontFamily);
  return `html, body, * { font-family: "${safe}" !important; }`;
}

// ---------------------------------------------------------------------------
// Hostname handling
// ---------------------------------------------------------------------------

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)*$/;

/**
 * Normalise a hostname pattern.
 *
 * Accepts what a user is likely to paste — a full URL, a URL with a path, a
 * trailing dot, mixed case, a leading `*.` wildcard — and returns the
 * canonical stored form: lower case, without scheme, path, port or trailing
 * dot, keeping the `*.` prefix.
 *
 * @throws when the value cannot be a hostname.
 */
export function normalizeHostnamePattern(input, label = 'Hostname') {
  if (typeof input !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  let value = input.trim().toLowerCase();
  if (!value) {
    throw new Error(`${label} must not be empty`);
  }
  if (value.length > MAX_HOSTNAME_LENGTH) {
    throw new Error(`${label} is too long (max ${MAX_HOSTNAME_LENGTH} characters)`);
  }
  // Strip a scheme such as "https://".
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  // Strip path, query and fragment.
  value = value.split(/[/?#]/)[0];
  // Strip user info.
  value = value.split('@').pop();
  // Strip a port.
  value = value.replace(/:\d+$/, '');
  // Strip trailing dots.
  value = value.replace(/\.+$/, '');

  const wildcard = value.startsWith('*.');
  const bare = wildcard ? value.slice(2) : value;

  if (!bare) {
    throw new Error(`${label} must not be empty`);
  }
  if (!HOSTNAME_RE.test(bare)) {
    throw new Error(`"${input}" is not a valid hostname`);
  }
  return wildcard ? `*.${bare}` : bare;
}

/** Normalise a plain hostname (no wildcard allowed). */
export function normalizeHostname(input, label = 'Hostname') {
  const value = normalizeHostnamePattern(input, label);
  if (value.startsWith('*.')) {
    throw new Error(`${label} must not be a wildcard pattern`);
  }
  return value;
}

/**
 * Test whether a hostname matches a pattern.
 *
 * The matching semantics are the ones the extension has always used:
 *   * an exact pattern matches that hostname only;
 *   * `*.example.com` matches `example.com` **and** every subdomain of it;
 *   * a bare `example.com` matches `example.com` **and** every subdomain of it.
 */
export function matchHostname(hostname, pattern) {
  if (!pattern || !hostname) return false;
  if (typeof hostname !== 'string' || typeof pattern !== 'string') return false;

  // Exact match
  if (pattern === hostname) return true;

  // Wildcard match (e.g., *.example.com)
  if (pattern.startsWith('*.')) {
    const domain = pattern.slice(2);
    return hostname === domain || hostname.endsWith('.' + domain);
  }

  // Subdomain match (e.g., example.com matches sub.example.com)
  if (hostname === pattern || hostname.endsWith('.' + pattern)) {
    return true;
  }

  return false;
}

/**
 * Specificity of a rule relative to the hostname it matched.
 *
 * Higher is more specific. This is what makes the resolution deterministic:
 * a broad wildcard can never shadow a more specific exact-domain rule.
 */
export function ruleSpecificity(rule, hostname) {
  const pattern = (rule && rule.hostname) || '';
  if (pattern === hostname) return 3; // exact host
  if (pattern.startsWith('*.')) return 2; // wildcard
  return 1; // parent / apex domain
}

// ---------------------------------------------------------------------------
// Rule validation & migration
// ---------------------------------------------------------------------------

/** Rule actions. */
export const RULE_ACTION_FONT = 'font';
export const RULE_ACTION_DISABLE = 'disable';

/** Properties a rule may contain. Anything else is rejected. */
const ALLOWED_RULE_KEYS = new Set([
  'id',
  'hostname',
  'font',
  'action',
  'enabled',
  'description',
  'createdAt',
  'updatedAt',
]);

/** Properties a profile may contain. Anything else is rejected. */
const ALLOWED_PROFILE_KEYS = new Set([
  'id',
  'name',
  'description',
  'defaultFont',
  'rules',
  'icon',
  'color',
  'favorite',
  'builtin',
  'createdAt',
  'updatedAt',
  'template',
  'schemaVersion',
]);

/** Throw when the object carries a property name that could poison a prototype. */
export function assertNoForbiddenKeys(value, label) {
  if (!value || typeof value !== 'object') return;
  for (const key of FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      throw new Error(`${label} contains forbidden property: ${key}`);
    }
  }
  for (const nested of Object.values(value)) {
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      assertNoForbiddenKeys(nested, label);
    }
  }
}

/**
 * Validate a rule object (already migrated to the current shape).
 *
 * `allowLegacy` relaxes the three fields a pre-2.0 rule never had: its `id`,
 * its `action` and its `font`. The migrator fills them in, so an old export
 * stays importable while every modern rule is still checked strictly.
 */
export function validateRule(rule, options = {}) {
  const { allowLegacy = false } = options;
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new Error('Rule must be an object');
  }
  assertNoForbiddenKeys(rule, 'Rule');
  for (const key of Object.keys(rule)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      throw new Error(`Rule contains unsupported property: ${key}`);
    }
  }

  if (rule.id === undefined) {
    if (!allowLegacy) {
      throw new Error('Rule must have a non-empty string id');
    }
  } else if (typeof rule.id !== 'string' || !rule.id) {
    throw new Error('Rule must have a non-empty string id');
  }
  if (typeof rule.hostname !== 'string' || !rule.hostname.trim()) {
    throw new Error('Rule hostname must be a non-empty string');
  }
  if (rule.hostname.length > MAX_HOSTNAME_LENGTH) {
    throw new Error('Rule hostname is too long');
  }
  if (rule.font !== undefined && typeof rule.font !== 'string') {
    throw new Error('Rule font must be a string');
  }
  if (rule.font === undefined && !allowLegacy) {
    throw new Error('Rule font must be a string');
  }
  const font = typeof rule.font === 'string' ? rule.font : '';
  validateFontFamily(font, 'Rule font');

  const action = rule.action === undefined
    ? (allowLegacy ? (font.trim() ? RULE_ACTION_FONT : RULE_ACTION_DISABLE) : RULE_ACTION_FONT)
    : rule.action;
  if (action !== RULE_ACTION_FONT && action !== RULE_ACTION_DISABLE) {
    throw new Error(`Rule action must be "${RULE_ACTION_FONT}" or "${RULE_ACTION_DISABLE}"`);
  }
  if (action === RULE_ACTION_DISABLE && font !== '') {
    throw new Error('A disable action must not carry a font');
  }
  if (action === RULE_ACTION_FONT && !font.trim()) {
    throw new Error('A font action must carry a font family');
  }

  if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
    throw new Error('Rule enabled must be a boolean');
  }
  if (rule.description !== undefined && typeof rule.description !== 'string') {
    throw new Error('Rule description must be a string');
  }
  if (typeof rule.description === 'string' && rule.description.length > MAX_RULE_DESCRIPTION_LENGTH) {
    throw new Error(`Rule description is too long (max ${MAX_RULE_DESCRIPTION_LENGTH} characters)`);
  }
  if (rule.createdAt !== undefined && typeof rule.createdAt !== 'number') {
    throw new Error('Rule createdAt must be a number');
  }
  if (rule.updatedAt !== undefined && typeof rule.updatedAt !== 'number') {
    throw new Error('Rule updatedAt must be a number');
  }
  return true;
}

/**
 * Bring a stored rule up to the current schema.
 *
 * Legacy rules were `{ hostname, font }`. They are migrated to the full shape:
 * a stable id, `action: 'font'` (or `'disable'` when the legacy font was the
 * empty string, which used to mean "no font"), `enabled: true` and
 * timestamps.
 */
export function migrateRule(rule, now = Date.now(), idFactory = defaultIdFactory) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new Error('Rule must be an object');
  }
  assertNoForbiddenKeys(rule, 'Rule');
  if (typeof rule.hostname !== 'string' || !rule.hostname.trim()) {
    throw new Error('Rule hostname must be a non-empty string');
  }

  const legacyFont = typeof rule.font === 'string' ? rule.font : '';
  const action = rule.action === RULE_ACTION_DISABLE
    ? RULE_ACTION_DISABLE
    : legacyFont.trim()
      ? RULE_ACTION_FONT
      : RULE_ACTION_DISABLE;

  return {
    id: typeof rule.id === 'string' && rule.id ? rule.id : idFactory('rule'),
    hostname: rule.hostname,
    font: action === RULE_ACTION_DISABLE ? '' : legacyFont,
    action,
    enabled: rule.enabled === undefined ? true : !!rule.enabled,
    description: typeof rule.description === 'string' ? rule.description : '',
    createdAt: typeof rule.createdAt === 'number' ? rule.createdAt : now,
    updatedAt: typeof rule.updatedAt === 'number' ? rule.updatedAt : now,
  };
}

/**
 * Bring a stored profile up to the current schema.
 *
 * The legacy shape was `{ id, name, defaultFont, rules, builtin }`. Every new
 * field is optional and defaults sensibly, so an old profile keeps working.
 */
export function migrateProfile(profile, id, now = Date.now(), idFactory = defaultIdFactory) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('Profile must be an object');
  }
  assertNoForbiddenKeys(profile, 'Profile');

  const profileId = typeof profile.id === 'string' && profile.id ? profile.id : id;
  if (typeof profileId !== 'string' || !profileId) {
    throw new Error('Profile must have a non-empty string id');
  }
  if (typeof profile.name !== 'string' || !profile.name.trim()) {
    throw new Error('Profile must have a non-empty name');
  }
  if (profile.name.length > MAX_PROFILE_NAME_LENGTH) {
    throw new Error('Profile name too long (max 50 characters)');
  }
  if (profile.defaultFont === undefined || profile.defaultFont === null) {
    profile = { ...profile, defaultFont: '' };
  }
  if (typeof profile.defaultFont !== 'string') {
    throw new Error('Profile defaultFont must be a string');
  }
  validateFontFamily(profile.defaultFont, 'Profile defaultFont');
  if (profile.rules !== undefined && profile.rules !== null && !Array.isArray(profile.rules)) {
    throw new Error('Profile rules must be an array');
  }

  const builtin = profile.builtin === true;
  const rules = [];
  const sourceRules = Array.isArray(profile.rules) ? profile.rules : [];
  sourceRules.forEach((rule, index) => {
    let migrated;
    try {
      migrated = migrateRule(rule, now, idFactory);
    } catch {
      // A single broken legacy rule must not take the whole profile down.
      return;
    }
    // Rules that predate stable ids get a *deterministic* one derived from
    // the profile id and the rule's position, so the id stays the same on
    // every load and after every synchronisation.
    const hadId = rule && typeof rule === 'object' && typeof rule.id === 'string' && rule.id;
    if (!hadId) {
      migrated.id = `rule_${profileId}_${index}`;
    }
    rules.push(migrated);
  });

  return {
    id: profileId,
    name: profile.name,
    description: typeof profile.description === 'string' ? profile.description : '',
    defaultFont: profile.defaultFont,
    rules,
    icon: typeof profile.icon === 'string' && profile.icon ? profile.icon : '🎨',
    color: typeof profile.color === 'string' && profile.color ? profile.color : '#3b82f6',
    favorite: profile.favorite === true,
    builtin,
    createdAt: typeof profile.createdAt === 'number' ? profile.createdAt : now,
    updatedAt: typeof profile.updatedAt === 'number' ? profile.updatedAt : now,
    template: typeof profile.template === 'string' ? profile.template : null,
    schemaVersion: PROFILE_SCHEMA_VERSION,
  };
}

/** Validate a (migrated) profile object. */
export function validateProfile(profile, options = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw new Error('Profile must be an object');
  }
  assertNoForbiddenKeys(profile, 'Profile');

  if (typeof profile.id !== 'string' || !profile.id) {
    throw new Error('Profile must have a non-empty string id');
  }
  if (typeof profile.name !== 'string' || !profile.name.trim()) {
    throw new Error('Profile must have a non-empty name');
  }
  if (profile.name.length > MAX_PROFILE_NAME_LENGTH) {
    throw new Error('Profile name too long (max 50 characters)');
  }
  if (profile.defaultFont === undefined && options.allowLegacy) {
    // A legacy profile may omit the default font; the migrator restores it.
  }
  if (profile.defaultFont !== undefined && typeof profile.defaultFont !== 'string') {
    throw new Error('Profile defaultFont must be a string');
  }
  if (profile.defaultFont === undefined && !options.allowLegacy) {
    throw new Error('Profile defaultFont must be a string');
  }
  validateFontFamily(typeof profile.defaultFont === 'string' ? profile.defaultFont : '', 'Profile defaultFont');
  if (profile.rules !== undefined && !Array.isArray(profile.rules)) {
    throw new Error('Profile rules must be an array');
  }
  for (const rule of profile.rules || []) {
    validateRule(rule, options);
  }
  if (profile.builtin !== undefined && typeof profile.builtin !== 'boolean') {
    throw new Error('Profile builtin must be a boolean');
  }
  if (profile.description !== undefined && typeof profile.description !== 'string') {
    throw new Error('Profile description must be a string');
  }
  if (typeof profile.description === 'string' && profile.description.length > MAX_DESCRIPTION_LENGTH) {
    throw new Error(`Profile description is too long (max ${MAX_DESCRIPTION_LENGTH} characters)`);
  }
  if (profile.favorite !== undefined && typeof profile.favorite !== 'boolean') {
    throw new Error('Profile favorite must be a boolean');
  }
  if (profile.icon !== undefined && typeof profile.icon !== 'string') {
    throw new Error('Profile icon must be a string');
  }
  if (profile.color !== undefined && typeof profile.color !== 'string') {
    throw new Error('Profile color must be a string');
  }
  if (profile.template !== undefined && profile.template !== null && typeof profile.template !== 'string') {
    throw new Error('Profile template must be a string or null');
  }
  return true;
}

/**
 * Validate a whole profile map.
 *
 * Unknown properties are rejected so that a malformed import cannot smuggle
 * unexpected data into storage.
 */
export function validateProfileMap(profileMap, label = 'Profiles', options = {}) {
  if (!profileMap || typeof profileMap !== 'object' || Array.isArray(profileMap)) {
    throw new Error(`${label} must be an object`);
  }
  assertNoForbiddenKeys(profileMap, label);
  for (const [id, profile] of Object.entries(profileMap)) {
    if (typeof id !== 'string' || !id) {
      throw new Error('Profile ID must be a non-empty string');
    }
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new Error(`Profile ${id} must be an object`);
    }
    for (const key of Object.keys(profile)) {
      if (!ALLOWED_PROFILE_KEYS.has(key)) {
        throw new Error(`Profile ${id} contains unsupported property: ${key}`);
      }
    }
    validateProfile({ ...profile, id }, options);
  }
  return true;
}

/** Validate a settings object. */
export function validateSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('Settings must be an object');
  }
  assertNoForbiddenKeys(settings, 'Settings');
  if (typeof settings.autoLoadFonts !== 'boolean') {
    throw new Error('Settings autoLoadFonts must be boolean');
  }
  if (typeof settings.applyToIframes !== 'boolean') {
    throw new Error('Settings applyToIframes must be boolean');
  }
  return true;
}

// ---------------------------------------------------------------------------
// Migration of the whole stored state
// ---------------------------------------------------------------------------

/**
 * Migrate the stored profile map.
 *
 * Built-in profiles are never taken from storage: they are always regenerated
 * from :func:`createBuiltinProfiles`, so a corrupted or hostile stored value
 * can never overwrite them.
 */
export function migrateProfiles(stored, now = Date.now(), idFactory = defaultIdFactory) {
  const builtins = createBuiltinProfiles();
  const result = { ...builtins };

  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return result;
  }
  assertNoForbiddenKeys(stored, 'Stored profiles');

  for (const [id, profile] of Object.entries(stored)) {
    if (!id || typeof id !== 'string') continue;
    // Built-in ids are protected: the stored copy is ignored.
    if (BUILTIN_PROFILE_IDS.includes(id)) continue;
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
    try {
      const migrated = migrateProfile(profile, id, now, idFactory);
      // A stored profile can never claim to be a built-in.
      migrated.builtin = false;
      result[id] = migrated;
    } catch {
      // A single broken profile must not take the whole configuration down.
      continue;
    }
  }
  return result;
}

/** Migrate the stored settings. */
export function migrateSettings(stored) {
  const result = { ...DEFAULT_SETTINGS };
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return result;
  }
  if (typeof stored.autoLoadFonts === 'boolean') result.autoLoadFonts = stored.autoLoadFonts;
  if (typeof stored.applyToIframes === 'boolean') result.applyToIframes = stored.applyToIframes;
  return result;
}

/**
 * Migrate the font library.
 *
 * The library is a list of `{ id, name, addedAt }` entries. A legacy string
 * array is accepted and converted.
 */
export function migrateFontLibrary(stored, now = Date.now(), idFactory = defaultIdFactory) {
  if (!stored) return [];
  const entries = Array.isArray(stored) ? stored : Array.isArray(stored.entries) ? stored.entries : [];
  const seen = new Set();
  const result = [];
  for (const entry of entries) {
    let id = null;
    let name = null;
    let addedAt = now;
    if (typeof entry === 'string') {
      name = entry;
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      assertNoForbiddenKeys(entry, 'Font library entry');
      id = typeof entry.id === 'string' && entry.id ? entry.id : null;
      name = typeof entry.name === 'string' ? entry.name : null;
      if (typeof entry.addedAt === 'number') addedAt = entry.addedAt;
    }
    if (name === null) continue;
    const trimmed = name.trim();
    if (!trimmed) continue;
    if (!isValidFontFamily(trimmed)) continue;
    if (seen.has(trimmed.toLowerCase())) continue;
    seen.add(trimmed.toLowerCase());
    result.push({
      id: id || idFactory('font'),
      name: trimmed,
      addedAt,
    });
  }
  return result;
}

/**
 * Migrate only the *custom* profiles of a stored map.
 *
 * The result is what should be written back to storage after a migration: it
 * contains no built-in profiles and every profile/rule carries the current
 * schema.
 */
export function migratedCustomProfiles(stored, now = Date.now(), idFactory = defaultIdFactory) {
  const all = migrateProfiles(stored, now, idFactory);
  const custom = {};
  for (const [id, profile] of Object.entries(all)) {
    if (!isBuiltinProfile(id)) custom[id] = profile;
  }
  return custom;
}

/**
 * The index of a chunked profile storage item.
 *
 * Returns `-1` for a key that is not a chunk item.
 */
export function profileChunkIndex(key) {
  if (typeof key !== 'string' || !key.startsWith(STORAGE_CHUNK_PREFIX)) return -1;
  const suffix = key.slice(STORAGE_CHUNK_PREFIX.length);
  if (!/^\d+$/.test(suffix)) return -1;
  return Number.parseInt(suffix, 10);
}

/**
 * Split the custom profile map into storage items that each stay below the
 * per-item quota.
 *
 * The profiles are packed greedily, in insertion order, into as few items as
 * possible. A profile that does not fit into the budget on its own still
 * gets an item of its own — the quota check reports the problem with a
 * readable message instead of the write failing silently.
 *
 * Returns an array of `{ key, value }` pairs.
 */
export function chunkProfileMap(custom, options = {}) {
  const maxBytes =
    typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : MAX_PROFILE_CHUNK_BYTES;
  const source =
    custom && typeof custom === 'object' && !Array.isArray(custom) ? custom : {};

  const chunks = [];
  let current = {};
  let currentBytes = 0;

  const flush = () => {
    if (!Object.keys(current).length) return;
    chunks.push(current);
    current = {};
    currentBytes = 0;
  };

  for (const [id, profile] of Object.entries(source)) {
    // The estimate covers the profile's JSON, its key and the quotes and
    // commas that separate it from its neighbours.
    const size = byteLength(JSON.stringify(profile)) + byteLength(id) + 6;
    if (currentBytes > 0 && currentBytes + size > maxBytes) flush();
    current[id] = profile;
    currentBytes += size;
  }
  flush();

  return chunks.map((value, index) => ({ key: `${STORAGE_CHUNK_PREFIX}${index}`, value }));
}

/**
 * Merge the chunked profile items of a raw storage snapshot into one map.
 *
 * The legacy single item (`fontChangerProfiles`) is read as well, so an
 * installation that has not been migrated yet keeps working. Chunked items
 * are applied last and therefore win over the legacy item.
 */
export function mergeProfileChunks(stored) {
  const source = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const merged = {};

  const legacy = source[STORAGE_KEY];
  if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
    for (const [id, profile] of Object.entries(legacy)) merged[id] = profile;
  }

  const chunkKeys = Object.keys(source)
    .filter(key => profileChunkIndex(key) >= 0)
    .sort((a, b) => profileChunkIndex(a) - profileChunkIndex(b));

  for (const key of chunkKeys) {
    const value = source[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const [id, profile] of Object.entries(value)) merged[id] = profile;
  }

  return merged;
}

/**
 * Migrate a whole stored snapshot.
 *
 * Returns the canonical state: every profile (built-ins included), the active
 * profile id, the settings and the font library.
 */
export function migrateStoredState(stored, now = Date.now(), idFactory = defaultIdFactory) {
  const source = stored && typeof stored === 'object' ? stored : {};
  const profiles = migrateProfiles(mergeProfileChunks(source), now, idFactory);
  const settings = migrateSettings(source[SETTINGS_KEY]);
  const fontLibrary = migrateFontLibrary(source[FONT_LIBRARY_KEY], now, idFactory);

  let activeProfileId =
    typeof source[ACTIVE_PROFILE_KEY] === 'string' ? source[ACTIVE_PROFILE_KEY] : 'disabled';
  // The active profile must always exist.
  if (!profiles[activeProfileId]) {
    activeProfileId = 'disabled';
  }

  return { profiles, activeProfileId, settings, fontLibrary };
}

// ---------------------------------------------------------------------------
// IDs
// ---------------------------------------------------------------------------

let idCounter = 0;

/** Default id factory: time-ordered, collision-resistant, prefixed. */
export function defaultIdFactory(prefix = 'profile') {
  idCounter = (idCounter + 1) % 0xffffff;
  const time = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  const seq = idCounter.toString(36);
  return `${prefix}_${time}_${seq}_${rand}`;
}

/** Create a brand-new, empty custom profile. */
export function createProfile(input = {}, now = Date.now(), idFactory = defaultIdFactory) {
  const id = input.id || idFactory('profile');
  const profile = {
    id,
    name: typeof input.name === 'string' ? input.name.trim() : '',
    description: typeof input.description === 'string' ? input.description.trim() : '',
    defaultFont: typeof input.defaultFont === 'string' ? input.defaultFont : '',
    rules: Array.isArray(input.rules) ? input.rules.map(r => migrateRule(r, now, idFactory)) : [],
    icon: typeof input.icon === 'string' && input.icon ? input.icon : '🎨',
    color: typeof input.color === 'string' && input.color ? input.color : '#3b82f6',
    favorite: input.favorite === true,
    builtin: false,
    createdAt: now,
    updatedAt: now,
    template: typeof input.template === 'string' ? input.template : null,
    schemaVersion: PROFILE_SCHEMA_VERSION,
  };
  validateProfile(profile);
  return profile;
}

/**
 * Deep-copy a profile.
 *
 * The copy gets a fresh id and its own rule ids, so editing the duplicate can
 * never touch the source profile.
 */
export function duplicateProfile(profile, now = Date.now(), idFactory = defaultIdFactory, nameOverride = null) {
  if (!profile || typeof profile !== 'object') {
    throw new Error('Profile must be an object');
  }
  const copy = {
    id: idFactory('profile'),
    name: nameOverride === null ? `${profile.name} (copy)` : nameOverride,
    description: profile.description || '',
    defaultFont: profile.defaultFont || '',
    rules: (profile.rules || []).map(rule => ({
      ...rule,
      id: idFactory('rule'),
      createdAt: now,
      updatedAt: now,
    })),
    icon: profile.icon || '🎨',
    color: profile.color || '#3b82f6',
    favorite: false,
    builtin: false,
    createdAt: now,
    updatedAt: now,
    template: profile.template === undefined ? null : profile.template,
    schemaVersion: PROFILE_SCHEMA_VERSION,
  };
  validateProfile(copy);
  return copy;
}

/** The pristine state a custom profile is reset to. */
export function resetProfile(profile, now = Date.now(), idFactory = defaultIdFactory) {
  if (!profile || typeof profile !== 'object') {
    throw new Error('Profile must be an object');
  }
  return {
    id: profile.id,
    name: profile.name,
    description: '',
    defaultFont: '',
    rules: [],
    icon: '🎨',
    color: '#3b82f6',
    favorite: profile.favorite === true,
    builtin: false,
    createdAt: profile.createdAt || now,
    updatedAt: now,
    template: null,
    schemaVersion: PROFILE_SCHEMA_VERSION,
  };
}

/** True when the profile id belongs to a protected built-in. */
export function isBuiltinProfile(profileOrId) {
  const id = typeof profileOrId === 'string' ? profileOrId : (profileOrId && profileOrId.id);
  return BUILTIN_PROFILE_IDS.includes(id);
}

/** True when two profile names are equal ignoring case and surrounding space. */
export function namesEqual(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

/**
 * Find a profile whose name collides with `name`.
 *
 * `exceptId` excludes the profile being renamed.
 */
export function findProfileByName(profileMap, name, exceptId = null) {
  if (!profileMap || typeof profileMap !== 'object') return null;
  for (const [id, profile] of Object.entries(profileMap)) {
    if (exceptId && id === exceptId) continue;
    if (profile && namesEqual(profile.name, name)) return id;
  }
  return null;
}

/** Number of website rules attached to a profile. */
export function countRules(profile) {
  if (!profile || !Array.isArray(profile.rules)) return 0;
  return profile.rules.length;
}

// ---------------------------------------------------------------------------
// Sorting and filtering
// ---------------------------------------------------------------------------

export const SORT_MODES = Object.freeze(['name', 'created', 'modified', 'favorite']);

/**
 * Sort profiles for display.
 *
 * Built-in profiles always come first, then the requested order. The sort is
 * stable, so profiles that compare equal keep their relative order.
 */
export function sortProfiles(profileMap, mode = 'name') {
  const list = Object.values(profileMap || {});

  const compare = (a, b) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
    let result = 0;
    switch (mode) {
      case 'created':
        // Oldest first.
        result = (a.createdAt || 0) - (b.createdAt || 0);
        break;
      case 'modified':
        // Most recently changed first.
        result = (b.updatedAt || 0) - (a.updatedAt || 0);
        break;
      case 'favorite':
        if (a.favorite !== b.favorite) result = a.favorite ? -1 : 1;
        else result = a.name.localeCompare(b.name);
        break;
      case 'name':
      default:
        result = a.name.localeCompare(b.name);
        break;
    }
    if (result === 0) result = a.name.localeCompare(b.name);
    return result;
  };

  return list.sort(compare);
}

/**
 * Filter profiles by a free-text query and by category.
 *
 * `query` matches the name *or* the description, case-insensitively.
 * `filter` is one of `all`, `favorites`, `custom`, `builtin`.
 */
export function filterProfiles(profileMap, { query = '', filter = 'all', sort = 'name' } = {}) {
  let list = Object.values(profileMap || {});
  const needle = String(query || '').trim().toLowerCase();

  if (needle) {
    list = list.filter(profile => {
      const name = String(profile.name || '').toLowerCase();
      const description = String(profile.description || '').toLowerCase();
      return name.includes(needle) || description.includes(needle);
    });
  }

  switch (filter) {
    case 'favorites':
      list = list.filter(profile => profile.favorite === true);
      break;
    case 'custom':
      list = list.filter(profile => profile.builtin !== true);
      break;
    case 'builtin':
      list = list.filter(profile => profile.builtin === true);
      break;
    case 'all':
    default:
      break;
  }

  const map = {};
  for (const profile of list) map[profile.id] = profile;
  return sortProfiles(map, sort);
}

// ---------------------------------------------------------------------------
// Rule resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the effective font for a hostname inside a profile.
 *
 * Precedence (highest first):
 *   1. an **exact** hostname match,
 *   2. a **wildcard** match (`*.example.com`),
 *   3. a **parent domain** match (`example.com` matching `sub.example.com`).
 *
 * Ties inside the same specificity are broken by the longer pattern and then
 * by the order the rules are stored in, so the result is fully deterministic.
 * Disabled rules never participate. A rule whose action is `disable` disables
 * the font for that site even when the profile has a default font.
 */
export function resolveRuleForHostname(profile, hostname) {
  const empty = {
    font: null,
    rule: null,
    reason: 'no matching rule',
    usesDefault: true,
    matched: false,
    disabled: false,
  };
  if (!profile || !Array.isArray(profile.rules)) return empty;
  if (typeof hostname !== 'string' || !hostname) return empty;

  const candidates = [];
  profile.rules.forEach((rule, index) => {
    if (!rule || rule.enabled === false) return;
    if (!matchHostname(hostname, rule.hostname)) return;
    candidates.push({ rule, index, specificity: ruleSpecificity(rule, hostname) });
  });

  if (candidates.length === 0) {
    return empty;
  }

  candidates.sort((a, b) => {
    if (b.specificity !== a.specificity) return b.specificity - a.specificity;
    const lengthDiff = (b.rule.hostname || '').length - (a.rule.hostname || '').length;
    if (lengthDiff !== 0) return lengthDiff;
    return a.index - b.index;
  });

  const winner = candidates[0];
  const rule = winner.rule;
  const kind =
    winner.specificity === 3
      ? 'exact hostname'
      : winner.specificity === 2
        ? 'wildcard pattern'
        : 'parent domain';

  if (rule.action === RULE_ACTION_DISABLE) {
    return {
      font: null,
      rule,
      reason: `matched ${kind} "${rule.hostname}" with a disable action`,
      usesDefault: false,
      matched: true,
      disabled: true,
    };
  }

  return {
    font: rule.font,
    rule,
    reason: `matched ${kind} "${rule.hostname}"`,
    usesDefault: false,
    matched: true,
    disabled: false,
  };
}

/**
 * The font that applies to a hostname, or `null` when nothing applies.
 *
 * This is the function the background uses to decide what to inject.
 */
export function resolveFontForHostname(profile, hostname) {
  if (!profile) return null;
  if (profile.id === 'disabled') return null;

  const resolution = resolveRuleForHostname(profile, hostname);
  if (resolution.matched) {
    return resolution.font || null;
  }
  return profile.defaultFont || null;
}

/**
 * Find rules that overlap each other.
 *
 * Two rules overlap when the same hostname could match both. The report is
 * used by the UI to warn before saving conflicting rules.
 */
export function findOverlappingRules(profile) {
  if (!profile || !Array.isArray(profile.rules)) return [];
  const overlaps = [];
  const rules = profile.rules;
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const a = rules[i];
      const b = rules[j];
      if (!a || !b || !a.hostname || !b.hostname) continue;
      if (a.hostname === b.hostname) {
        overlaps.push({ a, b, kind: 'duplicate' });
        continue;
      }
      if (matchHostname(a.hostname, b.hostname) || matchHostname(b.hostname, a.hostname)) {
        overlaps.push({ a, b, kind: 'overlapping' });
      }
    }
  }
  return overlaps;
}

// ---------------------------------------------------------------------------
// Import / export
// ---------------------------------------------------------------------------

/** Conflict resolution strategies offered to the user. */
export const CONFLICT_SKIP = 'skip';
export const CONFLICT_RENAME = 'rename';
export const CONFLICT_REPLACE = 'replace';

/** Maximum size of an import file (bytes). */
export const MAX_IMPORT_BYTES = 100 * 1024;

/**
 * Build an export payload.
 *
 * `profileIds` selects which custom profiles are included. When
 * `includeBackup` is true the payload also carries the settings, the font
 * library and the active profile, so it can be restored completely.
 */
export function buildExportPayload(state, { profileIds = null, includeBackup = false } = {}) {
  const profiles = state.profiles || {};
  const custom = {};
  const ids = profileIds === null
    ? Object.keys(profiles).filter(id => !isBuiltinProfile(id))
    : profileIds.filter(id => !isBuiltinProfile(id));

  for (const id of ids) {
    const profile = profiles[id];
    if (!profile) continue;
    custom[id] = {
      id: profile.id,
      name: profile.name,
      description: profile.description || '',
      defaultFont: profile.defaultFont || '',
      rules: (profile.rules || []).map(rule => ({ ...rule })),
      icon: profile.icon || '🎨',
      color: profile.color || '#3b82f6',
      favorite: profile.favorite === true,
      builtin: false,
      createdAt: profile.createdAt || 0,
      updatedAt: profile.updatedAt || 0,
      template: profile.template === undefined ? null : profile.template,
      schemaVersion: PROFILE_SCHEMA_VERSION,
    };
  }

  const payload = {
    format: PROFILE_FORMAT_ID,
    kind: includeBackup ? EXPORT_KIND_BACKUP : EXPORT_KIND_PROFILES,
    version: EXPORT_FORMAT_VERSION,
    schemaVersion: PROFILE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    profiles: custom,
  };

  if (includeBackup) {
    payload.settings = { ...(state.settings || DEFAULT_SETTINGS) };
    payload.fontLibrary = (state.fontLibrary || []).map(entry => ({ ...entry }));
    payload.activeProfileId =
      state.activeProfileId && !isBuiltinProfile(state.activeProfileId)
        ? state.activeProfileId
        : state.activeProfileId || null;
  }

  return payload;
}

/**
 * Validate an import payload completely, without touching any storage.
 *
 * Returns a normalised description of what would be imported. Throws with a
 * human-readable message when anything is wrong — the caller must not modify
 * storage unless this call succeeded.
 */
export function parseImportPayload(payload, now = Date.now(), idFactory = defaultIdFactory) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Import data must be an object');
  }
  assertNoForbiddenKeys(payload, 'Import data');

  if (payload.format !== undefined && payload.format !== PROFILE_FORMAT_ID) {
    throw new Error('This file is not a Font Changer export');
  }

  const version = payload.version === undefined ? 2 : payload.version;
  if (typeof version !== 'number' || !Number.isFinite(version)) {
    throw new Error('Import data has an invalid version');
  }
  if (version < 1 || version > EXPORT_FORMAT_VERSION) {
    throw new Error(`Unsupported backup version: ${version}`);
  }

  if (payload.profiles === undefined || payload.profiles === null) {
    throw new Error('Import data does not contain any profiles');
  }
  // Legacy exports carry rules without an id, an action or a font. The
  // migrator restores those fields, so they are tolerated here and validated
  // strictly again after the migration.
  validateProfileMap(payload.profiles, 'Import profiles', { allowLegacy: true });

  // Every profile is migrated to the current schema before it is returned.
  const profiles = {};
  for (const [id, profile] of Object.entries(payload.profiles)) {
    if (BUILTIN_PROFILE_IDS.includes(id)) {
      // Protected built-ins are never imported.
      continue;
    }
    // The map key is the authoritative identity of a profile; a stale `id`
    // inside the object must not create a second, differently keyed profile.
    const migrated = migrateProfile({ ...profile, id }, id, now, idFactory);
    migrated.builtin = false;
    profiles[id] = migrated;
  }

  let settings = null;
  if (payload.settings !== undefined && payload.settings !== null) {
    validateSettings(payload.settings);
    settings = migrateSettings(payload.settings);
  }

  let fontLibrary = null;
  if (payload.fontLibrary !== undefined && payload.fontLibrary !== null) {
    fontLibrary = migrateFontLibrary(payload.fontLibrary, now, idFactory);
  }

  let activeProfileId = null;
  if (payload.activeProfileId !== undefined && payload.activeProfileId !== null) {
    if (typeof payload.activeProfileId !== 'string' || !payload.activeProfileId) {
      throw new Error('Active profile ID must be a non-empty string or null');
    }
    if (BUILTIN_PROFILE_IDS.includes(payload.activeProfileId)) {
      activeProfileId = payload.activeProfileId;
    } else if (profiles[payload.activeProfileId]) {
      activeProfileId = payload.activeProfileId;
    } else {
      throw new Error(`Active profile "${payload.activeProfileId}" is not part of the import`);
    }
  }

  return {
    version,
    profiles,
    settings,
    fontLibrary,
    activeProfileId,
    isBackup: settings !== null || fontLibrary !== null || payload.kind === EXPORT_KIND_BACKUP,
  };
}

/**
 * Work out which imported profiles collide with the current configuration.
 *
 * Returns one entry per imported profile:
 *   `{ id, name, conflict: 'id' | 'name' | null, existingId }`
 */
export function findImportConflicts(currentProfiles, incomingProfiles) {
  const conflicts = [];
  for (const [id, profile] of Object.entries(incomingProfiles || {})) {
    const existingById = currentProfiles && currentProfiles[id] ? id : null;
    const existingByName = findProfileByName(currentProfiles, profile.name, null);
    let conflict = null;
    let existingId = null;
    if (existingById) {
      conflict = 'id';
      existingId = existingById;
    } else if (existingByName) {
      conflict = 'name';
      existingId = existingByName;
    }
    conflicts.push({ id, name: profile.name, conflict, existingId });
  }
  return conflicts;
}

/**
 * Produce a unique profile name by appending a counter.
 */
export function uniqueProfileName(currentProfiles, desiredName, exceptId = null) {
  const base = String(desiredName || 'Imported profile').trim() || 'Imported profile';
  if (!findProfileByName(currentProfiles, base, exceptId)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base} (${i})`;
    if (!findProfileByName(currentProfiles, candidate, exceptId)) return candidate;
  }
  return `${base} (${Date.now()})`;
}

/**
 * Apply an import to the current profiles.
 *
 * `resolutions` maps a profile id to one of `skip`, `rename` or `replace`.
 * Built-in profiles are never touched.
 */
export function applyImport(currentProfiles, incomingProfiles, resolutions = {}, now = Date.now(), idFactory = defaultIdFactory) {
  const result = { ...(currentProfiles || {}) };
  const report = { imported: [], skipped: [], renamed: [], replaced: [] };

  for (const [id, profile] of Object.entries(incomingProfiles || {})) {
    if (BUILTIN_PROFILE_IDS.includes(id)) {
      report.skipped.push({ id, reason: 'protected built-in profile' });
      continue;
    }

    const conflict = findImportConflicts(result, { [id]: profile })[0];
    const strategy = conflict.conflict ? (resolutions[id] || CONFLICT_SKIP) : CONFLICT_REPLACE;

    if (strategy === CONFLICT_SKIP) {
      report.skipped.push({ id, name: profile.name, reason: conflict.conflict ? 'conflict' : 'skipped' });
      continue;
    }

    let targetId = id;
    let targetProfile = { ...profile, builtin: false };

    if (strategy === CONFLICT_RENAME) {
      targetId = idFactory('profile');
      targetProfile = {
        ...targetProfile,
        id: targetId,
        name: uniqueProfileName(result, profile.name),
        createdAt: now,
        updatedAt: now,
      };
      result[targetId] = targetProfile;
      report.renamed.push({ from: id, to: targetId, name: targetProfile.name });
      report.imported.push(targetId);
      continue;
    }

    if (strategy === CONFLICT_REPLACE) {
      const existing = result[id];
      if (existing) {
        if (existing.builtin) {
          report.skipped.push({ id, reason: 'protected built-in profile' });
          continue;
        }
        // The imported profile keeps its own identity but adopts a fresh
        // creation timestamp; its rules keep their own ids.
        targetProfile = {
          ...targetProfile,
          id: id,
          createdAt: existing.createdAt || now,
          updatedAt: now,
        };
        result[id] = targetProfile;
        report.replaced.push({ id, name: targetProfile.name });
        report.imported.push(id);
        continue;
      }
    }

    result[targetId] = targetProfile;
    report.imported.push(targetId);
  }

  return { profiles: result, report };
}

// ---------------------------------------------------------------------------
// Storage quota
// ---------------------------------------------------------------------------

/** UTF-8 byte length of a string. */
export function byteLength(text) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Estimate the storage usage of the profile configuration.
 *
 * Chrome counts the key name and the JSON-encoded value of every item against
 * the `storage.sync` quota, and separately enforces a per-item limit.
 *
 * When `chunks` is given the profile map is measured chunk by chunk, which is
 * how it is actually stored; otherwise the legacy single item is measured.
 */
export function estimateStorageUsage({ profiles = {}, settings = {}, fontLibrary = [], activeProfileId = 'disabled', chunks = null } = {}) {
  const profileItems =
    Array.isArray(chunks)
      ? chunks.map(chunk => [chunk.key, chunk.value])
      : [[STORAGE_KEY, profiles]];
  const items = [
    ...profileItems,
    [SETTINGS_KEY, settings],
    [FONT_LIBRARY_KEY, fontLibrary],
    [ACTIVE_PROFILE_KEY, activeProfileId],
  ];
  const perItem = [];
  let total = 0;
  for (const [key, value] of items) {
    const bytes = byteLength(JSON.stringify(value)) + byteLength(key) + 2;
    perItem.push({ key, bytes });
    total += bytes;
  }
  return { total, perItem };
}

/**
 * JSON serialisation with a deterministic key order.
 *
 * Used for fingerprints and for comparing a stored value with its migrated
 * form: two objects that differ only in key order must compare equal.
 */
export function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(item => stableStringify(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    parts.push(JSON.stringify(key) + ':' + stableStringify(value[key]));
  }
  return '{' + parts.join(',') + '}';
}

/**
 * Check whether a configuration fits into the `storage.sync` quota.
 *
 * `currentTotalBytes` is the number of bytes the whole storage area uses
 * today; `replacedBytes` is the number of those bytes that belong to the
 * items this configuration is about to replace. The projection therefore
 * counts the new items exactly once.
 *
 * Returns `{ ok, reason, total, perItem, oversized }`.
 */
export function checkStorageQuota(state, options = {}) {
  let currentTotalBytes = 0;
  let replacedBytes = 0;
  if (typeof options === 'number') {
    currentTotalBytes = options;
  } else if (options && typeof options === 'object') {
    currentTotalBytes = options.currentTotalBytes || 0;
    replacedBytes = options.replacedBytes || 0;
  }

  const usage = estimateStorageUsage(state);
  const oversized = usage.perItem.filter(item => item.bytes > SYNC_QUOTA_BYTES_PER_ITEM);

  if (oversized.length > 0) {
    return {
      ok: false,
      reason: `The ${oversized[0].key} item would be ${Math.round(oversized[0].bytes / 1024)} KB, which exceeds the ${Math.round(
        SYNC_QUOTA_BYTES_PER_ITEM / 1024
      )} KB per-item limit.`,
      total: usage.total,
      perItem: usage.perItem,
      oversized,
    };
  }

  const projected = currentTotalBytes - replacedBytes + usage.total;
  if (projected > SYNC_QUOTA_BYTES) {
    return {
      ok: false,
      reason: `The configuration would use about ${Math.round(projected / 1024)} KB of the ${Math.round(
        SYNC_QUOTA_BYTES / 1024
      )} KB synchronisation quota. Remove some profiles first.`,
      total: usage.total,
      perItem: usage.perItem,
      oversized: [],
    };
  }

  return { ok: true, reason: '', total: usage.total, perItem: usage.perItem, oversized: [] };
}
