
'use strict';

// Ubuntu 22.04:
// sudo apt-get install build-essential pkg-config libpipewire-0.3-dev libx11-dev libxi-dev libglib2.0-dev pipewire pipewire-pulse wireplumber pulseaudio-utils dbus xvfb xauth xdotool
// node scripts/build-native-audio.js --linux && node scripts/build-native-hotkeys.js --linux && node scripts/linux-native-smoke.js

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const binDir = path.resolve(__dirname, '../native/bin/linux');
const owned = new Set();

function launch(command, args, { stdio = ['pipe', 'pipe', 'inherit'], env = process.env } = {}) {
  const child = spawn(command, args, { stdio, env });
  owned.add(child);
  child.done = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('close', (code, signal) => {
      owned.delete(child);
      resolve({ code, signal });
    });
  });
  child.stdin?.on('error', error => {
    if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') console.error(error);
  });
  return child;
}

async function exited(child, timeout = 3000) {
  let timer;
  try {
    return await Promise.race([
      child.done,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for ' + child.spawnfile + ' to exit')), timeout);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function cleanup() {
  const children = [...owned].reverse();
  for (const child of children) child.stdin?.end();
  for (const child of children) {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
  }
  for (const child of children) {
    await exited(child).catch(async () => {
      child.kill('SIGKILL');
      await exited(child);
    });
  }
}

function command(program, args, optional = false) {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 3000 });
  if (result.status === 0) return result.stdout.trim();
  if (optional) return null;
  throw new Error(program + ' ' + args.join(' ') + ' failed: ' + (result.error || result.stderr));
}

async function until(condition, message, timeout = 7000) {
  const end = Date.now() + timeout;
  do {
    const result = condition();
    if (result) return result;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(message);
}

function jsonLines(stream, diagnostics = false) {
  const events = [];
  readline.createInterface({ input: stream }).on('line', line => {
    if (diagnostics && !line.startsWith('{')) {
      console.error(line);
      return;
    }
    const event = JSON.parse(line);
    if (diagnostics && (event.event === 'error' || event.event === 'warning')) console.error(line);
    events.push(event);
  });
  return events;
}

async function hotkeys() {
  const executable = path.join(binDir, 'VoiceRoomHotkeys');
  const child = launch(executable, ['--binding', 'push-to-talk|KeyK|C'], {
    env: { ...process.env, XDG_SESSION_TYPE: 'x11' }
  });
  const events = jsonLines(child.stdout);
  const event = phase => ({ event: 'hotkey', action: 'push-to-talk', phase });
  const ready = { event: 'ready', registered: ['push-to-talk'], failed: [] };
  await until(() => events.length, 'XInput2 helper never became ready');
  assert.deepEqual(events, [ready]);

  const key = (...args) => command('xdotool', args);
  key('key', 'z', 'k', 'ctrl+shift+k');
  await delay(150);
  assert.deepEqual(events, [ready]);

  key('keydown', 'Control_L', 'keydown', 'k');
  await until(() => events.length === 2, 'XInput2 did not report the press');
  await delay(950);
  assert.deepEqual(events, [ready, event('pressed')]);
  key('keyup', 'Control_L', 'keyup', 'k');
  await until(() => events.length === 3, 'XInput2 did not report release after modifier changed');

  key('keydown', 'Control_L', 'keydown', 'k');
  await until(() => events.length === 4, 'XInput2 did not report the second press');
  child.stdin.end();
  assert.equal((await exited(child)).code, 0);
  key('keyup', 'k', 'keyup', 'Control_L');
  assert.deepEqual(events, [ready, event('pressed'), event('released'), event('pressed'), event('released')]);
}

function tone(frequency) {
  // Continuous, phase-coherent 48 kHz stereo; all frequencies below divide a
  // one-second block. pacat's stdin backpressure clocks the producer.
  const pcm = Buffer.alloc(48000 * 4);
  for (let frame = 0; frame < 48000; frame++) {
    const sample = Math.round(5000 * Math.sin(2 * Math.PI * frequency * frame / 48000));
    pcm.writeInt16LE(sample, frame * 4);
    pcm.writeInt16LE(sample, frame * 4 + 2);
  }
  const child = launch('pacat', ['--playback', '--raw', '--rate=48000', '--channels=2',
    '--format=s16le', '--latency-msec=100', '--device=voiceroom-smoke'], { stdio: ['pipe', 'ignore', 'inherit'] });
  const pump = () => {
    if (child.stdin.destroyed || child.stdin.writableEnded) return;
    // A block can fit in the child socket immediately, in which case there
    // is no drain event. Feed the next block after every completed write.
    child.stdin.write(pcm, error => {
      if (!error) pump();
    });
  };
  pump();
  return child;
}

function power(block, frequency) {
  const frames = block.length / 8;
  const factor = 2 * Math.cos(2 * Math.PI * frequency / 48000);
  let prev = 0;
  let older = 0;
  for (let frame = 0; frame < frames; frame++) {
    const next = block.readFloatLE(frame * 8) + factor * prev - older;
    older = prev;
    prev = next;
  }
  return (prev ** 2 + older ** 2 - factor * prev * older) / frames ** 2;
}

async function audio() {
  const exe = path.join(binDir, 'SafeSystemAudioCapture');
  const playerCount = () => command('pactl', ['list', 'short', 'sink-inputs']).split('\n').filter(Boolean).length;
  const excludedHz = 440;
  const firstHz = 1000;
  const lateHz = 1700;
  const privateRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'voiceroom-native-'));
  fs.chmodSync(privateRuntime, 0o700);
  process.env.XDG_RUNTIME_DIR = privateRuntime;
  process.env.PIPEWIRE_RUNTIME_DIR = privateRuntime;
  process.env.PIPEWIRE_REMOTE = 'pipewire-0';
  process.env.PULSE_SERVER = 'unix:' + path.join(privateRuntime, 'pulse/native');

  try {
    const silent = launch(exe, ['--safe-system', '--exclude-pid', String(process.pid)], { stdio: ['ignore', 'ignore', 'pipe'] });
    const errorEvents = jsonLines(silent.stderr, true);
    assert.ok((await exited(silent)).code > 0, 'capture should fail with no PipeWire daemon');
    assert.ok(errorEvents.some(event => event.event === 'error'));

    launch('pipewire', [], { stdio: 'inherit' });
    await until(() => fs.existsSync(path.join(privateRuntime, 'pipewire-0')), 'PipeWire socket was never created');
    launch('wireplumber', [], { stdio: 'inherit' });
    launch('pipewire-pulse', [], { stdio: 'inherit' });
    await until(() => command('pactl', ['info'], true) !== null, 'PipeWire PulseAudio server never became ready');
    command('pactl', ['load-module', 'module-null-sink', 'sink_name=voiceroom-smoke', 'rate=48000', 'channels=2']);

    const excluded = launch(process.execPath, [__filename, '--excluded', String(excludedHz)],
      { stdio: ['pipe', 'ignore', 'inherit'] });
    tone(firstHz);
    await until(() => playerCount() >= 2, 'Initial playback streams never appeared');

    const capture = launch(exe, ['--safe-system', '--exclude-pid', String(excluded.pid)],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const events = jsonLines(capture.stderr, true);
    const blockSize = 48000 * 8 / 4;
    let pending = Buffer.alloc(0);
    const blocks = [];
    capture.stdout.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= blockSize) {
        blocks.push(pending.subarray(0, blockSize));
        pending = pending.subarray(blockSize);
        if (blocks.length > 12) blocks.shift();
      }
    });
    await until(() => events.some(event => event.event === 'format'), 'Capture never reported its PCM format');
    assert.deepEqual(events.find(event => event.event === 'format'), {
      event: 'format', sampleRate: 48000, channels: 2, sampleFormat: 'f32le', interleaved: true
    });

    await until(() => blocks.some(block => power(block, firstHz) > 0.0001), 'Initial outside tone was never captured');
    tone(lateHz);
    await until(() => playerCount() >= 3, 'Late playback stream never appeared');
    const mixed = await until(() => blocks.find(block => power(block, lateHz) > 0.0001
      && power(block, firstHz) > 0.0001), 'Initial and late outside tones were never captured together');
    assert.ok(power(mixed, excludedHz) < power(mixed, firstHz) / 1000, 'Excluded grandchild audio leaked');
    for (const block of blocks) {
      assert.ok(power(block, excludedHz) < 0.000001, 'Excluded audio leaked during graph changes');
    }
    capture.stdout.destroy();
    assert.equal((await exited(capture)).code, 0, 'Capture should exit when its PCM output closes');
  } finally {
    // Let the excluded root close its own player before tearing down the graph.
    try {
      await cleanup();
    } finally {
      fs.rmSync(privateRuntime, { recursive: true, force: true });
    }
  }
}

async function main(mode, frequency) {
  if (mode === '--x11') return hotkeys();
  if (mode === '--audio') return audio();
  if (mode === '--tone') {
    const player = tone(Number(frequency));
    process.stdin.resume();
    process.stdin.once('end', () => player.stdin.end());
    const result = await player.done;
    process.stdin.pause();
    assert.equal(result.code, 0);
    return;
  }
  if (mode === '--excluded') {
    const child = launch(process.execPath, [__filename, '--tone', frequency], { stdio: ['pipe', 'ignore', 'inherit'] });
    process.stdin.resume();
    process.stdin.once('end', () => child.stdin.end());
    const result = await child.done;
    process.stdin.pause();
    assert.equal(result.code, 0);
    return;
  }
  const x11 = launch('xvfb-run', ['-a', process.execPath, __filename, '--x11'], { stdio: 'inherit' });
  assert.equal((await exited(x11, 15000)).code, 0, 'Xvfb hotkey smoke failed');
  const pipewire = launch('dbus-run-session', ['--', process.execPath, __filename, '--audio'], { stdio: 'inherit' });
  assert.equal((await exited(pipewire, 40000)).code, 0, 'PipeWire audio smoke failed');
  console.log('Linux native hotkey and audio smoke passed.');
}

main(...process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(cleanup);
