// Font Changer — Options page (Profile Manager 2.0)
//
// The service worker owns every profile mutation. This page is a view: it
// sends `PROFILE_ACTION` messages and re-renders from the state that comes
// back. The pure helpers it needs locally (sorting, filtering, validation and
// the rule matcher) are imported from the *same* module the service worker
// uses, so the rule tester and the extension can never disagree.

import {
  BUILTIN_FONT_FAMILIES,
  CONFLICT_RENAME,
  CONFLICT_REPLACE,
  CONFLICT_SKIP,
  MAX_FONT_FAMILY_LENGTH,
  PROFILE_TEMPLATES,
  RULE_ACTION_DISABLE,
  RULE_ACTION_FONT,
  filterProfiles,
  findOverlappingRules,
  isBuiltinProfile,
  normalizeHostnamePattern,
  resolveRuleForHostname,
  validateFontFamily,
} from './profile-core.js';

const ICON_CHOICES = ['🎨', '🌐', '📖', '💻', '🕌', '🍃', '📝', '⭐', '🎯', '🛠️', '🧪', '🗞️'];
const COLOR_CHOICES = [
  '#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#06b6d4', '#64748b',
];

const $ = id => document.getElementById(id);

const els = {
  activeSummary: $('active-profile-summary'),
  profilesList: $('profiles-list'),
  profilesEmpty: $('profiles-empty'),
  profilesEmptyText: $('profiles-empty-text'),
  search: $('profile-search'),
  filter: $('profile-filter'),
  sort: $('profile-sort'),
  addProfile: $('add-profile'),
  addFromTemplate: $('add-from-template'),
  emptyCreate: $('empty-create'),

  editor: $('profile-editor'),
  editorTitle: $('editor-title'),
  form: $('profile-form'),
  name: $('profile-name'),
  nameError: $('profile-name-error'),
  description: $('profile-description'),
  descriptionError: $('profile-description-error'),
  icon: $('profile-icon'),
  iconPicker: $('icon-picker'),
  color: $('profile-color'),
  colorSwatches: $('color-swatches'),
  defaultFont: $('profile-default-font'),
  defaultFontHint: $('default-font-hint'),
  defaultFontPreview: $('default-font-preview'),
  fontError: $('profile-font-error'),
  fontOptions: $('font-options'),
  clearDefaultFont: $('clear-default-font'),
  rulesContainer: $('rules-container'),
  rulesSummary: $('rules-summary'),
  rulesError: $('rules-error'),
  conflicts: $('rules-conflicts'),
  addRule: $('add-rule'),
  testerHostname: $('tester-hostname'),
  runTester: $('run-tester'),
  testerResult: $('tester-result'),
  deleteProfile: $('delete-profile'),
  resetProfile: $('reset-profile'),
  cancelEdit: $('cancel-edit'),
  closeEditor: $('close-editor'),

  fontAddForm: $('font-add-form'),
  newFontName: $('new-font-name'),
  fontAddError: $('font-add-error'),
  fontLibraryList: $('font-library-list'),
  fontLibraryEmpty: $('font-library-empty'),
  builtinFontList: $('builtin-font-list'),

  exportSelected: $('export-selected'),
  exportAll: $('export-all'),
  exportBackup: $('export-backup'),
  exportHint: $('export-hint'),
  importFile: $('import-file'),
  importError: $('import-error'),

  autoLoadFonts: $('auto-load-fonts'),
  applyToIframes: $('apply-to-iframes'),
  storageUsage: $('storage-usage'),

  templateDialog: $('template-dialog'),
  templateList: $('template-list'),
  confirmDialog: $('confirm-dialog'),
  confirmTitle: $('confirm-title'),
  confirmBody: $('confirm-body'),
  confirmAccept: $('confirm-accept'),
  importDialog: $('import-dialog'),
  importSummary: $('import-summary'),
  importConflicts: $('import-conflicts'),
  importApply: $('import-apply'),
  ruleTemplate: $('rule-row-template'),
};

const state = {
  profiles: {},
  activeProfileId: null,
  settings: {},
  fontLibrary: [],
  draft: null,
  editorOpen: false,
  exportSelection: new Set(),
  pendingImport: null,
};

let draftKeyCounter = 0;
let confirmHandler = null;

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

/** Send a profile action to the service worker. */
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

/** Apply the state that came back from a profile action. */
function absorb(result) {
  const snapshot = result && result.state;
  if (!snapshot) return;
  state.profiles = snapshot.profiles || {};
  state.activeProfileId = snapshot.activeProfileId || state.activeProfileId;
  state.settings = snapshot.settings || state.settings;
  state.fontLibrary = snapshot.fontLibrary || [];
}

// ---------------------------------------------------------------------------
// Small helpers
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

function showError(node, message) {
  if (!node) return;
  if (message) {
    node.textContent = message;
    node.hidden = false;
  } else {
    node.textContent = '';
    node.hidden = true;
  }
}

function formatDate(value) {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return String(value);
  }
}

function describeFont(fontName) {
  if (!fontName) return 'No default font';
  const builtin = BUILTIN_FONT_FAMILIES.find(
    item => item.name.toLowerCase() === String(fontName).trim().toLowerCase()
  );
  if (builtin) return `${fontName} · ${builtin.source === 'remote' ? 'web font' : 'system font'}`;
  return `${fontName} · custom font`;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

function initTabs() {
  const buttons = Array.from(document.querySelectorAll('.tabs [role="tab"]'));
  for (const button of buttons) {
    button.addEventListener('click', () => activateTab(button.dataset.tab));
    button.addEventListener('keydown', event => {
      const index = buttons.indexOf(button);
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const next = buttons[(index + delta + buttons.length) % buttons.length];
        next.focus();
        activateTab(next.dataset.tab);
      }
    });
  }
}

function activateTab(name) {
  for (const button of document.querySelectorAll('.tabs [role="tab"]')) {
    const active = button.dataset.tab === name;
    button.setAttribute('aria-selected', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.hidden = panel.id !== `tab-${name}`;
  }
  if (name === 'profiles') els.editor.hidden = !state.editorOpen;
}

// ---------------------------------------------------------------------------
// Profile list
// ---------------------------------------------------------------------------

function visibleProfiles() {
  return filterProfiles(state.profiles, {
    query: els.search.value,
    filter: els.filter.value,
    sort: els.sort.value,
  });
}

function renderActiveSummary() {
  const active = state.profiles[state.activeProfileId];
  if (!active) {
    els.activeSummary.textContent = 'No active profile';
    return;
  }
  const ruleCount = (active.rules || []).length;
  els.activeSummary.textContent =
    `Active: ${active.name} · ${describeFont(active.defaultFont)} · ${ruleCount} rule${ruleCount === 1 ? '' : 's'}`;
}

function renderProfileCard(profile) {
  const card = makeEl('article', 'profile-card');
  card.dataset.profileId = profile.id;
  card.dataset.profileName = profile.name;
  if (profile.id === state.activeProfileId) card.dataset.active = 'true';
  if (profile.builtin) card.dataset.builtin = 'true';
  if (profile.favorite) card.dataset.favorite = 'true';

  const badgeRow = makeEl('div', 'profile-badges');
  if (profile.id === state.activeProfileId) badgeRow.appendChild(makeEl('span', 'badge badge-active', 'Active'));
  if (profile.builtin) badgeRow.appendChild(makeEl('span', 'badge badge-builtin', 'Built-in'));
  if (profile.template) badgeRow.appendChild(makeEl('span', 'badge badge-template', 'From template'));

  const heading = makeEl('div', 'profile-heading');
  const icon = makeEl('span', 'profile-icon', profile.icon || '🎨');
  if (profile.color) icon.style.backgroundColor = profile.color;
  heading.appendChild(icon);

  const title = makeEl('div', 'profile-titles');
  const name = makeEl('h3', 'profile-name', profile.name);
  title.appendChild(name);
  if (profile.description) title.appendChild(makeEl('p', 'profile-description', profile.description));
  heading.appendChild(title);
  card.appendChild(heading);

  const meta = makeEl('div', 'profile-meta');
  meta.appendChild(makeEl('span', 'meta-item', describeFont(profile.defaultFont)));
  const ruleCount = (profile.rules || []).length;
  meta.appendChild(
    makeEl('span', 'meta-item', `${ruleCount} rule${ruleCount === 1 ? '' : 's'}`)
  );
  meta.appendChild(makeEl('span', 'meta-item', `Updated ${formatDate(profile.updatedAt)}`));
  card.appendChild(meta);

  if (badgeRow.childNodes.length) card.appendChild(badgeRow);

  const actions = makeEl('div', 'profile-actions');

  const selectLabel = makeEl('label', 'select-label');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'profile-select';
  checkbox.checked = state.exportSelection.has(profile.id);
  checkbox.setAttribute('aria-label', `Select ${profile.name} for export`);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) state.exportSelection.add(profile.id);
    else state.exportSelection.delete(profile.id);
    renderExportHint();
  });
  selectLabel.appendChild(checkbox);
  selectLabel.appendChild(makeEl('span', null, 'Export'));
  if (!profile.builtin) actions.appendChild(selectLabel);

  const favoriteButton = makeEl(
    'button',
    'btn btn-sm btn-secondary',
    profile.favorite ? '★ Favourite' : '☆ Favourite'
  );
  favoriteButton.dataset.action = 'favorite';
  favoriteButton.disabled = !!profile.builtin;
  favoriteButton.setAttribute('aria-pressed', profile.favorite ? 'true' : 'false');
  favoriteButton.addEventListener('click', () => toggleFavorite(profile));
  actions.appendChild(favoriteButton);

  const activateButton = makeEl('button', 'btn btn-sm btn-secondary', 'Activate');
  activateButton.dataset.action = 'activate';
  activateButton.disabled = profile.id === state.activeProfileId;
  activateButton.addEventListener('click', () => activateProfile(profile));
  actions.appendChild(activateButton);

  const editButton = makeEl('button', 'btn btn-sm btn-primary', 'Edit');
  editButton.dataset.action = 'edit';
  editButton.addEventListener('click', () => openEditor(profile));
  actions.appendChild(editButton);

  const duplicateButton = makeEl('button', 'btn btn-sm btn-secondary', 'Duplicate');
  duplicateButton.dataset.action = 'duplicate';
  duplicateButton.addEventListener('click', () => duplicateProfile(profile));
  actions.appendChild(duplicateButton);

  card.appendChild(actions);
  return card;
}

function renderProfiles() {
  const list = visibleProfiles();
  clearNode(els.profilesList);
  for (const profile of list) els.profilesList.appendChild(renderProfileCard(profile));

  const hasProfiles = Object.keys(state.profiles).length > 0;
  const empty = list.length === 0;
  els.profilesEmpty.hidden = !empty;
  els.profilesList.hidden = empty;
  if (empty) {
    if (!hasProfiles) {
      els.profilesEmptyText.textContent = 'No profiles yet. Create one to get started.';
    } else {
      els.profilesEmptyText.textContent = 'No profiles match your search or filter.';
    }
  }
  renderExportHint();
}

function renderExportHint() {
  const count = state.exportSelection.size;
  els.exportHint.textContent = count
    ? `${count} profile${count === 1 ? '' : 's'} selected for export.`
    : 'Select profiles in the Profiles tab to export a subset.';
}

// ---------------------------------------------------------------------------
// Profile actions
// ---------------------------------------------------------------------------

async function toggleFavorite(profile) {
  if (profile.builtin) return;
  try {
    const result = await sendAction('favorite', { id: profile.id, favorite: !profile.favorite });
    absorb(result);
    renderProfiles();
    renderActiveSummary();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function activateProfile(profile) {
  try {
    const result = await sendAction('activate', { id: profile.id });
    absorb(result);
    renderProfiles();
    renderActiveSummary();
    showToast(`“${profile.name}” is now active.`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function duplicateProfile(profile) {
  try {
    const result = await sendAction('duplicate', { id: profile.id });
    absorb(result);
    renderProfiles();
    showToast(`Created “${result.profile.name}”.`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function createProfile(payload) {
  const result = await sendAction('create', payload);
  absorb(result);
  renderProfiles();
  renderActiveSummary();
  return result.profile;
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

function openEditor(profile) {
  state.draft = {
    ...profile,
    rules: (profile.rules || []).map(rule => ({
      clientKey: `k${++draftKeyCounter}`,
      id: rule.id || null,
      hostname: rule.hostname || '',
      font: rule.font || '',
      action: rule.action || RULE_ACTION_FONT,
      enabled: rule.enabled !== false,
      description: rule.description || '',
      isNew: !rule.id,
    })),
  };
  state.editorOpen = true;

  els.editorTitle.textContent = profile.builtin
    ? `Built-in profile: ${profile.name}`
    : `Edit profile: ${profile.name}`;
  els.name.value = profile.name;
  els.description.value = profile.description || '';
  els.icon.value = profile.icon || '🎨';
  els.color.value = profile.color || '#3b82f6';
  els.defaultFont.value = profile.defaultFont || '';
  showError(els.nameError, '');
  showError(els.descriptionError, '');
  showError(els.fontError, '');
  showError(els.rulesError, '');

  const locked = profile.builtin;
  els.name.disabled = locked;
  els.description.disabled = locked;
  els.icon.disabled = locked;
  els.color.disabled = locked;
  els.defaultFont.disabled = locked;
  els.clearDefaultFont.disabled = locked;
  els.addRule.disabled = locked;
  els.deleteProfile.hidden = locked;
  els.resetProfile.hidden = locked;

  renderIconPicker();
  renderColorSwatches();
  renderFontOptions();
  renderDefaultFontPreview();
  renderRules();
  renderTester();

  els.editor.hidden = false;
  els.editor.scrollIntoView({ block: 'start' });
  if (!locked) els.name.focus();
}

function closeEditor() {
  state.editorOpen = false;
  state.draft = null;
  els.editor.hidden = true;
}

function renderIconPicker() {
  clearNode(els.iconPicker);
  for (const icon of ICON_CHOICES) {
    const button = makeEl('button', 'icon-choice', icon);
    button.type = 'button';
    button.dataset.icon = icon;
    button.setAttribute('aria-label', `Use icon ${icon}`);
    button.addEventListener('click', () => {
      els.icon.value = icon;
      if (state.draft) state.draft.icon = icon;
    });
    els.iconPicker.appendChild(button);
  }
}

function renderColorSwatches() {
  clearNode(els.colorSwatches);
  for (const color of COLOR_CHOICES) {
    const button = makeEl('button', 'color-swatch');
    button.type = 'button';
    button.dataset.color = color;
    button.style.backgroundColor = color;
    button.setAttribute('aria-label', `Use colour ${color}`);
    button.addEventListener('click', () => {
      els.color.value = color;
      if (state.draft) state.draft.color = color;
    });
    els.colorSwatches.appendChild(button);
  }
}

function renderFontOptions() {
  clearNode(els.fontOptions);
  const names = [
    ...BUILTIN_FONT_FAMILIES.map(font => font.name),
    ...state.fontLibrary.map(entry => entry.name),
  ];
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    els.fontOptions.appendChild(option);
  }
}

function renderDefaultFontPreview() {
  const font = els.defaultFont.value.trim();
  clearNode(els.defaultFontPreview);
  els.defaultFontPreview.style.fontFamily = font || 'inherit';
  els.defaultFontHint.textContent = font
    ? describeFont(font)
    : 'No default font — sites keep their own font unless a rule applies.';
  els.defaultFontPreview.textContent = font
    ? 'The quick brown fox jumps over the lazy dog — ۱۲۳۴۵۶۷۸۹۰'
    : 'Font preview';
}

function newDraftRule(patch = {}) {
  return {
    clientKey: `k${++draftKeyCounter}`,
    id: patch.id || null,
    hostname: patch.hostname || '',
    font: patch.font || '',
    action: patch.action || RULE_ACTION_FONT,
    enabled: patch.enabled !== false,
    description: patch.description || '',
    isNew: !patch.id,
  };
}

function renderRules() {
  clearNode(els.rulesContainer);
  if (!state.draft) return;

  const rules = state.draft.rules;
  if (!rules.length) {
    const empty = makeEl('p', 'rules-empty', 'No website rules yet. Add one to override the default font for a site.');
    els.rulesContainer.appendChild(empty);
  }

  rules.forEach((rule, index) => {
    const fragment = els.ruleTemplate.content.cloneNode(true);
    const row = fragment.querySelector('.rule-row');
    row.dataset.clientKey = rule.clientKey;
    row.dataset.ruleIndex = String(index);
    if (rule.id) row.dataset.ruleId = rule.id;

    const hostnameInput = row.querySelector('.rule-hostname');
    const actionSelect = row.querySelector('.rule-action');
    const fontInput = row.querySelector('.rule-font');
    const descriptionInput = row.querySelector('.rule-description');
    const enabledBox = row.querySelector('.rule-enabled-box');
    const errorNode = row.querySelector('.rule-error');

    hostnameInput.value = rule.hostname;
    actionSelect.value = rule.action;
    fontInput.value = rule.font;
    descriptionInput.value = rule.description || '';
    enabledBox.checked = rule.enabled !== false;

    const syncFontVisibility = () => {
      fontInput.disabled = actionSelect.value === RULE_ACTION_DISABLE;
      if (actionSelect.value === RULE_ACTION_DISABLE) fontInput.value = '';
    };
    syncFontVisibility();

    hostnameInput.addEventListener('input', () => {
      rule.hostname = hostnameInput.value;
      showError(errorNode, '');
    });
    hostnameInput.addEventListener('blur', () => {
      const raw = hostnameInput.value.trim();
      if (!raw) return;
      try {
        const normalized = normalizeHostnamePattern(raw);
        hostnameInput.value = normalized;
        rule.hostname = normalized;
        showError(errorNode, '');
      } catch (err) {
        showError(errorNode, err.message);
      }
    });
    actionSelect.addEventListener('change', () => {
      rule.action = actionSelect.value;
      syncFontVisibility();
      renderRuleSummary();
    });
    fontInput.addEventListener('input', () => {
      rule.font = fontInput.value;
    });
    descriptionInput.addEventListener('input', () => {
      rule.description = descriptionInput.value;
    });
    enabledBox.addEventListener('change', () => {
      rule.enabled = enabledBox.checked;
      renderRuleSummary();
    });

    row.querySelector('.rule-up').addEventListener('click', () => moveRule(index, -1));
    row.querySelector('.rule-down').addEventListener('click', () => moveRule(index, 1));
    row.querySelector('.rule-duplicate').addEventListener('click', () => {
      const copy = newDraftRule({
        hostname: rule.hostname,
        font: rule.font,
        action: rule.action,
        enabled: rule.enabled,
        description: rule.description,
      });
      state.draft.rules.splice(index + 1, 0, copy);
      renderRules();
    });
    row.querySelector('.rule-delete').addEventListener('click', () => {
      state.draft.rules.splice(index, 1);
      renderRules();
    });

    els.rulesContainer.appendChild(fragment);
  });

  renderRuleSummary();
}

function moveRule(index, delta) {
  const rules = state.draft.rules;
  const target = index + delta;
  if (target < 0 || target >= rules.length) return;
  const [rule] = rules.splice(index, 1);
  rules.splice(target, 0, rule);
  renderRules();
}

function renderRuleSummary() {
  if (!state.draft) return;
  const rules = state.draft.rules;
  const enabled = rules.filter(rule => rule.enabled !== false).length;
  els.rulesSummary.textContent = `${rules.length} rule${rules.length === 1 ? '' : 's'} (${enabled} enabled)`;

  const overlaps = findOverlappingRules({
    ...state.draft,
    rules: rules.map(rule => ({
      hostname: rule.hostname,
      enabled: rule.enabled !== false,
    })),
  });
  clearNode(els.conflicts);
  if (!overlaps.length) {
    els.conflicts.hidden = true;
    return;
  }
  els.conflicts.hidden = false;
  els.conflicts.appendChild(makeEl('strong', null, 'Overlapping rules'));
  const list = makeEl('ul', 'conflict-list');
  for (const overlap of overlaps) {
    const kind = overlap.kind === 'duplicate' ? 'duplicate' : 'overlapping';
    list.appendChild(
      makeEl('li', null, `“${overlap.a.hostname}” and “${overlap.b.hostname}” are ${kind}.`)
    );
  }
  els.conflicts.appendChild(list);
  els.conflicts.appendChild(
    makeEl(
      'p',
      'hint',
      'The more specific rule always wins: an exact hostname beats a wildcard, and a wildcard beats a parent domain.'
    )
  );
}

// ---------------------------------------------------------------------------
// Rule tester
// ---------------------------------------------------------------------------

function renderTester() {
  clearNode(els.testerResult);
  const hostname = els.testerHostname.value.trim();
  if (!hostname) {
    els.testerResult.appendChild(makeEl('p', 'hint', 'Enter a hostname to see which rule applies.'));
    return;
  }

  let normalized = hostname.toLowerCase();
  try {
    normalized = normalizeHostnamePattern(hostname);
  } catch (err) {
    els.testerResult.appendChild(makeEl('p', 'error-text', err.message));
    return;
  }

  // The very same function the service worker uses to pick a font.
  const resolution = resolveRuleForHostname(state.draft, normalized);
  const font = resolution.matched ? resolution.font : state.draft.defaultFont;

  const box = makeEl('div', 'tester-box');
  box.dataset.matched = resolution.matched ? 'true' : 'false';
  box.dataset.disabled = resolution.disabled ? 'true' : 'false';
  box.appendChild(makeEl('p', 'tester-host', `Hostname: ${normalized}`));
  box.appendChild(makeEl('p', 'tester-reason', resolution.reason));
  const fontLine = makeEl('p', 'tester-font');
  fontLine.dataset.font = font || '';
  fontLine.textContent = resolution.disabled
    ? 'Font styling is disabled for this site.'
    : font
      ? `Applied font: ${font}`
      : 'No font is applied — the site keeps its own font.';
  box.appendChild(fontLine);
  els.testerResult.appendChild(box);
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

function validateDraft() {
  let ok = true;
  showError(els.nameError, '');
  showError(els.descriptionError, '');
  showError(els.fontError, '');
  showError(els.rulesError, '');

  const name = els.name.value.trim();
  if (!name) {
    showError(els.nameError, 'A profile name is required.');
    ok = false;
  } else if (name.length > 50) {
    showError(els.nameError, 'The name must be 50 characters or fewer.');
    ok = false;
  } else {
    const clash = Object.values(state.profiles).find(
      profile =>
        profile.id !== state.draft.id &&
        profile.name.trim().toLowerCase() === name.toLowerCase()
    );
    if (clash) {
      showError(els.nameError, `A profile called “${clash.name}” already exists.`);
      ok = false;
    }
  }

  if (els.description.value.length > 200) {
    showError(els.descriptionError, 'The description must be 200 characters or fewer.');
    ok = false;
  }

  const font = els.defaultFont.value.trim();
  try {
    validateFontFamily(font, 'Default font');
  } catch (err) {
    showError(els.fontError, err.message);
    ok = false;
  }

  const seen = new Set();
  let ruleError = '';
  for (const rule of state.draft.rules) {
    const raw = (rule.hostname || '').trim();
    if (!raw) {
      ruleError = 'Every rule needs a hostname.';
      break;
    }
    let normalized;
    try {
      normalized = normalizeHostnamePattern(raw);
    } catch (err) {
      ruleError = err.message;
      break;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      ruleError = `The hostname “${normalized}” is used by more than one rule.`;
      break;
    }
    seen.add(key);
    if (rule.action === RULE_ACTION_FONT) {
      try {
        validateFontFamily(rule.font || '', 'Rule font');
      } catch (err) {
        ruleError = err.message;
        break;
      }
    }
  }
  if (ruleError) {
    showError(els.rulesError, ruleError);
    ok = false;
  }

  return ok;
}

async function saveProfile(event) {
  event.preventDefault();
  if (!state.draft) return;
  if (!validateDraft()) return;

  const rules = state.draft.rules.map(rule => ({
    ...(rule.id ? { id: rule.id } : {}),
    hostname: rule.hostname.trim(),
    font: rule.action === RULE_ACTION_DISABLE ? '' : rule.font.trim(),
    action: rule.action,
    enabled: rule.enabled !== false,
    description: rule.description || '',
  }));

  const patch = {
    name: els.name.value.trim(),
    description: els.description.value.trim(),
    icon: els.icon.value.trim() || '🎨',
    color: els.color.value,
    defaultFont: els.defaultFont.value.trim(),
    rules,
  };

  try {
    const result = await sendAction('update', { id: state.draft.id, patch });
    absorb(result);
    closeEditor();
    renderProfiles();
    renderActiveSummary();
    showToast('Profile saved.');
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// Delete & reset
// ---------------------------------------------------------------------------

function openConfirm(title, bodyNodes, acceptLabel, handler) {
  els.confirmTitle.textContent = title;
  clearNode(els.confirmBody);
  for (const node of bodyNodes) els.confirmBody.appendChild(node);
  els.confirmAccept.textContent = acceptLabel;
  confirmHandler = handler;
  els.confirmDialog.showModal();
}

async function deleteProfile(profile) {
  const isActive = profile.id === state.activeProfileId;
  const body = [makeEl('p', null, `Delete “${profile.name}”? This cannot be undone.`)];

  let select = null;
  if (isActive) {
    const others = Object.values(state.profiles).filter(item => item.id !== profile.id);
    body.push(
      makeEl(
        'p',
        'dialog-warning',
        'This profile is active. Choose the profile that should become active instead.'
      )
    );
    const label = makeEl('label', 'field-label', 'Replacement profile');
    select = document.createElement('select');
    select.id = 'replacement-profile';
    select.className = 'replacement-select';
    for (const other of others) {
      const option = document.createElement('option');
      option.value = other.id;
      option.textContent = other.name;
      select.appendChild(option);
    }
    label.appendChild(select);
    body.push(label);
  }

  openConfirm(
    'Delete profile',
    body,
    'Delete',
    async () => {
      const replacementId = isActive && select ? select.value : undefined;
      try {
        const result = await sendAction('delete', { id: profile.id, replacementId });
        absorb(result);
        if (state.editorOpen && state.draft && state.draft.id === profile.id) closeEditor();
        renderProfiles();
        renderActiveSummary();
        showToast(`Deleted “${profile.name}”.`);
      } catch (err) {
        showToast(err.message, true);
      }
    }
  );
}

function resetProfile(profile) {
  const body = [
    makeEl('p', null, `Reset “${profile.name}” to its initial configuration?`),
    makeEl(
      'p',
      'dialog-warning',
      'This removes the description, the default font and every website rule, and restores the default icon and colour. The name and the favourite state are kept.'
    ),
  ];
  openConfirm('Reset profile', body, 'Reset', async () => {
    try {
      const result = await sendAction('reset', { id: profile.id });
      absorb(result);
      closeEditor();
      renderProfiles();
      renderActiveSummary();
      showToast(`“${profile.name}” was reset.`);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

function renderTemplates() {
  clearNode(els.templateList);
  for (const template of PROFILE_TEMPLATES) {
    const card = makeEl('div', 'template-card');
    card.dataset.templateId = template.id;

    const heading = makeEl('div', 'template-heading');
    const icon = makeEl('span', 'profile-icon', template.icon);
    icon.style.backgroundColor = template.color;
    heading.appendChild(icon);
    const titles = makeEl('div', 'profile-titles');
    titles.appendChild(makeEl('h3', 'profile-name', template.name));
    titles.appendChild(makeEl('p', 'profile-description', template.description));
    heading.appendChild(titles);
    card.appendChild(heading);

    card.appendChild(makeEl('p', 'meta-item', `Default font: ${describeFont(template.defaultFont)}`));

    const button = makeEl('button', 'btn btn-sm btn-primary', 'Create profile');
    button.dataset.action = 'create-from-template';
    button.addEventListener('click', async () => {
      try {
        const profile = await createProfile({
          name: uniqueTemplateName(template.name),
          description: template.description,
          defaultFont: template.defaultFont,
          icon: template.icon,
          color: template.color,
          template: template.id,
          rules: [],
        });
        els.templateDialog.close();
        showToast(`Created “${profile.name}”.`);
        openEditor(state.profiles[profile.id]);
      } catch (err) {
        showToast(err.message, true);
      }
    });
    card.appendChild(button);
    els.templateList.appendChild(card);
  }
}

function uniqueTemplateName(base) {
  const taken = new Set(Object.values(state.profiles).map(profile => profile.name.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} ${Date.now()}`;
}

// ---------------------------------------------------------------------------
// Font library
// ---------------------------------------------------------------------------

function renderFonts() {
  clearNode(els.fontLibraryList);
  clearNode(els.builtinFontList);

  const library = state.fontLibrary;
  els.fontLibraryEmpty.hidden = library.length > 0;
  els.fontLibraryList.hidden = library.length === 0;

  for (const entry of library) {
    const item = makeEl('li', 'font-entry');
    item.dataset.fontId = entry.id;

    const preview = makeEl('span', 'font-preview-sample', 'Aa Bb Cc ۱۲۳');
    preview.style.fontFamily = entry.name;
    item.appendChild(preview);

    const label = makeEl('span', 'font-entry-name', entry.name);
    item.appendChild(label);
    item.appendChild(makeEl('span', 'badge badge-source', 'system font'));

    const renameButton = makeEl('button', 'btn btn-sm btn-secondary', 'Rename');
    renameButton.dataset.action = 'rename-font';
    renameButton.addEventListener('click', async () => {
      const next = window.prompt('New font name:', entry.name);
      if (next === null) return;
      try {
        const result = await sendAction('font:rename', { id: entry.id, name: next });
        absorb(result);
        renderFonts();
        renderFontOptions();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    item.appendChild(renameButton);

    const deleteButton = makeEl('button', 'btn btn-sm btn-danger', 'Remove');
    deleteButton.dataset.action = 'delete-font';
    deleteButton.addEventListener('click', async () => {
      try {
        const result = await sendAction('font:delete', { id: entry.id });
        absorb(result);
        renderFonts();
        renderFontOptions();
      } catch (err) {
        showToast(err.message, true);
      }
    });
    item.appendChild(deleteButton);

    els.fontLibraryList.appendChild(item);
  }

  for (const font of BUILTIN_FONT_FAMILIES) {
    const item = makeEl('li', 'font-entry');
    item.dataset.fontName = font.name;
    const preview = makeEl('span', 'font-preview-sample', 'Aa Bb Cc ۱۲۳');
    preview.style.fontFamily = font.name;
    item.appendChild(preview);
    item.appendChild(makeEl('span', 'font-entry-name', font.name));
    item.appendChild(
      makeEl(
        'span',
        'badge badge-source',
        font.source === 'remote' ? 'web font — downloaded' : 'system font — must be installed'
      )
    );
    els.builtinFontList.appendChild(item);
  }
}

async function addFont(event) {
  event.preventDefault();
  showError(els.fontAddError, '');
  const name = els.newFontName.value.trim();
  if (!name) {
    showError(els.fontAddError, 'A font name is required.');
    return;
  }
  if (name.length > MAX_FONT_FAMILY_LENGTH) {
    showError(els.fontAddError, `The font name must be ${MAX_FONT_FAMILY_LENGTH} characters or fewer.`);
    return;
  }
  try {
    validateFontFamily(name, 'Font name');
  } catch (err) {
    showError(els.fontAddError, err.message);
    return;
  }
  try {
    const result = await sendAction('font:add', { name });
    absorb(result);
    els.newFontName.value = '';
    renderFonts();
    renderFontOptions();
    showToast(`Added “${name}” to the font library.`);
  } catch (err) {
    showError(els.fontAddError, err.message);
  }
}

// ---------------------------------------------------------------------------
// Import & export
// ---------------------------------------------------------------------------

function downloadJson(payload, filename) {
  const text = JSON.stringify(payload, null, 2);
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function exportProfiles(ids, includeBackup, label) {
  try {
    const result = await sendAction('export', { ids, includeBackup });
    const payload = result.payload;
    const stamp = new Date().toISOString().slice(0, 10);
    downloadJson(payload, `font-changer-${label}-${stamp}.json`);
    showToast('Export downloaded.');
  } catch (err) {
    showToast(err.message, true);
  }
}

async function handleImportFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  showError(els.importError, '');
  if (!file) return;

  if (file.size > 100 * 1024) {
    showError(els.importError, 'That file is too large (the limit is 100 KB).');
    return;
  }

  let parsed;
  try {
    const text = await file.text();
    parsed = JSON.parse(text);
  } catch (err) {
    showError(els.importError, `That file is not valid JSON: ${err.message}`);
    return;
  }

  let preview;
  try {
    preview = await sendAction('import:preview', { payload: parsed });
  } catch (err) {
    showError(els.importError, err.message);
    return;
  }

  state.pendingImport = { payload: parsed, preview };
  renderImportPreview(preview);
  els.importDialog.showModal();
}

function renderImportPreview(preview) {
  const incoming = preview.profiles || {};
  const entries = Object.values(incoming);
  clearNode(els.importConflicts);

  els.importSummary.textContent =
    `This file contains ${entries.length} profile${entries.length === 1 ? '' : 's'}` +
    (preview.isBackup ? ' plus your settings, font library and active profile.' : '.');

  const table = makeEl('table', 'import-table');
  const head = makeEl('thead');
  const headRow = makeEl('tr');
  for (const label of ['Profile', 'Status', 'Action']) {
    headRow.appendChild(makeEl('th', null, label));
  }
  head.appendChild(headRow);
  table.appendChild(head);

  const body = makeEl('tbody');
  const conflicts = new Map((preview.conflicts || []).map(item => [item.id, item]));

  for (const profile of entries) {
    const row = makeEl('tr');
    row.dataset.importId = profile.id;
    row.appendChild(makeEl('td', null, profile.name));

    const conflict = conflicts.get(profile.id);
    let status;
    if (profile.builtin || profile.id === 'disabled' || profile.id === 'default') {
      status = 'Built-in — protected';
    } else if (conflict && conflict.conflict === 'id') {
      status = 'Same id as an existing profile';
    } else if (conflict && conflict.conflict === 'name') {
      status = 'Same name as an existing profile';
    } else {
      status = 'New';
    }
    const statusCell = makeEl('td', null, status);
    statusCell.dataset.status = conflict && conflict.conflict ? conflict.conflict : 'none';
    row.appendChild(statusCell);

    const actionCell = makeEl('td');
    const select = document.createElement('select');
    select.className = 'import-resolution';
    select.dataset.importId = profile.id;
    const options = [
      [CONFLICT_SKIP, 'Skip'],
      [CONFLICT_RENAME, 'Rename'],
      [CONFLICT_REPLACE, 'Replace'],
    ];
    for (const [value, label] of options) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = conflict && conflict.conflict ? CONFLICT_SKIP : CONFLICT_REPLACE;
    if (profile.builtin || profile.id === 'disabled' || profile.id === 'default') {
      select.disabled = true;
      select.value = CONFLICT_SKIP;
    }
    actionCell.appendChild(select);
    row.appendChild(actionCell);

    body.appendChild(row);
  }
  table.appendChild(body);
  els.importConflicts.appendChild(table);

  const note = makeEl(
    'p',
    'hint',
    'Built-in profiles are never overwritten. Nothing is written until you press Import.'
  );
  els.importConflicts.appendChild(note);
}

async function applyImport() {
  if (!state.pendingImport) return;
  const resolutions = {};
  for (const select of els.importConflicts.querySelectorAll('.import-resolution')) {
    resolutions[select.dataset.importId] = select.value;
  }
  try {
    const result = await sendAction('import:apply', {
      payload: state.pendingImport.payload,
      resolutions,
    });
    absorb(result);
    els.importDialog.close();
    state.pendingImport = null;
    renderProfiles();
    renderActiveSummary();
    renderFonts();
    renderFontOptions();
    const report = result.report || {};
    const imported = (report.imported || []).length;
    const skipped = (report.skipped || []).length;
    const replaced = (report.replaced || []).length;
    const renamed = (report.renamed || []).length;
    showToast(
      `Imported ${imported} profile${imported === 1 ? '' : 's'}` +
      (replaced ? `, replaced ${replaced}` : '') +
      (renamed ? `, renamed ${renamed}` : '') +
      (skipped ? `, skipped ${skipped}` : '') +
      '.'
    );
  } catch (err) {
    showError(els.importError, err.message);
    els.importDialog.close();
  }
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

let toastTimer = null;

function showToast(message, isError = false) {
  let toast = document.getElementById('toast');
  if (!toast) {
    toast = makeEl('div', 'toast');
    toast.id = 'toast';
    toast.setAttribute('role', 'status');
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.dataset.error = isError ? 'true' : 'false';
  toast.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 4000);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function renderSettings() {
  els.autoLoadFonts.checked = !!state.settings.autoLoadFonts;
  els.applyToIframes.checked = !!state.settings.applyToIframes;
  const bytes = JSON.stringify(state.profiles).length;
  els.storageUsage.textContent = `Profiles currently use about ${bytes} bytes of the 100 KB sync quota.`;
}

async function updateSetting(key, value) {
  try {
    const result = await sendAction('settings:update', { settings: { [key]: value } });
    absorb(result);
    renderSettings();
  } catch (err) {
    showToast(err.message, true);
    renderSettings();
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function bindEvents() {
  els.search.addEventListener('input', renderProfiles);
  els.filter.addEventListener('change', renderProfiles);
  els.sort.addEventListener('change', renderProfiles);

  els.addProfile.addEventListener('click', async () => {
    const name = window.prompt('Name for the new profile:', 'New profile');
    if (name === null) return;
    try {
      const profile = await createProfile({ name: name.trim() });
      showToast(`Created “${profile.name}”.`);
      openEditor(state.profiles[profile.id]);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  els.addFromTemplate.addEventListener('click', () => {
    renderTemplates();
    els.templateDialog.showModal();
  });

  els.emptyCreate.addEventListener('click', () => els.addProfile.click());

  els.form.addEventListener('submit', saveProfile);
  els.cancelEdit.addEventListener('click', closeEditor);
  els.closeEditor.addEventListener('click', closeEditor);

  els.name.addEventListener('input', () => showError(els.nameError, ''));
  els.description.addEventListener('input', () => showError(els.descriptionError, ''));
  els.icon.addEventListener('input', () => {
    if (state.draft) state.draft.icon = els.icon.value;
  });
  els.color.addEventListener('input', () => {
    if (state.draft) state.draft.color = els.color.value;
  });
  els.defaultFont.addEventListener('input', () => {
    showError(els.fontError, '');
    renderDefaultFontPreview();
  });
  els.clearDefaultFont.addEventListener('click', () => {
    els.defaultFont.value = '';
    renderDefaultFontPreview();
  });

  els.addRule.addEventListener('click', () => {
    if (!state.draft) return;
    state.draft.rules.push(newDraftRule());
    renderRules();
  });

  els.testerHostname.addEventListener('input', renderTester);
  els.runTester.addEventListener('click', renderTester);

  els.deleteProfile.addEventListener('click', () => {
    if (state.draft) deleteProfile(state.draft);
  });
  els.resetProfile.addEventListener('click', () => {
    if (state.draft) resetProfile(state.draft);
  });

  els.fontAddForm.addEventListener('submit', addFont);

  els.exportSelected.addEventListener('click', () => {
    const ids = Array.from(state.exportSelection);
    if (!ids.length) {
      showToast('Select at least one profile first.', true);
      return;
    }
    exportProfiles(ids, false, 'profiles');
  });
  els.exportAll.addEventListener('click', () => exportProfiles(null, false, 'all-profiles'));
  els.exportBackup.addEventListener('click', () => exportProfiles(null, true, 'backup'));
  els.importFile.addEventListener('change', handleImportFile);
  els.importApply.addEventListener('click', applyImport);

  els.autoLoadFonts.addEventListener('change', () =>
    updateSetting('autoLoadFonts', els.autoLoadFonts.checked)
  );
  els.applyToIframes.addEventListener('change', () =>
    updateSetting('applyToIframes', els.applyToIframes.checked)
  );

  els.confirmAccept.addEventListener('click', () => {
    els.confirmDialog.close();
    if (confirmHandler) {
      const handler = confirmHandler;
      confirmHandler = null;
      handler();
    }
  });

  for (const button of document.querySelectorAll('[data-close-dialog]')) {
    button.addEventListener('click', () => {
      const dialog = $(button.dataset.closeDialog);
      if (dialog) dialog.close();
    });
  }
}

/**
 * Re-read the state from the service worker and repaint every view.
 *
 * This is used when the configuration changes underneath the page — for
 * instance when another device synchronises a change — so that the Options
 * page never shows a stale profile list.
 */
async function refresh() {
  const result = await sendAction('state');
  absorb(result);

  // A profile that is being edited may have been removed by the change that
  // triggered the refresh. Closing the editor is better than leaving a
  // dangling draft behind, but an existing draft is never overwritten: the
  // editor keeps the text the user has typed so far.
  if (state.draft && !state.profiles[state.draft.id]) {
    closeEditor();
    showToast('The profile you were editing no longer exists.');
  }

  renderProfiles();
  renderActiveSummary();
  renderFonts();
  renderFontOptions();
  renderSettings();
}

async function boot() {
  initTabs();
  bindEvents();
  try {
    const result = await sendAction('state');
    absorb(result);
  } catch (err) {
    els.activeSummary.textContent = `Could not load the configuration: ${err.message}`;
    return;
  }
  renderProfiles();
  renderActiveSummary();
  renderFonts();
  renderFontOptions();
  renderSettings();
  activateTab('profiles');
}

// Keep the Options page in step with synchronised changes. The service
// worker reloads its own state first, so asking it is enough.
const SYNCED_KEYS = new Set([
  'fontChangerProfiles',
  'fontChangerActiveProfile',
  'fontChangerSettings',
  'fontChangerFontLibrary',
]);

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'sync') return;
  const touched = Object.keys(changes || {});
  const relevant = touched.some(
    (key) => SYNCED_KEYS.has(key) || key.startsWith('fontChangerProfiles:')
  );
  if (!relevant) return;
  refresh().catch((err) => {
    console.warn('Font Changer: could not refresh after a storage change:', err);
  });
});

boot();
