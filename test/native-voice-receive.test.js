'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { existsSync, mkdirSync, writeFileSync, renameSync, rmSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { VoiceSession } = require('../electron/native/voice');
const { childProcess, jwt, roomService, startLiveKit } = require('./fixtures/native-voice-livekit');

const livekit = process.env.VR_VOICE_TEST_LIVEKIT;
const target = path.resolve(__dirname, '..', 'native', 'voice', process.env.CARGO_TARGET_DIR || 'target',
  'x86_64-pc-windows-msvc', 'release');
const helper = path.join(target, 'voiceroom-voice.exe');
const sender = path.join(target, 'examples', 'smoke_sender.exe');
const port = 18990;
const base = 'http://127.0.0.1:' + port;
const url = base.replace('http:', 'ws:');

async function until(check, failure, timeout = 6000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(30);
  } while (performance.now() < deadline);
  assert.fail(failure);
}

async function publisher(t, room, identity, amplitude, dtx = false) {
  const args = [url, String(amplitude)];
  if (dtx) args.push('--dtx');
  const child = childProcess(t, sender, args, ['pipe', 'pipe', 'inherit'], {
    ...process.env, TOKIO_WORKER_THREADS: '2'
  });
  const lines = createInterface({ input: child.stdout });
  async function command(text) {
    const reply = once(lines, 'line', { signal: AbortSignal.timeout(12000) });
    child.stdin.write(text + '\n');
    return (await reply)[0];
  }
  async function publish(action) {
    const sid = await command(action);
    assert.match(sid, /^TR_/);
    return sid;
  }
  return { sid: await publish(jwt(room, identity, true)), republish: () => publish('republish'), command, child };
}

function startHelper(t, endpointFile) {
  const rows = [];
  const events = [];
  const env = { ...process.env, VR_VOICE_TEST_ENDPOINTS: endpointFile, VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1' };
  const session = new VoiceSession(helper, {
    callScoped: true,
    shutdownGraceMs: 2300,
    shutdownDeadlineMs: 2500,
    spawnChild(exe, args, options) {
      const child = spawn(exe, args, { ...options, env, stdio: ['pipe', 'pipe', 'pipe'] });
      createInterface({ input: child.stderr }).on('line', (line) => {
        if (line.startsWith('voice-test ')) rows.push(line.trim().split(' ').slice(1));
      });
      return child;
    }
  });
  session.on('event', (frame) => events.push(frame));
  t.after(() => session.stop());
  return { session, rows, events };
}

function sourceRows(rows, start = 0) {
  return rows.slice(start).filter(([kind]) => kind === 'source')
    .map(([, ssrc, input, output]) => ({ ssrc, input: Number(input), output: Number(output) }));
}

function statAfter(events, from, check) {
  return events.slice(from).find(({ kind, payload }) => kind === 'stats' && check(payload))?.payload;
}

function deviceAfter(events, from, check) {
  return events.slice(from).find(({ kind, payload }) => kind === 'device' && check(payload))?.payload;
}

function endpoint(id, isDefault = false) {
  return { id: 'test-output:' + id, name: id, isDefault };
}

test('native helper receive, gain admission and output recovery in a LiveKit room', {
  skip: !livekit && 'set VR_VOICE_TEST_LIVEKIT and build the receive-test helper and examples',
  timeout: 135000
}, async (t) => {
  const room = 'native-receive-' + randomUUID();
  const work = path.join(target, room);
  mkdirSync(work);
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const endpointFile = path.join(work, 'outputs.json');
  function snapshot(outputs) {
    writeFileSync(endpointFile + '.next', JSON.stringify(outputs));
    renameSync(endpointFile + '.next', endpointFile);
  }
  const fallback = endpoint('fallback', true);
  const failed = endpoint('failed');
  const selected = endpoint('selected');
  snapshot([fallback]);
  const server = startLiveKit(t, livekit, port);
  await until(() => {
    assert.equal(server.exitCode, null, 'LiveKit exited during startup');
    return fetch(base, { signal: AbortSignal.timeout(500) }).then((reply) => reply.ok, () => false);
  }, 'LiveKit did not start');

  // A blocked WASAPI call must not starve ping or survive the helper deadline.
  const hung = startHelper(t, endpointFile);
  await hung.session.start();
  writeFileSync(path.join(work, 'outputs.hang'), '');
  const driverFault = once(hung.session, 'terminal', { signal: AbortSignal.timeout(4000) });
  const hungScan = assert.rejects(hung.session.request('list-outputs', {}), { code: 'device-probe-timeout' });
  await until(() => existsSync(path.join(work, 'outputs.blocked')), 'driver never entered the blocked scan');
  const pingStart = performance.now();
  await hung.session.request('ping', {});
  assert.ok(performance.now() - pingStart < 800, 'ping waited for the driver timeout');
  await hungScan;
  assert.deepEqual(await driverFault, ['device-probe-timeout']);
  rmSync(path.join(work, 'outputs.hang'));

  const speaker = await publisher(t, room, 'speaker', 1000);
  const labOutput = process.env.VR_VOICE_TEST_WASAPI_OUTPUT;
  await t.test('WASAPI renders the tone, releases the lost endpoint and restores the tone', {
    skip: !labOutput && 'set VR_VOICE_TEST_WASAPI_OUTPUT to a dedicated non-default Windows render endpoint'
  }, async (t) => {
    // Enumerate the actual Windows inventory without connecting or opening an audio stream.
    assert.equal(process.env.VR_VOICE_TEST_ENDPOINTS, undefined, 'the real catalog is required');
    const inventory = new VoiceSession(helper, { callScoped: true });
    t.after(() => inventory.stop());
    await inventory.start();
    const { outputs } = await inventory.request('list-outputs', {});
    assert.ok(outputs.some(({ id, isDefault }) => id === labOutput && !isDefault),
      'the lab output must be active and distinct from the user communications default');
    await inventory.stop();

    const monitor = childProcess(t, path.join(target, 'examples', 'capture_watch.exe'), [],
      ['pipe', 'pipe', 'inherit']);
    const reports = [];
    createInterface({ input: monitor.stdout }).on('line', (line) => reports.push(line));
    await until(() => reports.some((line) => /^ready [0-9]+$/.test(line)), 'WASAPI observer did not start');
    const physical = { id: labOutput, name: 'Dedicated WASAPI fixture', isDefault: true };
    const catalog = path.join(work, 'wasapi.json');
    function route(present) {
      writeFileSync(catalog + '.next', JSON.stringify(present ? [physical] : []));
      renameSync(catalog + '.next', catalog);
    }
    // Only the helper's candidate list changes. It opens the actual WASAPI
    // output and cannot select another endpoint when this list becomes empty.
    route(true);
    const probe = startHelper(t, catalog);
    await probe.session.start();
    const pid = probe.session.connection.child.pid;
    async function readPeak() {
      const start = reports.length;
      const prefix = 'peak ' + pid + ' ';
      monitor.stdin.write(String(pid) + '\n');
      const line = await until(() => reports.slice(start).find((row) => row.startsWith(prefix)), 'no WASAPI peak');
      const peak = Number(line.slice(prefix.length));
      assert.ok(peak >= 0, 'WASAPI could not attribute the render session');
      return peak;
    }
    const joined = await probe.session.request('join', {
      url, token: jwt(room, 'wasapi#voice.fixture', false), tracks: [speaker.sid],
      outputDevice: labOutput, muted: false, masterVolume: 0.1
    });
    assert.equal(joined.effectiveOutputDevice, labOutput);
    await until(async () => (await readPeak()) > 0, 'WASAPI did not play the test signal');
    const first = await until(() => statAfter(probe.events, 0, (s) => s.renderPulls > 0), 'no render callbacks');
    const outage = probe.events.length;
    route(false);
    await until(() => deviceAfter(probe.events, outage, (d) => d.effectiveOutputDevice === null), 'loss undetected');
    await until(async () => (await readPeak()) === 0, 'physical output stayed audible during outage');
    assert.ok(await until(() => statAfter(probe.events, outage, (s) =>
      s.renderSessions === 0 && s.renderPulls === null), 'WASAPI session did not retire'));
    route(true);
    await until(async () => (await readPeak()) > 0, 'WASAPI did not restore the test signal');
    await until(() => statAfter(probe.events, outage, (s) =>
      s.renderGeneration > first.renderGeneration && s.renderPulls > 0), 'restored output has no new pulls');
    await probe.session.stop();
    await delay(250); // let dispatched WASAPI notifications reach the observer
    const observerExit = once(monitor, 'close', { signal: AbortSignal.timeout(2000) });
    monitor.stdin.end();
    assert.deepEqual(await observerExit, [0, null]);
    assert.ok(!reports.includes('error'), 'WASAPI could not attribute a capture event');
    assert.ok(!reports.includes('capture ' + pid), 'receive-only helper acquired a capture session');
  });
  const second = await publisher(t, room, 'second', 16000);
  const own = await publisher(t, room, 'listener', 24000);
  const { session, rows, events } = startHelper(t, endpointFile);
  await session.start();
  const token = jwt(room, 'listener#voice.regression', false);
  const tracks = [speaker.sid, own.sid];
  const joined = await session.request('join', { url, token, tracks, muted: false });
  assert.equal(joined.effectiveOutputDevice, fallback.id);

  const audible = await until(() => sourceRows(rows).find((row) => row.output > 400), 'baseline microphone never rendered');
  const quiet = audible.ssrc;
  await until(() => statAfter(events, 0, ({ totalSamplesReceived }) => totalSamplesReceived > 40000), 'no baseline receive stats');
  const healthyRender = await until(() => statAfter(events, 0, (s) =>
    s.renderGeneration > 0 && s.renderPulls > 0 && s.lastRenderPullAgeMs !== null),
  'no completed active render pulls');
  assert.ok(sourceRows(rows).every(({ ssrc }) => ssrc === quiet), 'own microphone was subscribed');

  async function subscribeSilent(sid) {
    const from = rows.length;
    await session.request('update', {
      tracks: [...tracks, sid], volumes: { [sid]: 0 }
    });
    await until(() => sourceRows(rows, from).filter(({ ssrc, input }) => ssrc !== quiet && input > 5000).length >= 20,
      'never received the new microphone while the first was audible');
    const frames = sourceRows(rows, from);
    assert.ok(frames.some(({ ssrc, output }) => ssrc === quiet && output > 0), 'existing microphone fell silent');
    assert.ok(frames.filter(({ ssrc }) => ssrc !== quiet).every(({ output }) => output === 0),
      'new microphone rendered above zero, including during admission');
    return frames.find(({ ssrc, input }) => ssrc !== quiet && input > 5000).ssrc;
  }

  await subscribeSilent(second.sid);
  await session.request('update', { tracks });
  // Wait until the old subscribed stream has drained before capturing resubscribe onset.
  await delay(750);
  const drained = rows.length;
  await delay(200);
  assert.ok(sourceRows(rows, drained).every(({ ssrc }) => ssrc === quiet), 'unsubscribed microphone is still rendering');
  const previousLoud = await subscribeSilent(second.sid);

  // Prove the new publication starts silent even after the previous one played.
  const beforeRepublish = rows.length;
  await session.request('update', { volumes: {} });
  await until(() => sourceRows(rows, beforeRepublish).some(({ ssrc, output }) =>
    ssrc === previousLoud && output > 10000), 'original publication never rendered before republish');
  const replacement = await second.republish();
  assert.notEqual(replacement, second.sid);
  await delay(750);
  const loud = await subscribeSilent(replacement);
  assert.notEqual(loud, previousLoud, 'replacement must be measured on its own receiver');
  const loudTracks = [...tracks, replacement];

  let from = rows.length;
  await session.request('update', { tracks: [replacement], masterVolume: 2, volumes: { [replacement]: 2 } });
  const boosted = await until(() => sourceRows(rows, from).find(({ ssrc, input, output }) =>
    ssrc === loud && input > 11000 && output >= 30000), 'loud source did not receive requested boost')
    .catch((error) => {
      t.diagnostic(JSON.stringify(sourceRows(rows, from).slice(-30)));
      throw error;
    });
  assert.ok(boosted.output <= 32112, 'source boost saturated the decoded waveform');
  await until(() => sourceRows(rows, from).filter(({ ssrc, input }) => ssrc === loud && input > 11000).length > 15,
    'loud source did not sustain input');
  assert.ok(sourceRows(rows, from).filter(({ ssrc }) => ssrc === loud)
    .every(({ output }) => output < 32767), 'single-source PCM reached the clipping rails');

  await session.request('update', { masterVolume: 1, volumes: { [replacement]: 0.995 } });
  from = rows.length;
  await until(() => sourceRows(rows, from).filter(({ ssrc, input }) => ssrc === loud && input > 11000).length > 10,
    'no input for near-unity attenuation');
  assert.ok(sourceRows(rows, from).filter(({ ssrc, input }) => ssrc === loud && input > 11000)
    .every(({ input, output }) => output === Math.trunc(input * 0.995)), 'gain near unity was ignored');

  from = rows.length;
  await session.request('update', { tracks: loudTracks, masterVolume: 2, volumes: { [replacement]: 2, [speaker.sid]: 2 } });
  await until(() => {
    const frames = sourceRows(rows, from);
    return new Set(frames.filter(({ output }) => output > 2000).map(({ ssrc }) => ssrc)).size === 2;
  }, 'both microphones did not contribute to the boosted mix');
  from = rows.length;
  await until(() => rows.slice(from).filter(([kind]) => kind === 'mix').length > 20, 'boosted mix did not render');
  const mix = rows.slice(from).filter(([kind]) => kind === 'mix').map(([, peak]) => Number(peak));
  assert.ok(mix.every((peak) => peak > 10000 && peak < 32767), 'multi-source mixer clipped or stopped');
  await session.request('update', { masterVolume: 1, volumes: { [replacement]: 0 } });

  snapshot([fallback, failed]);
  from = rows.length;
  const failedSelection = await session.request('output-device', { outputDevice: failed.id });
  assert.equal(failedSelection.effectiveOutputDevice, fallback.id);
  assert.equal(failedSelection.fallback, 'selected-output-unavailable');
  await until(() => rows.slice(from).filter((row) => row.join(' ') === 'route failed ' + failed.id).length >= 3,
    'the helper did not retry the still-listed failed endpoint twice', 13500);
  assert.ok(rows.slice(from).every(([kind, action]) => kind !== 'route' || action === 'failed'),
    'retry stopped or reopened the already-working fallback route');
  assert.ok(rows.slice(from).filter(([kind, value]) => kind === 'mix' && Number(value) > 300).length > 100,
    'fallback stopped receiving audio during retries');

  snapshot([fallback, selected]);
  assert.equal((await session.request('output-device', { outputDevice: selected.id })).effectiveOutputDevice, selected.id);
  for (const muted of [false, true]) {
    await session.request('output-mute', { muted });
    const fromEvent = events.length;
    from = rows.length;
    snapshot([]);
    const lost = await until(() => deviceAfter(events, fromEvent, ({ effectiveOutputDevice }) => effectiveOutputDevice === null),
      'no device event with a null effective endpoint');
    assert.equal(lost.muted, muted);
    assert.equal(lost.outputDevice, selected.id);
    const outage = await until(() => statAfter(events, fromEvent, () => true), 'receive stats disappeared during outage');
    await until(() => statAfter(events, fromEvent, (stats) => stats.totalSamplesReceived > outage.totalSamplesReceived),
      'receive stopped during outage');
    const restoreEvent = events.length;
    snapshot([fallback, selected]);
    const restored = await until(() => deviceAfter(events, restoreEvent,
      ({ effectiveOutputDevice }) => effectiveOutputDevice === selected.id), 'selected endpoint was not restored');
    assert.equal(restored.muted, muted);
    assert.equal(restored.fallback, null);
    const reopened = () => rows.slice(from).some((row) => row.join(' ') === 'route opened ' + selected.id);
    if (muted) {
      await delay(200);
      assert.equal(reopened(), false, 'restoration opened a render route while deafened');
    } else {
      await until(reopened, 'restoration never started the selected render route');
    }
  }

  assert.equal((await session.request('output-mute', { muted: false })).effectiveOutputDevice, selected.id);
  await until(() => statAfter(events, 0, (s) =>
    s.renderGeneration > healthyRender.renderGeneration && s.renderPulls > 0),
  'restored output never reported a new render generation');
  const { child } = session.connection;
  from = rows.length;
  await session.stop();
  assert.equal(child.exitCode, 0, 'shutdown killed a joined helper instead of waiting for its exit');
  assert.ok(rows.slice(from).some((row) => row.join(' ') === 'route stopped'), 'shutdown did not stop the active render route');

  const hungInCall = startHelper(t, endpointFile);
  await hungInCall.session.start();
  await hungInCall.session.request('join', {
    url, token: jwt(room, 'driver#voice.fixture', false), tracks: [speaker.sid], muted: false
  });
  await until(() => statAfter(hungInCall.events, 0, (s) => s.renderPulls > 0),
    'cannot inject a hang before active receive');
  const hungChild = hungInCall.session.connection.child;
  const retired = once(hungInCall.session, 'terminal', { signal: AbortSignal.timeout(3800) });
  writeFileSync(path.join(work, 'outputs.hang'), '');
  // The next polling tick enters the blocked scanner. Parent retirement
  // confirms actual helper process exit before browser audio can resume.
  assert.deepEqual(await retired, ['device-probe-timeout']);
  assert.ok(hungChild.exitCode !== null || hungChild.signalCode !== null, 'blocked device worker survived retirement');
  rmSync(path.join(work, 'outputs.hang'));

  const stalled = endpoint('stalled', true);
  snapshot([stalled]);
  const stuck = startHelper(t, endpointFile);
  await stuck.session.start();
  const stoppedPulls = once(stuck.session, 'terminal', { signal: AbortSignal.timeout(12000) });
  const retained = await stuck.session.request('join', {
    url, token: jwt(room, 'stuck#voice.regression', false), tracks: [speaker.sid], muted: false
  });
  assert.equal(retained.effectiveOutputDevice, stalled.id);
  await until(() => sourceRows(stuck.rows).some(({ output }) => output > 400), 'stalled fixture never played the tone');
  await until(() => statAfter(stuck.events, 0, ({ totalSamplesReceived }) => totalSamplesReceived > 0),
    'stalled fixture never received media');
  assert.deepEqual(await stoppedPulls, ['output-not-rendering']);
  assert.ok(stuck.events.every(({ kind, payload }) => kind !== 'device' || payload.effectiveOutputDevice === stalled.id),
    'stalled callback was mistaken for a missing endpoint');

  snapshot([]);
  const expired = startHelper(t, endpointFile);
  await expired.session.start();
  // A different native identity allows the earlier helper to disconnect independently.
  const unavailable = await expired.session.request('join', {
    url, token: jwt(room, 'other#voice.regression', false), tracks: [speaker.sid], muted: true
  });
  assert.equal(unavailable.effectiveOutputDevice, null);
  await until(() => statAfter(expired.events, 0, ({ totalSamplesReceived }) => totalSamplesReceived > 0), 'outage prevented receive');
  await delay(31000);
  const terminal = once(expired.session, 'terminal', { signal: AbortSignal.timeout(37000) });
  const started = performance.now();
  assert.equal((await expired.session.request('output-mute', { muted: false })).muted, false);
  assert.deepEqual(await terminal, ['output-not-rendering']);
  assert.ok(performance.now() - started >= 29500, 'continuous outage ended before the recovery window');
});

test('a failed output scan keeps the working output, but neither a real unplug nor a dead one', {
  skip: !livekit && 'set VR_VOICE_TEST_LIVEKIT and build the receive-test helper and examples',
  timeout: 70000
}, async (t) => {
  const room = 'native-scan-' + randomUUID();
  const work = path.join(target, room);
  mkdirSync(work);
  t.after(() => rmSync(work, { recursive: true, force: true }));
  function publish(file, text) {
    writeFileSync(file + '.next', text);
    renameSync(file + '.next', file);
  }
  const fallback = endpoint('fallback', true);
  const selected = endpoint('selected');
  const outputs = path.join(work, 'outputs.json');
  publish(outputs, JSON.stringify([fallback, selected]));
  const server = startLiveKit(t, livekit, port);
  await until(() => {
    assert.equal(server.exitCode, null, 'LiveKit exited during startup');
    return fetch(base, { signal: AbortSignal.timeout(500) }).then((reply) => reply.ok, () => false);
  }, 'LiveKit did not start');
  const speaker = await publisher(t, room, 'speaker', 1000);

  const { session, events } = startHelper(t, outputs);
  const terminals = [];
  session.on('terminal', (code) => terminals.push(code));
  await session.start();
  await session.request('join', {
    url, token: jwt(room, 'listener#voice.scan', false), tracks: [speaker.sid],
    outputDevice: selected.id, muted: false
  });
  const healthy = await until(() => statAfter(events, 0, (s) => s.renderPulls > 0), 'no completed render pulls');

  let from = events.length;
  publish(outputs, 'unavailable');
  await delay(3500);
  const during = events.slice(from);
  assert.deepEqual(terminals, []);
  assert.ok(during.every(({ kind, payload }) => kind !== 'device' || payload.effectiveOutputDevice === selected.id),
    'a failed scan moved the output');
  const samples = during.filter(({ kind }) => kind === 'stats').map(({ payload }) => payload);
  assert.ok(samples.length >= 2 && samples.at(-1).renderPulls > samples[0].renderPulls, 'output stopped rendering');
  assert.ok(samples.every((s) => s.renderGeneration === healthy.renderGeneration), 'the output was reopened');

  // Intent still applies, on the last known list.
  assert.equal((await session.request('output-mute', { muted: true })).effectiveOutputDevice, selected.id);
  const resumed = await session.request('output-mute', { muted: false });
  assert.equal(resumed.effectiveOutputDevice, selected.id);
  assert.deepEqual(resumed.outputs.map(({ id }) => id), [fallback.id, selected.id]);

  from = events.length;
  publish(outputs, JSON.stringify([fallback]));
  await until(() => deviceAfter(events, from, (d) => d.effectiveOutputDevice === fallback.id),
    'a real unplug did not follow the default', 2500);
  from = events.length;
  publish(outputs, JSON.stringify([fallback, selected]));
  await until(() => deviceAfter(events, from, (d) => d.effectiveOutputDevice === selected.id),
    'the selected output did not return');
  await session.stop();

  const stalledFile = path.join(work, 'stalled.json');
  const stalled = endpoint('stalled', true);
  publish(stalledFile, JSON.stringify([stalled]));
  const stuck = startHelper(t, stalledFile);
  await stuck.session.start();
  const terminal = once(stuck.session, 'terminal', { signal: AbortSignal.timeout(12000) });
  await stuck.session.request('join', {
    url, token: jwt(room, 'stuck#voice.scan', false), tracks: [speaker.sid], muted: false
  });
  publish(stalledFile, 'unavailable');
  assert.deepEqual(await terminal, ['output-not-rendering']);
  assert.ok(stuck.events.every(({ kind, payload }) => kind !== 'device' || payload.effectiveOutputDevice === stalled.id),
    'the dead output was reported as missing instead of stalled');
});

test('receive stays healthy across DTX, remote mute and 1/5/24 remote microphones', {
  skip: !livekit && 'set VR_VOICE_TEST_LIVEKIT and build the receive-test helper and examples',
  timeout: 125000
}, async (t) => {
  const room = 'native-matrix-' + randomUUID();
  const work = path.join(target, room);
  mkdirSync(work);
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const endpointFile = path.join(work, 'outputs.json');
  writeFileSync(endpointFile, JSON.stringify([endpoint('matrix', true)]));
  const server = startLiveKit(t, livekit, port);
  await until(() => {
    assert.equal(server.exitCode, null, 'LiveKit exited during startup');
    return fetch(base, { signal: AbortSignal.timeout(500) }).then((reply) => reply.ok, () => false);
  }, 'LiveKit did not start');
  const talker = await publisher(t, room, 'speaker-0', 1000, true);
  const speakers = [talker];
  const { session, rows, events } = startHelper(t, endpointFile);
  await session.start();
  await session.request('join', {
    url, token: jwt(room, 'matrix#voice.fixture', false), tracks: [talker.sid], muted: false
  });
  async function hear(count, from) {
    const heard = new Set();
    let cursor = from;
    await until(() => {
      for (; cursor < rows.length; cursor++) {
        const [kind, ssrc, , output] = rows[cursor];
        if (kind === 'source' && Number(output) > 100) heard.add(ssrc);
      }
      return heard.size === count;
    }, 'did not receive all ' + count + ' distinct microphone streams', 30000);
  }
  await hear(1, 0);
  let sample = await until(() => statAfter(events, 0, (s) => s.packetsReceived > 0),
    'no packet counter for DTX reference');
  async function packetRate() {
    const start = sample;
    const eventStart = events.length;
    const received = await until(() => {
      const points = events.slice(eventStart).filter(({ kind }) => kind === 'stats');
      return points.length >= 4 && points.at(-1).payload;
    }, 'stats stopped while the remote peer was quiet', 8000);
    sample = received;
    return received.packetsReceived - start.packetsReceived;
  }
  const txBefore = JSON.parse(await talker.command('tx-stats'));
  assert.equal(txBefore.codec.toLowerCase(), 'audio/opus');
  assert.match(txBefore.fmtp, /(?:^|;)usedtx=1(?:;|$)/, 'the DTX fixture needs a negotiated Opus DTX sender');
  const tonePackets = await packetRate();
  const txTone = JSON.parse(await talker.command('tx-stats'));
  assert.equal(await talker.command('silence'), 'silence');
  await packetRate(); // let Opus enter DTX before comparing two full windows
  const txQuiet = JSON.parse(await talker.command('tx-stats'));
  const silentPackets = await packetRate();
  const txEnd = JSON.parse(await talker.command('tx-stats'));
  t.diagnostic(JSON.stringify({ codec: txEnd.codec, fmtp: txEnd.fmtp, tonePackets, silentPackets,
    txTonePackets: txTone.packets - txBefore.packets, txSilentPackets: txEnd.packets - txQuiet.packets,
    txToneBytes: txTone.bytes - txBefore.bytes, txSilentBytes: txEnd.bytes - txQuiet.bytes }));
  assert.ok(txEnd.packets - txQuiet.packets < (txTone.packets - txBefore.packets) / 2,
    'the sender did not enter discontinuous transmission');
  assert.ok(tonePackets > 0 && silentPackets < tonePackets / 2,
    'digital silence did not reduce the packet count with DTX');
  assert.equal(await talker.command('mute'), 'mute');
  await packetRate();
  assert.equal(await talker.command('tone'), 'tone');
  const resume = rows.length;
  assert.equal(await talker.command('unmute'), 'unmute');
  await hear(1, resume);

  for (const count of [5, 24]) {
    // Limit startup concurrency on shared Windows runners. Each sender
    // has its own identity and microphone and never subscribes to others.
    while (speakers.length < count) {
      const batch = [];
      const start = speakers.length;
      for (let i = start; i < Math.min(start + 3, count); i++) {
        batch.push(publisher(t, room, 'speaker-' + i, 1000 + i));
      }
      speakers.push(...await Promise.all(batch));
    }
    const from = rows.length;
    await session.request('update', { tracks: speakers.map(({ sid }) => sid) });
    await hear(count, from);
    const start = events.length;
    await until(() => statAfter(events, start, (s) => s.renderPulls > 0 && s.lastRenderPullAgeMs < 1000),
      'active output did not pull the microphone mix');
  }
  await session.stop();
});

test('a withdrawn subscription is recovered or reported, never blamed on the output device', {
  skip: !livekit && 'set VR_VOICE_TEST_LIVEKIT and build the receive-test helper and examples',
  timeout: 90000
}, async (t) => {
  const room = 'native-subscription-' + randomUUID();
  const work = path.join(target, room);
  mkdirSync(work);
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const endpointFile = path.join(work, 'outputs.json');
  writeFileSync(endpointFile, JSON.stringify([endpoint('subscription', true)]));
  const server = startLiveKit(t, livekit, port);
  await until(() => {
    assert.equal(server.exitCode, null, 'LiveKit exited during startup');
    return fetch(base, { signal: AbortSignal.timeout(500) }).then((reply) => reply.ok, () => false);
  }, 'LiveKit did not start');
  const listener = 'listener#voice.fixture';
  const unsubscribe = (sid) => roomService(base, room, 'UpdateSubscriptions',
    { identity: listener, track_sids: [sid], subscribe: false });

  const speaker = await publisher(t, room, 'speaker', 1000);
  // Muted before the subscription: attached, and no receive stream until it speaks.
  const quiet = await publisher(t, room, 'quiet', 1000);
  assert.equal(await quiet.command('mute'), 'mute');
  const { session, events } = startHelper(t, endpointFile);
  const terminals = [];
  session.on('terminal', (code) => terminals.push(code));
  await session.start();
  const joined = events.length;
  await session.request('join', {
    url, token: jwt(room, listener, false), tracks: [quiet.sid], muted: false
  });
  const statsFrom = (from) => events.slice(from).filter(({ kind }) => kind === 'stats').map(({ payload }) => payload);
  await delay(11000);
  assert.deepEqual(terminals, [], 'a muted publisher was treated as a lost subscription');
  assert.ok(statsFrom(joined).length >= 9);
  assert.ok(statsFrom(joined).slice(2).every((s) =>
    s.recoveringTracks === 0 && s.attachedTracks === 1 && s.receiveStreams === 0));

  async function playing(tracks, message) {
    const from = events.length;
    await until(() => statAfter(events, from, (s) => s.playoutRunning && s.receiveStreams === tracks
      && s.attachedTracks === tracks && s.recoveringTracks === 0), message, 9000);
    const settled = events.length;
    const first = await until(() => statAfter(events, settled, () => true), message);
    await until(() => statAfter(events, settled, (s) => s.totalSamplesReceived > first.totalSamplesReceived
      && s.renderPulls > 0), message);
  }
  async function recovers(sid, tracks) {
    const from = events.length;
    await unsubscribe(sid);
    await until(() => statAfter(events, from, (s) => s.recoveringTracks === 1), 'the withdrawal was not noticed');
    await playing(tracks, 'the subscription was not recovered');
    assert.deepEqual(terminals, []);
  }

  await session.request('update', { tracks: [speaker.sid] });
  await playing(1, 'the speaker never played');
  // The only stream: WebRTC stops playout altogether.
  await recovers(speaker.sid, 1);

  assert.equal(await quiet.command('unmute'), 'unmute');
  await session.request('update', { tracks: [speaker.sid, quiet.sid] });
  await playing(2, 'both speakers never played');
  // One of two: playout keeps running for the other.
  await recovers(speaker.sid, 2);

  const calm = events.length;
  assert.equal(await quiet.command('mute'), 'mute');
  await delay(4000);
  quiet.child.stdin.write('leave\n');
  await once(quiet.child, 'close');
  const republished = await speaker.republish();
  await session.request('update', { tracks: [republished] });
  await delay(4000);
  await playing(1, 'the republished track never played');
  assert.deepEqual(terminals, [], 'mute, leave or republish was treated as a failure');
  assert.ok(statsFrom(calm).every((s) => s.renderGeneration === 1));

  // Revoked permission cannot be recovered. WebRTC stops playout, so the
  // device sees no more pulls; that must not reopen or blame the device.
  const revoked = events.length;
  const terminal = once(session, 'terminal', { signal: AbortSignal.timeout(20000) });
  await roomService(base, room, 'UpdateParticipant',
    { identity: listener, permission: { can_subscribe: false, can_publish: false } });
  assert.deepEqual(await terminal, ['subscription-lost']);
  assert.ok(statsFrom(revoked).some((s) => s.playoutRunning === false));
  assert.ok(statsFrom(revoked).every((s) => s.renderGeneration === 1));
});

test('a receive stream that cannot be played out is an output failure, not a lost subscription', {
  skip: !livekit && 'set VR_VOICE_TEST_LIVEKIT and build the receive-test helper and examples',
  timeout: 40000
}, async (t) => {
  const room = 'native-playout-' + randomUUID();
  const work = path.join(target, room);
  mkdirSync(work);
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const endpointFile = path.join(work, 'outputs.json');
  // Opens like any endpoint, then refuses to initialize playout for WebRTC.
  writeFileSync(endpointFile, JSON.stringify([endpoint('no-reinit', true)]));
  const server = startLiveKit(t, livekit, port);
  await until(() => {
    assert.equal(server.exitCode, null, 'LiveKit exited during startup');
    return fetch(base, { signal: AbortSignal.timeout(500) }).then((reply) => reply.ok, () => false);
  }, 'LiveKit did not start');
  const speaker = await publisher(t, room, 'speaker', 1000);
  const { session, events } = startHelper(t, endpointFile);
  await session.start();
  const terminal = once(session, 'terminal', { signal: AbortSignal.timeout(15000) });
  await session.request('join', {
    url, token: jwt(room, 'listener#voice.fixture', false), tracks: [speaker.sid], muted: false
  });
  assert.deepEqual(await terminal, ['output-not-rendering']);
  const stats = events.filter(({ kind }) => kind === 'stats').map(({ payload }) => payload);
  assert.ok(stats.some((s) => !s.playoutRunning && s.receiveStreams === 1));
  assert.ok(stats.every((s) => s.recoveringTracks === 0 && s.desiredTracks === 1));
});
