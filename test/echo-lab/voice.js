'use strict';

// A synthesized voice for the committed tests: the same samples on every
// machine, with no installed Windows voice, download or licensed recording.
// Syllables of a noise consonant and a pitched vowel through three formants,
// in words and sentences, which the canceller and suppressor treat as speech.
const { RATE, resample } = require('./audio');

// First three formants in Hz of common vowels.
const VOWELS = [[730, 1090, 2440], [530, 1840, 2480], [270, 2290, 3010], [570, 840, 2410],
  [300, 870, 2240], [660, 1720, 2410], [490, 1350, 1690], [440, 1020, 2240]];
const WIDTHS = [80, 100, 140];

const VOICES = {
  nearVoice: { seed: 101, pitch: 112, scale: 1 },
  farMic: { seed: 203, pitch: 208, scale: 1.17 },
  farScreen: { seed: 307, pitch: 142, scale: 1.06 }
};

function random(seed) {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}

// A two-pole resonator with unity gain at its peak.
function resonator() {
  let a = 0, b = 0;
  return (input, frequency, width, rate) => {
    const r = Math.exp(-Math.PI * width / rate), c = 2 * r * Math.cos(2 * Math.PI * frequency / rate);
    const output = (1 - r) * input + c * a - r * r * b;
    b = a;
    a = output;
    return output;
  };
}

// About two to three seconds of speech-like sound at 24 kHz.
function sentence({ seed, pitch, scale }, index) {
  const rate = RATE / 2, next = random(seed * 1000 + index + 1);
  for (let i = 0; i < 8; i++) next();
  const out = [], filters = [resonator(), resonator(), resonator()], noise = resonator();
  let phase = 0, formants = VOWELS[0];
  const syllables = 8 + Math.floor(next() * 5);
  for (let s = 0; s < syllables; s++) {
    const hiss = 1500 + next() * 4500, consonant = Math.round(rate * (0.025 + 0.06 * next()));
    for (let i = 0; i < consonant; i++) {
      out.push(2.5 * noise(2 * next() - 1, hiss, 900, rate) * Math.sin(Math.PI * i / consonant));
    }
    const target = VOWELS[Math.floor(next() * VOWELS.length)];
    const length = Math.round(rate * (0.09 + 0.14 * next()));
    const tone = pitch * (1.12 - 0.2 * s / syllables) * (0.92 + 0.16 * next());
    for (let i = 0; i < length; i++) {
      phase = (phase + tone * (1 + 0.02 * Math.sin(2 * Math.PI * 5 * out.length / rate) + 0.01 * (next() - 0.5)) / rate) % 1;
      // A glottal pulse: a slow opening and a sharp closure, with some breath.
      const pulse = (phase < 0.6 ? 0.5 - 0.5 * Math.cos(Math.PI * phase / 0.6) : phase < 0.75
        ? Math.cos(Math.PI * (phase - 0.6) / 0.3) : 0) + 0.02 * (2 * next() - 1);
      const glide = Math.min(1, i / (0.04 * rate));
      let value = 0, source = pulse;
      for (let f = 0; f < 3; f++) {
        const frequency = (formants[f] + (target[f] - formants[f]) * glide) * scale;
        value += filters[f](source, frequency, WIDTHS[f], rate) * [1, 0.7, 0.45][f];
      }
      out.push(value * Math.min(1, i / (0.02 * rate), (length - i) / (0.04 * rate)) * 8);
    }
    formants = target;
    // A word boundary every few syllables.
    if (next() < 0.3) for (let i = Math.round(rate * (0.05 + 0.08 * next())); i > 0; i--) out.push(0);
  }
  // Remove the offset the pulse train carries.
  let last = 0, high = 0;
  const signal = Float64Array.from(out, value => {
    high = value - last + 0.985 * high;
    last = value;
    return high * 0.3;
  });
  return resample(signal, rate);
}

module.exports = { VOICES, sentence };
