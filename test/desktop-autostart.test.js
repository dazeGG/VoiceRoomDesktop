'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const {
  GET_CHANNEL,
  SETTINGS_FILE,
  SET_CHANNEL,
  createAutostartController
} = require('../electron/autostart');

const SPACED_EXE = 'C:\\Users\\Test User\\AppData\\Local\\Programs\\voice-room-desktop\\Voice Room.exe';

function sameArgs(left = [], right = []) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function stripQuotes(value = '') {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

// The program part of a command line, the way Electron's base::CommandLine
// reads `path`: an unquoted value ends at the first space.
function commandProgram(value = '') {
  return value.startsWith('"') ? value.slice(1, value.indexOf('"', 1)) : value.split(' ')[0];
}

// Mirrors Electron 41 on Windows (shell/browser/browser_win.cc). `approved` is
// the StartupApproved value: undefined when absent (enabled), false when Task
// Manager or `enabled: false` disabled the entry, true when re-enabled there.
function createWindowsApp(userDataPath, { isPackaged = true } = {}) {
  const app = {
    isPackaged,
    runEntry: null,
    setCalls: [],
    getPath: () => userDataPath,
    getLoginItemSettings({ path: exePath = '', args } = {}) {
      const entry = app.runEntry;
      const listed = Boolean(entry && commandProgram(exePath).toLowerCase() === entry.path.toLowerCase());
      const enabled = listed && entry.approved !== false;
      return {
        executableWillLaunchAtLogin: enabled,
        launchItems: listed
          ? [{ args: entry.args, enabled, name: 'ru.dazinho.voiceroom', path: entry.path, scope: 'user' }]
          : [],
        openAtLogin: Boolean(entry && entry.path === stripQuotes(exePath) && sameArgs(entry.args, args))
      };
    },
    setLoginItemSettings(settings) {
      app.setCalls.push(settings);
      app.runEntry = settings.openAtLogin
        ? { approved: settings.enabled === false ? false : undefined, args: settings.args, path: stripQuotes(settings.path) }
        : null;
    }
  };
  return app;
}

function createHarness(t, { app, env = {}, execPath, platform = 'win32' } = {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-room-autostart-'));
  t.after(() => fs.rmSync(userDataPath, { force: true, recursive: true }));
  const resolvedApp = app ? app(userDataPath) : createWindowsApp(userDataPath);
  const controller = createAutostartController({
    app: resolvedApp,
    env,
    execPath,
    fs,
    log: { warn() {} },
    path,
    platform
  });
  return { app: resolvedApp, controller, userDataPath };
}

describe('desktop autostart controller', () => {
  it('updates, moves, and removes the AppImage login entry', () => {
    const files = new Map();
    const env = { APPIMAGE: '/home/alex/Voice Room.AppImage', XDG_CONFIG_HOME: '/xdg' };
    const entry = '/xdg/autostart/ru.dazinho.voiceroom.dev.desktop';
    const app = { isPackaged: true, getPath: () => '/home/alex' };
    const fakeFs = {
      readFileSync(file) {
        if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return files.get(file);
      },
      mkdirSync() {},
      writeFileSync: (file, value) => files.set(file, value),
      renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
      rmSync: (file) => files.delete(file)
    };
    const controller = createAutostartController({
      app, desktopId: 'ru.dazinho.voiceroom.dev', env, fs: fakeFs, path: path.posix, platform: 'linux'
    });
    assert.equal(controller.getSettings().openAtLogin, false);
    assert.deepEqual(controller.setSettings({ openAtLogin: true, startMinimized: true }),
      { openAtLogin: true, startMinimized: true, supported: true });
    assert.match(files.get(entry), /^Exec="\/home\/alex\/Voice Room\.AppImage" --hidden$/m);
    env.APPIMAGE = '/new/VoiceRoom.AppImage';
    controller.refreshLinuxLoginItem();
    assert.match(files.get(entry), /^Exec="\/new\/VoiceRoom\.AppImage" --hidden$/m);
    assert.equal(controller.setSettings({ openAtLogin: false }).openAtLogin, false);
    assert.equal(files.has(entry), false);
  });

  it('reports unsupported development builds without touching login items', (t) => {
    const { app, controller } = createHarness(t, {
      app: (userDataPath) => createWindowsApp(userDataPath, { isPackaged: false })
    });

    assert.deepEqual(controller.getSettings(), {
      openAtLogin: false,
      reason: 'unsupported',
      startMinimized: false,
      supported: false
    });
    assert.equal(controller.setSettings({ openAtLogin: true }).supported, false);
    assert.deepEqual(app.setCalls, []);
  });

  it('registers, switches to hidden launch, and disables the Windows Run entry', (t) => {
    const { app, controller, userDataPath } = createHarness(t);
    const exePath = process.execPath;

    assert.deepEqual(controller.setSettings({ openAtLogin: true }), {
      openAtLogin: true,
      startMinimized: false,
      supported: true
    });
    assert.deepEqual(app.runEntry, { approved: undefined, args: [], path: exePath });
    assert.equal(controller.getSettings().openAtLogin, true);

    assert.deepEqual(controller.setSettings({ startMinimized: true }), {
      openAtLogin: true,
      startMinimized: true,
      supported: true
    });
    assert.deepEqual(app.runEntry, { approved: undefined, args: ['--hidden'], path: exePath });
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(userDataPath, SETTINGS_FILE), 'utf8')).startMinimized,
      true
    );

    assert.deepEqual(controller.setSettings({ openAtLogin: false }), {
      openAtLogin: false,
      startMinimized: true,
      supported: true
    });
    assert.deepEqual(app.runEntry, { approved: false, args: ['--hidden'], path: exePath });
    assert.equal(app.setCalls.length, 3);

    assert.equal(controller.setSettings({ openAtLogin: true }).openAtLogin, true);
    assert.deepEqual(app.runEntry, { approved: undefined, args: ['--hidden'], path: exePath });
  });

  it('does not create a startup entry when autostart was never enabled', (t) => {
    const { app, controller } = createHarness(t);

    assert.equal(controller.setSettings({ openAtLogin: false }).openAtLogin, false);
    assert.deepEqual(app.setCalls, []);
    assert.equal(app.runEntry, null);
  });

  it('stores the minimized preference without registering while autostart is off', (t) => {
    const { app, controller } = createHarness(t);

    assert.equal(controller.setSettings({ startMinimized: true }).startMinimized, true);
    assert.deepEqual(app.setCalls, []);

    controller.setSettings({ openAtLogin: true });
    assert.deepEqual(app.runEntry.args, ['--hidden']);
  });

  it('points the portable build login item at the original executable', (t) => {
    const { app, controller } = createHarness(t, {
      env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Apps\\Voice-Room-portable.exe' }
    });

    controller.setSettings({ openAtLogin: true });

    assert.equal(app.runEntry.path, 'D:\\Apps\\Voice-Room-portable.exe');
    assert.equal(controller.getSettings().openAtLogin, true);
  });

  it('reads an entry disabled in Task Manager as off for an executable path with spaces', (t) => {
    const { app, controller } = createHarness(t, { env: { PORTABLE_EXECUTABLE_FILE: SPACED_EXE } });
    controller.setSettings({ openAtLogin: true });
    assert.equal(controller.getSettings().openAtLogin, true);

    app.runEntry.approved = false;
    assert.equal(controller.getSettings().openAtLogin, false);

    controller.setSettings({ openAtLogin: true });
    assert.notEqual(app.runEntry.approved, false);
    assert.equal(controller.getSettings().openAtLogin, true);
  });

  it('reads an entry re-enabled in Task Manager as on', (t) => {
    const { app, controller } = createHarness(t, { env: { PORTABLE_EXECUTABLE_FILE: SPACED_EXE } });
    controller.setSettings({ openAtLogin: false, startMinimized: false });
    controller.setSettings({ openAtLogin: true });
    controller.setSettings({ openAtLogin: false });
    assert.equal(app.runEntry.approved, false);

    app.runEntry.approved = true;
    assert.equal(controller.getSettings().openAtLogin, true);
  });

  describe('after the rename to VoiceRoom.exe', () => {
    const INSTALL_DIR = 'C:\\Users\\Test User\\AppData\\Local\\Programs\\voice-room-desktop';
    const NEW_EXE = `${INSTALL_DIR}\\VoiceRoom.exe`;

    it('points the old Run entry at the new executable, keeping the hidden launch', (t) => {
      const { app, controller } = createHarness(t, { execPath: NEW_EXE });
      app.runEntry = { approved: undefined, args: ['--hidden'], path: SPACED_EXE };

      assert.equal(controller.migrateLegacyLoginItem(), true);
      assert.deepEqual(app.runEntry, { approved: undefined, args: ['--hidden'], path: NEW_EXE });
    });

    it('keeps an entry disabled in Task Manager disabled', (t) => {
      const { app, controller } = createHarness(t, { execPath: NEW_EXE });
      app.runEntry = { approved: false, args: [], path: SPACED_EXE };

      assert.equal(controller.migrateLegacyLoginItem(), true);
      assert.deepEqual(app.runEntry, { approved: false, args: [], path: NEW_EXE });
    });

    it('does nothing when autostart was never on or already points here', (t) => {
      const off = createHarness(t, { execPath: NEW_EXE });
      assert.equal(off.controller.migrateLegacyLoginItem(), false);
      assert.equal(off.app.setCalls.length, 0);

      const current = createHarness(t, { execPath: NEW_EXE });
      current.app.runEntry = { approved: undefined, args: [], path: NEW_EXE };
      assert.equal(current.controller.migrateLegacyLoginItem(), false);
      assert.equal(current.app.setCalls.length, 0);
    });
  });

  it('uses plain login items on macOS', (t) => {
    const { app, controller } = createHarness(t, {
      app: (userDataPath) => {
        const macApp = {
          isPackaged: true,
          openAtLogin: false,
          setCalls: [],
          getPath: () => userDataPath,
          getLoginItemSettings: () => ({ openAtLogin: macApp.openAtLogin }),
          setLoginItemSettings(settings) {
            macApp.setCalls.push(settings);
            macApp.openAtLogin = settings.openAtLogin;
          }
        };
        return macApp;
      },
      platform: 'darwin'
    });

    controller.setSettings({ openAtLogin: true, startMinimized: true });
    controller.setSettings({ startMinimized: false });

    assert.deepEqual(app.setCalls, [{ openAtLogin: true }]);
    assert.deepEqual(controller.getSettings(), { openAtLogin: true, startMinimized: false, supported: true });
  });

  it('rejects untrusted renderer frames over IPC', async (t) => {
    const { app, controller } = createHarness(t);
    const handlers = new Map();
    controller.configureIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      isTrustedFrame: (frame) => frame?.url === 'https://voice.example/'
    });
    const untrusted = { senderFrame: { url: 'https://evil.example/' } };
    const trusted = { senderFrame: { url: 'https://voice.example/' } };

    assert.throws(() => handlers.get(GET_CHANNEL)(untrusted), /Desktop autostart is only available/);
    assert.throws(() => handlers.get(SET_CHANNEL)(untrusted, { openAtLogin: true }), /Desktop autostart is only available/);
    assert.deepEqual(app.setCalls, []);

    assert.equal(handlers.get(SET_CHANNEL)(trusted, { openAtLogin: true }).openAtLogin, true);
    assert.equal(handlers.get(GET_CHANNEL)(trusted).openAtLogin, true);
  });

  it('does not wipe overlay settings when startMinimized changes', (t) => {
    const { controller, userDataPath } = createHarness(t);
    fs.writeFileSync(
      path.join(userDataPath, SETTINGS_FILE),
      JSON.stringify({ overlay: { enabled: false }, startMinimized: false })
    );
    controller.setSettings({ startMinimized: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userDataPath, SETTINGS_FILE), 'utf8')), {
      overlay: { enabled: false },
      startMinimized: true
    });
  });
});
