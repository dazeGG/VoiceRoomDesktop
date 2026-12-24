'use strict';

// The measured runs. Usage: node test/echo-lab/matrix.js <main|conditions|capture> <out.json>
const { writeFileSync } = require('node:fs');

const CASES = ['mic', 'screen', 'both'];
const LEVELS = [-12, 0, 6];

function main() {
  const runs = [];
  for (let n = 1; n <= 5; n++) {
    for (const kase of CASES) {
      for (const level of LEVELS) runs.push({ case: kase, level, variant: 'production', n });
    }
  }
  // Cancellation alone, without the stages that change level.
  for (let n = 1; n <= 3; n++) for (const level of LEVELS) runs.push({ case: 'both', level, variant: 'aec-only', n });
  for (const level of LEVELS) runs.push({ case: 'both', level, variant: 'bypass', n: 1 });
  return runs;
}

// One changed condition each, against both/0 dB/production.
function conditions() {
  const changes = {
    delay20: { delayMs: 20 },
    delay100: { delayMs: 100 },
    delay250: { delayMs: 250 },
    jump: { jump: '3500:150' },
    switch: { actions: [{ at: 16, kind: 'test-output:default' }, { at: 19, kind: 'test-output:echo' }] },
    mute: { actions: [{ at: 20.5, kind: 'mute' }, { at: 21.5, kind: 'unmute' }] },
    load: { load: true }
  };
  const runs = [];
  for (let n = 1; n <= 3; n++) {
    for (const [condition, change] of Object.entries(changes)) {
      runs.push({ case: 'both', level: 0, variant: 'production', condition, ...change, n });
    }
  }
  return runs;
}

// Capture that is closed while the far end is audible.
function capture() {
  const runs = [];
  for (let n = 1; n <= 3; n++) {
    runs.push({ case: 'mic', level: 0, variant: 'production', condition: 'mutefar', n,
      actions: [{ at: 35, kind: 'mute' }, { at: 35.5, kind: 'unmute' }] });
    runs.push({ case: 'mic', level: 0, variant: 'production', condition: 'lateopen', openAfter: 5, n });
  }
  return runs;
}

// The microphone closes and reopens while the far end is audible.
function gaps() {
  const at = (seconds, kind, extra) => ({ at: seconds, kind, ...extra });
  const conditions = {
    mutefar: { actions: [at(35, 'mute'), at(35.5, 'unmute')] },
    // Six push-to-talk presses, 0.3-1 s apart, during far speech.
    ptt: { openMs: 100, actions: [at(33.5, 'mute'), at(34.2, 'unmute'), at(34.6, 'mute'), at(35, 'unmute'),
      at(35.4, 'mute'), at(36.2, 'unmute'), at(36.5, 'mute'), at(36.9, 'unmute'), at(37.5, 'mute'),
      at(38.1, 'unmute'), at(38.4, 'mute'), at(38.9, 'unmute')] },
    inputchange: { openMs: 300, actions: [at(35.5, 'input', { device: 'test-input:echo2' })] },
    mutepause: { actions: [at(32.4, 'mute'), at(33.4, 'unmute')] },
    longmute: { actions: [at(22.5, 'mute'), at(36, 'unmute')] },
    // Muted over the far end, open again just before the near end speaks alone.
    mutenear: { actions: [at(1, 'mute'), at(13.5, 'unmute')] },
    deafen: { actions: [at(33, 'mute'), at(33.2, 'deafen'), at(36, 'undeafen'), at(36.6, 'unmute')] },
    nogap: {}
  };
  const runs = [];
  for (let n = 1; n <= 5; n++) {
    for (const [condition, change] of Object.entries(conditions)) {
      runs.push({ case: 'mic', level: 0, variant: 'production', condition, ...change, n });
    }
  }
  return runs;
}

// What the fix must not change.
function steady() {
  const runs = [];
  for (let n = 1; n <= 5; n++) {
    for (const level of LEVELS) runs.push({ case: 'both', level, variant: 'production', n });
  }
  for (let n = 1; n <= 3; n++) {
    for (const kase of ['mic', 'screen']) runs.push({ case: kase, level: 0, variant: 'production', n });
    runs.push({ case: 'both', level: 0, variant: 'production', condition: 'switch', n,
      actions: [{ at: 16, kind: 'test-output:default' }, { at: 19, kind: 'test-output:echo' }] });
  }
  return runs;
}

const sets = { main, conditions, capture, gaps, steady };
const [set, out] = process.argv.slice(2);
writeFileSync(out, JSON.stringify(sets[set]().map(run => ({
  name: [run.condition ?? run.case, 'l' + run.level, run.variant, run.n].join('_'), ...run
})), null, 1));
