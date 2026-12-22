'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const { shouldRunUpdateGateState } = require('./update-gate-policy');
const {
  checkSiteAvailability,
  createCheckingState,
  createDownloadingState,
  createInstallingState,
  createSiteUnavailableState,
  createUpdateErrorState
} = require('./update-gate-state');
const log = require('../logger');
const { localPageQuery } = require('../local-page');
const { WINDOW_BACKGROUND, getMainWindowChromeOptions } = require('../shell-theme');

const CHECK_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
let updateGateConfigured = false;
let activeGateSession = null;
let downloadsInFlight = 0;
let installing = false;

function isUpdateGateBusy() {
  return downloadsInFlight > 0 || installing;
}

function shouldRunUpdateGate(options = {}) {
  const shouldRun = shouldRunUpdateGateState({
    appPath: app.getAppPath(),
    isPackaged: app.isPackaged,
    previewEnabled: options.previewEnabled
  });

  if (!shouldRun && process.platform === 'darwin' && app.isPackaged) {
    log.info('Skipping macOS update gate: auto-update is disabled until Apple code signing is enabled.');
  }

  return shouldRun;
}

function getAutoUpdater() {
  return require('electron-updater').autoUpdater;
}


function readCurrentVersion() {
  try {
    return app.getVersion();
  } catch {
    return null;
  }
}

// The updater cancels a download through its own token. Without one a download
// that timed out would keep running behind a retry.
function createCancellationToken(options) {
  if (typeof options.createCancellationToken === 'function') return options.createCancellationToken();
  if (options.autoUpdater) return null;
  try {
    return new (require('electron-updater').CancellationToken)();
  } catch {
    return null;
  }
}

function createUpdateSplashWindow() {
  const window = new BrowserWindow({
    backgroundColor: WINDOW_BACKGROUND,
    // The page draws a bare 32px strip; the system only adds the close button
    // (Windows overlay) or the traffic lights (macOS).
    ...getMainWindowChromeOptions(),
    height: 440,
    maximizable: false,
    minimizable: false,
    resizable: false,
    show: false,
    title: 'VoiceRoom',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : {}),
    useContentSize: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '../ui/update-preload.js'),
      sandbox: true
    },
    width: 400
  });

  window.setMenuBarVisibility(false);
  return window;
}

function sendState(window, state) {
  if (window && !window.isDestroyed()) {
    window.webContents.send('update-gate:state', state);
  }
}

function configureUpdateGateIpc() {
  if (updateGateConfigured) return;
  updateGateConfigured = true;

  ipcMain.handle('update-gate:quit', () => {
    app.quit();
    return { ok: true };
  });

  ipcMain.handle('update-gate:proceed', () => {
    if (typeof activeGateSession?.proceed !== 'function') return { ok: false };
    activeGateSession.proceed();
    return { ok: true };
  });

  ipcMain.handle('update-gate:retry', () => ({ ok: activeGateSession?.retry?.() === true }));
}

function attachAutoUpdaterHandlers(autoUpdater, handlers) {
  const events = [
    'checking-for-update',
    'update-available',
    'update-not-available',
    'download-progress',
    'update-downloaded',
    'error'
  ];

  for (const eventName of events) {
    autoUpdater.on(eventName, handlers[eventName]);
  }

  return () => {
    for (const eventName of events) {
      autoUpdater.removeListener(eventName, handlers[eventName]);
    }
  };
}

function runUpdateGate(options = {}) {
  configureUpdateGateIpc();

  if (!shouldRunUpdateGate(options)) {
    return Promise.resolve({ ok: true });
  }

  const autoUpdater = options.autoUpdater || getAutoUpdater();
  autoUpdater.logger = log;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.disableDifferentialDownload = true;

  // Silent gates run for hidden launches (autostart to tray, background update
  // relaunch): no splash, never block on errors, and leave downloads to the
  // background updater so the app is usable from the tray right away.
  const silent = options.silent === true;
  const splash = silent ? null : createUpdateSplashWindow();
  const currentVersion = readCurrentVersion();

  return new Promise((resolve) => {
    let settled = false;
    let checkTimer = null;
    let downloadTimer = null;
    let detachHandlers = null;
    let downloadToken = null;
    let fallbackStarted = false;
    let nextVersion = null;
    // Every check starts a new attempt. What an older attempt reports late (a
    // download that fails after its timeout, a check that rejects) is ignored.
    let attempt = 0;
    let retryable = false;
    const gateSession = { proceed: null, retry: null };
    activeGateSession = gateSession;

    function clearTimers() {
      if (checkTimer) clearTimeout(checkTimer);
      if (downloadTimer) clearTimeout(downloadTimer);
      checkTimer = null;
      downloadTimer = null;
    }

    function stopAttempt() {
      clearTimers();
      detachHandlers?.();
      detachHandlers = null;
      const token = downloadToken;
      downloadToken = null;
      try {
        token?.cancel();
      } catch {
        // Nothing left to cancel.
      }
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      stopAttempt();
      gateSession.proceed = null;
      gateSession.retry = null;
      if (activeGateSession === gateSession) activeGateSession = null;
      if (splash && !splash.isDestroyed()) splash.close();
      resolve(result);
    }

    function proceedAfterUpdateError() {
      finish({ ok: true, updateError: true });
    }

    async function handleUpdateFailure(error, id) {
      if (settled || fallbackStarted || id !== attempt) return;
      fallbackStarted = true;
      stopAttempt();
      if (error) log.error('Auto-updater unavailable:', error);
      if (silent) {
        finish({ ok: true, updateError: true });
        return;
      }
      sendState(splash, createUpdateErrorState({ canProceed: false, currentVersion }));

      const siteAvailable = await Promise.resolve()
        .then(() => (options.checkSiteAvailability || checkSiteAvailability)(options.appUrl))
        .catch(() => false);
      if (settled || id !== attempt) return;

      retryable = true;
      if (!siteAvailable) {
        sendState(splash, createSiteUnavailableState({ currentVersion }));
        return;
      }

      gateSession.proceed = proceedAfterUpdateError;
      sendState(splash, createUpdateErrorState({ currentVersion }));
    }

    function startDownload(id) {
      const token = createCancellationToken(options);
      downloadToken = token;
      downloadsInFlight += 1;
      Promise.resolve()
        .then(() => autoUpdater.downloadUpdate(token || undefined))
        .catch((error) => {
          if (id !== attempt) {
            log.info('Ignoring the failure of an abandoned update download:', error?.message || error);
            return undefined;
          }
          log.error('Update download failed:', error);
          return handleUpdateFailure(error, id);
        })
        .finally(() => { downloadsInFlight -= 1; });
    }

    function createHandlers(id) {
      const isCurrent = () => !settled && id === attempt;
      return {
        'checking-for-update': () => {
          if (isCurrent()) sendState(splash, createCheckingState({ currentVersion }));
        },
        'update-available': (info) => {
          if (!isCurrent()) return;
          clearTimers();
          if (silent) {
            finish({ ok: true, updateAvailable: true });
            return;
          }
          nextVersion = info?.version || null;
          sendState(splash, createDownloadingState({ currentVersion, nextVersion }));
          downloadTimer = setTimeout(() => {
            handleUpdateFailure(new Error('Update download timed out.'), id);
          }, DOWNLOAD_TIMEOUT_MS);
          downloadTimer.unref?.();
          startDownload(id);
        },
        'update-not-available': () => {
          if (isCurrent()) finish({ ok: true });
        },
        'download-progress': (progress) => {
          if (!isCurrent()) return;
          sendState(splash, createDownloadingState({
            currentVersion,
            nextVersion,
            percent: progress?.percent,
            total: progress?.total,
            transferred: progress?.transferred
          }));
        },
        'update-downloaded': (info) => {
          if (!isCurrent()) return;
          installing = true;
          clearTimers();
          nextVersion = info?.version || nextVersion;
          sendState(splash, createInstallingState({ currentVersion, nextVersion }));
          setTimeout(() => {
            autoUpdater.quitAndInstall(true, true);
          }, 400);
        },
        error: (error) => {
          handleUpdateFailure(error, id);
        }
      };
    }

    function beginAttempt() {
      attempt += 1;
      fallbackStarted = false;
      retryable = false;
      nextVersion = null;
      gateSession.proceed = null;
      detachHandlers = attachAutoUpdaterHandlers(autoUpdater, createHandlers(attempt));
      return attempt;
    }

    function startCheck(id) {
      sendState(splash, createCheckingState({ currentVersion }));
      checkTimer = setTimeout(() => {
        handleUpdateFailure(new Error('Update check timed out.'), id);
      }, CHECK_TIMEOUT_MS);
      checkTimer.unref?.();

      // The updater hands back its earlier promise while a check is still
      // running, so a retry may wait on the very check that timed out.
      Promise.resolve()
        .then(() => autoUpdater.checkForUpdates())
        .catch((error) => {
          if (id !== attempt) return;
          log.error('Update check failed:', error);
          handleUpdateFailure(error, id);
        });
    }

    // Starts again in the same window after an update error or the offline screen.
    gateSession.retry = () => {
      if (settled || !retryable || !splash || splash.isDestroyed()) return false;
      stopAttempt();
      startCheck(beginAttempt());
      return true;
    };

    const firstAttempt = beginAttempt();

    if (!splash) {
      startCheck(firstAttempt);
      return;
    }

    splash.once('ready-to-show', () => {
      splash.show();
      startCheck(firstAttempt);
    });

    splash.loadFile(path.join(__dirname, '../ui/update-splash.html'), { query: localPageQuery() }).catch((error) => {
      log.error('Failed to open update splash:', error);
      handleUpdateFailure(error, firstAttempt);
    });
  });
}

module.exports = {
  isUpdateGateBusy,
  runUpdateGate,
  shouldRunUpdateGate
};
