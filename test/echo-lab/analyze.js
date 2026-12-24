'use strict';

// Turns measured runs into metrics beside their offline references.
// Usage: node test/echo-lab/analyze.js <stimulus-dir> <runs-dir> [apm_reference.exe]
const { execFileSync } = require('node:child_process');
const { existsSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { BLOCK, readPcm, toPcm } = require('./audio');
const { idealRecords, readEvents, replayRecords, timeline } = require('./records');
const { lag, measure, shift } = require('./metrics');

// Removes the processing delay, found on the stretches where only near speaks.
function aligned(out, near, length) {
  const by = lag(near.subarray(14 * 48000, 20 * 48000), out.subarray(14 * 48000, 21 * 48000), 0, 2400);
  return shift(out, by, length);
}

function offline(reference, dir, name, records, skip, flags, length) {
  const output = path.join(dir, name + '.pcm');
  const config = execFileSync(reference, [records, output, ...flags], { encoding: 'utf8', windowsHide: true }).trim();
  return { config, out: readPcm(output).subarray(skip, skip + length) };
}

// The observer's recording follows the helper through the network: find the
// offset by level envelope, then refine each second (the jitter buffer may
// stretch time).
function observed(file, out) {
  const signal = readPcm(file);
  const envelope = x => Float64Array.from({ length: Math.floor(x.length / BLOCK) }, (_, k) => {
    let total = 0;
    for (let i = 0; i < BLOCK; i++) total += x[k * BLOCK + i] ** 2;
    return Math.sqrt(total / BLOCK);
  });
  const coarse = lag(envelope(out), envelope(signal), -600, 1500) * BLOCK;
  const result = new Float64Array(out.length);
  let by = coarse;
  for (let at = 0; at < out.length; at += 48000) {
    const piece = out.subarray(at, at + 48000);
    const around = shift(signal, at + coarse - 9600, piece.length + 19200);
    if (piece.reduce((total, v) => total + v * v, 0) / piece.length > 1e-5) {
      by = coarse - 9600 + lag(piece, around, 0, 19200);
    }
    for (let i = 0; i < piece.length; i++) result[at + i] = signal[at + by + i] ?? 0;
  }
  return result;
}

// Metrics of one measured run beside its offline references; `reference` is
// the apm_reference executable.
function analyze(dir, stimulus, reference) {
  const speech = readPcm(path.join(stimulus, 'near.pcm'));
  const clean = readPcm(path.join(stimulus, 'near-clean.pcm'));
  const blocks = speech.length / BLOCK;
  const run = JSON.parse(readFileSync(path.join(dir, 'meta.json')));
  const events = readEvents(path.join(dir, 'events.bin'));
  const line = timeline(events, speech, blocks);
  const length = line.mic.length;
  const near = clean.subarray(0, length);
  const flags = run.variant === 'aec-only' ? ['1', '0', '0'] : run.variant === 'bypass' ? ['0', '1', '1'] : ['1', '1', '1'];

  const ideal = path.join(dir, 'ideal.records');
  const skip = idealRecords(ideal, run, events, speech, length / BLOCK);
  const base = offline(reference, dir, 'reference', ideal, skip, flags, length);
  const replay = path.join(dir, 'replay.records');
  const replayed = offline(reference, dir, 'replayed', replay, replayRecords(replay, events), flags, length);

  const config = readFileSync(path.join(dir, 'apm-config.txt'), 'utf8').trim();
  const signals = {
    native: aligned(line.out, near, length),
    observer: null,
    reference: aligned(base.out, near, length),
    replay: aligned(replayed.out, near, length)
  };
  signals.observer = observed(path.join(dir, 'observer.pcm'), signals.native);
  const metrics = {};
  for (const [name, out] of Object.entries(signals)) {
    metrics[name] = measure({ near, echo: line.echo, out, levelDb: run.level });
  }
  writeFileSync(path.join(dir, 'aligned-mic.pcm'), toPcm(line.mic));
  writeFileSync(path.join(dir, 'aligned-near.pcm'), toPcm(near));
  for (const [name, out] of Object.entries(signals)) writeFileSync(path.join(dir, 'aligned-' + name + '.pcm'), toPcm(out));
  const report = { ...run, underflows: line.underflows, pairings: line.offsets,
    configMatches: config === base.config, metrics };
  writeFileSync(path.join(dir, 'metrics.json'), JSON.stringify(report, null, 1));
  return report;
}

if (require.main === module) {
  const [stimulus, runs, reference = path.join(__dirname,
    '../../native/voice/target/x86_64-pc-windows-msvc/release/examples/apm_reference.exe')] = process.argv.slice(2);
  for (const name of readdirSync(runs)) {
    const dir = path.join(runs, name);
    if (!existsSync(path.join(dir, 'meta.json')) || existsSync(path.join(dir, 'metrics.json'))) continue;
    const report = analyze(dir, stimulus, reference);
    const brief = m => [m.nearGainDb, m.far.reductionDb, m.far.residualDbBelowNear, m.far.convergenceSeconds,
      m.nearOnly.lostShare, m.double.lostShare, m.double.levelDb].map(v => v === null ? '-' : v.toFixed(2)).join(' ');
    console.log(name, 'config', report.configMatches, 'underflows', report.underflows, 'pairings', report.pairings);
    for (const [signal, metrics] of Object.entries(report.metrics)) console.log('  ', signal.padEnd(9), brief(metrics));
  }
}

module.exports = { analyze };
