'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { requireMsvcEnv } = require('../scripts/msvc-env');
const { prepareRnnoise } = require('../scripts/native-voice-rnnoise');

test('native DSP reproduces the shipped RNNoise WASM and Electron input boost compressor', {
  timeout: 90000, skip: (process.platform !== 'win32' || !process.env.VR_VOICE_TEST_WEB) && 'requires the Windows build toolchain and web assets'
}, async t => {
  const root = path.resolve(__dirname, '../native/voice');
  const dir = mkdtempSync(path.join(tmpdir(), 'vr-dsp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const src = await prepareRnnoise(root);
  const cfiles = ['denoise', 'rnn', 'pitch', 'kiss_fft', 'celt_lpc', 'nnet', 'nnet_default',
    'parse_lpcnet_weights', 'rnnoise_tables', 'rnnoise_data'];
  const env = requireMsvcEnv('native DSP regression');
  const options = { cwd: dir, env, windowsHide: true, stdio: 'pipe', maxBuffer: 8 * 1024 * 1024 };
  execFileSync('cl.exe', ['/nologo', '/c', '/O2', '/MT', '/std:c11', '/D_USE_MATH_DEFINES',
    '/I' + path.join(src, 'include'), '/I' + path.join(src, 'src'), '/I' + path.join(root, 'windows'),
    ...cfiles.map(f => path.join(src, 'src', f + '.c'))], options);
  execFileSync('cl.exe', ['/nologo', '/O2', '/MT', '/EHsc', '/std:c++20',
    '/I' + path.join(src, 'include'), '/I' + path.join(root, 'vendor/webrtc-sys/include'),
    path.join(__dirname, 'fixtures/native-voice-dsp-compare.cpp'), ...cfiles.map(f => f + '.obj')], options);
  function run(mode, input) {
    const bytes = execFileSync(path.join(dir, 'native-voice-dsp-compare.exe'), [mode, '48000'],
      { ...options, input: Buffer.from(input.buffer) });
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }
  function relativeError(got, expected) {
    assert.equal(got.length, expected.length);
    let error = 0, power = 0;
    for (let i = 0; i < got.length; i++) {
      error += (got[i] - expected[i]) ** 2;
      power += expected[i] ** 2;
    }
    return Math.sqrt(error / power);
  }

  const bytes = readFileSync(path.join(process.env.VR_VOICE_TEST_WEB, 'packages/call/assets/rnnoise/rnnoise.wasm'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '351f743afb945c14f74ff636e243cad4eb0e9da95a79a58883cf3f6de8008090');
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  const state = wasm.newState(), memory = new Float32Array(wasm.memory.buffer);
  const input = new Float32Array(280 * 480), expected = new Float32Array(input.length);
  let seed = 1;
  for (let frame = 0; frame < 280; frame++) {
    const offset = wasm.getInput(state) / 4;
    for (let j = 0; j < 480; j++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      const i = frame * 480 + j, t = i / 48000, phase = 2 * Math.PI * 138 * t;
      const voice = frame > 70 && frame < 220 ? (0.65 + 0.35 * Math.cos(2 * Math.PI * 3 * t)) *
        (0.14 * Math.sin(phase) + 0.06 * Math.sin(phase * 3) + 0.04 * Math.sin(phase * 7)) : 0;
      input[i] = ((seed >>> 0) / 4294967296 * 2 - 1) * 1800 + voice * 32768;
      memory[offset + j] = input[i] / 32768;
    }
    const offsetOut = wasm.pipe(state, 480) / 4;
    for (let j = 0; j < 480; j++) expected[frame * 480 + j] = memory[offsetOut + j] * 32768;
  }
  wasm.deleteState(state);
  const noiseError = relativeError(run('rnnoise', input), expected);
  t.diagnostic('Native vs shipped WASM relative RMS error ' + noiseError);
  assert.ok(noiseError < 0.0001);

  const peaks = new Float32Array(128 * 800);
  for (let i = 0; i < peaks.length; i++) {
    const envelope = [0.1, 0.4, 1.8, 0.15, 2, 0.02, 0.5, 1.1][Math.floor(i / 4096) % 8];
    peaks[i] = envelope * Math.sin(2 * Math.PI * 497 * i / 48000);
  }
  const inputFile = path.join(dir, 'input.bin'), outputFile = path.join(dir, 'output.bin');
  writeFileSync(inputFile, Buffer.from(peaks.buffer));
  const electronEnv = { ...process.env };
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  execFileSync(require('electron'), ['--disable-gpu', '--mute-audio', '--user-data-dir=' + path.join(dir, 'electron'),
    path.join(__dirname, 'fixtures/native-voice-dsp-electron.cjs'), inputFile, outputFile],
    { cwd: dir, env: electronEnv, windowsHide: true, stdio: 'pipe', timeout: 25000 });
  const result = readFileSync(outputFile);
  const browser = new Float32Array(result.buffer, result.byteOffset, result.byteLength / 4);
  const boostError = relativeError(run('limiter', peaks), browser);
  t.diagnostic('Native vs shipped Electron compressor relative RMS error ' + boostError);
  assert.ok(boostError < 0.001);
});
