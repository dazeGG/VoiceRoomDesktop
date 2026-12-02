'use strict';

const DEFAULT_THRESHOLD_MB = 4096;
const DEFAULT_INTERVAL_MS = 5 * 60_000;
const REQUIRED_SAMPLES = 2;
const MIN_IDLE_SECONDS = 30 * 60;
const MIN_UPTIME_SECONDS = 60 * 60;
const RESTART_COOLDOWN_MS = 24 * 60 * 60_000;

function resolveMemoryWatchdogThreshold(value) {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_THRESHOLD_MB;
}

function evaluateMemoryWatchdog({
  samples,
  idleSeconds,
  callActive,
  captureActive,
  updateBusy,
  uptimeSeconds,
  lastRestartAt,
  now,
  config
}) {
  const none = (reason) => ({ action: 'none', reason });
  if (config.thresholdMb === 0) return none('disabled');

  const recent = samples.slice(-REQUIRED_SAMPLES);
  const latest = recent.at(-1);
  if (!Number.isFinite(latest) || latest < 0) return none('memory-unavailable');
  if (latest <= config.thresholdMb) return none('below-threshold');
  if (recent.length < REQUIRED_SAMPLES
    || recent.some((sample) => !Number.isFinite(sample) || sample <= config.thresholdMb)) {
    return none('awaiting-consecutive-sample');
  }
  if (!Number.isFinite(idleSeconds) || idleSeconds < MIN_IDLE_SECONDS) return none('user-not-idle');
  if (callActive !== false) return none('call-active');
  if (captureActive !== false) return none('capture-active');
  if (updateBusy !== false) return none('update-busy');
  if (!Number.isFinite(uptimeSeconds) || uptimeSeconds < MIN_UPTIME_SECONDS) return none('uptime-too-short');
  if (!Number.isFinite(now) || (lastRestartAt != null
    && (!Number.isFinite(lastRestartAt) || now - lastRestartAt < RESTART_COOLDOWN_MS))) {
    return none('restart-cooldown');
  }
  return { action: 'restart', reason: 'sustained-high-memory' };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_THRESHOLD_MB,
  MIN_IDLE_SECONDS,
  MIN_UPTIME_SECONDS,
  REQUIRED_SAMPLES,
  RESTART_COOLDOWN_MS,
  evaluateMemoryWatchdog,
  resolveMemoryWatchdogThreshold
};
