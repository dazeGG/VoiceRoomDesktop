'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { it } = require('node:test');

function loadDesktopCaptureWithMocks() {
  const originalLoad = Module._load;
  const electronMock = {
    app: {
      getAppPath: () => process.cwd(),
      isPackaged: false,
      on: () => {}
    },
    BrowserWindow: {
      fromWebContents: () => null
    },
    desktopCapturer: {
      getSources: async () => []
    },
    ipcMain: {
      handle: () => {}
    },
    MessageChannelMain: class FakeMessageChannelMain {
      constructor() {
        this.port1 = {};
        this.port2 = {};
      }
    },
    shell: {
      openExternal: () => Promise.resolve()
    },
    webContents: { fromFrame: (frame) => frame.contents },
    systemPreferences: {
      askForMediaAccess: async () => true,
      getMediaAccessStatus: () => 'granted'
    },
    utilityProcess: {
      fork: () => ({
        kill: () => {},
        on: () => {},
        postMessage: () => {},
        stderr: { on: () => {} },
        stdout: { on: () => {} }
      })
    }
  };
  const logMock = {
    error: () => {},
    info: () => {},
    warn: () => {},
    transports: {
      console: {},
      file: {}
    }
  };
  const modulesToClear = [
    '../electron/desktop-capture',
    '../electron/desktop-capture/index',
    '../electron/desktop-capture/state',
    '../electron/native/audio',
    '../electron/native/capture',
    '../electron/logger',
    '../electron/security',
    '../electron/security/index',
    '../electron/security/mac',
    '../electron/security/origin'
  ].map((request) => {
    try {
      return require.resolve(request);
    } catch {
      return null;
    }
  }).filter(Boolean);

  modulesToClear.forEach((modulePath) => delete require.cache[modulePath]);
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'electron-log') return logMock;
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require('../electron/desktop-capture');
  } finally {
    Module._load = originalLoad;
    modulesToClear.forEach((modulePath) => delete require.cache[modulePath]);
  }
}

it('loads the desktop-capture entrypoint and exports bootstrap handlers', () => {
  const desktopCapture = loadDesktopCaptureWithMocks();

  assert.equal(typeof desktopCapture.configureDesktopCaptureIpc, 'function');
  assert.equal(typeof desktopCapture.configureScreenPickerIpc, 'function');
  assert.equal(typeof desktopCapture.recordGrantedDesktopCapture, 'function');
  assert.equal(typeof desktopCapture.takePendingDesktopCaptureSource, 'function');
});

it('keeps the watchdog blocked after a Chromium grant until the owning document goes away', () => {
  const desktopCapture = loadDesktopCaptureWithMocks();
  const contents = new EventEmitter();
  const frame = { contents, processId: 1, routingId: 2 };
  const pending = { source: { id: 'screen:0:0' } };
  assert.equal(desktopCapture.isDesktopCaptureBusy(), false);
  desktopCapture.recordGrantedDesktopCapture(frame, pending);
  desktopCapture.recordGrantedDesktopCapture(frame, pending);
  assert.equal(contents.listenerCount('did-navigate'), 1);
  contents.emit('did-navigate-in-page');
  assert.equal(desktopCapture.isDesktopCaptureBusy(), true);
  contents.emit('did-navigate');
  assert.equal(desktopCapture.isDesktopCaptureBusy(), false);
  assert.equal(contents.listenerCount('destroyed'), 0);

  desktopCapture.recordGrantedDesktopCapture(frame, pending);
  contents.emit('render-process-gone');
  assert.equal(desktopCapture.isDesktopCaptureBusy(), false);
});

it('releases the watchdog capture block when the call ends', () => {
  const desktopCapture = loadDesktopCaptureWithMocks();
  const contents = new EventEmitter();
  desktopCapture.recordGrantedDesktopCapture({ contents, processId: 1, routingId: 2 }, { source: { id: 'screen:0:0' } });
  assert.equal(desktopCapture.isDesktopCaptureBusy(), true);
  desktopCapture.clearChromiumCaptureOwners();
  assert.equal(desktopCapture.isDesktopCaptureBusy(), false);
});

it('does not block the watchdog forever when a grant has no owning webContents', () => {
  const desktopCapture = loadDesktopCaptureWithMocks();
  desktopCapture.recordGrantedDesktopCapture({ contents: undefined, processId: 1, routingId: 2 }, { source: { id: 'screen:0:0' } });
  assert.equal(desktopCapture.isDesktopCaptureBusy(), false);
});
