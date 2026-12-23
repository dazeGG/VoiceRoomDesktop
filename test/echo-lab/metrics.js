'use strict';

// Echo metrics over signals that share one timeline: the clean near-end voice,
// the echo alone as it entered the microphone, and a processed output.
const { BLOCK, RATE, db, energy } = require('./audio');

const FFT = 1024;
const BINS = [3, 162];  // 140 Hz to 7.6 kHz.

function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const step = (inverse ? 2 : -2) * Math.PI / size;
    for (let at = 0; at < n; at += size) {
      for (let k = 0; k < size / 2; k++) {
        const c = Math.cos(step * k), s = Math.sin(step * k);
        const a = at + k, b = a + size / 2;
        const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
        re[b] = re[a] - x;
        im[b] = im[a] - y;
        re[a] += x;
        im[a] += y;
      }
    }
  }
}

// How many samples `signal` lags `reference`, within [min, max].
function lag(reference, signal, min, max) {
  let size = 1;
  while (size < reference.length + Math.max(Math.abs(min), Math.abs(max))) size *= 2;
  const ar = new Float64Array(size), ai = new Float64Array(size);
  const br = new Float64Array(size), bi = new Float64Array(size);
  ar.set(reference);
  br.set(signal.subarray(0, Math.min(signal.length, size)));
  fft(ar, ai);
  fft(br, bi);
  for (let i = 0; i < size; i++) {
    const re = ar[i] * br[i] + ai[i] * bi[i], im = ar[i] * bi[i] - ai[i] * br[i];
    ar[i] = re;
    ai[i] = im;
  }
  fft(ar, ai, true);
  let best = min, value = -Infinity;
  for (let at = min; at <= max; at++) {
    const current = ar[(at + size) % size];
    if (current > value) {
      value = current;
      best = at;
    }
  }
  return best;
}

function shift(signal, by, length) {
  const out = new Float64Array(length);
  for (let i = 0; i < length; i++) out[i] = signal[i + by] ?? 0;
  return out;
}

// Which 10 ms blocks hold the near voice, the echo, both or neither. A stretch
// counts as one-sided only with 200 ms of clearance from the other side.
function labels(near, echo, levelDb) {
  const count = Math.floor(near.length / BLOCK);
  const active = (signal, threshold) => Array.from({ length: count },
    (_, k) => db(energy(signal, k * BLOCK, (k + 1) * BLOCK) / BLOCK) > threshold);
  const nearOn = active(near, -26 - 25), echoOn = active(echo, -26 + levelDb - 25);
  const around = (on, k) => on.slice(Math.max(0, k - 20), k + 21).some(Boolean);
  return nearOn.map((isNear, k) => {
    if (isNear && echoOn[k]) return 'double';
    if (isNear) return around(echoOn, k) ? 'mixed' : 'near';
    if (echoOn[k]) return around(nearOn, k) ? 'mixed' : 'far';
    return 'pause';
  });
}

function spectrum(signal, at) {
  const re = new Float64Array(FFT), im = new Float64Array(FFT);
  for (let i = 0; i < FFT; i++) re[i] = (signal[at + i] ?? 0) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / FFT));
  fft(re, im);
  const power = new Float64Array(BINS[1] - BINS[0]);
  for (let k = BINS[0]; k < BINS[1]; k++) power[k - BINS[0]] = re[k] * re[k] + im[k] * im[k];
  return power;
}

const sum = values => values.reduce((total, value) => total + value, 0);
const quantile = (values, q) => values.length
  ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))] : null;

// The level of the near voice in the output relative to the source, where the
// near end speaks alone. Gain control and noise suppression live here, so echo
// reduction can be stated apart from them.
function nearGain(near, out, marks) {
  let source = 0, result = 0;
  marks.forEach((mark, k) => {
    if (mark !== 'near') return;
    source += sum(spectrum(near, k * BLOCK));
    result += sum(spectrum(out, k * BLOCK));
  });
  return source ? result / source : 1;
}

function farMetrics(echo, out, marks, gain) {
  const far = marks.flatMap((mark, k) => mark === 'far' ? [k] : []);
  const onset = marks.findIndex(mark => mark === 'far' || mark === 'double' || mark === 'mixed');
  const windows = [];
  for (let i = 0; i + 50 <= far.length; i += 50) {
    let into = 0, left = 0;
    for (const k of far.slice(i, i + 50)) {
      into += energy(echo, k * BLOCK, (k + 1) * BLOCK);
      left += energy(out, k * BLOCK, (k + 1) * BLOCK);
    }
    windows.push({ at: (far[i + 49] - onset + 1) / 100, k: far[i], reduction: db(into / left) + db(gain), left: left / (50 * BLOCK) });
  }
  const settled = windows.findIndex((window, i) => window.reduction >= 20 &&
    windows.slice(i + 1, i + 3).every(next => next.reduction >= 20));
  // Steady state: more than three seconds after the echo starts.
  const steady = far.filter(k => k - onset > 300);
  let into = 0, left = 0;
  const leaks = [];
  for (const k of steady) {
    into += energy(echo, k * BLOCK, (k + 1) * BLOCK);
    left += energy(out, k * BLOCK, (k + 1) * BLOCK);
  }
  for (let i = 0; i + 10 <= steady.length; i += 10) {
    const power = sum(steady.slice(i, i + 10).map(k => energy(out, k * BLOCK, (k + 1) * BLOCK))) / (10 * BLOCK);
    // Residual echo against the near voice as the listener gets it.
    leaks.push(db(power) - (-26 + db(gain)));
  }
  return {
    seconds: far.length / 100,
    rawReductionDb: db(into / left),
    reductionDb: db(into / left) + db(gain),
    convergenceSeconds: settled < 0 ? null : windows[settled].at,
    firstWindowDb: windows[0]?.reduction ?? null,
    residualDbBelowNear: -(db(left / (steady.length * BLOCK)) - (-26 + db(gain))),
    residual95DbBelowNear: -quantile(leaks, 0.95),
    leakShare: leaks.filter(value => value > -30).length / (leaks.length || 1)
  };
}

// Near-end speech in the output: its level against the gain seen when it
// speaks alone, its log-spectral distance and the share of frames that lost it.
function speechMetrics(near, echo, out, marks, gain, wanted) {
  let source = 0, result = 0, frames = 0, lost = 0, masked = 0;
  const distances = [];
  marks.forEach((mark, k) => {
    if (mark !== wanted) return;
    const s = spectrum(near, k * BLOCK), e = spectrum(echo, k * BLOCK), y = spectrum(out, k * BLOCK);
    const floor = s.reduce((max, value) => Math.max(max, value), 0) * 10 ** -2.5;
    let kept = 0, got = 0, squares = 0, bins = 0;
    for (let i = 0; i < s.length; i++) {
      // Judge only bins that the near voice dominates at the microphone.
      if (s[i] <= floor || s[i] <= 2 * e[i]) continue;
      kept += gain * s[i];
      got += y[i];
      const difference = Math.max(-40, Math.min(40, db(y[i]) - db(gain * s[i])));
      squares += difference * difference;
      bins++;
    }
    if (bins < 4) {
      masked++;
      return;
    }
    frames++;
    source += kept;
    result += got;
    if (got < 0.1 * kept) lost++;
    distances.push(Math.sqrt(squares / bins));
  });
  return {
    frames,
    levelDb: frames ? db(result / source) : null,
    logSpectralDb: quantile(distances, 0.5),
    lostShare: frames ? lost / frames : null,
    maskedShare: masked / (frames + masked || 1)
  };
}

function measure({ near, echo, out, levelDb }) {
  const marks = labels(near, echo, levelDb);
  const gain = nearGain(near, out, marks);
  return {
    nearGainDb: db(gain),
    far: farMetrics(echo, out, marks, gain),
    nearOnly: speechMetrics(near, echo, out, marks, gain, 'near'),
    double: speechMetrics(near, echo, out, marks, gain, 'double')
  };
}

module.exports = { RATE, fft, labels, lag, measure, shift };
