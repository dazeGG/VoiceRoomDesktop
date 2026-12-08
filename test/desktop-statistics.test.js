'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const nodePath = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');
const {
  MAX_FACT_AGE_MS,
  STATE_FILE,
  createDesktopStatistics,
  moscowDate
} = require('../electron/statistics');
const { createWindowLifecycleController } = require('../electron/window/lifecycle');

const ORIGIN = 'https://voiceroom.ru';
const ENDPOINT = `${ORIGIN}/api/metrics/desktop/lifecycle`;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function memoryFs() {
  const files = new Map();
  const calls = [];
  return {
    calls,
    files,
    closeSync() {},
    existsSync: (file) => files.has(file),
    fsyncSync(handle) { calls.push(`fsync ${handle.file}`); },
    mkdirSync() {},
    openSync: (file) => ({ file }),
    readFileSync(file) {
      if (!files.has(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(file);
    },
    renameSync(from, to) {
      calls.push(`rename ${from}`);
      files.set(to, files.get(from));
      files.delete(from);
    },
    writeFileSync(target, data) {
      const file = typeof target === 'object' ? target.file : target;
      calls.push(`write ${file}`);
      files.set(file, String(data));
    }
  };
}

function createHarness({ enabled = true, version = '1.10.0', start = Date.parse('2026-12-10T09:00:00.000Z'), files } = {}) {
  const fsFake = files ?? memoryFs();
  const settings = { anonymousStatistics: enabled };
  const requests = [];
  const harness = {
    fs: fsFake,
    requests,
    settings,
    clock: start,
    responses: [],
    signals: {},
    uuidCounter: 0
  };
  harness.settingsStore = {
    read: () => ({ ...settings }),
    patch: (partial) => Object.assign(settings, partial)
  };
  harness.create = (overrides = {}) => {
    const timers = [];
    harness.timers = timers;
    const statistics = createDesktopStatistics({
      fs: fsFake,
      path: nodePath.posix,
      getUserDataPath: () => '/userData',
      settingsStore: harness.settingsStore,
      origin: ORIGIN,
      version,
      platform: 'win32',
      arch: 'x64',
      now: () => harness.clock,
      randomUUID: () => {
        harness.uuidCounter += 1;
        return `00000000-0000-4000-8000-${String(harness.uuidCounter).padStart(12, '0')}`;
      },
      sample: () => harness.signals,
      timers: {
        setTimeout: (fn, delay) => {
          const timer = { fn, delay, cleared: false, unref() {} };
          timers.push(timer);
          return timer;
        },
        clearTimeout: (timer) => { timer.cleared = true; },
        setInterval: () => ({ unref() {} }),
        clearInterval() {}
      },
      fetch: async (url, init) => {
        requests.push({ url, init, body: JSON.parse(init.body) });
        const next = harness.responses.shift();
        if (next instanceof Error) throw next;
        return next ?? { status: 200, headers: new Map() };
      },
      log: { warn() {} },
      ...overrides
    });
    harness.statistics = statistics;
    return statistics;
  };
  harness.storedState = () => JSON.parse(fsFake.files.get(`/userData/${STATE_FILE}`));
  return harness;
}

const kinds = (requests) => requests.map((request) => request.body.kind);

describe('desktop statistics lifecycle facts', () => {
  it('sends first_launch once and launch on every start, with valid payloads and credentials omitted', async () => {
    const h = createHarness();
    h.create().start();
    await h.statistics.flush();
    assert.deepEqual(kinds(h.requests), ['first_launch', 'launch']);
    for (const { url, init, body } of h.requests) {
      assert.equal(url, ENDPOINT);
      assert.equal(init.method, 'POST');
      assert.equal(init.credentials, 'omit');
      assert.match(body.installationId, UUID_V4);
      assert.match(body.factId, UUID_V4);
      assert.match(body.at, ISO_MS);
      assert.deepEqual([body.version, body.platform, body.arch], ['1.10.0', 'win32', 'x64']);
      assert.ok(Buffer.byteLength(init.body) < 1024);
    }
    assert.equal(h.requests[0].body.installationId, h.requests[1].body.installationId);
    assert.notEqual(h.requests[0].body.factId, h.requests[1].body.factId);

    h.requests.length = 0;
    h.create().start();
    await h.statistics.flush();
    assert.deepEqual(kinds(h.requests), ['launch']);
  });

  it('detects a confirmed update from the last known version only', async () => {
    const h = createHarness({ version: '1.10.0' });
    h.create().start();
    await h.statistics.flush();
    h.requests.length = 0;

    const next = createHarness({ version: '1.11.0', files: h.fs });
    next.clock = h.clock;
    next.create().start();
    await next.statistics.flush();
    assert.deepEqual(kinds(next.requests), ['version_update', 'launch']);
    assert.equal(next.requests[0].body.version, '1.11.0');

    next.requests.length = 0;
    next.create().start();
    await next.statistics.flush();
    assert.deepEqual(kinds(next.requests), ['launch']);
  });

  it('keeps one stable fact id and the same payload across retries, then drops on 200', async () => {
    const h = createHarness();
    h.responses.push(new Error('offline'), { status: 429, headers: new Map() }, { status: 503, headers: new Map() });
    h.create().start();
    await h.statistics.flush();
    assert.equal(h.requests.length, 1);
    assert.equal(h.timers.length, 1);
    const first = h.requests[0];

    for (let i = 0; i < 2; i += 1) {
      const timer = h.timers.at(-1);
      assert.ok(timer.delay >= 30_000);
      timer.fn();
      await h.statistics.flush();
    }
    assert.deepEqual(h.requests.slice(0, 3).map((request) => request.init.body), Array(3).fill(first.init.body));

    h.timers.at(-1).fn();
    await h.statistics.flush();
    assert.deepEqual(kinds(h.requests), ['first_launch', 'first_launch', 'first_launch', 'first_launch', 'launch']);
    assert.equal(h.requests[3].body.factId, first.body.factId);
    assert.equal(h.storedState().queue.length, 0);
  });

  it('keeps the queue across restarts while the server is down', async () => {
    const h = createHarness();
    h.responses.push(new Error('offline'));
    h.create().start();
    await h.statistics.flush();
    const queued = h.storedState().queue;
    assert.deepEqual(queued.map((entry) => entry.payload.kind), ['first_launch', 'launch']);

    h.requests.length = 0;
    h.create().start();
    await h.statistics.flush();
    assert.equal(h.requests[0].body.factId, queued[0].payload.factId);
  });

  it('drops a fact on 400 and still sends the rest', async () => {
    const h = createHarness();
    h.responses.push({ status: 400, headers: new Map() });
    h.create().start();
    await h.statistics.flush();
    assert.deepEqual(kinds(h.requests), ['first_launch', 'launch']);
    assert.equal(h.timers.length, 0);
    assert.equal(h.storedState().queue.length, 0);
  });

  it('drops facts older than seven days instead of sending them', async () => {
    const h = createHarness();
    h.responses.push(new Error('offline'));
    h.create().start();
    await h.statistics.flush();
    h.requests.length = 0;
    h.clock += MAX_FACT_AGE_MS + 1;
    h.create().start();
    await h.statistics.flush();
    assert.deepEqual(kinds(h.requests), ['launch']);
    assert.equal(h.storedState().queue.length, 0);
  });

  it('creates a new installation id when storage was reset', async () => {
    const h = createHarness();
    h.create().start();
    await h.statistics.flush();
    const original = h.storedState().installationId;

    h.fs.files.clear();
    h.requests.length = 0;
    h.create().start();
    await h.statistics.flush();
    assert.deepEqual(kinds(h.requests), ['first_launch', 'launch']);
    assert.notEqual(h.requests[0].body.installationId, original);

    h.fs.files.set(`/userData/${STATE_FILE}`, '{broken');
    h.requests.length = 0;
    h.create().start();
    await h.statistics.flush();
    assert.deepEqual(kinds(h.requests), ['first_launch', 'launch']);
  });

  it('writes the state atomically through a temporary file', () => {
    const h = createHarness();
    h.create().start();
    const temp = `/userData/${STATE_FILE}.tmp`;
    assert.deepEqual(h.fs.calls.slice(-3), [`write ${temp}`, `fsync ${temp}`, `rename ${temp}`]);
    assert.deepEqual([...h.fs.files.keys()], [`/userData/${STATE_FILE}`]);
  });
});

describe('desktop statistics daily use', () => {
  it('rolls over by Moscow date and sends the finished summary with the first signal time', async () => {
    // 2026-12-10 22:30 UTC is already 2026-12-11 in Moscow.
    assert.equal(moscowDate(Date.parse('2026-12-10T20:59:59.999Z')), '2026-12-10');
    assert.equal(moscowDate(Date.parse('2026-12-10T21:00:00.000Z')), '2026-12-11');

    const h = createHarness({ start: Date.parse('2026-12-10T10:00:00.000Z') });
    h.create().start();
    h.clock = Date.parse('2026-12-10T12:00:00.000Z');
    h.statistics.observe({ shellVisible: true });
    h.clock = Date.parse('2026-12-10T12:30:00.000Z');
    h.statistics.observe({ inCall: true, shellVisible: true });
    h.clock = Date.parse('2026-12-10T20:00:00.000Z');
    h.statistics.observe({ trustedUsage: true });
    await h.statistics.flush();
    assert.equal(h.requests.some((request) => request.body.kind === 'daily_use'), false);

    h.clock = Date.parse('2026-12-10T21:00:01.000Z');
    h.statistics.tick();
    await h.statistics.flush();
    const daily = h.requests.filter((request) => request.body.kind === 'daily_use');
    assert.equal(daily.length, 1);
    assert.deepEqual(daily[0].body, {
      ...daily[0].body,
      at: '2026-12-10T12:00:00.000Z',
      shellVisible: true,
      inCall: true,
      trustedUsage: true
    });
    assert.equal(moscowDate(Date.parse(daily[0].body.at)), '2026-12-10');
  });

  it('uses an observation time of that date when all flags are false', async () => {
    const h = createHarness({ start: Date.parse('2026-12-10T10:00:00.000Z') });
    h.create().start();
    h.clock = Date.parse('2026-12-10T15:00:00.000Z');
    h.statistics.tick();
    h.clock = Date.parse('2026-12-11T10:00:00.000Z');
    h.statistics.tick();
    await h.statistics.flush();
    const [daily] = h.requests.filter((request) => request.body.kind === 'daily_use').map((request) => request.body);
    assert.deepEqual([daily.shellVisible, daily.inCall, daily.trustedUsage], [false, false, false]);
    assert.equal(moscowDate(Date.parse(daily.at)), '2026-12-10');
  });

  it('sends the summary of an earlier date on the next launch', async () => {
    const h = createHarness({ start: Date.parse('2026-12-10T10:00:00.000Z') });
    h.signals = { shellVisible: true };
    h.create().start();
    h.clock = Date.parse('2026-12-12T10:00:00.000Z');
    h.create().start();
    await h.statistics.flush();
    const daily = h.requests.filter((request) => request.body.kind === 'daily_use');
    assert.equal(daily.length, 1);
    assert.equal(daily[0].body.shellVisible, true);
    assert.equal(daily[0].body.at, '2026-12-10T10:00:00.000Z');
  });
});

describe('desktop statistics setting and activation', () => {
  it('collects and sends nothing while the setting is off', async () => {
    const h = createHarness({ enabled: false });
    h.create().start();
    h.statistics.observe({ trustedUsage: true });
    h.statistics.tick();
    await h.statistics.flush();
    assert.equal(h.requests.length, 0);
    assert.equal(h.fs.files.size, 0);
    assert.equal(h.statistics.pendingActivation(), null);
  });

  it('drops the queue and the daily summary when turned off, and blocks queued sends', async () => {
    const h = createHarness();
    h.responses.push(new Error('offline'));
    h.create().start();
    h.statistics.observe({ trustedUsage: true });
    await h.statistics.flush();
    assert.ok(h.storedState().queue.length > 0);
    assert.ok(h.storedState().daily);

    h.statistics.setEnabled(false);
    assert.deepEqual([h.storedState().queue, h.storedState().daily], [[], null]);
    assert.equal(h.timers.at(-1).cleared, true);
    h.requests.length = 0;
    await h.statistics.flush();
    h.statistics.observe({ trustedUsage: true });
    assert.equal(h.requests.length, 0);
    assert.equal(h.statistics.pendingActivation(), null);
  });

  it('checks the setting again after a request that was already in flight', async () => {
    const h = createHarness();
    h.create({
      fetch: async (url, init) => {
        h.requests.push({ url, init, body: JSON.parse(init.body) });
        h.statistics.setEnabled(false);
        return { status: 503, headers: new Map() };
      }
    }).start();
    await h.statistics.flush();
    assert.equal(h.requests.length, 1);
    assert.equal(h.timers.length, 0);
    assert.deepEqual(h.storedState().queue, []);
  });

  it('does not rebuild facts after the setting is turned back on', async () => {
    const h = createHarness();
    h.create().start();
    await h.statistics.flush();
    h.statistics.setEnabled(false);
    h.requests.length = 0;
    h.statistics.setEnabled(true);
    await h.statistics.flush();
    assert.equal(h.requests.length, 0);

    const next = createHarness({ version: '1.11.0', files: h.fs, enabled: false });
    next.create().start();
    next.settings.anonymousStatistics = true;
    next.statistics.setEnabled(true);
    const after = createHarness({ version: '1.11.0', files: h.fs });
    after.create().start();
    await after.statistics.flush();
    assert.deepEqual(kinds(after.requests), ['launch']);
  });

  it('returns the installation id for activation until it is acknowledged for that id', () => {
    const h = createHarness();
    h.create().start();
    const id = h.statistics.pendingActivation();
    assert.match(id, UUID_V4);
    assert.equal(id, h.storedState().installationId);

    assert.equal(h.statistics.completeActivation('00000000-0000-4000-8000-0000000000ff'), false);
    assert.equal(h.statistics.pendingActivation(), id);
    assert.equal(h.statistics.completeActivation(id), true);
    assert.equal(h.statistics.pendingActivation(), null);

    h.create().start();
    assert.equal(h.statistics.pendingActivation(), null);
  });

  it('answers the activation bridge only for trusted frames', async () => {
    const h = createHarness();
    h.create().start();
    const handlers = new Map();
    h.statistics.configureIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      isTrustedFrame: (frame) => frame?.trusted === true
    });
    const pending = handlers.get('desktop-statistics:pending-activation');
    const complete = handlers.get('desktop-statistics:complete-activation');
    assert.throws(() => pending({ senderFrame: { trusted: false } }));
    const id = pending({ senderFrame: { trusted: true } });
    assert.match(id, UUID_V4);
    assert.throws(() => complete({ senderFrame: { trusted: false } }, id));
    complete({ senderFrame: { trusted: true } }, id);
    assert.equal(pending({ senderFrame: { trusted: true } }), null);
  });
});

describe('desktop statistics preload bridge', () => {
  const preloadPath = nodePath.join(__dirname, '..', 'electron', 'preload.js');
  const source = fs.readFileSync(preloadPath, 'utf8');

  function load({ marker = true, location = ORIGIN, mainFrame = true } = {}) {
    const exposed = new Map();
    const invoked = [];
    vm.runInNewContext(source, {
      document: {},
      process: { argv: marker ? [`--voice-room-statistics-origin=${ORIGIN}`] : [], isMainFrame: mainFrame },
      require: () => ({
        contextBridge: { exposeInMainWorld: (name, bridge) => exposed.set(name, bridge) },
        ipcRenderer: {
          invoke: (...args) => { invoked.push(args); return Promise.resolve(null); },
          on() {},
          removeListener() {},
          sendSync: () => false
        }
      }),
      navigator: {},
      window: { location: { origin: location }, addEventListener() {} }
    }, { filename: preloadPath });
    return { bridge: exposed.get('voiceRoomDesktopStatistics'), invoked };
  }

  it('is exposed only to the trusted origin in the primary frame', async () => {
    for (const options of [{ marker: false }, { location: 'https://elsewhere.test' }, { mainFrame: false }]) {
      assert.equal(load(options).bridge, undefined);
    }
    const { bridge, invoked } = load();
    assert.deepEqual(Object.keys(bridge).sort(), ['completeActivation', 'pendingActivation']);
    await bridge.pendingActivation();
    await bridge.completeActivation('id');
    assert.deepEqual(invoked, [
      ['desktop-statistics:pending-activation'],
      ['desktop-statistics:complete-activation', 'id']
    ]);
  });
});

describe('desktop statistics tray toggle', () => {
  it('adds a checkbox that reflects the setting', () => {
    let template = [];
    const controller = createWindowLifecycleController({
      Menu: { buildFromTemplate: (items) => { template = items; return items; } },
      Tray: class { setToolTip() {} setContextMenu() {} on() {} },
      app: {},
      platform: 'win32',
      resolveTrayIconPath: () => 'icon.png'
    });
    let checked = true;
    controller.setStatisticsToggle({ isChecked: () => checked, toggle: () => { checked = !checked; } });
    controller.installTray();
    const item = template.find((entry) => entry.type === 'checkbox');
    assert.equal(item.label, 'Отправлять анонимную статистику');
    assert.equal(item.checked, true);
    item.click();
    controller.setStatisticsToggle({ isChecked: () => checked, toggle: () => {} });
    assert.equal(template.find((entry) => entry.type === 'checkbox').checked, false);
  });
});

describe('desktop statistics review fixes', () => {
  it('reports the last day of use at quit once, without a second summary for that date', async () => {
    const h = createHarness({ start: Date.parse('2026-12-10T10:00:00.000Z') });
    h.create().start();
    await h.statistics.flush();
    h.requests.length = 0;
    h.responses.push(new Error('offline'));
    h.clock = Date.parse('2026-12-10T11:00:00.000Z');
    h.statistics.observe({ shellVisible: true });
    h.statistics.finalize();
    await h.statistics.flush();
    const queued = h.storedState().queue.filter((entry) => entry.payload.kind === 'daily_use');
    assert.equal(queued.length, 1);
    assert.equal(h.storedState().finalizedDate, '2026-12-10');
    assert.equal(h.requests.filter((request) => request.body.kind === 'daily_use').length, 1);

    h.clock = Date.parse('2026-12-10T18:00:00.000Z');
    h.create().start();
    h.statistics.observe({ trustedUsage: true });
    h.clock = Date.parse('2026-12-11T10:00:00.000Z');
    h.statistics.tick();
    await h.statistics.flush();
    const all = h.requests.filter((request) => request.body.kind === 'daily_use');
    assert.equal(all.every((request) => request.body.factId === queued[0].payload.factId), true);
  });

  it('keeps an all-false summary pending at quit', async () => {
    const h = createHarness();
    h.create().start();
    await h.statistics.flush();
    h.requests.length = 0;
    h.statistics.finalize();
    await h.statistics.flush();
    assert.equal(h.requests.length, 0);
    assert.ok(h.storedState().daily);
    assert.equal(h.storedState().finalizedDate, '');
  });

  it('does not regenerate the installation id after a transient read error', async () => {
    const h = createHarness();
    h.create().start();
    await h.statistics.flush();
    const before = h.fs.files.get(`/userData/${STATE_FILE}`);
    const read = h.fs.readFileSync;
    h.fs.readFileSync = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
    h.requests.length = 0;
    h.fs.calls.length = 0;
    h.create().start();
    h.statistics.observe({ trustedUsage: true });
    await h.statistics.flush();
    assert.equal(h.requests.length, 0);
    assert.equal(h.fs.calls.length, 0);
    assert.equal(h.statistics.pendingActivation(), null);
    h.fs.readFileSync = read;
    assert.equal(h.fs.files.get(`/userData/${STATE_FILE}`), before);

    h.fs.files.set(`/userData/${STATE_FILE}`, '');
    h.create().start();
    await h.statistics.flush();
    assert.equal(h.requests[0].body.kind, 'first_launch');
  });

  it('does not report first_launch or allow activation for an upgraded installation', async () => {
    for (const prior of [
      (h) => h.fs.files.set('/userData/window-state.json', '{}'),
      (h) => { h.settings.autostart = true; }
    ]) {
      const h = createHarness();
      prior(h);
      h.create().start();
      await h.statistics.flush();
      assert.deepEqual(kinds(h.requests), ['launch']);
      assert.equal(h.statistics.pendingActivation(), null);
      h.create().start();
      assert.equal(h.statistics.pendingActivation(), null);
    }
    const fresh = createHarness();
    fresh.settings.locale = 'ru';
    fresh.create().start();
    await fresh.statistics.flush();
    assert.deepEqual(kinds(fresh.requests), ['first_launch', 'launch']);
    assert.match(fresh.statistics.pendingActivation(), UUID_V4);
  });

  it('sends a queued first_launch at once when activation is requested', async () => {
    const h = createHarness();
    h.responses.push({ status: 503, headers: new Map() });
    h.create().start();
    await h.statistics.flush();
    assert.equal(h.requests.length, 1);
    const timer = h.timers.at(-1);
    assert.equal(timer.cleared, false);
    h.statistics.pendingActivation();
    await h.statistics.flush();
    assert.equal(timer.cleared, true);
    assert.deepEqual(kinds(h.requests), ['first_launch', 'first_launch', 'launch']);
  });

  it('reads the setting once and drops a summary with an invalid time', async () => {
    const h = createHarness();
    let reads = 0;
    const read = h.settingsStore.read;
    h.settingsStore.read = () => { reads += 1; return read(); };
    h.create().start();
    await h.statistics.flush();
    const baseline = reads;
    for (let i = 0; i < 20; i += 1) h.statistics.observe({ trustedUsage: i > 10 });
    await h.statistics.flush();
    assert.equal(reads, baseline);

    const state = h.storedState();
    state.daily.observedAt = 'garbage';
    h.fs.files.set(`/userData/${STATE_FILE}`, JSON.stringify(state));
    h.create().start();
    assert.notEqual(h.storedState().daily.observedAt, 'garbage');
  });

  it('keeps the setting when saving it fails and releases response bodies', async () => {
    const h = createHarness();
    let cancelled = 0;
    h.responses.push({ status: 200, headers: new Map(), body: { cancel: async () => { cancelled += 1; } } });
    h.create().start();
    await h.statistics.flush();
    assert.equal(cancelled, 1);
    h.settingsStore.patch = () => { throw new Error('disk full'); };
    assert.doesNotThrow(() => h.statistics.setEnabled(false));
    assert.equal(h.statistics.isEnabled(), true);
  });
});
