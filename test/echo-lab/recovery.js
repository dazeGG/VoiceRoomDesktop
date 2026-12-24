'use strict';

// Far-only echo reduction around every stretch where the microphone was closed.
// Seconds run on the near-end clock, which keeps running while it is closed.
// Usage: node test/echo-lab/recovery.js <stimulus-dir> <runs-dir>
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { BLOCK, db, energy, readPcm, toFloat } = require('./audio');
const { NONE, readEvents } = require('./records');

// The microphone blocks of the near-end clock with what entered APM as echo and
// what came out, and the clock positions at which capture came back.
function blocks(dir, speech) {
  const events = readEvents(path.join(dir, 'events.bin'));
  const list = [], reopened = [];
  const count = Math.min(events.c.length, events.p.length);
  let previous = null;
  for (let i = 0; i < count; i++) {
    const { b, pcm } = events.c[i];
    if (b === NONE) continue;
    // A closed microphone leaves a hole in the clock.
    if (previous !== null && b - previous > 5) reopened.push(b);
    previous = b;
    const near = speech.subarray(b * BLOCK, (b + 1) * BLOCK);
    const echo = toFloat(pcm).map((value, k) => value - (near[k] ?? 0));
    list.push({ b, out: toFloat(events.p[i].pcm), echo,
      far: energy(near) / BLOCK < 1e-5 && energy(echo) / BLOCK > 1e-5 });
  }
  return { list, reopened };
}

// Echo reduction of the far-only blocks in [from, to) seconds, if there are any.
function reduction(list, from, to) {
  let into = 0, left = 0, count = 0;
  for (const block of list) {
    if (!block.far || block.b < from * 100 || block.b >= to * 100) continue;
    into += energy(block.echo);
    left += energy(block.out);
    count++;
  }
  return count < 10 ? null : db(into / left);
}

function recovery(dir, speech) {
  const { list, reopened } = blocks(dir, speech);
  const at = reopened.map(b => b / 100);
  // A starved echo path rebuilds its delay, which no canceller is judged on.
  const offsets = new Set(readEvents(path.join(dir, 'events.bin')).c
    .filter(event => event.b !== NONE && event.a !== NONE).map(event => event.a - event.b));
  return {
    pairings: offsets.size,
    reopened: at,
    // From the first reopening to the end of the far window that holds it.
    after: at.length ? reduction(list, at[0], 40) : null,
    each: at.map(t => ({ first: reduction(list, t, t + 1), later: reduction(list, t + 0.5, t + 1.5),
      third: reduction(list, t + 2, t + 3) })),
    // The same stretch of the clock whether or not anything was closed.
    window: reduction(list, 34, 40)
  };
}

if (require.main === module) {
  const [stimulus, runs] = process.argv.slice(2);
  const speech = readPcm(path.join(stimulus, 'near-clean.pcm'));
  const groups = new Map();
  for (const name of readdirSync(runs).sort()) {
    const dir = path.join(runs, name);
    if (!existsSync(path.join(dir, 'meta.json'))) continue;
    const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json')));
    if (meta.fault || meta.helperFaults?.length) console.log('CHECK ' + name);
    const key = name.replace(/_\d+$/, '');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(recovery(dir, speech));
  }
  const spread = values => {
    const known = values.filter(value => value !== null && value !== undefined).sort((a, b) => a - b);
    if (!known.length) return '-';
    const middle = known.length >> 1;
    const median = known.length % 2 ? known[middle] : (known[middle - 1] + known[middle]) / 2;
    return median.toFixed(0) + ' [' + known[0].toFixed(0) + ',' + known.at(-1).toFixed(0) + ']';
  };
  for (const [key, results] of groups) {
    console.log(key + '  n=' + results.length + '  reopened=' + results.map(r => r.reopened.length).join(',') +
      '  pairings=' + results.map(r => r.pairings).join(','));
    console.log('  34-40 s ' + spread(results.map(r => r.window)) + '   first reopen to 40 s ' +
      spread(results.map(r => r.after)));
    for (let i = 0; i < (results[0].each.length || 0); i++) {
      console.log('  reopen ' + (i + 1) + ' at ' + spread(results.map(r => r.reopened[i])) +
        ' s: 0-1 s ' + spread(results.map(r => r.each[i]?.first)) +
        ', 0.5-1.5 s ' + spread(results.map(r => r.each[i]?.later)) +
        ', 2-3 s ' + spread(results.map(r => r.each[i]?.third)));
    }
  }
}

module.exports = { recovery };
