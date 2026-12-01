'use strict';

const { getLocale, t } = require('../localization');

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const { shouldRunUpdateGateState } = require('./update-gate-policy');
const {
  checkSiteAvailability,
  createSiteUnavailableState,
  createUpdateErrorState
} = require('./update-gate-state');
const log = require('../logger');
const { WINDOW_BACKGROUND } = require('../shell-theme');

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


function createUpdateSplashWindow() {
  const window = new BrowserWindow({
    backgroundColor: WINDOW_BACKGROUND,
    height: 320,
    maximizable: false,
    minimizable: false,
    resizable: false,
    show: false,
    title: 'VoiceRoom',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '../ui/update-preload.js'),
      sandbox: true
    },
    width: 460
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

  return new Promise((resolve) => {
    let settled = false;
    let checkTimer = null;
    let downloadTimer = null;
    let detachHandlers = null;
    let fallbackStarted = false;
    const gateSession = { proceed: null };
    activeGateSession = gateSession;

    function clearTimers() {
      if (checkTimer) clearTimeout(checkTimer);
      if (downloadTimer) clearTimeout(downloadTimer);
      checkTimer = null;
      downloadTimer = null;
    }

    function cleanup() {
      clearTimers();
      detachHandlers?.();
      detachHandlers = null;
      if (activeGateSession === gateSession) activeGateSession = null;
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      cleanup();
      if (splash && !splash.isDestroyed()) splash.close();
      resolve(result);
    }

    function proceedAfterUpdateError() {
      finish({ ok: true, updateError: true });
    }

    async function handleUpdateFailure(error) {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;
      cleanup();
      if (error) log.error('Auto-updater unavailable:', error);
      if (silent) {
        finish({ ok: true, updateError: true });
        return;
      }
      sendState(splash, createUpdateErrorState({ canProceed: false }));

      const siteAvailable = await (options.checkSiteAvailability || checkSiteAvailability)(options.appUrl);
      if (settled) return;

      if (!siteAvailable) {
        sendState(splash, createSiteUnavailableState());
        return;
      }

      activeGateSession = gateSession;
      gateSession.proceed = proceedAfterUpdateError;
      sendState(splash, createUpdateErrorState());
    }

    detachHandlers = attachAutoUpdaterHandlers(autoUpdater, {
      'checking-for-update': () => {
        sendState(splash, {
          blocked: false,
          message: t('checkingUpdate'),
          phase: 'checking',
          progress: null
        });
      },
      'update-available': () => {
        clearTimers();
        if (silent) {
          finish({ ok: true, updateAvailable: true });
          return;
        }
        sendState(splash, {
          blocked: false,
          message: t('downloadingUpdate'),
          phase: 'downloading',
          progress: 0
        });
        downloadTimer = setTimeout(() => {
          handleUpdateFailure(new Error('Update download timed out.'));
        }, DOWNLOAD_TIMEOUT_MS);
        downloadTimer.unref?.();
        downloadsInFlight += 1;
        Promise.resolve()
          .then(() => autoUpdater.downloadUpdate())
          .catch((error) => {
            log.error('Update download failed:', error);
            return handleUpdateFailure(error);
          })
          .finally(() => { downloadsInFlight -= 1; });
      },
      'update-not-available': () => {
        finish({ ok: true });
      },
      'download-progress': (progress) => {
        sendState(splash, {
          blocked: false,
          message: t('downloadingUpdate'),
          phase: 'downloading',
          progress: Math.max(0, Math.min(100, Math.round(progress.percent || 0)))
        });
      },
      'update-downloaded': () => {
        installing = true;
        clearTimers();
        sendState(splash, {
          blocked: false,
          message: t('installingUpdate'),
          phase: 'installing',
          progress: 100
        });
        setTimeout(() => {
          autoUpdater.quitAndInstall(true, true);
        }, 400);
      },
      error: (error) => {
        handleUpdateFailure(error);
      }
    });

    function startCheck() {
      checkTimer = setTimeout(() => {
        handleUpdateFailure(new Error('Update check timed out.'));
      }, CHECK_TIMEOUT_MS);
      checkTimer.unref?.();

      autoUpdater.checkForUpdates().catch((error) => {
        log.error('Update check failed:', error);
        handleUpdateFailure(error);
      });
    }

    if (!splash) {
      startCheck();
      return;
    }

    splash.once('ready-to-show', () => {
      splash.show();
      sendState(splash, {
        blocked: false,
        message: t('checkingUpdate'),
        phase: 'checking',
        progress: null
      });
      startCheck();
    });

    splash.loadFile(path.join(__dirname, '../ui/update-splash.html'), { query: { locale: getLocale() } }).catch((error) => {
      log.error('Failed to open update splash:', error);
      handleUpdateFailure(error);
    });
  });
}

module.exports = {
  isUpdateGateBusy,
  runUpdateGate,
  shouldRunUpdateGate
};
