'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { lag, measure, shift } = require('./echo-lab/metrics');

const RATE = 48000;

// Bursts of band noise on a fixed schedule, at about -26 dBFS.
function voice(seed, windows) {
  const out = new Float64Array(12 * RATE);
  let state = seed, low = 0;
  for (const [from, to] of windows) {
    for (let i = from * RATE; i < to * RATE; i++) {
      state = (state * 48271) % 2147483647;
      low += 0.3 * (2 * state / 2147483647 - 1 - low);
      out[i] = low * 0.21;
    }
  }
  return out;
}

const near = voice(7, [[5, 7], [8, 10]]);
const echo = voice(11, [[0, 4], [8, 10]]);
const mixed = (nearGain, echoGain) => near.map((value, i) => nearGain * value + echoGain * echo[i]);

test('echo metrics separate a level change from cancellation', () => {
  const result = measure({ near, echo, out: mixed(2, 0.2), levelDb: 0 });
  assert.ok(Math.abs(result.nearGainDb - 6.02) < 0.3);
  // The echo fell 14 dB while the near voice rose 6 dB.
  assert.ok(Math.abs(result.far.rawReductionDb - 14) < 0.3);
  assert.ok(Math.abs(result.far.reductionDb - 20) < 0.3);
  assert.equal(result.nearOnly.lostShare, 0);
  assert.equal(result.double.lostShare, 0);
});

test('echo metrics count near speech that was suppressed in double talk', () => {
  const out = mixed(1, 0).map((value, i) => i >= 9 * RATE ? value * 0.05 : value);
  const result = measure({ near, echo, out, levelDb: 0 });
  assert.equal(result.nearOnly.lostShare, 0);
  assert.ok(Math.abs(result.double.lostShare - 0.5) < 0.05, String(result.double.lostShare));
});

test('echo metrics report when cancellation took hold', () => {
  const out = mixed(1, 0).map((value, i) => value + (i < RATE ? echo[i] : 0.001 * echo[i]));
  const result = measure({ near, echo, out, levelDb: 0 });
  assert.equal(result.far.convergenceSeconds, 1.5);
});

test('processing delay is found and removed', () => {
  const delayed = shift(near, -321, near.length);
  assert.equal(lag(near.subarray(5 * RATE, 7 * RATE), delayed.subarray(5 * RATE, 8 * RATE), 0, 2400), 321);
});
