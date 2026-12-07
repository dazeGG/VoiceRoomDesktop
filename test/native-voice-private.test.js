'use strict';

const assert = require('node:assert/strict');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { VoiceSession } = require('../electron/native/voice');
const { startNativeCallAgreement } = require('../electron/native/private-agreement.cjs');
const { isPrivateCommand, isPrivateSnapshot } = require('../electron/native/voice-private');
const { jwt, startLiveKit, LOOPBACK_ICE_ARG } = require('./fixtures/native-voice-livekit');

const hex = () => randomBytes(16).toString('hex');
const seat = () => 'c-' + hex();
const endpoint = 'test-input:tone';
const server = process.env.VR_VOICE_TEST_LIVEKIT;
const webRepo = process.env.VR_VOICE_TEST_WEB;
const helper = process.env.VR_PRIVATE_TEST_HELPER || path.resolve(__dirname, '../native/voice', process.env.CARGO_TARGET_DIR || 'target',
  'x86_64-pc-windows-msvc/release/voiceroom-voice.exe');

function admission(url, room, callId, localPeer, peer, browser = false) {
  const generation = hex();
  const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const data = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({
    iss: 'devkey', sub: localPeer, exp: Math.floor(Date.now() / 1000) + 180,
    attributes: { 'vr.private.call': callId, 'vr.private.generation': generation, 'vr.private.peer': peer },
    video: { roomJoin: true, room, canPublish: browser, canSubscribe: true, canPublishData: false,
      canPublishSources: browser ? ['microphone'] : [], canUpdateOwnMetadata: true }
  });
  const token = data + '.' + createHmac('sha256', 'secret').update(data).digest('base64url');
  return { callId, room, generation, localPeer, peer, url, token, muted: true, tracks: [] };
}

test('packaged Electron private handshake matches the pinned web workspace', {
  skip: !webRepo && 'requires the sibling web workspace'
}, () => {
  execFileSync(process.execPath, [path.join(__dirname, '../scripts/build-private-agreement.js'), '--check'], { windowsHide: true });
});

test('private mode requires the exact signed call, roster peer, generation and trusted SFU', () => {
  const url = 'wss://sfu.invalid';
  const p = admission(url, 'friend', randomUUID(), seat(), seat());
  const check = changes => isPrivateCommand('private-join', { ...p, ...changes }, new Set([url]));
  assert.equal(check({}), true);
  for (const change of [{ callId: randomUUID() }, { peer: seat() }, { localPeer: seat() }, { generation: hex() },
    { url: 'wss://untrusted.invalid' }, { room: 'main' }, { tracks: ['TR_injected'] }, { muted: false }]) {
    assert.equal(check(change), false);
  }
  const state = JSON.stringify({ v: 1, sid: hex(), red: false });
  assert.equal(isPrivateSnapshot({ peer: p.peer, state }), true);
  assert.equal(isPrivateSnapshot({ peer: p.peer, state, token: p.token }), false);
  assert.equal(isPrivateSnapshot({ peer: p.peer, state: JSON.stringify({ v: 1, sid: hex(), red: false, extra: 1 }) }), false);
  assert.equal(isPrivateCommand('private-key', { index: 16, key: new Uint8Array(32), state }), false);
});

async function until(check, label, timeout = 12000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    assert.ok(Date.now() < end, label);
    await delay(50);
  }
}

async function startPeer(t, input, endpoints, inputs, toneHz = 400) {
  let peaks = 0, tones = 0, authenticated = 0, packets = 0;
  let mixPeak = 0;
  let media;
  const session = new VoiceSession(helper, {
    privateV1: true,
    privateOrigins: [new URL(input.url).origin],
    spawnChild(exe, args, options) {
      const child = spawn(exe, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, TOKIO_WORKER_THREADS: '2', VR_VOICE_TEST_ENDPOINTS: endpoints,
          VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1', VR_VOICE_TEST_INPUTS: inputs, VR_VOICE_TEST_PRIVATE_TONE_HZ: String(toneHz) } });
      createInterface({ input: child.stderr }).on('line', line => {
        if (line === 'voice-test private authenticated') authenticated++;
        if (line === 'voice-test private tone') tones++;
        const match = /^voice-test source \d+ (\d+) (\d+)$/.exec(line);
        if (match && Number(match[2]) > 200) peaks++;
        if (line.startsWith('voice-test mix ')) mixPeak = Math.max(mixPeak, Number(line.slice(15)));
      });
      return child;
    }
  });
  session.on('event', frame => {
    if (frame.kind === 'owner-media') media = frame.payload;
    if (frame.kind === 'stats') packets = frame.payload.packetsReceived;
  });
  t.after(() => session.stop());
  await session.start();
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const admin = new (fromWeb('livekit-server-sdk').RoomServiceClient)(input.url.replace('ws:', 'http:'), 'devkey', 'secret');
  const activate = () => admin.updateParticipant(input.room, input.localPeer, { permission: {
    canSubscribe: true, canPublish: true, canPublishSources: [2], canPublishData: false, canUpdateMetadata: true
  } });
  const receipt = await session.request('private-join', input);
  assert.equal(receipt.identity, input.localPeer);
  await assert.rejects(session.request('owner-arm'), { code: 'private-agreement' });
  await assert.rejects(session.request('owner-mic', { enabled: true, inputDevice: endpoint }), { code: 'private-agreement' });
  const port = {
    snapshot: () => session.request('private-snapshot'),
    publish: state => session.request('private-attribute', { state }),
    install: key => session.request('private-key', key).catch(error => {
      t.diagnostic('native private-key rejection: ' + error.code); throw error;
    }),
    close: () => session.stop(),
    onPeer(listener) {
      const notify = f => { if (f.kind === 'private-peer') listener(f.payload); };
      session.on('event', notify);
      return () => session.off('event', notify);
    }
  };
  return { session, port, activate, peaks: () => peaks, tones: () => tones, authenticated: () => authenticated, packets: () => packets,
    takeMixPeak: () => { const peak = mixPeak; mixPeak = 0; return peak; },
    track: () => media?.peers.find(p => p.identity === input.peer)?.tracks.find(v => v.source === 'microphone')?.sid };
}

test('two private helpers agree over SFU attributes, gate first capture, and decode the synthetic peer after rotation', {
  skip: !(server && webRepo) && 'requires receive-test build, pinned SFU and sibling web workspace', timeout: 90000
}, async t => {
  const port = 19484;
  const url = 'ws://127.0.0.1:' + port;
  const sfu = startLiveKit(t, server, port);
  await until(() => { assert.equal(sfu.exitCode, null); return fetch('http://127.0.0.1:' + port).then(r => r.ok, () => false); }, 'SFU startup', 30000);
  const dir = await mkdtemp(path.join(tmpdir(), 'vr-private-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const endpoints = path.join(dir, 'outputs.json'), inputs = path.join(dir, 'inputs.json');
  await writeFile(endpoints, JSON.stringify([{ id: 'test-output:private', name: 'fixture', isDefault: true }]));
  await writeFile(inputs, JSON.stringify([{ id: endpoint, name: 'fixture', isDefault: true }]));
  const callId = randomUUID(), room = 'private-' + callId, a = seat(), b = seat();
  const alice = await startPeer(t, admission(url, room, callId, a, b), endpoints, inputs);
  const bob = await startPeer(t, admission(url, room, callId, b, a), endpoints, inputs);
  const events = [];
  let repairKey;
  function agree(client, role, peer) {
    // The test rotates the responder's ephemeral agreement on the same connection.
    const port = { ...client.port, close() {} };
    if (client === bob && events.length === 0) {
      port.install = async input => {
        const key = Buffer.from(input.key);
        repairKey = async () => {
          try { await client.port.install({ ...input, key }); } finally { key.fill(0); }
        };
        // Isolate decryption from subscription and transport. Both peers have an installed key,
        // but the first interval deliberately uses different secrets at the same ring index.
        const wrong = randomBytes(32);
        try { await client.port.install({ ...input, key: wrong }); } finally { wrong.fill(0); }
      };
    }
    return startNativeCallAgreement({ port, role, peer, callId, current: () => true,
      onSecured: code => events.push({ role, code }), onFailure: reason => events.push({ failure: reason }) });
  }
  const init = agree(alice, 'initiator', b);
  let responder = agree(bob, 'responder', a);
  t.after(() => { init.stop(); responder.stop(); });
  for (let round = 0; round < 2; round++) {
    await until(() => events.length >= (round + 1) * 2, 'two key confirmations');
    const codes = events.slice(round * 2);
    assert.ok(codes.every(c => c.code?.length === 4) && codes[0].role !== codes[1].role);
    assert.deepEqual(codes[0].code, codes[1].code);
    if (round === 0) {
      await assert.rejects(alice.session.request('owner-arm'), { code: 'private-agreement' });
      await assert.rejects(alice.session.request('owner-mic', { enabled: true, inputDevice: endpoint }), { code: 'private-agreement' });
      assert.equal(bob.track(), undefined);
      await Promise.all([alice.activate(), bob.activate()]);
    }
    await Promise.all([alice, bob].map(client => client.session.request('owner-arm')));
    if (round === 1) {
      // The private helper must render browser-only PCM before subscribing to
      // the encrypted peer microphone, and tear it down before reusing a view.
      const { session } = alice;
      assert.equal(session.capabilities.privatePlayoutVersion, 1);
      await session.request('update', { tracks: [], muted: false, masterVolume: 0.5 });
      await session.request('private-playout', { sequence: 1, pcm: new Int16Array(1920) });
      const block = Int16Array.from({ length: 1920 }, (_v, i) => (Math.floor(i / 2) % 80 < 40 ? 6000 : -6000));
      alice.takeMixPeak();
      await session.request('private-playout', { sequence: 2, pcm: block });
      let heard = 0;
      await until(() => (heard = Math.max(heard, alice.takeMixPeak())) > 200, 'private browser PCM rendered');
      assert.ok(heard <= 3000, 'private browser playout applies native master gain exactly once');
      await session.request('update', { muted: true });
      await delay(100);
      alice.takeMixPeak();
      await session.request('private-playout', { sequence: 3, pcm: block });
      await delay(100);
      assert.equal(alice.takeMixPeak(), 0, 'deafen drops private browser PCM');
      await session.request('private-playout-stop');
      await session.request('private-playout', { sequence: 1, pcm: new Int16Array(1920) });
      await session.request('private-playout-stop');
      await session.request('update', { masterVolume: 1 });
    }
    await until(() => alice.track() && bob.track(), 'peer microphones discovered');
    for (const client of [alice, bob]) {
      await client.session.request('update', { tracks: [client.track()], muted: false });
      // Only a test helper advertises the synthetic input; never use a real capture endpoint.
      assert.ok((await client.session.request('list-inputs')).inputs.some(input => input.id === endpoint));
      await client.session.request('owner-mic', { enabled: true, inputDevice: endpoint });
    }
    if (round === 0) {
      await until(() => alice.packets() >= 15 && bob.packets() >= 15, 'both receivers got RTP under the wrong key');
      assert.equal(alice.authenticated(), 0, 'incorrect key authenticated native media');
      assert.equal(bob.authenticated(), 0, 'incorrect key authenticated native media');
      assert.equal(alice.tones(), 0, 'incorrect key decoded the synthetic tone before output gain');
      assert.equal(bob.tones(), 0, 'incorrect key decoded the synthetic tone before output gain');
      assert.equal(alice.peaks(), 0, 'incorrect key decoded native media');
      assert.equal(bob.peaks(), 0, 'incorrect key decoded native media');
      await repairKey();
      await bob.session.request('update', { tracks: [bob.track()], muted: false });
      await bob.session.request('owner-mic', { enabled: true, inputDevice: endpoint });
    }
    const before = [alice.peaks(), bob.peaks()];
    const toneBefore = [alice.tones(), bob.tones()];
    await until(() => alice.peaks() > before[0] + 15 && bob.peaks() > before[1] + 15 &&
      alice.tones() > toneBefore[0] + 15 && bob.tones() > toneBefore[1] + 15,
      'both native receivers decoded the synthetic source for rotation ' + round).catch(error => {
      t.diagnostic('decoded blocks=' + [alice.peaks(), bob.peaks()].join('/') + ', baseline=' + before.join('/') +
        ', received packets=' + [alice.packets(), bob.packets()].join('/'));
      throw error;
    });
    assert.ok(alice.authenticated() >= round + 1 && bob.authenticated() >= round + 1, 'both peers authenticated the current key');
    if (!round) {
      responder.stop();
      responder = agree(bob, 'responder', a);
    }
  }
});

test('private helper and browser derive matching emoji and decode each other on a local SFU', {
  skip: !(server && webRepo) && 'requires receive-test build, pinned SFU and sibling web workspace', timeout: 150000
}, async t => {
  const { createServer } = require('node:http');
  const { once } = require('node:events');
  const { readFile } = require('node:fs/promises');
  const { browserPrivatePeer } = require('./fixtures/native-private-browser');
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const mobile = process.env.VR_PRIVATE_ANDROID_SERIAL;
  const echoTrial = !mobile && process.env.VR_PRIVATE_TEST_PLAYOUT_AEC;
  const port = mobile ? 19504 : 19484, httpPort = mobile ? 19511 : 19491;
  const url = 'ws://127.0.0.1:' + port;
  const origin = 'http://127.0.0.1:' + httpPort;
  const callId = randomUUID(), room = 'private-' + callId, a = seat(), b = seat();
  const sdk = path.dirname(fromWeb.resolve('livekit-client'));
  const bundle = (name, format, globalName) => fromWeb('esbuild').build({ entryPoints: [
    path.join(webRepo, 'packages/call/src/engine/e2ee/' + name + '.ts')
  ], bundle: true, write: false, format, globalName, target: 'es2022' }).then(r => Buffer.from(r.outputFiles[0].contents));
  const sfu = startLiveKit(t, server, port);
  await until(() => { assert.equal(sfu.exitCode, null); return fetch('http://127.0.0.1:' + port).then(r => r.ok, () => false); }, 'SFU startup', 30000);
  const dir = await mkdtemp(path.join(tmpdir(), 'vr-private-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const endpoints = path.join(dir, 'outputs.json'), inputs = path.join(dir, 'inputs.json');
  const input = echoTrial ? 'test-input:echo' : endpoint;
  await writeFile(endpoints, JSON.stringify([{ id: echoTrial ? 'test-output:echo' : 'test-output:private',
    name: 'fixture', isDefault: true }]));
  await writeFile(inputs, JSON.stringify([{ id: input, name: 'fixture', isDefault: true }]));
  const native = await startPeer(t, admission(url, room, callId, a, b), endpoints, inputs, 620);
  let code, failure, phase = 'start';
  const remote = { started: false, connected: false, decoded: false };
  let pageLoaded = false;
  const assets = new Map([
    ['/sdk.js', await readFile(path.join(sdk, 'livekit-client.umd.js'))],
    ['/worker.js', await readFile(path.join(sdk, 'livekit-client.e2ee.worker.js'))],
    ['/agreement.js', await bundle('key-agreement', 'iife', 'CallAgreement')]
  ]);
  for (const [asset, bytes] of assets) assets.set(asset, require('node:zlib').gzipSync(bytes));
  const pagePath = '/fixture/' + randomUUID() + '/';
  const config = { callId, peer: a, url, pagePath, token: admission(url, room, callId, b, a, true).token, measureEcho: !!echoTrial,
    emulatorIcePorts: mobile ? [port + 1, port + 2] : [] };
  const html = '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body style="height:100vh">' +
    '<script src="/sdk.js"></script><script src="/agreement.js"></script><script>(' + browserPrivatePeer + ')(' +
    JSON.stringify(config) + ').catch(e=>fetch(' + JSON.stringify(pagePath + 'result') + ',{method:"POST",body:JSON.stringify({failure:e.name})}));</script>';
  const site = createServer((req, res) => {
    res.setHeader('cache-control', 'no-store');
    if (req.url === '/wire') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body>');
    if (req.url === pagePath + 'phase') return res.end(phase);
    if (req.url === pagePath) {
      pageLoaded = true;
      return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    }
    if (assets.has(req.url)) return res.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'gzip' }).end(assets.get(req.url));
    if (req.url === pagePath + 'result' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { if (body.length < 1024) body += chunk; });
      req.on('end', () => {
        try {
          const value = JSON.parse(body);
          for (const field of ['started', 'connected', 'closed', 'decoded', 'code', 'failure', 'subscribed', 'toneRatio', 'index',
            'round', 'rx', 'nearEnergy', 'remoteEchoEnergy', 'echoEnergy']) if (Object.hasOwn(value, field)) remote[field] = value[field];
        } catch { failure = 'invalid-fixture-report'; }
        res.end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  site.listen(httpPort, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  const chromium = await fromWeb('playwright').chromium.launch({
    args: [LOOPBACK_ICE_ARG, '--mute-audio', '--autoplay-policy=no-user-gesture-required']
  });
  t.after(() => chromium.close());
  const wire = await chromium.newPage();
  await wire.goto(origin + '/wire');
  await wire.addScriptTag({ url: origin + '/sdk.js' });
  await wire.evaluate(require('./fixtures/native-encrypted-observer').connectObserver, {
    url, token: jwt(room, 'frame-observer', false), keys: [], inspectFrames: true, onlyPeer: a
  });
  const inspected = {
    ...native.port,
    install(input) {
      // The independent receiver authenticates the native codec frames after SRTP termination.
      const bytes = Array.from(input.key);
      const observe = wire.evaluate(({ bytes, index }) => window.installKey(bytes, index), { bytes, index: input.index });
      return Promise.all([native.port.install(input), observe]).finally(() => bytes.fill(0)).then(() => {});
    }
  };
  let click;
  if (mobile) {
    // The launcher may own the exact loopback mappings for the lifetime of a read-only emulator.
    assert.match(mobile, /^(?:emulator-\d+|127\.0\.0\.1:\d+)$/);
    const adbPort = process.env.VR_PRIVATE_ADB_PORT ? ['-P', process.env.VR_PRIVATE_ADB_PORT] : [];
    const adb = async args => (await promisify(execFile)('adb', [...adbPort, '-s', mobile, ...args],
      { windowsHide: true, encoding: 'utf8', timeout: 30000 })).stdout.trim();
    assert.equal(await adb(['shell', 'getprop', 'ro.kernel.qemu']), '1');
    const mappings = (await adb(['reverse', '--list'])).split(/\r?\n/).map(line => line.trim().split(/\s+/));
    for (const p of [httpPort, port]) {
      const existing = mappings.find(([, device]) => device === 'tcp:' + p);
      if (existing) { assert.equal(existing[2], 'tcp:' + p); continue; }
      await adb(['reverse', '--no-rebind', 'tcp:' + p, 'tcp:' + p]);
      t.after(() => adb(['reverse', '--remove', 'tcp:' + p]));
    }
    await adb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
    await adb(['shell', 'wm', 'dismiss-keyguard']);
    await adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', origin + pagePath, '-p', 'org.mozilla.firefox']);
    click = () => adb(['shell', 'input', 'tap', '400', '600']);
  } else {
    const page = await chromium.newPage();
    await page.goto(origin + pagePath);
    click = () => page.locator('body').click();
  }
  await until(() => remote.started || remote.failure, 'browser loaded fixture', mobile ? 60000 : 12000).catch(error => {
    t.diagnostic('browser requested current fixture page=' + pageLoaded); throw error;
  });
  assert.equal(remote.failure, undefined);
  await click();
  await until(() => remote.connected || remote.failure, 'browser joined SFU', mobile ? 30000 : 12000);
  assert.equal(remote.failure, undefined);
  const agreement = startNativeCallAgreement({ port: inspected, role: 'initiator', peer: b, callId,
    current: () => true, onFailure: reason => { failure = reason; }, onSecured: c => { code = c; } });
  t.after(() => agreement.stop());
  for (let round = 0; round < (echoTrial ? 1 : 2); round++) {
    await until(() => (code && remote.code && remote.index === round) || failure || remote.failure,
      'both agreements complete for rotation ' + round, mobile ? 30000 : 12000);
    assert.equal(failure, undefined, 'native agreement for rotation ' + round);
    assert.equal(remote.failure, undefined);
    assert.deepEqual(code, remote.code);
    if (round === 0) {
      if (echoTrial) await native.session.request('owner-processing', { noiseMode: 'off', gain: 1, gateThreshold: 0 });
      await native.activate();
    }
    await native.session.request('owner-arm');
    await until(() => native.track(), 'browser synthetic publication');
    await native.session.request('update', { tracks: [native.track()], muted: false });
    assert.ok((await native.session.request('list-inputs')).inputs.some(item => item.id === input));
    const before = native.peaks(), toneBefore = native.tones();
    await native.session.request('owner-mic', { enabled: true, inputDevice: input });
    await until(() => (echoTrial ? remote.nearEnergy > 1e-6 : remote.decoded) && remote.round === round,
      'browser decoded native 400 Hz tone for rotation ' + round,
      mobile ? 30000 : 12000).catch(async error => {
      const observed = await wire.evaluate(() => window.observations);
      t.diagnostic('rx=' + remote.rx + ', subscribed=' + (remote.subscribed === true) + ', tonePercent=' + remote.toneRatio +
        ', nativeDecodedBlocks=' + native.peaks() + ', authenticated=' + observed.counts.join('/') + ', invalid=' + observed.invalid);
      throw error;
    });
    await until(() => native.peaks() > before + 15 && native.tones() > toneBefore + 15, 'native decoded browser oscillator');
    assert.ok(native.authenticated() >= round + 1, 'native receiver authenticated the current browser key');
    await wire.waitForFunction(i => window.observations.counts[i] >= 15, round, { timeout: 10000 });
    assert.equal(await wire.evaluate(() => window.observations.invalid), 0);
    if (echoTrial && round === 0) {
      await native.session.request('private-playout', { sequence: 1, pcm: new Int16Array(1920) });
      const start = performance.now();
      let near = 0, remoteEcho = 0, echo = 0;
      for (let block = 0; block < 650; block++) {
        await delay(Math.max(0, start + block * 20 - performance.now()));
        const pcm = new Int16Array(1920);
        for (let i = 0; i < 960; i++) {
          const time = (block * 960 + i) / 48000;
          const sample = 6500 * (0.65 + 0.35 * Math.sin(2 * Math.PI * 3 * time)) *
            (Math.sin(2 * Math.PI * 1670 * time + 5 * Math.sin(2 * Math.PI * 9 * time)) +
              0.3 * Math.sin(2 * Math.PI * 2470 * time + 14 * Math.sin(2 * Math.PI * 12 * time)));
          pcm[2 * i] = pcm[2 * i + 1] = Math.round(sample);
        }
        await native.session.request('private-playout', { sequence: block + 2, pcm });
        if (block > 490 && block % 13 === 0) {
          near += remote.nearEnergy || 0;
          remoteEcho += remote.remoteEchoEnergy || 0;
          echo += remote.echoEnergy || 0;
        }
      }
      await native.session.request('private-playout-stop');
      t.diagnostic('Private encrypted observer ' + echoTrial + ' near ' + near +
        ', remote mic echo ' + remoteEcho + ', private playout echo ' + echo);
      assert.ok(near > 1e-6, 'private near end reaches the authenticated receiver');
      const report = process.env.VR_PRIVATE_TEST_PLAYOUT_AEC_REPORT;
      if (echoTrial === 'bypass') {
        assert.ok(echo / near > 0.02, 'private browser PCM drove the virtual ADMs');
        assert.ok(remoteEcho / near > 0.02, 'encrypted peer mic drove the same virtual ADMs');
        if (report) await writeFile(report, JSON.stringify({ near, remoteEcho, echo }));
      } else {
        assert.ok(report, 'requires the paired bypass report');
        const bypass = JSON.parse(await readFile(report, 'utf8'));
        const attenuation = 10 * Math.log10((bypass.echo / bypass.near) / (echo / near));
        const remoteAttenuation = 10 * Math.log10((bypass.remoteEcho / bypass.near) / (remoteEcho / near));
        t.diagnostic('Private browser PCM normalized echo attenuation ' + attenuation.toFixed(1) + ' dB');
        t.diagnostic('Encrypted peer microphone normalized echo attenuation ' + remoteAttenuation.toFixed(1) + ' dB');
        assert.ok(near > bypass.near * 0.1 && attenuation > 6, 'preserve near end and suppress private browser echo by more than 6 dB');
        assert.ok(remoteAttenuation > 6, 'suppress the encrypted peer mic echo by more than 6 dB');
      }
    }
    code = undefined;
    if (!echoTrial) phase = 'rotate';
  }
  phase = 'downgrade';
  await until(() => failure, 'unsupported peer version closed native session');
  assert.equal(failure, 'unsupported');
  assert.equal(await native.session.stop(), true);
  phase = 'finish';
  await until(() => remote.closed, 'browser stopped the synthetic track, worker and SFU connection');
  t.diagnostic('Native and ' + (mobile ? 'Android Firefox' : 'Chromium') + ' matched four emoji and decoded bidirectional synthetic audio.');
});

test('a fresh private helper and canonical seat rejoin the original browser peer after confirmed cutoff', {
  skip: !(server && webRepo) && 'requires receive-test build, pinned SFU and sibling web workspace', timeout: 90000
}, async t => {
  const { once } = require('node:events');
  const { createServer } = require('node:http');
  const { readFile } = require('node:fs/promises');
  const { browserPrivatePeer } = require('./fixtures/native-private-browser');
  const { attachNativePrivateAgreement } = require('../electron/native/voice-private-agreement');
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const url = 'ws://127.0.0.1:19631';
  const sfu = startLiveKit(t, server, 19631);
  await until(() => { assert.equal(sfu.exitCode, null); return fetch('http://127.0.0.1:19631').then(r => r.ok, () => false); }, 'handoff SFU startup', 30000);
  const admin = new (fromWeb('livekit-server-sdk').RoomServiceClient)(url.replace('ws:', 'http:'), 'devkey', 'secret');
  const dir = await mkdtemp(path.join(tmpdir(), 'vr-private-rejoin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const endpoints = path.join(dir, 'outputs.json'), inputs = path.join(dir, 'inputs.json');
  await writeFile(endpoints, JSON.stringify([{ id: 'test-output:private', name: 'fixture', isDefault: true }]));
  await writeFile(inputs, JSON.stringify([{ id: endpoint, name: 'fixture', isDefault: true }]));
  const sdk = path.dirname(fromWeb.resolve('livekit-client'));
  const bundled = await fromWeb('esbuild').build({ entryPoints: [
    path.join(webRepo, 'packages/call/src/engine/e2ee/key-agreement.ts')
  ], bundle: true, write: false, format: 'iife', globalName: 'CallAgreement', target: 'es2022' });
  const assets = new Map([
    ['/sdk.js', await readFile(path.join(sdk, 'livekit-client.umd.js'))],
    ['/worker.js', await readFile(path.join(sdk, 'livekit-client.e2ee.worker.js'))],
    ['/agreement.js', Buffer.from(bundled.outputFiles[0].contents)]
  ]);
  const site = createServer((req, res) => {
    if (assets.has(req.url)) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(assets.get(req.url));
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' })
      .end('<!doctype html><body><script src="/sdk.js"></script><script src="/agreement.js"></script>');
    res.writeHead(404).end();
  });
  site.listen(19634, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  const chromium = await fromWeb('playwright').chromium.launch({
    args: [LOOPBACK_ICE_ARG, '--mute-audio', '--autoplay-policy=no-user-gesture-required']
  });
  t.after(() => chromium.close());
  const callId = randomUUID(), room = 'private-' + callId, browserIdentity = seat();
  const seats = [seat(), seat()];
  let previousInstance;
  for (const localPeer of seats) {
    const grant = admission(url, room, callId, localPeer, browserIdentity);
    const native = await startPeer(t, grant, endpoints, inputs);
    const page = await chromium.newPage();
    const remote = {};
    await page.route('**/result', async route => {
      Object.assign(remote, route.request().postDataJSON());
      await route.fulfill({ status: 200, body: '' });
    });
    await page.route('**/phase', route => route.fulfill({ body: 'start' }));
    await page.goto('http://127.0.0.1:19634/');
    await page.evaluate(browserPrivatePeer, {
      callId, peer: localPeer, url, token: admission(url, room, callId, browserIdentity, localPeer, true).token
    });
    await page.locator('body').click();
    const agreement = attachNativePrivateAgreement({
      callId, role: 'initiator', peer: browserIdentity, session: native.session, current: () => true,
      report() {}, close: () => native.session.stop()
    });
    t.after(() => agreement.stop());
    await until(() => remote.failure || agreement.status().phase === 'failed' ||
      (remote.code && agreement.status().phase === 'secured'), 'fresh browser/native agreement');
    assert.equal(remote.failure, undefined);
    assert.equal(agreement.status().phase, 'secured');
    assert.equal(remote.code.length, 4);
    assert.deepEqual(agreement.status().code, remote.code);
    const state = JSON.parse((await native.port.snapshot()).state);
    assert.ok(state.sid && state.sid !== previousInstance, 'fresh agreement instance after canonical-seat change');
    previousInstance = state.sid;
    await assert.rejects(native.session.request('owner-arm'), { code: 'private-agreement' });
    await native.activate();
    await native.session.request('owner-arm');
    await until(() => native.track(), 'encrypted oscillator publication');
    await native.session.request('update', { tracks: [native.track()], muted: false });
    assert.ok((await native.session.request('list-inputs')).inputs.some(input => input.id === endpoint));
    const before = native.peaks();
    await native.session.request('owner-mic', { enabled: true, inputDevice: endpoint });
    await until(() => remote.decoded && native.peaks() > before + 15, 'bidirectional encrypted media on this seat');
    await native.session.request('owner-mic', { enabled: false, inputDevice: endpoint });
    agreement.stop();
    await admin.removeParticipant(room, localPeer);
    assert.equal(await native.session.stop(), true, 'old process must close before a fresh admission');
    // The browser's grant binds its remote seat too. Retire that transport before reconnecting
    // the same browser identity with the newly authorized peer.
    await admin.removeParticipant(room, browserIdentity);
    await page.close();
    await until(async () => (await admin.listParticipants(room)).length === 0, 'old SFU participants left');
  }
});

test('private helper omits an ordinary clear microphone from its authenticated peer and negotiates RED off', {
  skip: !(server && webRepo) && 'requires receive-test build, pinned SFU and sibling web workspace', timeout: 60000
}, async t => {
  const { readFile } = require('node:fs/promises');
  const fromWeb = createRequire(path.resolve(webRepo, 'package.json'));
  const sdkDir = path.dirname(fromWeb.resolve('livekit-client'));
  const url = 'ws://127.0.0.1:19651';
  const sfu = startLiveKit(t, server, 19651);
  await until(() => { assert.equal(sfu.exitCode, null); return fetch('http://127.0.0.1:19651').then(r => r.ok, () => false); }, 'SFU startup', 30000);
  const dir = await mkdtemp(path.join(tmpdir(), 'vr-private-red-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const endpoints = path.join(dir, 'outputs.json'), inputs = path.join(dir, 'inputs.json');
  await writeFile(endpoints, JSON.stringify([{ id: 'test-output:private', name: 'fixture', isDefault: true }]));
  await writeFile(inputs, '[]');
  const callId = randomUUID(), room = 'private-' + callId, a = seat(), b = seat();
  const native = await startPeer(t, admission(url, room, callId, a, b), endpoints, inputs, 620);
  const chromium = await fromWeb('playwright').chromium.launch({
    args: [LOOPBACK_ICE_ARG, '--mute-audio', '--autoplay-policy=no-user-gesture-required']
  });
  t.after(() => chromium.close());
  const page = await chromium.newPage();
  const origin = 'http://127.0.0.1:19654/';
  const site = require('node:http').createServer((_req, res) =>
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body>Fixture</body>'));
  site.listen(19654, '127.0.0.1');
  await require('node:events').once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  await page.goto(origin);
  await page.addScriptTag({ path: path.join(sdkDir, 'livekit-client.umd.js') });
  const bundle = await fromWeb('esbuild').build({ entryPoints: [
    path.join(webRepo, 'packages/call/src/engine/e2ee/key-agreement.ts')
  ], bundle: true, write: false, format: 'iife', globalName: 'CallAgreement', target: 'es2022' });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(async ({ callId, peer, url, token, workerCode }) => {
    const sdk = window.LivekitClient;
    const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
    class Keys extends sdk.BaseKeyProvider {
      constructor() { super({ sharedKey: true, ratchetWindowSize: 0, failureTolerance: -1 }); }
      async install(bytes, index) { this.onSetEncryptionKey(await sdk.createKeyMaterialFromBuffer(bytes), undefined, index); }
    }
    const keys = new Keys();
    const room = new sdk.Room({ encryption: { keyProvider: keys, worker: new Worker(workerUrl) } });
    await room.setE2EEEnabled(false);
    await room.connect(url, token, { autoSubscribe: false });
    const audio = new AudioContext();
    await audio.resume();
    const oscillator = audio.createOscillator(), gain = audio.createGain(), target = audio.createMediaStreamDestination();
    gain.gain.value = 0.1;
    oscillator.frequency.value = 620;
    oscillator.connect(gain); gain.connect(target); oscillator.start();
    const state = window.fixture = {};
    let publication;
    const agreement = window.CallAgreement.startKeyAgreement({
      role: 'responder', callId, red: true, channel: {
        publish: raw => room.localParticipant.setAttributes({ 'vr.e2ee': raw }),
        read: () => room.remoteParticipants.get(peer)?.attributes['vr.e2ee'],
        subscribe(notify) {
          room.on(sdk.RoomEvent.ParticipantAttributesChanged, notify);
          return () => room.off(sdk.RoomEvent.ParticipantAttributesChanged, notify);
        }
      },
      async onKey({ key, index, code, peerRed }) {
        try { await keys.install(key, index); state.peerRed = peerRed; state.code = code; }
        finally { new Uint8Array(key).fill(0); }
      },
      onFailure: reason => { state.failure = reason; }
    });
    state.publish = async encrypted => {
      if (publication) await room.localParticipant.unpublishTrack(publication.track);
      await room.setE2EEEnabled(encrypted);
      publication = await room.localParticipant.publishTrack(target.stream.getAudioTracks()[0].clone(),
        { source: sdk.Track.Source.Microphone, red: state.peerRed });
      return { sid: publication.trackSid, encrypted: publication.isEncrypted };
    };
    state.packets = async () => {
      const stats = await publication.track.sender.getStats();
      return [...stats.values()].find(s => s.type === 'outbound-rtp' && s.kind === 'audio')?.packetsSent || 0;
    };
    state.close = async () => { agreement.stop(); oscillator.stop(); await room.disconnect(); await audio.close(); URL.revokeObjectURL(workerUrl); };
  }, { callId, peer: a, url, token: admission(url, room, callId, b, a, true).token,
    workerCode: await readFile(path.join(sdkDir, 'livekit-client.e2ee.worker.js'), 'utf8') });
  const agreement = require('../electron/native/voice-private-agreement').attachNativePrivateAgreement({
    callId, peer: b, role: 'initiator', session: native.session, current: () => true,
    report() {}, close: () => native.session.stop()
  });
  t.after(() => agreement.stop());
  await page.waitForFunction(() => window.fixture.code || window.fixture.failure);
  await until(() => agreement.status().phase !== 'agreeing', 'native agreement');
  assert.equal(agreement.status().phase, 'secured');
  assert.deepEqual(await page.evaluate(() => window.fixture.code), agreement.status().code);
  assert.equal(await page.evaluate(() => window.fixture.peerRed), false);
  assert.equal(JSON.parse((await native.port.snapshot()).state).red, true);
  await native.activate();
  await native.session.request('owner-arm');
  const clear = await page.evaluate(() => window.fixture.publish(false));
  assert.equal(clear.encrypted, false);
  const admin = new (fromWeb('livekit-server-sdk').RoomServiceClient)(url.replace('ws:', 'http:'), 'devkey', 'secret');
  const track = async (id, sid) => (await admin.getParticipant(room, id)).tracks.find(p => !sid || p.sid === sid);
  await until(() => track(a), 'SFU reported native microphone publication');
  await until(() => track(b, clear.sid), 'SFU reported ordinary browser microphone publication');
  assert.equal((await track(b, clear.sid)).encryption, 0);
  assert.equal((await track(a)).disableRed, true);
  await native.session.request('update', { tracks: [clear.sid], muted: false });
  const receiveStats = [];
  const observe = frame => { if (frame.kind === 'stats') receiveStats.push(frame.payload.packetsReceived); };
  native.session.on('event', observe);
  const baseline = await page.evaluate(() => window.fixture.packets());
  await page.waitForFunction(async start => (await window.fixture.packets()) >= start + 40, baseline);
  await until(() => receiveStats.length >= 2, 'two native receive intervals during ordinary RTP publication');
  native.session.off('event', observe);
  const media = await native.session.request('owner-snapshot');
  assert.deepEqual(media.peers.find(p => p.identity === b).tracks, []);
  assert.ok(receiveStats.every(count => count === 0));
  assert.equal(native.authenticated(), 0, 'ordinary packets never enter authenticated private decode');
  assert.equal(native.tones(), 0, 'the ordinary microphone tone never reaches the private decoder');
  assert.equal(native.peaks(), 0);
  const sealed = await page.evaluate(() => window.fixture.publish(true));
  assert.equal(sealed.encrypted, true);
  await until(() => native.track() === sealed.sid, 'GCM microphone visible on same connection');
  await until(() => track(b, sealed.sid), 'SFU reported sealed browser microphone publication');
  assert.equal((await track(b, sealed.sid)).disableRed, true);
  await native.session.request('update', { tracks: [sealed.sid], muted: false });
  await until(() => native.authenticated() > 0 && native.packets() >= 15 && native.tones() >= 15 && native.peaks() >= 15,
    'native authenticated, decoded and rendered the encrypted 620 Hz oscillator');
  await page.evaluate(() => window.fixture.close());
});
