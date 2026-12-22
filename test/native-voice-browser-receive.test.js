'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const test = require('node:test');
const { voiceFixtureOptions } = require('./fixtures/voice-fixture-options');
const { setTimeout: delay } = require('node:timers/promises');
const { createNativeVoiceIpc } = require('../electron/native/voice-ipc');
const { VoiceSession } = require('../electron/native/voice');
const { childProcess, freezer, jwt, startLiveKit, LOOPBACK_ICE_ARG } = require('./fixtures/native-voice-livekit');

const livekit = process.env.VR_VOICE_TEST_LIVEKIT;
const webRepo = process.env.VR_VOICE_TEST_WEB;

/** Chromium running the web receive service, against the real helper and a local server. */
async function receiveScenario(t, port) {
  const request = createRequire(path.resolve(webRepo, 'package.json'));
  const { chromium } = request('playwright');
  const app = await request('esbuild').build({
    stdin: { contents: readFileSync(path.join(__dirname, 'fixtures/native-voice-browser-receive.mjs'), 'utf8'),
      resolveDir: webRepo }, bundle: true, write: false, platform: 'browser', format: 'iife',
    ...voiceFixtureOptions(webRepo)
  });
  const gateWorklet = readFileSync(path.join(webRepo, 'packages/call/assets/audio-gate.worklet.js'));
  const site = createServer((req, res) => {
    if (req.url === '/audio-gate.worklet.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(gateWorklet);
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(app.outputFiles[0].contents);
    return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body><script src="/app.js"></script>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  const origin = 'http://127.0.0.1:' + site.address().port;
  const url = 'ws://127.0.0.1:' + port;
  const server = startLiveKit(t, livekit, port);
  const started = performance.now();
  while (!(await fetch('http://127.0.0.1:' + port).then(r => r.ok, () => false))) {
    assert.equal(server.exitCode, null, 'test SFU exited');
    assert.ok(performance.now() - started < 6000, 'test SFU did not start');
    await delay(50);
  }
  const target = path.resolve(__dirname, '..', 'native', 'voice', process.env.CARGO_TARGET_DIR || 'target',
    'x86_64-pc-windows-msvc', 'release');
  const room = 'receive-fallback-' + randomUUID();
  const pub = childProcess(t, path.join(target, 'examples', 'smoke_sender.exe'), [url, '8000'], ['pipe', 'pipe', 'inherit']);
  const line = once(createInterface({ input: pub.stdout }), 'line', { signal: AbortSignal.timeout(12000) });
  pub.stdin.write(jwt(room, 'speaker', true) + '\n');
  assert.match((await line)[0], /^TR_/);

  const work = mkdtempSync(path.join(tmpdir(), 'vr-browser-receive-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const endpoints = path.join(work, 'outputs.json');
  writeFileSync(endpoints, JSON.stringify([{ id: 'test-output:healthy', name: 'Lab', isDefault: true }]));
  const browser = await chromium.launch({ executablePath: process.env.VR_VOICE_TEST_CHROMIUM || undefined,
    args: [LOOPBACK_ICE_ARG, '--use-fake-device-for-media-stream', '--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const channels = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, handler) => channels.set(channel, handler);
  const window = new EventEmitter();
  const webContents = new EventEmitter();
  window.webContents = webContents;
  webContents.isDestroyed = () => false;
  let delivery = Promise.resolve();
  const frame = {
    origin, url: origin,
    send(channel, payload) {
      assert.equal(channel, 'desktop-native-voice:event');
      delivery = delivery.then(() => page.evaluate((event) => window.receiveFixture.event(event), payload))
        .catch(err => { errors.push(err.message); });
    }
  };
  webContents.mainFrame = frame;
  let native;
  let rendering = false;
  const ipc = createNativeVoiceIpc({
    ipcMain, trustedOrigin: origin, isTrustedFrame: candidate => candidate === frame,
    mediaOrigins: 'wss://receive.example',
    async startNativeVoice({ callScoped }) {
      native = new VoiceSession(path.join(target, 'voiceroom-voice.exe'), { callScoped,
        spawnChild(exe, args, opts) {
          return spawn(exe, args, { ...opts, env: { ...process.env, VR_VOICE_TEST_ENDPOINTS: endpoints,
            VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1' } });
        }
      });
      native.on('event', (frame) => {
        if (frame.kind === 'stats' && frame.payload.renderPulls > 0) rendering = true;
      });
      const send = native.request.bind(native);
      native.request = (kind, input, ...args) =>
        send(kind, kind === 'join' ? { ...input, url } : input, ...args);
      await native.start();
      return native;
    },
    stopNativeVoice() { return native?.stop(); }
  });
  ipc.configure();
  ipc.attachWindow(window);
  t.after(() => ipc.stopForQuit());
  await page.exposeFunction('fixtureIpc', (method, ...args) =>
    channels.get('desktop-native-voice:' + method)({ sender: webContents, senderFrame: frame }, ...args));
  await page.goto(origin);
  const identity = 'receiver';
  await page.evaluate(args => window.receiveFixture.start(args), {
    url, token: jwt(room, identity, false), identity,
    admission: { version: 1, ok: true, room, identity: identity + '#voice.fixture',
      expiresAt: Date.now() + 120000, ttlSeconds: 120, token: jwt(room, identity + '#voice.fixture', false),
      url: 'wss://receive.example' }
  });
  const activate = async () => {
    await page.waitForFunction(() => window.receiveFixture.sample(), undefined, { timeout: 8000 });
    await page.evaluate(() => window.receiveFixture.activate());
    await page.waitForFunction(() => window.receiveFixture.nativeActive(), undefined, { timeout: 9000 });
    assert.equal(await page.evaluate(() => window.receiveFixture.sample()), null, 'browser still audible after handoff');
    const deadline = performance.now() + 4000;
    while (!rendering) {
      assert.ok(performance.now() < deadline, 'native render callbacks never advanced');
      await delay(20);
    }
  };
  const close = async () => {
    if (errors.length) t.diagnostic(errors.join('\n'));
    await page.evaluate(() => window.receiveFixture.close()).catch(() => {});
  };
  return { activate, close, endpoints, errors, page, server };
}

const skip = !(livekit && webRepo) && 'set VR_VOICE_TEST_LIVEKIT and VR_VOICE_TEST_WEB for the cross-repo receive fixture';

test('an output outage restores an active Chromium microphone playback element with decoded audio within two seconds', {
  skip,
  timeout: 50000
}, async (t) => {
  const { activate, close, endpoints, errors, page } = await receiveScenario(t, 19084);
  try {
    await activate();
    writeFileSync(endpoints + '.next', '[]');
    renameSync(endpoints + '.next', endpoints);
    const result = await page.waitForFunction(() => {
      const sample = window.receiveFixture.sample();
      return sample?.delayMs > 0 && sample.delayMs;
    }, undefined, { timeout: 7000, polling: 10 });
    const elapsed = await result.jsonValue();
    assert.ok(elapsed <= 2000, 'decoded Chromium playback resumed after ' + elapsed + ' ms');
    assert.equal((await page.evaluate(() => window.receiveFixture.telemetry())).fallback, 'unsupported_output');
    t.diagnostic('Effective-output loss to decoded Chromium playback: ' + Math.round(elapsed) + ' ms');
  } finally {
    await close();
  }
  assert.deepEqual(errors, []);
});

// The order a real cut arrives in: packets stop at once while WebRTC goes on
// producing concealment samples, the helper reports `reconnecting` about 15 s
// later, and only then, about 6 s on, do the samples stop as well.
test('a real media and signal outage falls back as a lost transport and Chromium plays again after it', {
  skip: skip || (process.platform !== 'win32' && 'suspends the server with the Windows kernel'),
  timeout: 100000
}, async (t) => {
  const { activate, close, errors, page, server } = await receiveScenario(t, 19088);
  const network = await freezer(t, server.pid);
  try {
    await activate();
    await network.freeze();
    const frozen = performance.now();
    await page.waitForFunction(() => window.receiveFixture.telemetry()?.fallback, undefined, { timeout: 35000 });
    t.diagnostic('Outage to fallback: ' + Math.round(performance.now() - frozen) + ' ms');
    assert.equal((await page.evaluate(() => window.receiveFixture.telemetry())).fallback, 'transport_disconnected');
    await page.waitForFunction(() => !window.receiveFixture.nativeActive(), undefined, { timeout: 2000 });
    await network.thaw();
    await page.waitForFunction(() => window.receiveFixture.sample(), undefined, { timeout: 25000, polling: 100 });
  } finally {
    await network.thaw();
    await close();
  }
  assert.deepEqual(errors, []);
});
