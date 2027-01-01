'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');
const { classifyAppUrl, isTrustedUrl } = require('../electron/security/origin');

const ORIGIN = 'https://app.voiceroom.ru';
const INSTALLER = 'https://dl.voiceroom.ru/windows/VoiceRoom-R-0.9.0-win-x64-setup.exe';

// The main window as the launcher wires it, with everything around it stubbed.
function openMainWindow(t) {
  const load = Module._load;
  const stubs = {
    electron: { net: {}, session: { defaultSession: { fetch() {} } } },
    '../window/app-topbar-view': {
      createAppTopbarView: () => ({ attach() {}, destroy() {} }),
      installDesktopLayoutCss() {}
    },
    '../window/connection-recovery': { createConnectionRecovery() {}, createOutageReporter() {} }
  };
  t.mock.method(Module, '_load', function(name, ...args) {
    return stubs[name] ?? load.call(this, name, ...args);
  });
  const modulePath = require.resolve('../electron/app/bootstrap');
  delete require.cache[modulePath];
  t.after(() => { delete require.cache[modulePath]; });

  const webContents = new EventEmitter();
  let openHandler;
  webContents.setWindowOpenHandler = (handler) => { openHandler = handler; };
  const opened = [];
  require(modulePath).createAppBootstrap({
    app: { getAppPath: () => '', getVersion: () => '0.0.0-test' },
    appUrl: ORIGIN,
    BrowserWindow: class extends EventEmitter {
      webContents = webContents;
    },
    classifyAppUrl: (url) => classifyAppUrl(url, ORIGIN),
    isTrustedUrl: (url) => isTrustedUrl(url, ORIGIN),
    openAdmin: () => assert.fail('not the admin app'),
    shell: { openExternal: async (url) => { opened.push(url); } },
    log: { info() {}, warn() {} },
    readBuildProfile: () => null,
    installMediaDeviceFilter() {},
    installNativeCaptureBridge() {},
    loadMainApplication() {},
    devDiagnostics: { installDevDiagnosticsShortcut() {} },
    windowLifecycle: { attachMainWindow() {}, installTray() {}, watchHiddenWindow() {} },
    windowState: {
      resolveInitialState: () => ({ bounds: { width: 1, height: 1 } }),
      applyBounds() {},
      track() {}
    }
  }).createWindow();

  return { webContents, opened, open: (url) => openHandler({ url }) };
}

test('a link to an installer on the download server goes to the system browser', (t) => {
  const { webContents, opened, open } = openMainWindow(t);

  // A plain anchor click, as the site starts a download.
  let prevented = 0;
  webContents.emit('will-navigate', { preventDefault: () => { prevented += 1; } }, INSTALLER);
  assert.equal(prevented, 1);
  assert.deepEqual(opened, [INSTALLER]);

  // The same link opening a new window.
  assert.deepEqual(open(INSTALLER), { action: 'deny' });
  assert.deepEqual(opened, [INSTALLER, INSTALLER]);

  // The site's own pages stay in the window.
  webContents.emit('will-navigate', { preventDefault: () => assert.fail('site navigation') }, `${ORIGIN}/room`);
  assert.equal(opened.length, 2);
});
