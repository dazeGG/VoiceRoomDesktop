'use strict';

const { consumeRelaunchIntent, writeRelaunchIntent } = require('./app/launch-mode');
const { summarizeAppMetrics } = require('./diagnostics');
const {
  DEFAULT_INTERVAL_MS,
  REQUIRED_SAMPLES,
  evaluateMemoryWatchdog,
  resolveMemoryWatchdogThreshold
} = require('./policies/memory-watchdog');

function createMemoryWatchdog({
  app,
  fs,
  path,
  settingsStore,
  isMainWindowVisible,
  getActivity,
  getIdleSeconds,
  relaunchOptions,
  env = process.env,
  now = Date.now,
  uptime = process.uptime,
  timers = { setInterval, clearInterval },
  intervalMs = DEFAULT_INTERVAL_MS,
  log = console
}) {
  const thresholdMb = resolveMemoryWatchdogThreshold(env.VOICE_ROOM_MEMORY_WATCHDOG_MB);
  const samples = [];
  let interval = null;

  function readMemoryMb() {
    const metrics = app.getAppMetrics();
    if (!Array.isArray(metrics) || metrics.length === 0 || metrics.some((metric) => {
      const kb = metric?.memory?.workingSetSize;
      return !Number.isFinite(kb) || kb < 0;
    })) return null;
    return summarizeAppMetrics(metrics, { roundMemory: false }).memoryMb;
  }

  function restart(restartAt) {
    const startHidden = !isMainWindowVisible();
    const intent = { fs, path, userDataPath: app.getPath('userData'), now: restartAt };
    if (!writeRelaunchIntent({ ...intent, startHidden })) {
      log.warn?.('Memory watchdog blocked: relaunch intent could not be saved.');
      return;
    }

    try {
      settingsStore.patch({ memoryWatchdogLastRestartAt: restartAt });
      app.relaunch(relaunchOptions);
    } catch (error) {
      consumeRelaunchIntent(intent);
      throw error;
    }

    stop();
    log.info?.('Memory watchdog restarting VoiceRoom:', { startHidden });
    app.quit();
  }

  function check() {
    let memoryMb = null;
    try {
      memoryMb = readMemoryMb();
    } catch (error) {
      log.warn?.('Memory watchdog could not collect process memory:', error);
    }
    samples.push(memoryMb);
    if (samples.length > REQUIRED_SAMPLES) samples.shift();

    try {
      const currentTime = now();
      const decision = evaluateMemoryWatchdog({
        samples,
        idleSeconds: getIdleSeconds(),
        ...getActivity(),
        uptimeSeconds: uptime(),
        lastRestartAt: settingsStore.read().memoryWatchdogLastRestartAt,
        now: currentTime,
        config: { thresholdMb }
      });
      // Every 5 minutes for days: log only checks that are over the threshold.
      if (decision.reason !== 'below-threshold') {
        log.info?.('Memory watchdog check:', { memoryMb, thresholdMb, ...decision });
      }
      if (decision.action === 'restart') restart(currentTime);
    } catch (error) {
      log.warn?.('Memory watchdog blocked by a failed probe or restart:', { memoryMb, error });
    }
  }

  function start() {
    if (interval !== null || thresholdMb === 0) return;
    interval = timers.setInterval(check, intervalMs);
    interval?.unref?.();
  }

  function stop() {
    if (interval === null) return;
    timers.clearInterval(interval);
    interval = null;
    samples.length = 0;
  }

  return { start, stop };
}

module.exports = { createMemoryWatchdog };
