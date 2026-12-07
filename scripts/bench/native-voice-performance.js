'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { requireMsvcEnv } = require('../msvc-env');

function buildSampler(dir) {
  const exe = path.join(dir, 'process-tree.exe');
  const build = spawnSync('cl.exe', ['/nologo', '/std:c++17', '/EHsc', '/W4', '/WX', '/O2',
    path.join(__dirname, 'windows-process-tree.cpp'), '/Fe:' + exe, '/link', 'Psapi.lib'], {
    cwd: dir, env: requireMsvcEnv('process-tree benchmark'), encoding: 'utf8', windowsHide: true
  });
  if (build.error) throw build.error;
  if (build.status !== 0) throw new Error(build.stdout + build.stderr);
  return exe;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: median(sorted), p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

function summarize(samples, sampleMs, durationMs) {
  assert.ok(samples.length >= 2, 'The fixture ended before the measurement window.');
  const cpu = [];
  const memory = [];
  for (let i = 0; i < samples.length; ++i) {
    const sample = samples[i];
    assert.ok(sample.activeProcesses >= 1, 'The fixture ended during the measurement.');
    if (Number.isFinite(sample.privateBytes) && sample.privateBytes > 0) memory.push(sample.privateBytes);
    if (i === 0) continue;
    const previous = samples[i - 1];
    const elapsed = sample.elapsedMs - previous.elapsedMs;
    assert.ok(elapsed > 0 && elapsed <= sampleMs * 2, 'Sampling gap. Repeat the trial.');
    assert.ok(sample.cpuMs >= previous.cpuMs, 'Process-tree CPU regressed.');
    cpu.push((sample.cpuMs - previous.cpuMs) * 100 / elapsed);
  }
  const measuredMs = samples.at(-1).elapsedMs - samples[0].elapsedMs;
  assert.ok(measuredMs >= durationMs, 'The fixture ended before the measurement window.');
  assert.ok(memory.length >= 2, 'Insufficient complete process-tree memory samples.');
  return { measuredMs, samples: samples.length, missingMemorySamples: samples.length - memory.length,
    cpuOneCorePercent: distribution(cpu), privateBytes: distribution(memory),
    peakPrivateBytes: memory.reduce((max, value) => Math.max(max, value)) };
}

async function trial(exe, variant, config, dir, label, observeServer) {
  const ready = path.join(dir, label + '.ready');
  const output = fs.openSync(path.join(dir, label + '.jsonl'), 'wx');
  const fixtureTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-trial-'));
  const samples = [];
  let proc;
  let close;
  let timer;
  let timedOut = false;
  let startAt;
  let readyAt;
  let finished = false;
  const server = {};
  const began = Date.now();
  let failure;
  try {
    proc = spawn(exe, [String(config.sampleMs), String(process.pid), variant.exe, ...(variant.args ?? [])], {
      cwd: variant.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, ...variant.env, VOICEROOM_TRIAL_READY: ready, VOICEROOM_TRIAL_TEMP: fixtureTemp }
    });
    close = once(proc, 'close');
    // Keep an error listener attached while the readline iterator drains.
    close.catch(() => {});
    timer = setTimeout(() => { timedOut = true; proc.kill(); },
      config.readyTimeoutMs + config.warmupMs + config.durationMs + config.sampleMs * 8 + 5000);
    for await (const line of createInterface({ input: proc.stdout, crlfDelay: Infinity })) {
      const sample = JSON.parse(line);
      fs.writeSync(output, line + '\n');
      if (readyAt === undefined) {
        if (sample.elapsedMs > config.readyTimeoutMs) throw new Error('Fixture readiness timed out.');
        if (!fs.existsSync(ready)) continue;
        readyAt = sample.elapsedMs;
      }
      if (sample.elapsedMs < readyAt + config.warmupMs || finished) continue;
      if (startAt === undefined) {
        startAt = sample.elapsedMs;
        fs.writeFileSync(ready + '.start', '', { flag: 'wx' });
        if (observeServer) server.start = await observeServer('start', label);
      }
      samples.push(sample);
      if (sample.elapsedMs - startAt >= config.durationMs) {
        // The driver owns the measured tree. Let its normal leave/cleanup path
        // finish and report a non-zero exit if call-level assertions failed.
        if (observeServer) server.end = await observeServer('end', label);
        fs.writeFileSync(ready + '.done', '', { flag: 'wx' });
        finished = true;
      }
    }
    const [code] = await close;
    assert.ok(!timedOut && code === 0, 'Fixture timed out or failed.');
    return { label, startUtc: new Date(began).toISOString(), readyMs: readyAt, measurementStartMs: startAt,
      ...summarize(samples, config.sampleMs, config.durationMs), ...(observeServer && { server }) };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    clearTimeout(timer);
    if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill();
    if (close) await close.catch(() => {});
    fs.closeSync(output);
    try {
      await fs.promises.rm(fixtureTemp, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
    } catch (error) {
      if (!failure) throw error;
      console.error('Trial cleanup also failed:', error.message);
    }
    fs.rmSync(ready, { force: true });
    fs.rmSync(ready + '.start', { force: true });
    fs.rmSync(ready + '.done', { force: true });
  }
}

function pairedResults(runs) {
  const summary = {};
  for (const metric of ['cpuOneCorePercent', 'privateBytes']) {
    const differences = [];
    for (let i = 0; i < runs.length; i += 4) {
      const [a1, b1, b2, a2] = runs.slice(i, i + 4).map(row => row[metric].median);
      const a = (a1 + a2) / 2;
      const b = (b1 + b2) / 2;
      differences.push({ a, b, delta: b - a, relativePercent: a > 0 ? 100 * (b - a) / a : null });
    }
    summary[metric] = { blocks: differences, medianDelta: median(differences.map(pair => pair.delta)) };
  }
  return summary;
}

async function run(config, outputPath, observeServer) {
  assert.equal(process.platform, 'win32', 'The process-tree benchmark requires Windows.');
  for (const [key, min, max] of [
    ['blocks', 1, 100], ['sampleMs', 25, 60000], ['readyTimeoutMs', 100, 3600000],
    ['warmupMs', 0, 86400000], ['durationMs', 100, 86400000]
  ]) assert.ok(Number.isInteger(config[key]) && config[key] >= min && config[key] <= max, 'Invalid ' + key);
  assert.ok(config.durationMs >= config.sampleMs * 2);
  for (const key of ['a', 'b']) assert.ok(path.isAbsolute(config[key].exe), 'Fixture executable must have an absolute path.');
  if (config.arm) assert.ok(['a', 'b'].includes(config.arm) && config.blocks === 1, 'Expected one single-arm run.');
  const dir = path.resolve(outputPath);
  fs.mkdirSync(dir);
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-job-'));
  try {
    const exe = buildSampler(buildDir);
    const runs = [];
    for (let i = 0; i < config.blocks; ++i) {
      for (const [n, arm] of (config.arm ? [config.arm] : ['a', 'b', 'b', 'a']).entries()) {
        const label = `block-${i + 1}-${n + 1}-${arm}`;
        runs.push(await trial(exe, config[arm], config, dir, label, observeServer));
      }
    }
    const result = { platform: process.platform, osRelease: os.release(), arch: process.arch,
      logicalCpus: os.cpus().length, sampleMs: config.sampleMs, warmupMs: config.warmupMs,
      durationMs: config.durationMs, runs, ...(config.arm ? { arm: config.arm } : { paired: pairedResults(runs) }) };
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  } finally {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
}

async function main() {
  const [configPath, outputPath] = process.argv.slice(2);
  assert.ok(configPath && outputPath, 'Usage: node scripts/bench/native-voice-performance.js config.json new-output-directory');
  await run(JSON.parse(fs.readFileSync(configPath, 'utf8')), outputPath);
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { buildSampler, trial, summarize, pairedResults, run, median };
