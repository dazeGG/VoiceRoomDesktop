'use strict';

// PCM helpers of the echo measurement. Everything is 48 kHz mono.
const { readFileSync, writeFileSync } = require('node:fs');

const RATE = 48000;
const BLOCK = 480;

function toFloat(buffer) {
  const out = new Float64Array(buffer.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = buffer.readInt16LE(i * 2) / 32768;
  return out;
}

function toPcm(samples) {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), i * 2);
  }
  return out;
}

function readPcm(file) {
  return toFloat(readFileSync(file));
}

// Mono 16-bit PCM WAV only, at any rate.
function readWav(file) {
  const data = readFileSync(file);
  let offset = 12, rate, pcm;
  while (offset + 8 <= data.length) {
    const id = data.toString('ascii', offset, offset + 4), size = data.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      if (data.readUInt16LE(offset + 10) !== 1 || data.readUInt16LE(offset + 22) !== 16) {
        throw new Error('expected 16-bit mono: ' + file);
      }
      rate = data.readUInt32LE(offset + 12);
    } else if (id === 'data') pcm = data.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size & 1);
  }
  return { rate, samples: toFloat(pcm) };
}

function writeWav(file, samples, rate = RATE) {
  const pcm = toPcm(samples), header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(file, Buffer.concat([header, pcm]));
}

// Windowed-sinc resampling, for the speech synthesizer's lower rate.
function resample(samples, from, to = RATE) {
  const ratio = from / to, cutoff = Math.min(1, to / from) * 0.95, taps = 32;
  const out = new Float64Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const at = i * ratio;
    let sum = 0;
    for (let k = Math.ceil(at - taps); k <= at + taps; k++) {
      if (k < 0 || k >= samples.length) continue;
      const x = k - at, px = Math.PI * x * cutoff;
      sum += samples[k] * (x === 0 ? 1 : Math.sin(px) / px) * (0.5 + 0.5 * Math.cos(Math.PI * x / taps)) * cutoff;
    }
    out[i] = sum;
  }
  return out;
}

function energy(samples, start = 0, end = samples.length) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return sum;
}

const db = power => 10 * Math.log10(power + 1e-20);

// RMS of the 10 ms blocks that hold speech: within 30 dB of the loudest.
function activeRms(samples) {
  const blocks = [];
  for (let at = 0; at + BLOCK <= samples.length; at += BLOCK) blocks.push(energy(samples, at, at + BLOCK) / BLOCK);
  const floor = blocks.reduce((max, value) => Math.max(max, value), 0) / 1000;
  const active = blocks.filter(value => value > floor);
  return Math.sqrt(active.reduce((sum, value) => sum + value, 0) / (active.length || 1));
}

module.exports = { BLOCK, RATE, activeRms, db, energy, readPcm, readWav, resample, toFloat, toPcm, writeWav };
