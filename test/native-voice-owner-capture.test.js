'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, renameSync, writeFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { createInterface } = require('node:readline');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { voiceFixtureOptions } = require('./fixtures/voice-fixture-options');
const { setTimeout: delay } = require('node:timers/promises');
const { childProcess, jwt, startLiveKit, LOOPBACK_ICE_ARG } = require('./fixtures/native-voice-livekit');

const livekit = process.env.VR_VOICE_TEST_LIVEKIT;
const webRepo = process.env.VR_VOICE_TEST_WEB;
const helper = process.env.VR_VOICE_TEST_OWNER_HELPER;

function helperControl(t, dir, { echo = false, aecDisabled = false, renderDelay = false } = {}) {
  assert.ok(readFileSync(helper).includes('VR_VOICE_TEST_VIRTUAL_OUTPUTS'), 'requires a virtual-device build');
  const epoch = randomUUID();
  const endpoint = path.join(dir, 'endpoints.json');
  const outputs = [{ id: echo ? 'test-output:echo' : 'test-output:default', name: 'Test sink', isDefault: true }];
  if (renderDelay) outputs.push({ id: 'test-output:default', name: 'Unbuffered test sink', isDefault: false });
  writeFileSync(endpoint, JSON.stringify(outputs));
  const inputs = path.join(dir, 'inputs.json');
  writeFileSync(inputs, JSON.stringify([{ id: 'test-input:tone', name: 'Test source', isDefault: true },
    { id: 'test-input:noise', name: 'Test noise', isDefault: false },
    { id: 'test-input:echo', name: 'Simulated acoustic input', isDefault: false }]));
  const trace = echo && process.env.VR_VOICE_TEST_ECHO_TIMING === '1';
  const child = childProcess(t, helper, [epoch, String(process.pid), '--owner-v2'], ['pipe', 'pipe', trace || renderDelay ? 'pipe' : 'ignore'], {
    ...process.env, ...(aecDisabled && { VR_VOICE_TEST_AEC_DISABLED: '1' }), VR_VOICE_TEST_ENDPOINTS: endpoint, VR_VOICE_TEST_INPUTS: inputs, VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1',
    ...(renderDelay && { VR_VOICE_TEST_ECHO_RENDER_BUFFER: '1', VR_VOICE_TEST_OWNER_RENDER_DELAY: '1' })
  });
  const echoTiming = [];
  const forwardedDelay = [];
  if (trace || renderDelay) createInterface({ input: child.stderr }).on('line', line => {
    const data = /^voice-test echo-timing (.*)$/.exec(line)?.[1];
    if (data) echoTiming.push({ receivedAt: performance.now(), ...JSON.parse(data) });
    const forwarded = /^voice-test owner-render-delay (\d+)$/.exec(line)?.[1];
    if (forwarded !== undefined) forwardedDelay.push(Number(forwarded));
  });
  const frames = [];
  const pending = new Map();
  let buffer = Buffer.alloc(0), lastId = 0;
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
      const end = 4 + buffer.readUInt32LE();
      const frame = JSON.parse(buffer.subarray(4, end).toString('utf8'));
      const resolve = pending.get(frame.id);
      if (resolve) resolve(frame.payload);
      else frames.push(frame);
      buffer = buffer.subarray(end);
    }
  });
  async function waitFrame(match) {
    const end = Date.now() + 12000;
    for (;;) {
      const frame = frames.find(match);
      if (frame) return frame;
      assert.equal(child.exitCode, null, 'helper exited');
      assert.ok(Date.now() < end, 'helper response timeout');
      await delay(15);
    }
  }
  async function command(kind, payload, binary = Buffer.alloc(0)) {
    const id = ++lastId;
    const bytes = Buffer.from(JSON.stringify({ v: { major: 1, minor: 2 }, epoch, id, kind, payload }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(bytes.length);
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        pending.delete(id);
        reject(new Error('helper response timeout for ' + kind));
      }, 12000);
      pending.set(id, response => {
        clearTimeout(deadline);
        pending.delete(id);
        resolve(response);
      });
      child.stdin.write(Buffer.concat([prefix, bytes, binary]));
    });
  }
  const exit = once(child, 'exit');
  return { waitFrame, command, exit, frames, echoTiming, forwardedDelay };
}

async function ownerLab(t, port, { browserPage = true, reportPublisher = false } = {}) {
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const { RoomServiceClient } = fromWeb('livekit-server-sdk');
  const url = 'ws://127.0.0.1:' + port, http = 'http://127.0.0.1:' + port;
  const server = startLiveKit(t, livekit, port, { report: reportPublisher ? () => {} : undefined });
  if (reportPublisher) createInterface({ input: server.stderr }).on('line', line => {
    const [, event, json] = /\t(received offer|sending answer|pending track added|media track received|track published)\t(\{.*\})$/.exec(line) || [];
    if (!json) return;
    let data;
    try { data = JSON.parse(json); } catch { return; }
    if (!data.participant?.startsWith('speaker03#owner.')) return;
    const sdp = data.offer?.sdp ?? data.answer?.sdp;
    const audio = sdp?.split(/\r?\nm=/).slice(1).filter(section => section.startsWith('audio '))
      .filter(section => /\r?\na=msid:/.test(section) || (data.answer && /\r?\na=recvonly/.test(section)))
      .map(section => section.split(/\r?\n/).filter(item => /^a=(?:mid:|msid:|rtpmap:|fmtp:|sendonly$|recvonly$|sendrecv$|inactive$)/.test(item)));
    t.diagnostic('Native publisher ' + JSON.stringify({ event, offerId: data.offerId, answerId: data.answerId, audio }));
  });
  const started = Date.now();
  while (!(await fetch(http).then(r => r.ok, () => false))) {
    assert.equal(server.exitCode, null);
    assert.ok(Date.now() - started < 30000, 'pinned local SFU startup timed out');
    await delay(50);
  }
  const admin = new RoomServiceClient(http, 'devkey', 'secret');
  const room = 'owner-' + randomUUID();
  const dir = mkdtempSync(path.join(tmpdir(), 'vr-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (!browserPage) return { dir, admin, room, url };
  const { chromium } = fromWeb('playwright');
  const site = createServer((req, res) => {
    if (req.url.split('?')[0] === '/desktop-audio-source.worklet.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(readFileSync(path.join(webRepo, 'packages/call/assets/desktop-audio-source.worklet.js')));
    }
    res.end('<!doctype html><body>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  const browser = await chromium.launch({ executablePath: process.env.VR_VOICE_TEST_CHROMIUM || undefined,
    args: [LOOPBACK_ICE_ARG, '--use-fake-device-for-media-stream', '--disable-audio-output', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + site.address().port);
  await page.addScriptTag({ path: path.join(path.dirname(fromWeb.resolve('livekit-client')), 'livekit-client.umd.js') });
  return { dir, admin, room, url, page, site };
}

test('native owner opens only the selected input after activation and stops its real WebRTC device source on mute', {
  timeout: 80000, skip: !(livekit && webRepo && helper) && 'requires pinned livekit, web repo and receive-test helper'
}, async t => {
  const { dir, admin, room, url, page } = await ownerLab(t, 19380, { reportPublisher: true });
  const identity = 'speaker01#owner.' + randomUUID().replaceAll('-', '');
  const control = helperControl(t, dir);
  assert.equal((await control.waitFrame(f => f.kind === 'hello')).payload.capabilities.ownerVersion, 2);
  assert.equal((await control.command('list-inputs', {})).data.inputs[0].id, 'test-input:tone');
  const writable = await control.command('owner-join', { room, identity, generation: 'c'.repeat(32),
    url, token: jwt(room, identity, true), muted: true });
  assert.equal(writable.code, 'owner-mismatch');
  const join = await control.command('owner-join', { room, identity, generation: 'c'.repeat(32),
    url, token: jwt(room, identity, false), muted: false });
  assert.deepEqual(join.data, { room, identity, captureInitialized: false });
  const before = await admin.getParticipant(room, identity);
  assert.equal(before.permission.canPublish, false);
  assert.equal(before.tracks.length, 0);
  assert.equal((await control.command('owner-mic', { enabled: true, inputDevice: 'test-input:tone' })).code, 'not-armed');
  await page.evaluate(async ({ url, token }) => {
    const sdk = window.LivekitClient;
    window.room = new sdk.Room();
    window.room.on(sdk.RoomEvent.TrackSubscribed, (track, pub, peer) => {
      const element = track.attach();
      element.muted = true;
      document.body.append(element);
      void element.play();
      const context = window.ac = new AudioContext();
      const source = context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
      const analyser = context.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      source.connect(analyser);
      window.tone = () => {
        const bins = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(bins);
        let signal = 0, total = 0;
        bins.forEach((v, i) => {
          const power = 10 ** (v / 10);
          total += power;
          if (Math.abs(i * context.sampleRate / analyser.fftSize - 400) < 40) signal += power;
        });
        return total > 1e-10 ? signal / total : 0;
      };
      window.rms = () => {
        const samples = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(samples);
        return Math.sqrt(samples.reduce((sum, x) => sum + x*x, 0) / samples.length);
      };
      window.publication = pub;
      window.publisher = peer.identity;
      void context.resume();
    });
    window.unmutes = 0;
    window.room.on(sdk.RoomEvent.TrackUnmuted, () => { window.unmutes++; });
    await window.room.connect(url, token);
  }, { url, token: jwt(room, 'listener01', false) });

  await admin.updateParticipant(room, identity, { permission: { canSubscribe: true,
    canPublish: true, canPublishData: false, canPublishSources: [2] } });
  assert.deepEqual((await control.command('owner-arm', {})).data, { armed: true });
  const switchMic = (enabled, inputDevice) => control.command('owner-mic', { enabled, inputDevice });
  assert.equal((await switchMic(true, 'test-input:missing')).code, 'input-unavailable');
  assert.deepEqual((await switchMic(true, 'test-input:tone')).data, { enabled: true });
  await page.waitForFunction(() => window.tone?.() > 0.55, null, { timeout: 8000 });
  assert.equal(await page.evaluate(() => window.publisher), identity);
  await page.waitForFunction(() => window.rms() > 0.006);
  async function setProcessing(gain, gateThreshold) {
    assert.deepEqual((await control.command('owner-processing', { gain, gateThreshold })).data, { applied: true });
  }
  const openLevel = await page.evaluate(() => window.rms());
  await setProcessing(0.1, 0);
  await page.waitForFunction(level => window.rms() < level * 0.24, openLevel);
  await setProcessing(1, 0.95);
  await page.waitForFunction(level => window.rms() < level * 0.07, openLevel);
  await setProcessing(1, 0);
  await page.waitForFunction(level => window.rms() > level * 0.5, openLevel);
  const unityLevel = await page.evaluate(() => window.rms());
  await setProcessing(2, 0);
  await page.waitForFunction(level => window.rms() > level * 1.35, unityLevel);
  const muteStart = performance.now();
  assert.deepEqual((await switchMic(false, null)).data, { enabled: false });
  const muteAck = performance.now();
  const mutedMedia = (await control.command('owner-snapshot', {})).data;
  assert.equal(mutedMedia.localSpeaking, false);
  assert.equal(mutedMedia.localLevel, 0);
  await page.waitForFunction(() => window.publication.isMuted && window.tone() < 0.1);
  t.diagnostic('Mute request to remote muted publication and cleared 4096-sample analyser: ' +
    Math.round(performance.now() - muteStart) + ' ms; post-ack observer upper bound ' +
    Math.round(performance.now() - muteAck) + ' ms (includes signaling and analysis window)');
  // A release written behind a still unanswered press must not publish at all,
  // not even for the moment before the helper reads it.
  assert.deepEqual((await switchMic(false, null)).data, { enabled: false });
  await page.waitForFunction(() => window.publication.isMuted);
  const unmutes = await page.evaluate(() => window.unmutes);
  const tap = await Promise.all([switchMic(true, null), switchMic(false, null)]);
  assert.deepEqual(tap.map(reply => reply.data), [{ enabled: true }, { enabled: false }]);
  await delay(1000);
  assert.equal(await page.evaluate(() => window.unmutes), unmutes, 'an overtaken press never publishes');
  assert.deepEqual((await switchMic(true, null)).data, { enabled: true });
  await page.waitForFunction(() => !window.publication.isMuted && window.tone() > 0.55);
  const defaultInput = noise => {
    const next = path.join(dir, 'inputs.next');
    writeFileSync(next, JSON.stringify([
      { id: 'test-input:tone', name: 'Test source', isDefault: !noise },
      { id: 'test-input:noise', name: 'Test noise', isDefault: noise }
    ]));
    renameSync(next, path.join(dir, 'inputs.json'));
  };
  defaultInput(true);
  await page.waitForFunction(() => window.tone() < 0.15 && window.rms() > 0.001, null, { timeout: 5000 });
  defaultInput(false);
  await page.waitForFunction(() => window.tone() > 0.55, null, { timeout: 5000 });
  assert.deepEqual((await switchMic(true, 'test-input:tone')).data, { enabled: true });
  defaultInput(true);
  await delay(1500);
  assert.ok(await page.evaluate(() => window.tone() > 0.55), 'explicit microphone survives default changes');
  const current = await admin.getParticipant(room, identity);
  assert.equal(current.tracks.length, 1, 'PTT reuses one microphone publication');
  await admin.updateParticipant(room, identity, { permission: { canSubscribe: true, canPublish: false, canPublishData: false } });
  await control.waitFrame(f => f.kind === 'fault' && f.payload.code === 'owner-reconnect');
  await control.exit;

  // Use the identical source on a new explicitly armed participant. The
  // pinned model preserves a periodic tone and attenuates stationary noise.
  const second = helperControl(t, dir);
  await second.waitFrame(f => f.kind === 'ready');
  const secondId = 'speaker02#owner.' + randomUUID().replaceAll('-', '');
  const secondJoin = await second.command('owner-join', { room, identity: secondId, generation: 'd'.repeat(32),
    url, token: jwt(room, secondId, false), muted: true });
  assert.ok(secondJoin.data);
  assert.deepEqual((await second.command('owner-processing', {
    noiseMode: 'rnnoise', gain: 1, gateThreshold: 0
  })).data, { applied: true });
  await admin.updateParticipant(room, secondId, { permission: { canSubscribe: true,
    canPublish: true, canPublishData: false, canPublishSources: [2] } });
  assert.deepEqual((await second.command('owner-arm', {})).data, { armed: true });
  assert.equal((await second.command('owner-processing', {
    noiseMode: 'off', gain: 1, gateThreshold: 0
  })).code, 'processing-requires-rejoin');
  assert.deepEqual((await second.command('owner-mic', { enabled: true, inputDevice: 'test-input:tone' })).data, { enabled: true });
  await page.waitForFunction(id => window.publisher === id && !window.publication.isMuted, secondId);
  await page.waitForFunction(() => window.rms() > 0.015);
  assert.deepEqual((await second.command('owner-mic', { enabled: true, inputDevice: 'test-input:noise' })).data, { enabled: true });
  await delay(1800);
  const denoised = await page.evaluate(() => window.rms());
  t.diagnostic('Native RNNoise stationary fixture output RMS ' + denoised + ', standard voiced fixture ' + openLevel);
  assert.ok(denoised < 0.006, 'stationary noise should be attenuated');
  // Device loss retires this second process while the speaker is still live.
  writeFileSync(path.join(dir, 'inputs.json'), '[]');
  await second.waitFrame(f => f.kind === 'fault' && f.payload.code === 'input-unavailable');
  const raw = helperControl(t, dir);
  await raw.waitFrame(f => f.kind === 'ready');
  const thirdId = 'speaker03#owner.' + randomUUID().replaceAll('-', '');
  assert.ok((await raw.command('owner-join', { room, identity: thirdId, generation: 'e'.repeat(32),
    url, token: jwt(room, thirdId, false), muted: true })).data);
  assert.deepEqual((await raw.command('owner-processing', {
    noiseMode: 'off', gain: 1, gateThreshold: 0
  })).data, { applied: true });
  await admin.updateParticipant(room, thirdId, { permission: { canSubscribe: true,
    canPublish: true, canPublishData: false, canPublishSources: [2] } });
  assert.deepEqual((await raw.command('owner-arm', {})).data, { armed: true });
  // The arm receipt confirms the publication, while the publisher SDP answer
  // arrives asynchronously. Wait for the negotiated codec before sending RTP.
  const negotiationDeadline = performance.now() + 4000;
  let preCaptureTx;
  while (!(preCaptureTx = (await raw.command('test-owner-tx', {})).data)?.formats.length) {
    assert.ok(performance.now() < negotiationDeadline, 'native microphone codec did not negotiate before capture');
    await delay(50);
  }
  t.diagnostic('Native owner RTP before capture ' + JSON.stringify(preCaptureTx));
  assert.deepEqual((await raw.command('owner-mic', { enabled: true, inputDevice: 'test-input:noise' })).data, { enabled: true });
  await page.waitForFunction(id => window.publisher === id && !window.publication.isMuted && window.rms() > 0.02, thirdId);
  t.diagnostic('Native suppression-off stationary input RMS ' + await page.evaluate(() => window.rms()));
  async function packetCount() {
    return page.evaluate(async () => {
      const stats = await window.publication.track.receiver.getStats();
      const stream = [...stats.values()].find(record => record.type === 'inbound-rtp' && record.kind === 'audio');
      return { packets: stream.packetsReceived, bytes: stream.bytesReceived };
    });
  }
  async function samplePackets() {
    const start = await packetCount();
    await delay(2000);
    const end = await packetCount();
    return { packets: end.packets - start.packets, bytes: end.bytes - start.bytes };
  }
  const activeTraffic = await samplePackets();
  const activeTx = (await raw.command('test-owner-tx', {})).data;
  assert.deepEqual((await raw.command('owner-processing', { noiseMode: 'off', gain: 0, gateThreshold: 0 })).data, { applied: true });
  await page.waitForFunction(() => window.rms() < 0.0001);
  await delay(1200);
  const quietTxStart = (await raw.command('test-owner-tx', {})).data;
  const quietTraffic = await samplePackets();
  const quietTxEnd = (await raw.command('test-owner-tx', {})).data;
  t.diagnostic('Negotiated Opus fmtp ' + JSON.stringify(activeTx.formats) + ', silent source packets ' + (quietTxEnd.packets - quietTxStart.packets));
  t.diagnostic('Native owner 2 s receiver RTP, active ' + JSON.stringify(activeTraffic) + ', digital silence ' + JSON.stringify(quietTraffic));
  assert.ok(activeTraffic.packets >= 60 && quietTraffic.packets < activeTraffic.packets * 0.3);
  assert.ok(quietTraffic.bytes < activeTraffic.bytes * 0.1);
  assert.deepEqual((await raw.command('owner-mic', { enabled: false, inputDevice: null })).data, { enabled: false });
});

test('native AEC uses the received peer as reference and preserves simultaneous near-end voice', {
  timeout: 80000, skip: !(livekit && webRepo && helper) && 'requires virtual native owner test build'
}, async t => {
  const { dir, admin, room, url, page } = await ownerLab(t, 19386);
  const remoteSid = await page.evaluate(async ({ url, farToken, observerToken }) => {
    const sdk = window.LivekitClient;
    window.analysers = {};
    const ac = window.echoContext = new AudioContext({ sampleRate: 48000 });
    const far = window.farPublisher = new sdk.Room();
    await far.connect(url, farToken);
    const buffer = ac.createBuffer(1, 96000, 48000);
    const signal = buffer.getChannelData(0);
    for (let i = 0; i < signal.length; i++) {
      const t = i / 48000;
      const envelope = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t);
      signal[i] = envelope * (0.32 * Math.sin(2 * Math.PI * 810 * t + 5 * Math.sin(2 * Math.PI * 7 * t)) +
        0.28 * Math.sin(2 * Math.PI * 940 * t + 6 * Math.sin(2 * Math.PI * 11 * t)));
    }
    const player = ac.createBufferSource(), dest = ac.createMediaStreamDestination();
    player.buffer = buffer; player.loop = true; player.connect(dest); player.start();
    await ac.resume();
    const farTrack = await far.localParticipant.publishTrack(dest.stream.getAudioTracks()[0], {
      source: sdk.Track.Source.Microphone, dtx: false, red: false
    });
    const observer = window.echoObserver = new sdk.Room();
    observer.on(sdk.RoomEvent.TrackSubscribed, (track, _pub, peer) => {
      if (!peer.identity.includes('#owner.')) return;
      const element = track.attach();
      element.muted = true; document.body.append(element); void element.play();
      const source = ac.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
      const analyser = ac.createAnalyser();
      analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0;
      source.connect(analyser);
      window.analysers[peer.identity] = analyser;
    });
    await observer.connect(url, observerToken);
    window.energy = identity => {
      const a = window.analysers[identity];
      if (!a) return null;
      const bins = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(bins);
      let far = 0, near = 0;
      for (let i = 0; i < bins.length; i++) {
        const frequency = i * ac.sampleRate / a.fftSize, power = 10 ** (bins[i] / 10);
        if (frequency >= 650 && frequency <= 1070) far += power;
        if (frequency >= 365 && frequency <= 435) near += power;
      }
      return { far, near };
    };
    return farTrack.trackSid;
  }, { url, farToken: jwt(room, 'farvoice1', true), observerToken: jwt(room, 'listener01', false) });

  async function measure(aecDisabled) {
    const control = helperControl(t, dir, { echo: true, aecDisabled });
    const identity = 'speaker01#owner.' + randomUUID().replaceAll('-', '');
    await control.waitFrame(f => f.kind === 'ready');
    assert.ok((await control.command('owner-join', { room, identity, generation: 'f'.repeat(32),
      url, tracks: [remoteSid], token: jwt(room, identity, false), muted: false })).data);
    assert.ok((await control.command('owner-processing', { noiseMode: 'off', gain: 1, gateThreshold: 0 })).data);
    await admin.updateParticipant(room, identity, { permission: { canSubscribe: true,
      canPublish: true, canPublishData: false, canPublishSources: [2] } });
    assert.ok((await control.command('owner-arm', {})).data);
    assert.ok((await control.command('owner-mic', { enabled: true, inputDevice: 'test-input:echo' })).data);
    await page.waitForFunction(id => window.energy(id)?.near > 1e-7, identity);
    await delay(4300);
    const samples = [];
    for (let n = 0; n < 20; n++) {
      samples.push(await page.evaluate(id => window.energy(id), identity));
      await delay(100);
    }
    assert.ok((await control.command('owner-mic', { enabled: false, inputDevice: null })).data);
    await control.command('shutdown', {});
    const far = samples.reduce((sum, s) => sum + s.far, 0), near = samples.reduce((sum, s) => sum + s.near, 0);
    return { ratio: far / near, near: near / samples.length };
  }
  const baseline = await measure(true);
  const processed = await measure(false);
  const improvementDb = 10 * Math.log10(baseline.ratio / processed.ratio);
  t.diagnostic('Digital 50 ms echo, far/near ratio: bypass ' + baseline.ratio.toFixed(3) +
    ', AEC ' + processed.ratio.toFixed(3) + ', improvement ' + improvementDb.toFixed(1) + ' dB');
  assert.ok(baseline.ratio > 0.2, 'the test echo must be audible without cancellation');
  assert.ok(processed.near > 1e-6 && improvementDb > 6, 'preserve near voice while suppressing echo');
});

if (livekit && webRepo && helper) {
  test('a failed microphone scan is retried only while capture keeps running', { timeout: 90000 }, async t => {
    const { dir, admin, room, url } = await ownerLab(t, 19374, { browserPage: false });
    const inputs = path.join(dir, 'inputs.json');
    function publishInputs(text) {
      writeFileSync(path.join(dir, 'inputs.next'), text);
      renameSync(path.join(dir, 'inputs.next'), inputs);
    }
    const catalog = (...ids) => publishInputs(JSON.stringify(ids.map((id, index) =>
      ({ id: 'test-input:' + id, name: id, isDefault: index === 0 }))));
    const failScans = () => publishInputs('unavailable');
    const listAll = () => catalog('tone', 'dead');
    async function open(peer, input) {
      const control = helperControl(t, dir);
      listAll();
      const identity = peer + '#owner.' + randomUUID().replaceAll('-', '');
      await control.waitFrame(f => f.kind === 'ready');
      assert.ok((await control.command('owner-join', {
        room, identity, generation: 'a'.repeat(32), url, token: jwt(room, identity, false), muted: true
      })).data);
      await admin.updateParticipant(room, identity, { permission: { canSubscribe: true,
        canPublish: true, canPublishData: false, canPublishSources: [2] } });
      assert.ok((await control.command('owner-arm', {})).data);
      assert.deepEqual((await control.command('owner-mic', { enabled: true, inputDevice: input })).data,
        { enabled: true });
      return control;
    }
    const faults = control => control.frames.filter(f => f.kind === 'fault').map(f => f.payload.code);
    async function faultAfter(control, action) {
      assert.deepEqual(faults(control), []);
      const started = performance.now();
      action();
      await control.waitFrame(f => f.kind === 'fault');
      const elapsed = performance.now() - started;
      assert.deepEqual(faults(control), ['input-unavailable']);
      await control.exit;
      return elapsed;
    }

    // Both a selected microphone and the followed default survive short scan
    // failures. Two bursts add up to more than the bound, so it must restart.
    for (const [peer, input] of [['speaker01', 'test-input:tone'], ['speaker02', null]]) {
      const control = await open(peer, input);
      for (let burst = 0; burst < 2; burst++) {
        failScans();
        await delay(3000);
        listAll();
        await delay(1500);
      }
      assert.deepEqual(faults(control), []);
      const before = (await control.command('test-owner-tx', {})).data.packets;
      await delay(800);
      assert.ok((await control.command('test-owner-tx', {})).data.packets > before, 'capture stopped sending');

      // A microphone closed by intent stays closed through a failed scan.
      assert.deepEqual((await control.command('owner-mic', { enabled: false, inputDevice: input })).data,
        { enabled: false });
      failScans();
      await delay(6500);
      assert.deepEqual(faults(control), []);
      listAll();
      assert.deepEqual((await control.command('owner-mic', { enabled: true, inputDevice: input })).data,
        { enabled: true });

      const persistent = await faultAfter(control, failScans);
      t.diagnostic('A persistent scan failure closed the microphone after ' + Math.round(persistent) + ' ms');
      assert.ok(persistent > 3500 && persistent < 8000, 'the retry bound is about five polls: ' + persistent);
    }

    // A successful list without the microphone is a removal and is not retried.
    const removed = await open('speaker03', 'test-input:tone');
    const removal = await faultAfter(removed, () => catalog('dead'));
    assert.ok(removal < 2500, 'a removed microphone closed after ' + removal);

    // Capture that stopped delivering is not excused by the failing scan.
    const dead = await open('speaker04', 'test-input:dead');
    await delay(2000);
    const stalled = await faultAfter(dead, failScans);
    t.diagnostic('A dead microphone closed ' + Math.round(stalled) + ' ms after scans began to fail');
    assert.ok(stalled < 3200, 'a dead microphone waited for the retry bound: ' + stalled);
  });

  test('the browser mix keeps its device clock when the last remote microphone leaves', { timeout: 40000 }, async t => {
    const { dir, room, url } = await ownerLab(t, 19398, { browserPage: false });
    const sender = childProcess(t, path.join(path.dirname(helper), 'examples', 'smoke_sender.exe'), [url, '1000'],
      ['pipe', 'pipe', 'ignore']);
    const lines = createInterface({ input: sender.stdout });
    const published = once(lines, 'line', { signal: AbortSignal.timeout(12000) });
    sender.stdin.write(jwt(room, 'speaker02', true) + '\n');
    const [sid] = await published;
    const control = helperControl(t, dir);
    const identity = 'speaker01#owner.' + randomUUID().replaceAll('-', '');
    await control.waitFrame(f => f.kind === 'ready');
    assert.ok((await control.command('owner-join', {
      room, identity, generation: 'd'.repeat(32), url, tracks: [sid], token: jwt(room, identity, false), muted: false
    })).data);
    const silence = Buffer.alloc(3840);
    let sequence = 0;
    const stats = [];
    // Keep the route fed while waiting: the helper retires a silent one.
    async function until(check) {
      const end = performance.now() + 8000;
      for (;;) {
        assert.deepEqual((await control.command('owner-playout', { sequence: ++sequence }, silence)).data, {});
        const fault = await Promise.race([control.waitFrame(f => f.kind === 'fault'), delay(30, null)]);
        assert.equal(fault, null, 'helper faulted: ' + fault?.payload?.code);
        const next = await Promise.race([control.waitFrame(f => f.kind === 'stats' && !stats.includes(f)),
          delay(30, null)]);
        if (next) {
          stats.push(next);
          if (check(next.payload)) return next.payload;
        }
        assert.ok(performance.now() < end, 'no matching stats: ' + JSON.stringify(stats.at(-1)?.payload));
      }
    }
    await until(s => s.receiveStreams === 1 && s.renderPulls > 0);
    sender.stdin.write('leave\n');
    const alone = await until(s => s.receiveStreams === 0 && s.attachedTracks === 0);
    for (let n = 0; n < 4; n++) await until(s => s.renderPulls > alone.renderPulls && s.playoutRunning);
    await control.command('shutdown', {});
  });

  test('split owner capture receives only the current render device delay', { timeout: 30000 }, async t => {
    const { dir, admin, room, url } = await ownerLab(t, 19394, { browserPage: false });
    const control = helperControl(t, dir, { echo: true, renderDelay: true });
    const identity = 'speaker01#owner.' + randomUUID().replaceAll('-', '');
    await control.waitFrame(f => f.kind === 'ready');
    assert.ok((await control.command('owner-join', {
      room, identity, generation: 'e'.repeat(32), url, token: jwt(room, identity, false), muted: false
    })).data);
    const silence = Buffer.alloc(3840);
    let sequence = 0;
    const push = async () => {
      assert.deepEqual((await control.command('owner-playout', { sequence: ++sequence }, silence)).data, {});
    };
    await push();
    await admin.updateParticipant(room, identity, { permission: { canSubscribe: true,
      canPublish: true, canPublishData: false, canPublishSources: [2] } });
    assert.deepEqual((await control.command('owner-arm', {})).data, { armed: true });
    assert.deepEqual((await control.command('owner-mic', { enabled: true, inputDevice: 'test-input:tone' })).data,
      { enabled: true });

    async function waitForDelay(from, expected) {
      const end = performance.now() + 3000;
      while (control.forwardedDelay.indexOf(expected, from) < 0 && performance.now() < end) {
        await push();
        await delay(30);
      }
      const at = control.forwardedDelay.indexOf(expected, from);
      assert.ok(at >= 0, 'capture delay observations: ' + JSON.stringify(control.forwardedDelay));
      return at;
    }

    await waitForDelay(0, 20);
    const beforeSwap = control.forwardedDelay.length;
    const switchOutput = async outputDevice => {
      assert.equal((await control.command('update', { outputDevice })).data?.effectiveOutputDevice, outputDevice);
    };
    await switchOutput('test-output:default');
    const zero = await waitForDelay(beforeSwap, 0);
    for (let i = 0; i < 10; i++) {
      await push();
      await delay(25);
    }
    assert.deepEqual(control.forwardedDelay.slice(zero), [0], 'retired buffered output cannot republish its delay');
    await switchOutput('test-output:echo');
    await waitForDelay(zero + 1, 20);
    assert.deepEqual((await control.command('owner-mic', { enabled: false, inputDevice: null })).data,
      { enabled: false });
    await control.command('shutdown', {});
    await control.exit;
    t.diagnostic('Capture forwarded the buffered, replacement and restored device delays: ' +
      control.forwardedDelay.join(', ') + ' ms');
  });
}

test('regular mixed owner cancels the native remote mic, browser remote screen and local cue at the observer', {
  timeout: 160000, skip: !(livekit && webRepo && helper) && 'requires virtual native owner, Chromium and pinned LiveKit'
}, async t => {
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const app = await fromWeb('esbuild').build({
    stdin: { contents: readFileSync(path.join(__dirname, 'fixtures/native-voice-mixed-echo.mjs'), 'utf8'), resolveDir: webRepo },
    bundle: true, format: 'iife', platform: 'browser', write: false,
    ...voiceFixtureOptions(webRepo)
  });
  const { dir, admin, room, url, page, site } = await ownerLab(t, 19607);
  await page.addScriptTag({ content: app.outputFiles[0].text });
  const micSid = await page.evaluate(args => window.mixedEcho.connect(args), {
    url, farToken: jwt(room, 'farvoice1', true), viewerToken: jwt(room, 'display01', false),
    observerToken: jwt(room, 'observer01', false)
  });
  await page.waitForFunction(() => window.mixedEcho.screenMuted());

  let current;
  // Send 20 ms frames without a debugger round-trip per block. The test
  // adapter ends at the same binary helper command as the Electron bridge.
  const channel = new (fromWeb('ws').WebSocketServer)({
    server: site, path: '/test-playout', maxPayload: 3844,
    verifyClient: ({ origin }) => origin === new URL(page.url()).origin
  });
  t.after(() => { for (const client of channel.clients) client.terminate(); channel.close(); });
  channel.on('connection', socket => {
    socket.on('message', async data => {
      assert.equal(data.length, 3844);
      const sequence = data.readUInt32LE();
      const ack = current && await current.command('owner-playout', { sequence }, data.subarray(4));
      socket.send(JSON.stringify({ sequence, accepted: ack?.command === 'owner-playout' && ack.data !== undefined }));
    });
  });

  async function measure(aecDisabled) {
    const renderDelay = process.env.VR_VOICE_TEST_ECHO_RENDER_BUFFER === '1';
    const control = current = helperControl(t, dir, { echo: true, aecDisabled, renderDelay });
    const identity = 'speaker01#owner.' + randomUUID().replaceAll('-', '');
    assert.equal((await control.waitFrame(f => f.kind === 'hello')).payload.capabilities.browserPlayoutVersion, 1);
    assert.ok((await control.command('owner-join', { room, identity, generation: 'f'.repeat(32),
      url, tracks: [], token: jwt(room, identity, false), muted: false })).data);
    assert.ok((await control.command('owner-processing', { noiseMode: 'off', gain: 1, gateThreshold: 0 })).data);
    await page.evaluate(() => window.mixedEcho.start());
    await admin.updateParticipant(room, identity, { permission: { canSubscribe: true,
      canPublish: true, canPublishData: false, canPublishSources: [2] } });
    assert.ok((await control.command('owner-arm', {})).data);
    assert.ok((await control.command('owner-mic', { enabled: true, inputDevice: 'test-input:echo' })).data);
    await page.waitForFunction(id => window.mixedEcho.energy(id)?.near > 1e-7, identity);
    if (aecDisabled) await page.waitForFunction(id => {
      const energy = window.mixedEcho.energy(id);
      return energy.screen > energy.near * 0.1 && energy.remoteMic < energy.screen * 0.02;
    }, identity, { timeout: 5000 });
    assert.ok((await control.command('subscriptions', { tracks: [micSid] })).data);
    // Sample after both the native subscription and reverse stream have
    // reached steady state, as in the paired private observer.
    await delay(10000);
    const sums = { near: 0, remoteMic: 0, screen: 0, cue: 0 };
    const sampleStartedAt = performance.now();
    for (let n = 0; n < 36; n++) {
      const sample = await page.evaluate(id => window.mixedEcho.energy(id), identity);
      for (const key of Object.keys(sums)) sums[key] += sample[key] / 36;
      await delay(83);
    }
    if (process.env.VR_VOICE_TEST_ECHO_TIMING === '1') {
      const sampleEndedAt = performance.now();
      const phase = aecDisabled ? 'bypass' : 'AEC';
      const observedDeviceDelays = [];
      for (const { receivedAt, ...timing } of control.echoTiming) {
        const offsetMs = receivedAt - sampleStartedAt;
        const inWindow = offsetMs >= 600 && receivedAt <= sampleEndedAt;
        t.diagnostic('Virtual echo timing ' + JSON.stringify({ phase, inWindow, offsetMs, ...timing }));
        if (inWindow) observedDeviceDelays.push(timing.meanDeviceBufferUs);
      }
      assert.ok(observedDeviceDelays.length > 0, 'capture window has native echo timing samples');
      if (renderDelay) {
        t.diagnostic('Virtual echo forwarded device delays ' + JSON.stringify({
          phase, delays: [...new Set(control.forwardedDelay)]
        }));
        assert.ok(observedDeviceDelays.every(delay => delay > 10000 && delay < 30000),
          'actual simulated device buffering matches the 20 ms endpoint');
        assert.ok(control.forwardedDelay.includes(20), 'WebRTC receives the buffered endpoint delay');
      } else {
        assert.ok(observedDeviceDelays.every(delay => delay === 0), 'unbuffered echo path reports zero device delay');
      }
    }
    await page.evaluate(() => window.mixedEcho.stopCues());
    await delay(600);
    let cueFloor = 0;
    for (let n = 0; n < 16; n++) {
      cueFloor += (await page.evaluate(id => window.mixedEcho.energy(id), identity)).cue / 16;
      await delay(67);
    }
    t.diagnostic('Cue observer energy ' + (aecDisabled ? 'bypass' : 'AEC') +
      ' with cue ' + sums.cue + ', with only remote screen, remote mic and near-end voice ' + cueFloor);
    if (aecDisabled) assert.ok(sums.cue > cueFloor * 8, 'Join cue band distinguishes the local cue');
    assert.ok((await control.command('owner-mic', { enabled: false, inputDevice: null })).data);
    assert.deepEqual(await page.evaluate(() => window.mixedEcho.stop()), { fault: false, screenMuted: true });
    current = null;
    await control.command('shutdown', {});
    await control.exit;
    return sums;
  }

  const bypass = await measure(true);
  t.diagnostic('Bypass observer energy ' + JSON.stringify(bypass));
  const aec = await measure(false);
  t.diagnostic('Observer mean energy, 50 ms delayed virtual sink echo, bypass ' + JSON.stringify(bypass) +
    ', AEC ' + JSON.stringify(aec));
  assert.ok(aec.near > 1e-6 && aec.near > bypass.near * 0.1, 'independent near-end voice survives AEC');
  const bands = ['remoteMic', 'screen', 'cue'].map(key => {
    const ratio = bypass[key] / bypass.near;
    const attenuation = 10 * Math.log10(ratio * aec.near / aec[key]);
    t.diagnostic(key + ' normalized echo attenuation ' + attenuation.toFixed(1) + ' dB');
    return { key, ratio, attenuation };
  });
  for (const { key, ratio, attenuation } of bands) {
    assert.ok(ratio > 0.015, key + ' reached the synthetic endpoint and was audible at the observer with AEC bypassed');
    assert.ok(attenuation > 6, key + ' echo must fall by more than 6 dB relative to near-end voice');
  }
});
