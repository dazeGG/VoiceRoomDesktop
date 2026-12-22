'use strict';

const assert = require('node:assert/strict');
const { createDecoder, encode, VERSION } = require('../../electron/native/voice-frames');

const [epoch, , processMode, fixtureMode] = process.argv.slice(2);
const ownerV2 = processMode === '--owner-v2';
const privateV1 = processMode === '--private-v1';
const mode = ownerV2 || privateV1 ? fixtureMode : processMode;
const device = {
  outputDevice: null,
  effectiveOutputDevice: 'test-output',
  defaultOutputDevice: 'test-output',
  fallback: null,
  muted: false,
  captureEnabled: false,
  captureInitialized: false,
  outputs: [{ id: 'test-output', name: 'Test output', isDefault: true }]
};
let trackCount = 0;
let joined = false;
let sequence = 0;
let generation;
const ownerMedia = () => ({ generation, sequence: ++sequence, peers: [], localSpeaking: device.captureEnabled, localLevel: device.captureEnabled ? 0.5 : 0 });
const send = (kind, payload, id = 0) => {
  process.stdout.write(encode({ v: VERSION, epoch, kind, id, payload }));
};

send('hello', {
  helperVersion: '0.1.0',
  capabilities: { receive: true, capture: ownerV2 || privateV1, publish: ownerV2 || privateV1, outputSelection: true,
    ...(ownerV2 && { ownerVersion: 2 }), ...(ownerV2 && ['playout', 'blocked-video'].includes(mode) && { browserPlayoutVersion: 1 }),
    ...(privateV1 && { privateVersion: 1, ...(mode === 'private-media' && { privatePlayoutVersion: 1 }) }) }
});
send('ready', { captureInitialized: false });
if (mode === 'stalled') setInterval(() => {}, 1000);

const onFrame = ({ id, kind, payload }) => {
  const reply = (data) => send('response', { command: kind, data }, id);
  const publishState = () => {
    send('device', device);
    send('stats', {
      jitterBufferDelay: 0.125,
      jitterBufferEmittedCount: 48 * trackCount,
      concealedSamples: 4,
      silentConcealedSamples: 2,
      concealmentEvents: 1,
      totalSamplesReceived: 50 * trackCount,
      packetsLost: -1,
      rtt: null,
      captureSessions: 0,
      renderSessions: device.muted ? 0 : 1,
      ...(mode === 'render-health' && {
        renderGeneration: 2, renderPulls: 17, lastRenderPullAgeMs: 180, packetsReceived: 90,
        playoutRunning: false, receiveStreams: 0, requestedTracks: 2, desiredTracks: 1, attachedTracks: 0
      }),
      ...(mode === 'lost-subscription' && {
        renderGeneration: 1, renderPulls: 17, lastRenderPullAgeMs: 180, packetsReceived: 90,
        playoutRunning: false, receiveStreams: 0, requestedTracks: 1, desiredTracks: 1, attachedTracks: 1,
        recoveringTracks: 1
      })
    });
  };
  switch (kind) {
    case 'private-join':
      assert.equal(privateV1, true);
      generation = payload.generation;
      joined = true;
      reply({ identity: payload.localPeer, room: payload.room, captureInitialized: false });
      if (mode === 'blocked-private') {
        process.stdin.pause();
        setInterval(() => {}, 1000);
      }
      break;
    case 'owner-join':
      assert.equal(ownerV2, true);
      generation = payload.generation;
      joined = true;
      reply({ identity: payload.identity, room: payload.room, captureInitialized: false });
      send('owner-media', ownerMedia());
      if (mode === 'blocked-video') {
        process.stdin.pause();
        setInterval(() => {}, 1000);
      }
      break;
    case 'owner-arm':
      reply({ armed: true });
      break;
    case 'owner-mic':
      if (!payload.enabled && mode === 'refused-ptt-cutoff') {
        reply({ enabled: true });
        break;
      }
      device.captureEnabled = payload.enabled;
      device.captureInitialized = payload.enabled;
      if (payload.enabled && mode === 'delayed-ptt-enable') {
        setTimeout(() => reply({ enabled: true }), 150);
      } else {
        reply({ enabled: payload.enabled });
      }
      if (payload.enabled && mode === 'blocked-ptt-cutoff') {
        process.stdin.pause();
        setInterval(() => {}, 1000);
      }
      if (payload.enabled && mode === 'lost-input') setTimeout(() => send('fault', { code: 'input-unavailable' }), 20);
      break;
    case 'list-inputs':
      reply({ inputs: [{ id: 'mic', name: 'Mic', isDefault: true }] });
      break;
    case 'owner-processing':
      reply({ applied: true });
      break;
    case 'owner-snapshot':
      reply(ownerMedia());
      break;
    case 'list-outputs':
      reply({ outputs: device.outputs });
      break;
    case 'join': {
      if (mode === 'gains') {
        assert.deepEqual(payload.volumes, { TR_mic: 1.5 });
        assert.equal(payload.masterVolume, 2);
      }
      if (mode === 'lost-join-reply') process.exit(1);
      if (mode === 'slow-join') {
        send('transport', { state: 'reconnecting' });
        break;
      }
      joined = true;
      device.muted = payload.muted;
      device.outputDevice = payload.outputDevice ?? null;
      trackCount = payload.tracks?.length ?? 0;
      reply(device);
      if (['bridge', 'render-health', 'hung-control', 'failed-unmute', 'lost-playout', 'lost-subscription'].includes(mode)) {
        send('transport', { state: 'connected' });
        send('media-ready', { captureInitialized: false });
        publishState();
      }
      if (mode === 'hung-control') {
        // Keep a live media path independently of the unread control pipe.
        process.stdin.pause();
        setInterval(() => {}, 1000);
      }
      if (mode === 'lost-subscription') setTimeout(() => send('fault', { code: 'subscription-lost' }), 100);
      if (mode === 'lost-playout') {
        setTimeout(() => {
          device.muted = true;
          send('device', device);
          send('fault', { code: 'output-not-rendering' });
        }, 100);
      }
      break;
    }
    case 'update':
      if (mode === 'gains') {
        assert.deepEqual(payload.volumes, {});
        assert.equal(payload.masterVolume, 0);
        assert.equal(payload.outputDevice, 'disconnected');
        device.fallback = 'selected-output-unavailable';
      }
      if (mode === 'failed-unmute' && payload.muted === false) {
        send('device', device);
        send('error', { command: kind, code: 'output-not-rendering' }, id);
        setInterval(() => {}, 1000);
        return;
      }
      if (Object.hasOwn(payload, 'muted')) device.muted = payload.muted;
      if (Object.hasOwn(payload, 'outputDevice')) device.outputDevice = payload.outputDevice;
      if (Object.hasOwn(payload, 'tracks')) trackCount = payload.tracks.length;
      if (mode === 'lost-update-reply') process.exit(1);
      reply(device);
      publishState();
      break;
    case 'output-mute':
      if (!joined) {
        send('error', { command: kind, code: 'not-joined' }, id);
        break;
      }
      device.muted = payload.muted;
      reply(device);
      break;
    case 'output-device':
      if (mode === 'normal') {
        reply(device);
        break;
      }
      device.muted = true;
      send('error', { command: kind, code: 'device-switch-failed' }, id);
      send('device', device);
      process.stdout.end(() => process.exit(1));
      break;
    case 'shutdown':
      if (mode === 'stalled' || (joined && mode === 'failed-unmute')) return;
      reply({});
      process.stdout.end(() => process.exit(0));
      break;
    default:
      reply({});
  }
};

if (mode === 'playout') {
  let pending = Buffer.alloc(0);
  let playoutSequence = 0;
  process.stdin.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const end = 4 + pending.readUInt32LE();
      if (pending.length < end) return;
      const frame = JSON.parse(pending.subarray(4, end));
      const isPlayout = frame.kind === 'owner-playout';
      const size = end + (isPlayout ? 3840 : 0);
      if (pending.length < size) return;
      if (isPlayout) {
        assert.ok(ownerV2 && joined);
        assert.deepEqual(frame.payload, { sequence: ++playoutSequence });
        assert.equal(pending.readInt16LE(end), -12345);
        assert.equal(pending.readInt16LE(size - 2), 12345);
      }
      pending = pending.subarray(size);
      onFrame(frame);
    }
  });
} else {
  process.stdin.on('data', createDecoder(onFrame));
}
