'use strict';

const { contextBridge, ipcRenderer } = require('electron');
// Keep these constants inline: preload must always install desktop runtime
// markers even if optional native-capture module packaging drifts.
const NATIVE_CAPTURE_PROTOCOL_VERSION = 2;
const NATIVE_CAPTURE_PORT_MESSAGE_TYPE = 'voice-room-native-capture-port';
const NATIVE_CAPTURE_PORT_BUFFER_LIMIT = 4;
const NATIVE_CAPTURE_PORT_TTL_MS = 5000;
const NATIVE_CAPTURE_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const pendingNativeCapturePorts = new Map();
const requestedNativeCapturePorts = new Map();

const DESKTOP_VERSION_ARG = '--voice-room-desktop-version=';

function getDesktopVersion() {
  const arg = process.argv.find((value) => value.startsWith(DESKTOP_VERSION_ARG));
  return arg ? arg.slice(DESKTOP_VERSION_ARG.length) : '';
}

function markDesktopDocument() {
  const root = document.documentElement;
  if (!root) return;
  root.classList.add('is-desktop');
  root.dataset.electron = 'true';
}

function isNativeCaptureSessionId(value) {
  return typeof value === 'string' && NATIVE_CAPTURE_SESSION_ID_PATTERN.test(value);
}

function closePort(port) {
  try { port?.close(); } catch {}
}

function removePortEntry(entries, sessionId, close = false) {
  const entry = entries.get(sessionId);
  if (!entry) return null;
  clearTimeout(entry.timer);
  entries.delete(sessionId);
  if (close) closePort(entry.port);
  return entry;
}

function evictOldestPortEntry(entries, close = false) {
  const oldestSessionId = entries.keys().next().value;
  if (oldestSessionId !== undefined) removePortEntry(entries, oldestSessionId, close);
}

function forwardNativeCapturePort(message, port) {
  try {
    window.postMessage(
      {
        protocolVersion: NATIVE_CAPTURE_PROTOCOL_VERSION,
        sessionId: message.sessionId,
        type: NATIVE_CAPTURE_PORT_MESSAGE_TYPE
      },
      window.location.origin,
      [port]
    );
    return true;
  } catch {
    closePort(port);
    return false;
  }
}

function requestNativeCapturePort(sessionId) {
  if (!isNativeCaptureSessionId(sessionId)) return false;

  const pending = removePortEntry(pendingNativeCapturePorts, sessionId);
  if (pending) return forwardNativeCapturePort(pending.message, pending.port);
  if (requestedNativeCapturePorts.has(sessionId)) return true;

  if (requestedNativeCapturePorts.size >= NATIVE_CAPTURE_PORT_BUFFER_LIMIT) {
    evictOldestPortEntry(requestedNativeCapturePorts);
  }
  const timer = setTimeout(() => {
    const requested = requestedNativeCapturePorts.get(sessionId);
    if (requested?.timer === timer) requestedNativeCapturePorts.delete(sessionId);
  }, NATIVE_CAPTURE_PORT_TTL_MS);
  requestedNativeCapturePorts.set(sessionId, { timer });
  return true;
}

const desktopRuntime = {
  isDesktop: true,
  isElectron: true,
  platform: process.platform,
  version: getDesktopVersion(),
  buildHash: process.argv.find((value) => value.startsWith('--voice-room-build-hash='))?.slice('--voice-room-build-hash='.length) || null
};

markDesktopDocument();

contextBridge.exposeInMainWorld('voiceRoomRuntime', desktopRuntime);

contextBridge.exposeInMainWorld('voiceRoomDesktop', desktopRuntime);

const nativeVoiceOriginArg = '--voice-room-native-voice-origin=';
const nativeVoiceOrigin = process.argv.find((arg) => arg.startsWith(nativeVoiceOriginArg))
  ?.slice(nativeVoiceOriginArg.length);
function canExposeNativeVoice() {
  if (!nativeVoiceOrigin || !process.isMainFrame || window.location.origin !== nativeVoiceOrigin) return false;
  try { return ipcRenderer.sendSync('desktop-native-voice:expose') === true; } catch { return false; }
}

if (canExposeNativeVoice()) {
  let playoutPending = 0;
  contextBridge.exposeInMainWorld('voiceRoomDesktopNativeVoice', {
    getCapability: () => ipcRenderer.invoke('desktop-native-voice:get-capability'),
    awaitCaptureCutoff: () => ipcRenderer.invoke('desktop-native-voice:capture-cutoff'),
    listOutputs: () => ipcRenderer.invoke('desktop-native-voice:list-outputs'),
    start: (input) => ipcRenderer.invoke('desktop-native-voice:start', input),
    startPrivate: (input) => ipcRenderer.invoke('desktop-native-voice:private-start', input),
    privateCommand: (input) => ipcRenderer.invoke('desktop-native-voice:private-command', input),
    startOwner: (input) => ipcRenderer.invoke('desktop-native-voice:owner-start', input),
    armOwner: (input) => ipcRenderer.invoke('desktop-native-voice:owner-arm', input),
    listOwnerInputs: (input) => ipcRenderer.invoke('desktop-native-voice:owner-inputs', input),
    pushOwnerPlayout: async (input) => {
      if (playoutPending >= 4) return { ok: false, code: 'too-many-requests' };
      if (!(input?.pcm instanceof Int16Array) || input.pcm.byteLength !== 3840 ||
          input.pcm.buffer.byteLength !== 3840 || !Number.isSafeInteger(input.sequence) || input.sequence < 1 ||
          typeof input.callId !== 'string' || input.callId.length > 128 ||
          typeof input.leaseId !== 'string' || input.leaseId.length !== 36 ||
          typeof input.generation !== 'string' || input.generation.length !== 32 ||
          Object.keys(input).length !== 5) return { ok: false, code: 'bad-payload' };
      playoutPending++;
      try {
        return await ipcRenderer.invoke('desktop-native-voice:owner-playout', input);
      } finally {
        playoutPending--;
      }
    },
    setOwnerProcessing: (input) => ipcRenderer.invoke('desktop-native-voice:owner-processing', input),
    setOwnerMic: (input) => ipcRenderer.invoke('desktop-native-voice:owner-mic', input),
    renewOwner: (input) => ipcRenderer.invoke('desktop-native-voice:owner-renew', input),
    readOwnerMedia: (input) => ipcRenderer.invoke('desktop-native-voice:owner-snapshot', input),
    ownerRawVideo: (input) => ipcRenderer.invoke('desktop-native-voice:owner-raw-video', input),
    update: (input) => ipcRenderer.invoke('desktop-native-voice:update', input),
    stop: (input) => ipcRenderer.invoke('desktop-native-voice:stop', input),
    stopWithReason: (input) => ipcRenderer.invoke('desktop-native-voice:stop', input),
    onEvent: (handler) => {
      if (typeof handler !== 'function') return () => {};
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('desktop-native-voice:event', listener);
      return () => ipcRenderer.removeListener('desktop-native-voice:event', listener);
    }
  });
}

// Anonymous statistics: only the trusted hosted app may read the installation ID.
const statisticsOriginArg = '--voice-room-statistics-origin=';
const statisticsOrigin = process.argv.find((arg) => arg.startsWith(statisticsOriginArg))
  ?.slice(statisticsOriginArg.length);
if (statisticsOrigin && process.isMainFrame && window.location.origin === statisticsOrigin) {
  contextBridge.exposeInMainWorld('voiceRoomDesktopStatistics', {
    pendingActivation: () => ipcRenderer.invoke('desktop-statistics:pending-activation'),
    completeActivation: (installationId) => ipcRenderer.invoke('desktop-statistics:complete-activation', installationId)
  });
}

contextBridge.exposeInMainWorld('voiceRoomDesktopCapture', {
  applyProfile: (options) => ipcRenderer.invoke('desktop-capture:apply-profile', options),
  getSources: () => ipcRenderer.invoke('desktop-capture:get-sources'),
  openPicker: (options) => ipcRenderer.invoke('desktop-capture:open-picker', options),
  selectSource: (sourceId, audioOptions, captureOptions) => ipcRenderer.invoke(
    'desktop-capture:select-source',
    sourceId,
    audioOptions,
    captureOptions
  )
});

contextBridge.exposeInMainWorld('voiceRoomDesktopNotifications', {
  show: (payload) => ipcRenderer.invoke('desktop-notifications:show', payload)
});

contextBridge.exposeInMainWorld('voiceRoomDesktopIdle', {
  getSystemIdleTime: () => ipcRenderer.invoke('desktop-idle:get-system-idle-time')
});

contextBridge.exposeInMainWorld('voiceRoomDesktopLoad', {
  read: () => ipcRenderer.invoke('desktop-load:get'),
  hardware: () => ipcRenderer.invoke('desktop-load:hardware')
});

contextBridge.exposeInMainWorld('voiceRoomDesktopAutostart', {
  getSettings: () => ipcRenderer.invoke('desktop-autostart:get-settings'),
  setSettings: (settings) => ipcRenderer.invoke('desktop-autostart:set-settings', settings)
});

contextBridge.exposeInMainWorld('voiceRoomDesktopAppIcon', {
  getTheme: () => ipcRenderer.invoke('desktop-app-icon:get'),
  setTheme: (theme) => ipcRenderer.invoke('desktop-app-icon:set-theme', theme)
});

contextBridge.exposeInMainWorld('voiceRoomDesktopAttention', {
  requestAttention: (options) => ipcRenderer.invoke('desktop-attention:request', options),
  setBadgeCount: (count) => ipcRenderer.invoke('desktop-attention:set-badge-count', count)
});

let desktopLinkListenerCount = 0;

contextBridge.exposeInMainWorld('voiceRoomDesktopLinks', {
  onOpen: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-links:open', listener);
    desktopLinkListenerCount += 1;
    // Subscribing tells the shell this page routes links itself; links that
    // arrived while it was loading are delivered right after.
    ipcRenderer.invoke('desktop-links:ready').catch(() => {});
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      ipcRenderer.removeListener('desktop-links:open', listener);
      desktopLinkListenerCount -= 1;
      if (desktopLinkListenerCount === 0) ipcRenderer.invoke('desktop-links:unsubscribe').catch(() => {});
    };
  }
});

contextBridge.exposeInMainWorld('voiceRoomDesktopOverlay', {
  addGame: (exe) => ipcRenderer.invoke('desktop-overlay:add-game', exe),
  getForeground: () => ipcRenderer.invoke('desktop-overlay:get-foreground'),
  getSettings: () => ipcRenderer.invoke('desktop-overlay:get-settings'),
  preview: () => ipcRenderer.invoke('desktop-overlay:preview'),
  removeGame: (exe) => ipcRenderer.invoke('desktop-overlay:remove-game', exe),
  setSettings: (settings) => ipcRenderer.invoke('desktop-overlay:set-settings', settings),
  setSnapshot: (snapshot) => ipcRenderer.invoke('desktop-overlay:set-snapshot', snapshot),
  setSuspended: (suspended) => ipcRenderer.invoke('desktop-overlay:set-suspended', Boolean(suspended))
});

contextBridge.exposeInMainWorld('voiceRoomDesktopSystem', {
  getState: () => ipcRenderer.invoke('desktop-system:get-state'),
  onState: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-system:state', listener);
    return () => ipcRenderer.removeListener('desktop-system:state', listener);
  },
  onWake: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-system:wake', listener);
    return () => ipcRenderer.removeListener('desktop-system:wake', listener);
  }
});

contextBridge.exposeInMainWorld('voiceRoomDesktopUpdate', {
  check: () => ipcRenderer.invoke('desktop-update:check'),
  getState: () => ipcRenderer.invoke('desktop-update:get-state'),
  install: () => ipcRenderer.invoke('desktop-update:install'),
  onState: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-update:state', listener);
    return () => ipcRenderer.removeListener('desktop-update:state', listener);
  }
});

contextBridge.exposeInMainWorld('voiceRoomDesktopCall', {
  onAction: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-call:action', listener);
    return () => ipcRenderer.removeListener('desktop-call:action', listener);
  },
  setState: (state) => ipcRenderer.invoke('desktop-call:set-state', state)
});

contextBridge.exposeInMainWorld('voiceRoomDesktopDiagnostics', {
  copyInfo: () => ipcRenderer.invoke('desktop-diagnostics:copy-info'),
  getInfo: () => ipcRenderer.invoke('desktop-diagnostics:get-info'),
  openLogsFolder: () => ipcRenderer.invoke('desktop-diagnostics:open-logs'),
  setContext: (context) => ipcRenderer.invoke('desktop-diagnostics:set-context', context)
});

contextBridge.exposeInMainWorld('voiceRoomDesktopHotkeys', {
  configure: (payload) => ipcRenderer.invoke('desktop-hotkeys:configure', payload),
  onAction: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-hotkeys:action', listener);
    return () => ipcRenderer.removeListener('desktop-hotkeys:action', listener);
  },
  onStatus: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-hotkeys:status', listener);
    return () => ipcRenderer.removeListener('desktop-hotkeys:status', listener);
  },
  setSuspended: (suspended) => ipcRenderer.invoke('desktop-hotkeys:set-suspended', Boolean(suspended))
});

contextBridge.exposeInMainWorld('voiceRoomDesktopAudio', {
  ensureMediaAccess: () => ipcRenderer.invoke('desktop-audio:ensure-media-access'),
  getCapabilities: () => ipcRenderer.invoke('desktop-audio:get-capabilities'),
  openSettings: (options) => ipcRenderer.invoke('desktop-audio:open-settings', options),
  onData: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-audio:data', listener);
    return () => ipcRenderer.removeListener('desktop-audio:data', listener);
  },
  onEvent: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('desktop-audio:event', listener);
    return () => ipcRenderer.removeListener('desktop-audio:event', listener);
  },
  startSafeSystem: (options) => ipcRenderer.invoke('desktop-audio:start-safe-system', options),
  stop: (sessionId) => ipcRenderer.invoke('desktop-audio:stop', sessionId)
});

contextBridge.exposeInMainWorld('voiceRoomNativeCaptureBridge', {
  commitPrepared: (sourceId) => ipcRenderer.invoke('native-capture:commit-prepared', sourceId),
  prepare: () => ipcRenderer.invoke('native-capture:prepare'),
  requestPort: (sessionId) => requestNativeCapturePort(sessionId),
  start: () => ipcRenderer.invoke('native-capture:start'),
  stop: (sessionId) => ipcRenderer.invoke('native-capture:stop', sessionId)
});

// MessagePorts cannot cross contextBridge. Buffer a small, short-lived set in
// the isolated preload until the main-world wrapper installs its listener and
// requests the unguessable session id returned by prepare()/start().
ipcRenderer.on('native-capture:port', (event, message) => {
  const ports = Array.from(event.ports || []);
  const port = ports.shift();
  for (const extraPort of ports) closePort(extraPort);

  const sessionId = message?.sessionId;
  if (
    message?.protocolVersion !== NATIVE_CAPTURE_PROTOCOL_VERSION
    || !isNativeCaptureSessionId(sessionId)
    || !port
  ) {
    closePort(port);
    return;
  }

  const requested = removePortEntry(requestedNativeCapturePorts, sessionId);
  if (requested) {
    forwardNativeCapturePort(message, port);
    return;
  }

  removePortEntry(pendingNativeCapturePorts, sessionId, true);
  if (pendingNativeCapturePorts.size >= NATIVE_CAPTURE_PORT_BUFFER_LIMIT) {
    evictOldestPortEntry(pendingNativeCapturePorts, true);
  }
  const timer = setTimeout(() => {
    const pending = pendingNativeCapturePorts.get(sessionId);
    if (pending?.timer !== timer || pending.port !== port) return;
    pendingNativeCapturePorts.delete(sessionId);
    closePort(port);
  }, NATIVE_CAPTURE_PORT_TTL_MS);
  pendingNativeCapturePorts.set(sessionId, { message, port, timer });
});

contextBridge.exposeInMainWorld('voiceRoomWindow', {
  isFullscreen: () => ipcRenderer.invoke('window:is-fullscreen'),
  setFullscreen: (fullscreen) => ipcRenderer.invoke('window:set-fullscreen', fullscreen)
});

contextBridge.exposeInMainWorld('voiceRoomRecovery', {
  openLogs: () => ipcRenderer.invoke('window:open-logs'),
  reload: () => ipcRenderer.invoke('window:reload-main')
});

async function warmUpMediaDeviceAccess() {
  try {
    await ipcRenderer.invoke('desktop-audio:ensure-media-access');
  } catch {
    return;
  }

  if (!navigator.mediaDevices?.getUserMedia) return;

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) {
      track.stop();
    }
  } catch {
    // Web app can retry and surface its own permission UI.
  }
}

window.addEventListener('DOMContentLoaded', () => {
  markDesktopDocument();
  if (!process.argv.includes('--voice-room-defer-mic-warmup')) void warmUpMediaDeviceAccess();
});

contextBridge.exposeInMainWorld('voiceRoomLocale', {
  get: () => ipcRenderer.invoke('locale:get'),
  set: (locale) => ipcRenderer.invoke('locale:set', locale),
  subscribe: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, locale) => {
      if (locale === 'ru' || locale === 'en' || locale === 'fr') handler(locale);
    };
    ipcRenderer.on('locale:changed', listener);
    return () => ipcRenderer.removeListener('locale:changed', listener);
  }
});
