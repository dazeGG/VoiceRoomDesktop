'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const { RELAUNCH_INTENT_FILE, consumeRelaunchIntent } = require('../electron/app/launch-mode');
const { createDesktopSettingsStore } = require('../electron/desktop-settings');
const { createMemoryWatchdog } = require('../electron/memory-watchdog');
const {
  DEFAULT_INTERVAL_MS,
  DEFAULT_THRESHOLD_MB,
  MIN_IDLE_SECONDS,
  MIN_UPTIME_SECONDS,
  RESTART_COOLDOWN_MS,
  evaluateMemoryWatchdog,
  resolveMemoryWatchdogThreshold
} = require('../electron/policies/memory-watchdog');

const allowed = {
  samples: [4096.5, 4097],
  idleSeconds: MIN_IDLE_SECONDS,
  callActive: false,
  captureActive: false,
  updateBusy: false,
  uptimeSeconds: MIN_UPTIME_SECONDS,
  lastRestartAt: null,
  now: 2 * RESTART_COOLDOWN_MS,
  config: { thresholdMb: DEFAULT_THRESHOLD_MB }
};

describe('memory watchdog policy', () => {
  it('uses the default for unset or invalid overrides and accepts zero and positive MB', () => {
    for (const value of [undefined, '', '  ', 'NaN', '-1', 'Infinity']) {
      assert.equal(resolveMemoryWatchdogThreshold(value), 4096);
    }
    assert.equal(resolveMemoryWatchdogThreshold('0'), 0);
    assert.equal(resolveMemoryWatchdogThreshold('2048.5'), 2048.5);
  });

  const blocked = [
    ['disabled', { config: { thresholdMb: 0 } }],
    ['memory-unavailable', { samples: [] }],
    ['memory-unavailable', { samples: [4097, null] }],
    ['below-threshold', { samples: [4097, 4096] }],
    ['awaiting-consecutive-sample', { samples: [4097] }],
    ['awaiting-consecutive-sample', { samples: [4097, 4096, 4097] }],
    ['awaiting-consecutive-sample', { samples: [4097, null, 4097] }],
    ['user-not-idle', { idleSeconds: MIN_IDLE_SECONDS - 1 }],
    ['user-not-idle', { idleSeconds: NaN }],
    ['call-active', { callActive: true }],
    ['call-active', { callActive: null }],
    ['capture-active', { captureActive: true }],
    ['capture-active', { captureActive: null }],
    ['update-busy', { updateBusy: true }],
    ['update-busy', { updateBusy: null }],
    ['uptime-too-short', { uptimeSeconds: MIN_UPTIME_SECONDS - 1 }],
    ['uptime-too-short', { uptimeSeconds: undefined }],
    ['restart-cooldown', { lastRestartAt: allowed.now - RESTART_COOLDOWN_MS + 1 }],
    ['restart-cooldown', { lastRestartAt: allowed.now + 1 }],
    ['restart-cooldown', { lastRestartAt: 'invalid' }]
  ];

  for (const [reason, overrides] of blocked) {
    it(`blocks for ${reason} with ${Object.keys(overrides).join(', ')} (${String(Object.values(overrides)[0])})`, () => {
      assert.deepEqual(evaluateMemoryWatchdog({ ...allowed, ...overrides }), { action: 'none', reason });
    });
  }

  it('allows a first restart and allows another at the exact idle, uptime, and cooldown boundaries', () => {
    const expected = { action: 'restart', reason: 'sustained-high-memory' };
    assert.deepEqual(evaluateMemoryWatchdog(allowed), expected);
    assert.deepEqual(evaluateMemoryWatchdog({
      ...allowed,
      samples: [100, 4097, 4097],
      lastRestartAt: allowed.now - RESTART_COOLDOWN_MS
    }), expected);
  });
});

function createHarness(t, { failToPersist = false, failToRelaunch = false, visible = true, threshold = '10' } = {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-room-memory-watchdog-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const intent = { fs, path, userDataPath, now: allowed.now };
  const calls = [];
  const decisions = [];
  const jobs = new Map();
  let nextId = 0;
  const timers = {
    setInterval(run, delay) {
      assert.equal(delay, DEFAULT_INTERVAL_MS);
      jobs.set(nextId, run);
      return nextId++;
    },
    clearInterval(id) { jobs.delete(id); }
  };
  let getMetrics = () => [
    { type: 'Browser', memory: { workingSetSize: 10240 } },
    { type: 'Tab', memory: { workingSetSize: 1 } }
  ];
  const relaunchOptions = { args: ['--test'] };
  const app = {
    getAppMetrics: () => getMetrics(),
    getPath: () => userDataPath,
    relaunch(options) {
      if (failToRelaunch) throw new Error('Relaunch failed');
      assert.deepEqual(options, relaunchOptions);
      assert.equal(store.read().memoryWatchdogLastRestartAt, allowed.now);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userDataPath, RELAUNCH_INTENT_FILE), 'utf8')), {
        createdAt: allowed.now, startHidden: !visible
      });
      calls.push('relaunch');
    },
    quit() { calls.push('quit'); }
  };
  const store = createDesktopSettingsStore({ app, fs, path });
  store.patch({ locale: 'ru' });
  const getActivity = () => ({ callActive: false, captureActive: false, updateBusy: false });

  function makeWatchdog() {
    return createMemoryWatchdog({
      app,
      env: { VOICE_ROOM_MEMORY_WATCHDOG_MB: threshold },
      fs,
      getActivity,
      getIdleSeconds: () => MIN_IDLE_SECONDS,
      isMainWindowVisible: () => visible,
      log: {
        info: (_message, decision) => decisions.push(decision),
        warn: () => {}
      },
      now: () => allowed.now,
      path,
      relaunchOptions,
      settingsStore: failToPersist ? { ...store, patch() { throw new Error('Disk full'); } } : store,
      timers,
      uptime: () => MIN_UPTIME_SECONDS
    });
  }

  return {
    calls, decisions, intent, jobs, makeWatchdog, store,
    replaceMetrics: (read) => { getMetrics = read; },
    tick: () => { for (const run of jobs.values()) run(); }
  };
}

describe('memory watchdog runtime', () => {
  for (const visible of [true, false]) {
    it(`uses the normal relaunch and quit path with the window ${visible ? 'visible' : 'hidden'}`, (t) => {
      const { calls, decisions, intent, jobs, makeWatchdog, store, tick } = createHarness(t, { visible });
      const watchdog = makeWatchdog();
      watchdog.start();
      watchdog.start();
      assert.equal(jobs.size, 1);
      tick();
      assert.deepEqual(calls, []);
      assert.equal(decisions.at(-1).memoryMb, 10 + 1 / 1024);
      assert.equal(decisions.at(-1).reason, 'awaiting-consecutive-sample');
      tick();
      assert.deepEqual(calls, ['relaunch', 'quit']);
      assert.equal(jobs.size, 0);
      assert.deepEqual(consumeRelaunchIntent(intent), { startHidden: !visible });
      assert.deepEqual(store.read(), { locale: 'ru', memoryWatchdogLastRestartAt: allowed.now });

      const restarted = makeWatchdog();
      restarted.start();
      tick();
      tick();
      assert.equal(decisions.at(-1).reason, 'restart-cooldown');
      assert.deepEqual(calls, ['relaunch', 'quit']);
      restarted.stop();
    });
  }

  it('breaks a streak on a failed reading and clears it on stop', (t) => {
    const { decisions, jobs, makeWatchdog, replaceMetrics, tick } = createHarness(t);
    const watchdog = makeWatchdog();
    watchdog.start();
    tick();
    replaceMetrics(() => { throw new Error('Probe failed'); });
    tick();
    assert.equal(decisions.at(-1).reason, 'memory-unavailable');
    replaceMetrics(() => [{ memory: { workingSetSize: 11264 } }]);
    tick();
    assert.equal(decisions.at(-1).reason, 'awaiting-consecutive-sample');
    watchdog.stop();
    assert.equal(jobs.size, 0);
    watchdog.start();
    tick();
    assert.equal(decisions.at(-1).reason, 'awaiting-consecutive-sample');
  });

  it('does not schedule a poll when disabled', (t) => {
    const { jobs, makeWatchdog } = createHarness(t, { threshold: '0' });
    makeWatchdog().start();
    assert.equal(jobs.size, 0);
  });

  for (const failure of ['failToPersist', 'failToRelaunch']) {
    it(`keeps the existing app running and removes the intent when restart preparation fails (${failure})`, (t) => {
      const { calls, intent, makeWatchdog, tick } = createHarness(t, { [failure]: true });
      makeWatchdog().start();
      tick();
      tick();
      assert.deepEqual(calls, []);
      assert.equal(consumeRelaunchIntent(intent), null);
    });
  }
});
