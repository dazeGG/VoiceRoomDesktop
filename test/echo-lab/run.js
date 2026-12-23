'use strict';

// End-to-end echo measurement: real helper, pinned SFU, Chromium far end and
// observer, speech fed to the virtual microphone. Needs the receive-test helper.
//   VR_VOICE_TEST_LIVEKIT, VR_VOICE_TEST_WEB, VR_VOICE_TEST_OWNER_HELPER
//   VR_ECHO_LAB_STIMULUS  directory written by stimulus.js
//   VR_ECHO_LAB_MATRIX    JSON file: a list of runs, see matrix.js
//   VR_ECHO_LAB_OUT       where each run's records are kept
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { cpus, tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { jwt, startLiveKit, LOOPBACK_ICE_ARG } = require('../fixtures/native-voice-livekit');
const { ownerControl } = require('../fixtures/native-voice-owner-control');
const { voiceFixtureOptions } = require('../fixtures/voice-fixture-options');

const {
  VR_VOICE_TEST_LIVEKIT: livekit, VR_VOICE_TEST_WEB: web, VR_VOICE_TEST_OWNER_HELPER: helper,
  VR_ECHO_LAB_STIMULUS: stimulus, VR_ECHO_LAB_MATRIX: matrixFile, VR_ECHO_LAB_OUT: out
} = process.env;
const PORT = 19620;

// Echo level relative to the near-end voice, from the stimulus levels.
function echoGain(run) {
  const schedule = JSON.parse(readFileSync(path.join(stimulus, 'schedule.json')));
  const gain = 10 ** ((schedule.nearDbfs - schedule.farDbfs + run.level) / 20);
  return run.case === 'both' ? gain / Math.SQRT2 : gain;
}

function busy(t) {
  const workers = cpus().map(() => spawn(process.execPath, ['-e', 'for(;;){}'], { stdio: 'ignore', windowsHide: true }));
  const stop = () => workers.forEach(worker => worker.kill());
  t.after(stop);
  return stop;
}

test('echo lab', {
  timeout: 3 * 3600000, skip: !(livekit && web && helper && stimulus && matrixFile && out) && 'echo measurement is opt-in'
}, async t => {
  const fromWeb = createRequire(path.resolve(web, 'package.json'));
  const app = await fromWeb('esbuild').build({
    stdin: { contents: readFileSync(path.join(__dirname, 'browser.mjs'), 'utf8'), resolveDir: web },
    bundle: true, format: 'iife', platform: 'browser', write: false, ...voiceFixtureOptions(web)
  });
  const server = startLiveKit(t, livekit, PORT);
  const url = 'ws://127.0.0.1:' + PORT, http = 'http://127.0.0.1:' + PORT;
  const startedAt = Date.now();
  while (!(await fetch(http).then(r => r.ok, () => false))) {
    assert.equal(server.exitCode, null);
    assert.ok(Date.now() - startedAt < 30000, 'local SFU startup timed out');
    await delay(50);
  }
  const admin = new (fromWeb('livekit-server-sdk').RoomServiceClient)(http, 'devkey', 'secret');
  const site = createServer((req, res) => {
    const name = req.url.split('?')[0];
    if (name === '/desktop-audio-source.worklet.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(readFileSync(path.join(web, 'packages/call/assets/desktop-audio-source.worklet.js')));
    }
    if (name.startsWith('/stimulus/')) return res.end(readFileSync(path.join(stimulus, path.basename(name))));
    res.end('<!doctype html><body>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  let current;
  const channel = new (fromWeb('ws').WebSocketServer)({ server: site, path: '/test-playout', maxPayload: 3844 });
  t.after(() => { for (const client of channel.clients) client.terminate(); channel.close(); });
  channel.on('connection', socket => socket.on('message', async data => {
    const sequence = data.readUInt32LE();
    const ack = current && await current.command('owner-playout', { sequence }, data.subarray(4)).catch(() => null);
    socket.send(JSON.stringify({ sequence, accepted: ack?.command === 'owner-playout' && ack.data !== undefined }));
  }));
  const { chromium } = fromWeb('playwright');
  const browser = await chromium.launch({ executablePath: process.env.VR_VOICE_TEST_CHROMIUM || undefined,
    args: [LOOPBACK_ICE_ARG, '--use-fake-device-for-media-stream', '--disable-audio-output', '--mute-audio',
      '--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());

  async function measure(t, run) {
    const dir = path.join(out, run.name);
    if (existsSync(path.join(dir, 'meta.json'))) return t.skip('already measured');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const work = mkdtempSync(path.join(tmpdir(), 'vr-echo-'));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto('http://127.0.0.1:' + site.address().port);
    await page.addScriptTag({ path: path.join(path.dirname(fromWeb.resolve('livekit-client')), 'livekit-client.umd.js') });
    await page.addScriptTag({ content: app.outputFiles[0].text });
    const room = 'echo-' + randomUUID();
    const screen = run.case !== 'mic';
    const micSid = await page.evaluate(args => window.echoLab.connect(args), {
      url, screen, farToken: jwt(room, 'farvoice1', true, 600), viewerToken: jwt(room, 'display01', false, 600),
      observerToken: jwt(room, 'observer01', false, 600)
    });
    const control = current = ownerControl(t, helper, work, {
      echo: true, aecDisabled: run.variant === 'bypass',
      env: {
        VR_VOICE_TEST_ECHO_STIMULUS: path.join(stimulus, 'near.pcm'),
        VR_VOICE_TEST_ECHO_GAIN: String(echoGain(run)),
        VR_VOICE_TEST_ECHO_DELAY_MS: String(run.delayMs ?? 50),
        ...(run.jump && { VR_VOICE_TEST_ECHO_DELAY_JUMP: run.jump }),
        ...(run.variant === 'aec-only' && { VR_VOICE_TEST_AEC_ONLY: '1' }),
        VR_VOICE_TEST_DUMP_DIR: dir
      },
      outputs: [{ id: 'test-output:default', name: 'Silent test sink', isDefault: false }]
    });
    const identity = 'speaker01#owner.' + randomUUID().replaceAll('-', '');
    await control.waitFrame(f => f.kind === 'ready');
    const ok = async (kind, payload) => {
      const reply = await control.command(kind, payload);
      assert.ok(reply.data, kind + ' failed: ' + JSON.stringify(reply));
    };
    await ok('owner-join', { room, identity, generation: 'f'.repeat(32), url, tracks: [],
      token: jwt(room, identity, false, 600), muted: false });
    await ok('owner-processing', { noiseMode: 'browser', gain: 1, gateThreshold: 0 });
    // The mixed route is what carries browser audio; a lone native voice needs none.
    if (screen) await page.evaluate(() => window.echoLab.startRoute());
    await admin.updateParticipant(room, identity, { permission: { canSubscribe: true,
      canPublish: true, canPublishData: false, canPublishSources: [2] } });
    await ok('owner-arm', {});
    const mic = enabled => ok('owner-mic', { enabled, inputDevice: enabled ? 'test-input:echo' : null });
    // openAfter: join muted and first open the microphone while the far end talks.
    if (!run.openAfter) await mic(true);
    if (run.case !== 'screen') await ok('subscriptions', { tracks: [micSid] });
    await delay(1500);
    const stopLoad = run.load ? busy(t) : () => {};
    await page.evaluate(cues => window.echoLab.play(cues), run.case === 'both');
    const go = performance.now();
    const until = async seconds => delay(Math.max(0, go + seconds * 1000 - performance.now()));
    if (run.openAfter) {
      await until(run.openAfter);
      await mic(true);
    }
    for (const action of run.actions ?? []) {
      await until(action.at);
      if (action.kind === 'mute') await mic(false);
      else if (action.kind === 'unmute') await mic(true);
      else await ok('update', { outputDevice: action.kind });
    }
    await until(48);
    stopLoad();
    const faults = control.frames.filter(f => f.kind === 'fault').map(f => f.payload.code);
    await mic(false);
    const result = await page.evaluate(() => window.echoLab.stop());
    current = null;
    await control.command('shutdown', {});
    await control.exit;
    writeFileSync(path.join(dir, 'observer.pcm'), Buffer.from(result.pcm, 'base64'));
    writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...run, echoGain: echoGain(run),
      fault: result.fault, helperFaults: faults }, null, 1));
    assert.deepEqual([result.fault, faults], [false, []]);
  }

  for (const run of JSON.parse(readFileSync(matrixFile))) {
    await t.test(run.name, { timeout: 120000 }, t => measure(t, run));
  }
});
