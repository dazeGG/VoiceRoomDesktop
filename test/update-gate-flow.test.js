'use strict';

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const { describe, it } = require('node:test');

function loadUpdateGateWithMocks() {
  const handlers = new Map();
  const windows = [];

  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.closed = false;
      this.visible = false;
      this.sentStates = [];
      this.webContents = {
        send: (_channel, payload) => {
          this.sentStates.push(payload);
        }
      };
      windows.push(this);
    }

    close() {
      this.closed = true;
    }

    isDestroyed() {
      return this.closed;
    }

    loadFile(file, options) {
      this.loaded = { file, options };
      queueMicrotask(() => this.emit('ready-to-show'));
      return Promise.resolve();
    }

    setMenuBarVisibility() {}

    show() {
      this.visible = true;
    }
  }

  const electronMock = {
    app: {
      getAppPath: () => '',
      getVersion: () => '1.11.0',
      isPackaged: true,
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle: (channel, handler) => {
        handlers.set(channel, handler);
      }
    }
  };

  const logMock = {
    error: () => {},
    info: () => {},
    warn: () => {},
    transports: { console: {}, file: {} }
  };

  const updateGatePolicyPath = require.resolve('../electron/policies/update-gate-policy');
  const updateGatePolicyMock = {
    MAC_AUTO_UPDATE_ENABLED: false,
    readBuildProfile: () => null,
    shouldRunUpdateGateState: () => true
  };

  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'electron-log') return logMock;
    if (request === updateGatePolicyPath || request === './update-gate-policy') {
      return updateGatePolicyMock;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const updateGatePath = require.resolve('../electron/policies/update-gate');
  const loggerPath = require.resolve('../electron/logger');
  delete require.cache[updateGatePath];
  delete require.cache[updateGatePolicyPath];
  delete require.cache[loggerPath];

  try {
    return {
      ...require('../electron/policies/update-gate'),
      handlers,
      restore: () => {
        Module._load = originalLoad;
        delete require.cache[updateGatePath];
        delete require.cache[updateGatePolicyPath];
        delete require.cache[loggerPath];
      },
      windows
    };
  } catch (error) {
    Module._load = originalLoad;
    throw error;
  }
}

function createAutoUpdater({ checkError = null, downloadError = null } = {}) {
  const updater = new EventEmitter();
  updater.checkForUpdates = async () => {
    if (checkError) throw checkError;
    updater.emit('update-not-available');
  };
  updater.downloadUpdate = async () => {
    if (downloadError) throw downloadError;
    updater.emit('update-downloaded');
  };
  updater.quitAndInstallCalls = [];
  updater.quitAndInstall = (...args) => {
    updater.quitAndInstallCalls.push(args);
  };
  return updater;
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('runUpdateGate updater failure flow', () => {
  it('shows update error and waits for explicit proceed when updater fails and site is available', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      const resultPromise = gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => true
      });

      await flush();
      const splash = gate.windows[0];
      assert.equal(splash.visible, true);
      assert.equal(splash.closed, false);
      assert.deepEqual(
        splash.sentStates.map((state) => [state.phase, state.canProceed]),
        [
          ['checking', undefined],
          ['update-error', false],
          ['update-error', true]
        ]
      );
      assert.equal(splash.sentStates.at(-1).phase, 'update-error');
      assert.equal(splash.sentStates.at(-1).canProceed, true);

      const proceedResult = await gate.handlers.get('update-gate:proceed')();
      const result = await resultPromise;

      assert.deepEqual(proceedResult, { ok: true });
      assert.deepEqual(result, { ok: true, updateError: true });
      assert.equal(splash.closed, true);
    } finally {
      gate.restore();
    }
  });

  it('stays blocked when updater fails and site is unavailable', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      const resultPromise = gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => false
      });

      await flush();
      const splash = gate.windows[0];
      assert.deepEqual(
        splash.sentStates.map((state) => [state.phase, state.canProceed]),
        [
          ['checking', undefined],
          ['update-error', false],
          ['site-unavailable', false]
        ]
      );
      assert.equal(splash.sentStates.at(-1).phase, 'site-unavailable');
      assert.equal(splash.sentStates.at(-1).blocked, true);
      assert.equal(splash.sentStates.at(-1).canProceed, false);

      const proceedResult = await gate.handlers.get('update-gate:proceed')();
      assert.deepEqual(proceedResult, { ok: false });

      const race = await Promise.race([
        resultPromise.then(() => 'resolved'),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 20))
      ]);
      assert.equal(race, 'pending');
    } finally {
      gate.restore();
    }
  });


  it('handles duplicate updater failure signals only once', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const emittedError = new Error('updater emitted error');
      const rejectedError = new Error('updater rejected');
      const updater = createAutoUpdater();
      updater.checkForUpdates = async () => {
        updater.emit('error', emittedError);
        throw rejectedError;
      };
      let siteChecks = 0;

      gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => {
          siteChecks += 1;
          return true;
        }
      });

      await flush();
      await flush();

      const splash = gate.windows[0];
      assert.equal(siteChecks, 1);
      assert.deepEqual(
        splash.sentStates.map((state) => [state.phase, state.canProceed]),
        [
          ['checking', undefined],
          ['update-error', false],
          ['update-error', true]
        ]
      );
    } finally {
      gate.restore();
    }
  });


  it('shows update error before site check when update download fails', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ downloadError: new Error('download offline') });
      updater.checkForUpdates = async () => {
        updater.emit('update-available');
      };

      const resultPromise = gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => false
      });

      await flush();
      await flush();

      const splash = gate.windows[0];
      assert.deepEqual(
        splash.sentStates.map((state) => [state.phase, state.canProceed]),
        [
          ['checking', undefined],
          ['downloading', undefined],
          ['update-error', false],
          ['site-unavailable', false]
        ]
      );

      const race = await Promise.race([
        resultPromise.then(() => 'resolved'),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 20))
      ]);
      assert.equal(race, 'pending');
    } finally {
      gate.restore();
    }
  });


  it('preserves normal no-update flow', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater();
      const result = await gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => {
          throw new Error('site check should not run');
        }
      });

      assert.deepEqual(result, { ok: true });
      assert.equal(gate.windows[0].closed, true);
    } finally {
      gate.restore();
    }
  });

  it('preserves successful update install flow', async () => {
    const gate = loadUpdateGateWithMocks();
    const originalSetTimeout = global.setTimeout;
    try {
      const updater = createAutoUpdater();
      updater.checkForUpdates = async () => {
        updater.emit('update-available');
      };
      let finishDownload;
      updater.downloadUpdate = () => new Promise((resolve) => {
        finishDownload = () => {
          updater.emit('update-downloaded');
          resolve();
        };
      });

      global.setTimeout = (handler, timeout, ...args) => {
        if (timeout === 400) {
          queueMicrotask(() => handler(...args));
          return { unref: () => {} };
        }
        return originalSetTimeout(handler, timeout, ...args);
      };

      const resultPromise = gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => {
          throw new Error('site check should not run');
        }
      });

      await flush();
      assert.equal(gate.isUpdateGateBusy(), true);
      finishDownload();
      await flush();

      assert.deepEqual(updater.quitAndInstallCalls, [[true, true]]);
      assert.equal(gate.isUpdateGateBusy(), true);
      const race = await Promise.race([
        resultPromise.then(() => 'resolved'),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 20))
      ]);
      assert.equal(race, 'pending');
    } finally {
      global.setTimeout = originalSetTimeout;
      gate.restore();
    }
  });

});

describe('runUpdateGate silent hidden launch', () => {
  it('checks without a splash and never blocks on updater failures', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const result = await gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: createAutoUpdater({ checkError: new Error('offline at login') }),
        checkSiteAvailability: async () => {
          throw new Error('site check should not run');
        },
        silent: true
      });

      assert.deepEqual(result, { ok: true, updateError: true });
      assert.equal(gate.windows.length, 0);
    } finally {
      gate.restore();
    }
  });

  it('hands an available update to the background updater instead of downloading', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater();
      let downloads = 0;
      updater.checkForUpdates = async () => {
        updater.emit('update-available');
      };
      updater.downloadUpdate = async () => {
        downloads += 1;
      };

      const result = await gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        silent: true
      });

      assert.deepEqual(result, { ok: true, updateAvailable: true });
      assert.equal(downloads, 0);
      assert.equal(gate.windows.length, 0);
      assert.equal(updater.listenerCount('update-available'), 0);
    } finally {
      gate.restore();
    }
  });

  it('resolves normally when no update is available', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const result = await gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: createAutoUpdater(),
        silent: true
      });

      assert.deepEqual(result, { ok: true });
      assert.equal(gate.windows.length, 0);
    } finally {
      gate.restore();
    }
  });
});

function deferred() {
  const result = {};
  result.promise = new Promise((resolve, reject) => {
    result.resolve = resolve;
    result.reject = reject;
  });
  return result;
}

function phases(splash) {
  return splash.sentStates.map((state) => state.phase);
}

describe('update window', () => {
  it('opens as a 400x440 content area with a hidden title bar that cannot be resized', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      await gate.runUpdateGate({ appUrl: 'https://voiceroom.example', autoUpdater: createAutoUpdater() });
      const { options, loaded } = gate.windows[0];

      assert.equal(options.width, 400);
      assert.equal(options.height, 440);
      assert.equal(options.useContentSize, true);
      assert.equal(options.resizable, false);
      assert.equal(options.minimizable, false);
      assert.equal(options.maximizable, false);
      const titleBars = { darwin: 'hiddenInset', linux: 'default' };
      assert.equal(options.titleBarStyle, titleBars[process.platform] ?? 'hidden');
      if (process.platform === 'win32') assert.equal(options.titleBarOverlay.height, 31);
      assert.equal(loaded.options.query.theme, 'graphite-volt');
      assert.ok(loaded.options.query.locale);
    } finally {
      gate.restore();
    }
  });

  it('sends the versions and the download size with the states', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater();
      const download = deferred();
      updater.checkForUpdates = async () => {
        updater.emit('update-available', { version: '1.12.0' });
      };
      updater.downloadUpdate = () => download.promise;

      gate.runUpdateGate({ appUrl: 'https://voiceroom.example', autoUpdater: updater });
      await flush();
      updater.emit('download-progress', { percent: 41.6, total: 91_400_000, transferred: 38_100_000 });
      updater.emit('download-progress', { percent: 50 });
      updater.emit('update-downloaded', { version: '1.12.0' });

      const [checking, started, sized, unsized, installing] = gate.windows[0].sentStates;
      assert.deepEqual([checking.phase, checking.currentVersion], ['checking', '1.11.0']);
      assert.deepEqual(
        [started.phase, started.currentVersion, started.nextVersion, started.progress, started.total],
        ['downloading', '1.11.0', '1.12.0', 0, null]
      );
      assert.deepEqual(
        [sized.progress, sized.transferred, sized.total, sized.nextVersion],
        [42, 38_100_000, 91_400_000, '1.12.0']
      );
      assert.deepEqual([unsized.progress, unsized.transferred, unsized.total], [50, null, null]);
      assert.deepEqual([installing.phase, installing.nextVersion, installing.currentVersion], ['installing', '1.12.0', '1.11.0']);
    } finally {
      gate.restore();
    }
  });
});

describe('runUpdateGate retry', () => {
  it('has nothing to retry before a failure or while the site is still being checked', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      const site = deferred();
      gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: () => site.promise
      });
      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: false });

      await flush();
      assert.deepEqual(phases(gate.windows[0]), ['checking', 'update-error']);
      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: false });

      site.resolve(true);
      await flush();
      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: true });
    } finally {
      gate.restore();
    }
  });

  it('checks again in the same window after an update error', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      const resultPromise = gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => true
      });
      await flush();
      const splash = gate.windows[0];
      assert.equal(splash.sentStates.at(-1).canProceed, true);

      updater.checkForUpdates = async () => {
        updater.emit('update-not-available');
      };
      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: true });
      assert.deepEqual(await resultPromise, { ok: true });

      assert.equal(gate.windows.length, 1);
      assert.deepEqual(phases(splash), ['checking', 'update-error', 'update-error', 'checking']);
      assert.equal(splash.closed, true);
    } finally {
      gate.restore();
    }
  });

  it('takes a second click on retry as nothing', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => true
      });
      await flush();

      let checks = 0;
      const check = deferred();
      updater.checkForUpdates = () => {
        checks += 1;
        return check.promise;
      };
      const retry = gate.handlers.get('update-gate:retry');
      const results = await Promise.all([retry(), retry()]);
      await flush();

      assert.deepEqual(results, [{ ok: true }, { ok: false }]);
      assert.equal(checks, 1);
      assert.deepEqual(await gate.handlers.get('update-gate:proceed')(), { ok: false }, 'enter is gone while checking');
    } finally {
      gate.restore();
    }
  });

  it('checks again from the offline screen and ends on it when the site is still down', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      let siteChecks = 0;
      gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => {
          siteChecks += 1;
          return siteChecks > 1;
        }
      });
      await flush();
      const splash = gate.windows[0];
      assert.equal(splash.sentStates.at(-1).phase, 'site-unavailable');

      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: true });
      await flush();

      assert.equal(siteChecks, 2);
      assert.deepEqual(phases(splash), [
        'checking', 'update-error', 'site-unavailable',
        'checking', 'update-error', 'update-error'
      ]);
      assert.equal(splash.sentStates.at(-1).canProceed, true);
      assert.deepEqual(await gate.handlers.get('update-gate:proceed')(), { ok: true });
    } finally {
      gate.restore();
    }
  });

  it('downloads again after a failed download and cancels the one it gave up on', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater();
      const downloads = [];
      const tokens = [];
      updater.checkForUpdates = async () => {
        updater.emit('update-available', { version: '1.12.0' });
      };
      updater.downloadUpdate = (token) => {
        const download = deferred();
        downloads.push({ ...download, token });
        return download.promise;
      };

      gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => false,
        createCancellationToken: () => {
          const token = { cancelled: false, cancel() { this.cancelled = true; } };
          tokens.push(token);
          return token;
        }
      });
      await flush();
      const splash = gate.windows[0];

      // The updater reports the failure first; the promise of the old download is still open.
      updater.emit('error', new Error('connection reset'));
      await flush();
      assert.equal(splash.sentStates.at(-1).phase, 'site-unavailable');
      assert.equal(tokens[0].cancelled, true);
      assert.equal(gate.isUpdateGateBusy(), true);

      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: true });
      await flush();
      assert.equal(downloads.length, 2);
      assert.equal(downloads[1].token, tokens[1]);
      assert.equal(tokens[1].cancelled, false);
      const shown = splash.sentStates.length;

      downloads[0].reject(new Error('cancelled late'));
      await flush();

      assert.equal(splash.sentStates.length, shown, 'the old failure changed nothing');
      assert.equal(splash.sentStates.at(-1).phase, 'downloading');
      assert.equal(tokens[1].cancelled, false);

      updater.emit('update-downloaded', { version: '1.12.0' });
      assert.equal(splash.sentStates.at(-1).phase, 'installing');
      downloads[1].resolve();
      await flush();
    } finally {
      gate.restore();
    }
  });

  it('ignores an old check that rejects after the retry started', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater();
      const first = deferred();
      let siteChecks = 0;
      updater.checkForUpdates = () => {
        updater.emit('error', new Error('timed out'));
        return first.promise;
      };

      const resultPromise = gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => {
          siteChecks += 1;
          return true;
        }
      });
      await flush();

      const second = deferred();
      updater.checkForUpdates = () => second.promise;
      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: true });
      await flush();

      first.reject(new Error('the old check gave up'));
      await flush();
      assert.equal(siteChecks, 1, 'no new failure for the new attempt');
      assert.equal(gate.windows[0].sentStates.at(-1).phase, 'checking');

      updater.emit('update-not-available');
      second.resolve();
      assert.deepEqual(await resultPromise, { ok: true });
    } finally {
      gate.restore();
    }
  });

  it('starts the timers over for the new attempt', async () => {
    const gate = loadUpdateGateWithMocks();
    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    const pending = new Set();
    try {
      global.setTimeout = (handler, timeout, ...args) => {
        const timer = originalSetTimeout(handler, timeout, ...args);
        if (timeout >= 30_000) pending.add(timer);
        return timer;
      };
      global.clearTimeout = (timer) => {
        pending.delete(timer);
        return originalClearTimeout(timer);
      };

      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => true
      });
      await flush();
      assert.equal(pending.size, 0, 'a failed attempt leaves no timer');

      updater.checkForUpdates = () => new Promise(() => {});
      await gate.handlers.get('update-gate:retry')();
      assert.equal(pending.size, 1, 'one check timer for the new attempt');
      assert.equal(updater.listenerCount('error'), 1);
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      for (const timer of pending) originalClearTimeout(timer);
      gate.restore();
    }
  });

  it('does nothing when the window was closed', async () => {
    const gate = loadUpdateGateWithMocks();
    try {
      const updater = createAutoUpdater({ checkError: new Error('offline updater') });
      let checks = 0;
      gate.runUpdateGate({
        appUrl: 'https://voiceroom.example',
        autoUpdater: updater,
        checkSiteAvailability: async () => false
      });
      await flush();
      gate.windows[0].close();
      updater.checkForUpdates = async () => {
        checks += 1;
      };

      assert.deepEqual(await gate.handlers.get('update-gate:retry')(), { ok: false });
      assert.equal(checks, 0);
    } finally {
      gate.restore();
    }
  });
});
