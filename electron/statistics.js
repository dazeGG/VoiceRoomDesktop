'use strict';

// Anonymous product statistics: an installation ID, a few lifecycle facts and a
// persistent send queue. The wire rules live in the VoiceRoom repo,
// docs/METRICS.md ("Desktop lifecycle and adoption"). Nothing here may block
// launch, sign-in, updates or calls: all work is local and all sending is
// detached. The setting is checked before collecting and before every send.

const STATE_FILE = 'desktop-statistics.json';
const SETTING_KEY = 'anonymousStatistics';
const LIFECYCLE_PATH = '/api/metrics/desktop/lifecycle';

// Mirrors DESKTOP_LIFECYCLE_MAX_DELAY_MS in the shared contract: the server
// rejects a fact reported more than seven days before receipt.
const MAX_FACT_AGE_MS = 7 * 24 * 60 * 60_000;
const MOSCOW_OFFSET_MS = 3 * 60 * 60_000;
const TICK_MS = 60_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const QUEUE_LIMIT = 200;
// Files an earlier version of the app already wrote to userData. A statistics
// state file missing next to one of them means an upgrade, not a first launch.
const WINDOW_STATE_FILE = 'window-state.json';
const SETTINGS_KEYS_OF_NEW_INSTALL = ['locale', 'anonymousStatistics'];

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PLATFORMS = ['win32', 'darwin', 'linux'];
const ARCHES = ['x64', 'arm64', 'ia32', 'arm'];
const DAILY_FLAGS = ['shellVisible', 'inCall', 'trustedUsage'];

const PENDING_ACTIVATION_CHANNEL = 'desktop-statistics:pending-activation';
const COMPLETE_ACTIVATION_CHANNEL = 'desktop-statistics:complete-activation';

/** The Moscow calendar date (UTC+3, no daylight saving) of a timestamp. */
function moscowDate(ms) {
  return new Date(ms + MOSCOW_OFFSET_MS).toISOString().slice(0, 10);
}

function emptyState() {
  return {
    activationAcknowledged: false,
    activationEligible: true,
    daily: null,
    finalizedDate: '',
    installationId: null,
    lastVersion: '',
    queue: []
  };
}

function sanitizeDaily(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.date !== 'string' || !Number.isFinite(Date.parse(value.observedAt))) return null;
  const daily = {
    date: value.date,
    observedAt: value.observedAt,
    signalAt: value.signalAt == null ? null : value.signalAt
  };
  if (daily.signalAt !== null && !Number.isFinite(Date.parse(daily.signalAt))) return null;
  for (const flag of DAILY_FLAGS) daily[flag] = value[flag] === true;
  return daily;
}

function sanitizeQueue(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => entry && typeof entry === 'object'
    && UUID_V4.test(entry.payload?.factId ?? '')
    && Number.isFinite(Date.parse(entry.payload?.at)));
}

function createDesktopStatistics({
  fs,
  path,
  getUserDataPath,
  settingsStore,
  fetch,
  origin = '',
  version,
  platform = process.platform,
  arch = process.arch,
  randomUUID,
  now = Date.now,
  sample = () => ({}),
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  tickMs = TICK_MS,
  log = console
}) {
  const endpoint = origin && origin !== 'null' ? `${origin}${LIFECYCLE_PATH}` : '';
  let state = null;
  let tickTimer = null;
  let retryTimer = null;
  let attempt = 0;
  let flushing = null;
  let disposed = false;
  let enabled = null;
  // A state file that exists but cannot be read: collect nothing, write nothing.
  let storageLocked = false;
  let priorInstall = false;

  function statePath() {
    return path.join(getUserDataPath(), STATE_FILE);
  }

  function isEnabled() {
    if (storageLocked) return false;
    if (enabled === null) {
      try {
        enabled = settingsStore.read()[SETTING_KEY] !== false;
      } catch {
        enabled = true;
      }
    }
    return enabled;
  }

  function detectPriorInstall() {
    try {
      if (fs.existsSync(path.join(getUserDataPath(), WINDOW_STATE_FILE))) return true;
      return Object.keys(settingsStore.read()).some((key) => !SETTINGS_KEYS_OF_NEW_INSTALL.includes(key));
    } catch {
      return false;
    }
  }

  function load() {
    if (state) return state;
    let stored = null;
    state = emptyState();
    try {
      stored = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    } catch (error) {
      stored = null;
      if (error?.code === 'ENOENT') priorInstall = detectPriorInstall();
      // Only a missing, empty or unparsable file is reset storage; any other
      // read error (a locked file, no access) may be transient.
      else if (error?.name !== 'SyntaxError') storageLocked = true;
    }
    // Anything unreadable counts as reset storage: a new installation follows.
    if (stored && typeof stored === 'object' && UUID_V4.test(stored.installationId ?? '')) {
      state.installationId = stored.installationId;
      state.lastVersion = typeof stored.lastVersion === 'string' ? stored.lastVersion : '';
      state.activationAcknowledged = stored.activationAcknowledged === true;
      state.activationEligible = stored.activationEligible !== false;
      state.finalizedDate = typeof stored.finalizedDate === 'string' ? stored.finalizedDate : '';
      state.queue = sanitizeQueue(stored.queue);
      state.daily = sanitizeDaily(stored.daily);
    }
    return state;
  }

  function save() {
    if (!state?.installationId || storageLocked) return;
    try {
      const target = statePath();
      const tempPath = `${target}.tmp`;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const fd = fs.openSync(tempPath, 'w');
      try {
        fs.writeFileSync(fd, JSON.stringify(state));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tempPath, target);
    } catch (error) {
      log.warn?.('Failed to write desktop statistics:', error);
    }
  }

  function cancelRetry() {
    if (retryTimer) timers.clearTimeout(retryTimer);
    retryTimer = null;
    attempt = 0;
  }

  /** Drops everything pending; the installation ID and the activation mark stay. */
  function dropPending() {
    cancelRetry();
    if (!state || (state.queue.length === 0 && !state.daily)) return;
    state.queue = [];
    state.daily = null;
    save();
  }

  function enqueue(kind, at, extra = {}) {
    if (!VERSION.test(version) || version.length > 64) return;
    const payload = {
      installationId: state.installationId,
      factId: randomUUID(),
      kind,
      at: new Date(at).toISOString(),
      version,
      platform: PLATFORMS.includes(platform) ? platform : 'unknown',
      arch: ARCHES.includes(arch) ? arch : 'unknown',
      ...extra
    };
    state.queue.push({ payload });
    if (state.queue.length > QUEUE_LIMIT) state.queue.splice(0, state.queue.length - QUEUE_LIMIT);
  }

  function finishDaily() {
    const { daily } = state;
    if (!daily) return;
    const signalled = DAILY_FLAGS.some((flag) => daily[flag]);
    enqueue('daily_use', Date.parse(signalled && daily.signalAt ? daily.signalAt : daily.observedAt), {
      shellVisible: daily.shellVisible,
      inCall: daily.inCall,
      trustedUsage: daily.trustedUsage
    });
    state.daily = null;
  }

  /** Rolls the daily summary over by Moscow date. False when statistics are off. */
  function prepareDaily() {
    if (!state?.installationId) return false;
    if (!isEnabled()) {
      dropPending();
      return false;
    }
    const at = now();
    const today = moscowDate(at);
    let changed = false;
    if (state.daily && state.daily.date !== today) {
      finishDaily();
      changed = true;
    }
    // The date was already reported at quit: no second summary for it.
    if (!state.daily && state.finalizedDate !== today) {
      const flags = Object.fromEntries(DAILY_FLAGS.map((flag) => [flag, false]));
      state.daily = { date: today, observedAt: new Date(at).toISOString(), signalAt: null, ...flags };
      changed = true;
    }
    if (changed) save();
    return true;
  }

  function observe(signals = {}) {
    if (!state?.installationId || disposed) return;
    const current = state.daily;
    const wanted = DAILY_FLAGS.filter((flag) => signals[flag] === true);
    // Hot path (every key press): nothing to record once the day's flags are set.
    if (current && current.date === moscowDate(now()) && wanted.every((flag) => current[flag])) return;
    if (!prepareDaily()) return;
    const daily = state.daily;
    if (!daily) return;
    let changed = false;
    for (const flag of wanted) {
      if (daily[flag]) continue;
      daily[flag] = true;
      if (!daily.signalAt) daily.signalAt = new Date(now()).toISOString();
      changed = true;
    }
    if (changed) save();
    scheduleFlush();
  }

  function retryDelay(response) {
    const backoff = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt);
    const retryAfter = Number(response?.headers?.get?.('retry-after')) * 1000;
    return Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(RETRY_MAX_MS, Math.max(backoff, retryAfter)) : backoff;
  }

  function scheduleRetry(response) {
    const delay = retryDelay(response);
    attempt += 1;
    if (disposed) return;
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      flush().catch((error) => log.warn?.('Desktop statistics send failed:', error));
    }, delay);
    retryTimer.unref?.();
  }

  async function post(payload) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      // Only the status matters; release the body.
      Promise.resolve(response?.body?.cancel?.()).catch(() => {});
      return response ?? null;
    } catch {
      return null;
    }
  }

  /** Sends the queue head first-in first-out; one request at a time. */
  function flush() {
    if (flushing) return flushing;
    if (!state?.installationId || !endpoint || disposed) return Promise.resolve();
    flushing = drain().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  async function drain() {
    for (;;) {
      if (!isEnabled()) {
        dropPending();
        return;
      }
      const head = state.queue[0];
      if (!head) {
        attempt = 0;
        return;
      }
      if (now() - Date.parse(head.payload.at) >= MAX_FACT_AGE_MS) {
        state.queue.shift();
        save();
        continue;
      }
      const response = await post(head.payload);
      // Turned off while the request was in flight: nothing more is kept.
      if (!isEnabled()) {
        dropPending();
        return;
      }
      // Transport errors, 429 and server errors retry later with the same payload.
      if (!response || response.status === 429 || response.status >= 500) {
        scheduleRetry(response);
        return;
      }
      // 200 is done; any other status rejects the fact for good.
      if (state.queue[0] === head) state.queue.shift();
      attempt = 0;
      save();
    }
  }

  function scheduleFlush() {
    if (retryTimer || flushing || !state?.queue.length) return;
    flush().catch((error) => log.warn?.('Desktop statistics send failed:', error));
  }

  function tick() {
    if (disposed || !state?.installationId) return;
    if (!prepareDaily()) return;
    let signals = {};
    try {
      signals = sample() || {};
    } catch {
      signals = {};
    }
    observe(signals);
    scheduleFlush();
  }

  /** Records this process start. Safe to call once per primary-process start. */
  function start() {
    try {
      load();
      if (!isEnabled()) {
        // Keep the known version current without reporting: a later re-enable
        // must not reconstruct an update that happened while sharing was off.
        if (state.installationId && state.lastVersion !== version) {
          state.lastVersion = version;
          save();
        }
        return;
      }
      const at = now();
      if (!state.installationId) {
        state.installationId = randomUUID();
        state.lastVersion = '';
        state.activationAcknowledged = false;
        // An upgrade is not a first launch and cannot pair a first sign-in.
        state.activationEligible = !priorInstall;
        if (!priorInstall) enqueue('first_launch', at);
      }
      if (state.lastVersion && state.lastVersion !== version) enqueue('version_update', at);
      enqueue('launch', at);
      state.lastVersion = version;
      prepareDaily();
      save();
      observe(sample() || {});
      tickTimer = timers.setInterval(tick, tickMs);
      tickTimer.unref?.();
      scheduleFlush();
    } catch (error) {
      log.warn?.('Desktop statistics start failed:', error);
    }
  }

  function setEnabled(value) {
    const next = value === true;
    try {
      settingsStore.patch({ [SETTING_KEY]: next });
    } catch (error) {
      log.warn?.('Failed to save the statistics setting:', error);
      return isEnabled();
    }
    enabled = next;
    if (!next) {
      load();
      dropPending();
      return false;
    }
    // Turning sharing on starts collecting from now; nothing is reconstructed.
    if (state?.installationId && !tickTimer) {
      prepareDaily();
      tickTimer = timers.setInterval(tick, tickMs);
      tickTimer.unref?.();
    }
    return true;
  }

  function pendingActivation() {
    if (!isEnabled()) return null;
    load();
    if (storageLocked || !state.installationId || !state.activationEligible || state.activationAcknowledged) return null;
    // The server answers 503 until first_launch arrived: do not wait out a backoff.
    if (state.queue.some((entry) => entry.payload.kind === 'first_launch')) {
      if (retryTimer) timers.clearTimeout(retryTimer);
      retryTimer = null;
      attempt = 0;
      scheduleFlush();
    }
    return state.installationId;
  }

  /** At quit: report the current date if it saw use, then try one send without waiting. */
  function finalize() {
    try {
      if (!state?.installationId || !isEnabled() || !state.daily) return;
      const { daily } = state;
      if (daily.date !== moscowDate(now()) || !DAILY_FLAGS.some((flag) => daily[flag])) return;
      finishDaily();
      state.finalizedDate = daily.date;
      save();
      scheduleFlush();
    } catch (error) {
      log.warn?.('Desktop statistics finalize failed:', error);
    }
  }

  function completeActivation(installationId) {
    load();
    if (!state.installationId || installationId !== state.installationId) return false;
    if (!state.activationAcknowledged) {
      state.activationAcknowledged = true;
      save();
    }
    return true;
  }

  function configureIpc({ ipcMain, isTrustedFrame }) {
    ipcMain.handle(PENDING_ACTIVATION_CHANNEL, (event) => {
      if (!isTrustedFrame(event.senderFrame)) {
        throw new Error('Desktop statistics are only available for the configured VoiceRoom URL.');
      }
      return pendingActivation();
    });
    ipcMain.handle(COMPLETE_ACTIVATION_CHANNEL, (event, installationId) => {
      if (!isTrustedFrame(event.senderFrame)) {
        throw new Error('Desktop statistics are only available for the configured VoiceRoom URL.');
      }
      completeActivation(typeof installationId === 'string' ? installationId : '');
    });
  }

  function dispose() {
    disposed = true;
    if (tickTimer) timers.clearInterval(tickTimer);
    if (retryTimer) timers.clearTimeout(retryTimer);
    tickTimer = null;
    retryTimer = null;
  }

  return {
    completeActivation,
    configureIpc,
    dispose,
    finalize,
    flush,
    isEnabled,
    observe,
    pendingActivation,
    setEnabled,
    start,
    tick
  };
}

module.exports = {
  COMPLETE_ACTIVATION_CHANNEL,
  MAX_FACT_AGE_MS,
  PENDING_ACTIVATION_CHANNEL,
  SETTING_KEY,
  STATE_FILE,
  createDesktopStatistics,
  moscowDate
};
