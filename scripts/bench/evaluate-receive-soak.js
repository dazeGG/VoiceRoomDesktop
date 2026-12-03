'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { median } = require('./native-voice-performance');

const HOUR = 60 * 60 * 1000;

function evaluate({ run, rows, media, sampleMs }) {
  const start = run.measurementStartMs;
  assert.ok(Number.isFinite(start) && run.measuredMs > 0);
  const durationEligible = run.measuredMs >= 8 * HOUR;
  function hour(offset) {
    const readings = rows.filter(row => row.elapsedMs >= start + offset && row.elapsedMs < start + offset + HOUR);
    const memory = readings.map(row => row.privateBytes).filter(value => Number.isFinite(value) && value > 0);
    // Missing samples can hide growth during churn. Only full windows with
    // finite private memory and coverage to both boundaries qualify.
    const complete = readings.length > 1 && readings.length === memory.length
      && readings[0].elapsedMs <= start + offset + sampleMs * 2
      && readings.at(-1).elapsedMs >= start + offset + HOUR - sampleMs * 2
      && !readings.some((row, i) => i > 0 && row.elapsedMs - readings[i - 1].elapsedMs > sampleMs * 2);
    return { samples: readings.length, missing: readings.length - memory.length,
      medianPrivateBytes: memory.length ? median(memory) : null, complete };
  }
  const secondHour = hour(HOUR);
  const finalHour = hour(Math.max(0, run.measuredMs - HOUR));
  const comparable = durationEligible && secondHour.complete && finalHour.complete;
  const privateGrowth = comparable ? finalHour.medianPrivateBytes / secondHour.medianPrivateBytes - 1 : null;
  const last = rows.at(-1);
  const cleanExit = last?.activeProcesses === 0;
  const receiveHealthy = Number.isFinite(media.maxProgressGapMs) && media.maxProgressGapMs <= 3500
    && media.receivedSamples > 0 && media.unexpectedCapture === false;
  return { scope: 'steady synthetic receive', elapsedMs: run.measuredMs, durationEligible, secondHour, finalHour,
    privateGrowth, cleanExit, receiveHealthy, maxProgressGapMs: media.maxProgressGapMs ?? null,
    passed: comparable && privateGrowth <= 0.1 && cleanExit && receiveHealthy };
}

function report(dir) {
  const runInfo = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  assert.equal(runInfo.runs.length, 1, 'Expected a single-arm soak');
  const [run] = runInfo.runs;
  const rows = fs.readFileSync(path.join(dir, run.label + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const media = JSON.parse(fs.readFileSync(path.join(dir, run.label + '.ready.media.json'), 'utf8'));
  return evaluate({ run, rows, media, sampleMs: runInfo.sampleMs });
}

if (require.main === module) console.log(JSON.stringify(report(process.argv[2]), null, 2));
module.exports = { evaluate, report };
