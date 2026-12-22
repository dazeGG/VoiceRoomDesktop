'use strict';

const { sanitizeAllowedExecutables } = require('./overlay-games');

const OVERLAY_ANCHORS = Object.freeze(['top-left', 'top-right', 'bottom-left', 'bottom-right']);
const OVERLAY_AVATAR_SIZES = Object.freeze(['small', 'medium', 'large']);
// Plus the page's own 6px padding: the avatars sit 16px from the edge.
const OVERLAY_MARGIN_PX = 10;
const OVERLAY_MAX_PARTICIPANTS = 8;
const OVERLAY_MAX_NAME_LENGTH = 40;
const OVERLAY_ID_PATTERN = /^[A-Za-z0-9:_-]{1,64}$/;

const OVERLAY_NAME_MODES = Object.freeze(['always', 'speaking', 'never']);
const OVERLAY_PARTICIPANT_MODES = Object.freeze(['all', 'speaking']);
const OVERLAY_NAME_BACKGROUND_MIN = 20;
const OVERLAY_NAME_BACKGROUND_MAX = 80;

// The HUD always lets clicks through and always shows avatars at full opacity,
// so only these preferences are stored. Older versions stored showNames instead of nameMode.
const DEFAULT_OVERLAY_SETTINGS = Object.freeze({
  allowedExecutables: Object.freeze([]),
  anchor: 'top-left',
  avatarSize: 'medium',
  enabled: true,
  nameBackground: 60,
  nameMode: 'always',
  participants: 'all',
  showViewers: true
});

function stripControlCharacters(value) {
  return Array.from(value).filter((char) => {
    const code = char.codePointAt(0);
    return code > 31 && code !== 127;
  }).join('');
}

// Whole percent in 20..80, or null when the value is not a number.
function normalizeNameBackground(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(OVERLAY_NAME_BACKGROUND_MAX, Math.max(OVERLAY_NAME_BACKGROUND_MIN, Math.round(value)));
}

function pick(value, allowed) {
  return allowed.includes(value) ? value : null;
}

function sanitizeOverlaySettings(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const defaults = DEFAULT_OVERLAY_SETTINGS;
  return Object.freeze({
    allowedExecutables: sanitizeAllowedExecutables(source.allowedExecutables),
    anchor: pick(source.anchor, OVERLAY_ANCHORS) ?? defaults.anchor,
    avatarSize: pick(source.avatarSize, OVERLAY_AVATAR_SIZES) ?? defaults.avatarSize,
    enabled: source.enabled !== false,
    nameBackground: normalizeNameBackground(source.nameBackground) ?? defaults.nameBackground,
    nameMode: pick(source.nameMode, OVERLAY_NAME_MODES) ?? (source.showNames === false ? 'never' : defaults.nameMode),
    participants: pick(source.participants, OVERLAY_PARTICIPANT_MODES) ?? defaults.participants,
    showViewers: source.showViewers !== false
  });
}

// Applies a settings patch to the current settings. A value the patch gets wrong
// keeps the user's current value instead of falling back to the default. Web apps
// that predate nameMode only send showNames.
function mergeOverlaySettings(current, patch) {
  const base = sanitizeOverlaySettings(current);
  const source = patch && typeof patch === 'object' ? patch : {};
  let nameMode = pick(source.nameMode, OVERLAY_NAME_MODES);
  if (nameMode === null && typeof source.showNames === 'boolean') {
    if (!source.showNames) nameMode = 'never';
    else nameMode = base.nameMode === 'never' ? 'always' : base.nameMode;
  }
  return sanitizeOverlaySettings({
    allowedExecutables: Array.isArray(source.allowedExecutables) ? source.allowedExecutables : base.allowedExecutables,
    anchor: pick(source.anchor, OVERLAY_ANCHORS) ?? base.anchor,
    avatarSize: pick(source.avatarSize, OVERLAY_AVATAR_SIZES) ?? base.avatarSize,
    enabled: typeof source.enabled === 'boolean' ? source.enabled : base.enabled,
    nameBackground: normalizeNameBackground(source.nameBackground) ?? base.nameBackground,
    nameMode: nameMode ?? base.nameMode,
    participants: pick(source.participants, OVERLAY_PARTICIPANT_MODES) ?? base.participants,
    showViewers: typeof source.showViewers === 'boolean' ? source.showViewers : base.showViewers
  });
}

function sanitizeAvatarUrl(value, baseUrl = '') {
  if (typeof value !== 'string' || !value || value.length > 512) return '';
  try {
    // The API hands out same-origin paths such as /api/avatars/<key>. The overlay page
    // is a file:// document, so resolve them against the VoiceRoom URL.
    const relative = value.startsWith('/') && !value.startsWith('//');
    if (relative && !baseUrl) return '';
    const url = relative ? new URL(value, baseUrl) : new URL(value);
    if (url.protocol !== 'https:') return '';
    return url.toString();
  } catch {
    return '';
  }
}

function sanitizeAvatarAccent(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().slice(0, 80);
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
  if (/^oklch\([^)<>]{4,72}\)$/i.test(trimmed)) return trimmed;
  if (/^rgba?\([^)<>]{4,64}\)$/i.test(trimmed)) return trimmed;
  return '';
}

function sanitizeAvatarColorKey(value) {
  return typeof value === 'string' && /^[a-z]{1,16}$/.test(value) ? value : '';
}

function sanitizeOverlayParticipant(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.id !== 'string' || !OVERLAY_ID_PATTERN.test(payload.id)) return null;
  const name = typeof payload.name === 'string'
    ? stripControlCharacters(payload.name).trim().slice(0, OVERLAY_MAX_NAME_LENGTH)
    : '';
  return Object.freeze({
    avatarAccent: sanitizeAvatarAccent(payload.avatarAccent),
    avatarColorKey: sanitizeAvatarColorKey(payload.avatarColorKey),
    avatarUrl: sanitizeAvatarUrl(payload.avatarUrl, options.baseUrl),
    id: payload.id,
    micMuted: payload.micMuted === true,
    name,
    outputMuted: payload.outputMuted === true,
    self: payload.self === true,
    speaking: payload.speaking === true,
    streaming: payload.streaming === true,
    watching: payload.watching === true
  });
}

function sanitizeOverlaySnapshot(payload, options = {}) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const raw = Array.isArray(source.participants) ? source.participants : [];
  const participants = [];
  const seen = new Set();
  for (const item of raw) {
    const participant = sanitizeOverlayParticipant(item, options);
    if (!participant || seen.has(participant.id)) continue;
    seen.add(participant.id);
    participants.push(participant);
    if (participants.length >= OVERLAY_MAX_PARTICIPANTS) break;
  }
  return Object.freeze({ participants: Object.freeze(participants) });
}

function shouldShowOverlay({
  callActive = false,
  enabled = true,
  gameActive = false,
  previewing = false
} = {}) {
  if (enabled !== true) return false;
  if (previewing === true) return true;
  if (callActive !== true) return false;
  return gameActive === true;
}

function resolveOverlayBounds({
  anchor = DEFAULT_OVERLAY_SETTINGS.anchor,
  height,
  margin = OVERLAY_MARGIN_PX,
  width,
  workArea
} = {}) {
  const area = workArea && typeof workArea === 'object' ? workArea : { height: 720, width: 1280, x: 0, y: 0 };
  const sizeWidth = Math.max(1, Math.round(Number(width) || 1));
  const sizeHeight = Math.max(1, Math.round(Number(height) || 1));
  const gap = Number.isFinite(margin) ? Math.max(0, margin) : OVERLAY_MARGIN_PX;
  const left = Number.isFinite(area.x) ? area.x : 0;
  const top = Number.isFinite(area.y) ? area.y : 0;
  const areaWidth = Number.isFinite(area.width) ? area.width : sizeWidth + gap * 2;
  const areaHeight = Number.isFinite(area.height) ? area.height : sizeHeight + gap * 2;
  const maxX = left + Math.max(0, areaWidth - sizeWidth);
  const maxY = top + Math.max(0, areaHeight - sizeHeight);
  const right = Math.max(left, maxX - gap);
  const bottom = Math.max(top, maxY - gap);
  const originX = Math.min(maxX, left + gap);
  const originY = Math.min(maxY, top + gap);

  if (anchor === 'top-right') return { height: sizeHeight, width: sizeWidth, x: right, y: originY };
  if (anchor === 'bottom-left') return { height: sizeHeight, width: sizeWidth, x: originX, y: bottom };
  if (anchor === 'bottom-right') return { height: sizeHeight, width: sizeWidth, x: right, y: bottom };
  return { height: sizeHeight, width: sizeWidth, x: originX, y: originY };
}

// A window covers the game when their rectangles overlap. The inset ignores the
// invisible resize borders that maximized windows push past the monitor edge.
function boundsOverlap(front, game, inset = 16) {
  if (!front || !game) return false;
  const left = Math.max(front.x + inset, game.x);
  const right = Math.min(front.x + front.width - inset, game.x + game.width);
  const top = Math.max(front.y + inset, game.y);
  const bottom = Math.min(front.y + front.height - inset, game.y + game.height);
  return right > left && bottom > top;
}

function isOverlayHtmlUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  const normalized = rawUrl.replace(/\\/g, '/').split('?')[0];
  return normalized.endsWith('/overlay.html') || normalized.endsWith('/ui/overlay.html');
}

module.exports = {
  DEFAULT_OVERLAY_SETTINGS,
  OVERLAY_ANCHORS,
  OVERLAY_AVATAR_SIZES,
  OVERLAY_MARGIN_PX,
  OVERLAY_MAX_PARTICIPANTS,
  OVERLAY_NAME_MODES,
  OVERLAY_PARTICIPANT_MODES,
  boundsOverlap,
  isOverlayHtmlUrl,
  mergeOverlaySettings,
  resolveOverlayBounds,
  sanitizeOverlaySettings,
  sanitizeOverlaySnapshot,
  shouldShowOverlay
};
