'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { buildSampler, trial, summarize, pairedResults } = require('../scripts/bench/native-voice-performance');
const { rates, mixedDelays, mixedFrameRates } = require('../scripts/bench/report-native-receive');
const { evaluate } = require('../scripts/bench/evaluate-receive-soak');
const { SOURCES, completeMedia, verifyProgress, compareDecodedProfiles, monitorMixedProgress,
  layerMetadata, screenAvOffset } = require('../scripts/bench/mixed-media-observer');

test('mixed performance verifies all four decoded sources and rejects unequal layer selection', () => {
  const audio = { samples: 48_000, energy: 2, bytes: 1000, codec: 'audio/opus' };
  const video = { frames: 30, presentedFrames: 29, bytes: 1000, codec: 'video/H264' };
  const snapshot = { connected: true, tracks: {
    microphone: { ...audio, sid: 'mic', name: 'microphone' },
    camera: { ...video, sid: 'cam', name: 'camera', width: 960, height: 540 },
    screen_share: { ...video, sid: 'scr', name: 'screen', width: 1280, height: 720, playoutTimestamp: 250 },
    screen_share_audio: { ...audio, sid: 'mix', name: 'screen-audio', playoutTimestamp: 275 }
  } };
  assert.ok(completeMedia(snapshot, SOURCES));
  assert.equal(screenAvOffset(snapshot), 25);
  const end = structuredClone(snapshot);
  for (const track of Object.values(end.tracks)) {
    track.bytes += 1000;
    if (track.width) { track.frames += 30; track.presentedFrames += 30; }
    else { track.samples += 48_000; track.energy += 2; }
  }
  assert.doesNotThrow(() => verifyProgress(snapshot, end, SOURCES));
  end.tracks.camera.width = 640;
  end.tracks.camera.height = 360;
  assert.ok(completeMedia(end, SOURCES));
  assert.throws(() => compareDecodedProfiles(snapshot, end, SOURCES), /Unequal decoded codec or dimensions for camera/);
  end.tracks.camera.width = 960;
  end.tracks.camera.height = 540;
  end.tracks.microphone.sid = 'different';
  assert.throws(() => verifyProgress(snapshot, end, SOURCES), /microphone changed sid/);
  end.tracks.screen_share_audio.playoutTimestamp = null;
  assert.equal(screenAvOffset(end), null);
  end.tracks.microphone.sid = snapshot.tracks.microphone.sid;
  end.tracks.camera.presentedFrames = snapshot.tracks.camera.presentedFrames;
  assert.throws(() => verifyProgress(snapshot, end, SOURCES), /camera did not advance compositor output/);
});

test('mixed performance verifies the SFU advertised layer inventory', () => {
  const cam = { name: 'camera', source: 1, mimeType: 'video/H264', width: 960, height: 540, codecs: [
    { mimeType: 'video/H264', layers: [{ quality: 2, width: 960, height: 540, bitrate: 900_000 },
      { quality: 0, width: 320, height: 180, bitrate: 150_000 }] }
  ] };
  const participant = { tracks: [cam] };
  assert.deepEqual(layerMetadata(participant, ['camera']).camera.codecs[0].layers,
    [[0, 320, 180, 150_000], [2, 960, 540, 900_000]]);
  cam.codecs[0].layers.pop();
  assert.throws(() => layerMetadata(participant, ['camera']), /did not advertise a multi-layer publication/);
  assert.throws(() => layerMetadata(participant, ['microphone']), /unexpected source/);
  const screenAudio = { name: 'screen-audio', source: 4, mimeType: 'audio/opus', audioFeatures: [0] };
  assert.equal(layerMetadata({ tracks: [screenAudio] }, ['screen_share_audio']).screen_share_audio.stereo, true);
  screenAudio.audioFeatures = [];
  assert.throws(() => layerMetadata({ tracks: [screenAudio] }, ['screen_share_audio']), /stereo screen audio/);
});

test('mixed progress rejects a single stalled source even when other media keep advancing', () => {
  const first = { connected: true, sampleTimeMs: 1000, tracks: {
    microphone: { sid: 'mic', name: 'microphone', codec: 'audio/opus', bytes: 1000, samples: 48000, energy: 1 },
    camera: { sid: 'cam', name: 'camera', codec: 'video/H264', width: 320, height: 180, bytes: 1000,
      frames: 22, presentedFrames: 22 }
  } };
  const monitor = monitorMixedProgress(first, ['microphone', 'camera']);
  const second = structuredClone(first);
  second.sampleTimeMs = 2700;
  second.tracks.microphone.samples += 48000;
  second.tracks.microphone.energy += 1;
  monitor.observe(second);
  assert.deepEqual(monitor.longestGaps(), { microphone: 1700, camera: 1700 });
  second.sampleTimeMs = 4501;
  second.tracks.microphone.samples += 48000;
  second.tracks.microphone.energy += 1;
  assert.throws(() => monitor.observe(second), /camera stopped progressing for 3501 ms/);
});

test('mixed delay estimates use elapsed counter progress and report unavailable metadata', () => {
  const begin = { tracks: { camera: { captureDelayFrames: 100, captureDelayMs: 1800 },
    screen_share_audio: { samples: 100_000, jitterBufferDelay: 4000 } } };
  const end = { tracks: { camera: { captureDelayFrames: 120, captureDelayMs: 2200 },
    screen_share_audio: { samples: 130_000, jitterBufferDelay: 4600 } } };
  assert.deepEqual(mixedDelays(begin, end), { cameraMs: 20, screenMs: null, screenAudioJitterBufferMs: 20 });
  assert.deepEqual(mixedFrameRates(
    { sampleTimeMs: 500, tracks: { camera: { presentedFrames: 800 }, screen_share: { presentedFrames: 1000 } } },
    { sampleTimeMs: 2500, tracks: { camera: { presentedFrames: 848 }, screen_share: { presentedFrames: 1060 } } }
  ), { cameraFps: 24, screenFps: 30 });
});

const sample = (elapsedMs, cpuMs, privateBytes = 100) => ({ elapsedMs, cpuMs, privateBytes, activeProcesses: 3 });

test('job CPU is relative to elapsed wall time and retains work of exited children', () => {
  const rows = [sample(25, 50), sample(125, 250, 200), sample(225, 300, 150)];
  const result = summarize(rows, 100, 200);
  assert.deepEqual(result.cpuOneCorePercent, { median: 125, p95: 200 });
  assert.deepEqual(result.privateBytes, { median: 150, p95: 200 });
  assert.equal(result.peakPrivateBytes, 200);
  const churn = summarize([rows[0], sample(125, 250, null), rows[2]], 100, 200);
  assert.equal(churn.missingMemorySamples, 1);
  assert.deepEqual(churn.privateBytes, { median: 125, p95: 150 });
  assert.throws(() => summarize(rows.slice(1), 100, 200), /measurement window/);
  assert.throws(() => summarize([sample(0, 0), sample(100, 1, null)], 100, 100), /memory/);
});

test('ABBA reports absolute differences and keeps a zero CPU baseline comparable', () => {
  const run = value => ({ cpuOneCorePercent: { median: value }, privateBytes: { median: value + 100 } });
  const paired = pairedResults([0, 4, 6, 0, 2, 4, 6, 2].map(run));
  assert.deepEqual(paired.cpuOneCorePercent.blocks[0], { a: 0, b: 5, delta: 5, relativePercent: null });
  assert.equal(paired.cpuOneCorePercent.medianDelta, 4);
});

test('SFU CPU, RSS, packet and byte rates use the observed server window', () => {
  const start = { elapsedMs: 200, cpuMs: 300, rssBytes: 123, bytes: { incoming: 250, outgoing: 80 },
    packets: { incoming: 10, outgoing: 10 } };
  const end = { elapsedMs: 2200, cpuMs: 500, rssBytes: 2097152, bytes: { incoming: 1250, outgoing: 2080 },
    packets: { incoming: 20, outgoing: 30 } };
  assert.deepEqual(rates({ start, end }), { serverCpuOneCorePercent: 10, serverEndRssMiB: 2,
    incomingMediaKbitS: 4, outgoingMediaKbitS: 8, incomingPacketsPerSecond: 5, outgoingPacketsPerSecond: 10 });
  assert.throws(() => rates({ start, end: { ...end, packets: { incoming: 9, outgoing: 10 } } }), /reset/);
});

test('soak compares full second and final hours and requires sustained media and complete teardown', () => {
  const sampleMs = 60000;
  const run = { measurementStartMs: 2000, measuredMs: 8 * 60 * sampleMs };
  const rows = Array.from({ length: 8 * 60 + 1 }, (_, i) =>
    ({ elapsedMs: 2000 + i * sampleMs, activeProcesses: 3, privateBytes: i < 7 * 60 ? 100 : 108 }));
  rows.push({ elapsedMs: rows.at(-1).elapsedMs + sampleMs, activeProcesses: 0, privateBytes: 0 });
  const media = { receivedSamples: 123, maxProgressGapMs: 1050, unexpectedCapture: false };
  const args = { run, rows, media, sampleMs };
  assert.equal(evaluate(args).passed, true);
  assert.equal(evaluate({ ...args, run: { ...run, measuredMs: 10000 } }).passed, false);
  assert.equal(evaluate({ ...args, media: { ...media, maxProgressGapMs: 4000 } }).passed, false);
  assert.equal(evaluate({ ...args, rows: rows.slice(0, -1) }).passed, false);
  rows[78].privateBytes = null;
  assert.equal(evaluate(args).passed, false);
});

test('Windows job samples a grandchild, including its private allocation and retired CPU', {
  skip: process.platform !== 'win32' || (!process.env.VOICE_ROOM_TEST_PERF_JOB && 'set VOICE_ROOM_TEST_PERF_JOB=1 with MSVC installed')
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-job-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = buildSampler(dir);
  const fixture = path.join(dir, 'fixture with spaces.js');
  fs.writeFileSync(fixture, `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const ready = process.env.VOICEROOM_TRIAL_READY;
if (process.argv[2] === 'allocate') {
  const bytes = Buffer.alloc(96 * 1024 * 1024, 77);
  const until = performance.now() + 180;
  while (performance.now() < until) Math.sqrt(Math.random());
  fs.writeFileSync(ready, '');
  const timer = setInterval(() => {
    if (fs.existsSync(ready + '.done')) {
      if (bytes[0] !== 77) process.exitCode = 1;
      clearInterval(timer);
    }
  }, 30);
} else {
  const child = spawn(process.execPath, [__filename, process.argv[2] === 'parent' ? 'allocate' : 'parent'], {stdio:'ignore'});
  child.on('exit', code => setTimeout(() => { process.exitCode = code; }, 250));
}
`);
  const result = await trial(exe, { exe: process.execPath, args: [fixture] },
    { sampleMs: 100, warmupMs: 100, durationMs: 400, readyTimeoutMs: 15000 }, dir, 'synthetic');
  assert.ok(result.privateBytes.median > 96 * 1024 * 1024);
  const rows = fs.readFileSync(path.join(dir, 'synthetic.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rows.some(row => row.activeProcesses >= 3));
  assert.ok(rows.at(-1).cpuMs >= 100);
  assert.ok(rows.at(-1).totalProcesses >= 3);
  assert.ok(rows.every((row, i) => i === 0 || row.cpuMs >= rows[i - 1].cpuMs));
});
