'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { createSocket } = require('node:dgram');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const path = require('node:path');
const { createInterface } = require('node:readline');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { childProcess, jwt, startLiveKit, LOOPBACK_ICE_ARG } = require('./fixtures/native-voice-livekit');

const livekit = process.env.VR_VOICE_TEST_LIVEKIT;
const webRepo = process.env.VR_VOICE_TEST_WEB;

const { connectObserver } = require('./fixtures/native-encrypted-observer');

test('one native participant forwards Chromium video alongside an encrypted microphone through key rotation and republication', {
  skip: !(livekit && webRepo) && 'set VR_VOICE_TEST_LIVEKIT and VR_VOICE_TEST_WEB to run the interop fixture',
  timeout: 60000
}, async (t) => {
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const { chromium } = fromWeb('playwright');
  const sdk = path.dirname(fromWeb.resolve('livekit-client'));
  const assets = new Map([
    ['/', ['text/html', '<!doctype html><body><script src="/sdk.js"></script>']],
    ['/sdk.js', ['text/javascript', readFileSync(path.join(sdk, 'livekit-client.umd.js'))]],
    ['/worker.js', ['text/javascript', readFileSync(path.join(sdk, 'livekit-client.e2ee.worker.js'))]]
  ]);
  const site = createServer((req, res) => {
    const asset = assets.get(req.url);
    if (!asset) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': asset[0] }).end(asset[1]);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  const port = 19220, url = 'ws://127.0.0.1:' + port;
  const server = startLiveKit(t, livekit, port);
  const deadline = performance.now() + 5000;
  while (true) {
    assert.equal(server.exitCode, null, 'test SFU exited');
    if (await fetch('http://127.0.0.1:' + port).then(r => r.ok, () => false)) break;
    assert.ok(performance.now() < deadline, 'test SFU did not start');
    await delay(50);
  }
  const loopback = createSocket('udp4');
  try {
    const listening = once(loopback, 'listening');
    loopback.bind(port + 2, '127.0.0.1');
    await assert.rejects(listening, { code: 'EADDRINUSE' }, 'SFU must bind its advertised loopback ICE port');
  } finally {
    loopback.close();
  }
  const room = 'native-encryption-' + randomUUID();
  const keys = [Array.from(randomBytes(32)), Array.from(randomBytes(32))];
  const browser = await chromium.launch({ executablePath: process.env.VR_VOICE_TEST_CHROMIUM || undefined,
    args: [LOOPBACK_ICE_ARG, '--disable-audio-input', '--disable-audio-output', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  async function observer(identity, inspectFrames) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto('http://127.0.0.1:' + site.address().port);
    await page.evaluate(connectObserver, { url, token: jwt(room, identity, false),
      keys: inspectFrames ? keys : [keys[0]], inspectFrames });
    return page;
  }
  const [wire, listener, stale] = await Promise.all([observer('wire', true), observer('listener', false), observer('stale', false)]);
  t.diagnostic('Chromium observers connected.');
  const sender = path.resolve(__dirname, '../native/voice', process.env.CARGO_TARGET_DIR || 'target',
    'x86_64-pc-windows-msvc/release/examples/smoke_sender.exe');
  const proc = childProcess(t, sender, [url, '8000', '--encrypted'], ['pipe', 'pipe', 'inherit']);
  const lines = createInterface({ input: proc.stdout });
  async function request(text) {
    const response = once(lines, 'line', { signal: AbortSignal.timeout(8000) });
    proc.stdin.write(text + '\n');
    return (await response)[0];
  }
  assert.match(await request(jwt(room, 'sender', true) + '\n' + JSON.stringify(keys[0])), /^TR_/);
  await Promise.all([listener, stale].map(page => page.waitForFunction(() => window.tone?.() > 0.9)));
  await wire.waitForFunction(() => window.observations.counts[0] >= 15);
  t.diagnostic('Initial encrypted microphone decoded.');
  // WebCodecs holds the test encoder. Only a compressed VP8 frame crosses
  // into Rust. Check the decoded pixels and the concurrent microphone.
  for (const [kind, expectedSource, channel] of [['camera', 'camera', 0], ['screen', 'screen_share', 1]]) {
    const keyframe = await listener.evaluate(async channel => {
      const canvas = new OffscreenCanvas(64, 48);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = channel === 0 ? '#ff0000' : '#00ff00';
      ctx.fillRect(0, 0, 64, 48);
      let payload;
      const encoder = new VideoEncoder({ output(chunk) {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        payload = Array.from(bytes);
      }, error(error) { throw error; } });
      encoder.configure({ codec: 'vp8', width: 64, height: 48, framerate: 10, bitrate: 120000,
        hardwareAcceleration: 'prefer-software' });
      const frame = new VideoFrame(canvas, { timestamp: 0 });
      encoder.encode(frame, { keyFrame: true });
      frame.close();
      await encoder.flush();
      encoder.close();
      return payload;
    }, channel);
    t.diagnostic('Encoded synthetic VP8 ' + kind + ' frame.');
    assert.match(await request('video ' + JSON.stringify([kind, keyframe])), /^TR_/);
    await listener.waitForFunction(({ expectedSource, channel }) => {
      const video = window.videoPixel?.();
      return video?.id === 'sender' && video.source === expectedSource && video.rgb[channel] > 170 &&
        video.rgb[1 - channel] < 60 && window.tone() > 0.9;
    }, { expectedSource, channel });
    assert.equal(await request('stop-video'), 'video-stopped');
  }
  await listener.evaluate(bytes => window.installKey(bytes, 1), keys[1]);
  assert.equal(await request('rotate ' + JSON.stringify([1, keys[1]])), 'rotated');
  await wire.waitForFunction(() => window.observations.counts[1] >= 30);
  await listener.waitForFunction(() => window.tone() > 0.9);
  await stale.waitForFunction(() => window.tone() < 0.1);
  const before = await wire.evaluate(() => window.observations.counts[1]);
  assert.match(await request('republish'), /^TR_/);
  await wire.waitForFunction(n => window.observations.counts[1] >= n + 30, before);
  await listener.waitForFunction(() => window.tone() > 0.9);
  assert.equal(await stale.evaluate(() => window.tone() > 0.9), false);
  const observed = await wire.evaluate(() => window.observations);
  assert.equal(observed.invalid, 0, 'unauthenticated frame sizes: ' + JSON.stringify(observed.rejectedSizes));
  t.diagnostic('Authenticated frames at key indices 0 and 1: ' + observed.counts.join(', ') +
    '. SFU silence frames: ' + observed.serverSilence);
});
