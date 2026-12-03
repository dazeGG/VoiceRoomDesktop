'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const { encodePlayout, VERSION } = require('../electron/native/voice-frames');
const { isHello, isReply } = require('../electron/native/voice-protocol');
const { hasPrivateAudio, OWNER_AUDIO } = require('../electron/native/voice-private');

test('inert helper probe supports legacy private voice and only exact private playout versions', () => {
  const legacy = { privateVersion: 1, ownerAudio: OWNER_AUDIO };
  assert.equal(hasPrivateAudio(legacy), true);
  assert.equal(hasPrivateAudio({ ...legacy, privatePlayoutVersion: 1 }), true);
  assert.equal(hasPrivateAudio({ ...legacy, privatePlayoutVersion: 2 }), false);
  assert.equal(hasPrivateAudio({ ...legacy, privatePlayoutVersion: 1, extra: true }), false);
});

test('private playout negotiates only in private mode and carries PCM outside the control JSON', () => {
  const hello = { helperVersion: '0.1.0', capabilities: {
    receive: true, capture: true, publish: true, outputSelection: true,
    privateVersion: 1, privatePlayoutVersion: 1
  } };
  assert.equal(isHello(hello, false, true), true);
  assert.equal(isHello(hello, true, false), false);
  assert.equal(isHello(hello, false, false), false);
  const pcm = new Int16Array(1920);
  pcm[0] = -321;
  const packet = encodePlayout({ v: VERSION, epoch: 'fixture', id: 1,
    kind: 'private-playout', payload: { sequence: 4, pcm } });
  const end = 4 + packet.readUInt32LE();
  assert.deepEqual(JSON.parse(packet.subarray(4, end)).payload, { sequence: 4 });
  assert.equal(packet.length - end, 3840);
  assert.equal(packet.readInt16LE(end), -321);
  for (const command of ['private-playout', 'private-playout-stop']) {
    const reply = { command, data: {} };
    assert.equal(isReply(command, reply, false, true), true);
    assert.equal(isReply(command, reply, true, false), false);
  }
});

test('packaged cues accept fixed call intents and connect only to their mixer input', () => {
  const script = fs.readFileSync(require.resolve('../electron/ui/private-media/cues.js'), 'utf8');
  const window = {};
  vm.runInNewContext(script, { window });
  const frequencies = [], maxGains = [], destinations = [];
  const input = {};
  const context = {
    state: 'running', currentTime: 1,
    createOscillator: () => ({
      frequency: { setValueAtTime: frequency => frequencies.push(frequency) },
      connect() {}, disconnect() {}, start() {}, stop() {}, addEventListener() {}
    }),
    createGain: () => ({
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime: value => maxGains.push(value) },
      connect: dest => destinations.push(dest), disconnect() {}
    })
  };
  const play = options => window.playPrivateMediaCue(context, input, options);
  assert.throws(() => play({ cue: 'arbitrary', volume: 1 }), /private-media-cue/);
  assert.throws(() => play({ cue: 'peer-join', volume: 3 }), /private-media-cue/);
  play({ cue: 'peer-join', volume: 0 });
  assert.deepEqual(frequencies, []);
  play({ cue: 'peer-join', volume: 0.5 });
  assert.deepEqual(frequencies, [520, 760]);
  assert.deepEqual(destinations, [input, input]);
  assert.ok(Math.abs(Math.max(...maxGains) - 0.13) < 1e-9);
});
