'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const { createNativeVoiceIpc, createVoiceQuitHandler } = require('../electron/native/voice-ipc');
const { VoiceSession } = require('../electron/native/voice');
const { VERSION } = require('../electron/native/voice-frames');
const { isTrustedFrame } = require('../electron/security/origin');

const origin = 'https://voiceroom.ru';
const prefix = 'desktop-native-voice:';
const fixture = path.join(__dirname, 'fixtures', 'native-voice-child.js');
const admission = {
  callId: 'call-a',
  url: 'wss://livekit.voiceroom.ru/?vr_gate_credential=synthetic',
  token: 'synthetic.jwt.signature',
  tracks: ['TR_mic'],
  outputDeviceId: null,
  muted: false
};
const outputs = [{ id: 'test-output', name: 'Test output', isDefault: true }];

function setup(t, { mode = 'bridge', outputProbeIdleMs, log, enableOwnerV2 = false, enablePrivateV1 = false, probePrivateVoice, holdExit, holdStart, pttCutoffMs,
  privateMedia,
  attachPrivateAgreement = () => ({ status: () => ({ phase: 'agreeing', code: null, failure: null }), stop() {} }) } = {}) {
  const handlers = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, handler) => handlers.set(channel, handler);
  const window = new EventEmitter();
  const webContents = new EventEmitter();
  window.webContents = webContents;
  webContents.isDestroyed = () => false;
  const events = new EventEmitter();
  const delivered = [];
  const frame = {
    origin,
    url: `${origin}/room`,
    send(channel, payload) {
      assert.equal(channel, `${prefix}event`);
      delivered.push(payload);
      events.emit(payload.kind, payload);
    }
  };
  webContents.mainFrame = frame;
  const sender = { sender: webContents, senderFrame: frame };
  const sessions = [];
  const children = [];
  let active;
  const ipc = createNativeVoiceIpc({
    ipcMain, trustedOrigin: origin, isTrustedFrame: (candidate) => isTrustedFrame(candidate, origin),
    mediaOrigins: 'wss://livekit.voiceroom.ru,wss://voice.example:8443',
    outputProbeIdleMs, log, enableOwnerV2, enablePrivateV1, probePrivateVoice, attachPrivateAgreement, pttCutoffMs, privateMedia,
    async startNativeVoice({ callScoped, ownerV2, privateV1, privateOrigins } = {}) {
      assert.equal(active, undefined, 'the old process must close first');
      const session = new VoiceSession(fixture, {
        callScoped, ownerV2, privateV1, privateOrigins,
        restartDelayMs: 30,
        restartCooldownMs: 0,
        spawnChild(_helper, args, options) {
          const child = spawn(process.execPath, [fixture, ...args, children.length ? 'bridge' : mode], options);
          children.push(child);
          return child;
        }
      });
      sessions.push(session);
      active = session;
      await session.start();
      if (holdStart) {
        holdStart.entered.resolve();
        await holdStart.release.promise;
      }
      return session;
    },
    stopNativeVoice() {
      if (!active) return undefined;
      const stopping = active;
      if (holdExit && !holdExit.released) {
        void holdExit.promise.then(() => stopping.stop()).then(() => { if (active === stopping) active = undefined; });
        return Promise.resolve(false);
      }
      return stopping.stop().then((closed) => {
        if (active === stopping && closed) active = undefined;
        return closed;
      });
    }
  });
  ipc.configure();
  ipc.attachWindow(window);
  t.after(() => ipc.stopForQuit());
  return {
    window, webContents, frame, sender, delivered, events, sessions, children, canBrowserCapture: ipc.canBrowserCapture,
    press: () => ipc.globalPushToTalk(webContents, 'pressed'),
    release: () => ipc.globalPushToTalk(webContents, 'released'),
    invoke: (method, ...args) => handlers.get(prefix + method)(sender, ...args),
    invokeFrom: (other, method, ...args) => handlers.get(prefix + method)(other, ...args),
    canExpose(other) {
      const event = { ...other };
      ipcMain.emit(`${prefix}expose`, event);
      return event.returnValue;
    },
    quit: (app) => createVoiceQuitHandler(app, ipc.stopForQuit)
  };
}

function ownerAdmission() {
  const leaseId = '5163cf8d-4c1b-4173-924f-45344ede2341';
  const identity = 'owner-peer#owner.' + leaseId.replaceAll('-', '');
  const room = 'main-rtc';
  const expiresAt = Date.now() + 55_000;
  const claims = { sub: identity, exp: Math.floor(expiresAt / 1000), attributes: { 'vr.owner.lease': leaseId },
    video: { room, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false,
      canUpdateOwnMetadata: false, canPublishSources: [] } };
  return { ...admission, leaseId, identity, room, expiresAt, generation: 'c'.repeat(32),
    token: 'test.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature' };
}

function privateAdmission(grant = {}) {
  const callId = '5163cf8d-4c1b-4173-924f-45344ede2341';
  const peer = 'c-' + 'e'.repeat(32), localPeer = 'c-' + 'b'.repeat(32);
  const room = 'friend-rtc', generation = 'd'.repeat(32);
  const video = { room, roomJoin: true, canSubscribe: true, canUpdateOwnMetadata: true,
    canPublish: false, canPublishData: false, canPublishSources: [], ...grant };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = encode({ alg: 'HS256' }) + '.' + encode({
    sub: localPeer, exp: Math.floor(Date.now() / 1000) + 60, video,
    attributes: { 'vr.private.call': callId, 'vr.private.generation': generation, 'vr.private.peer': peer }
  }) + '.signature';
  return { callId, role: 'initiator', localPeer, peer, generation, room, url: admission.url, token, tracks: [], muted: true };
}

test('private mixed capability requires both a packaged media host and the exact native playout probe', async t => {
  for (const [result, packaged, expected] of [
    [true, true, undefined],
    [{ privateVersion: 1 }, true, undefined],
    [{ privateVersion: 1, privatePlayoutVersion: 1 }, false, undefined],
    [{ privateVersion: 1, privatePlayoutVersion: 1 }, true, 2]
  ]) {
    const app = setup(t, { enablePrivateV1: true, probePrivateVoice: () => result,
      ...(packaged && { privateMedia: {} }) });
    const capability = await app.invoke('get-capability');
    assert.equal(capability.privateVersion, 1);
    assert.equal(capability.privateMediaVersion, expected);
  }
});

test('private admission needs the qualified build, gated SFU, dedicated mode, and signed read-only grant', async t => {
  const input = privateAdmission();
  for (const app of [setup(t), setup(t, { enablePrivateV1: true, probePrivateVoice: () => false })]) {
    assert.equal((await app.invoke('get-capability')).privateVersion, undefined);
    assert.deepEqual(app.invoke('private-start', input), { ok: false, code: 'disabled-by-env' });
  }
  let bound, stops = 0;
  const status = { phase: 'agreeing', code: null, failure: null };
  const app = setup(t, { enablePrivateV1: true, probePrivateVoice: () => true,
    attachPrivateAgreement(options) {
      bound = options;
      return { status: () => status, stop() { stops++; } };
    } });
  const capability = await app.invoke('get-capability');
  assert.equal(capability.ownerVersion, undefined);
  assert.equal(capability.privateVersion, 1);
  assert.equal(capability.ownerAudio.maxGain, 2);
  assert.equal(capability.ownerAudio.browserPlayoutVersion, undefined);
  for (const bad of [privateAdmission({ roomAdmin: true }), privateAdmission({ canPublish: true }),
    { ...input, peer: input.localPeer }, { ...input, role: 'admin' }, { ...input, url: 'wss://livekit.voiceroom.ru/' }]) {
    assert.deepEqual(app.invoke('private-start', bad), { ok: false, code: 'bad-payload' });
  }
  assert.deepEqual(app.invoke('start', { ...admission, token: input.token }), { ok: false, code: 'bad-payload' });
  assert.throws(() => app.invokeFrom({ sender: app.webContents, senderFrame: {} }, 'private-start', input), /untrusted-frame/);
  assert.deepEqual(await app.invoke('private-start', input), { ok: true });
  assert.equal(await app.invoke('capture-cutoff'), false);
  const ref = { callId: input.callId, generation: input.generation };
  assert.equal(bound.callId, input.callId);
  assert.equal(bound.peer, input.peer);
  assert.equal(bound.role, input.role);
  for (const command of ['private-attribute', 'private-key', 'private-snapshot', 'private-join']) {
    await assert.rejects(app.invoke('private-command', { ...ref, command, payload: {} }), /bad-payload/);
  }
  await assert.rejects(app.invoke('private-command', { ...ref, command: 'owner-playout',
    payload: { sequence: 1, pcm: new Int16Array(1920) } }), /bad-payload/);
  await assert.rejects(app.sessions[0].request('owner-playout', { sequence: 1, pcm: new Int16Array(1920) }), { code: 'not-owner' });
  const state = JSON.stringify({ v: 1, sid: '1'.repeat(32), red: false });
  await assert.rejects(app.invoke('private-command', { ...ref, command: 'private-attribute', payload: { state } }), /bad-payload/);
  const injected = new Uint8Array(32).fill(5);
  await assert.rejects(app.invoke('private-command', { ...ref, command: 'private-key', payload: { key: injected, state, index: 0 } }), /bad-payload/);
  assert.deepEqual(injected, new Uint8Array(32));
  app.sessions[0].emit('event', { kind: 'private-peer', payload: { peer: input.peer, state } });
  assert.ok(app.delivered.every(e => e.kind !== 'private-peer'));
  assert.deepEqual(await app.invoke('private-command', { ...ref, command: 'private-status', payload: {} }), status);
  const cue = { ...ref, command: 'private-media-cue', payload: { cue: 'peer-join', volume: 0.5 } };
  assert.deepEqual(await app.invoke('private-command', cue), { handled: false });
  await assert.rejects(app.invoke('private-command', { ...cue, payload: { ...cue.payload, set: 'standard' } }), /bad-payload/);
  for (const [command, payload] of [['owner-arm', {}], ['owner-mic', { enabled: true, inputDevice: null }]]) {
    await assert.rejects(app.invoke('private-command', { ...ref, command, payload }), /private-agreement/);
  }
  for (const payload of [{ tracks: ['TR_mic'] }, { muted: false }]) {
    assert.deepEqual(await app.invoke('update', { callId: input.generation, ...payload }), { ok: false, code: 'private-agreement' });
  }
  status.phase = 'secured';
  bound.report(status);
  assert.deepEqual(app.delivered.at(-1), { callId: input.generation, kind: 'private-status', ...status });
  assert.deepEqual(await app.invoke('private-command', { ...ref, command: 'owner-arm', payload: {} }), { armed: true });
  const key = new Uint8Array(32).fill(17);
  await assert.rejects(app.invoke('private-command', { ...ref, generation: 'e'.repeat(32), command: 'private-key',
    payload: { index: 0, key, state: '{}' } }), /stale-call/);
  assert.deepEqual(key, new Uint8Array(32));
  const command = 'owner-processing';
  await assert.rejects(app.invoke('private-command', { ...ref, command, payload: { gain: 2.01, gateThreshold: 0, noiseMode: 'browser' } }), /bad-payload/);
  assert.deepEqual(await app.invoke('private-command', { ...ref, command, payload: { gain: 2, gateThreshold: 0, noiseMode: 'rnnoise' } }), { applied: true });
  await app.invoke('stop', { callId: input.generation });
  assert.equal(stops, 1);
  assert.equal(await app.invoke('capture-cutoff'), true);
});

for (const backlog of [0, 16]) {
  test(`private microphone cutoff terminates a stalled helper with ${backlog} pending commands`, { timeout: 5000 }, async t => {
    const app = setup(t, { mode: 'blocked-private', enablePrivateV1: true, probePrivateVoice: () => true });
    const input = privateAdmission();
    await app.invoke('get-capability');
    assert.deepEqual(await app.invoke('private-start', input), { ok: true });
    const ref = { callId: input.callId, generation: input.generation };
    const pending = Array.from({ length: backlog }, () => app.invoke('private-command',
      { ...ref, command: 'owner-snapshot', payload: {} }));
    const settled = Promise.allSettled(pending);
    const exiting = app.sessions[0].connection.exited;
    await assert.rejects(app.invoke('private-command', { ...ref, command: 'owner-mic',
      payload: { enabled: false, inputDevice: null } }), /request-timeout/);
    await exiting;
    assert.ok(app.children[0].exitCode !== null || app.children[0].signalCode !== null);
    assert.equal((await settled).filter(r => r.status === 'rejected').length, backlog);
    assert.equal(await app.invoke('capture-cutoff'), true);
  });
}

test('a late private process exit keeps the physical cutoff closed through stop and navigation', async t => {
  const holdExit = Promise.withResolvers();
  const app = setup(t, { enablePrivateV1: true, probePrivateVoice: () => true, holdExit });
  const input = privateAdmission();
  await app.invoke('get-capability');
  assert.deepEqual(await app.invoke('private-start', input), { ok: true });
  const exiting = app.sessions[0].connection.exited;
  try {
    await assert.rejects(app.invoke('stop', { callId: input.generation }), /stop-timeout/);
    app.webContents.emit('did-navigate');
    assert.equal(await app.invoke('capture-cutoff'), false);
    assert.deepEqual(await app.invoke('private-start', input), { ok: false, code: 'session-active' });
    assert.deepEqual(await app.invoke('start', admission), { ok: false, code: 'session-active' });
  } finally {
    holdExit.released = true;
    holdExit.resolve();
    await exiting;
  }
  assert.equal(await app.invoke('capture-cutoff'), true);
});

test('an earlier private host blocks capture until local closure and remote failure cannot latch that permission', async t => {
  let hostClosed = false;
  let revocations = 0;
  const input = {
    ...privateAdmission(),
    seatToken: '5163cf8d-4c1b-4173-924f-45344ede2341'
  };
  const privateMedia = {
    admissionFor(_sender, binding) {
      return {
        async admit({ sources }) {
          return { ...binding, sources, identity: binding.localPeer + '#media.' + 'b'.repeat(32),
            remoteIdentity: null, expiresAt: Date.now() + 60_000, token: 'test', url: admission.url };
        },
        async activate() {},
        async retire() { revocations++; throw Error('temporary HTTP failure'); }
      };
    },
    createHost() {
      return {
        async open({ identity, room }) { return { identity, room }; },
        async install() {},
        async enable({ sources }) { return { sources }; },
        async setOutput() {},
        async close() { return hostClosed; }
      };
    }
  };
  const app = setup(t, {
    mode: 'private-media',
    enablePrivateV1: true,
    probePrivateVoice: () => ({ privateVersion:1, privatePlayoutVersion:1 }),
    privateMedia,
    attachPrivateAgreement: () => ({
      status: () => ({ phase: 'secured' }),
      async withChildKey(_id, install) { await install({ key: new Uint8Array(32), index: 0 }); },
      stop() {}
    })
  });
  await app.invoke('get-capability');
  assert.deepEqual(await app.invoke('private-start', input), { ok: true });
  await app.invoke('private-command', {
    callId: input.callId, generation: input.generation,
    command: 'private-media-open', payload: {sources:[]}
  });
  await assert.rejects(app.invoke('stop', { callId: input.generation }), /stop-timeout/);
  assert.equal(await app.invoke('capture-cutoff'), false);
  assert.ok(revocations >= 1);
  app.webContents.emit('did-navigate');
  assert.equal(await app.invoke('capture-cutoff'), false);
  hostClosed = true;
  assert.equal(await app.invoke('capture-cutoff'), true);
  assert.equal(app.canBrowserCapture(), true);
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
});

test('a late private exit during handshake releases the fence only after supervisor confirmation', async t => {
  const holdExit = Promise.withResolvers();
  const holdStart = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const app = setup(t, { enablePrivateV1: true, probePrivateVoice: () => true, holdExit, holdStart });
  const input = privateAdmission();
  await app.invoke('get-capability');
  const joining = app.invoke('private-start', input);
  await holdStart.entered.promise;
  const exiting = app.sessions[0].connection.exited;
  try {
    await assert.rejects(app.invoke('stop', { callId: input.generation }), /stop-timeout/);
    assert.equal(await app.invoke('capture-cutoff'), false);
  } finally {
    holdExit.released = true;
    holdExit.resolve();
    holdStart.release.resolve();
    await exiting;
  }
  assert.deepEqual(await joining, { ok: false, code: 'session-stopped' });
  assert.equal(await app.invoke('capture-cutoff'), true);
});

test('only the separate opt-in owner accepts a bound read-only bootstrap and arms before microphone use', async (t) => {
  const input = ownerAdmission();
  const ref = { callId: input.callId, leaseId: input.leaseId };
  assert.deepEqual(setup(t).invoke('owner-start', input), { ok: false, code: 'disabled-by-env' });
  const app = setup(t, { enableOwnerV2: true });
  assert.equal(app.invoke('get-capability').ownerVersion, 2);
  assert.deepEqual(app.invoke('get-capability').ownerAudio.noiseModes, ['browser', 'off', 'rnnoise']);
  for (const change of [{ room: 'wrong' }, { token: admission.token }, { expiresAt: 0 }, { leaseId: 'stale' }]) {
    assert.deepEqual(app.invoke('owner-start', { ...input, ...change }), { ok: false, code: 'bad-payload' });
  }
  assert.deepEqual(await app.invoke('owner-start', input), { ok: true });
  assert.deepEqual(await app.invoke('owner-inputs', ref), [{ id: 'mic', name: 'Mic', isDefault: true }]);
  assert.deepEqual(await app.invoke('owner-processing', { ...ref, gain: 2.1, gateThreshold: 0 }), { ok: false, code: 'bad-payload' });
  assert.deepEqual(await app.invoke('owner-processing', { ...ref, gain: 0.8, gateThreshold: 0.02 }), { ok: true });
  const mic = { ...ref, enabled: true, inputDeviceId: null };
  assert.deepEqual(await app.invoke('owner-mic', mic), { ok: false, code: 'not-armed' });
  assert.deepEqual(await app.invoke('owner-arm', { ...ref, expiresAt: input.expiresAt }), { ok: true });
  assert.deepEqual(await app.invoke('owner-mic', mic), { ok: true });
  assert.deepEqual(await app.invoke('owner-mic', { ...mic, enabled: false }), { ok: true });
  const snapshot = await app.invoke('owner-snapshot', ref);
  assert.equal(snapshot.generation, input.generation);
  assert.ok(snapshot.sequence > app.delivered.find((e) => e.kind === 'owner-media').sequence);
  assert.deepEqual(await app.invoke('start', admission), { ok: false, code: 'session-active' });
  await assert.rejects(app.invoke('owner-mic', { ...mic, leaseId: '11111111-1111-1111-1111-111111111111' }), /stale-call/);
  const stopped = once(app.events, 'stopped');
  assert.deepEqual(app.invoke('owner-renew', { ...ref, expiresAt: Date.now() + 100 }), { ok: true });
  await stopped;
  assert.ok(app.children[0].exitCode !== null);
});

test('browser PCM uses the joined regular owner pipe and verifies the frame, lease, generation and actual helper capability', async t => {
  const input = ownerAdmission();
  const pcm = new Int16Array(1920);
  pcm[0] = -12345;
  pcm[1919] = 12345;
  const packet = { callId: input.callId, leaseId: input.leaseId, generation: input.generation, sequence: 1, pcm };
  const app = setup(t, { enableOwnerV2: true, mode: 'playout' });
  assert.equal(app.invoke('get-capability').ownerAudio.browserPlayoutVersion, 1);
  await assert.rejects(app.invoke('owner-playout', packet), /stale-call/);
  assert.deepEqual(await app.invoke('owner-start', input), { ok: true });
  await assert.rejects(app.invokeFrom({ sender: app.webContents, senderFrame: {} }, 'owner-playout', packet), /untrusted-frame/);
  await assert.rejects(app.invoke('owner-playout', { ...packet, leaseId: '11111111-1111-1111-1111-111111111111' }), /stale-call/);
  assert.deepEqual(await app.invoke('owner-playout', { ...packet, generation: '0'.repeat(32) }), { ok: false, code: 'session-stopped' });
  for (const invalid of [new Uint8Array(3840), new Int16Array(1921).subarray(1), new Int16Array(1), []]) {
    assert.deepEqual(await app.invoke('owner-playout', { ...packet, pcm: invalid }), { ok: false, code: 'bad-payload' });
  }
  const replies = await Promise.all([1, 2, 3, 4].map(sequence => app.invoke('owner-playout', { ...packet, sequence })));
  assert.ok(replies.every(r => r.ok));
  assert.deepEqual(await app.invoke('owner-playout', packet), { ok: false, code: 'bad-payload' });
  assert.equal(await app.invoke('capture-cutoff'), true);

  const old = setup(t, { enableOwnerV2: true });
  assert.deepEqual(await old.invoke('owner-start', input), { ok: true });
  assert.equal(old.invoke('get-capability').ownerAudio.browserPlayoutVersion, undefined);
  assert.deepEqual(await old.invoke('owner-playout', packet), { ok: false, code: 'output-not-rendering' });
  assert.equal(await old.invoke('capture-cutoff'), true);
});

test('four blocked playout packets bound the queue and preserve the microphone cutoff deadline', async t => {
  const app = setup(t, { enableOwnerV2: true, mode: 'blocked-video' });
  const input = ownerAdmission();
  await app.invoke('owner-start', input);
  const session = app.sessions[0];
  const pcm = new Int16Array(1920);
  const pending = Promise.allSettled([1, 2, 3, 4].map(sequence => session.request('owner-playout', { sequence, pcm })));
  await assert.rejects(session.request('owner-playout', { sequence: 5, pcm }), { code: 'too-many-requests' });
  const start = performance.now();
  await assert.rejects(session.request('owner-mic', { enabled: false, inputDevice: null }), { code: 'request-timeout' });
  assert.ok(performance.now() - start < 1200);
  assert.ok((await pending).every(r => r.status === 'rejected' && r.reason.code === 'request-timeout'));
});

test('a late owner exit blocks browser capture and both helper starts across a document reload', async (t) => {
  const holdExit = Promise.withResolvers();
  const app = setup(t, { enableOwnerV2: true, holdExit });
  const input = ownerAdmission();
  assert.deepEqual(await app.invoke('owner-start', input), { ok: true });
  const exiting = app.sessions[0].connection.exited;
  assert.equal(app.canBrowserCapture(), false);
  await assert.rejects(app.invoke('stop', { callId: input.callId }), /stop-timeout/);
  app.webContents.emit('did-navigate');
  assert.equal(await app.invoke('capture-cutoff'), false);
  assert.deepEqual(await app.invoke('start', admission), { ok: false, code: 'session-active' });
  assert.deepEqual(await app.invoke('owner-start', input), { ok: false, code: 'session-active' });
  assert.equal(app.children.length, 1);
  holdExit.released = true;
  holdExit.resolve();
  await exiting;
  assert.equal(await app.invoke('capture-cutoff'), true);
  assert.equal(app.canBrowserCapture(), true);
});

test('native voice is scoped to the trusted primary top-level frame and validates requests', { timeout: 5000 }, async (t) => {
  const app = setup(t);
  assert.equal(app.canExpose(app.sender), true);
  const siblingFrame = { url: origin };
  const otherWindow = { mainFrame: siblingFrame };
  for (const sender of [
    { sender: otherWindow, senderFrame: siblingFrame },
    { sender: app.webContents, senderFrame: siblingFrame },
    { sender: app.webContents, senderFrame: null }
  ]) {
    assert.equal(app.canExpose(sender), false);
    assert.throws(() => app.invokeFrom(sender, 'get-capability'), { code: 'untrusted-frame' });
  }
  app.frame.url = 'https://voiceroom.ru.evil.test/';
  assert.equal(app.canExpose(app.sender), false);
  app.frame.url = origin;
  app.frame.origin = 'null';
  assert.equal(app.canExpose(app.sender), false);
  app.frame.origin = origin;
  assert.deepEqual(app.invoke('get-capability'), { available: true, protocol: VERSION });
  assert.equal(app.sessions.length, 0);
  assert.throws(() => app.invoke('list-outputs', {}), { message: 'bad-payload' });
  for (const changes of [
    { url: 'ws://livekit.voiceroom.ru/' },
    { url: 'wss://voiceroom.ru.evil.test/' },
    { url: 'wss://user:pass@livekit.voiceroom.ru/' },
    { url: 'wss://livekit.voiceroom.ru/#private' },
    { url: 'wss://livekit.voiceroom.ru:8443/' },
    { token: 'synthetic\ncredential' },
    { tracks: ['TR_mic', 'TR_mic'] },
    { tracks: ['invalid track'] },
    { tracks: new Array(1) },
    { outputDeviceId: {} },
    { muted: 0 },
    { capture: true },
    { callId: '' }
  ]) {
    assert.deepEqual(app.invoke('start', { ...admission, ...changes }), { ok: false, code: 'bad-payload' });
  }
  assert.deepEqual(app.invoke('start', admission, 'extra'), { ok: false, code: 'bad-payload' });
  assert.deepEqual(app.invoke('update', { callId: admission.callId, token: admission.token }), {
    ok: false, code: 'bad-payload'
  });
  await assert.rejects(app.invoke('stop', { callId: admission.callId, extra: true }), { message: 'bad-payload' });
  assert.equal(app.sessions.length, 0);
  assert.equal(app.children.length, 0);
  assert.deepEqual(await app.invoke('start', { ...admission, url: 'wss://voice.example:8443/rtc?region=eu' }), { ok: true });
  assert.deepEqual(await app.invoke('list-outputs'), outputs);
  assert.equal(app.children.length, 1, 'the active helper handles endpoint enumeration');
});

test('annotated stop records receive health once without media credentials or device identifiers', async (t) => {
  const entries = [];
  const app = setup(t, { mode: 'render-health', log: { info: (...args) => entries.push(args) } });
  const stats = once(app.events, 'stats');
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  await stats;
  assert.equal(entries.length, 0);
  const stop = { callId: admission.callId, reason: 'stats_stalled' };
  await Promise.all([app.invoke('stop', stop), app.invoke('stop', stop)]);
  assert.equal(entries.length, 1);
  const [message, summary] = entries[0];
  assert.equal(message, 'Native voice session retiring');
  assert.equal(summary.reason, 'stats_stalled');
  assert.equal(summary.transport, 'connected');
  assert.equal(summary.output, 'available');
  assert.equal(summary.renderSessions, 1);
  assert.equal(summary.requestedOutput, 'default');
  assert.equal(summary.renderGeneration, 2);
  assert.equal(summary.renderPulls, 17);
  assert.deepEqual(
    [summary.playoutRunning, summary.receiveStreams, summary.requestedTracks, summary.desiredTracks,
      summary.attachedTracks],
    [false, 0, 2, 1, 0]);
  assert.ok(summary.sinceRenderPullMs >= 180);
  assert.equal(summary.muted, false);
  for (const key of ['elapsedMs', 'sinceStatsMs', 'sincePacketProgressMs', 'sinceMediaProgressMs']) {
    assert.ok(Number.isInteger(summary[key]) && summary[key] >= 0);
  }
  for (const privateField of [admission.callId, admission.url, admission.token, ...admission.tracks, outputs[0].id]) {
    assert.equal(JSON.stringify(entries).includes(privateField), false);
  }
});

test('a lost subscription reaches the renderer and the log under its own code', async (t) => {
  const entries = [];
  const app = setup(t, { mode: 'lost-subscription', log: { info: (_message, summary) => entries.push(summary) } });
  const stats = once(app.events, 'stats');
  const fault = once(app.events, 'fault');
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  // The renderer holds its own watchdog while the helper is still recovering.
  assert.equal((await stats)[0].recoveringTracks, 1);
  assert.equal((await fault)[0].code, 'subscription-lost');
  assert.equal(entries[0].reason, 'subscription-lost');
});

test('an unknown fallback reason still stops and cannot inject a string into the log', async (t) => {
  const entries = [];
  const app = setup(t, { log: { info: (_message, summary) => entries.push(summary) } });
  await app.invoke('start', admission);
  await app.invoke('stop', { callId: admission.callId, reason: admission.token });
  assert.equal(app.children[0].exitCode, 0);
  assert.equal(entries[0].reason, 'renderer-stop');
  assert.equal(JSON.stringify(entries).includes(admission.token), false);
});

test('a helper without playout diagnostics stays readable and logs them as unknown', async (t) => {
  const entries = [];
  const app = setup(t, { log: { info: (_message, summary) => entries.push(summary) } });
  const stats = once(app.events, 'stats');
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  await stats;
  await app.invoke('stop', { callId: admission.callId, reason: 'capture_failed' });
  assert.equal(entries[0].reason, 'capture_failed');
  assert.deepEqual(
    [entries[0].playoutRunning, entries[0].receiveStreams, entries[0].requestedTracks], [null, null, null]);
});

test('listing outputs lazily starts a helper in a no-join state and the call reuses it', { timeout: 5000 }, async (t) => {
  const app = setup(t);
  assert.deepEqual(app.invoke('get-capability'), { available: true, protocol: VERSION });
  assert.equal(app.children.length, 0);
  assert.throws(() => app.invokeFrom({ ...app.sender, senderFrame: null }, 'list-outputs'), { code: 'untrusted-frame' });
  assert.deepEqual(await app.invoke('list-outputs'), outputs);
  assert.equal(app.children.length, 1);
  assert.equal(app.sessions[0].capabilities.capture, false);
  await assert.rejects(app.sessions[0].request('output-mute', { muted: true }), { code: 'not-joined' });
  assert.deepEqual(app.delivered, []);
  assert.deepEqual(await app.invoke('start', { ...admission, outputDeviceId: outputs[0].id }), { ok: true });
  assert.equal(app.children.length, 1);
  assert.deepEqual(await app.invoke('list-outputs'), outputs);
  await app.invoke('stop', { callId: admission.callId });
  assert.equal(app.children[0].exitCode, 0);
});

test('an idle output probe exits and a later call starts a fresh helper', { timeout: 5000 }, async (t) => {
  const app = setup(t, { outputProbeIdleMs: 25 });
  assert.deepEqual(await app.invoke('list-outputs'), outputs);
  assert.deepEqual(await once(app.children[0], 'close'), [0, null]);
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  assert.equal(app.children.length, 2);
});

test('navigation closes an output probe before the next document starts a call', { timeout: 5000 }, async (t) => {
  const app = setup(t);
  assert.deepEqual(await app.invoke('list-outputs'), outputs);
  const closed = once(app.children[0], 'close');
  app.webContents.emit('did-navigate');
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  assert.deepEqual(await closed, [0, null]);
  assert.equal(app.children.length, 2);
});

test('native voice validates gain maps and forwards gains and fallback state', { timeout: 5000 }, async (t) => {
  const app = setup(t, { mode: 'gains' });
  for (const fields of [
    { volumes: null }, { volumes: [] }, { volumes: new Map() },
    { volumes: { microphone: 1 } }, { volumes: { TR_: 1 } },
    { volumes: { TR_mic: -0.1 } }, { volumes: { TR_mic: 2.01 } },
    { volumes: { TR_mic: '1' } }, { volumes: { TR_mic: NaN } },
    { volumes: Object.fromEntries(Array.from({ length: 129 }, (_, i) => ['TR_' + i, 1])) },
    { masterVolume: null }, { masterVolume: '1' }, { masterVolume: Infinity }, { masterVolume: 2.01 }
  ]) {
    assert.deepEqual(app.invoke('start', { ...admission, ...fields }), { ok: false, code: 'bad-payload' });
    assert.deepEqual(app.invoke('update', { callId: admission.callId, ...fields }),
      { ok: false, code: 'bad-payload' });
  }
  assert.deepEqual(await app.invoke('start', {
    ...admission, volumes: { TR_mic: 1.5 }, masterVolume: 2
  }), { ok: true });
  const device = once(app.events, 'device');
  assert.deepEqual(await app.invoke('update', {
    callId: admission.callId, volumes: {}, masterVolume: 0, outputDeviceId: 'disconnected'
  }), { ok: true });
  assert.deepEqual((await device)[0], {
    callId: admission.callId, kind: 'device', outputDeviceId: 'disconnected',
    effectiveOutputDeviceId: 'test-output', defaultOutputDeviceId: 'test-output',
    fallback: 'selected-output-unavailable', muted: false
  });
});

for (const muted of [false, true]) {
  test(`native voice faults promptly on child exit with muted=${muted} and permits a new call`,
    { timeout: 8000 }, async (t) => {
      const app = setup(t);
      const ready = once(app.events, 'media-ready');
      const initialStats = once(app.events, 'stats');
      assert.deepEqual(await app.invoke('start', admission), { ok: true });
      assert.deepEqual((await ready)[0], { callId: 'call-a', kind: 'media-ready' });
      const { at, ...sample } = (await initialStats)[0];
      assert.ok(Math.abs(Date.now() - at) < 5000);
      assert.deepEqual(sample, {
        callId: 'call-a', kind: 'stats', jitterBufferDelaySeconds: 0.125, jitterBufferEmittedCount: 48,
        concealedSamples: 4, silentConcealedSamples: 2, concealmentEvents: 1, totalSamplesReceived: 50,
        packetsLost: -1, rttSeconds: null
      });
      const device = once(app.events, 'device');
      const updatedStats = once(app.events, 'stats');
      assert.deepEqual(await app.invoke('update', {
        callId: 'call-a', tracks: ['TR_mic', 'TR_second'], muted, outputDeviceId: 'test-output'
      }), { ok: true });
      assert.deepEqual((await device)[0], {
        callId: 'call-a', kind: 'device', outputDeviceId: 'test-output', effectiveOutputDeviceId: 'test-output',
        defaultOutputDeviceId: 'test-output', fallback: null, muted
      });
      await updatedStats;

      const beforeKill = app.delivered.length;
      const stopped = once(app.events, 'stopped');
      const fault = once(app.events, 'fault', { signal: AbortSignal.timeout(1000) });
      assert.equal(app.children[0].kill(), true);
      assert.deepEqual((await fault)[0], { callId: 'call-a', kind: 'fault', code: 'helper-exited' });
      assert.deepEqual((await stopped)[0], { callId: 'call-a', kind: 'stopped' });
      assert.deepEqual(app.delivered.slice(beforeKill).map(({ kind }) => kind), ['fault', 'stopped']);
      assert.equal(app.children.length, 1);
      assert.deepEqual(app.invoke('update', { callId: 'call-a', muted: true }), { ok: false, code: 'stale-call' });
      assert.ok(!JSON.stringify(app.delivered).includes(admission.token));

      const newReady = once(app.events, 'media-ready');
      assert.deepEqual(await app.invoke('start', { ...admission, callId: 'call-b' }), { ok: true });
      assert.deepEqual((await newReady)[0], { callId: 'call-b', kind: 'media-ready' });
      assert.equal(app.children.length, 2);
    });
}

test('native voice faults when a child exits before acknowledging deafen', { timeout: 5000 }, async (t) => {
  const app = setup(t, { mode: 'lost-update-reply' });
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  const fault = once(app.events, 'fault');
  assert.deepEqual(await app.invoke('update', { callId: 'call-a', muted: true, outputDeviceId: null }), {
    ok: false, code: 'helper-exited'
  });
  assert.deepEqual((await fault)[0], { callId: 'call-a', kind: 'fault', code: 'helper-exited' });
  assert.equal(app.children.length, 1);
});

test('a hung control pipe is killed before duplicate stops allow browser fallback', { timeout: 5000 }, async (t) => {
  const app = setup(t, { mode: 'hung-control' });
  const device = once(app.events, 'device');
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  const child = app.children[0];
  assert.equal((await device)[0].muted, false);
  const stopped = once(app.events, 'stopped').then(() => assert.equal(child.signalCode, 'SIGTERM'));
  const before = performance.now();
  const stop = () => app.invoke('stop', { callId: admission.callId }).then(() => {
    assert.equal(child.signalCode, 'SIGTERM');
    assert.ok(performance.now() - before < 1000, 'the renderer restores voice after one second');
  });
  await Promise.all([stop(), stop(), stopped]);
  assert.equal(app.delivered.filter((event) => event.kind === 'stopped').length, 1);
});

async function setupPttOwner(t, { mode, privateCall = false, pttCutoffMs } = {}) {
  const app = setup(t, {
    mode, pttCutoffMs, enableOwnerV2: !privateCall, enablePrivateV1: privateCall,
    probePrivateVoice: () => true,
    attachPrivateAgreement: () => ({ status: () => ({ phase: 'secured' }), stop() {} })
  });
  if (privateCall) {
    const admission = privateAdmission();
    const ref = { callId: admission.callId, generation: admission.generation };
    const command = (command, payload) => app.invoke('private-command', { ...ref, command, payload });
    await app.invoke('get-capability');
    assert.deepEqual(await app.invoke('private-start', admission), { ok: true });
    assert.deepEqual(await command('owner-arm', {}), { armed: true });
    app.mic = (enabled, pressId) => command('owner-mic', {
      enabled, inputDevice: null, ...(pressId !== undefined && { pressId })
    });
    app.snapshot = () => command('owner-snapshot', {});
  } else {
    const admission = ownerAdmission();
    const ref = { callId: admission.callId, leaseId: admission.leaseId };
    assert.deepEqual(await app.invoke('owner-start', admission), { ok: true });
    assert.deepEqual(await app.invoke('owner-arm', { ...ref, expiresAt: admission.expiresAt }), { ok: true });
    app.mic = (enabled, pressId) => app.invoke('owner-mic', {
      ...ref, enabled, inputDeviceId: null, ...(pressId !== undefined && { pressId })
    });
    app.snapshot = () => app.invoke('owner-snapshot', ref);
  }
  return app;
}

for (const privateCall of [false, true]) {
  const ownerKind = privateCall ? 'private owner' : 'room owner';
  test(`${ownerKind} physically mutes on global key-up and refuses delayed renderer presses`, async t => {
    const app = await setupPttOwner(t, { privateCall });
    const pressed = privateCall ? { enabled: true } : { ok: true };
    const released = privateCall ? { enabled: false, pttReleased: true } : { ok: true, pttReleased: true };
    const press = app.press();
    assert.equal(app.press(), press);
    assert.deepEqual(await app.mic(true, press), pressed);
    assert.equal((await app.snapshot()).localSpeaking, true);

    assert.equal(app.release(), press);
    assert.equal((await app.snapshot()).localSpeaking, false);
    assert.deepEqual(await app.mic(true, press), released);
    assert.equal((await app.snapshot()).localSpeaking, false);

    const next = app.press();
    assert.ok(next > press);
    assert.deepEqual(await app.mic(true, press), released);
    assert.deepEqual(await app.mic(true, next), pressed);
    assert.equal((await app.snapshot()).localSpeaking, true);
    app.release();

    const unrelated = app.press();
    assert.deepEqual(await app.mic(true), pressed);
    assert.equal(app.release(), unrelated);
    assert.equal((await app.snapshot()).localSpeaking, true, 'untagged microphone intent remains active');
  });
}

test('key-up overtakes a pending native microphone enable receipt', async t => {
  const app = await setupPttOwner(t, { mode: 'delayed-ptt-enable' });
  const press = app.press();
  const enable = app.mic(true, press);
  assert.equal(app.release(), press);
  assert.equal((await app.snapshot()).localSpeaking, false);
  assert.deepEqual(await enable, { ok: true, pttReleased: true });
});

test('a held global press cannot open the next native owner after the original call stops', async t => {
  const app = await setupPttOwner(t);
  const press = app.press();
  const first = ownerAdmission();
  await app.invoke('stop', { callId: first.callId });
  const next = { ...ownerAdmission(), callId: 'call-b', generation: 'f'.repeat(32) };
  const ref = { callId: next.callId, leaseId: next.leaseId };
  assert.deepEqual(await app.invoke('owner-start', next), { ok: true });
  assert.deepEqual(await app.invoke('owner-arm', { ...ref, expiresAt: next.expiresAt }), { ok: true });
  assert.deepEqual(await app.invoke('owner-mic', { ...ref, enabled: true, inputDeviceId: null, pressId: press }), {
    ok: true, pttReleased: true
  });
  app.release();
  assert.equal((await app.invoke('owner-snapshot', ref)).localSpeaking, false);
});

for (const [mode, code] of [['blocked-ptt-cutoff', 'request-timeout'], ['refused-ptt-cutoff', 'bad-response']]) {
  test(`global key-up forces a helper exit on ${code}`, { timeout: 5000 }, async t => {
    const app = await setupPttOwner(t, { mode, pttCutoffMs: 65 });
    const press = app.press();
    assert.deepEqual(await app.mic(true, press), { ok: true });
    const fault = once(app.events, 'fault');
    const exit = once(app.children[0], 'close');
    app.release();
    assert.deepEqual(await exit, [null, 'SIGTERM']);
    assert.equal((await fault)[0].code, code);
  });
}

test('a stalled owner microphone preserves the input fault through process retirement', async (t) => {
  const app = setup(t, { mode: 'lost-input', enableOwnerV2: true });
  const start = ownerAdmission();
  const ref = { callId: start.callId, leaseId: start.leaseId };
  assert.deepEqual(await app.invoke('owner-start', start), { ok: true });
  assert.deepEqual(await app.invoke('owner-arm', { ...ref, expiresAt: start.expiresAt }), { ok: true });
  const fault = once(app.events, 'fault');
  assert.deepEqual(await app.invoke('owner-mic', { ...ref, enabled: true, inputDeviceId: null }), { ok: true });
  assert.equal((await fault)[0].code, 'input-unavailable');
  assert.ok(app.children[0].exitCode !== null || app.children[0].signalCode !== null);
});

for (const mode of ['failed-unmute', 'lost-playout']) {
  test(`native voice reports ${mode} and stops before signalling browser fallback`, { timeout: 5000 }, async (t) => {
    const app = setup(t, { mode });
    const muted = mode === 'failed-unmute';
    assert.deepEqual(await app.invoke('start', { ...admission, muted }), { ok: true });
    const child = app.children[0];
    const fault = once(app.events, 'fault').then(([event]) => {
      assert.equal(child.signalCode, 'SIGTERM');
      return event;
    });
    const stopped = once(app.events, 'stopped');
    if (muted) {
      assert.deepEqual(await app.invoke('update', { callId: admission.callId, muted: false }), {
        ok: false, code: 'output-not-rendering'
      });
    }
    assert.deepEqual(await fault, { callId: admission.callId, kind: 'fault', code: 'output-not-rendering' });
    await stopped;
    assert.deepEqual(app.delivered.slice(-3).map((event) => [event.kind, event.muted]), [
      ['device', true], ['fault', undefined], ['stopped', undefined]
    ]);
    assert.equal(app.children.length, 1);
  });
}

test('native voice faults if the child exits during its first join', { timeout: 5000 }, async (t) => {
  const app = setup(t, { mode: 'lost-join-reply' });
  const fault = once(app.events, 'fault');
  assert.deepEqual(await app.invoke('start', { ...admission, muted: true }), { ok: false, code: 'helper-exited' });
  assert.deepEqual((await fault)[0], { callId: 'call-a', kind: 'fault', code: 'helper-exited' });
  assert.equal(app.children.length, 1);
});

test('replacing a native call shuts down its helper and fences updates and stops by call ID', { timeout: 5000 }, async (t) => {
  const app = setup(t);
  assert.deepEqual(await app.invoke('start', admission), { ok: true });
  const replaced = once(app.events, 'stopped');
  assert.deepEqual(await app.invoke('start', { ...admission, callId: 'call-b' }), { ok: true });
  assert.deepEqual((await replaced)[0], { callId: 'call-a', kind: 'stopped' });
  assert.equal(app.children[0].exitCode, 0);
  assert.deepEqual(app.invoke('update', { callId: 'call-a', muted: true }), { ok: false, code: 'stale-call' });
  assert.equal(await app.invoke('stop', { callId: 'call-a' }), undefined);
  assert.equal(app.children[1].exitCode, null);
  const stopped = once(app.events, 'stopped');
  assert.equal(await app.invoke('stop', { callId: 'call-b' }), undefined);
  assert.deepEqual((await stopped)[0], { callId: 'call-b', kind: 'stopped' });
  assert.equal(app.children[1].exitCode, 0);
});

test('document replacement cancels a pending join and its queued mutation', { timeout: 5000 }, async (t) => {
  const app = setup(t, { mode: 'slow-join' });
  const joining = once(app.events, 'transport');
  const started = app.invoke('start', admission);
  await joining;
  const oldChildClosed = once(app.children[0], 'close');
  const updated = app.invoke('update', { callId: admission.callId, muted: true });
  app.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.deepEqual(await oldChildClosed, [0, null]);
  assert.equal((await started).ok, false);
  assert.deepEqual(await updated, { ok: false, code: 'session-stopped' });

  const oldSender = { ...app.sender };
  const newFrame = { ...app.frame };
  app.webContents.mainFrame = newFrame;
  app.sender.senderFrame = newFrame;
  app.webContents.emit('did-navigate');
  assert.throws(() => app.invokeFrom(oldSender, 'start', admission), { code: 'untrusted-frame' });
  assert.deepEqual(await app.invoke('start', { ...admission, callId: 'call-new' }), { ok: true });
  assert.deepEqual(app.delivered.filter((event) => event.callId === admission.callId), [
    { callId: admission.callId, kind: 'transport', state: 'reconnecting' }
  ]);
});

for (const trigger of ['reload', 'navigation', 'renderer exit', 'window close', 'quit']) {
  test(`native voice stops and fences the old document on ${trigger}`, { timeout: 5000 }, async (t) => {
    const app = setup(t);
    assert.deepEqual(await app.invoke('start', admission), { ok: true });
    const closed = once(app.children[0], 'close');
    switch (trigger) {
      case 'reload':
      case 'navigation':
        app.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
        app.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
        assert.equal(app.children[0].exitCode, null);
        app.webContents.emit('did-start-navigation', {
          isMainFrame: true, isSameDocument: false,
          url: trigger === 'reload' ? app.frame.url : `${origin}/other`
        });
        break;
      case 'renderer exit':
        app.webContents.emit('render-process-gone');
        break;
      case 'window close':
        app.window.emit('closed');
        break;
      case 'quit': {
        let quit = false;
        const handler = app.quit({ quit() { quit = true; } });
        assert.equal(handler({ preventDefault() {} }), true);
        await closed;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(quit, true);
        break;
      }
    }
    assert.throws(() => app.invoke('start', admission), { code: 'untrusted-frame' });
    assert.deepEqual(await closed, [0, null]);
    assert.equal(app.children.length, 1);
  });
}
