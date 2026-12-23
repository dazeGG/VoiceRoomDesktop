'use strict';

// Replays one run's recorded APM input with a single change around the stretches
// where capture was closed while audio kept playing, and prints the far-only
// echo reduction for each second of the near-end clock.
// Usage: node test/echo-lab/experiment.js <stimulus-dir> <run-dir> [apm_reference.exe] [from-second]
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { BLOCK, db, energy, readPcm, toFloat } = require('./audio');
const { NONE, readEvents } = require('./records');

const [stimulus, dir, reference = path.join(__dirname,
  '../../native/voice/target/x86_64-pc-windows-msvc/release/examples/apm_reference.exe'),
from = '0'] = process.argv.slice(2);

const speech = readPcm(path.join(stimulus, 'near-clean.pcm'));
const events = readEvents(path.join(dir, 'events.bin'));
const input = events.all.filter(event => event.type !== 'p');

function record(type, pcm = Buffer.alloc(BLOCK * 2)) {
  const bytes = Buffer.alloc(16 + BLOCK * 2);
  bytes.writeUInt32LE(type.charCodeAt(0), 0);
  pcm.copy(bytes, 16);
  return { type, pcm, bytes, b: NONE, added: true };
}

// Stretches of played blocks, after the near-end clock started, with no capture.
const gaps = [];
let played = [], started = false;
for (const event of input) {
  if (event.type === 'r') played.push(event);
  if (event.type !== 'c') continue;
  if (event.b !== NONE) started = true;
  if (started && played.length > 5) gaps.push(played);
  played = [];
}
const closed = new Set(gaps.flat());
const reopened = new Set(gaps.map(gap => gap.at(-1)));

const variants = {
  asRecorded: input,
  noReverseWhileClosed: input.filter(event => !closed.has(event)),
  silentCaptureWhileClosed: input.flatMap(event => closed.has(event) ? [event, record('c')] : [event]),
  resetAtReopen: input.flatMap(event => reopened.has(event) ? [event, record('z')] : [event])
};

console.log('closed: ' + (gaps.map(gap => gap.length * 10 + ' ms').join(', ') || 'never'));
for (const [name, list] of Object.entries(variants)) {
  const records = path.join(dir, 'experiment.records'), output = path.join(dir, 'experiment.pcm');
  writeFileSync(records, Buffer.concat(list.map(event => {
    if (event.bytes) return event.bytes;
    const copy = record(event.type, event.pcm).bytes;
    copy.writeUInt32LE(event.a, 4);
    return copy;
  })));
  execFileSync(reference, [records, output, '1', '1', '1'], { windowsHide: true });
  const out = readPcm(output);
  const seconds = new Map();
  let block = 0;
  for (const event of list) {
    if (event.type !== 'c') continue;
    const k = block++;
    if (event.added || event.b === NONE || event.b < from * 100) continue;
    const near = speech.subarray(event.b * BLOCK, (event.b + 1) * BLOCK);
    const echo = toFloat(event.pcm).map((value, i) => value - (near[i] ?? 0));
    if (energy(near) / BLOCK >= 1e-5 || energy(echo) / BLOCK <= 1e-5) continue;
    const second = seconds.get(Math.floor(event.b / 100)) ?? { count: 0, into: 0, left: 0 };
    second.count++;
    second.into += energy(echo);
    second.left += energy(out, k * BLOCK, (k + 1) * BLOCK);
    seconds.set(Math.floor(event.b / 100), second);
  }
  console.log(name.padEnd(26) + [...seconds].filter(([, s]) => s.count > 10)
    .map(([at, s]) => at + ':' + db(s.into / s.left).toFixed(0)).join(' '));
}
