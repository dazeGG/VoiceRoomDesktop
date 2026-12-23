'use strict';

// Builds the speech stimulus: non-repeating sentences, a different voice for
// the near end, and one shared timeline with far-only, near-only, double-talk
// and pause stretches. Usage: node test/echo-lab/stimulus.js <out-dir>
// The measurements use installed Windows voices; the committed tests call
// writeSynthetic, which needs none.
const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { RATE, activeRms, readWav, resample, toPcm } = require('./audio');
const { VOICES, sentence } = require('./voice');

const SECONDS = 46;
// Windows on the near-end clock, in seconds.
const FAR_WINDOWS = [[0, 12], [22, 32], [34, 40]];
const NEAR_WINDOWS = [[14, 20], [22, 32], [40, 46]];
const NEAR_DBFS = -26;
const FAR_DBFS = -20;
const NOISE_DBFS = -65;  // A quiet room behind the near-end voice.

const SPEECH = {
  nearVoice: ['David', [
    'The morning train leaves from platform seven at a quarter past eight.',
    'Please bring the blue folder with the signed contracts.',
    'We can water the garden after the heat breaks.',
    'My neighbor repairs old radios in a small wooden shed.',
    'The library closes early on the last Friday of each month.',
    'Fresh bread from the corner bakery sells out before noon.',
    'I parked the car behind the yellow warehouse.',
    'Their daughter is learning to play the cello this winter.',
    'Check the pressure gauge before you open the valve.',
    'A thin layer of frost covered the bicycle seat.',
    'Send me the photographs when you get back to the office.',
    'The ferry was delayed because of thick fog in the harbor.',
    'Nobody expected the small team to win the final match.',
    'Keep the receipt in case the kettle stops working.'
  ]],
  farMic: ['Zira', [
    'Yesterday we hiked along the ridge until the path turned into loose gravel.',
    'The new schedule moves our weekly review to Thursday afternoon.',
    'I could not find the charger anywhere in the living room.',
    'Seven students volunteered to paint the fence around the school.',
    'The recipe asks for two eggs, a pinch of salt and some grated cheese.',
    'Our flight was rebooked through a city I had never visited.',
    'He measured the window twice and still ordered the wrong glass.',
    'Rain is forecast for the whole weekend, so take a jacket.',
    'The museum opened a quiet room full of very old maps.',
    'She finished the puzzle while the soup was still cooking.',
    'Could you turn the volume down a little before the call starts?',
    'The bridge repairs will take another three weeks.',
    'A brown dog followed us all the way to the bus stop.',
    'They planted apple trees on both sides of the narrow road.',
    'The printer on the second floor is out of paper again.',
    'I will forward the invoice as soon as the bank confirms it.'
  ]],
  farScreen: ['Mark', [
    'Welcome back to the program, where we look at how ordinary things are made.',
    'Today the factory turns raw clay into thousands of kitchen tiles.',
    'First the material passes under a row of heavy steel rollers.',
    'Workers inspect every batch for cracks and uneven color.',
    'The kiln reaches its highest temperature just after midnight.',
    'Once cooled, each piece travels along a gently sloping belt.',
    'Engineers say the biggest challenge is keeping the dust under control.',
    'A second camera checks the edges from a different angle.',
    'Finished boxes are stacked and wrapped by a patient robotic arm.',
    'Next week we visit a vineyard high in the northern hills.',
    'Before that, here is a short report from the weather desk.',
    'Strong winds are expected along the western coast tonight.',
    'Temperatures should recover slowly toward the end of the week.',
    'Drivers are advised to allow extra time on mountain roads.',
    'That is all for now, thank you for watching.',
    'Stay with us for the evening headlines.'
  ]]
};

// Lays the sentences of one timeline out and writes what a run reads.
// `speak(track, index)` returns a sentence at 48 kHz and its words.
function write(out, { seconds = SECONDS, farWindows = FAR_WINDOWS, nearWindows = NEAR_WINDOWS }, speak) {
  mkdirSync(out, { recursive: true });
  const words = [];
  function build(track, windows, dbfs) {
    const signal = new Float64Array(seconds * RATE);
    let next = 0;
    for (const [from, to] of windows) {
      let at = from * RATE;
      while (at < to * RATE - RATE / 2) {
        const { speech, text } = speak(track, next);
        // Trim the synthesizer's silence so the far end starts with sound.
        let first = 0, last = speech.length - 1;
        while (first < last && Math.abs(speech[first]) < 0.01) first++;
        while (last > first && Math.abs(speech[last]) < 0.01) last--;
        const length = Math.min(last - first, to * RATE - at);
        const scale = 10 ** (dbfs / 20) / activeRms(speech.subarray(first, last));
        for (let i = 0; i < length; i++) {
          const fade = Math.min(1, i / 240, (length - i) / 960);
          signal[at + i] = speech[first + i] * scale * fade;
        }
        words.push({ track, from: at / RATE, to: (at + length) / RATE, text });
        next++;
        at += length + Math.round((0.15 + 0.05 * (next % 4)) * RATE);
      }
    }
    return signal;
  }
  const near = build('nearVoice', nearWindows, NEAR_DBFS);
  const farMic = build('farMic', farWindows, FAR_DBFS);
  const farScreen = build('farScreen', farWindows, FAR_DBFS);
  let seed = 1;
  const noise = 10 ** (NOISE_DBFS / 20) * Math.sqrt(3);
  const nearWithRoom = near.map(value => {
    seed = (seed * 48271) % 2147483647;
    return value + noise * (2 * seed / 2147483647 - 1);
  });
  writeFileSync(path.join(out, 'near.pcm'), toPcm(nearWithRoom));
  writeFileSync(path.join(out, 'near-clean.pcm'), toPcm(near));
  writeFileSync(path.join(out, 'far-mic.pcm'), toPcm(farMic));
  writeFileSync(path.join(out, 'far-screen.pcm'), toPcm(farScreen));
  writeFileSync(path.join(out, 'schedule.json'), JSON.stringify({
    seconds, farWindows, nearWindows, nearDbfs: NEAR_DBFS, farDbfs: FAR_DBFS, words
  }, null, 1));
}

function writeSynthetic(out, timeline = {}) {
  write(out, timeline, (track, index) => ({ speech: sentence(VOICES[track], index), text: null }));
}

function main(out) {
  const lines = path.join(out, 'utterances');
  mkdirSync(lines, { recursive: true });
  const script = Object.entries(SPEECH).flatMap(([track, [voice, sentences]]) =>
    sentences.map((text, index) => ({ name: track + '-' + index, voice, text })));
  writeFileSync(path.join(out, 'script.json'), JSON.stringify(script, null, 1));
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(__dirname, 'synthesize.ps1'), '-Script', path.join(out, 'script.json'), '-Out', lines],
  { windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
  write(out, {}, (track, index) => {
    const [, sentences] = SPEECH[track];
    if (index >= sentences.length) throw new Error('not enough sentences for ' + track);
    const wav = readWav(path.join(lines, track + '-' + index + '.wav'));
    return { speech: resample(wav.samples, wav.rate), text: sentences[index] };
  });
}

if (require.main === module) main(path.resolve(process.argv[2]));

module.exports = { writeSynthetic };
