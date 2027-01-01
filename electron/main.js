'use strict';

const { app, BrowserWindow, Menu, Tray, clipboard, dialog, globalShortcut, ipcMain, session, shell, nativeImage, Notification, powerMonitor, powerSaveBlocker } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configureDesktopAttentionIpc } = require('./attention');
const { createAppThemeController } = require('./app-theme');
const { createAutostartController } = require('./autostart');
const { createDesktopSettingsStore } = require('./desktop-settings');
const { createDesktopStatistics } = require('./statistics');
const { createLocaleController, t } = require('./localization');
const { createCallControlsController } = require('./call-controls');
const { createOverlayController } = require('./overlay');
const { createDeepLinkController, findDeepLinkArgument, resolveProtocolScheme } = require('./deep-links');
const { createDiagnosticsController } = require('./diagnostics');
const { getNativeAudioCapabilities, getNativeAudioState } = require('./native/audio');
const { findNativeHotkeyHelper } = require('./native/hotkeys');
const { createCallSurfaces } = require('./window/call-surfaces');
const { createBackgroundThrottlingController } = require('./window/background-throttling');
const { createSystemEventsController } = require('./system-events');
const { createUpdateBridge } = require('./update-bridge');
const { consumeRelaunchIntent, resolveStartHidden, writeRelaunchIntent } = require('./app/launch-mode');
const { LINUX_ICON, desktopEntry, hasLinuxTrayHost, installLinuxDesktopEntry, isWayland, linuxDesktopId, writeDesktopFileIfChanged, xdgHome } = require('./app/linux-desktop');
const { createKeepAwakeController } = require('./keep-awake');
const { getNativeCaptureCapabilities, getNativeCaptureState } = require('./native/capture');
const { createBackgroundUpdateController } = require('./policies/update-background');
const { isUpdateGateBusy, runUpdateGate } = require('./policies/update-gate');
const { readBuildProfile, shouldRunUpdateGateState } = require('./policies/update-gate-policy');
const {
  installMediaDeviceFilter,
  installNativeCaptureBridge,
  loadMainApplication,
  showConnectionLost,
  showRendererRecovery
} = require('./window/bootstrap');
const { retryConnectionNow } = require('./window/connection-recovery');
const log = require('./logger');
const { setThemeSource } = require('./local-page');
const { WINDOW_BACKGROUND, buildDesktopLayoutCss } = require('./shell-theme');
const {
  configureDesktopCaptureIpc,
  configureScreenPickerIpc,
  clearChromiumCaptureOwners,
  isDesktopCaptureBusy,
  recordGrantedDesktopCapture,
  takePendingDesktopCaptureSource
} = require('./desktop-capture');
const { getWindowsCaptureFeaturePolicy } = require('./policies/windows-capture');
const { openAdminInBrowser } = require('./window/open-admin');
const { createWindowLifecycleController } = require('./window/lifecycle');
const { createWindowStateController } = require('./window/state');
const { resolveLinuxTrayIconPath, resolveWindowsTrayIconPath } = require('./window/tray-icon');
const { configureSpellChecker, installContextMenu } = require('./window/context-menu');
const { configureMacApplicationMenu, disableWindowsApplicationMenu } = require('./window/menu-policy');
const { createDevDiagnosticsController } = require('./dev/diagnostics');
const { createAppBootstrap } = require('./app/bootstrap');
const { configureDesktopNotificationsIpc } = require('./notifications');
const { configureDesktopIdleIpc } = require('./idle');
const { configureProcessLoadIpc, createStartupTimings } = require('./process-load');
const { createMemoryWatchdog } = require('./memory-watchdog');
const { createDesktopHotkeyController } = require('./hotkeys');
const { createNativeHotkeyBackend } = require('./native/hotkeys');
const {
  classifyAppUrl,
  getAdminOrigin,
  ensureMacMicrophoneAccess,
  grantMacMediaPermission,
  isPermissionContextTrusted,
  isTrustedDisplayMediaRequest,
  isTrustedFrame,
  isTrustedOrAppLoadingFrame,
  isTrustedUrl,
  getOriginFromUrl,
  readRuntimeConfig,
  setTrustedOrigin
} = require('./security');

const WINDOWS_HW_ENCODER_CHROMIUM_FEATURES = [
  'WebRTCHardwareVideoEncoderFrameDrop',
  'WebRtcAV1HWEncode'
];
const WINDOWS_HW_ENCODER_DISABLED_CHROMIUM_FEATURES = [
  'ForceSoftwareForRtcLowResolutions',
  'WebRtcScreenshareSwEncoding'
];

// Outside a call the hidden window is throttled like a background tab (see
// window/background-throttling.js). Chromium's intensive wake-up throttling
// would then cut it to one timer a minute after five minutes, which starves the
// realtime heartbeat; with it off, hidden timers still run every second or two.
const disabledChromiumFeatures = ['IntensiveWakeUpThrottling'];

const linux = process.platform === 'linux';
// Electron 44 enables GlobalShortcutsPortal on Wayland by default.

// Windows cursor-on-stream status quo: BOTH stock Chromium backends show a
// cursor while apps hide it. WGC lets Windows bake the real cursor into the
// frame ignoring app-level hiding; the legacy DXGI/GDI path goes through
// WebRTC's MouseCursorMonitorWin, which turns the hidden state (GetCursorInfo
// flags == 0) into a phantom default arrow. Don't toggle these flags hoping
// for correct behaviour — it only swaps one artefact for the other.
//
// The real fix is the native capture path (native-capture.js +
// ScreenCursorCapture.exe), which captures without the OS cursor and composites
// it honouring CURSOR_SHOWING. Keep Chromium WGC for Windows 11 and helper-missing
// fallback paths, but avoid forcing it on Windows 10 when the helper is present
// so the temporary Chromium grant does not keep a local yellow border visible.
if (process.platform === 'win32') {
  const nativeCaptureCapabilitiesAtLaunch = getNativeCaptureCapabilities();
  const windowsRelease = os.release();
  // Chromium feature switches are process-start-only, so the WGC screen-capturer
  // choice must be made from launch-time OS/helper state. The native helper is
  // still rechecked when a capture starts, and the renderer keeps its existing
  // fallback to the original Chromium stream if that later check fails.
  const captureFeaturePolicy = getWindowsCaptureFeaturePolicy({
    chromiumWgcOverride: process.env.VOICE_ROOM_CHROMIUM_WGC,
    nativeCaptureAvailable: nativeCaptureCapabilitiesAtLaunch.available,
    release: windowsRelease
  });
  log.info('Windows capture Chromium feature policy:', {
    disabledFeatures: captureFeaturePolicy.disabledFeatures,
    enabledFeatures: captureFeaturePolicy.enabledFeatures,
    nativeCaptureAvailable: nativeCaptureCapabilitiesAtLaunch.available,
    reason: captureFeaturePolicy.reason,
    release: windowsRelease
  });
  const enabledFeatures = [...captureFeaturePolicy.enabledFeatures];
  disabledChromiumFeatures.push(...captureFeaturePolicy.disabledFeatures);

  if (process.env.VOICE_ROOM_WEBRTC_HW_ENCODER !== '0') {
    enabledFeatures.push(...WINDOWS_HW_ENCODER_CHROMIUM_FEATURES);
    disabledChromiumFeatures.push(...WINDOWS_HW_ENCODER_DISABLED_CHROMIUM_FEATURES);
  }

  if (enabledFeatures.length > 0) {
    app.commandLine.appendSwitch('enable-features', enabledFeatures.join(','));
  }
}

// One switch for every platform: a second `disable-features` would replace the first.
app.commandLine.appendSwitch('disable-features', [...new Set(disabledChromiumFeatures)].join(','));

// Rooms auto-join without a page gesture. Electron defaults to the permissive
// autoplay policy, but pin it explicitly so a future Electron/Chromium default
// change never resurfaces the web client's "Разрешить звук" fallback button.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const runtimeConfig = readRuntimeConfig();
const APP_URL = process.env.VOICE_ROOM_URL || runtimeConfig.voiceRoomUrl || '';
const TRUSTED_ORIGIN = getOriginFromUrl(APP_URL);
setTrustedOrigin(TRUSTED_ORIGIN);
const buildProfile = readBuildProfile(app.getAppPath());
const desktopId = linuxDesktopId(!app.isPackaged || buildProfile?.channel === 'dev');
if (linux) app.setDesktopName(desktopId + '.desktop');
const enableNativeVoice = process.platform === 'win32' && process.arch === 'x64'
  && process.env.VOICE_ROOM_NATIVE_VOICE !== '0' && TRUSTED_ORIGIN && TRUSTED_ORIGIN !== 'null';
const nativeVoiceFlag = (name, packaged) => (process.env[name] ?? (packaged === true ? '1' : '0')) === '1';
const enableVoiceOwner = Boolean(enableNativeVoice &&
  nativeVoiceFlag('VOICE_ROOM_NATIVE_OWNER_V2', runtimeConfig.nativeVoice?.owner));
const enablePrivateVoice = Boolean(enableNativeVoice &&
  nativeVoiceFlag('VOICE_ROOM_NATIVE_PRIVATE_V1', runtimeConfig.nativeVoice?.privateCall));
const privateMedia = enablePrivateVoice &&
  nativeVoiceFlag('VOICE_ROOM_NATIVE_PRIVATE_MEDIA_V1', runtimeConfig.nativeVoice?.privateMedia) ? (() => {
  const electron = require('electron');
  const { createPrivateMediaHost, privateMediaAssetsAvailable } = require('./native/voice-private-media-host');
  if (!privateMediaAssetsAvailable()) return undefined;
  const { createPrivateMediaAdmission } = require('./native/voice-private-media-admission');
  const { getDesktopCaptureSources, openDesktopCapturePickerWindow } = require('./desktop-capture/state');
  return {
    admissionFor(sender, binding, seatToken) {
      return createPrivateMediaAdmission({
        fetch: sender.session.fetch.bind(sender.session), origin: TRUSTED_ORIGIN, seatToken, binding
      });
    },
    createHost(sender, options) {
      return createPrivateMediaHost({
        electron, parent: BrowserWindow.fromWebContents(sender), ...options,
        async pickDisplay(window, {audio}) {
          const sources = await getDesktopCaptureSources();
          if (!sources.length) return undefined;
          const picked = await openDesktopCapturePickerWindow(window, sources, {streamAudioEnabled: audio});
          if (picked.cancelled || window.isDestroyed()) return undefined;
          const video = picked.source;
          if (audio && picked.streamAudioEnabled && picked.appAudioOnly) return { unsupported: true };
          return { video, audio: audio && picked.streamAudioEnabled };
        }
      });
    }
  };
})() : undefined;
let voiceSupervisor;
const nativeVoice = enableNativeVoice ? require('./native/voice-ipc').createNativeVoiceIpc({
  app,
  ipcMain,
  log,
  isTrustedFrame,
  trustedOrigin: TRUSTED_ORIGIN,
  enableOwnerV2: enableVoiceOwner,
  enableRawVideo: enableVoiceOwner &&
    nativeVoiceFlag('VOICE_ROOM_EXPERIMENTAL_RAW_VIDEO', runtimeConfig.nativeVoice?.rawVideo),
  enablePrivateV1: enablePrivateVoice,
  privateMedia,
  mediaOrigins: !app.isPackaged || buildProfile?.channel === 'dev'
    ? process.env.VOICE_ROOM_NATIVE_VOICE_ORIGINS
    : undefined,
  startNativeVoice(options) {
    voiceSupervisor ??= require('./native/voice');
    return voiceSupervisor.startNativeVoice(options);
  },
  stopNativeVoice: () => voiceSupervisor?.stopNativeVoice()
}) : null;
if (process.platform === 'win32') {
  app.setAppUserModelId('ru.dazinho.voiceroom');
}
const PICKER_PREVIEW_ENABLED = process.env.VOICE_ROOM_PICKER_PREVIEW === '1';
const ALLOWED_SESSION_PERMISSIONS = new Set([
  'clipboard-sanitized-write',
  'display-capture',
  'fullscreen',
  'media',
  'mediaKeySystem',
  'speaker-selection'
]);
const CHROMIUM_LOG_PATH = (process.env.VOICE_ROOM_CHROMIUM_LOG || path.join(os.tmpdir(), 'voice-room-chromium.log')).trim();
const WEBRTC_CAPTURE_VMODULE = [
  '*desktop_capture*=3',
  '*screen_capturer_win*=3',
  '*window_capturer_win*=3',
  '*desktop_and_cursor_composer*=3',
  '*wgc*=3'
].join(',');
const WEBRTC_INTERNALS_URL = 'chrome://webrtc-internals/';
const DESKTOP_LAYOUT_CSS = buildDesktopLayoutCss();

const devDiagnostics = createDevDiagnosticsController({
  app,
  browserWindow: BrowserWindow,
  chromiumLogPath: CHROMIUM_LOG_PATH,
  fs,
  log,
  readBuildProfile,
  shell,
  webrtcCaptureVmodule: WEBRTC_CAPTURE_VMODULE,
  windowBackground: WINDOW_BACKGROUND,
  webrtcInternalsUrl: WEBRTC_INTERNALS_URL
});

devDiagnostics.configureDevChromiumLogging();

disableWindowsApplicationMenu({ menu: Menu });

const windowLifecycle = createWindowLifecycleController({
  Menu,
  Tray,
  app,
  platform: process.platform,
  resolveTrayIconPath: linux ? resolveLinuxTrayIconPath : resolveWindowsTrayIconPath,
  checkTrayHost: hasLinuxTrayHost,
  log
});

const windowState = createWindowStateController({
  app,
  fs,
  log,
  path,
  // The screen module is only usable after app ready; resolve it lazily.
  screen: {
    getAllDisplays: () => require('electron').screen.getAllDisplays(),
    getDisplayMatching: (bounds) => require('electron').screen.getDisplayMatching(bounds),
    getPrimaryDisplay: () => require('electron').screen.getPrimaryDisplay()
  }
});

const desktopHotkeys = createDesktopHotkeyController({
  globalPushToTalk: nativeVoice?.globalPushToTalk,
  globalShortcut,
  isTrustedFrame,
  log,
  nativeHotkeys: createNativeHotkeyBackend({ app, log }),
  exclusiveNative: linux
});

const keepAwake = createKeepAwakeController({ powerSaveBlocker, log });
desktopHotkeys.onVoiceActiveChange((active) => keepAwake.setVoiceActive(active));

const autostart = createAutostartController({ app, desktopId, fs, log, path });
const desktopSettings = createDesktopSettingsStore({ app, fs, log, path });
// Statistics go only from packaged builds (or on request), so development runs
// never feed a real server's numbers.
const desktopStatistics = createDesktopStatistics({
  fs,
  path,
  getUserDataPath: () => app.getPath('userData'),
  settingsStore: desktopSettings,
  // net.fetch honours `credentials: 'omit'`; load it lazily, it needs app ready.
  fetch: (url, init) => require('electron').net.fetch(url, init),
  origin: app.isPackaged || process.env.VOICE_ROOM_STATISTICS === '1' ? TRUSTED_ORIGIN : '',
  version: app.getVersion(),
  randomUUID: () => require('node:crypto').randomUUID(),
  sample: () => ({ shellVisible: windowLifecycle.isMainWindowVisible(), inCall: isVoiceActive() }),
  log
});
const statisticsToggle = {
  isChecked: () => desktopStatistics.isEnabled(),
  toggle: () => {
    desktopStatistics.setEnabled(!desktopStatistics.isEnabled());
    windowLifecycle.setStatisticsToggle(statisticsToggle);
    configureMacApplicationMenu({ menu: Menu, statisticsToggle });
  }
};
windowLifecycle.setStatisticsToggle(statisticsToggle);
const localeController = createLocaleController({
  app, settingsStore: desktopSettings, getWindows: () => BrowserWindow.getAllWindows(), isTrustedFrame, log
});
const appTheme = createAppThemeController({
  log,
  onChange: () => overlay.refreshTheme(),
  settingsStore: desktopSettings
});
setThemeSource(() => appTheme.getTheme());
let backgroundUpdates = null;
let launchInProgress = null;
let linuxLaunchRequestedVisible = false;
// Replaced by the guarded launcher once the single-instance lock is held.
let requestLaunch = () => Promise.resolve();

const callControls = createCallControlsController({ log });
const systemEvents = createSystemEventsController({ isTrustedUrl, log });
const updateBridge = createUpdateBridge({ isTrustedUrl, log });
const backgroundThrottling = createBackgroundThrottlingController({ log });
const isVoiceActive = () => desktopHotkeys.isVoiceActive() || callControls.getState().active;
const syncVoiceBackgroundThrottling = () => {
  const active = isVoiceActive();
  backgroundThrottling.setVoiceActive(active);
  if (!active) clearChromiumCaptureOwners();
};
desktopHotkeys.onVoiceActiveChange(syncVoiceBackgroundThrottling);
callControls.onStateChange(syncVoiceBackgroundThrottling);
// A call, or a push-to-talk key held in a game, is deliberate use of the app.
desktopHotkeys.onVoiceActiveChange((active) => {
  if (active) desktopStatistics.observe({ inCall: true, trustedUsage: true });
});
callControls.onStateChange((state) => {
  if (state.active) desktopStatistics.observe({ inCall: true, trustedUsage: true });
});
const overlay = createOverlayController({
  BrowserWindow,
  app,
  appUrl: APP_URL,
  callControls,
  fs,
  getTheme: () => appTheme.getTheme(),
  log,
  onGameModeChange: systemEvents.setGameMode,
  path,
  platform: process.platform,
  supported: !isWayland({ commandLine: app.commandLine }),
  screen: {
    getCursorScreenPoint: () => require('electron').screen.getCursorScreenPoint(),
    getDisplayNearestPoint: (point) => require('electron').screen.getDisplayNearestPoint(point),
    getPrimaryDisplay: () => require('electron').screen.getPrimaryDisplay(),
    // Windows only: converts the native helper's physical pixels per monitor.
    ...(process.platform === 'win32'
      ? { screenToDipRect: (window, rect) => require('electron').screen.screenToDipRect(window, rect) }
      : {})
  }
});
let gpuProcessCrashes = 0;
const callSurfaces = createCallSurfaces({
  app,
  Menu,
  dispatch: (action) => callControls.dispatch(action),
  getScaleFactor: () => require('electron').screen.getPrimaryDisplay().scaleFactor,
  log,
  nativeImage,
  platform: process.platform,
  windowLifecycle
});
callControls.onStateChange((state) => callSurfaces.apply(state));
localeController.subscribe(() => {
  windowLifecycle.refreshLocale();
  configureMacApplicationMenu({ menu: Menu, statisticsToggle });
  callSurfaces.apply(callControls.getState());
  const update = backgroundUpdates?.getState?.();
  if (update?.phase === 'ready') {
    windowLifecycle.setUpdateAction({
      click: () => backgroundUpdates?.installNow({ startHidden: false }),
      label: update.version ? t('installVersion', { version: update.version }) : t('installUpdate')
    });
  }
});

const diagnostics = createDiagnosticsController({
  app,
  clipboard,
  getAutostartSettings: () => autostart.getSettings(),
  getHotkeysBackend: () => desktopHotkeys.getBackend(),
  getStreamHealth: () => ({
    audio: getNativeAudioState(),
    capture: getNativeCaptureState(),
    gpuCrashes: gpuProcessCrashes,
    overlay: overlay.getStatus()
  }),
  getNativeHelpers: () => ({
    audio: getNativeAudioCapabilities().nativeSafeLoopback,
    capture: getNativeCaptureCapabilities().available,
    hotkeys: Boolean(findNativeHotkeyHelper({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath }).path)
  }),
  getUpdateState: () => backgroundUpdates?.getState?.() ?? null,
  isVoiceActive,
  log,
  readBuildProfile,
  shell
});
// VOICE_ROOM_PERF_LOG=1 logs process CPU and memory every 10 s, for measuring a
// change in a call, in the tray or next to a game.
const stopPerformanceLog = process.env.VOICE_ROOM_PERF_LOG === '1' ? diagnostics.startPerformanceLog() : null;
windowLifecycle.setDiagnosticsActions({
  copyInfo: () => diagnostics.copyInfo(),
  openLogsFolder: () => {
    void diagnostics.openLogsFolder();
  }
});

const protocolScheme = resolveProtocolScheme({ isPackaged: app.isPackaged, buildProfile });
const deepLinks = createDeepLinkController({
  app,
  appUrl: APP_URL,
  dialog,
  getMainWindow: () => windowLifecycle.getMainWindow(),
  isTrustedFrame,
  isVoiceActive,
  log,
  // macOS keeps running without windows; a link then opens a fresh one.
  onWindowMissing: () => {
    if (!app.isReady() || launchInProgress) return;
    requestLaunch().catch((error) => {
      log.error('Application relaunch for a link failed:', error);
    });
  },
  restoreMainWindow: () => windowLifecycle.restoreMainWindow(),
  scheme: protocolScheme
});

function configureWindowIpc() {
  ipcMain.handle('window:set-fullscreen', (event, fullscreen) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Window controls are only available for the configured VoiceRoom URL.');
    }

    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return false;
    window.setFullScreen(Boolean(fullscreen));
    return window.isFullScreen();
  });

  ipcMain.handle('window:is-fullscreen', (event) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Window controls are only available for the configured VoiceRoom URL.');
    }

    return Boolean(BrowserWindow.fromWebContents(event.sender)?.isFullScreen());
  });

  ipcMain.handle('window:reload-main', (event) => {
    const frameUrl = event.senderFrame?.url || '';
    const fromConnectionScreen = frameUrl.includes('connection-lost.html');
    if (!fromConnectionScreen && !frameUrl.includes('renderer-recovery.html')) {
      throw new Error('Reload is only available from the recovery screen.');
    }

    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return { ok: false };

    if (fromConnectionScreen) return retryConnectionNow(window).then(() => ({ ok: true }));
    return loadMainApplication(window, APP_URL, { dialog, log }).then(() => ({ ok: true }));
  });

  ipcMain.handle('window:open-logs', async (event) => {
    if (!(event.senderFrame?.url || '').includes('renderer-recovery.html')) {
      throw new Error('Logs are only available from the recovery screen.');
    }
    await diagnostics.openLogsFolder();
    return { ok: true };
  });
}

function openAdmin(url) {
  return openAdminInBrowser({
    adminUrl: url,
    siteOrigin: TRUSTED_ORIGIN,
    adminOrigin: getAdminOrigin(TRUSTED_ORIGIN),
    fetchEntry: async (entryUrl) => {
      const response = await session.defaultSession.fetch(entryUrl, {
        headers: { accept: 'application/json' },
        redirect: 'manual'
      });
      if (!response.ok) return null;
      return response.json();
    },
    openExternal: (target) => shell.openExternal(target),
    log
  });
}

// The shell being visible, and the user focusing or typing into the hosted app,
// are the "deliberate use" signals of the daily summary.
function attachStatisticsSignals(window) {
  const isHostedApp = () => isTrustedUrl(window.webContents.getURL?.() || '');
  const visible = () => desktopStatistics.observe({ shellVisible: window.isVisible() });
  window.on('show', visible);
  window.on('restore', visible);
  window.on('focus', () => {
    if (isHostedApp()) desktopStatistics.observe({ shellVisible: true, trustedUsage: true });
  });
  window.webContents.on('before-input-event', () => {
    if (isHostedApp()) desktopStatistics.observe({ trustedUsage: true });
  });
}

const startupTimings = createStartupTimings();
const appBootstrap = createAppBootstrap({
  openAdmin,
  classifyAppUrl,
  app,
  BrowserWindow,
  dialog,
  devDiagnostics,
  ensureMacMicrophoneAccess,
  grantMacMediaPermission,
  isPermissionContextTrusted,
  isTrustedDisplayMediaRequest,
  isTrustedUrl,
  installMediaDeviceFilter,
  installNativeCaptureBridge,
  log,
  loadMainApplication,
  showConnectionLost,
  readBuildProfile,
  showRendererRecovery,
  recordGrantedDesktopCapture,
  configureDesktopCaptureIpc,
  configureScreenPickerIpc,
  runUpdateGate,
  shell,
  takePendingDesktopCaptureSource,
  appUrl: APP_URL,
  allowedSessionPermissions: ALLOWED_SESSION_PERMISSIONS,
  desktopLayoutCss: DESKTOP_LAYOUT_CSS,
  previewEnabled: PICKER_PREVIEW_ENABLED,
  startupTimings,
  mainWindowArguments: [
    ...(TRUSTED_ORIGIN && TRUSTED_ORIGIN !== 'null' ? [`--voice-room-statistics-origin=${TRUSTED_ORIGIN}`] : []),
    ...(nativeVoice ? [`--voice-room-native-voice-origin=${TRUSTED_ORIGIN}`,
      ...(enableVoiceOwner || enablePrivateVoice ? ['--voice-room-defer-mic-warmup'] : [])] : [])
  ],
  canBrowserCapture: () => nativeVoice?.canBrowserCapture() !== false,
  onMainWindowCreated: (window) => {
    nativeVoice?.attachWindow(window);
    backgroundThrottling.attachWindow(window);
    systemEvents.attachWindow(window);
    updateBridge.attachWindow(window);
    deepLinks.attachWindow(window);
    callSurfaces.attachWindow(window);
    attachStatisticsSignals(window);
    overlay.attachMainWindow(window);
    if (linux) {
      window.once('ready-to-show', () => {
        if (linuxLaunchRequestedVisible) windowLifecycle.restoreMainWindow();
      });
    }
    installContextMenu(window, { Menu, clipboard, log });
    configureSpellChecker(window.webContents.session, { log });
  },
  resolveLaunchUrl: () => deepLinks.takeInitialUrl(),
  windowLifecycle,
  windowState
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  const portablePath = linux ? process.env.APPIMAGE
    : process.platform === 'win32' ? process.env.PORTABLE_EXECUTABLE_FILE : '';
  const memoryWatchdog = createMemoryWatchdog({
    app,
    fs,
    path,
    settingsStore: desktopSettings,
    getIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    getActivity: () => ({
      callActive: isVoiceActive(),
      captureActive: getNativeCaptureState().active || getNativeAudioState().active || isDesktopCaptureBusy(),
      updateBusy: launchInProgress !== null || isUpdateGateBusy() || backgroundUpdates?.isBusy() === true
    }),
    isMainWindowVisible: windowLifecycle.isMainWindowVisible,
    relaunchOptions: {
      // Replaying the original deep link would override the tray relaunch intent.
      args: process.argv.slice(1).filter((arg) => !findDeepLinkArgument([arg], protocolScheme)),
      ...(portablePath ? { execPath: portablePath } : {})
    },
    log
  });

  // macOS delivers links through open-url, possibly before the app is ready.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    deepLinks.handleUrl(url);
  });

  app.on('second-instance', (_event, argv) => {
    if (linux) linuxLaunchRequestedVisible = true;
    windowLifecycle.restoreMainWindow();
    deepLinks.handleArgv(argv);
  });

  app.on('before-quit', (event) => {
    memoryWatchdog.stop();
    if (nativeVoice?.handleQuit(event)) return;
    windowLifecycle.requestQuit();
    overlay.dispose();
  });

  // A GPU process crash (often a driver reset mid-game) freezes streams and can
  // drop the overlay's z-order. Chromium restarts the process; log it and put the
  // overlay back on top.
  app.on('child-process-gone', (_event, details) => {
    if (details?.reason === 'clean-exit') return;
    log.warn('Child process gone:', {
      exitCode: details?.exitCode,
      name: details?.name || details?.serviceName || '',
      reason: details?.reason,
      type: details?.type
    });
    if (details?.type !== 'GPU') return;
    gpuProcessCrashes += 1;
    setTimeout(() => overlay.recoverFromGpuCrash(), 1000).unref?.();
  });

  app.on('will-quit', () => {
    desktopHotkeys.dispose();
    keepAwake.dispose();
    systemEvents.dispose();
    stopPerformanceLog?.();
    backgroundUpdates?.dispose();
    updateBridge.dispose();
    // Report the day's use now; the send is not awaited, the queue is saved anyway.
    desktopStatistics.finalize();
    desktopStatistics.dispose();
  });

  function resolveInitialStartHidden() {
    if (PICKER_PREVIEW_ENABLED) return false;

    const relaunchIntent = consumeRelaunchIntent({ fs, path, userDataPath: app.getPath('userData') });
    // A link click is an explicit request to see the app, even at login.
    if (deepLinks.hasInitialLink() || (linux && (linuxLaunchRequestedVisible || !windowLifecycle.hasTray()))) return false;
    let loginItemSettings = null;
    if (process.platform === 'darwin' && app.isPackaged) {
      try {
        loginItemSettings = app.getLoginItemSettings();
      } catch (error) {
        log.warn('Failed to read macOS login item state:', error);
      }
    }

    return resolveStartHidden({
      argv: process.argv,
      loginItemSettings,
      platform: process.platform,
      relaunchIntent,
      startMinimized: autostart.readStoredSettings().startMinimized
    });
  }

  function startBackgroundUpdates(gate) {
    if (backgroundUpdates) return;
    const enabled = shouldRunUpdateGateState({
      appPath: app.getAppPath(),
      isPackaged: app.isPackaged,
      previewEnabled: PICKER_PREVIEW_ENABLED
    });
    if (!enabled) return;

    backgroundUpdates = createBackgroundUpdateController({
      autoUpdater: require('electron-updater').autoUpdater,
      beforeInstall: ({ startHidden }) => {
        writeRelaunchIntent({ fs, path, startHidden, userDataPath: app.getPath('userData') });
      },
      isMainWindowVisible: () => windowLifecycle.isMainWindowVisible(),
      isVoiceActive: () => desktopHotkeys.isVoiceActive(),
      log,
      onStateChange: ({ phase, version }) => {
        windowLifecycle.setUpdateAction(phase === 'ready'
          ? {
              click: () => backgroundUpdates?.installNow({ startHidden: false }),
              label: version ? t('installVersion', { version }) : t('installUpdate')
            }
          : null);
        // The page shows the same update in its own notice.
        updateBridge.publish();
      }
    });
    updateBridge.attachUpdater(backgroundUpdates);
    backgroundUpdates.installPowerMonitor(powerMonitor);
    backgroundUpdates.start({
      lastCheckFailed: gate.updateError === true,
      updatePending: gate.updateAvailable === true
    });
  }

  // One launch at a time: the Dock, second instances and links share the guard.
  function launchApplication(options) {
    if (launchInProgress) return launchInProgress;
    launchInProgress = (async () => {
      const gate = await appBootstrap.launchApplication(options);
      if (gate?.ok) startBackgroundUpdates(gate);
    })().finally(() => {
      launchInProgress = null;
    });
    return launchInProgress;
  }
  requestLaunch = launchApplication;

  deepLinks.captureInitialArgv(process.argv);

  app.whenReady().then(async () => {
    startupTimings.mark('appReadyMs');
    localeController.initialize();
    configureMacApplicationMenu({ menu: Menu, statisticsToggle });
    localeController.configureIpc(ipcMain);
    // Process-wide IPC handlers and power-monitor listeners must be installed
    // once. On macOS, closing the last window keeps the app alive and a later
    // dock activation only needs to recreate the BrowserWindow.
    if (autostart.migrateLegacyLoginItem()) {
      log.info('Autostart moved from the old "Voice Room.exe" entry');
    }
    try {
      configureWindowIpc();
      nativeVoice?.configure();
      configureDesktopIdleIpc({
        ipcMain,
        powerMonitor,
        isTrustedFrame
      });
      configureProcessLoadIpc({ ipcMain, app, os, isTrustedFrame, startupTimings });
      configureDesktopNotificationsIpc({
        ipcMain,
        Notification,
        isTrustedFrame,
        openRoute: (route) => deepLinks.openRoute(route),
        restoreMainWindow: () => windowLifecycle.restoreMainWindow()
      });
      configureDesktopAttentionIpc({
        app,
        BrowserWindow,
        ipcMain,
        isTrustedFrame,
        nativeImage
      });
      desktopHotkeys.install(ipcMain);
      desktopHotkeys.installPowerMonitor(powerMonitor);
      keepAwake.installPowerMonitor(powerMonitor);
      systemEvents.installPowerMonitor(powerMonitor);
      systemEvents.configureIpc({ ipcMain, isTrustedFrame });
      updateBridge.configureIpc({ ipcMain, isTrustedFrame });
      desktopStatistics.configureIpc({ ipcMain, isTrustedFrame });
      autostart.configureIpc({ ipcMain, isTrustedFrame });
      appTheme.configureIpc({ ipcMain, isTrustedFrame });
      callControls.configureIpc({ ipcMain, isTrustedFrame });
      overlay.configureIpc({ ipcMain, isTrustedFrame });
      diagnostics.configureIpc({ ipcMain, isTrustedFrame });
      deepLinks.configureIpc({ ipcMain });
      if (!PICKER_PREVIEW_ENABLED) {
        if (linux && app.isPackaged && path.isAbsolute(process.env.APPIMAGE || '')) {
          const dataHome = xdgHome(process.env.XDG_DATA_HOME, app.getPath('home'), '.local/share');
          setImmediate(() => autostart.refreshLinuxLoginItem());
          void installLinuxDesktopEntry({
            appImage: process.env.APPIMAGE,
            dataHome,
            id: desktopId,
            scheme: protocolScheme,
            iconPath: path.join(app.getAppPath(), LINUX_ICON)
          }).catch((error) => log.warn('Failed to install Linux desktop integration:', error));
          if (shouldRunUpdateGateState({ isPackaged: app.isPackaged, buildProfile })) {
            require('electron-updater').autoUpdater.on('appimage-filename-updated', (appImage) => {
              // An update on quit can move the versioned file without launching it again.
              try {
                const file = path.join(dataHome, 'applications', desktopId + '.desktop');
                writeDesktopFileIfChanged(file, desktopEntry({ appImage, id: desktopId, scheme: protocolScheme }), fs);
              } catch (error) {
                log.warn('Failed to refresh the AppImage launcher after an update:', error);
              }
              autostart.refreshLinuxLoginItem(appImage);
            });
          }
        } else if (!linux) {
          deepLinks.registerProtocol();
        }
      }
    } catch (error) {
      log.error('Application service setup failed:', error);
      app.quit();
      return;
    }

    // Local bookkeeping and a detached send: never waits on the network.
    desktopStatistics.start();
    if (linux && !PICKER_PREVIEW_ENABLED) await windowLifecycle.installTray();
    launchApplication({ startHidden: resolveInitialStartHidden() }).catch((error) => {
      log.error('Application launch failed:', error);
      app.quit();
    });
    if (!PICKER_PREVIEW_ENABLED) memoryWatchdog.start();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        launchApplication().catch((error) => {
          log.error('Application relaunch failed:', error);
          app.quit();
        });
        return;
      }
      // macOS: a login-item launch keeps the window hidden until the Dock icon
      // is clicked.
      windowLifecycle.restoreMainWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (linux) {
    // The updater closes its splash just before bootstrap creates the main window.
    setImmediate(() => { if (BrowserWindow.getAllWindows().length === 0) app.quit(); });
  } else if (windowLifecycle.shouldQuitForWindowAllClosed()) {
    app.quit();
  }
});
