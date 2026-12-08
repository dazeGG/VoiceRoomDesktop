'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { median } = require('./native-voice-performance');

function rates({ start, end }) {
  const ms = end.elapsedMs - start.elapsedMs;
  assert.ok(ms > 0);
  const delta = (a, b) => {
    assert.ok(Number.isFinite(a) && Number.isFinite(b) && b >= a, 'Missing or reset SFU counter');
    return b - a;
  };
  return {
    serverCpuOneCorePercent: delta(start.cpuMs, end.cpuMs) * 100 / ms,
    serverEndRssMiB: end.rssBytes / 1024 ** 2,
    incomingMediaKbitS: delta(start.bytes.incoming, end.bytes.incoming) * 8 / ms,
    outgoingMediaKbitS: delta(start.bytes.outgoing, end.bytes.outgoing) * 8 / ms,
    incomingPacketsPerSecond: delta(start.packets.incoming, end.packets.incoming) * 1000 / ms,
    outgoingPacketsPerSecond: delta(start.packets.outgoing, end.packets.outgoing) * 1000 / ms
  };
}

function mixedDelays(start, end) {
  const video = source => {
    const before = start.tracks[source];
    const after = end.tracks[source];
    const count = after?.captureDelayFrames - before?.captureDelayFrames;
    return count > 0 ? (after.captureDelayMs - before.captureDelayMs) / count : null;
  };
  const audio = source => {
    const before = start.tracks[source];
    const after = end.tracks[source];
    const samples = after?.samples - before?.samples;
    return samples > 0 && Number.isFinite(before.jitterBufferDelay) && Number.isFinite(after.jitterBufferDelay)
      ? (after.jitterBufferDelay - before.jitterBufferDelay) * 1000 / samples : null;
  };
  return { cameraMs: video('camera'), screenMs: video('screen_share'), screenAudioJitterBufferMs: audio('screen_share_audio') };
}

function mixedFrameRates(start, end) {
  const seconds = (end.sampleTimeMs - start.sampleTimeMs) / 1000;
  const frames = source => seconds > 0 ? (end.tracks[source].presentedFrames - start.tracks[source].presentedFrames) / seconds : null;
  return { cameraFps: frames('camera'), screenFps: frames('screen_share') };
}

function summarizeReceive(dir, extraMetrics = () => ({})) {
  const { runs } = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8'));
  assert.ok(runs.length && runs.length % 4 === 0, 'Expected complete ABBA blocks');
  const observations = runs.map((run, i) => {
    const position = i % 4;
    const expected = 'block-' + (Math.floor(i / 4) + 1) + '-' + (position + 1) + '-' + 'abba'[position];
    assert.equal(run.label, expected, 'Trials must follow complete ABBA blocks');
    const media = JSON.parse(fs.readFileSync(path.join(dir, run.label + '.ready.media.json'), 'utf8'));
    assert.ok(media.samples > 0);
    const lastRow = fs.readFileSync(path.join(dir, run.label + '.jsonl'), 'utf8').trimEnd().split('\n').at(-1);
    assert.equal(JSON.parse(lastRow).activeProcesses, 0, 'Client tree did not fully exit');
    const mixed = run.server.end.mixed;
    let delays;
    if (mixed) {
      const receiver = mixedDelays(run.server.start.mixed.remote, mixed.remote);
      const client = mixedDelays(media.start, media.end);
      const receiverFrames = mixedFrameRates(run.server.start.mixed.remote, mixed.remote);
      const clientFrames = mixedFrameRates(media.start, media.end);
      delays = {
        receiverScreenAvOffsetMs: mixed.screenAvOffsetMs, clientScreenAvOffsetMs: media.screenAvOffsetMs,
        receiverCameraCaptureToCompositionMs: receiver.cameraMs, clientCameraCaptureToCompositionMs: client.cameraMs,
        receiverScreenCaptureToCompositionMs: receiver.screenMs, clientScreenCaptureToCompositionMs: client.screenMs,
        receiverScreenAudioJitterBufferMs: receiver.screenAudioJitterBufferMs,
        clientScreenAudioJitterBufferMs: client.screenAudioJitterBufferMs,
        receiverCameraFps: receiverFrames.cameraFps, receiverScreenFps: receiverFrames.screenFps,
        clientCameraFps: clientFrames.cameraFps, clientScreenFps: clientFrames.screenFps
      };
    }
    return {
      clientCpuOneCorePercent: run.cpuOneCorePercent.median, clientCpuP95OneCorePercent: run.cpuOneCorePercent.p95,
      clientPrivateMiB: run.privateBytes.median / 1024 ** 2, clientPrivateP95MiB: run.privateBytes.p95 / 1024 ** 2,
      ...rates(run.server), ...delays, ...extraMetrics(run, media)
    };
  });
  const metrics = {};
  const unavailable = {};
  for (const key of Object.keys(observations[0])) {
    const reported = observations.filter(row => Number.isFinite(row[key])).length;
    if (reported < observations.length) {
      unavailable[key] = { reported, trials: observations.length };
      continue;
    }
    const pairs = [];
    for (let i = 0; i < observations.length; i += 4) {
      const [a1, b1, b2, a2] = observations.slice(i, i + 4).map(row => row[key]);
      const a = (a1 + a2) / 2;
      const b = (b1 + b2) / 2;
      pairs.push({ a, b, delta: b - a, relativePercent: a > 0 ? 100 * (b - a) / a : null });
    }
    const deltas = pairs.map(pair => pair.delta);
    const relative = pairs.map(pair => pair.relativePercent).filter(value => value !== null);
    metrics[key] = {
      medianBlockA: median(pairs.map(pair => pair.a)), medianBlockB: median(pairs.map(pair => pair.b)),
      medianPairedDelta: median(deltas), minPairedDelta: Math.min(...deltas), maxPairedDelta: Math.max(...deltas),
      medianPairedRelativePercent: relative.length === pairs.length ? median(relative) : null
    };
  }
  return { trials: runs.length, blocks: runs.length / 4,
    missingMemorySamples: runs.reduce((n, run) => n + run.missingMemorySamples, 0), metrics,
    ...(Object.keys(unavailable).length > 0 && { unavailable }) };
}

if (require.main === module) console.log(JSON.stringify(summarizeReceive(process.argv[2]), null, 2));
module.exports = { rates, mixedDelays, mixedFrameRates, summarizeReceive };
