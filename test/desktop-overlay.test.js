'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const { createCallControlsController } = require('../electron/call-controls');
const { createLocaleController } = require('../electron/localization');
const {
  createOverlayController, OVERLAY_HIDDEN_GRACE_MS, PREVIEW_MS, READY_CHANNEL, SIZE_CHANNEL, STATE_CHANNEL
} = require('../electron/overlay');

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.url = 'file:///overlay.html';
  }

  getURL() { return this.url; }
  send(channel, payload) { this.sent.push([channel, payload]); }
}

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.bounds = { height: options.height, width: options.width, x: 0, y: 0 };
    this.destroyed = false;
    this.focused = false;
    this.visible = false;
    this.ignoreMouse = [];
    this.alwaysOnTop = [];
    this.webContents = new FakeWebContents();
    this.loaded = null;
  }

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  showInactive() { this.visible = true; }
  show() { this.visible = true; this.focused = true; }
  hide() { this.visible = false; this.focused = false; }
  focus() { this.focused = true; }
  close() { this.emit('close', { preventDefault() {} }); this.destroy(); }
  destroy() {
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  }
  setBounds(bounds) { this.bounds = { ...bounds }; }
  moveTop() { this.raised = (this.raised || 0) + 1; }
  setContentSize(width, height) {
    this.bounds = { ...this.bounds, width, height };
  }
  setAlwaysOnTop(flag, level, relativeLevel) {
    this.alwaysOnTop.push([flag, level, relativeLevel]);
  }
  setVisibleOnAllWorkspaces() {}
  setIgnoreMouseEvents(ignore, options) { this.ignoreMouse.push([ignore, options]); }
  setFocusable(focusable) { this.focusable = focusable; }
  setMenuBarVisibility() {}
  loadFile(filePath, options) {
    this.loaded = filePath;
    this.loadOptions = options;
    this.onLoad?.();
    return Promise.resolve();
  }
}

class FakeSender extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.sent = [];
  }

  isDestroyed() { return this.destroyed; }
  send(channel, payload) { this.sent.push([channel, payload]); }
}

class FakeMainWindow extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.focused = true;
    this.visible = true;
  }

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  blur() {
    this.focused = false;
    this.emit('blur');
  }
  hide() {
    this.visible = false;
    this.focused = false;
    this.emit('hide');
  }
}

const VOICE_ROOM_PID = 1;

function createHarness(t, { backend, screenToDipRect, onGameModeChange, autoReady = true } = {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-room-overlay-'));
  t.after(() => fs.rmSync(userDataPath, { force: true, recursive: true }));
  const windows = [];
  const theme = { current: 'graphite-volt' };
  const handlers = new Map();
  const invokeFromOverlay = (window, channel, ...args) =>
    handlers.get(channel)({ sender: window.webContents }, ...args);
  const jobs = new Map();
  let time = 0;
  let nextTimer = 0;
  const timers = {
    setTimeout(run, delay) {
      jobs.set(nextTimer, { at: time + delay, run });
      return nextTimer++;
    },
    clearTimeout(id) { jobs.delete(id); }
  };
  function advance(ms) {
    const target = time + ms;
    for (let next; (next = [...jobs.entries()].sort((a, b) => a[1].at - b[1].at)[0]) && next[1].at <= target;) {
      const [id, { at, run }] = next;
      time = at;
      jobs.delete(id);
      run();
    }
    time = target;
  }
  const watcher = {
    running: false,
    ...(backend ? { getStatus: () => ({ backend, failures: 0, running: watcher.running }) } : {}),
    start() { this.running = true; },
    stop() { this.running = false; },
    report(payload) { if (this.running) this.onChange(payload); }
  };
  const callControls = createCallControlsController({ log: { warn() {} } });
  const controller = createOverlayController({
    BrowserWindow: function BrowserWindow(options) {
      const window = new FakeWindow(options);
      if (autoReady) {
        window.onLoad = () => {
          invokeFromOverlay(window, READY_CHANNEL);
          invokeFromOverlay(window, SIZE_CHANNEL, { height: 48, width: 52 });
        };
      }
      windows.push(window);
      return window;
    },
    app: { getPath: () => userDataPath },
    appUrl: 'https://voiceroom.ru',
    callControls,
    createForegroundWatcher: ({ onChange }) => {
      watcher.onChange = onChange;
      return watcher;
    },
    fs,
    getTheme: () => theme.current,
    log: { warn() {} },
    ...(onGameModeChange ? { onGameModeChange } : {}),
    path,
    platform: 'win32',
    processPid: VOICE_ROOM_PID,
    timers,
    screen: {
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayMatching: () => ({ scaleFactor: 1, workArea: { height: 1080, width: 1920, x: 0, y: 0 } }),
      getDisplayNearestPoint: () => ({ workArea: { height: 1080, width: 1920, x: 0, y: 0 } }),
      getPrimaryDisplay: () => ({ workArea: { height: 1080, width: 1920, x: 0, y: 0 } }),
      ...(screenToDipRect ? { screenToDipRect } : {})
    }
  });
  controller.configureIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    isTrustedFrame: () => true
  });
  t.after(() => controller.dispose());
  return { advance, callControls, controller, invokeFromOverlay, jobs, theme, watcher, windows };
}

function lastState(window) {
  return window.webContents.sent.filter(([channel]) => channel === STATE_CHANNEL).at(-1)[1];
}

const CS2 = {
  bounds: { height: 1080, width: 1920, x: 0, y: 0 },
  exe: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe',
  pid: 4242,
  title: 'Counter-Strike 2'
};

const CHROME = {
  bounds: { height: 1080, width: 1920, x: 0, y: 0 },
  exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  pid: 7,
  title: 'Gmail'
};

const VOICE_ROOM = {
  bounds: { height: 900, width: 1400, x: 100, y: 100 },
  exe: 'C:\\Users\\me\\AppData\\Local\\Programs\\voice-room-desktop\\Voice Room.exe',
  pid: VOICE_ROOM_PID,
  title: 'VoiceRoom'
};

const CUSTOM_GAME = {
  bounds: { height: 1080, width: 1920, x: 0, y: 0 },
  exe: 'D:\\Games\\MyGame\\mygame.exe',
  pid: 9,
  title: 'My Game'
};

describe('desktop overlay placement and health', () => {
  const SECOND_MONITOR_GAME = {
    ...CS2,
    bounds: { height: 1440, width: 2560, x: 2880, y: 0 }
  };
  const halveRect = (_window, rect) => ({
    height: rect.height / 2,
    width: rect.width / 2,
    x: rect.x / 2,
    y: rect.y / 2
  });

  function startCall(callControls, controller) {
    const main = new FakeMainWindow();
    controller.attachMainWindow(main);
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    main.blur();
  }

  it('converts native helper bounds (physical pixels) to DIP before placing the HUD', (t) => {
    const { callControls, controller, windows } = createHarness(t, { backend: 'native', screenToDipRect: halveRect });
    startCall(callControls, controller);
    controller.handleForeground(SECOND_MONITOR_GAME);
    assert.deepEqual(windows[0].bounds, { height: 48, width: 52, x: 1450, y: 10 });
  });

  it('uses PowerShell bounds as they are, since Windows already scales them', (t) => {
    const { callControls, controller, windows } = createHarness(t, { backend: 'powershell', screenToDipRect: halveRect });
    startCall(callControls, controller);
    controller.handleForeground(SECOND_MONITOR_GAME);
    assert.deepEqual(windows[0].bounds, { height: 48, width: 52, x: 2890, y: 10 });
  });

  it('reports current game bounds in DIP even with the HUD disabled', (t) => {
    const changes = [];
    const { callControls, controller, watcher } = createHarness(t, {
      backend: 'native',
      onGameModeChange: (active, bounds) => changes.push([active, bounds]),
      screenToDipRect: halveRect
    });
    controller.setSettings({ enabled: false });
    startCall(callControls, controller);
    watcher.report(SECOND_MONITOR_GAME);
    watcher.report({ ...SECOND_MONITOR_GAME, title: 'New title' });
    watcher.report({ ...SECOND_MONITOR_GAME, bounds: { ...SECOND_MONITOR_GAME.bounds, x: 3000 } });
    assert.deepEqual(changes, [
      [true, { height: 720, width: 1280, x: 1440, y: 0 }],
      [true, { height: 720, width: 1280, x: 1500, y: 0 }]
    ]);
  });

  it('raises the HUD again on every report and after a GPU process crash', (t) => {
    const { callControls, controller, windows } = createHarness(t, { backend: 'native' });
    startCall(callControls, controller);
    controller.handleForeground(CS2);
    const raised = windows[0].raised;
    controller.handleForeground({ ...CS2, title: 'Counter-Strike 2 - round 2' });
    assert.equal(windows[0].raised, raised + 1);

    const topmostCalls = windows[0].alwaysOnTop.length;
    controller.recoverFromGpuCrash();
    assert.equal(windows[0].alwaysOnTop.length > topmostCalls, true);
    assert.equal(windows[0].raised, raised + 2);
  });

  it('reports status without paths', (t) => {
    const { callControls, controller } = createHarness(t, { backend: 'native' });
    assert.deepEqual(controller.getStatus(), { enabled: true, game: '', visible: false, watcher: 'stopped' });
    startCall(callControls, controller);
    controller.handleForeground(CS2);
    assert.deepEqual(controller.getStatus(), { enabled: true, game: 'cs2.exe', visible: true, watcher: 'native' });
  });
});

describe('desktop overlay game mode', () => {
  function gameModeHarness(t) {
    const changes = [];
    const harness = createHarness(t, { onGameModeChange: (active) => changes.push(active) });
    const main = new FakeMainWindow();
    harness.controller.attachMainWindow(main);
    return { ...harness, changes, main };
  }

  function focusMain(main) {
    main.focused = true;
    main.emit('focus');
  }

  it('is on while a game is on screen during a call and the app window is not in front', (t) => {
    const { callControls, changes, controller, main } = gameModeHarness(t);
    controller.handleForeground(CS2);
    assert.deepEqual(changes, [], 'no call, no game mode');

    const page = new FakeSender();
    callControls.setState(page, { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    main.blur();
    controller.handleForeground(CS2);
    assert.deepEqual(changes, [true]);
    assert.equal(controller.isGameMode(), true);

    controller.handleForeground({ ...CS2, title: 'Counter-Strike 2 - round 2' });
    assert.deepEqual(changes, [true], 'reported once per change');

    focusMain(main);
    assert.deepEqual(changes, [true, false], 'the app window in front ends it');
    main.blur();
    assert.deepEqual(changes, [true, false, true], 'back to the game that was last in front');
    controller.handleForeground(CHROME);
    assert.deepEqual(changes, [true, false, true, false], 'a browser over the game is not game mode');

    controller.handleForeground(CS2);
    assert.deepEqual(changes, [true, false, true, false, true]);
    callControls.setState(page, { active: false });
    assert.deepEqual(changes, [true, false, true, false, true, false], 'leaving the call ends it');
  });

  it('detects games only during a call with the HUD disabled, and stops on dispose', (t) => {
    const { callControls, changes, controller, main, watcher, windows } = gameModeHarness(t);
    const page = new FakeSender();
    controller.setSettings({ enabled: false });
    main.blur();
    assert.equal(watcher.running, false);
    watcher.report(CS2);
    assert.equal(controller.isGameMode(), false);

    callControls.setState(page, { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    assert.equal(watcher.running, true);
    watcher.report(CS2);
    assert.equal(controller.isGameMode(), true);
    assert.equal(windows.length, 0);

    controller.setSettings({ enabled: true });
    assert.equal(windows[0].visible, true);
    controller.setSettings({ enabled: false });
    assert.equal(windows[0].visible, false);
    assert.deepEqual(changes, [true]);

    callControls.setState(page, { active: false });
    assert.equal(watcher.running, false);
    assert.equal(controller.isGameMode(), false);

    callControls.setState(page, { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    assert.equal(controller.isGameMode(), false);
    watcher.report(CS2);
    controller.dispose();
    assert.equal(watcher.running, false);
    assert.equal(windows[0].destroyed, true);
    assert.deepEqual(changes, [true, false, true, false]);
  });
});

describe('desktop overlay controller', () => {
  it('stays hidden until a game is in the foreground during a call', (t) => {
    const { callControls, controller, watcher, windows } = createHarness(t);
    const main = new FakeMainWindow();
    controller.attachMainWindow(main);
    assert.equal(watcher.running, false);

    callControls.setState(new FakeSender(), {
      active: true,
      roomId: 'abc123',
      roomName: 'Гостиная'
    });
    assert.equal(watcher.running, true);
    assert.equal(windows.length, 0);

    main.blur();
    assert.equal(windows.length, 0);

    controller.handleForeground(CHROME);
    assert.equal(windows.length, 0);

    controller.handleForeground(CS2);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].visible, true);
    assert.equal(windows[0].alwaysOnTop.at(-1)[1], 'screen-saver');
    assert.deepEqual(windows[0].bounds, { height: 48, width: 52, x: 10, y: 10 });
    assert.match(windows[0].loaded.replace(/\\/g, '/'), /ui\/overlay.html$/);
  });

  it('always lets clicks through and never takes focus, whatever old settings say', (t) => {
    const { callControls, controller, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    const settings = controller.setSettings({
      clickThrough: false,
      interactiveBinding: { code: 'Backquote', ctrlKey: true },
      opacity: 1
    });
    assert.equal(Object.hasOwn(settings, 'clickThrough'), false);
    assert.equal(Object.hasOwn(settings, 'opacity'), false);
    assert.equal(Object.hasOwn(settings, 'interactiveBinding'), false);

    controller.handleForeground(CS2);
    assert.equal(windows[0].options.focusable, false);
    assert.deepEqual(windows[0].ignoreMouse, [[true, { forward: true }]]);
    assert.equal(windows[0].focused, false);
  });

  it('destroys the overlay immediately and clears its timer when the call ends', (t) => {
    const { callControls, controller, jobs, watcher, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    const sender = new FakeSender();
    callControls.setState(sender, { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    controller.handleForeground(CS2);
    assert.equal(windows[0].visible, true);

    controller.handleForeground(CHROME);
    assert.equal(windows[0].visible, false);

    callControls.setState(sender, { active: false });
    assert.equal(windows[0].destroyed, true);
    assert.equal(jobs.size, 0);
    assert.equal(watcher.running, false);
  });

  it('destroys the renderer after one continuous hidden period while keeping the game watcher', (t) => {
    const { advance, callControls, controller, watcher, windows } = createHarness(t);
    const main = new FakeMainWindow();
    controller.attachMainWindow(main);
    main.blur();
    callControls.setState(new FakeSender(), { active: true });
    watcher.report(CS2);
    controller.setSettings({ enabled: false });
    advance(OVERLAY_HIDDEN_GRACE_MS - 1);
    watcher.report(CS2);
    assert.equal(windows[0].destroyed, false);
    advance(1);
    assert.equal(windows[0].destroyed, true);
    assert.equal(watcher.running, true);
    assert.equal(controller.isGameMode(), true);
  });

  it('cancels the hidden timer when the overlay is shown again', (t) => {
    const { advance, callControls, controller, jobs, watcher, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true });
    watcher.report(CS2);
    watcher.report(CHROME);
    advance(OVERLAY_HIDDEN_GRACE_MS - 1);
    watcher.report(CS2);
    assert.equal(jobs.size, 0);
    advance(OVERLAY_HIDDEN_GRACE_MS);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].visible, true);
    assert.equal(windows[0].destroyed, false);
  });

  it('starts the grace period when a window close request hides the overlay', (t) => {
    const { advance, callControls, controller, watcher, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true });
    watcher.report(CS2);
    const overlay = windows[0];
    let prevented = false;
    overlay.emit('close', { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(overlay.visible, false);
    assert.equal(overlay.destroyed, false);
    advance(OVERLAY_HIDDEN_GRACE_MS);
    assert.equal(overlay.destroyed, true);
  });

  it('releases a renderer that never completes its initial handshake', (t) => {
    const { advance, callControls, controller, watcher, windows } = createHarness(t, { autoReady: false });
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true });
    watcher.report(CS2);
    assert.equal(windows[0].visible, false);
    advance(OVERLAY_HIDDEN_GRACE_MS);
    assert.equal(windows[0].destroyed, true);
  });

  it('replays the latest state and locale and waits for sizing when recreated', (t) => {
    const { advance, callControls, controller, invokeFromOverlay, watcher, windows } =
      createHarness(t, { autoReady: false });
    const locales = createLocaleController({ app: {}, settingsStore: { patch() {} } });
    const previousLocale = locales.get();
    t.after(() => locales.set(previousLocale));
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true });
    watcher.report(CS2);
    const first = windows[0];
    invokeFromOverlay(first, READY_CHANNEL);
    assert.equal(first.visible, true);
    watcher.report(CHROME);
    advance(OVERLAY_HIDDEN_GRACE_MS);
    assert.equal(first.destroyed, true);

    locales.set('fr');
    controller.setSettings({ anchor: 'bottom-right', avatarSize: 'large' });
    controller.setSnapshot({ participants: [{ id: 'alice', name: 'Alice', speaking: true }] });
    watcher.report(CS2);
    const second = windows[1];
    assert.equal(second.visible, false);
    assert.deepEqual(second.loadOptions.query, { locale: 'fr', theme: 'graphite-volt' });
    assert.throws(() => invokeFromOverlay(first, SIZE_CHANNEL, { width: 900, height: 600 }), /overlay window/);
    invokeFromOverlay(second, READY_CHANNEL);
    assert.equal(lastState(second).participants[0].name, 'Alice');
    assert.deepEqual(lastState(second).settings, {
      anchor: 'bottom-right',
      avatarSize: 'large',
      nameBackground: 60,
      nameMode: 'always',
      showViewers: true
    });
    assert.equal(second.visible, false);
    invokeFromOverlay(second, SIZE_CHANNEL, { width: 200, height: 50 });
    assert.equal(second.visible, true);
    assert.deepEqual(second.bounds, { width: 200, height: 50, x: 1710, y: 1020 });
  });

  it('keeps the overlay over a background game until it is covered, minimized or closed', (t) => {
    const { callControls, controller, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    const gameBounds = { height: 1080, width: 1920, x: 0, y: 0 };
    const gameWindow = { bounds: gameBounds, hwnd: 101, minimized: false };
    controller.handleForeground({ ...CS2, bounds: gameBounds, hwnd: 101, windows: [gameWindow] });
    assert.equal(windows[0].visible, true);

    const onSecondMonitor = { ...CHROME, bounds: { height: 1096, width: 1936, x: 1912, y: -8 }, hwnd: 202 };
    controller.handleForeground({ ...onSecondMonitor, windows: [{ bounds: onSecondMonitor.bounds, hwnd: 202 }, gameWindow] });
    assert.equal(windows[0].visible, true);

    const overGame = { ...CHROME, bounds: { height: 700, width: 900, x: 300, y: 200 }, hwnd: 202 };
    controller.handleForeground({ ...overGame, windows: [{ bounds: overGame.bounds, hwnd: 202 }, gameWindow] });
    assert.equal(windows[0].visible, false);

    const desktop = {
      bounds: { height: 1080, width: 3840, x: 0, y: 0 },
      exe: 'C:\\Windows\\explorer.exe',
      hwnd: 303,
      pid: 55,
      title: 'Program Manager'
    };
    const desktopWindow = { bounds: desktop.bounds, hwnd: 303 };
    controller.handleForeground({ ...desktop, windows: [desktopWindow, gameWindow] });
    assert.equal(windows[0].visible, true);

    controller.handleForeground({ ...desktop, windows: [desktopWindow, { ...gameWindow, minimized: true }] });
    assert.equal(windows[0].visible, false);

    controller.handleForeground({ ...desktop, windows: [desktopWindow, gameWindow] });
    assert.equal(windows[0].visible, true);

    // The game window is gone from the helper's list: the game was closed.
    controller.handleForeground({ ...desktop, windows: [desktopWindow] });
    assert.equal(windows[0].visible, false);
    controller.handleForeground({ ...desktop, windows: [desktopWindow, gameWindow] });
    assert.equal(windows[0].visible, false);
  });

  it('keeps overlay settings when autostart later writes startMinimized', (t) => {
    const { controller } = createHarness(t);
    const settings = controller.setSettings({ enabled: false, anchor: 'bottom-right', avatarSize: 'large' });
    assert.equal(settings.enabled, false);
    assert.equal(settings.anchor, 'bottom-right');
    assert.equal(controller.getSettings().avatarSize, 'large');
    assert.equal(controller.getSettings().showNames, true);
  });

  it('keeps showNames for older web apps and maps it onto nameMode', (t) => {
    const { controller } = createHarness(t);
    assert.equal(controller.getSettings().showNames, true);
    assert.equal(controller.setSettings({ showNames: false }).nameMode, 'never');
    assert.equal(controller.getSettings().showNames, false);
    assert.equal(controller.setSettings({ showNames: true }).nameMode, 'always');
    controller.setSettings({ nameMode: 'speaking' });
    assert.equal(controller.getSettings().showNames, true);
    assert.equal(controller.setSettings({ showNames: true }).nameMode, 'speaking');
    assert.equal(controller.setSettings({ showNames: false }).nameMode, 'never');
  });

  it('keeps the user values when a patch carries invalid ones', (t) => {
    const { controller } = createHarness(t);
    controller.setSettings({ nameBackground: 35, nameMode: 'speaking', participants: 'speaking', showViewers: false });
    const next = controller.setSettings({ nameBackground: 'x', nameMode: 'x', participants: 'x', showViewers: 'x' });
    assert.equal(next.nameBackground, 35);
    assert.equal(next.nameMode, 'speaking');
    assert.equal(next.participants, 'speaking');
    assert.equal(next.showViewers, false);
    assert.equal(controller.setSettings({ nameBackground: 1000 }).nameBackground, 80);
  });

  it('sends the theme and resends it on refreshTheme', (t) => {
    const { callControls, controller, theme, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    controller.handleForeground(CS2);
    assert.equal(lastState(windows[0]).theme, 'graphite-volt');
    const sentBefore = windows[0].webContents.sent.length;
    theme.current = 'graphite-coral';
    controller.refreshTheme();
    assert.equal(windows[0].webContents.sent.length, sentBefore + 1);
    assert.equal(lastState(windows[0]).theme, 'graphite-coral');
  });

  it('lists only speakers and shows the first speaker without waiting for a stale size', (t) => {
    const { callControls, controller, invokeFromOverlay, windows } = createHarness(t, { autoReady: false });
    controller.attachMainWindow(new FakeMainWindow());
    controller.setSettings({ participants: 'speaking' });
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    controller.handleForeground(CS2);
    const window = windows[0];
    controller.setSnapshot({ participants: [{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Bob' }] });
    invokeFromOverlay(window, READY_CHANNEL);
    assert.deepEqual(lastState(window).participants, []);
    assert.equal(window.visible, false);
    assert.equal(window.destroyed, false);

    // The first speaker is sent at once; the window waits only for the page to measure it.
    controller.setSnapshot({ participants: [{ id: 'a', name: 'Ann', speaking: true }, { id: 'b', name: 'Bob' }] });
    assert.deepEqual(lastState(window).participants.map((participant) => participant.id), ['a']);
    assert.equal(window.visible, false);
    invokeFromOverlay(window, SIZE_CHANNEL, { height: 48, width: 150 });
    assert.equal(window.visible, true);
    assert.equal(window.bounds.width, 150);

    // Everyone stops talking: hidden, kept alive, and the next speaker is measured again.
    controller.setSnapshot({ participants: [{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Bob' }] });
    assert.equal(window.visible, false);
    assert.equal(window.destroyed, false);
    controller.setSnapshot({ participants: [{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Bob', speaking: true }] });
    assert.equal(window.visible, false);
    invokeFromOverlay(window, SIZE_CHANNEL, { height: 48, width: 120 });
    assert.equal(window.visible, true);
    assert.equal(window.bounds.width, 120);

    controller.setSettings({ participants: 'all' });
    assert.equal(lastState(window).participants.length, 2);
  });

  it('does not let the hidden-window disposal timer remove a window waiting for a speaker', (t) => {
    const { advance, callControls, controller, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    controller.setSettings({ participants: 'speaking' });
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    controller.handleForeground(CS2);
    controller.setSnapshot({ participants: [{ id: 'a', name: 'Ann' }] });
    advance(OVERLAY_HIDDEN_GRACE_MS * 2);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].destroyed, false);
  });

  it('lets the user allowlist a custom executable as a game', (t) => {
    const { callControls, controller, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    controller.handleForeground(CUSTOM_GAME);
    assert.equal(windows.length, 0);
    controller.setSettings({ allowedExecutables: ['mygame.exe'] });
    controller.handleForeground(CUSTOM_GAME);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].visible, true);
  });

  it('offers the last window before VoiceRoom for the allowlist, outside a call too', (t) => {
    const { controller, watcher } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    controller.setSettings({ enabled: false });
    assert.equal(watcher.running, false);

    assert.deepEqual(controller.getForeground(), { exe: '', game: false, label: '', reason: 'unknown', title: '' });
    assert.equal(watcher.running, true);

    controller.handleForeground(CUSTOM_GAME);
    controller.handleForeground(CHROME);
    controller.handleForeground(VOICE_ROOM);
    const offered = controller.getForeground();
    assert.equal(offered.exe, 'd:\\games\\mygame\\mygame.exe');
    assert.equal(offered.game, false);
    assert.equal(offered.title, 'My Game');

    assert.deepEqual(controller.addAllowedGame(VOICE_ROOM.exe).allowedExecutables, []);
    assert.deepEqual(controller.addAllowedGame(CHROME.exe).allowedExecutables, []);
    assert.deepEqual(controller.addAllowedGame().allowedExecutables, ['d:\\games\\mygame\\mygame.exe']);
    assert.equal(controller.getForeground().game, true);
    assert.equal(controller.isGameMode(), false);
  });

  it('sends avatars, mute state and streams to the overlay window', (t) => {
    const { callControls, controller, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    callControls.setState(new FakeSender(), { active: true, roomId: 'abc123', roomName: 'Гостиная' });
    controller.handleForeground(CS2);
    controller.setSnapshot({
      participants: [{
        avatarUrl: '/api/avatars/key-1',
        id: 'a',
        micMuted: true,
        name: 'Ann',
        outputMuted: true,
        speaking: true,
        streaming: true,
        watching: true
      }]
    });
    const state = lastState(windows[0]);
    const [participant] = state.participants;
    assert.equal(participant.avatarUrl, 'https://voiceroom.ru/api/avatars/key-1');
    assert.equal(participant.speaking, true);
    assert.equal(participant.micMuted, true);
    assert.equal(participant.outputMuted, true);
    assert.equal(participant.streaming, true);
    assert.equal(participant.watching, true);
    assert.deepEqual(state.settings, {
      anchor: 'top-left',
      avatarSize: 'medium',
      nameBackground: 60,
      nameMode: 'always',
      showViewers: true
    });

    // The overlay page mirrors rows in the right corners, so it needs the anchor.
    controller.setSettings({ anchor: 'bottom-right' });
    assert.equal(lastState(windows[0]).settings.anchor, 'bottom-right');
  });

  it('previews sample participants when nobody is in a call', (t) => {
    const { advance, controller, jobs, windows } = createHarness(t);
    controller.attachMainWindow(new FakeMainWindow());
    controller.startPreview();
    assert.equal(windows[0].visible, true);
    const state = lastState(windows[0]);
    assert.equal(state.participants.length, 4);
    assert.deepEqual(state.participants.map((participant) => participant.speaking), [true, false, false, false]);
    assert.ok(state.participants.some((participant) => participant.watching));
    assert.ok(state.participants.some((participant) => participant.micMuted));
    assert.ok(state.participants.some((participant) => participant.outputMuted));
    advance(PREVIEW_MS);
    assert.equal(windows[0].visible, false);
    assert.equal(jobs.size, 1);
    controller.dispose();
    controller.startPreview();
    controller.getForeground();
    assert.equal(jobs.size, 0);
  });
});
