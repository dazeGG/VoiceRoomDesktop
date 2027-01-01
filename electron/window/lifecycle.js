'use strict';

const { t } = require('../localization');

const {
  isAltF4Input,
  shouldHideToTrayOnClose,
  shouldQuitWhenAllWindowsClosed,
  shouldUseWindowsTray
} = require('./lifecycle-policy');

function createWindowLifecycleController({
  Menu,
  Tray,
  app,
  platform = process.platform,
  resolveTrayIconPath,
  checkTrayHost = async () => false,
  trayRetryMs = 5000,
  log = console
}) {
  let mainWindow = null;
  let nextCloseIsExplicit = false;
  let quitRequested = false;
  let tray = null;
  let trayCheckTimer = null;
  let updateAction = null;
  let callMenu = { inCall: false, items: [], tooltip: 'VoiceRoom' };
  let diagnosticsActions = null;
  let statisticsToggle = null;

  function attachMainWindow(window) {
    mainWindow = window;

    window.once('closed', () => {
      if (mainWindow === window) mainWindow = null;
      if (quitRequested && tray) {
        tray.destroy();
        tray = null;
      }
    });

    window.on('close', (event) => {
      const closeIsExplicit = consumeExplicitCloseRequest();
      if (closeIsExplicit) {
        quitRequested = true;
        return;
      }
      if (!shouldHideToTrayOnClose({ isExplicitQuit: quitRequested, platform, trayEnabled: Boolean(tray) })) return;
      event.preventDefault();
      window.hide();
      watchHiddenWindow();
    });

    installExplicitQuitShortcut(window);
  }

  // At login the app can start before the desktop's tray host does.
  function installTray(retriesLeft = 12) {
    if (tray) return;
    if (platform === 'linux') {
      return checkTrayHost().then((hasHost) => {
        if (tray || quitRequested) return;
        if (hasHost) createTray();
        else if (retriesLeft > 0) setTimeout(() => installTray(retriesLeft - 1), trayRetryMs).unref?.();
      }).catch((error) => {
        tray?.destroy();
        tray = null;
        log.warn?.('Linux tray is unavailable:', error);
      });
    }
    if (shouldUseWindowsTray(platform)) createTray();
  }

  function createTray() {
    tray = new Tray(resolveTrayIconPath({ inCall: callMenu.inCall }));
    tray.setToolTip(callMenu.tooltip);
    tray.setContextMenu(buildTrayMenu());
    tray.on('click', restoreMainWindow);
    tray.on('double-click', restoreMainWindow);
  }

  function watchHiddenWindow() {
    if (platform !== 'linux' || trayCheckTimer || !tray || !getMainWindow() || isMainWindowVisible()) return;
    trayCheckTimer = setTimeout(async () => {
      const hasHost = await checkTrayHost();
      trayCheckTimer = null;
      if (!hasHost && tray && !quitRequested) {
        tray.destroy();
        tray = null;
        restoreMainWindow();
      }
      watchHiddenWindow();
    }, 5000);
    trayCheckTimer.unref?.();
  }

  // Sections are joined with separators, so no combination of them can leave a
  // doubled, leading or trailing separator.
  function buildTrayMenu() {
    const sections = [
      [
        { label: t('open'), click: restoreMainWindow },
        ...(updateAction ? [{ label: updateAction.label, click: updateAction.click }] : [])
      ],
      callMenu.items,
      [
        ...(statisticsToggle
          ? [{
            label: t('anonymousStatistics'),
            type: 'checkbox',
            checked: statisticsToggle.isChecked(),
            click: statisticsToggle.toggle
          }]
          : []),
        ...(diagnosticsActions
          ? [{
            label: t('diagnostics'),
            submenu: [
              { label: t('openLogs'), click: diagnosticsActions.openLogsFolder },
              { label: t('copySystem'), click: diagnosticsActions.copyInfo }
            ]
          }]
          : [])
      ],
      [{
        label: t('quit'),
        click: () => {
          requestQuit();
          app.quit();
        }
      }]
    ];
    const template = sections
      .filter((section) => section.length > 0)
      .flatMap((section, index) => (index === 0 ? section : [{ type: 'separator' }, ...section]));
    return Menu.buildFromTemplate(template);
  }

  function setUpdateAction(action) {
    updateAction = action && typeof action.click === 'function'
      ? { label: String(action.label || t('restartUpdate')), click: action.click }
      : null;
    if (tray) tray.setContextMenu(buildTrayMenu());
  }

  function setCallMenu({ inCall = false, items = [], tooltip = 'VoiceRoom' } = {}) {
    const iconChanged = Boolean(inCall) !== callMenu.inCall;
    callMenu = { inCall: Boolean(inCall), items: Array.isArray(items) ? items : [], tooltip: String(tooltip) };
    if (!tray) return;
    tray.setContextMenu(buildTrayMenu());
    tray.setToolTip(callMenu.tooltip);
    if (iconChanged) tray.setImage(resolveTrayIconPath({ inCall: callMenu.inCall }));
  }

  function setDiagnosticsActions(actions) {
    diagnosticsActions = actions
      && typeof actions.openLogsFolder === 'function'
      && typeof actions.copyInfo === 'function'
      ? { copyInfo: actions.copyInfo, openLogsFolder: actions.openLogsFolder }
      : null;
    if (tray) tray.setContextMenu(buildTrayMenu());
  }

  function setStatisticsToggle(toggle) {
    statisticsToggle = toggle && typeof toggle.isChecked === 'function' && typeof toggle.toggle === 'function'
      ? { isChecked: toggle.isChecked, toggle: toggle.toggle }
      : null;
    if (tray) tray.setContextMenu(buildTrayMenu());
  }

  function getMainWindow() {
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  }

  function isMainWindowVisible() {
    return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  }

  function installExplicitQuitShortcut(window) {
    if (!shouldUseWindowsTray(platform)) return;

    window.webContents.on('before-input-event', (_event, input) => {
      if (isAltF4Input(input)) requestNextCloseQuit();
    });
  }

  function restoreMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    return true;
  }

  function requestQuit() {
    quitRequested = true;
  }

  function requestNextCloseQuit() {
    nextCloseIsExplicit = true;
  }

  function consumeExplicitCloseRequest() {
    if (!nextCloseIsExplicit) return false;
    nextCloseIsExplicit = false;
    return true;
  }

  function shouldQuitForWindowAllClosed() {
    return shouldQuitWhenAllWindowsClosed({
      isExplicitQuit: quitRequested,
      platform,
      trayEnabled: Boolean(tray)
    });
  }

  function hasTray() {
    return Boolean(tray);
  }

  function isQuitRequested() {
    return quitRequested;
  }

  return {
    attachMainWindow,
    getMainWindow,
    hasTray,
    installTray,
    watchHiddenWindow,
    isMainWindowVisible,
    isQuitRequested,
    refreshLocale: () => { if (tray) tray.setContextMenu(buildTrayMenu()); },
    requestQuit,
    restoreMainWindow,
    setCallMenu,
    setDiagnosticsActions,
    setStatisticsToggle,
    setUpdateAction,
    shouldQuitForWindowAllClosed
  };
}

module.exports = {
  createWindowLifecycleController
};
