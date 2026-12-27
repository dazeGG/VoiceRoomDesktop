'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

test('sandboxed Electron copies stereo PCM through the production preload with four IPC credits', {
  skip: process.env.VR_VOICE_TEST_ELECTRON !== '1' && 'requires local Electron'
}, t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vr-owner-playout-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  require('node:child_process').execFileSync(require('electron'), ['--disable-gpu', '--mute-audio', '--user-data-dir=' + dir,
    path.join(__dirname, 'fixtures/native-voice-playout-electron.cjs')], { cwd: dir, env, windowsHide: true, timeout: 20000 });
});

test('preload exposes native voice only with the origin marker and primary-frame authorization', async () => {
  const preloadPath = path.join(__dirname, '..', 'electron', 'preload.js');
  const source = fs.readFileSync(preloadPath, 'utf8');
  const origin = 'https://voiceroom.ru';

  function load({ enabled = true, location = origin, mainFrame = true, authorized = true, owner = false } = {}) {
    const exposed = new Map();
    const listeners = new Map();
    const requests = [];
    vm.runInNewContext(source, {
      document: {},
      process: {
        argv: enabled ? [`--voice-room-native-voice-origin=${origin}`, ...(owner ? ['--voice-room-defer-mic-warmup'] : [])] : [],
        isMainFrame: mainFrame
      },
      require: () => ({
        contextBridge: { exposeInMainWorld: (name, bridge) => exposed.set(name, bridge) },
        ipcRenderer: {
          sendSync(channel) {
            assert.equal(channel, 'desktop-native-voice:expose');
            return authorized;
          },
          invoke: (...args) => { requests.push(args); return Promise.resolve(); },
          on: (channel, listener) => listeners.set(channel, listener),
          removeListener: (channel, listener) => {
            assert.equal(listeners.get(channel), listener);
            listeners.delete(channel);
          }
        }
      }),
      navigator: { mediaDevices: { getUserMedia: () => { throw new Error('unexpected mic warmup'); } } },
      window: { location: { origin: location }, addEventListener(name, fn) { listeners.set(name, fn); } }
    }, { filename: preloadPath });
    return { bridge: exposed.get('voiceRoomDesktopNativeVoice'), listeners, requests };
  }

  for (const options of [{ enabled: false }, { location: 'https://elsewhere.test' },
    { mainFrame: false }, { authorized: false }]) {
    assert.equal(load(options).bridge, undefined);
  }
  const { bridge, listeners, requests } = load();
  const gated = load({ owner: true });
  gated.listeners.get('DOMContentLoaded')();
  assert.equal(gated.requests.some(([channel]) => channel === 'desktop-audio:ensure-media-access'), false);
  const command = { callId: 'call' };
  await bridge.getCapability();
  await bridge.listOutputs();
  await bridge.start(command);
  await bridge.update(command);
  await bridge.stop(command);
  const fallback = { ...command, reason: 'unsupported_output' };
  await bridge.stopWithReason(fallback);
  assert.deepEqual(requests, [
    ['desktop-native-voice:get-capability'],
    ['desktop-native-voice:list-outputs'],
    ['desktop-native-voice:start', command],
    ['desktop-native-voice:update', command],
    ['desktop-native-voice:stop', command],
    ['desktop-native-voice:stop', fallback]
  ]);
  const seen = [];
  const unsubscribe = bridge.onEvent((event) => seen.push(event));
  const notice = { callId: 'call', kind: 'media-ready' };
  const channel = 'desktop-native-voice:event';
  listeners.get(channel)({ sender: 'Electron internals' }, notice);
  assert.deepEqual(seen, [notice]);
  unsubscribe();
  assert.equal(listeners.has(channel), false);
});

test('preload installs desktop markers without native capture contract modules', () => {
  const preloadPath = path.join(__dirname, '..', 'electron', 'preload.js');
  const source = fs.readFileSync(preloadPath, 'utf8');
  const exposed = new Map();
  const listeners = new Map();
  const invoked = [];
  const classList = new Set();
  const ipcRenderer = {
    invoke: (channel, ...args) => {
      invoked.push([channel, ...args]);
      return Promise.resolve({ ok: true });
    },
    on(channel, listener) {
      listeners.set(channel, listener);
    },
    removeListener() {}
  };
  const electronMock = {
    contextBridge: {
      exposeInMainWorld(name, value) {
        exposed.set(name, value);
      }
    },
    ipcRenderer
  };
  const documentElement = {
    classList: {
      add: (name) => classList.add(name)
    },
    dataset: {}
  };

  const context = {
    console,
    document: { documentElement },
    navigator: {},
    process: {
      argv: ['electron', '--voice-room-desktop-version=1.2.3-test', '--voice-room-build-hash=abc123'],
      platform: 'darwin'
    },
    require(request) {
      if (request === 'electron') {
        return electronMock;
      }
      if (request.includes('capture-contract')) {
        throw new Error(`module not found: ${request}`);
      }
      throw new Error(`unexpected require: ${request}`);
    },
    window: {
      addEventListener() {},
      location: { origin: 'https://voice.example' },
      postMessage() {}
    }
  };
  context.globalThis = context;

  assert.doesNotThrow(() => vm.runInNewContext(source, context, { filename: preloadPath }));
  assert.equal(classList.has('is-desktop'), true);
  assert.equal(documentElement.dataset.electron, 'true');
  const runtime = exposed.get('voiceRoomRuntime');
  assert.equal(runtime.isDesktop, true);
  assert.equal(runtime.isElectron, true);
  assert.equal(runtime.platform, 'darwin');
  assert.equal(runtime.version, '1.2.3-test');
  assert.equal(exposed.get('voiceRoomDesktop'), runtime);
  assert.equal(runtime.buildHash, 'abc123');
  context.process.argv.pop();
  vm.runInNewContext(source, { ...context }, { filename: preloadPath });
  assert.equal(exposed.get('voiceRoomRuntime').buildHash, null);
  assert.equal(typeof exposed.get('voiceRoomNativeCaptureBridge')?.prepare, 'function');
  assert.equal(typeof exposed.get('voiceRoomNativeCaptureBridge')?.requestPort, 'function');
  assert.equal(typeof listeners.get('native-capture:port'), 'function');

  const notifications = exposed.get('voiceRoomDesktopNotifications');
  assert.deepEqual(Object.keys(notifications), ['show']);
  assert.equal(typeof notifications.show, 'function');
  notifications.show({ body: 'Body', title: 'Title' });
  assert.deepEqual(invoked.at(-1), [
    'desktop-notifications:show',
    { body: 'Body', title: 'Title' }
  ]);

  const update = exposed.get('voiceRoomDesktopUpdate');
  assert.deepEqual(Object.keys(update), ['check', 'getState', 'install', 'onState']);
  update.check();
  assert.deepEqual(invoked.at(-1), ['desktop-update:check']);
  update.getState();
  assert.deepEqual(invoked.at(-1), ['desktop-update:get-state']);
  update.install();
  assert.deepEqual(invoked.at(-1), ['desktop-update:install']);
  const updateStates = [];
  update.onState((state) => updateStates.push(state));
  listeners.get('desktop-update:state')({}, { status: 'ready', version: '1.5.0' });
  assert.deepEqual(updateStates, [{ status: 'ready', version: '1.5.0' }]);

  const idle = exposed.get('voiceRoomDesktopIdle');
  assert.deepEqual(Object.keys(idle), ['getSystemIdleTime']);
  assert.equal(typeof idle.getSystemIdleTime, 'function');
  idle.getSystemIdleTime();
  assert.deepEqual(invoked.at(-1), ['desktop-idle:get-system-idle-time']);

  const load = exposed.get('voiceRoomDesktopLoad');
  assert.deepEqual(Object.keys(load), ['read', 'hardware']);
  load.read();
  assert.deepEqual(invoked.at(-1), ['desktop-load:get']);
  load.hardware();
  assert.deepEqual(invoked.at(-1), ['desktop-load:hardware']);

  const overlay = exposed.get('voiceRoomDesktopOverlay');
  assert.deepEqual(Object.keys(overlay), [
    'addGame',
    'getForeground',
    'getSettings',
    'preview',
    'removeGame',
    'setSettings',
    'setSnapshot',
    'setSuspended'
  ]);
  overlay.getSettings();
  assert.deepEqual(invoked.at(-1), ['desktop-overlay:get-settings']);
  overlay.setSettings({ enabled: true });
  assert.deepEqual(invoked.at(-1), ['desktop-overlay:set-settings', { enabled: true }]);
  overlay.setSnapshot({ participants: [] });
  assert.deepEqual(invoked.at(-1), ['desktop-overlay:set-snapshot', { participants: [] }]);
  overlay.preview();
  assert.deepEqual(invoked.at(-1), ['desktop-overlay:preview']);
  overlay.setSuspended(true);
  assert.deepEqual(invoked.at(-1), ['desktop-overlay:set-suspended', true]);

  const appIcon = exposed.get('voiceRoomDesktopAppIcon');
  assert.deepEqual(Object.keys(appIcon), ['getTheme', 'setTheme']);
  appIcon.getTheme();
  assert.deepEqual(invoked.at(-1), ['desktop-app-icon:get']);
  appIcon.setTheme('graphite-ice');
  assert.deepEqual(invoked.at(-1), ['desktop-app-icon:set-theme', 'graphite-ice']);

  const attention = exposed.get('voiceRoomDesktopAttention');
  assert.deepEqual(Object.keys(attention), ['requestAttention', 'setBadgeCount']);
  attention.setBadgeCount(3);
  assert.deepEqual(invoked.at(-1), ['desktop-attention:set-badge-count', 3]);
  attention.requestAttention({ critical: true });
  assert.deepEqual(invoked.at(-1), ['desktop-attention:request', { critical: true }]);

  const hotkeys = exposed.get('voiceRoomDesktopHotkeys');
  assert.deepEqual(Object.keys(hotkeys), ['configure', 'onAction', 'onStatus', 'setSuspended']);
  hotkeys.configure({ active: true, bindings: {} });
  assert.deepEqual(invoked.at(-1), ['desktop-hotkeys:configure', { active: true, bindings: {} }]);
  let hotkeyAction = null;
  hotkeys.onAction((payload) => {
    hotkeyAction = payload;
  });
  listeners.get('desktop-hotkeys:action')({}, { action: 'mic-mute', phase: 'pressed' });
  assert.deepEqual(hotkeyAction, { action: 'mic-mute', phase: 'pressed' });
  let hotkeyStatus = null;
  hotkeys.onStatus((payload) => {
    hotkeyStatus = payload;
  });
  listeners.get('desktop-hotkeys:status')({}, { active: true, registered: ['mic-mute'] });
  assert.deepEqual(hotkeyStatus, { active: true, registered: ['mic-mute'] });
  hotkeys.setSuspended(true);
  assert.deepEqual(invoked.at(-1), ['desktop-hotkeys:set-suspended', true]);

  const system = exposed.get('voiceRoomDesktopSystem');
  assert.deepEqual(Object.keys(system), ['getState', 'onState', 'onWake']);
  system.getState();
  assert.deepEqual(invoked.at(-1), ['desktop-system:get-state']);
  let systemState = null;
  system.onState((payload) => {
    systemState = payload;
  });
  listeners.get('desktop-system:state')({}, { gameMode: true });
  assert.deepEqual(systemState, { gameMode: true });
  let wake = null;
  system.onWake((payload) => {
    wake = payload;
  });
  listeners.get('desktop-system:wake')({}, { reason: 'resume' });
  assert.deepEqual(wake, { reason: 'resume' });

  for (const [name, value] of exposed) {
    assert.notEqual(value?.invoke, ipcRenderer.invoke, `${name} must not expose raw ipcRenderer`);
    assert.equal(value?.send, undefined, `${name} must not expose ipcRenderer.send`);
  }
});

test('preload bounds and correlates native capture port handoff', () => {
  const preloadPath = path.join(__dirname, '..', 'electron', 'preload.js');
  const source = fs.readFileSync(preloadPath, 'utf8');
  const exposed = new Map();
  const listeners = new Map();
  const posted = [];
  const timers = new Map();
  let nextTimerId = 1;
  const context = {
    clearTimeout(timerId) {
      timers.delete(timerId);
    },
    console,
    document: {
      documentElement: {
        classList: { add() {} },
        dataset: {}
      }
    },
    navigator: {},
    process: { argv: ['electron'], platform: 'win32' },
    require(request) {
      if (request !== 'electron') throw new Error(`unexpected require: ${request}`);
      return {
        contextBridge: {
          exposeInMainWorld(name, value) {
            exposed.set(name, value);
          }
        },
        ipcRenderer: {
          invoke: async () => ({ ok: true }),
          on(channel, listener) {
            listeners.set(channel, listener);
          },
          removeListener() {}
        }
      };
    },
    setTimeout(callback) {
      const timerId = nextTimerId++;
      timers.set(timerId, callback);
      return timerId;
    },
    window: {
      addEventListener() {},
      location: { origin: 'https://voice.example' },
      postMessage(message, targetOrigin, ports) {
        posted.push({ message, ports, targetOrigin });
      }
    }
  };
  context.globalThis = context;

  vm.runInNewContext(source, context, { filename: preloadPath });

  const bridge = exposed.get('voiceRoomNativeCaptureBridge');
  const deliverPort = listeners.get('native-capture:port');
  const { NATIVE_CAPTURE_PROTOCOL_VERSION } = require('../electron/native/capture-contract');
  const sessionId = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
  const createPort = () => ({
    closed: 0,
    close() { this.closed += 1; }
  });
  const deliver = (id, port, extraPorts = []) => deliverPort(
    { ports: [port, ...extraPorts] },
    { protocolVersion: NATIVE_CAPTURE_PROTOCOL_VERSION, sessionId: id }
  );
  const runTimer = (timerId) => {
    const callback = timers.get(timerId);
    assert.equal(typeof callback, 'function');
    timers.delete(timerId);
    callback();
  };

  const earlyPort = createPort();
  deliver(sessionId(1), earlyPort);
  assert.equal(posted.length, 0);
  assert.equal(bridge.requestPort(sessionId(1)), true);
  assert.equal(posted.at(-1).ports[0], earlyPort);

  const latePort = createPort();
  assert.equal(bridge.requestPort(sessionId(2)), true);
  deliver(sessionId(2), latePort);
  assert.equal(posted.at(-1).ports[0], latePort);

  const invalidPort = createPort();
  deliver('predictable-session', invalidPort);
  assert.equal(invalidPort.closed, 1);
  assert.equal(bridge.requestPort('predictable-session'), false);

  const duplicateFirst = createPort();
  const duplicateSecond = createPort();
  deliver(sessionId(3), duplicateFirst);
  deliver(sessionId(3), duplicateSecond);
  assert.equal(duplicateFirst.closed, 1);
  assert.equal(bridge.requestPort(sessionId(3)), true);
  assert.equal(posted.at(-1).ports[0], duplicateSecond);

  const pendingFlood = Array.from({ length: 5 }, (_, index) => ({
    id: sessionId(10 + index),
    port: createPort()
  }));
  for (const entry of pendingFlood) deliver(entry.id, entry.port);
  assert.equal(pendingFlood[0].port.closed, 1);
  for (const entry of pendingFlood.slice(1)) {
    assert.equal(bridge.requestPort(entry.id), true);
  }
  assert.deepEqual(
    posted.slice(-4).map((entry) => entry.ports[0]),
    pendingFlood.slice(1).map((entry) => entry.port)
  );

  // The evicted pending id can only be accepted after a fresh explicit request.
  const recoveredEvictedPort = createPort();
  assert.equal(bridge.requestPort(pendingFlood[0].id), true);
  deliver(pendingFlood[0].id, recoveredEvictedPort);
  assert.equal(posted.at(-1).ports[0], recoveredEvictedPort);

  const requestedFlood = Array.from({ length: 5 }, (_, index) => sessionId(20 + index));
  for (const id of requestedFlood) assert.equal(bridge.requestPort(id), true);
  const evictedRequestPort = createPort();
  const retainedRequestPort = createPort();
  const postedBeforeRequestedDelivery = posted.length;
  deliver(requestedFlood[0], evictedRequestPort);
  assert.equal(posted.length, postedBeforeRequestedDelivery);
  deliver(requestedFlood[1], retainedRequestPort);
  assert.equal(posted.at(-1).ports[0], retainedRequestPort);
  assert.equal(bridge.requestPort(requestedFlood[0]), true);
  assert.equal(posted.at(-1).ports[0], evictedRequestPort);

  const expiringRequestId = sessionId(30);
  assert.equal(bridge.requestPort(expiringRequestId), true);
  const expiringRequestTimer = nextTimerId - 1;
  runTimer(expiringRequestTimer);
  const portAfterExpiredRequest = createPort();
  const postedBeforeExpiredRequestDelivery = posted.length;
  deliver(expiringRequestId, portAfterExpiredRequest);
  assert.equal(posted.length, postedBeforeExpiredRequestDelivery);
  assert.equal(bridge.requestPort(expiringRequestId), true);
  assert.equal(posted.at(-1).ports[0], portAfterExpiredRequest);

  const expiringPort = createPort();
  deliver(sessionId(31), expiringPort);
  const expiringPortTimer = nextTimerId - 1;
  runTimer(expiringPortTimer);
  assert.equal(expiringPort.closed, 1);
});


test('preload inline native-capture constants stay in sync with contract module', () => {
  const preloadSource = fs.readFileSync(
    path.join(__dirname, '..', 'electron', 'preload.js'),
    'utf8'
  );
  const {
    NATIVE_CAPTURE_PORT_MESSAGE_TYPE,
    NATIVE_CAPTURE_PROTOCOL_VERSION
  } = require('../electron/native/capture-contract');

  const protocolVersionMatch = preloadSource.match(
    /const\s+NATIVE_CAPTURE_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/
  );
  assert.ok(protocolVersionMatch);
  assert.equal(Number(protocolVersionMatch[1]), NATIVE_CAPTURE_PROTOCOL_VERSION);

  const portMessageTypeMatch = preloadSource.match(
    /const\s+NATIVE_CAPTURE_PORT_MESSAGE_TYPE\s*=\s*(['"])(.*?)\1\s*;/
  );
  assert.ok(portMessageTypeMatch);
  assert.equal(portMessageTypeMatch[2], NATIVE_CAPTURE_PORT_MESSAGE_TYPE);
});

test('native capture sessions use unguessable UUID identifiers', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'electron', 'native', 'capture.js'),
    'utf8'
  );

  assert.match(source, /const \{ randomUUID \} = require\('node:crypto'\)/);
  assert.match(source, /const sessionId = randomUUID\(\)/);
  assert.doesNotMatch(source, /nextSessionId/);
});
