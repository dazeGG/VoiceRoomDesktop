'use strict';

// Electron entry point for a synthetic loopback voice client.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { VoiceSession } = require('../../electron/native/voice');
const { writeMicFixture } = require('./duplex-observer');
const { SCREEN_PROFILE, SOURCES, MEDIA_SOURCES, completeMedia, verifyProgress, monitorMixedProgress, screenAvOffset } = require('./mixed-media-observer');

const ready = process.env.VOICEROOM_TRIAL_READY;
const temp = process.env.VOICEROOM_TRIAL_TEMP;
app.setPath('userData', temp);
app.commandLine.appendSwitch('disable-audio-output');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const unified = process.env.VR_BENCH_ARM === 'unified';
const native = unified || process.env.VR_BENCH_ARM === 'native';
const duplex = process.env.VR_BENCH_DUPLEX === '1';
const mixed = process.env.VR_BENCH_MIXED === '1';
if (duplex && !native) {
  const micFile = path.join(temp, 'fake-microphone.wav');
  writeMicFixture(micFile);
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', micFile);
}

async function connectBrowser({ url, token, sid, native }) {
  const { Room, RoomEvent } = window.LivekitClient;
  const room = new Room();
  let audio;
  let element;
  room.on(RoomEvent.TrackSubscribed, (track, pub) => {
    if (pub.trackSid !== sid) return;
    audio = track;
    if (native) pub.setEnabled(false);
    else {
      element = track.attach();
      document.body.appendChild(element);
      void element.play();
    }
  });
  await room.connect(url, token, { autoSubscribe: true });
  let microphone;
  let context;
  window.startBenchMic = async () => {
    microphone = await navigator.mediaDevices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true
    } });
    context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await context.audioWorklet.addModule('./audio-gate.worklet.js');
    const floor = new AudioWorkletNode(context, 'voice-room-silence-floor', {
      channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 1, outputChannelCount: [1]
    });
    const destination = context.createMediaStreamDestination();
    context.createMediaStreamSource(microphone).connect(floor).connect(context.createGain()).connect(destination);
    await context.resume();
    const [track] = destination.stream.getAudioTracks();
    track.contentHint = 'speech';
    await room.localParticipant.publishTrack(track, { source: 'microphone', name: 'microphone',
      audioPreset: { maxBitrate: 64000, priority: 'high' }, dtx: true, red: true });
  };
  window.readBenchMedia = async () => {
    const report = await audio?.getRTCStatsReport();
    const inbound = report && [...report.values()].find(stat => stat.type === 'inbound-rtp' && stat.kind === 'audio');
    return { connected: room.state === 'connected', subscribed: Boolean(audio),
      localPublications: room.localParticipant.trackPublications.size, energy: inbound?.totalAudioEnergy ?? 0,
      signal: !element?.paused && (inbound?.totalAudioEnergy ?? 0) > 0,
      samples: inbound?.jitterBufferEmittedCount ?? 0, bytes: inbound?.bytesReceived ?? 0,
      concealed: inbound?.concealedSamples ?? 0 };
  };
  window.exitBenchRoom = async () => {
    await room.disconnect();
    microphone?.getTracks().forEach(track => track.stop());
    await context?.close();
  };
}

async function listen() {
  const stage = name => fs.writeFileSync(ready + '.stage', name);
  stage('launch');
  await app.whenReady();
  const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false,
    ...(mixed && unified && { preload: path.join(__dirname, 'mixed-media-preload.cjs') }) } });
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(duplex && !native && contents === window.webContents && permission === 'media' &&
      Array.isArray(details.mediaTypes) && details.mediaTypes.every(kind => kind === 'audio'));
  });
  const html = path.join(temp, 'listener.html');
  if (duplex && !native) fs.copyFileSync(process.env.VR_BENCH_WORKLET, path.join(temp, 'audio-gate.worklet.js'));
  if (mixed && unified) fs.copyFileSync(process.env.VR_BENCH_PLAYOUT_WORKLET, path.join(temp, 'desktop-audio-source.worklet.js'));
  fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><title>Voice benchmark</title>');
  await window.loadFile(html);
  stage('window-loaded');
  const evaluate = source => window.webContents.executeJavaScript(source);
  await evaluate(fs.readFileSync(process.env.VR_BENCH_BUNDLE, 'utf8'));
  stage('sdk-loaded');
  const url = process.env.VR_BENCH_URL;
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const sid = process.env.VR_BENCH_SID;
  let helper;
  let nativeStats;
  let nativeMedia;
  let nativeConnected = false;
  let fault;
  try {
    if (native) {
      const endpoints = path.join(temp, 'outputs.json');
      fs.writeFileSync(endpoints, JSON.stringify([{ id: 'test-output:bench', name: 'Bench', isDefault: true }]));
      const inputs = path.join(temp, 'inputs.json');
      if (duplex) fs.writeFileSync(inputs, JSON.stringify([{ id: 'test-input:tone', name: 'Generated tone', isDefault: true }]));
      helper = new VoiceSession(process.env.VR_BENCH_HELPER, { callScoped: true, ownerV2: unified,
        spawnChild(exe, args, options) {
          return spawn(exe, args, { ...options, env: { ...process.env, VR_VOICE_TEST_ENDPOINTS: endpoints,
            VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1', ...(duplex && { VR_VOICE_TEST_INPUTS: inputs }) } });
        } });
      helper.on('terminal', () => { fault = true; });
      helper.on('event', event => {
        if (event.kind === 'stats') nativeStats = event.payload;
        if (event.kind === 'owner-media') nativeMedia = event.payload;
        if (event.kind === 'transport') nativeConnected = event.payload.state === 'connected';
      });
      await helper.start();
      if (mixed) assert.equal(helper.capabilities.browserPlayoutVersion, 1, 'Mixed AEC path requires browser PCM support');
      const { outputs } = await helper.request('list-outputs', {});
      assert.deepEqual(outputs.map(endpoint => endpoint.id), ['test-output:bench']);
      if (duplex) {
        const { inputs } = await helper.request('list-inputs', {});
        assert.deepEqual(inputs.map(endpoint => endpoint.id), ['test-input:tone']);
      }
      const joined = await helper.request(unified ? 'owner-join' : 'join', {
        url, token: process.env.VR_BENCH_NATIVE_TOKEN, tracks: [sid], muted: false,
        ...(unified && { identity: process.env.VR_BENCH_IDENTITY, room: process.env.VR_BENCH_ROOM, generation: 'c'.repeat(32) })
      });
      if (unified) assert.equal(joined.captureInitialized, false);
      else assert.equal(joined.effectiveOutputDevice, 'test-output:bench');
    }
    const options = { url, token: process.env.VR_BENCH_WEB_TOKEN, sid, native };
    const mixedSources = unified ? MEDIA_SOURCES : SOURCES;
    if (mixed) {
      if (unified) ipcMain.handle('bench:mixed-playout', async (event, sequence, pcm) => {
        if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false;
        await helper.request('owner-playout', { sequence, pcm });
        return true;
      });
      await evaluate('mixedBench.connect(' + JSON.stringify({
        ...options, client: true, screenProfile: SCREEN_PROFILE,
        peerIdentities: [{ identity: 'bench-mixed-peer', sources: mixedSources }]
      }) + ')');
    } else if (!unified) await evaluate('(' + connectBrowser.toString() + ')(' + JSON.stringify(options) + ')');
    async function grant(identity, sources) {
      const res = await fetch(url.replace('ws:', 'http:') + '/twirp/livekit.RoomService/UpdateParticipant', {
        method: 'POST', headers: { authorization: 'Bearer ' + process.env.VR_BENCH_ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ room: process.env.VR_BENCH_ROOM, identity,
          permission: { canSubscribe: true, canPublish: true, canPublishData: false, canPublishSources: sources } })
      });
      assert.ok(res.ok, 'Fixture SFU could not activate scoped sources');
    }
    if (duplex) {
      if (mixed) {
        await grant(process.env.VR_BENCH_MEDIA_IDENTITY, unified ? [1, 3, 4] : [1, 2, 3, 4]);
        await evaluate(`mixedBench.publish(true, ${unified ? 'null' : "'browser-fake-mic'"}).then(() => true)`);
      }
      if (unified || !mixed) await grant(unified ? process.env.VR_BENCH_IDENTITY : 'listener', [2]);
      if (unified) {
        await helper.request('owner-processing', { gain: 1, gateThreshold: 0, noiseMode: 'browser' });
        await helper.request('owner-arm');
        await helper.request('owner-mic', { enabled: true, inputDevice: 'test-input:tone' });
      } else if (!mixed) {
        await evaluate('startBenchMic().then(() => true)');
      }
    }
    stage('connected');
    let start;
    let mixedStart;
    let mixedProgress;
    let proven = false;
    let lastProgressAt;
    let previous;
    let maxProgressGapMs = 0;
    let unexpectedCapture = false;
    const deadline = performance.now() + (mixed ? 26000 : 12000);
    do {
      const browserMixed = mixed ? await evaluate('mixedBench.snapshot()') : null;
      const browserMic = browserMixed?.tracks.microphone;
      const web = mixed ? {
        connected: browserMixed.connected, samples: browserMic?.samples ?? 0, energy: browserMic?.energy ?? 0,
        bytes: browserMic?.bytes ?? 0, signal: browserMic?.energy > 0, subscribed: browserMic?.sid === sid
      } : unified ? null : await evaluate('readBenchMedia()');
      assert.ok(!fault && (!mixed || browserMixed.connected) && (unified ? !proven || nativeConnected : web.connected));
      const sample = native ? {
        samples: nativeStats?.totalSamplesReceived ?? 0, concealed: nativeStats?.concealedSamples ?? 0,
        renderPulls: nativeStats?.renderPulls ?? 0
      } : { samples: web.samples, concealed: web.concealed ?? 0, bytes: web.bytes };
      if (!proven && performance.now() > deadline) {
        stage(JSON.stringify({ web, sample, browserMixed }));
        throw new Error('No received tone');
      }
      const subscribed = unified ? nativeMedia?.peers.some(p => p.tracks.some(t => t.sid === sid && t.subscribed)) : web.subscribed;
      const mixedReady = !mixed || (completeMedia(browserMixed, mixedSources) && (!unified || browserMixed.signalBlocks > 0));
      if (!proven && mixedReady && (!unified || nativeConnected) && subscribed && sample.samples >= 48000 && (native ? sample.renderPulls > 0 : web.signal)) {
        fs.writeFileSync(ready, '', { flag: 'wx' });
        proven = true;
      }
      if (!start && fs.existsSync(ready + '.start')) {
        start = sample;
        mixedStart = browserMixed;
        if (mixed) mixedProgress = monitorMixedProgress(mixedStart, mixedSources);
      }
      if (start) {
        if (mixedProgress) {
          try {
            mixedProgress.observe(browserMixed);
          } catch (error) {
            stage(JSON.stringify({ fault: error.message, media: browserMixed }));
            throw error;
          }
        }
        const now = performance.now();
        const progress = { media: sample.samples, render: native ? sample.renderPulls : web.energy };
        lastProgressAt ??= now;
        const gap = now - lastProgressAt;
        maxProgressGapMs = Math.max(maxProgressGapMs, gap);
        unexpectedCapture ||= (!mixed && !unified && web.localPublications !== (duplex ? 1 : 0)) ||
          (native && !duplex && nativeStats?.captureSessions !== 0);
        if (gap > 3500 || unexpectedCapture) {
          stage(JSON.stringify({ maxProgressGapMs, unexpectedCapture }));
          throw new Error('Missing media progress or unexpected capture');
        }
        if (!previous || (progress.media > previous.media && progress.render > previous.render)) {
          lastProgressAt = now;
          previous = progress;
        }
      }
      if (fs.existsSync(ready + '.done')) {
        assert.ok(start && sample.samples > start.samples, 'No decoded audio progress during measurement');
        if (native) assert.ok(sample.renderPulls > start.renderPulls);
        else assert.ok(web.signal && sample.bytes > start.bytes);
        const delta = Object.fromEntries(Object.keys(start).map(key => [key, sample[key] - start[key]]));
        if (mixed) {
          verifyProgress(mixedStart, browserMixed, mixedSources);
          if (unified) assert.ok(browserMixed.playoutBlocks > mixedStart.playoutBlocks
            && browserMixed.signalBlocks > mixedStart.signalBlocks);
        }
        fs.writeFileSync(ready + '.media.json', JSON.stringify({
          ...delta, receivedSamples: delta.samples, maxProgressGapMs, unexpectedCapture,
          ...(mixed && { start: mixedStart, end: browserMixed, screenAvOffsetMs: screenAvOffset(browserMixed),
            longestSourceGapsMs: mixedProgress.longestGaps() })
        }) + '\n', { flag: 'wx' });
        fs.rmSync(ready + '.stage', { force: true });
        break;
      }
      await delay(250);
    } while (true);
    if (mixed) {
      if (unified) await helper.request('owner-mic', { enabled: false, inputDevice: 'test-input:tone' });
      await evaluate('mixedBench.disconnect()');
    } else if (!unified) await evaluate('exitBenchRoom()');
  } finally {
    if (helper) await helper.stop();
    if (mixed && unified) ipcMain.removeHandler('bench:mixed-playout');
    window.destroy();
  }
}

listen().then(() => app.exit(0), error => {
  // SDK exceptions can carry URLs or tokens. Retain the source location only.
  const frame = String(error.stack).split('\n').find(line => line.includes('receive-performance-fixture.js:'));
  fs.writeFileSync(ready + '.error', frame?.match(/receive-performance-fixture\.js:\d+:\d+/)?.[0] ?? 'fixture failed');
  app.exit(1);
});
