'use strict';

const t = window.voiceRoomI18n.t;

const elements = {
  closeButton: document.querySelector('#screenSourceClose'),
  empty: document.querySelector('#screenSourceEmpty'),
  emptyAction: document.querySelector('#screenSourceEmptyAction'),
  emptyText: document.querySelector('#screenSourceEmptyText'),
  emptyTitle: document.querySelector('#screenSourceEmptyTitle'),
  modeGroup: document.querySelector('#screenModeGroup'),
  options: document.querySelector('#screenSourceOptions'),
  qualityGroup: document.querySelector('#screenQualityGroup'),
  screensTab: document.querySelector('#screenSourceScreensTab'),
  soundGroup: document.querySelector('#screenSoundGroup'),
  startButton: document.querySelector('#screenSourceStart'),
  tabpanel: document.querySelector('#screenSourceTabpanel'),
  tabs: document.querySelector('#screenSourceTabs'),
  windowsTab: document.querySelector('#screenSourceWindowsTab')
};

const ARROW_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

const sourceButtons = new Map();
let cachedGridColumnCount = 1;

const fallbackState = {
  appAudioSupported: true,
  defaultFpsId: '30',
  defaultQualityId: 'balanced',
  defaultStreamAudioEnabled: true,
  sources: [
    { id: 'screen:1:0', name: t('entireScreen'), thumbnail: '', type: 'screen' },
    { id: 'window:1:0', name: 'Cursor - VoiceRoom', thumbnail: '', type: 'window' },
    { id: 'window:2:0', name: 'voiceroom.ru', thumbnail: '', type: 'window' },
    { id: 'window:3:0', name: 'Telegram', thumbnail: '', type: 'window' }
  ]
};

const state = {
  appAudioSupported: false,
  streamAudioSupported: true,
  portal: false,
  // The chosen window was closed before start; shown instead of the list.
  gone: false,
  mode: 'games',       // 'games' (30fps) | 'text' (5fps)
  // "No sound" is shared by both tabs; the other choices are kept per tab.
  muted: false,
  qualityId: 'balanced', // 'balanced' (SD/720p) | 'high' (HD/1080p)
  selectedSourceId: '',
  soundByType: { screen: 'all', window: 'all' },
  sourceType: 'screen',
  sources: [],
  startFailed: false,
  submitting: false
};

init().catch((error) => {
  showInitError(error);
});

function assertPickerElements() {
  for (const [name, element] of Object.entries(elements)) {
    if (!element) {
      throw new Error(`Missing picker element: ${name}`);
    }
  }
}

function showInitError(error) {
  console.error(error);
  if (elements.options) {
    elements.options.hidden = false;
    if (elements.empty) elements.empty.hidden = true;
    elements.options.textContent = t('pickerError');
    elements.options.setAttribute('role', 'alert');
  }
  if (elements.startButton) elements.startButton.disabled = true;
}

async function init() {
  assertPickerElements();

  const pickerState = await getPickerState();
  state.appAudioSupported = pickerState.appAudioSupported === true;
  state.streamAudioSupported = pickerState.streamAudioSupported !== false;
  state.portal = pickerState.portal === true;
  if (state.portal) {
    elements.tabs.hidden = true;
    document.querySelector('#pickerTitle').textContent = t('pickerOptionsTitle');
    document.querySelector('.screen-picker-shell').classList.add('screen-picker-shell--portal');
    elements.tabpanel.hidden = true;
  }
  elements.soundGroup.hidden = !state.streamAudioSupported;
  state.qualityId = pickerState.defaultQualityId === 'high' ? 'high' : 'balanced';
  state.mode = pickerState.defaultFpsId === '5' ? 'text' : 'games';
  state.muted = !state.streamAudioSupported || pickerState.defaultStreamAudioEnabled === false;
  state.soundByType = { screen: 'all', window: state.appAudioSupported ? 'window' : 'all' };
  state.sources = pickerState.sources || [];
  state.sourceType = state.sources.some((source) => source.type === 'screen') ? 'screen' : 'window';
  state.selectedSourceId = firstSourceId(state.sourceType);

  bindSegment(elements.tabs, setSourceType);
  bindSegment(elements.modeGroup, setMode);
  bindSegment(elements.qualityGroup, setQuality);
  bindSegment(elements.soundGroup, setSound);

  elements.closeButton.addEventListener('click', cancelPicker);
  elements.startButton.addEventListener('click', submitSelection);
  elements.emptyAction.addEventListener('click', runEmptyAction);
  elements.options.addEventListener('keydown', handleSourceGridKeydown);

  document.addEventListener('keydown', handleDocumentKeydown);
  document.addEventListener('pointerdown', (event) => {
    if (event.target?.classList?.contains('screen-picker-shell')) cancelPicker();
  });
  window.addEventListener('resize', updateGridColumnCount);

  render();
}

async function getPickerState() {
  if (!window.voiceRoomScreenPicker?.getState) return fallbackState;
  return window.voiceRoomScreenPicker.getState();
}

// Segments (tabs and radio groups) with a roving tabindex: one stop for Tab,
// arrows move the choice.
function segmentItems(group) {
  return [...group.querySelectorAll('button')];
}

function bindSegment(group, onChange) {
  const isTabs = group.getAttribute('role') === 'tablist';
  for (const item of segmentItems(group)) {
    item.addEventListener('click', () => onChange(item.dataset.value));
  }

  group.addEventListener('keydown', (event) => {
    const keys = isTabs ? ['ArrowLeft', 'ArrowRight'] : ARROW_KEYS;
    if (!keys.includes(event.key) && event.key !== 'Home' && event.key !== 'End') return;

    const items = segmentItems(group).filter((item) => !item.hidden && !item.disabled);
    const index = items.indexOf(event.target);
    if (index === -1) return;

    let next = index;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
    else next = (index + 1) % items.length;

    event.preventDefault();
    onChange(items[next].dataset.value);
    items[next].focus();
  });
}

function setSegmentValue(group, value) {
  const isTabs = group.getAttribute('role') === 'tablist';
  for (const item of segmentItems(group)) {
    const selected = item.dataset.value === value;
    item.setAttribute(isTabs ? 'aria-selected' : 'aria-checked', String(selected));
    item.tabIndex = selected ? 0 : -1;
  }
}

function firstSourceId(type) {
  return state.sources.find((source) => source.type === type)?.id || '';
}

function setSourceType(type) {
  if (state.sourceType === type) return;
  state.sourceType = type;
  state.gone = false;
  state.selectedSourceId = firstSourceId(type);
  render();
}

function setMode(mode) {
  state.mode = mode === 'text' ? 'text' : 'games';
  refreshFooter();
}

function setQuality(qualityId) {
  state.qualityId = qualityId === 'high' ? 'high' : 'balanced';
  refreshFooter();
}

function setSound(sound) {
  if (sound === 'none') {
    state.muted = true;
  } else {
    state.muted = false;
    state.soundByType[state.sourceType] = sound;
  }
  refreshFooter();
}

// What the footer shows for the open tab. Window sound exists only for a window
// share on a platform that can capture one app.
function currentSound() {
  if (state.muted) return 'none';
  if (state.sourceType === 'window' && state.appAudioSupported && state.soundByType.window === 'window') return 'window';
  return 'all';
}

function refreshFooter() {
  setSegmentValue(elements.modeGroup, state.mode);
  setSegmentValue(elements.qualityGroup, state.qualityId);
  // Sharp mode keeps the source resolution, so the quality choice does not apply.
  elements.qualityGroup.hidden = state.mode === 'text';

  const windowSound = elements.soundGroup.querySelector('[data-value="window"]');
  if (windowSound) windowSound.hidden = !(state.sourceType === 'window' && state.appAudioSupported);
  setSegmentValue(elements.soundGroup, currentSound());
}

function refreshTabs() {
  setSegmentValue(elements.tabs, state.sourceType);
  elements.tabpanel.setAttribute('aria-labelledby', state.sourceType === 'screen' ? 'screenSourceScreensTab' : 'screenSourceWindowsTab');
  elements.screensTab.disabled = !hasSources('screen');
}

function hasSources(type) {
  return state.sources.some((source) => source.type === type);
}

function render() {
  if (state.sourceType === 'screen' && !hasSources('screen')) {
    state.sourceType = 'window';
    state.selectedSourceId = firstSourceId('window');
  }

  if (!state.portal) {
    refreshTabs();
    renderSources();
    renderEmptyState();
  }
  refreshFooter();
  updateStartButton();
}

// Without anything to pick, or when the chosen window has just closed, the list
// gives way to a message with the one action that helps.
function getEmptyKind() {
  if (state.gone) return 'gone';
  if (!getVisibleSources().length) return 'empty';
  return '';
}

function renderEmptyState() {
  const kind = getEmptyKind();
  elements.options.hidden = kind !== '';
  elements.empty.hidden = kind === '';
  if (!kind) return;

  const gone = kind === 'gone';
  elements.empty.dataset.kind = kind;
  elements.emptyTitle.textContent = t(gone ? 'sourceClosedTitle' : 'noWindowsTitle');
  elements.emptyText.textContent = t(gone ? 'sourceClosedText' : 'noWindowsText');
  elements.emptyAction.textContent = t(gone ? 'refreshList' : 'showScreen');
  elements.emptyAction.hidden = !gone && !hasSources('screen');
}

function runEmptyAction() {
  if (elements.empty.dataset.kind === 'gone') {
    refreshSources();
    return;
  }
  setSourceType('screen');
  elements.screensTab.focus();
}

async function refreshSources() {
  if (state.portal || !window.voiceRoomScreenPicker?.refresh) return;
  elements.emptyAction.disabled = true;
  try {
    const next = await window.voiceRoomScreenPicker.refresh();
    state.sources = next?.sources || [];
    state.gone = false;
    if (!state.sources.some((source) => source.id === state.selectedSourceId && source.type === state.sourceType)) {
      state.selectedSourceId = firstSourceId(state.sourceType);
    }
  } catch (error) {
    console.error('Picker refresh failed:', error);
  } finally {
    elements.emptyAction.disabled = false;
  }
  render();
  sourceButtons.get(state.selectedSourceId)?.focus();
}

function renderSources() {
  const sources = getVisibleSources();
  const nextIds = new Set(sources.map((source) => source.id));
  elements.options.dataset.kind = state.sourceType;

  for (const [sourceId, button] of sourceButtons) {
    if (nextIds.has(sourceId)) continue;
    button.remove();
    sourceButtons.delete(sourceId);
  }

  const buttons = [];
  for (const source of sources) {
    let button = sourceButtons.get(source.id);
    if (!button) {
      button = createSourceButton(source);
      sourceButtons.set(source.id, button);
    } else {
      syncSourceButton(button, source);
    }
    buttons.push(button);
  }

  const current = elements.options.children;
  if (current.length !== buttons.length || buttons.some((button, index) => current[index] !== button)) {
    elements.options.replaceChildren(...buttons);
  }

  updateSourceSelection();
  updateGridColumnCount();
}

function getVisibleSources() {
  return state.sources.filter((source) => source.type === state.sourceType);
}

function getVisibleSourceButtons() {
  return getVisibleSources()
    .map((source) => sourceButtons.get(source.id))
    .filter(Boolean);
}

function selectSource(sourceId, { focus = false } = {}) {
  if (!sourceId || state.selectedSourceId === sourceId) {
    updateSourceSelection();
    return;
  }

  state.selectedSourceId = sourceId;
  updateSourceSelection();

  if (focus) {
    sourceButtons.get(sourceId)?.focus();
  }
}

function updateSourceSelection() {
  for (const [sourceId, button] of sourceButtons) {
    const selected = sourceId === state.selectedSourceId;
    button.setAttribute('aria-checked', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }

  updateStartButton();
}

function updateStartButton() {
  elements.startButton.disabled = !state.selectedSourceId
    || state.gone
    || state.submitting
    || state.startFailed;
}

function createSourceButton(source) {
  const button = document.createElement('button');
  button.className = 'screen-source-option ui-choice ui-choice--card';
  button.type = 'button';
  button.setAttribute('role', 'radio');
  button.dataset.sourceId = source.id;
  syncSourceButton(button, source);
  button.addEventListener('click', () => selectSource(source.id, { focus: true }));
  return button;
}

function syncSourceButton(button, source) {
  button.dataset.sourceId = source.id;
  button.setAttribute('aria-label', source.name);
  button.setAttribute('title', source.name);

  let preview = button.querySelector('.screen-source-preview');
  if (!preview) {
    preview = document.createElement('span');
    preview.className = 'screen-source-preview ui-choice__preview';
    preview.setAttribute('aria-hidden', 'true');
    button.prepend(preview);
  }

  preview.className = `screen-source-preview ui-choice__preview ${getFallbackPreviewClass(source)}`.trim();
  const thumbnailKey = source.thumbnail || '';
  if (preview.dataset.thumbnailKey === thumbnailKey) {
    syncSourceLabel(button, source);
    return;
  }

  preview.dataset.thumbnailKey = thumbnailKey;
  preview.replaceChildren();

  if (source.thumbnail) {
    const image = document.createElement('img');
    image.alt = t('preview', { name: source.name });
    image.src = source.thumbnail;
    preview.append(image);
  } else {
    preview.append(...createFallbackPreviewNodes(source));
  }

  syncSourceLabel(button, source);
}

function syncSourceLabel(button, source) {
  let label = button.querySelector('.screen-source-label');
  if (!label) {
    label = document.createElement('span');
    label.className = 'screen-source-label ui-choice__row';
    button.append(label);
  }
  const icon = source.appIcon
    ? createSourceAppIcon(source)
    : createLucidePlaceholder(source.type === 'screen' ? 'monitor' : 'app-window', 'sm');
  const name = document.createElement('span');
  name.className = 'ellipsis';
  name.textContent = source.name;
  let radio = label.querySelector('.ui-radio');
  if (!radio) {
    radio = document.createElement('span');
    radio.className = 'ui-radio';
    radio.setAttribute('aria-hidden', 'true');
  }
  label.replaceChildren(icon, name, radio);
  renderPickerIcons(label);
}

function createSourceAppIcon(source) {
  const image = document.createElement('img');
  image.alt = '';
  image.src = source.appIcon;
  return image;
}

function createLucidePlaceholder(name, size) {
  const icon = document.createElement('i');
  icon.dataset.lucide = name;
  icon.dataset.iconSize = size;
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function renderPickerIcons(root) {
  window.voiceRoomPickerIcons?.render(root);
}

function updateGridColumnCount() {
  const template = window.getComputedStyle(elements.options).gridTemplateColumns;
  if (!template || template === 'none') {
    cachedGridColumnCount = 1;
    return;
  }

  cachedGridColumnCount = Math.max(1, template.split(' ').filter(Boolean).length);
}

function getGridColumnCount() {
  return cachedGridColumnCount;
}

function handleSourceGridKeydown(event) {
  const buttons = getVisibleSourceButtons();
  const currentIndex = buttons.indexOf(event.target);
  if (currentIndex === -1) return;

  const columnCount = getGridColumnCount();
  let nextIndex = currentIndex;

  switch (event.key) {
    case 'ArrowRight':
      nextIndex = currentIndex + 1;
      break;
    case 'ArrowLeft':
      nextIndex = currentIndex - 1;
      break;
    case 'ArrowDown':
      nextIndex = currentIndex + columnCount;
      break;
    case 'ArrowUp':
      nextIndex = currentIndex - columnCount;
      break;
    case 'Home':
      nextIndex = 0;
      break;
    case 'End':
      nextIndex = buttons.length - 1;
      break;
    default:
      return;
  }

  const nextButton = buttons[nextIndex];
  if (!nextButton) return;

  event.preventDefault();
  selectSource(nextButton.dataset.sourceId, { focus: true });
}

function handleDocumentKeydown(event) {
  if (event.key === 'Escape') {
    cancelPicker();
    return;
  }
  if (event.key !== 'Enter' || event.repeat) return;

  // A focused button handles Enter itself (and starts only if it is Start); only
  // a source card, which Enter would merely re-select, starts the share.
  const isCard = Boolean(event.target?.dataset?.sourceId);
  if (event.target?.tagName === 'BUTTON' && !isCard) return;
  if (isCard) event.preventDefault();
  submitSelection();
}

function getFallbackPreviewClass(source) {
  if (source.thumbnail) return '';
  if (source.type === 'screen') return 'preview-desktop';
  if (/cursor|code|voice/i.test(source.name)) return 'preview-code';
  if (/room|browser|chrome|safari|edge|firefox/i.test(source.name)) return 'preview-browser';
  return 'preview-chat';
}

function createFallbackPreviewNodes(source) {
  if (source.type === 'screen') {
    return [
      createPreviewSpan('preview-topbar'),
      createPreviewSpan('preview-layout')
    ];
  }
  if (/cursor|code|voice/i.test(source.name)) {
    return [createPreviewSpan(), createPreviewSpan(), createPreviewSpan(), createPreviewSpan()];
  }
  if (/room|browser|chrome|safari|edge|firefox/i.test(source.name)) {
    return [
      createPreviewSpan('preview-address'),
      createPreviewSpan('preview-room')
    ];
  }
  return [createPreviewSpan(), createPreviewSpan(), createPreviewSpan()];
}

function createPreviewSpan(className = '') {
  const span = document.createElement('span');
  span.setAttribute('aria-hidden', 'true');
  if (className) span.className = className;
  return span;
}

async function submitSelection() {
  if (!state.selectedSourceId || state.gone || state.submitting || state.startFailed) return;
  if (!window.voiceRoomScreenPicker?.select) return;

  const sound = currentSound();
  const selection = {
    appAudioOnly: sound === 'window',
    fpsId: state.mode === 'text' ? '5' : '30',
    qualityId: state.mode === 'text' ? 'source' : state.qualityId,
    sourceId: state.selectedSourceId,
    // Always a boolean: the main process reads a missing value as "sound on".
    streamAudioEnabled: sound !== 'none'
  };

  state.submitting = true;
  updateStartButton();
  try {
    const result = await window.voiceRoomScreenPicker.select(selection);
    if (result?.ok === false && result.reason === 'source-gone') {
      state.gone = true;
      state.submitting = false;
      render();
      if (!elements.emptyAction.hidden) elements.emptyAction.focus();
      return;
    }
    // On success the main process closes this window; keep Start off until then.
    if (result?.ok === true) return;
  } catch (error) {
    console.error('Picker submit failed:', error);
    state.startFailed = true;
    state.submitting = false;
    updateStartButton();
    return;
  }
  state.submitting = false;
  updateStartButton();
}

function cancelPicker() {
  if (!window.voiceRoomScreenPicker?.cancel) return;
  window.voiceRoomScreenPicker.cancel().catch((error) => {
    console.error('Picker cancel failed:', error);
  });
}

window.voiceRoomI18n.subscribe(() => {
  if (!window.voiceRoomScreenPicker) fallbackState.sources[0].name = t('entireScreen');
  for (const source of state.sources) {
    const button = sourceButtons.get(source.id);
    if (button) {
      syncSourceButton(button, source);
      const image = button.querySelector('.screen-source-preview img');
      if (image) image.alt = t('preview', { name: source.name });
    }
  }
  if (state.sources.length) renderEmptyState();
});
