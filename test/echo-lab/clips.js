'use strict';

// Cuts time-aligned WAV clips at unchanged level, under neutral names with the
// key in a separate file. Usage:
//   node test/echo-lab/clips.js <scenes.json> <out-dir>
// A scene is { "title", "run": <analyzed run directory>, "from", "to" } in seconds.
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { RATE, readPcm, writeWav } = require('./audio');

const SIGNALS = [
  ['mic', 'microphone with echo'],
  ['reference', 'offline reference (same APM, ideal alignment, no mute or gap)'],
  ['observer', 'native output as the other participant records it'],
  ['near', 'clean near-end voice']
];

function main(scenesFile, out) {
  mkdirSync(out, { recursive: true });
  const items = JSON.parse(readFileSync(scenesFile)).flatMap((scene, index) =>
    SIGNALS.map(([signal, label]) => ({ scene, index, signal, label })));
  let seed = 20261223;
  for (let i = items.length - 1; i > 0; i--) {
    seed = (seed * 48271) % 2147483647;
    const j = seed % (i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  const key = [];
  items.forEach((item, i) => {
    const name = 'clip-' + String(i + 1).padStart(2, '0') + '.wav';
    const { from, to, run } = item.scene;
    writeWav(path.join(out, name), readPcm(path.join(run, 'aligned-' + item.signal + '.pcm'))
      .subarray(from * RATE, to * RATE));
    key.push({ ...item, name });
  });
  const scenes = [...new Set(key.map(item => item.index))].sort((a, b) => a - b).map(index => {
    const rows = key.filter(item => item.index === index);
    const { title, from, to, run } = rows[0].scene;
    return ['## ' + (index + 1) + '. ' + title, '',
      'Run `' + path.basename(run) + '`, seconds ' + from + '-' + to + '.', '',
      ...SIGNALS.map(([signal, label]) => '- ' + rows.find(row => row.signal === signal).name + ': ' + label), ''
    ].join('\n');
  });
  writeFileSync(path.join(out, 'key.md'), ['# Key', '',
    'Read only after listening. Clips of one scene share the timeline and the playback gain.', '', ...scenes].join('\n'));
}

main(process.argv[2], process.argv[3]);
