'use strict';

const { getTheme: getAppTheme, localPageQuery } = require('./local-page');

const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { createDesktopSettingsStore } = require('./desktop-settings');
const { createForegroundWatcher } = require('./overlay-foreground');
const {
  classifyForegroundApp,
  describeForeground,
  fileName,
  isGameCandidate,
  parseForegroundPayload
} = require('./policies/overlay-games');
const {
  OVERLAY_MARGIN_PX,
  boundsOverlap,
  isOverlayHtmlUrl,
  mergeOverlaySettings,
  resolveOverlayBounds,
  sanitizeOverlaySettings,
  sanitizeOverlaySnapshot,
  shouldShowOverlay
} = require('./policies/overlay');

const GET_CHANNEL = 'desktop-overlay:get-settings';
const SET_CHANNEL = 'desktop-overlay:set-settings';
const SNAPSHOT_CHANNEL = 'desktop-overlay:set-snapshot';
const PREVIEW_CHANNEL = 'desktop-overlay:preview';
const STATE_CHANNEL = 'desktop-overlay:state';
const SIZE_CHANNEL = 'desktop-overlay:content-size';
const READY_CHANNEL = 'desktop-overlay:ready';
const SUSPEND_CHANNEL = 'desktop-overlay:set-suspended';
const FOREGROUND_CHANNEL = 'desktop-overlay:get-foreground';
const ADD_GAME_CHANNEL = 'desktop-overlay:add-game';
const REMOVE_GAME_CHANNEL = 'desktop-overlay:remove-game';
const PREVIEW_MS = 8_000;
const OVERLAY_HIDDEN_GRACE_MS = 2 * 60_000;
// Settings poll the foreground every second; keep the watcher alive a bit longer
// than that so a throttled background tab does not flap it.
const FOREGROUND_LEASE_MS = 15_000;
const MIN_OVERLAY_WIDTH = 48;
const MIN_OVERLAY_HEIGHT = 40;
const PREVIEW_PARTICIPANTS = sanitizeOverlaySnapshot({
  participants: [
    { id: 'preview-self', name: '', self: true, speaking: true },
    { id: 'preview-friend', name: '', micMuted: true, speaking: false, watching: true },
    { id: 'preview-streamer', name: '', speaking: false, streaming: true },
    { id: 'preview-deaf', micMuted: true, name: '', outputMuted: true, speaking: false }
  ]
}).participants;

function createOverlayController({
  BrowserWindow,
  screen,
  app,
  fs,
  path: pathModule = path,
  log = console,
  callControls,
  platform = process.platform,
  supported = true,
  processPid = process.pid,
  appUrl = '',
  createForegroundWatcher: createWatcher = createForegroundWatcher,
  getTheme = getAppTheme,
  onGameModeChange = () => {},
  timers = { setTimeout, clearTimeout },
  hiddenGraceMs = OVERLAY_HIDDEN_GRACE_MS
}) {
  const settingsStore = createDesktopSettingsStore({ app, fs, log, path: pathModule });
  let overlayWindow = null;
  let rendererReady = false;
  let rendererSized = false;
  // Hidden because nobody is shown (not because the HUD is off), so the window stays alive.
  let hiddenForEmpty = false;
  let showRequested = false;
  let hiddenTimer = null;
  let mainWindow = null;
  let mainListeners = [];
  let previewTimer = null;
  let previewing = false;
  let snapshot = sanitizeOverlaySnapshot(null);
  let settings = loadSettings();
  let contentSize = { height: 48, width: 52 };
  let disposing = false;
  let foreground = null;
  let lastCandidate = null;
  let activeGame = null;
  let watcherRunning = false;
  let foregroundLease = null;
  let gameMode = false;
  let reportedGameBounds = null;
  const watcher = createWatcher({
    appPath: typeof app.getAppPath === 'function' ? app.getAppPath() : '',
    fs,
    log,
    onChange: handleForeground,
    path: pathModule,
    platform,
    resourcesPath: process.resourcesPath || '',
    tempPath: typeof app.getPath === 'function' ? app.getPath('temp') : ''
  });

  function loadSettings() {
    return sanitizeOverlaySettings(settingsStore.read().overlay);
  }

  function persistSettings(next) {
    settings = sanitizeOverlaySettings(next);
    settingsStore.patch({ overlay: { ...settings } });
    return getSettings();
  }

  function getSettings() {
    // Older web apps only know showNames.
    return {
      ...settings,
      ...(!supported ? { enabled: false, supported: false } : {}),
      allowedExecutables: [...settings.allowedExecutables],
      showNames: settings.nameMode !== 'never'
    };
  }

  function classify(payload) {
    return classifyForegroundApp(payload, { allowedExecutables: settings.allowedExecutables });
  }

  function handleForeground(raw) {
    const payload = parseForegroundPayload(raw);
    if (!payload) return;
    foreground = payload;
    const classification = classify(payload);
    if (payload.pid !== processPid && isGameCandidate(classification)) lastCandidate = payload;
    if (classification.game) {
      activeGame = {
        ...classification,
        bounds: payload.bounds,
        hwnd: payload.hwnd,
        minimized: payload.minimized,
        title: payload.title
      };
    } else {
      activeGame = trackBackgroundGame(activeGame, payload);
    }
    syncWindow();
  }

  // The game keeps its overlay after another window takes focus, for as long as the
  // helper still reports the game window. Without a window handle it is dropped.
  function trackBackgroundGame(game, payload) {
    if (!game?.hwnd) return null;
    const state = payload.windows.find((window) => window.hwnd === game.hwnd);
    return state ? { ...game, bounds: state.bounds, minimized: state.minimized } : null;
  }

  function isShellSurface(payload) {
    return fileName(payload.exe) === 'explorer.exe' && (payload.title === '' || payload.title === 'Program Manager');
  }

  // Shown over the game while it is on screen: not minimized and not covered by the
  // window in front. Another monitor, the desktop and the taskbar do not cover it.
  function gameOnScreen() {
    if (!activeGame || activeGame.minimized) return false;
    if (!foreground || classify(foreground).game) return true;
    if (isShellSurface(foreground)) return true;
    return !boundsOverlap(foreground.bounds, activeGame.bounds);
  }

  function reclassifyForeground() {
    if (foreground) handleForeground(foreground);
  }

  function isVisibleNow() {
    return shouldShowOverlay({
      callActive: callControls.getState().active === true,
      enabled: settings.enabled,
      gameActive: gameOnScreen(),
      previewing
    });
  }

  // The native helper is per-monitor DPI aware and reports physical pixels, which
  // Electron converts per monitor. The PowerShell fallback is DPI-virtualized by
  // Windows, so its bounds are used as they are.
  function toDipBounds(bounds) {
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
    if (watcher.getStatus?.().backend !== 'native') return bounds;
    try {
      if (typeof screen.screenToDipRect === 'function') {
        return screen.screenToDipRect(null, bounds);
      }
    } catch (error) {
      log.warn?.('Overlay could not convert game bounds to DIP:', error);
    }
    return null;
  }

  function targetWorkArea() {
    const bounds = activeGame?.bounds;
    if (bounds && bounds.width >= 64 && bounds.height >= 64) {
      return toDipBounds(bounds) || bounds;
    }
    try {
      const display = screen.getPrimaryDisplay?.();
      return display?.workArea || display?.bounds || { height: 720, width: 1280, x: 0, y: 0 };
    } catch {
      return { height: 720, width: 1280, x: 0, y: 0 };
    }
  }

  function visibleParticipants() {
    const all = previewing && snapshot.participants.length === 0
      ? PREVIEW_PARTICIPANTS
      : snapshot.participants;
    return settings.participants === 'speaking' ? all.filter((participant) => participant.speaking) : all;
  }

  function viewState() {
    return {
      participants: visibleParticipants(),
      previewing,
      settings: {
        anchor: settings.anchor,
        avatarSize: settings.avatarSize,
        nameBackground: settings.nameBackground,
        nameMode: settings.nameMode,
        showViewers: settings.showViewers
      },
      theme: getTheme()
    };
  }

  function sendState() {
    if (!rendererReady || !overlayWindow || overlayWindow.isDestroyed?.()) return;
    overlayWindow.webContents?.send?.(STATE_CHANNEL, viewState());
  }

  function positionWindow() {
    if (!overlayWindow || overlayWindow.isDestroyed?.()) return;
    const bounds = resolveOverlayBounds({
      anchor: settings.anchor,
      height: contentSize.height,
      margin: OVERLAY_MARGIN_PX,
      width: contentSize.width,
      workArea: targetWorkArea()
    });
    overlayWindow.setBounds?.(bounds);
  }

  function applyAlwaysOnTop() {
    if (!overlayWindow || overlayWindow.isDestroyed?.()) return;
    overlayWindow.setAlwaysOnTop?.(true, 'screen-saver', 1);
    overlayWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
  }

  function ensureWindow() {
    if (overlayWindow && !overlayWindow.isDestroyed?.()) return;

    const window = new BrowserWindow({
      alwaysOnTop: true,
      autoHideMenuBar: true,
      // Transparent window chrome so the game shows through. Not a kit surface.
      backgroundColor: '#00000000',
      focusable: false,
      frame: false,
      roundedCorners: false,
      fullscreenable: false,
      hasShadow: false,
      height: contentSize.height,
      maximizable: false,
      minimizable: false,
      resizable: false,
      show: false,
      skipTaskbar: true,
      thickFrame: false,
      title: 'VoiceRoom Overlay',
      transparent: true,
      width: contentSize.width,
      ...(platform === 'darwin' ? { type: 'panel', visualEffectState: 'active' } : {}),
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        preload: pathModule.join(__dirname, 'ui/overlay-preload.js'),
        sandbox: true
      }
    });
    overlayWindow = window;

    window.setMenuBarVisibility?.(false);
    applyAlwaysOnTop();
    // The HUD never takes input: every click goes to the game underneath.
    window.setIgnoreMouseEvents?.(true, { forward: true });

    window.on?.('close', (event) => {
      if (disposing || overlayWindow !== window) return;
      event.preventDefault?.();
      hideWindow();
    });

    window.once?.('closed', () => {
      if (overlayWindow === window) clearWindowState();
    });

    window.on?.('hide', () => {
      if (overlayWindow !== window || hiddenForEmpty) return;
      showRequested = false;
      scheduleHiddenDisposal(window);
    });
    window.on?.('show', () => {
      if (overlayWindow === window) clearHiddenTimer();
    });
    scheduleHiddenDisposal(window);

    window.loadFile(pathModule.join(__dirname, 'ui/overlay.html'), { query: localPageQuery() }).catch((error) => {
      if (overlayWindow !== window) return;
      log.warn?.('Failed to load overlay window:', error);
      disposeWindow();
    });
  }

  function clearHiddenTimer() {
    if (hiddenTimer !== null) timers.clearTimeout(hiddenTimer);
    hiddenTimer = null;
  }

  function scheduleHiddenDisposal(window) {
    if (hiddenTimer !== null) return;
    hiddenTimer = timers.setTimeout(() => {
      hiddenTimer = null;
      if (overlayWindow === window && !window.isVisible?.()) disposeWindow();
    }, hiddenGraceMs);
    hiddenTimer?.unref?.();
  }

  function hideWindow() {
    showRequested = false;
    hiddenForEmpty = false;
    const window = overlayWindow;
    if (!window || window.isDestroyed?.()) return;
    if (window.isVisible?.()) window.hide?.();
    scheduleHiddenDisposal(window);
  }

  function showWindow() {
    showRequested = true;
    ensureWindow();
    revealWindow();
  }

  function revealWindow() {
    const window = overlayWindow;
    if (!showRequested || !rendererReady || !window || window.isDestroyed?.()) return;
    const empty = viewState().participants.length === 0;
    if (empty && settings.participants === 'speaking') {
      // Only speakers are listed and it is quiet. The size of the next state is
      // unknown, so wait for the page to measure it before showing again.
      rendererSized = false;
      hiddenForEmpty = true;
      clearHiddenTimer();
      if (window.isVisible?.()) window.hide?.();
      return;
    }
    // The first state is rendered and measured before the window becomes visible.
    if (!rendererSized && !empty) return;
    hiddenForEmpty = false;
    positionWindow();
    applyAlwaysOnTop();
    if (window.isVisible?.() !== true) {
      if (typeof window.showInactive === 'function') window.showInactive();
      else window.show?.();
    }
    if (window.isVisible?.()) clearHiddenTimer();
    // Games that make their own window topmost can cover the HUD; raise it again
    // on every foreground report while it is shown.
    window.moveTop?.();
  }

  // PowerShell polling is not free, so the watcher only runs during a call or
  // while the settings screen is asking which window is in front.
  function watcherWanted() {
    if (disposing) return false;
    if (foregroundLease !== null) return true;
    return callControls.getState().active === true;
  }

  function syncWatcher() {
    const wanted = watcherWanted();
    if (wanted === watcherRunning) return;
    watcherRunning = wanted;
    if (wanted) {
      watcher.start?.();
      return;
    }
    watcher.stop?.();
    foreground = null;
    activeGame = null;
  }

  function syncWindow() {
    if (!supported) return;
    if (disposing) return;
    syncWatcher();
    if (isVisibleNow()) showWindow();
    else hideWindow();
    reportGameMode(isGameModeNow());
  }

  // Game mode for the web app, like Discord's: during a call a game is on screen
  // and the app window is not the one in front. The watcher also detects games
  // when the HUD is disabled.
  function isGameModeNow() {
    if (disposing || previewing || !watcherRunning) return false;
    if (callControls.getState().active !== true) return false;
    if (mainWindow && !mainWindow.isDestroyed?.() && mainWindow.isFocused?.() === true) return false;
    return gameOnScreen();
  }

  function reportGameMode(next) {
    const gameBounds = next ? toDipBounds(activeGame?.bounds) : null;
    if (next === gameMode && isDeepStrictEqual(gameBounds, reportedGameBounds)) return;
    gameMode = next;
    reportedGameBounds = gameBounds;
    try {
      onGameModeChange(gameMode, gameBounds);
    } catch (error) {
      log.warn?.('Game mode listener failed:', error);
    }
  }

  function setContentSize(size) {
    const width = Math.max(MIN_OVERLAY_WIDTH, Math.round(Number(size?.width) || 0));
    const height = Math.max(MIN_OVERLAY_HEIGHT, Math.round(Number(size?.height) || 0));
    if (width === contentSize.width && height === contentSize.height) return;
    contentSize = { height, width };
    if (overlayWindow && !overlayWindow.isDestroyed?.()) {
      overlayWindow.setContentSize?.(width, height);
      positionWindow();
    }
  }

  function clearPreview() {
    if (previewTimer !== null) {
      timers.clearTimeout(previewTimer);
      previewTimer = null;
    }
    previewing = false;
  }

  function startPreview() {
    if (!supported || disposing) return { ok: false, previewMs: 0, settings: getSettings() };
    clearPreview();
    previewing = true;
    syncWindow();
    previewTimer = timers.setTimeout(() => {
      previewTimer = null;
      previewing = false;
      syncWindow();
    }, PREVIEW_MS);
    previewTimer?.unref?.();
    return { ok: true, previewMs: PREVIEW_MS, settings: getSettings() };
  }

  function setSettings(patch) {
    const source = patch && typeof patch === 'object' ? patch : {};
    const next = persistSettings(mergeOverlaySettings(settings, source));
    syncWindow();
    sendState();
    // A participants filter change can empty or refill the list.
    revealWindow();
    return next;
  }

  function setSnapshot(payload) {
    snapshot = sanitizeOverlaySnapshot(payload, { baseUrl: appUrl });
    sendState();
    // An empty list sends no size report, and a speaker who has just appeared must not wait for one.
    if (hiddenForEmpty || viewState().participants.length === 0) revealWindow();
    return snapshot;
  }

  function attachMainWindow(window) {
    detachMainWindow();
    mainWindow = window;
    if (!window) return;
    const sync = () => syncWindow();
    mainListeners = [
      ['blur', sync],
      ['focus', sync],
      ['hide', sync],
      ['show', sync],
      ['closed', () => {
        if (mainWindow === window) mainWindow = null;
        clearPreview();
        disposeWindow();
      }]
    ];
    for (const [eventName, listener] of mainListeners) window.on?.(eventName, listener);
    syncWindow();
  }

  function detachMainWindow() {
    if (mainWindow && mainListeners.length > 0) {
      for (const [eventName, listener] of mainListeners) {
        mainWindow.removeListener?.(eventName, listener);
      }
    }
    mainListeners = [];
    mainWindow = null;
  }

  function clearWindowState() {
    clearHiddenTimer();
    overlayWindow = null;
    rendererReady = false;
    rendererSized = false;
    hiddenForEmpty = false;
    showRequested = false;
  }

  function disposeWindow() {
    const window = overlayWindow;
    clearWindowState();
    if (!window || window.isDestroyed?.()) return;
    try {
      window.destroy?.();
    } catch {
      window.close?.();
    }
  }

  function addAllowedGame(exe) {
    const source = typeof exe === 'string' && exe.trim() ? { exe: exe.trim() } : lastCandidate;
    const classification = classify(source);
    // Only unknown apps need the allowlist; VoiceRoom, browsers and launchers stay out.
    if (classification.reason !== 'not-a-game') return getSettings();
    const next = setSettings({ allowedExecutables: [...settings.allowedExecutables, classification.exe] });
    reclassifyForeground();
    return next;
  }

  function removeAllowedGame(exe) {
    const key = typeof exe === 'string' ? exe.replace(/\//g, '\\').trim().toLowerCase() : '';
    if (!key) return getSettings();
    const allowed = settings.allowedExecutables.filter((item) => item !== key && fileName(item) !== fileName(key));
    const next = setSettings({ allowedExecutables: allowed });
    reclassifyForeground();
    return next;
  }

  function leaseForeground() {
    if (disposing) return;
    if (foregroundLease !== null) timers.clearTimeout(foregroundLease);
    foregroundLease = timers.setTimeout(() => {
      foregroundLease = null;
      syncWindow();
    }, FOREGROUND_LEASE_MS);
    foregroundLease?.unref?.();
    syncWindow();
  }

  // While settings are open VoiceRoom itself is in front, so report the last
  // other window the user was in: that is the game they want to add.
  function getForeground() {
    leaseForeground();
    const current = foreground && foreground.pid !== processPid && isGameCandidate(classify(foreground))
      ? foreground
      : null;
    const source = current || lastCandidate;
    const classification = classify(source);
    return {
      ...describeForeground(classification),
      exe: classification.exe || '',
      title: source?.title || ''
    };
  }

  // For diagnostics: no paths, only the game's file name.
  function getStatus() {
    const watcherStatus = watcher.getStatus?.() || {};
    return {
      enabled: supported && settings.enabled === true,
      ...(!supported ? { supported: false } : {}),
      game: activeGame?.name || '',
      visible: Boolean(overlayWindow && !overlayWindow.isDestroyed?.() && overlayWindow.isVisible?.()),
      watcher: watcherRunning ? watcherStatus.backend || 'unknown' : 'stopped'
    };
  }

  // The GPU process restarted: transparent windows may come back without their
  // z-order, so re-run the visibility logic, which raises the HUD again.
  function recoverFromGpuCrash() {
    if (!overlayWindow || overlayWindow.isDestroyed?.()) return;
    applyAlwaysOnTop();
    syncWindow();
  }

  function dispose() {
    if (disposing) return;
    disposing = true;
    unsubscribeCallState();
    clearPreview();
    if (foregroundLease !== null) {
      timers.clearTimeout(foregroundLease);
      foregroundLease = null;
    }
    watcher.stop?.();
    watcherRunning = false;
    detachMainWindow();
    disposeWindow();
    reportGameMode(false);
  }

  function configureIpc({ ipcMain, isTrustedFrame }) {
    const assertTrustedSender = (event) => {
      if (!isTrustedFrame(event.senderFrame)) {
        throw new Error('Desktop overlay is only available for the configured VoiceRoom URL.');
      }
    };

    const assertOverlaySender = (event) => {
      if (!overlayWindow || event.sender !== overlayWindow.webContents
        || !isOverlayHtmlUrl(event.senderFrame?.url || event.sender?.getURL?.() || '')) {
        throw new Error('Overlay actions are only available from the overlay window.');
      }
    };

    ipcMain.handle(GET_CHANNEL, (event) => {
      assertTrustedSender(event);
      return getSettings();
    });

    ipcMain.handle(SET_CHANNEL, (event, patch) => {
      assertTrustedSender(event);
      return setSettings(patch);
    });

    ipcMain.handle(SNAPSHOT_CHANNEL, (event, payload) => {
      assertTrustedSender(event);
      return setSnapshot(payload);
    });

    ipcMain.handle(PREVIEW_CHANNEL, (event) => {
      assertTrustedSender(event);
      return startPreview();
    });

    ipcMain.handle(READY_CHANNEL, (event) => {
      assertOverlaySender(event);
      rendererReady = true;
      sendState();
      revealWindow();
      return { ok: true };
    });

    ipcMain.handle(SIZE_CHANNEL, (event, size) => {
      assertOverlaySender(event);
      setContentSize(size);
      if (!rendererSized) {
        rendererSized = true;
        revealWindow();
      }
      return { ok: true };
    });

    // Web 2.5.10–2.5.11 still pause the removed overlay hotkey while recording one.
    ipcMain.handle(SUSPEND_CHANNEL, (event) => {
      assertTrustedSender(event);
      return { ok: true };
    });

    ipcMain.handle(FOREGROUND_CHANNEL, (event) => {
      assertTrustedSender(event);
      return getForeground();
    });

    ipcMain.handle(ADD_GAME_CHANNEL, (event, exe) => {
      assertTrustedSender(event);
      return addAllowedGame(exe);
    });

    ipcMain.handle(REMOVE_GAME_CHANNEL, (event, exe) => {
      assertTrustedSender(event);
      return removeAllowedGame(exe);
    });
  }

  const unsubscribeCallState = callControls.onStateChange(({ active }) => {
    if (!active) {
      clearPreview();
      disposeWindow();
    }
    syncWindow();
    sendState();
  });

  return {
    addAllowedGame,
    attachMainWindow,
    configureIpc,
    dispose,
    getForeground,
    getSettings,
    getStatus,
    handleForeground,
    isGameMode: () => gameMode,
    recoverFromGpuCrash,
    refreshTheme: sendState,
    removeAllowedGame,
    setSettings,
    setSnapshot,
    startPreview,
    syncWindow
  };
}

module.exports = {
  ADD_GAME_CHANNEL,
  FOREGROUND_CHANNEL,
  GET_CHANNEL,
  OVERLAY_HIDDEN_GRACE_MS,
  PREVIEW_CHANNEL,
  PREVIEW_MS,
  READY_CHANNEL,
  REMOVE_GAME_CHANNEL,
  SET_CHANNEL,
  SIZE_CHANNEL,
  SNAPSHOT_CHANNEL,
  STATE_CHANNEL,
  SUSPEND_CHANNEL,
  createOverlayController,
  isOverlayHtmlUrl
};
