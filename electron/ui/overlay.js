'use strict';

const t = window.voiceRoomI18n.t;
let lastState = null;

const people = document.querySelector('#overlayPeople');

// Hues of the avatar colour keys, as in the web app: a pastel fill and a dark
// letter on it, so every avatar sits at the same lightness on graphite.
const AVATAR_HUES = {
  amber: 70,
  blue: 260,
  blurple: 278,
  coral: 36,
  cyan: 214,
  green: 148,
  indigo: 284,
  magenta: 351,
  olive: 112,
  orchid: 326,
  rose: 16,
  rust: 42,
  sky: 242,
  slate: 260,
  teal: 182,
  violet: 304
};
const AVATAR_SIZES = ['small', 'medium', 'large'];
const DEFAULT_AVATAR_SIZE = 'medium';
const SVG_NS = 'http://www.w3.org/2000/svg';
// lucide 1.24 Eye, MicOff and HeadphoneOff, inlined because the page CSP only loads its own files.
const ICON_PATHS = {
  eye: ['M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0'],
  micOff: [
    'M12 19v3',
    'M15 9.34V5a3 3 0 0 0-5.68-1.33',
    'M16.95 16.95A7 7 0 0 1 5 12v-2',
    'M18.89 13.23A7 7 0 0 0 19 12v-2',
    'm2 2 20 20',
    'M9 9v3a3 3 0 0 0 5.12 2.12'
  ],
  outputOff: [
    'M21 14h-1.343',
    'M9.128 3.47A9 9 0 0 1 21 12v3.343',
    'm2 2 20 20',
    'M20.414 20.414A2 2 0 0 1 19 21h-1a2 2 0 0 1-2-2v-3',
    'M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 2.636-6.364'
  ]
};
const NAME_MODES = ['always', 'speaking', 'never'];
const DEFAULT_NAME_BACKGROUND = 60;

// Nodes are reused per participant so avatar images do not reload on every
// speaking change. Styles go through CSSOM: the page CSP blocks style attributes.
const nodes = new Map();

function element(tagName, className) {
  const node = document.createElement(tagName);
  node.className = className;
  return node;
}

function svgNode(tagName, attributes) {
  const node = document.createElementNS(SVG_NS, tagName);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function pathGroup(name, className) {
  const group = svgNode('g', { class: className });
  for (const d of ICON_PATHS[name]) group.append(svgNode('path', { d }));
  return group;
}

// Mute icons are red with a thin dark outline drawn as a wider stroke underneath:
// cheaper than a CSS filter over a game.
function muteIcon(name, label) {
  const svg = svgNode('svg', {
    class: 'overlay-icon overlay-mute',
    'aria-label': label,
    role: 'img',
    viewBox: '-1 -1 26 26'
  });
  svg.append(pathGroup(name, 'overlay-mute__outline'), pathGroup(name, 'overlay-mute__glyph'));
  return svg;
}

function eyeChip(label) {
  const chip = element('span', 'overlay-eye');
  const svg = svgNode('svg', { 'aria-label': label, class: 'overlay-eye__icon', role: 'img', viewBox: '0 0 24 24' });
  svg.append(pathGroup('eye', 'overlay-eye__glyph'), svgNode('circle', { cx: '12', cy: '12', r: '3' }));
  chip.append(svg);
  return { chip, svg };
}

function participantLabel(participant) {
  return participant.name || (participant.self ? t('you') : t('participant'));
}

function avatarHue(participant) {
  return AVATAR_HUES[participant.avatarColorKey] ?? AVATAR_HUES.blurple;
}

function avatarBackground(participant) {
  if (participant.avatarAccent) return participant.avatarAccent;
  return `oklch(74% 0.1 ${avatarHue(participant)})`;
}

// An accent sent by the web app is its own colour and keeps the white letter.
function avatarInk(participant) {
  return participant.avatarAccent ? 'var(--vr-text)' : `oklch(25% 0.05 ${avatarHue(participant)})`;
}

function createPerson() {
  const item = element('li', 'overlay-person');
  const avatar = element('span', 'overlay-avatar ui-avatar');
  const image = document.createElement('img');
  image.alt = '';
  const initial = element('span', 'overlay-initial');
  avatar.append(image, initial);
  const name = element('span', 'overlay-name');
  const marks = element('span', 'overlay-marks');
  const stream = element('span', 'overlay-stream');
  const eye = eyeChip(t('watchingStream'));
  const micOff = muteIcon('micOff', t('micMuted'));
  const outputOff = muteIcon('outputOff', t('soundMuted'));
  marks.append(stream, eye.chip, micOff, outputOff);
  item.append(avatar, name, marks);

  const node = { avatar, eye, failedSrc: '', image, initial, item, marks, micOff, name, outputOff, stream };
  // A broken avatar falls back to the initial, like the web app.
  image.addEventListener('error', () => {
    node.failedSrc = image.getAttribute('src') || '';
    image.hidden = true;
    initial.hidden = false;
  });
  return node;
}

function setIf(target, property, value) {
  if (target[property] !== value) target[property] = value;
}

function updatePerson(node, participant, { nameMode, showViewers }) {
  const label = participantLabel(participant);
  const src = typeof participant.avatarUrl === 'string' && participant.avatarUrl.startsWith('https://')
    ? participant.avatarUrl
    : '';
  const showImage = Boolean(src) && node.failedSrc !== src;
  const speaking = participant.speaking === true;
  const showName = nameMode === 'always' || (nameMode === 'speaking' && speaking);
  const showStream = participant.streaming === true;
  const showEye = participant.watching === true && showViewers;
  // A deafened participant is always shown muted too.
  const showMic = participant.micMuted === true || participant.outputMuted === true;
  const showOutput = participant.outputMuted === true;

  node.item.dataset.speaking = speaking ? 'true' : 'false';
  node.avatar.style.background = avatarBackground(participant);
  node.initial.style.color = avatarInk(participant);
  if (showImage) {
    if (node.image.getAttribute('src') !== src) node.image.src = src;
  } else if (node.image.hasAttribute('src')) {
    node.image.removeAttribute('src');
  }
  setIf(node.image, 'hidden', !showImage);
  setIf(node.initial, 'hidden', showImage);
  setIf(node.initial, 'textContent', label.slice(0, 1).toUpperCase() || '?');
  setIf(node.name, 'textContent', label);
  setIf(node.name, 'hidden', !showName);
  setIf(node.stream, 'textContent', t('stream'));
  setIf(node.stream, 'hidden', !showStream);
  node.eye.svg.setAttribute('aria-label', t('watchingStream'));
  setIf(node.eye.chip, 'hidden', !showEye);
  node.micOff.setAttribute('aria-label', t('micMuted'));
  node.outputOff.setAttribute('aria-label', t('soundMuted'));
  // SVG elements have no `hidden` property, so toggle the attribute directly.
  node.micOff.toggleAttribute('hidden', !showMic);
  node.outputOff.toggleAttribute('hidden', !showOutput);
  setIf(node.marks, 'hidden', !(showStream || showEye || showMic));
}

function nameBackground(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(80, Math.max(20, Math.round(value)))
    : DEFAULT_NAME_BACKGROUND;
}

function render(state) {
  lastState = state;
  if (!people) return;
  const participants = Array.isArray(state?.participants) ? state.participants : [];
  const settings = state?.settings || {};
  const view = {
    nameMode: NAME_MODES.includes(settings.nameMode) ? settings.nameMode : 'always',
    showViewers: settings.showViewers !== false
  };
  window.voiceRoomTheme?.set(state?.theme);
  people.style.setProperty('--overlay-name-bg', String(nameBackground(settings.nameBackground)));
  people.dataset.size = AVATAR_SIZES.includes(settings.avatarSize) ? settings.avatarSize : DEFAULT_AVATAR_SIZE;
  // Right corners mirror each row so the avatars stay glued to the edge of the game.
  people.dataset.side = String(settings.anchor || '').endsWith('-right') ? 'right' : 'left';

  const seen = new Set();
  const ordered = participants.map((participant) => {
    let node = nodes.get(participant.id);
    if (!node) {
      node = createPerson();
      nodes.set(participant.id, node);
    }
    seen.add(participant.id);
    updatePerson(node, participant, view);
    return node.item;
  });
  for (const id of nodes.keys()) {
    if (!seen.has(id)) nodes.delete(id);
  }

  const current = Array.from(people.children);
  const sameOrder = current.length === ordered.length && current.every((item, index) => item === ordered[index]);
  if (!sameOrder) people.replaceChildren(...ordered);
  people.hidden = ordered.length === 0;
}

function reportSize() {
  if (!people || people.hidden) return;
  const rect = people.getBoundingClientRect();
  window.voiceRoomOverlay?.reportSize?.({
    height: Math.ceil(rect.height),
    width: Math.ceil(rect.width)
  }).catch(() => {});
}

window.voiceRoomOverlay?.onState?.((state) => {
  render(state);
  requestAnimationFrame(reportSize);
});

if (window.ResizeObserver && people) {
  new ResizeObserver(() => reportSize()).observe(people);
}

window.voiceRoomOverlay?.ready?.().catch(() => {});

window.voiceRoomI18n.subscribe(() => { render(lastState); requestAnimationFrame(reportSize); });
