'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { describe, it } = require('node:test');

// Loads the desktop-capture module with a fake Electron and returns what the
// picker IPC handlers need, so select/refresh run against a real session.
function setup({ listed = [] } = {}) {
  const handlers = new Map();
  const windows = [];
  const state = { listed, getSourcesCalls: [], getSourcesError: null };

  class FakeWindow extends EventEmitter {
    static getAllWindows() { return []; }
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.webContents = { id: windows.length + 1 };
      windows.push(this);
    }
    loadFile(file, { query }) { this.loaded = { file, query }; return Promise.resolve(); }
    show() {}
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit('closed'); }
    getContentBounds() { return { height: 600, width: 900, x: 0, y: 0 }; }
    on() { return this; }
  }

  const electron = {
    BrowserWindow: FakeWindow,
    app: { getAppPath: () => process.cwd(), isPackaged: false, on() {} },
    desktopCapturer: {
      async getSources(options) {
        state.getSourcesCalls.push(options);
        if (state.getSourcesError) throw state.getSourcesError;
        return state.listed.map((id) => ({ id, name: id }));
      }
    },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    webContents: { fromFrame: () => undefined }
  };
  const logMock = { error() {}, info() {}, warn() {}, transports: { console: {}, file: {} } };

  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === 'electron-log') return logMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  const prefix = require('node:path').join(__dirname, '..', 'electron');
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(prefix)) delete require.cache[key];
  }
  let stateModule;
  try {
    require('../electron/desktop-capture').configureScreenPickerIpc();
    stateModule = require('../electron/desktop-capture/state');
  } finally {
    Module._load = originalLoad;
  }

  const parent = new FakeWindow({});
  async function openPicker(sources, options = {}) {
    const pending = stateModule.openDesktopCapturePickerWindow(parent, sources, options);
    const picker = windows.at(-1);
    const sessionId = picker.loaded.query.sessionId;
    const event = { sender: picker.webContents, senderFrame: { url: `file:///picker.html?sessionId=${sessionId}` } };
    return { event, picker, pending };
  }

  return { handlers, openPicker, state, stateModule };
}

const SCREEN = { id: 'screen:1:0', name: 'Screen', thumbnail: null };
const GAME = { id: 'window:4242:0', name: 'Game', thumbnail: null };
const NOTES = { id: 'window:77:0', name: 'Notes', thumbnail: null };
const choice = (sourceId, extra = {}) => ({ fpsId: '30', qualityId: 'balanced', sourceId, streamAudioEnabled: true, ...extra });

describe('screen picker session IPC', () => {
  it('uses one portal selection for both source types and never enumerates again', async () => {
    const { handlers, openPicker, state, stateModule } = setup({ listed: [GAME.id] });
    const sources = await stateModule.getDesktopCaptureSources({ portal: true });
    const { event, pending } = await openPicker(sources, { portal: true });
    const refreshed = await handlers.get('screen-picker:refresh')(event);
    assert.equal(refreshed.portal, true);
    assert.deepEqual(refreshed.sources.map(({ id }) => id), [GAME.id]);
    assert.deepEqual(await handlers.get('screen-picker:select')(event, choice(GAME.id)), { ok: true });
    assert.equal((await pending).sourceId, GAME.id);
    assert.deepEqual(state.getSourcesCalls, [{
      fetchWindowIcons: false, thumbnailSize: { height: 0, width: 0 }, types: ['screen', 'window']
    }]);
  });

  it('treats a dismissed Electron portal as an empty selection', async () => {
    const { state, stateModule } = setup();
    state.getSourcesError = 'Failed to get sources.';
    assert.deepEqual(await stateModule.getDesktopCaptureSources({ portal: true }), []);
    assert.equal(state.getSourcesCalls.length, 1);
  });

  it('opens the page with the locale and theme query', async () => {
    const { openPicker } = setup();
    const { picker } = await openPicker([SCREEN]);
    assert.ok(picker.loaded.query.sessionId);
    assert.ok(picker.loaded.query.locale);
    assert.ok(picker.loaded.query.theme);
  });

  it('answers source-gone and keeps the picker open when the window is no longer listed', async () => {
    const { handlers, openPicker, state } = setup({ listed: ['window:77:0'] });
    const { event, picker } = await openPicker([SCREEN, GAME, NOTES]);

    const result = await handlers.get('screen-picker:select')(event, choice(GAME.id));

    assert.deepEqual(result, { ok: false, reason: 'source-gone' });
    assert.equal(picker.destroyed, false);
    assert.equal(state.getSourcesCalls.length, 2, 'one retry before giving up');
    assert.deepEqual(state.getSourcesCalls[0].thumbnailSize, { height: 0, width: 0 });
    assert.deepEqual(state.getSourcesCalls[0].types, ['window']);
  });

  it('starts when the window is still listed', async () => {
    const { handlers, openPicker } = setup({ listed: ['window:4242:0'] });
    const { event, pending, picker } = await openPicker([SCREEN, GAME]);

    assert.deepEqual(await handlers.get('screen-picker:select')(event, choice(GAME.id)), { ok: true });
    assert.equal((await pending).sourceId, GAME.id);
    assert.equal(picker.destroyed, true);
  });

  it('never refuses a screen and does not look it up', async () => {
    const { handlers, openPicker, state } = setup({ listed: [] });
    const { event, pending } = await openPicker([SCREEN]);

    assert.deepEqual(await handlers.get('screen-picker:select')(event, choice(SCREEN.id)), { ok: true });
    assert.equal((await pending).sourceId, SCREEN.id);
    assert.equal(state.getSourcesCalls.length, 0);
  });

  it('starts as before when the check itself fails or lists nothing', async () => {
    const failing = setup();
    failing.state.getSourcesError = new Error('capturer unavailable');
    const first = await failing.openPicker([SCREEN, GAME]);
    assert.deepEqual(await failing.handlers.get('screen-picker:select')(first.event, choice(GAME.id)), { ok: true });

    const empty = setup({ listed: [] });
    const second = await empty.openPicker([SCREEN, GAME]);
    assert.deepEqual(await empty.handlers.get('screen-picker:select')(second.event, choice(GAME.id)), { ok: true });
  });

  it('passes a real false for stream sound through the selection', async () => {
    const { handlers, openPicker } = setup({ listed: ['window:4242:0'] });
    const { event, pending } = await openPicker([SCREEN, GAME]);

    await handlers.get('screen-picker:select')(event, choice(GAME.id, { appAudioOnly: true, streamAudioEnabled: false }));
    const selection = await pending;

    assert.equal(selection.streamAudioEnabled, false);
    assert.equal(selection.appAudioOnly, false);
  });

  it('refresh re-reads the list for this session and the snapshot used for the final choice', async () => {
    const { handlers, openPicker, state, stateModule } = setup({ listed: ['screen:1:0', 'window:77:0'] });
    const { event, pending } = await openPicker([SCREEN, GAME], { frameKey: 'frame-1' });

    const fresh = await handlers.get('screen-picker:refresh')(event);

    assert.deepEqual(fresh.sources.map((source) => source.id), ['screen:1:0', 'window:77:0']);
    assert.equal(state.getSourcesCalls.at(-1).thumbnailSize.width, 640);
    const again = await handlers.get('screen-picker:get-state')(event);
    assert.deepEqual(again.sources.map((source) => source.id), ['screen:1:0', 'window:77:0']);

    // The new window can now be chosen, and the opener resolves it from the snapshot.
    assert.deepEqual(await handlers.get('screen-picker:select')(event, choice('window:77:0')), { ok: true });
    const picked = await pending;
    assert.equal(picked.sourceId, 'window:77:0');
    assert.equal(picked.source.id, 'window:77:0', 'the caller gets a source its own first list lacks');
    const source = await stateModule.getDesktopCaptureSourceForSelection('frame-1', 'window:77:0');
    assert.equal(source.id, 'window:77:0');
    assert.equal(state.getSourcesCalls.length, 2, 'the snapshot answered without another lookup');
  });

  it('refuses refresh and select from a page that is not the picker session', async () => {
    const { handlers, openPicker } = setup();
    const { event } = await openPicker([SCREEN]);
    const stranger = { sender: { id: 99 }, senderFrame: event.senderFrame };

    await assert.rejects(handlers.get('screen-picker:refresh')(stranger), /not available/);
    await assert.rejects(handlers.get('screen-picker:select')(stranger, choice(SCREEN.id)), /not available/);
  });
});
