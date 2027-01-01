'use strict';

const { desktopEntry, linuxDesktopId, writeDesktopFileIfChanged, xdgHome } = require('./app/linux-desktop');
const { HIDDEN_LAUNCH_ARG } = require('./app/launch-mode');
const { SETTINGS_FILE, createDesktopSettingsStore } = require('./desktop-settings');

// The executable's name up to 1.4.6, when productName was "Voice Room".
const LEGACY_EXECUTABLE = 'Voice Room.exe';

const GET_CHANNEL = 'desktop-autostart:get-settings';
const SET_CHANNEL = 'desktop-autostart:set-settings';

function createAutostartController({
  app,
  fs,
  path,
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  desktopId = linuxDesktopId(),
  log = console
}) {
  const settingsStore = createDesktopSettingsStore({ app, fs, log, path });

  function isSupported() {
    return app.isPackaged === true && (platform === 'win32' || platform === 'darwin'
      || (platform === 'linux' && path.posix.isAbsolute(env.APPIMAGE || '')));
  }

  function readStoredSettings() {
    return { startMinimized: settingsStore.read().startMinimized === true };
  }

  function writeStoredSettings(settings) {
    settingsStore.patch({ startMinimized: settings.startMinimized === true });
  }

  // The portable build runs from a temporary extraction directory; the login
  // item must point at the original portable executable instead.
  function windowsExecutablePath() {
    return env.PORTABLE_EXECUTABLE_FILE || execPath;
  }

  function windowsLoginItem(startMinimized) {
    return {
      path: windowsExecutablePath(),
      args: startMinimized ? [HIDDEN_LAUNCH_ARG] : []
    };
  }

  function linuxLoginItemPath() {
    const configHome = xdgHome(env.XDG_CONFIG_HOME, app.getPath('home'), '.config');
    return path.posix.join(configHome, 'autostart', desktopId + '.desktop');
  }

  function readLinuxLoginItem() {
    try {
      return fs.readFileSync(linuxLoginItemPath(), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return '';
    }
  }

  function refreshLinuxLoginItem(appImage = env.APPIMAGE) {
    if (platform !== 'linux' || !isSupported()) return;
    try {
      const existing = readLinuxLoginItem();
      if (existing && !/^Hidden\s*=\s*true\s*$/m.test(existing)) {
        applyLoginItem(true, readStoredSettings().startMinimized, appImage);
      }
    } catch (error) {
      log.warn?.('Failed to refresh the AppImage login item:', error);
    }
  }

  function readOpenAtLogin(startMinimized) {
    if (platform === 'linux') {
      const entry = readLinuxLoginItem();
      return Boolean(entry) && !/^Hidden\s*=\s*true\s*$/m.test(entry);
    }
    if (platform !== 'win32') {
      return app.getLoginItemSettings().openAtLogin === true;
    }

    // Electron matches Run entries by parsing `path` as a command line, so an
    // unquoted path with a space ("…\Voice Room.exe") never matches and
    // `launchItems` comes back empty. It strips surrounding quotes before
    // comparing `openAtLogin`, so the quoted path serves both: `openAtLogin`
    // matches our Run entry (path and args), `launchItems` carries its Task
    // Manager enabled state.
    const executable = windowsExecutablePath();
    const settings = app.getLoginItemSettings({
      ...windowsLoginItem(startMinimized),
      path: `"${executable}"`
    });
    if (settings.openAtLogin !== true) return false;
    const entry = (settings.launchItems || [])
      .find((item) => typeof item?.path === 'string' && item.path.toLowerCase() === executable.toLowerCase());
    return entry?.enabled !== false;
  }

  function getSettings() {
    const { startMinimized } = readStoredSettings();
    if (!isSupported()) {
      return { openAtLogin: false, reason: 'unsupported', startMinimized, supported: false };
    }

    try {
      return { openAtLogin: readOpenAtLogin(startMinimized), startMinimized, supported: true };
    } catch (error) {
      log.warn?.('Failed to read login item settings:', error);
      return { openAtLogin: false, reason: 'read-failed', startMinimized, supported: true };
    }
  }

  function applyLoginItem(openAtLogin, startMinimized, appImage = env.APPIMAGE) {
    if (platform === 'linux') {
      const file = linuxLoginItemPath();
      if (!openAtLogin) {
        fs.rmSync(file, { force: true });
        return;
      }
      const entry = desktopEntry({ appImage, id: desktopId, startMinimized });
      writeDesktopFileIfChanged(file, entry, fs);
      return;
    }
    if (platform === 'win32') {
      // Turning autostart off keeps the Run entry and marks it disabled, the
      // same state Task Manager writes, so the app switch and Task Manager
      // control one startup entry. The uninstaller removes it.
      app.setLoginItemSettings({
        enabled: openAtLogin,
        openAtLogin: true,
        ...windowsLoginItem(startMinimized)
      });
      return;
    }
    app.setLoginItemSettings({ openAtLogin });
  }

  function setSettings(patch = {}) {
    const current = getSettings();
    if (!current.supported) return current;

    const source = patch && typeof patch === 'object' ? patch : {};
    const openAtLogin = typeof source.openAtLogin === 'boolean' ? source.openAtLogin : current.openAtLogin;
    const startMinimized = typeof source.startMinimized === 'boolean'
      ? source.startMinimized
      : current.startMinimized;

    try {
      writeStoredSettings({ startMinimized });
      // Windows stores the hidden-launch flag inside the Run entry itself, so a
      // changed preference re-registers the entry while autostart stays on.
      const hiddenArgChanged = platform !== 'darwin' && openAtLogin && startMinimized !== current.startMinimized;
      if (openAtLogin !== current.openAtLogin || hiddenArgChanged) {
        applyLoginItem(openAtLogin, startMinimized);
      }
    } catch (error) {
      log.warn?.('Failed to update login item settings:', error);
      return { ...getSettings(), reason: 'write-failed' };
    }

    return getSettings();
  }

  // 1.4.7 renamed "Voice Room.exe" to "VoiceRoom.exe" in the same folder. The
  // Run entry keeps its name (the app id) but still points at the old file,
  // which the update removed: register it for this executable with the same
  // hidden-launch flag and Task Manager state.
  function migrateLegacyLoginItem() {
    if (!isSupported() || platform !== 'win32' || env.PORTABLE_EXECUTABLE_FILE) return false;
    const legacyExecutable = path.win32.join(path.win32.dirname(execPath), LEGACY_EXECUTABLE);
    if (legacyExecutable.toLowerCase() === execPath.toLowerCase()) return false;

    try {
      for (const startMinimized of [false, true]) {
        const settings = app.getLoginItemSettings({
          ...windowsLoginItem(startMinimized),
          path: `"${legacyExecutable}"`
        });
        if (settings.openAtLogin !== true) continue;
        const entry = (settings.launchItems || [])
          .find((item) => typeof item?.path === 'string' && item.path.toLowerCase() === legacyExecutable.toLowerCase());
        app.setLoginItemSettings({
          enabled: entry?.enabled !== false,
          openAtLogin: true,
          ...windowsLoginItem(startMinimized)
        });
        return true;
      }
    } catch (error) {
      log.warn?.('Failed to move the login item to the renamed executable:', error);
    }
    return false;
  }

  function configureIpc({ ipcMain, isTrustedFrame }) {
    const assertTrustedSender = (event) => {
      if (!isTrustedFrame(event.senderFrame)) {
        throw new Error('Desktop autostart is only available for the configured VoiceRoom URL.');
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
  }

  return {
    configureIpc,
    getSettings,
    migrateLegacyLoginItem,
    readStoredSettings,
    refreshLinuxLoginItem,
    setSettings
  };
}

module.exports = {
  GET_CHANNEL,
  SETTINGS_FILE,
  SET_CHANNEL,
  createAutostartController
};
