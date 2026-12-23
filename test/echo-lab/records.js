'use strict';

// events.bin of a measured run: what was played, what entered APM and what it
// returned, in the order it happened.
const { readFileSync, writeFileSync } = require('node:fs');
const { BLOCK, RATE, toPcm } = require('./audio');

const HEADER = 16;
const SIZE = HEADER + BLOCK * 2;
const NONE = 0xffffffff;

function readEvents(file) {
  const data = readFileSync(file);
  const events = { r: [], d: [], c: [], p: [], all: [] };
  let gated = false;
  for (let at = 0; at + SIZE <= data.length; at += SIZE) {
    const event = {
      type: String.fromCharCode(data.readUInt32LE(at)),
      a: data.readUInt32LE(at + 4), b: data.readUInt32LE(at + 8),
      pcm: data.subarray(at + HEADER, at + SIZE)
    };
    if (event.type === 'g') {
      gated = true;
      continue;
    }
    // The microphone block recorded last never reached APM.
    if (event.type === 'x') {
      const dropped = events.c.pop();
      events.all.splice(events.all.lastIndexOf(dropped), 1);
      continue;
    }
    // Played, but APM was not given it as reference.
    if (event.type === 'r') {
      event.gated = gated;
      gated = false;
    }
    events[event.type].push(event);
    events.all.push(event);
  }
  return events;
}

function record(type, pcm) {
  const out = Buffer.alloc(SIZE);
  out.writeUInt32LE(type.charCodeAt(0), 0);
  pcm.copy(out, HEADER);
  return out;
}

// The run lined up on the near-end clock: block k holds what the microphone
// saw when the near end was at k, the near end itself and the echo alone.
function timeline(events, speech, blocks) {
  const first = events.c.findIndex(event => event.b !== NONE);
  if (first < 0) throw new Error('the near-end clock never started');
  const captured = events.c.slice(first);
  const played = new Map(events.r.map(event => [event.a, event.pcm]));
  const count = Math.min(blocks, captured.length, events.p.length - first);
  const mic = new Float64Array(count * BLOCK), out = new Float64Array(count * BLOCK);
  const near = new Float64Array(count * BLOCK), render = new Float64Array(count * BLOCK);
  let underflows = 0;
  const offsets = new Set();
  for (let k = 0; k < count; k++) {
    const event = captured[k], position = event.b === NONE ? k : event.b;
    const block = played.get(event.a);
    if (event.a === NONE) underflows++;
    else offsets.add(event.a - position);
    for (let i = 0; i < BLOCK; i++) {
      mic[k * BLOCK + i] = event.pcm.readInt16LE(i * 2) / 32768;
      out[k * BLOCK + i] = events.p[first + k].pcm.readInt16LE(i * 2) / 32768;
      near[k * BLOCK + i] = speech[position * BLOCK + i] ?? 0;
      if (block) render[k * BLOCK + i] = block.readInt16LE(i * 2) / 32768;
    }
  }
  const echo = mic.map((value, i) => value - near[i]);
  return { mic, out, near, echo, render, played, captured, underflows, offsets: offsets.size };
}

// The same signals as this run, with the reverse stream ahead of its echo by a
// fixed delay and nothing missing: what APM does under ideal conditions.
function idealRecords(file, run, events, speech, blocks) {
  const first = events.c.find(event => event.b !== NONE && event.a !== NONE);
  const origin = first.a - first.b;
  const played = new Map(events.r.map(event => [event.a, event.pcm]));
  const silence = Buffer.alloc(BLOCK * 2);
  const warmup = 150;
  const [jumpAt, jumpMs] = (run.jump ?? '').split(':').map(Number);
  const sides = new Map(events.d.map(event => [event.a, event.pcm]));
  const chunks = [];
  for (let k = -warmup; k < blocks; k++) {
    const delay = (run.jump && k >= jumpAt ? jumpMs : run.delayMs ?? 50) / 10;
    const source = played.get(origin + k) ?? silence;
    const mic = new Float64Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      mic[i] = (k < 0 ? 0 : speech[k * BLOCK + i] ?? 0) + run.echoGain * source.readInt16LE(i * 2) / 32768;
    }
    const side = sides.get(origin + k + delay);
    if (side) chunks.push(record('d', side));
    chunks.push(record('r', played.get(origin + k + delay) ?? silence), record('c', toPcm(mic)));
  }
  writeFileSync(file, Buffer.concat(chunks));
  return warmup * BLOCK;
}

// The live reverse and microphone blocks in their live order.
function replayRecords(file, events) {
  // A withheld block leaves out its stereo difference too.
  const withheld = new Set(events.r.filter(event => event.gated).map(event => event.a));
  writeFileSync(file, Buffer.concat(events.all
    .filter(event => event.type !== 'p' && !((event.type === 'r' || event.type === 'd') && withheld.has(event.a)))
    .map(event => record(event.type, event.pcm))));
  return events.c.findIndex(event => event.b !== NONE) * BLOCK;
}

module.exports = { NONE, RATE, idealRecords, readEvents, replayRecords, timeline };
