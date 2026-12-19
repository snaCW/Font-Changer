// Font Changer — Popup
//
// The popup is a thin view over the service worker: it sends `PROFILE_ACTION`
// messages and renders whatever comes back. Switching a profile asks the
// service worker to re-apply it, which updates *every* open tab and frame —
// not just the tab the popup was opened from.

import {
  BUILTIN_FONT_FAMILIES,
  RULE_ACTION_DISABLE,
  RULE_ACTION_FONT,
  matchHostname,
  normalizeHostname,
  resolveRuleForHostname,
  STORAGE_CHUNK_PREFIX,
} from './profile-core.js';

const $ = id => document.getElementById(id);

const els = {
  activeProfile: $('active-profile'),
  activeIcon: $('active-icon'),
  activeName: $('active-profile-name'),
  activeSummary: $('active-profile-summary'),
  hostname: $('current-hostname'),
  siteNote: $('site-note'),
  sitePicker: $('site-font-picker'),
  fontSelect: $('site-font-select'),
  fontCustom: $('site-font-custom'),
  siteActions: $('site-actions'),
  feedback: $('site-feedback'),
  profileList: $('profile-list'),
  openSettings: $('open-settings'),
  manageProfiles: $('manage-profiles'),
};

const state = {
  profiles: {},
  activeProfileId: null,
  fontLibrary: [],
  currentHost: '',
  siteAccessible: false,
};

/** Schemes the content script can be injected into. */
const SUPPORTED_SCHEMES = ['http:', 'https:'];

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

async function sendAction(action, payload = {}) {
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type: 'PROFILE_ACTION', action, payload });
  } catch (err) {
    throw new Error(`Could not reach the extension background: ${err.message}`);
  }
  if (!response) throw new Error('The extension background did not answer.');
  if (!response.success) throw new Error(response.error || 'The action failed.');
  return response;
}

function absorb(result) {
  const snapshot = result && result.state;
  if (!snapshot) return;
  state.profiles = snapshot.profiles || {};
  state.activeProfileId = snapshot.activeProfileId || state.activeProfileId;
  state.fontLibrary = snapshot.fontLibrary || [];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function showFeedback(message, isError = false) {
  if (!message) {
    els.feedback.hidden = true;
    els.feedback.textContent = '';
    return;
  }
  els.feedback.textContent = message;
  els.feedback.dataset.error = isError ? 'true' : 'false';
  els.feedback.hidden = false;
}

function describeFont(fontName) {
  if (!fontName) return 'no font';
  const builtin = BUILTIN_FONT_FAMILIES.find(
    item => item.name.toLowerCase() === String(fontName).trim().toLowerCase()
  );
  if (builtin) return `${fontName} · ${builtin.source === 'remote' ? 'web font' : 'system font'}`;
  return `${fontName} · custom font`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderActiveProfile() {
  const active = state.profiles[state.activeProfileId];
  if (!active) {
    els.activeName.textContent = 'No active profile';
    els.activeSummary.textContent = '';
    return;
  }
  els.activeIcon.textContent = active.icon || (active.id === 'disabled' ? '🚫' : '🎨');
  if (active.color) els.activeIcon.style.backgroundColor = active.color;
  els.activeName.textContent = active.name;

  const parts = [];
  if (active.description) parts.push(active.description);
  parts.push(`Default: ${describeFont(active.defaultFont)}`);
  const ruleCount = (active.rules || []).length;
  parts.push(`${ruleCount} rule${ruleCount === 1 ? '' : 's'}`);
  els.activeSummary.textContent = parts.join(' · ');
}

function renderProfileList() {
  const container = els.profileList;
  clearNode(container);

  const list = Object.values(state.profiles);
  if (!list.length) {
    const empty = makeEl('p', 'muted empty-state', 'No profiles yet. Use “Manage profiles” to create one.');
    container.appendChild(empty);
    return;
  }

  // Favourite custom profiles first, then the rest, then the built-ins.
  const ordered = list.slice().sort((a, b) => {
    const aFav = a.favorite === true && !a.builtin;
    const bFav = b.favorite === true && !b.builtin;
    if (aFav !== bFav) return aFav ? -1 : 1;
    if (a.builtin !== b.builtin) return a.builtin ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  for (const profile of ordered) {
    const item = makeEl('button', 'profile-item');
    item.type = 'button';
    item.dataset.profileId = profile.id;
    item.dataset.profileName = profile.name;
    if (profile.id === state.activeProfileId) item.dataset.active = 'true';
    if (profile.favorite) item.dataset.favorite = 'true';
    item.setAttribute('aria-pressed', profile.id === state.activeProfileId ? 'true' : 'false');

    const icon = makeEl('span', 'profile-icon', profile.icon || (profile.id === 'disabled' ? '🚫' : '🎨'));
    if (profile.color) icon.style.backgroundColor = profile.color;
    item.appendChild(icon);

    const info = makeEl('span', 'profile-info');
    const name = makeEl('span', 'profile-name');
    name.textContent = profile.name;
    if (profile.favorite && !profile.builtin) {
      const star = makeEl('span', 'favourite-star', '★');
      star.setAttribute('aria-label', 'Favourite');
      name.appendChild(star);
    }
    info.appendChild(name);
    info.appendChild(makeEl('span', 'profile-default-font', describeFont(profile.defaultFont)));
    item.appendChild(info);

    if (profile.builtin) item.appendChild(makeEl('span', 'profile-badge builtin', 'Built-in'));
    if (profile.id === state.activeProfileId) {
      item.appendChild(makeEl('span', 'profile-badge active-badge', 'Active'));
    }

    item.addEventListener('click', () => activateProfile(profile));
    container.appendChild(item);
  }
}

function renderFontOptions() {
  const previous = els.fontSelect.value;
  clearNode(els.fontSelect);

  const groups = new Map();
  const addOption = (group, name, label) => {
    if (!groups.has(group)) {
      groups.set(group, makeEl('optgroup'));
      groups.get(group).label = group;
      els.fontSelect.appendChild(groups.get(group));
    }
    const option = document.createElement('option');
    option.value = name;
    option.textContent = label;
    groups.get(group).appendChild(option);
  };

  for (const font of BUILTIN_FONT_FAMILIES) {
    addOption(
      font.source === 'remote' ? 'Web fonts (downloaded)' : 'System fonts',
      font.name,
      font.source === 'remote' ? `${font.name} — web font` : `${font.name} — must be installed`
    );
  }
  for (const entry of state.fontLibrary) {
    addOption('Your fonts', entry.name, `${entry.name} — custom`);
  }

  const custom = document.createElement('option');
  custom.value = '__custom__';
  custom.textContent = 'Custom font family…';
  els.fontSelect.appendChild(custom);

  if (previous) els.fontSelect.value = previous;
}

function renderSite() {
  if (state.siteAccessible) {
    els.hostname.textContent = state.currentHost;
    els.siteNote.hidden = true;
    els.sitePicker.hidden = false;
    els.siteActions.hidden = false;
  } else {
    els.hostname.textContent = state.currentHost || 'Unavailable';
    els.siteNote.hidden = false;
    els.siteNote.textContent =
      'This page cannot be modified — browser-internal pages and other tabs are out of reach.';
    els.sitePicker.hidden = true;
    els.siteActions.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Current tab
// ---------------------------------------------------------------------------

async function loadCurrentTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    tabs = [];
  }
  const tab = tabs && tabs[0];

  if (!tab || !tab.url) {
    state.siteAccessible = false;
    state.currentHost = '';
    renderSite();
    return;
  }

  let url;
  try {
    url = new URL(tab.url);
  } catch {
    state.siteAccessible = false;
    state.currentHost = '';
    renderSite();
    return;
  }

  if (!SUPPORTED_SCHEMES.includes(url.protocol)) {
    state.siteAccessible = false;
    state.currentHost = url.hostname || url.protocol.replace(':', '') + ' page';
    renderSite();
    return;
  }

  try {
    state.currentHost = normalizeHostname(url.hostname);
    state.siteAccessible = true;
  } catch {
    state.siteAccessible = false;
    state.currentHost = url.hostname;
  }
  renderSite();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function activateProfile(profile) {
  try {
    const result = await sendAction('activate', { id: profile.id });
    absorb(result);
    renderActiveProfile();
    renderProfileList();
    showFeedback(`“${profile.name}” is now active in every open tab.`);
  } catch (err) {
    showFeedback(err.message, true);
  }
}

/** The font family the user picked in the site picker. */
function chosenFont() {
  const value = els.fontSelect.value;
  if (value === '__custom__') return els.fontCustom.value.trim();
  return value || '';
}

function rulesForCurrentHost() {
  const active = state.profiles[state.activeProfileId];
  if (!active || !state.currentHost) return [];
  return (active.rules || []).filter(rule => matchHostname(state.currentHost, rule.hostname));
}

async function setSiteFont(action, font) {
  if (!state.siteAccessible) {
    showFeedback('This page cannot be modified.', true);
    return;
  }
  const active = state.profiles[state.activeProfileId];
  if (!active) return;
  if (active.builtin) {
    showFeedback('Built-in profiles are protected — duplicate it first.', true);
    return;
  }

  const existing = (active.rules || []).find(rule => rule.hostname === state.currentHost);
  try {
    if (existing) {
      await sendAction('rule:update', {
        profileId: active.id,
        ruleId: existing.id,
        patch: { hostname: state.currentHost, font, action },
      });
    } else {
      await sendAction('rule:add', {
        profileId: active.id,
        rule: { hostname: state.currentHost, font, action, enabled: true },
      });
    }
    await refresh();
    if (action === RULE_ACTION_DISABLE) {
      showFeedback(`Font styling is disabled for ${state.currentHost}.`);
    } else {
      showFeedback(`“${font}” is now used for ${state.currentHost}.`);
    }
  } catch (err) {
    showFeedback(err.message, true);
  }
}

async function removeSiteException() {
  if (!state.siteAccessible) {
    showFeedback('This page cannot be modified.', true);
    return;
  }
  const active = state.profiles[state.activeProfileId];
  if (!active || active.builtin) {
    showFeedback('Built-in profiles are protected — duplicate it first.', true);
    return;
  }

  const matches = rulesForCurrentHost();
  if (!matches.length) {
    showFeedback(`${state.currentHost} has no exception in this profile.`);
    return;
  }

  try {
    for (const rule of matches) {
      await sendAction('rule:delete', { profileId: active.id, ruleId: rule.id });
    }
    await refresh();
    showFeedback(`Removed ${matches.length} exception${matches.length === 1 ? '' : 's'} for ${state.currentHost}.`);
  } catch (err) {
    showFeedback(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function refresh() {
  const result = await sendAction('state');
  absorb(result);
  renderActiveProfile();
  renderProfileList();
  renderFontOptions();
}

function bindEvents() {
  els.openSettings.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });

  els.manageProfiles.addEventListener('click', event => {
    event.preventDefault();
    chrome.runtime.openOptionsPage();
    window.close();
  });

  els.fontSelect.addEventListener('change', () => {
    const custom = els.fontSelect.value === '__custom__';
    els.fontCustom.hidden = !custom;
    if (custom) els.fontCustom.focus();
  });

  $('set-site-font').addEventListener('click', () => {
    const font = chosenFont();
    if (!font) {
      showFeedback('Choose a font family first.', true);
      return;
    }
    setSiteFont(RULE_ACTION_FONT, font);
  });

  $('add-site-rule').addEventListener('click', () => {
    const active = state.profiles[state.activeProfileId];
    if (!active) return;
    // Pin the site to the font it currently resolves to, as an explicit rule.
    const resolution = resolveRuleForHostname(active, state.currentHost);
    const font = chosenFont() || (resolution.matched ? resolution.font : active.defaultFont);
    if (!font) {
      showFeedback('This profile has no font to add.', true);
      return;
    }
    setSiteFont(RULE_ACTION_FONT, font);
  });

  $('disable-site-font').addEventListener('click', () => {
    setSiteFont(RULE_ACTION_DISABLE, '');
  });

  $('remove-site-exception').addEventListener('click', removeSiteException);
}

async function boot() {
  bindEvents();
  try {
    await refresh();
  } catch (err) {
    els.activeName.textContent = 'Could not load the configuration';
    showFeedback(err.message, true);
  }
  await loadCurrentTab();

  // Keep the popup in step with the Options page and with other windows.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    const touched = Object.keys(changes || {});
    if (!changes.fontChangerProfiles &&
        !changes.fontChangerActiveProfile &&
        !changes.fontChangerFontLibrary &&
        !touched.some(key => key.startsWith(STORAGE_CHUNK_PREFIX))) {
      return;
    }
    refresh().catch(() => {});
  });
}

boot();
