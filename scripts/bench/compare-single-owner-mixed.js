'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { observeServer } = require('./compare-native-receive');
const { run } = require('./native-voice-performance');
const { summarizeReceive } = require('./report-native-receive');
const { SCREEN_PROFILE, SOURCES, buildMixedBundle, completeMedia, verifyProgress, monitorMixedProgress,
  layerMetadata, mixedObserver } = require('./mixed-media-observer');

const CLIENT = 'bench-measured-client';
const PEER = 'bench-mixed-peer';
const VIDEO = { camera: { width: 320, height: 180, fps: 24 }, screen_share: { width: 960, height: 540, fps: 30 } };
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function gpuSampler() {
  const proc = spawn('nvidia-smi.exe', ['encodersessions', '-l', '1'], { windowsHide: true });
  const exit = once(proc, 'close');
  exit.catch(() => {});
  const samples = [];
  let reading;
  let error;
  proc.on('error', event => { error = event.code; });
  proc.stderr.resume();
  createInterface({ input: proc.stdout }).on('line', line => {
    if (line.startsWith('# GPU')) {
      reading = { utcMs: Date.now(), sessions: [] };
      samples.push(reading);
      return;
    }
    const [gpu, id, pid, codec, width, height, fps, latencyUs] = line.trim().split(/\s+/);
    if (reading && /^\d+$/.test(pid ?? '')) {
      reading.sessions.push({ gpu: +gpu, id: +id, pid: +pid, codec, width: +width, height: +height, fps: +fps, latencyUs: +latencyUs });
    }
  });
  return {
    samples,
    stop: async () => {
      proc.kill();
      await exit.catch(() => {});
      return { samples, ...(error && { error }) };
    }
  };
}

function fps(start, end, source, field = 'frames') {
  const seconds = (end.sampleTimeMs - start.sampleTimeMs) / 1000;
  return (end.tracks[source][field] - start.tracks[source][field]) / seconds;
}

function outboundVideo(start, end) {
  return end.outboundVideo.flatMap(after => {
    const before = start.outboundVideo.find(item => item.ssrc === after.ssrc);
    if (!before || !(after.framesEncoded > before.framesEncoded)) return [];
    const seconds = (end.sampleTimeMs - start.sampleTimeMs) / 1000;
    return [{ width: after.width, height: after.height, codec: after.codec,
      fps: (after.framesEncoded - before.framesEncoded) / seconds,
      kbitS: (after.bytesSent - before.bytesSent) * 8 / (seconds * 1000),
      encoderImplementation: after.encoderImplementation, powerEfficientEncoder: after.powerEfficientEncoder }];
  }).sort((a, b) => a.width - b.width || a.height - b.height);
}

function validate(output, runs, gpuSamples, stereoScreenAudio) {
  const notes = [];
  const trials = runs.map(run => {
    const { start, end, pids, native } = readJson(path.join(output, run.label + '.ready.media.json'));
    const peerStart = run.server.start.singleOwner.remote;
    const peerEnd = run.server.end.singleOwner.remote;
    verifyProgress(peerStart, peerEnd, SOURCES);
    const checks = { client: {}, peer: {} };
    for (const [label, before, after] of [['client', start, end], ['peer', peerStart, peerEnd]]) {
      for (const [source, expected] of Object.entries(VIDEO)) {
        const track = after.tracks[source];
        const dimensions = `${track.width}x${track.height}`;
        const decodedFps = fps(before, after, source);
        if (dimensions !== `${expected.width}x${expected.height}` || track.codec.toLowerCase() !== 'video/h264') {
          notes.push(`${run.label} ${label} ${source} decoded ${dimensions} ${track.codec}`);
        }
        if (decodedFps < expected.fps * 0.8 || decodedFps > expected.fps * 1.1) {
          notes.push(`${run.label} ${label} ${source} ${decodedFps.toFixed(2)} fps outside workload target`);
        }
        checks[label][source] = { dimensions, codec: track.codec, decodedFps, decoderImplementation: track.decoderImplementation,
          ...(Number.isFinite(track.videoFrames) && { sinkFps: fps(before, after, source, 'videoFrames') }),
          ...(label === 'peer' && { presentedFps: fps(before, after, source, 'presentedFrames') }) };
      }
      for (const source of ['microphone', 'screen_share_audio']) {
        const track = after.tracks[source];
        const previous = before.tracks[source];
        const samples = track.samples - previous.samples;
        const signal = track.energy - previous.energy;
        const samplesPerSecond = samples * 1000 / (after.sampleTimeMs - before.sampleTimeMs);
        checks[label][source] = { codec: track.codec, samples, signal, samplesPerSecond,
          channels: track.channels, channelSignalBlocks: track.channelSignalBlocks,
          distinctChannelBlocks: track.distinctChannelBlocks - previous.distinctChannelBlocks };
        if (track.codec.toLowerCase() !== 'audio/opus' || samplesPerSecond < 43200 || samplesPerSecond > 52800) {
          notes.push(`${run.label} ${label} ${source} ${track.codec} at ${samplesPerSecond.toFixed(0)} samples per second`);
        }
        if (source === 'screen_share_audio') {
          const distinctStereo = track.distinctChannelBlocks > previous.distinctChannelBlocks;
          const signalProgress = track.channelSignalBlocks?.[0] > previous.channelSignalBlocks?.[0];
          if (!signalProgress || distinctStereo !== stereoScreenAudio ||
              (label === 'client' && native && track.channels !== (stereoScreenAudio ? 2 : 1))) {
            notes.push(`${run.label} ${label} did not prove ${stereoScreenAudio ? 'stereo' : 'mono'} screen audio`);
          }
        }
      }
    }
    const activeLayers = outboundVideo(start, end);
    const encoders = activeLayers.map(layer => layer.encoderImplementation).filter(Boolean);
    const pidSet = new Set(native ? [native.pid] : pids);
    // The NVIDIA CLI buffers the pipe and repeats headers less often than it
    // emits rows. Use process identity and distinct session IDs as corroboration.
    const matchedSessions = gpuSamples.flatMap(row => row.sessions.filter(session => pidSet.has(session.pid) && /^h\.?264$/i.test(session.codec)));
    const nvidiaEncoderSessions = gpuSamples.length ? new Set(matchedSessions.map(session => `${session.gpu}:${session.id}`)).size : null;
    if (native && (!activeLayers.length || encoders.length !== activeLayers.length ||
        !encoders.every(value => /media\s*foundation/i.test(value)) ||
        (!(nvidiaEncoderSessions > 0) && !encoders.every(value => /NVIDIA|Intel|AMD/i.test(value))))) {
      notes.push(`${run.label} did not verify active hardware H.264 encoding`);
    }
    return { label: run.label, ...checks, activeLayers, encoders, nvidiaEncoderSessions,
      singlePeerConnection: native ? native.singlePeerConnection : end.singlePeerConnection,
      publications: run.server.end.singleOwner.clientPublications };
  });
  const expectedPublications = trials[0].publications;
  const layerSet = trial => trial.activeLayers.map(layer => `${layer.width}x${layer.height}:${layer.codec?.toLowerCase()}`);
  const expectedLayers = layerSet(trials[0]);
  if (!expectedLayers.length) notes.push('Measured browser client did not expose active outbound layers');
  for (const trial of trials) {
    if (trial.singlePeerConnection !== true) notes.push(`${trial.label} did not verify single peer connection mode`);
    if (!isDeepStrictEqual(trial.publications, expectedPublications)) {
      notes.push(`${trial.label} advertised different publication metadata`);
    }
    if (!isDeepStrictEqual(layerSet(trial), expectedLayers)) {
      notes.push(`${trial.label} encoded a different set of active video layers`);
    }
  }
  for (let i = 0; i < trials.length; i += 4) {
    const [a1, b1, b2, a2] = trials.slice(i, i + 4);
    for (const station of ['client', 'peer']) {
      for (const source of Object.keys(VIDEO)) {
        const a = (a1[station][source].decodedFps + a2[station][source].decodedFps) / 2;
        const b = (b1[station][source].decodedFps + b2[station][source].decodedFps) / 2;
        if (Math.abs(b - a) > Math.max(2, a * 0.1)) {
          notes.push(`Block ${i / 4 + 1} ${station} ${source} decoded FPS ${a.toFixed(2)} vs ${b.toFixed(2)}`);
        }
      }
    }
    for (const [index, layer] of a1.activeLayers.entries()) {
      const peerLayers = [a2, b1, b2].map(trial => trial.activeLayers[index]);
      if (peerLayers.some(item => item?.width !== layer.width || item?.height !== layer.height)) continue;
      const [lastA, firstB, lastB] = peerLayers;
      const a = (layer.fps + lastA.fps) / 2;
      const b = (firstB.fps + lastB.fps) / 2;
      if (Math.abs(b - a) > Math.max(2, a * 0.1)) {
        notes.push(`Block ${i / 4 + 1} ${layer.width}x${layer.height} outbound FPS ${a.toFixed(2)} vs ${b.toFixed(2)}`);
      }
    }
  }
  return { matched: notes.length === 0, notes, trials };
}

async function main() {
  const [outputArg, blockArg = '5', secondArg = '30'] = process.argv.slice(2);
  assert.ok(outputArg, 'Usage: node scripts/bench/compare-single-owner-mixed.js new-output-directory [blocks seconds]');
  const output = path.resolve(outputArg);
  const blocks = Number(blockArg);
  const seconds = Number(secondArg);
  const stereoScreenAudio = process.env.VR_BENCH_MONO_SCREEN !== '1';
  assert.ok(Number.isInteger(blocks) && blocks >= 1 && blocks <= 20 && Number.isInteger(seconds) && seconds >= 3 && seconds <= 300);
  const port = Number(process.env.VR_BENCH_PORT || 19792);
  assert.ok(Number.isInteger(port) && port > 1024 && port <= 65532);
  const base = `http://127.0.0.1:${port}`;
  const url = base.replace('http:', 'ws:');
  const serverExe = process.env.VR_VOICE_TEST_LIVEKIT;
  const nativeExe = process.env.VR_BENCH_NATIVE_MIXED;
  const sibling = process.env.VR_VOICE_TEST_WEB || path.resolve(__dirname, '../../../VoiceRoom');
  for (const file of [serverExe, nativeExe]) assert.ok(file && path.isAbsolute(file) && fs.statSync(file).isFile());
  const serverVersion = execFileSync(serverExe, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(serverVersion, 'livekit-server version 1.13.11-vr.1');
  const { AccessToken, RoomServiceClient } = createRequire(path.join(sibling, 'package.json'))('livekit-server-sdk');
  const room = 'single-owner-mixed-' + randomUUID();
  const canPublishSources = [1, 2, 3, 4];
  async function grant(identity) {
    const signer = new AccessToken('devkey', 'secret', { identity, ttl: blocks * 4 * (seconds + 60) + 120 });
    signer.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: false, canPublishSources });
    return signer.toJwt();
  }
  const config = ['port: ' + port, 'prometheus_port: ' + (port + 3), 'rtc:', '  tcp_port: ' + (port + 1),
    '  udp_port: ' + (port + 2), '  use_external_ip: false', '  congestion_control:', '    enabled: false'].join('\n');
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-single-owner-bench-'));
  const bundle = path.join(buildDir, 'renderer.js');
  const fixture = path.join(__dirname, 'single-owner-mixed-fixture.js');
  const electron = require('electron');
  let server;
  let exited;
  let observer;
  let gpu;
  let watch;
  let pending;
  let watchError;
  let progress;
  let gpuInfo;
  try {
    try {
      gpuInfo = execFileSync('nvidia-smi.exe', ['--query-gpu=name,driver_version', '--format=csv,noheader'],
        { windowsHide: true, encoding: 'utf8', timeout: 5000 }).trim();
    } catch { /* Optional vendor data. Hardware is verified against the active WebRTC encoder. */ }
    await buildMixedBundle(sibling, bundle);
    server = spawn(serverExe, ['--dev', '--config-body', config, '--bind', '127.0.0.1', '--node-ip', '127.0.0.1'],
      { windowsHide: true, stdio: 'ignore' });
    exited = once(server, 'close');
    exited.catch(() => {});
    const deadline = performance.now() + 10000;
    while (!await fetch(base, { signal: AbortSignal.timeout(500) }).then(res => res.ok, () => false)) {
      assert.ok(server.exitCode === null && performance.now() < deadline, 'Loopback SFU startup failed');
      await delay(100);
    }
    const admin = new RoomServiceClient(base, 'devkey', 'secret');
    observer = await mixedObserver({ sibling, bundle, url, token: await grant(PEER),
      peerIdentities: [{ identity: CLIENT, sources: SOURCES }], singleOwner: true, stereoScreenAudio });
    await observer.publish();
    gpu = gpuSampler();
    const token = await grant(CLIENT);
    const variant = native => ({ exe: electron, args: [fixture], env: {
      ELECTRON_RUN_AS_NODE: undefined, VR_BENCH_NATIVE_MIXED: native ? nativeExe : undefined,
      VR_BENCH_URL: url, VR_BENCH_TOKEN: token, VR_BENCH_BUNDLE: bundle
    } });
    await run({ blocks, durationMs: seconds * 1000, sampleMs: 1000, warmupMs: 8000, readyTimeoutMs: 45000,
      a: variant(false), b: variant(true) }, output, async (boundary, label) => {
      if (boundary === 'end') {
        clearInterval(watch);
        await pending;
        if (watchError) throw watchError;
      }
      const stats = await observeServer(port);
      const remote = await observer.read();
      assert.ok(completeMedia(remote, SOURCES), 'Independent peer received incomplete media for ' + label + ': ' + JSON.stringify(remote));
      assert.ok(SOURCES.every(source => remote.tracks[source].identity === CLIENT));
      const participants = await admin.listParticipants(room);
      assert.deepEqual(participants.map(participant => participant.identity).sort(), [CLIENT, PEER].sort());
      const publications = Object.fromEntries(participants.map(participant => {
        const permission = participant.permission;
        assert.ok(permission.canSubscribe && permission.canPublish && !permission.canPublishData);
        assert.deepEqual([...permission.canPublishSources].sort(), canPublishSources);
        return [participant.identity, layerMetadata(participant, SOURCES, false)];
      }));
      stats.singleOwner = { remote, clientPublications: publications[CLIENT], peerPublications: publications[PEER] };
      if (boundary === 'start') {
        console.log('Measuring ' + label);
        progress = monitorMixedProgress(remote, SOURCES);
        watchError = undefined;
        watch = setInterval(() => {
          if (pending || watchError) return;
          pending = observer.read().then(view => progress.observe(view)).catch(error => { watchError = error; })
            .finally(() => { pending = undefined; });
        }, 500);
      } else {
        progress.observe(remote);
        stats.singleOwner.longestSourceGapsMs = progress.longestGaps();
      }
      return stats;
    });
    assert.equal(server.exitCode, null);
    const capture = await gpu.stop();
    gpu = undefined;
    writeJson(path.join(output, 'gpu.json'), capture);
    fs.copyFileSync(bundle, path.join(output, 'mixed-renderer.js'), fs.constants.COPYFILE_EXCL);
    const hashes = { server: sha256(serverExe), native: sha256(nativeExe), rendererBundle: sha256(bundle),
      electron: sha256(electron), driver: sha256(__filename), client: sha256(fixture),
      sampler: sha256(path.join(__dirname, 'windows-process-tree.cpp')) };
    const { runs } = readJson(path.join(output, 'result.json'));
    const { chromiumVersion } = readJson(path.join(output, runs[0].label + '.ready.media.json'));
    writeJson(path.join(output, 'fixture.json'), { serverVersion, electronVersion: require('electron/package.json').version,
      electronChromium: chromiumVersion, cpuModel: os.cpus()[0].model,
      observerChromium: observer.chromiumVersion, sdkVersion: readJson(path.join(sibling, 'node_modules/livekit-client/package.json')).version,
      screenProfile: SCREEN_PROFILE, requestedVideo: VIDEO, stereoScreenAudio, sfuCongestionControl: false, vp8Backup: false,
      clientComposition: false, physicalDevices: false, gpuInfo, sha256: hashes });
    const quality = validate(output, runs, capture.samples, stereoScreenAudio);
    writeJson(path.join(output, 'qualification.json'), quality);
    const report = summarizeReceive(output, run => {
      const trial = quality.trials.find(row => row.label === run.label);
      return { clientCameraDecodedFps: trial.client.camera.decodedFps, clientScreenDecodedFps: trial.client.screen_share.decodedFps,
        peerCameraDecodedFps: trial.peer.camera.decodedFps, peerScreenDecodedFps: trial.peer.screen_share.decodedFps,
        peerCameraPresentedFps: trial.peer.camera.presentedFps, peerScreenPresentedFps: trial.peer.screen_share.presentedFps,
        nvidiaEncoderSessions: trial.nvidiaEncoderSessions };
    });
    writeJson(path.join(output, 'comparison.json'), { matchedMedia: quality.matched, ...report });
    if (!quality.matched) console.log(quality.notes.join('\n'));
  } finally {
    clearInterval(watch);
    if (gpu) {
      const capture = await gpu.stop();
      if (fs.existsSync(output)) writeJson(path.join(output, 'gpu.json'), capture);
    }
    try { await observer?.close(); } finally {
      await pending;
      server?.kill();
      await exited?.catch(() => {});
      fs.rmSync(buildDir, { recursive: true, force: true });
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
