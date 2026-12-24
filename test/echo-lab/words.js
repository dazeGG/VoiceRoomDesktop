'use strict';

// Near-end word loss with the installed Windows recognizer. The clean near
// voice through the same recognizer is the floor. Usage:
//   node test/echo-lab/words.js <stimulus-dir> <runs-dir> <out.json> [name-filter]
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { RATE, readPcm, resample, writeWav } = require('./audio');

const [stimulus, runs, out, filter = ''] = process.argv.slice(2);
const schedule = JSON.parse(readFileSync(path.join(stimulus, 'schedule.json')));

const normal = text => text.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean);

// Share of spoken words found in order (longest common subsequence).
function recalled(spoken, heard) {
  const row = new Array(heard.length + 1).fill(0);
  for (const word of spoken) {
    let diagonal = 0;
    for (let j = 1; j <= heard.length; j++) {
      const above = row[j];
      row[j] = word === heard[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1]);
      diagonal = above;
    }
  }
  return row[heard.length] / spoken.length;
}

function cut(file, target) {
  const signal = readPcm(file);
  return schedule.nearWindows.map(([from, to], index) => {
    const name = target + '-' + index + '.wav';
    writeWav(name, resample(signal.subarray(from * RATE, Math.min(signal.length, (to + 0.5) * RATE)), RATE, 16000), 16000);
    return name;
  });
}

const temp = path.join(path.dirname(out), 'words');
mkdirSync(temp, { recursive: true });
const items = [{ run: 'clean', signal: 'clean', files: cut(path.join(stimulus, 'near-clean.pcm'), path.join(temp, 'clean')) }];
for (const name of readdirSync(runs)) {
  if (!name.includes(filter) || !existsSync(path.join(runs, name, 'metrics.json'))) continue;
  for (const signal of ['native', 'observer', 'reference']) {
    const file = path.join(runs, name, 'aligned-' + signal + '.pcm');
    items.push({ run: name, signal, files: cut(file, path.join(temp, name + '-' + signal)) });
  }
}
const list = path.join(temp, 'list.txt');
writeFileSync(list, items.flatMap(item => item.files).join('\n'));
const texts = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-File', path.join(__dirname, 'recognize.ps1'), '-List', list], { encoding: 'utf8', windowsHide: true,
  maxBuffer: 1 << 26 }));
const spoken = schedule.words.filter(word => word.track === 'nearVoice');
const report = items.map(({ run, signal, files }) => {
  const windows = schedule.nearWindows.map(([from, to], index) => recalled(
    normal(spoken.filter(word => word.from >= from && word.from < to).map(word => word.text).join(' ')),
    normal(texts[files[index]] ?? '')));
  // Windows 0 and 2 are near-only, window 1 is double talk.
  return { run, signal, nearOnly: (windows[0] + windows[2]) / 2, double: windows[1] };
});
writeFileSync(out, JSON.stringify(report, null, 1));
for (const item of report) console.log(item.run, item.signal, item.nearOnly.toFixed(2), item.double.toFixed(2));
