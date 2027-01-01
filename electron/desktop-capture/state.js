'use strict';

const { t } = require('../localization');

const { app, BrowserWindow, desktopCapturer, webContents } = require('electron');
const path = require('node:path');
const { isWayland } = require('../app/linux-desktop');
const { getNativeAudioCapabilities } = require('../native/audio');
const {
  getScreenQualityMaxHeight,
  getScreenQualityMaxWidth,
  normalizeDesktopAudioCapture,
  normalizeScreenFpsId,
  normalizeScreenQualityId
} = require('../policies/desktop-capture');
const {
  createMacScreenCaptureAccessError,
  getFrameScopeKey,
  isTrustedFrame,
  isTrustedOrigin,
  openMacScreenCaptureSettings
} = require('../security');
const { localPageQuery } = require('../local-page');
const { WINDOW_BACKGROUND } = require('../shell-theme');

const DESKTOP_CAPTURE_PENDING_TTL_MS = 15_000;
const DESKTOP_CAPTURE_SOURCE_SNAPSHOT_TTL_MS = 30_000;
const GRANTED_DESKTOP_CAPTURE_TTL_MS = 10_000;

const pendingDesktopCaptureSources = new Map();
const desktopCaptureSourceSnapshots = new Map();
const desktopCapturePickerSessions = new Map();
const grantedDesktopCaptureByFrame = new Map();
const chromiumCaptureOwners = new Set();
// The window whose app alone feeds the stream sound, per page frame. Kept until
// the next source pick so the page may restart stream audio mid-share.
const streamAudioWindowByFrame = new Map();
let latestPendingDesktopCaptureSource = null;
let nextDesktopCapturePickerSessionId = 1;

function serializeDesktopSource(source) {
  const thumbnail = source.thumbnail && !source.thumbnail.isEmpty()
    ? source.thumbnail.resize({ height: 180 }).toDataURL()
    : '';
  const appIcon = source.appIcon && !source.appIcon.isEmpty()
    ? source.appIcon.resize({ height: 32 }).toDataURL()
    : '';

  return {
    appIcon,
    id: source.id,
    name: source.name,
    thumbnail,
    type: source.id.startsWith('screen:') ? 'screen' : 'window'
  };
}

function getDesktopAudioCapabilities() {
  const nativeCapabilities = getNativeAudioCapabilities();
  const capabilities = { label: t('streamAudio'), ...nativeCapabilities };
  if (process.platform !== 'linux') return capabilities;
  return {
    ...capabilities,
    modes: { none: true, safeSystem: nativeCapabilities.modes.safeSystem === true, loopback: false },
    recommendedMode: nativeCapabilities.modes.safeSystem ? 'safe-system' : 'none',
    requiresEchoFallbackWarning: false
  };
}

function setPendingDesktopCaptureSource(frameKey, source, audioOptions = 'loopback', captureOptions = {}) {
  const normalizedCaptureOptions = typeof captureOptions === 'object' && captureOptions !== null ? captureOptions : {};
  const previous = frameKey ? pendingDesktopCaptureSources.get(frameKey) : null;
  if (previous?.timer) clearTimeout(previous.timer);

  const timer = setTimeout(() => {
    if (frameKey) pendingDesktopCaptureSources.delete(frameKey);
    if (latestPendingDesktopCaptureSource?.source.id === source.id) {
      latestPendingDesktopCaptureSource = null;
    }
  }, DESKTOP_CAPTURE_PENDING_TTL_MS);
  timer.unref?.();

  const audioCapture = normalizeDesktopAudioCapture(source, audioOptions, getNativeAudioCapabilities(), process.platform);
  const fpsId = normalizeScreenFpsId(normalizedCaptureOptions.fpsId);
  const fps = Number(fpsId);
  const qualityId = normalizeScreenQualityId(normalizedCaptureOptions.qualityId);
  const maxHeight = getScreenQualityMaxHeight(qualityId, fpsId);
  const maxWidth = getScreenQualityMaxWidth(qualityId, fpsId);
  const pendingSource = {
    audioCapture,
    fps,
    maxHeight,
    maxWidth,
    qualityId,
    source,
    timer
  };

  if (frameKey) pendingDesktopCaptureSources.set(frameKey, pendingSource);
  latestPendingDesktopCaptureSource = {
    audioCapture: pendingSource.audioCapture,
    expiresAt: Date.now() + DESKTOP_CAPTURE_PENDING_TTL_MS,
    fps,
    maxHeight,
    maxWidth,
    qualityId,
    source
  };

  return audioCapture;
}

function recordGrantedDesktopCapture(frame, pending) {
  // Electron reports the grant but has no end event for outgoing Chromium
  // display streams. Treat the owning document as busy until it goes away or
  // the call ends (clearChromiumCaptureOwners): the page is a single-page app,
  // so a full navigation alone would keep it busy for the whole session.
  const contents = frame ? webContents?.fromFrame?.(frame) : undefined;
  if (contents && !chromiumCaptureOwners.has(contents)) {
    chromiumCaptureOwners.add(contents);
    const clear = () => {
      chromiumCaptureOwners.delete(contents);
      for (const event of events) contents.removeListener(event, clear);
    };
    const events = ['did-navigate', 'render-process-gone', 'destroyed'];
    for (const event of events) contents.once(event, clear);
  }

  if (process.platform !== 'win32') return;
  const frameKey = getFrameScopeKey(frame);
  if (!frameKey || !pending?.source) return;
  grantedDesktopCaptureByFrame.set(frameKey, {
    fps: pending.fps || 30,
    grantedAt: Date.now(),
    maxHeight: pending.maxHeight || getScreenQualityMaxHeight(pending.qualityId, pending.fps),
    maxWidth: pending.maxWidth || getScreenQualityMaxWidth(pending.qualityId, pending.fps),
    qualityId: normalizeScreenQualityId(pending.qualityId),
    sourceId: pending.source.id
  });
}

// Leaving the call ends every share it carried. Listeners left on a cleared
// webContents only delete from the set and are removed with it.
function clearChromiumCaptureOwners() {
  chromiumCaptureOwners.clear();
}

function isDesktopCaptureBusy() {
  return chromiumCaptureOwners.size > 0
    || desktopCapturePickerSessions.size > 0
    || (latestPendingDesktopCaptureSource?.expiresAt ?? 0) > Date.now();
}

function takeGrantedDesktopCapture(frame) {
  const frameKey = getFrameScopeKey(frame);
  const granted = frameKey ? grantedDesktopCaptureByFrame.get(frameKey) : null;
  if (frameKey) grantedDesktopCaptureByFrame.delete(frameKey);
  if (!granted || Date.now() - granted.grantedAt > GRANTED_DESKTOP_CAPTURE_TTL_MS) return null;
  return granted;
}

function usesPortalPicker({ platform = process.platform, env = process.env, commandLine = app?.commandLine } = {}) {
  // WebRTC checks the desktop session independently of Ozone. An XWayland
  // window can therefore still get a delegated PipeWire source list.
  return isWayland({ platform, env, commandLine })
    || (platform === 'linux' && env.XDG_SESSION_TYPE === 'wayland' && Boolean(env.WAYLAND_DISPLAY));
}

async function getDesktopCaptureSources({ portal = usesPortalPicker() } = {}) {
  const sources = await desktopCapturer
    .getSources({
      fetchWindowIcons: !portal,
      thumbnailSize: portal ? { height: 0, width: 0 } : { height: 360, width: 640 },
      types: ['screen', 'window']
    })
    .catch((error) => {
      // Electron 44 rejects with this string when the delegated dialog closes.
      if (portal && error === 'Failed to get sources.') return [];
      if (process.platform === 'darwin') {
        openMacScreenCaptureSettings();
        throw createMacScreenCaptureAccessError(error);
      }

      throw error;
    });
  if (process.platform === 'darwin' && sources.length === 0) {
    openMacScreenCaptureSettings();
    throw createMacScreenCaptureAccessError();
  }
  return portal ? sources.slice(0, 1) : sources.filter((source) => !isOwnDesktopCaptureSource(source));
}

function isOwnDesktopCaptureSource(source) {
  if (!source?.id?.startsWith('window:')) return false;
  return getOwnDesktopCaptureSourceIds().has(source.id);
}

function getOwnDesktopCaptureSourceIds() {
  const ids = new Set();
  for (const window of BrowserWindow.getAllWindows()) {
    const mediaSourceId = window.getMediaSourceId?.();
    if (mediaSourceId) ids.add(mediaSourceId);
  }
  return ids;
}

// Asks whether a window is still listed. A failed or empty answer means "do not
// know", never "gone": the check must not stop a share that would have started.
// One retry covers a window that is briefly off the list while it repaints.
async function isDesktopCaptureWindowSourceGone(sourceId) {
  if (usesPortalPicker() || !String(sourceId || '').startsWith('window:')) return false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const listed = await desktopCapturer.getSources({
        fetchWindowIcons: false,
        thumbnailSize: { height: 0, width: 0 },
        types: ['window']
      });
      if (!listed.length || listed.some((source) => source.id === sourceId)) return false;
    } catch {
      return false;
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return true;
}

// Re-reads the list for an open picker and keeps the snapshot that resolves the
// final choice in step with it.
async function refreshDesktopCapturePickerSources(session) {
  if (session.portal) return session.sources;
  const sources = await getDesktopCaptureSources();
  if (session.settled) return session.sources;
  session.sources = sources;
  if (session.frameKey) storeDesktopCaptureSourceSnapshot(session.frameKey, sources);
  return sources;
}

function storeDesktopCaptureSourceSnapshot(frameKey, sources) {
  clearDesktopCaptureSourceSnapshot(frameKey);

  const timer = setTimeout(() => {
    clearDesktopCaptureSourceSnapshot(frameKey);
  }, DESKTOP_CAPTURE_SOURCE_SNAPSHOT_TTL_MS);
  timer.unref?.();

  desktopCaptureSourceSnapshots.set(frameKey, {
    expiresAt: Date.now() + DESKTOP_CAPTURE_SOURCE_SNAPSHOT_TTL_MS,
    sources: new Map(sources.map((source) => [source.id, source])),
    timer
  });
}

function clearDesktopCaptureSourceSnapshot(frameKey) {
  const snapshot = desktopCaptureSourceSnapshots.get(frameKey);
  if (snapshot?.timer) clearTimeout(snapshot.timer);
  desktopCaptureSourceSnapshots.delete(frameKey);
}

async function getDesktopCaptureSourceForSelection(frameKey, sourceId) {
  const snapshotSource = getDesktopCaptureSourceFromSnapshot(frameKey, sourceId);
  if (snapshotSource || usesPortalPicker()) return snapshotSource;

  const sources = await getDesktopCaptureSources();
  return sources.find((source) => source.id === sourceId) || null;
}

function getDesktopCaptureSourceFromSnapshot(frameKey, sourceId) {
  const snapshot = frameKey ? desktopCaptureSourceSnapshots.get(frameKey) : null;
  if (!snapshot) return null;

  if (snapshot.expiresAt < Date.now()) {
    clearDesktopCaptureSourceSnapshot(frameKey);
    return null;
  }

  return snapshot.sources.get(sourceId) || null;
}

function takeLatestPendingDesktopCaptureSource() {
  if (!latestPendingDesktopCaptureSource || latestPendingDesktopCaptureSource.expiresAt < Date.now()) {
    latestPendingDesktopCaptureSource = null;
    return null;
  }

  const { audioCapture, fps, maxHeight, maxWidth, qualityId, source } = latestPendingDesktopCaptureSource;
  clearPendingDesktopCaptureSource(source.id);
  return { audioCapture, fps, maxHeight, maxWidth, qualityId, source };
}

function takePendingDesktopCaptureSource(frame, securityOrigin = '') {
  const frameKey = getFrameScopeKey(frame);
  if (frameKey) {
    const pending = pendingDesktopCaptureSources.get(frameKey);
    pendingDesktopCaptureSources.delete(frameKey);
    if (pending?.timer) clearTimeout(pending.timer);
    if (pending?.source) {
      clearPendingDesktopCaptureSource(pending.source.id);
      return pending;
    }
  }

  if (!isTrustedFrame(frame) && !isTrustedOrigin(securityOrigin)) return null;
  return takeLatestPendingDesktopCaptureSource();
}

function clearPendingDesktopCaptureSource(sourceId) {
  if (latestPendingDesktopCaptureSource?.source.id === sourceId) {
    latestPendingDesktopCaptureSource = null;
  }

  for (const [frameKey, pending] of pendingDesktopCaptureSources.entries()) {
    if (pending.source.id !== sourceId) continue;
    if (pending.timer) clearTimeout(pending.timer);
    pendingDesktopCaptureSources.delete(frameKey);
  }
}

function peekPendingDesktopCaptureSource(frame, securityOrigin = '') {
  const frameKey = getFrameScopeKey(frame);
  const pending = frameKey ? pendingDesktopCaptureSources.get(frameKey) : null;
  if (pending?.source) return pending;
  if (!isTrustedFrame(frame) && !isTrustedOrigin(securityOrigin)) return null;
  if (!latestPendingDesktopCaptureSource || Date.now() > latestPendingDesktopCaptureSource.expiresAt) {
    latestPendingDesktopCaptureSource = null;
    return null;
  }
  return latestPendingDesktopCaptureSource;
}

function setStreamAudioWindow(frameKey, windowHandle) {
  if (!frameKey) return;
  if (process.platform === 'win32' && Number.isSafeInteger(windowHandle) && windowHandle > 0) {
    streamAudioWindowByFrame.set(frameKey, windowHandle);
  } else {
    streamAudioWindowByFrame.delete(frameKey);
  }
}

function getStreamAudioWindow(frameKey) {
  return (frameKey && streamAudioWindowByFrame.get(frameKey)) || 0;
}

function isNativeOnlyScreenCaptureEligible(pending) {
  return process.platform === 'win32'
    && pending?.source?.id?.startsWith('screen:')
    && pending.audioCapture?.mode !== 'loopback';
}

// The picker is a frameless, transparent overlay laid exactly over the parent's
// content area, so it reads as an in-app modal (dimmed backdrop + card) and
// always opens on the monitor the app is on.
function getPickerOverlayBounds(parentWindow) {
  if (!parentWindow || parentWindow.isDestroyed()) return null;
  return parentWindow.getContentBounds();
}

function openDesktopCapturePickerWindow(parentWindow, sources, options = {}) {
  const sessionId = String(nextDesktopCapturePickerSessionId++);
  const overlayBounds = options.portal || isWayland({ commandLine: app?.commandLine })
    ? null : getPickerOverlayBounds(parentWindow);
  const pickerWindow = new BrowserWindow({
    ...(options.portal ? { height: 232, width: 880 } : overlayBounds || { height: 760, width: 1040 }),
    // Transparent only while the picker is an overlay; otherwise the kit --vr-bg.
    backgroundColor: overlayBounds ? '#00000000' : WINDOW_BACKGROUND,
    frame: false,
    fullscreenable: false,
    hasShadow: !overlayBounds,
    maximizable: false,
    minimizable: false,
    // A macOS modal becomes a sheet; a plain child window already follows the parent there.
    modal: Boolean(parentWindow) && process.platform !== 'darwin',
    parent: parentWindow || undefined,
    resizable: false,
    show: false,
    skipTaskbar: true,
    title: t('previewTitle'),
    transparent: Boolean(overlayBounds),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '../ui/screen-picker-preload.js'),
      sandbox: true
    }
  });

  const syncOverlayBounds = () => {
    const bounds = getPickerOverlayBounds(parentWindow);
    if (bounds && !pickerWindow.isDestroyed()) pickerWindow.setBounds(bounds);
  };
  if (overlayBounds) {
    parentWindow.on('move', syncOverlayBounds);
    parentWindow.on('resize', syncOverlayBounds);
    pickerWindow.once('closed', () => {
      if (parentWindow.isDestroyed()) return;
      parentWindow.off('move', syncOverlayBounds);
      parentWindow.off('resize', syncOverlayBounds);
    });
  }

  return new Promise((resolve, reject) => {
    const session = {
      defaultFpsId: normalizeScreenFpsId(options.fpsId),
      defaultQualityId: normalizeScreenQualityId(options.qualityId),
      defaultStreamAudioEnabled: options.streamAudioEnabled !== false,
      frameKey: options.frameKey || '',
      portal: options.portal === true,
      reject,
      resolve,
      sessionId,
      settled: false,
      sources,
      window: pickerWindow
    };
    desktopCapturePickerSessions.set(sessionId, session);

    pickerWindow.once('ready-to-show', () => {
      pickerWindow.show();
    });
    pickerWindow.once('closed', () => {
      if (!session.settled) {
        cancelDesktopCapturePickerSession(session);
      }
    });
    pickerWindow.loadFile(path.join(__dirname, '../ui/screen-picker-preview.html'), {
      query: localPageQuery({ sessionId })
    }).catch((error) => {
      rejectDesktopCapturePickerSession(session, error);
    });
  });
}

function getDesktopCapturePickerSessionForEvent(event) {
  const sessionId = getScreenPickerSessionId(event.senderFrame?.url || '');
  const session = sessionId ? desktopCapturePickerSessions.get(sessionId) : null;
  if (!session || session.window.webContents !== event.sender) {
    throw new Error('Screen picker session is not available.');
  }
  return session;
}

function getScreenPickerSessionId(rawUrl) {
  try {
    return new URL(rawUrl).searchParams.get('sessionId') || '';
  } catch {
    return '';
  }
}

function resolveDesktopCapturePickerSession(session, selection) {
  if (session.settled) return;
  session.settled = true;
  desktopCapturePickerSessions.delete(session.sessionId);

  // The picker may have refreshed the list its caller started with.
  const source = session.sources.find((item) => item.id === selection.sourceId);
  if (!source) {
    session.reject(new Error(t('sourceGone')));
  } else {
    session.resolve({ ...selection, source });
  }

  if (!session.window.isDestroyed()) session.window.close();
}

function cancelDesktopCapturePickerSession(session) {
  if (session.settled) return;
  session.settled = true;
  desktopCapturePickerSessions.delete(session.sessionId);
  session.resolve({
    cancelled: true,
    ok: false
  });
  if (!session.window.isDestroyed()) session.window.close();
}

function rejectDesktopCapturePickerSession(session, error) {
  if (session.settled) return;
  session.settled = true;
  desktopCapturePickerSessions.delete(session.sessionId);
  session.reject(error);
  if (!session.window.isDestroyed()) session.window.close();
}

module.exports = {
  cancelDesktopCapturePickerSession,
  clearPendingDesktopCaptureSource,
  getDesktopAudioCapabilities,
  getDesktopCapturePickerSessionForEvent,
  getDesktopCaptureSourceForSelection,
  getDesktopCaptureSources,
  usesPortalPicker,
  clearChromiumCaptureOwners,
  getStreamAudioWindow,
  isDesktopCaptureBusy,
  isDesktopCaptureWindowSourceGone,
  isNativeOnlyScreenCaptureEligible,
  openDesktopCapturePickerWindow,
  peekPendingDesktopCaptureSource,
  recordGrantedDesktopCapture,
  refreshDesktopCapturePickerSources,
  rejectDesktopCapturePickerSession,
  resolveDesktopCapturePickerSession,
  serializeDesktopSource,
  setPendingDesktopCaptureSource,
  setStreamAudioWindow,
  storeDesktopCaptureSourceSnapshot,
  takeGrantedDesktopCapture,
  takePendingDesktopCaptureSource
};
