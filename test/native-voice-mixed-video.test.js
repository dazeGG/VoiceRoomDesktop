'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { VoiceSession } = require('../electron/native/voice');
const { MAX_VIDEO_BYTES, encodeVideoFrame, isVideoReply, validVideoPayload } = require('../electron/native/voice-mixed-video');
const { VERSION } = require('../electron/native/voice-frames');
const { startLiveKit, jwt, LOOPBACK_ICE_ARG } = require('./fixtures/native-voice-livekit');

const add = { source: 'camera', codec: 'vp8', width: 96, height: 64, maxBitrate: 150_000, maxFramerate: 20 };
const frame = { sid: 'TR_camera', sequence: 1, timestampUs: 0, width: 96, height: 64, keyframe: true };
const livekit = process.env.VR_VOICE_TEST_LIVEKIT;
const helper = process.env.VR_VOICE_TEST_OWNER_HELPER;
const webRepo = process.env.VR_VOICE_TEST_WEB;
const testHardwareVideo = process.env.VR_VOICE_TEST_MF_VIDEO === '1';

test('raw camera demand belongs to a scoped owner and requires explicit per-track state', () => {
  const { isHello, isReply, isError } = require('../electron/native/voice-protocol');
  const { validRawVideoPayload } = require('../electron/native/voice-raw-video');
  const command = 'owner-raw-video-demand';
  const base = { receive: true, capture: true, publish: true, outputSelection: true, ownerVersion: 2 };
  const hello = extra => ({ helperVersion: '0.1.0', capabilities: { ...base, ...extra } });
  assert.equal(isHello(hello({ rawVideoVersion: 1 }), true, false, true), true);
  assert.equal(isHello(hello({ rawVideoDemandVersion: 1 }), true, false, true), false);
  assert.equal(isHello(hello({ rawVideoVersion: 1, rawVideoDemandVersion: 1 }), true, false, true), true);
  const data = { sid: 'TR_camera', needed: false };
  assert.equal(validRawVideoPayload(command, { sid: data.sid }), true);
  assert.equal(validRawVideoPayload(command, data), false);
  assert.equal(isReply(command, { command, data }, true), true);
  assert.equal(isReply(command, { command, data }, true, true), false);
  assert.equal(isReply(command, { command, data: { sid: data.sid } }, true), false);
  assert.equal(isError(command, { command, code: 'video-demand-unsupported' }), true);
});

test('ordinary Electron capture supplies usable camera and screen frames to the native publisher', {
  skip: !(process.platform === 'win32' && webRepo) && 'requires the Windows/web checkout'
}, t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vr-raw-video-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(require('electron'), [path.join(__dirname, 'fixtures/native-owner-video-input.cjs'), dir],
    { env, windowsHide: true, timeout: 20000, stdio: 'pipe' });
});

test('video payloads preserve the exact bounded byte view and never accept extra sources or quality downgrades', () => {
  const view = Buffer.from([255, 1, 2, 3, 255]).subarray(1, 4);
  const encoded = encodeVideoFrame({ v: VERSION, epoch: 'session', id: 1, kind: 'owner-video-frame',
    payload: { ...frame, bytes: view } });
  const end = 4 + encoded.readUInt32LE();
  assert.deepEqual(encoded.subarray(end), Buffer.from([1, 2, 3]));
  assert.deepEqual(JSON.parse(encoded.subarray(4, end)).payload, { ...frame, byteLength: 3 });
  for (const extra of [{ source: 'microphone' }, { source: 'screen-audio' }, { codec: 'h264' }, { simulcast: true },
    { maxBitrate: 12_000_001 }, { width: 4096, height: 4096 }]) {
    assert.equal(validVideoPayload('owner-video-add', { ...add, ...extra }), false);
  }
  assert.equal(validVideoPayload('owner-video-frame', { ...frame, bytes: new Uint8Array(MAX_VIDEO_BYTES + 1) }), false);
  assert.equal(isVideoReply('owner-video-frame', { accepted: true, requestKeyframe: false, targetBitrate: -1 }), false);
});

for (const saturated of [false, true]) {
  test('one frame may be outstanding and blocked mute terminates the helper (saturated=' + saturated + ')', async t => {
    const session = new VoiceSession('test', { ownerV2: true, callScoped: true,
      spawnChild: (_helper, args, opts) => spawn(process.execPath,
        [path.resolve(__dirname, 'fixtures/native-voice-child.js'), ...args, 'blocked-video'], opts) });
    t.after(() => session.stop());
    await session.start();
    await assert.rejects(session.request('owner-video-add', add), { code: 'not-owner' });
    await session.request('owner-join', { identity: 'testuser#owner.' + 'a'.repeat(32), generation: 'b'.repeat(32), room: 'room' });
    const sending = assert.rejects(session.request('owner-video-frame', { ...frame, bytes: Buffer.alloc(MAX_VIDEO_BYTES) }),
      { code: 'request-timeout' });
    await assert.rejects(session.request('owner-video-frame', { ...frame, bytes: Buffer.alloc(20) }), { code: 'too-many-requests' });
    const pending = saturated ? Array.from({ length: 15 }, () => assert.rejects(session.request('ping'), { code: 'request-timeout' })) : [];
    const at = performance.now();
    await assert.rejects(session.request('owner-mic', { enabled: false, inputDevice: null }), { code: 'request-timeout' });
    assert.ok(performance.now() - at < 1500, 'media traffic delayed mic cutoff');
    await Promise.all([sending, ...pending]);
  });
}

test('regular V2 owner publishes video under per-source SFU grants', {
  timeout: 50000, skip: !(livekit && helper && webRepo) && 'requires pinned local SFU, synthetic owner helper and browser'
}, async t => {
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const { RoomServiceClient } = fromWeb('livekit-server-sdk');
  const port = 19470;
  const url = 'ws://127.0.0.1:' + port;
  const http = 'http://127.0.0.1:' + port;
  const sfu = startLiveKit(t, livekit, port);
  const deadline = Date.now() + 5000;
  while (!(await fetch(http).then(r => r.ok, () => false))) {
    assert.equal(sfu.exitCode, null);
    assert.ok(Date.now() < deadline);
    await delay(50);
  }
  const admin = new RoomServiceClient(http, 'devkey', 'secret');
  const room = 'video-' + randomUUID();
  const identity = 'speaker01#owner.' + randomUUID().replaceAll('-', '');
  const dir = mkdtempSync(path.join(tmpdir(), 'vr-mixed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const endpoint = path.join(dir, 'outputs.json');
  const input = path.join(dir, 'inputs.json');
  writeFileSync(endpoint, JSON.stringify([{ id: 'test-output:default', name: 'Virtual output', isDefault: true }]));
  writeFileSync(input, JSON.stringify([{ id: 'test-input:tone', name: 'Virtual tone', isDefault: true }]));
  const session = new VoiceSession(helper, { ownerV2: true, callScoped: true, rawVideo: testHardwareVideo,
    spawnChild: (exe, args, opts) => spawn(exe, args, { ...opts, env: { ...process.env,
      VR_VOICE_TEST_ENDPOINTS: endpoint, VR_VOICE_TEST_INPUTS: input, VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1' } }) });
  t.after(() => session.stop());
  await session.start();
  await session.request('owner-join', { room, identity, generation: 'c'.repeat(32),
    url, token: jwt(room, identity, false), muted: true });
  const grant = sources => admin.updateParticipant(room, identity, { permission: {
    canSubscribe: true, canPublish: true, canPublishData: false, canPublishSources: sources } });
  await grant([2]); // microphone
  await session.request('owner-arm', {});
  await assert.rejects(session.request('owner-video-add', add), { code: 'video-source-denied' });

  const site = createServer((_req, res) => res.end('<!doctype html><body>'));
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  const browser = await fromWeb('playwright').chromium.launch({ executablePath: process.env.VR_VOICE_TEST_CHROMIUM || undefined,
    args: [LOOPBACK_ICE_ARG, '--disable-audio-input', '--disable-audio-output', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + site.address().port);
  await page.addScriptTag({ path: path.join(path.dirname(fromWeb.resolve('livekit-client')), 'livekit-client.umd.js') });
  await page.evaluate(async ({ url, token }) => {
    const sdk = window.LivekitClient;
    window.room = new sdk.Room();
    window.received = {};
    window.room.on(sdk.RoomEvent.TrackSubscribed, (track, pub, peer) => {
      const element = track.attach();
      element.muted = true;
      document.body.append(element);
      void element.play();
      if (track.kind === 'audio') {
        const ctx = window.audioContext = new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } });
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 4096;
        analyser.smoothingTimeConstant = 0;
        const source = window.audioSource = ctx.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
        source.connect(analyser);
        window.hearsTone = identity => {
          const spectrum = new Float32Array(analyser.frequencyBinCount);
          analyser.getFloatFrequencyData(spectrum);
          const peak = spectrum.indexOf(Math.max(...spectrum));
          return peer.identity === identity && !pub.isMuted && spectrum[peak] > -75 &&
            Math.abs(peak * ctx.sampleRate / analyser.fftSize - 400) < 40;
        };
        void ctx.resume();
        return;
      }
      window.received[pub.trackSid] = { element, source: pub.source, identity: peer.identity };
    });
    await window.room.connect(url, token);
  }, { url, token: jwt(room, 'observer01', false) });
  t.diagnostic('Mixed video observer connected.');
  await session.request('owner-mic', { enabled: true, inputDevice: 'test-input:tone' });
  await page.waitForFunction(id => window.hearsTone?.(id), identity, { timeout: 8000 });
  t.diagnostic('Mixed video observer decoded the native microphone.');

  async function publish(source) {
    for (let attempt = 0; ; attempt++) {
      try { return (await session.request('owner-video-add', { ...add, source })).sid; }
      catch (e) { if (e.code !== 'video-source-denied' || attempt >= 40) throw e; }
      await delay(50);
    }
  }
  await grant([1, 2]); // camera and microphone
  const camera = await publish('camera');
  await assert.rejects(session.request('owner-video-add', add), { code: 'video-active' });
  await assert.rejects(session.request('owner-video-add', { ...add, source: 'screen' }), { code: 'video-source-denied' });
  await grant([1, 2, 3]);
  const screen = await publish('screen');
  const delta = { ...frame, sid: screen, keyframe: false, bytes: Uint8Array.of(0x11, 0, 0, 0) };
  const needsKey = await session.request('owner-video-frame', delta);
  assert.equal(needsKey.accepted, false);
  assert.equal(needsKey.requestKeyframe, true);
  for (const [sid, source, channel, width] of [[camera, 'camera', 0, 96], [screen, 'screen_share', 1, 96], [camera, 'camera', 1, 64]]) {
    const encoded = await page.evaluate(async ({ width, channel }) => {
      const canvas = new OffscreenCanvas(width, 64);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = channel === 0 ? '#ff0000' : '#00ff00';
      ctx.fillRect(0, 0, width, 64);
      let chunk;
      const encoder = new VideoEncoder({ output(part) {
        const bytes = new Uint8Array(part.byteLength);
        part.copyTo(bytes);
        chunk = Array.from(bytes);
      }, error(e) { throw e; } });
      encoder.configure({ codec: 'vp8', width, height: 64, bitrate: 150000, framerate: 20,
        hardwareAcceleration: 'prefer-software' });
      const videoFrame = new VideoFrame(canvas, { timestamp: 0 });
      encoder.encode(videoFrame, { keyFrame: true });
      videoFrame.close();
      await encoder.flush();
      encoder.close();
      return chunk;
    }, { width, channel });
    t.diagnostic('Encoded synthetic VP8 ' + source + ' frame at width ' + width + '.');
    let sequence = width === 64 ? 501 : 2;
    const end = performance.now() + 10000;
    let visible = false;
    while (!visible && performance.now() < end) {
      const reply = await session.request('owner-video-frame', { sid, sequence, timestampUs: sequence * 50000,
        width, height: 64, keyframe: true, bytes: Uint8Array.from(encoded) });
      assert.equal(typeof reply.requestKeyframe, 'boolean');
      sequence++;
      await delay(50);
      visible = await page.evaluate(({ sid, identity, source, width, channel }) => {
        const seen = window.received[sid];
        if (!window.hearsTone(identity) || seen?.identity !== identity || seen.source !== source ||
            seen.element.videoWidth !== width || seen.element.readyState < 2) return false;
        const ctx = new OffscreenCanvas(1, 1).getContext('2d');
        ctx.drawImage(seen.element, 0, 0, 1, 1);
        const rgb = ctx.getImageData(0, 0, 1, 1).data;
        return rgb[channel] > 170 && rgb[1 - channel] < 60;
      }, { sid, identity, source, width, channel });
    }
    assert.ok(visible, source + ' did not decode at width ' + width);
  }
  await grant([2, 3]);
  // Permission propagation and server-driven track removal are asynchronous.
  for (let i = 0; ; i++) {
    try { await session.request('owner-video-frame', { ...delta, sid: camera, sequence: 1000 + i, timestampUs: (1000 + i) * 50000 }); }
    catch (e) { if (!['video-source-denied', 'video-absent'].includes(e.code)) throw e; break; }
    assert.ok(i < 100, 'revoked source continued accepting media');
    await delay(20);
  }
  await session.request('owner-video-remove', { sid: camera });
  await session.request('owner-video-remove', { sid: screen });
  await assert.rejects(session.request('owner-video-remove', { sid: screen }), { code: 'video-absent' });
  const removedBy = performance.now() + 5000;
  while (true) {
    const sources = (await admin.getParticipant(room, identity)).tracks.map(track => track.source);
    if (sources.length === 1 && sources[0] === 2) break;
    assert.ok(performance.now() < removedBy, 'SFU still advertises sources ' + sources.join(','));
    await delay(30);
  }
  await t.test('hardware H.264 frames use the granted voice owner while its microphone stays audible',
    { skip: !testHardwareVideo && 'requires an experimental Windows build and a hardware H.264 encoder' }, async () => {
      const profile = { source: 'camera', width: 960, height: 540, maxBitrate: 900000, maxFramerate: 24 };
      await assert.rejects(session.request('owner-raw-video-add', profile), { code: 'video-source-denied' });
      await grant([1, 2]);
      const publishDeadline = performance.now() + 5000;
      let rawSid;
      while (!rawSid) {
        try { rawSid = (await session.request('owner-raw-video-add', profile)).sid; }
        catch (error) {
          if (error.code !== 'video-source-denied' || performance.now() >= publishDeadline) throw error;
          await delay(50);
        }
      }
      // Chromium can expose the camera's full sensor frame while negotiating
      // a smaller display size. The native publisher owns that downscale.
      const inputWidth = 1280;
      const inputHeight = 720;
      const pixels = inputWidth * inputHeight;
      const red = Buffer.alloc(pixels * 3 / 2, 81);
      red.fill(90, pixels, pixels * 5 / 4);
      red.fill(240, pixels * 5 / 4);
      let sequence = 0;
      const send = () => session.request('owner-raw-video-frame', {
        sid: rawSid, width: inputWidth, height: inputHeight, bytes: red,
        sequence: ++sequence, timestampUs: Math.round(sequence * 1000000 / profile.maxFramerate)
      });
      const decodeDeadline = performance.now() + 8000;
      for (;;) {
        assert.deepEqual(await send(), { accepted: true });
        await delay(42);
        const received = await page.evaluate(async ({ rawSid, identity }) => {
          const seen = window.received[rawSid];
          if (seen?.identity !== identity || seen.source !== 'camera' || !window.hearsTone(identity) ||
              seen.element.readyState < 2 || seen.element.videoWidth !== 960 || seen.element.videoHeight !== 540) return false;
          const peer = window.room.remoteParticipants.get(identity);
          const publication = peer?.getTrackPublicationBySid(rawSid);
          const report = await publication?.track?.getRTCStatsReport();
          if (!report || !Array.from(report.values()).some(stat => stat.type === 'inbound-rtp' &&
              stat.framesDecoded > 1 && report.get(stat.codecId)?.mimeType === 'video/H264')) return false;
          const ctx = new OffscreenCanvas(1, 1).getContext('2d');
          ctx.drawImage(seen.element, 0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          return r > 170 && g < 60 && b < 60;
        }, { rawSid, identity });
        if (received) break;
        assert.ok(performance.now() < decodeDeadline, 'no decoded red H.264 camera and audible microphone');
      }
      const demand = () => session.request('owner-raw-video-demand', { sid: rawSid });
      assert.deepEqual(await demand(), { sid: rawSid, needed: true });
      for (const subscribed of [false, true]) {
        await page.evaluate(({ identity, rawSid, subscribed }) => {
          window.room.remoteParticipants.get(identity).getTrackPublicationBySid(rawSid).setSubscribed(subscribed);
        }, { identity, rawSid, subscribed });
        const deadline = performance.now() + 15000;
        // A subscriber must be able to wake the sender without another input frame.
        while ((await demand()).needed !== subscribed) {
          assert.ok(performance.now() < deadline, 'camera demand did not follow subscription');
          if (!subscribed) assert.deepEqual(await send(), { accepted: true });
          await delay(100);
        }
      }
      await grant([2]);
      const revokeDeadline = performance.now() + 5000;
      for (;;) {
        try { await send(); }
        catch (error) {
          if (!['video-source-denied', 'video-absent'].includes(error.code)) throw error;
          break;
        }
        assert.ok(performance.now() < revokeDeadline, 'raw frames accepted after camera grant revocation');
        await delay(30);
      }
      assert.deepEqual(await session.request('owner-raw-video-remove', { sid: rawSid }), { removed: true });
      await assert.rejects(demand(), { code: 'video-absent' });
    });
  assert.deepEqual(await session.request('owner-mic', { enabled: false, inputDevice: null }), { enabled: false });
});
