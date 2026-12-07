'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { createInterface } = require('node:readline');
const { hostname } = require('node:os');
const path = require('node:path');

const RATE = 48000;
const FRAME_BYTES = 8;
const BLOCK = RATE / 10;
const BLOCKS = 16;
const WARMUP = 3 * BLOCK;
const FREQUENCIES = [500, 1300];
const basis = FREQUENCIES.map(frequency => Array.from({ length: BLOCK }, (_, frame) => {
  const phase = 2 * Math.PI * frequency * frame / RATE;
  return [Math.cos(phase), Math.sin(phase)];
}));

function createToneMeter() {
  const partial = Buffer.alloc(FRAME_BYTES);
  let bytes = 0, warmup = WARMUP, frame = 0;
  const powers = [];
  const sums = [[0, 0, 0, 0], [0, 0, 0, 0]];
  function sample(input, offset) {
    if (warmup > 0) { warmup--; return; }
    const left = input.readFloatLE(offset), right = input.readFloatLE(offset + 4);
    if (!Number.isFinite(left) || !Number.isFinite(right)) throw Error('Capture returned non-finite PCM');
    for (let bin = 0; bin < FREQUENCIES.length; bin++) {
      const [cos, sin] = basis[bin][frame];
      sums[bin][0] += left * cos;
      sums[bin][1] += left * sin;
      sums[bin][2] += right * cos;
      sums[bin][3] += right * sin;
    }
    frame++;
    if (frame === BLOCK) {
      powers.push(sums.map(([lc, ls, rc, rs]) => 2 * Math.max(Math.hypot(lc, ls), Math.hypot(rc, rs)) / BLOCK));
      for (const sum of sums) sum.fill(0);
      frame = 0;
    }
  }
  return {
    write(input) {
      let offset = 0;
      if (bytes) {
        const take = Math.min(input.length, FRAME_BYTES - bytes);
        input.copy(partial, bytes, 0, take);
        bytes += take;
        offset += take;
        if (bytes < FRAME_BYTES) return false;
        sample(partial, 0);
        partial.fill(0);
        bytes = 0;
      }
      while (powers.length < BLOCKS && offset + FRAME_BYTES <= input.length) {
        sample(input, offset);
        offset += FRAME_BYTES;
      }
      if (powers.length === BLOCKS) return true;
      bytes = input.copy(partial, 0, offset);
      return false;
    },
    levels() {
      assert.equal(powers.length, BLOCKS, 'capture needs sixteen complete post-warmup windows');
      return FREQUENCIES.map((_, bin) => {
        const sorted = powers.map(level => level[bin]).sort((a, b) => a - b);
        return { median: (sorted[7] + sorted[8]) / 2, peak: sorted[BLOCKS - 1] };
      });
    }
  };
}

function qualify({ application, external, excluded }) {
  const app = application[0].median, other = external[1].median;
  assert.ok(app >= .02, 'application tone missing from its positive include-tree control');
  assert.ok(other >= .02, 'external tone missing from its positive include-tree control');
  assert.ok(application[1].peak <= other * .03 && external[0].peak <= app * .03,
    'include-tree controls were not independent');
  assert.ok(excluded[1].median >= .02 && excluded[1].median >= other * .35,
    'safe-system capture did not retain the independent external tone');
  assert.ok(excluded[0].peak <= app * .03,
    'excluded application tone exceeded the 3% peak limit');
  const db = (ratio) => Number((20 * Math.log10(Math.max(1e-10, ratio))).toFixed(1));
  return {
    appControl: Number(app.toFixed(5)),
    externalControl: Number(other.toFixed(5)),
    appPeakAttenuationDb: db(excluded[0].peak / app),
    externalMedianGainDb: db(excluded[1].median / other)
  };
}

function configuration(env, platform = process.platform, host = hostname()) {
  assert.equal(platform, 'win32', 'the qualification requires a dedicated Windows host');
  assert.equal(env.VR_SAFE_AUDIO_TWO_TONE, '1', 'explicit two-tone qualification is required');
  assert.equal(env.VR_SAFE_AUDIO_ISOLATED_HOST?.toLowerCase(), host.toLowerCase(),
    'the current host must be explicitly assigned and audio-isolated');
  const endpoint = env.VR_SAFE_AUDIO_ENDPOINT_ID;
  assert.ok(endpoint && endpoint.length <= 512 && endpoint.startsWith('{') && !/[\x00-\x1f]/.test(endpoint),
    'an explicit Windows render endpoint ID is required');
  const helper = env.VR_SAFE_AUDIO_CAPTURE_EXE, player = env.VR_SAFE_AUDIO_TONE_EXE;
  assert.ok(helper && path.win32.isAbsolute(helper) && path.win32.basename(helper).toLowerCase() === 'safesystemaudiocapture.exe',
    'set the absolute path to the shipped Windows safe-system helper');
  assert.ok(player && path.win32.isAbsolute(player) && path.win32.basename(player).toLowerCase() === 'safe-system-tone.exe',
    'set the absolute path to the opt-in tone fixture');
  return { endpoint, helper, player };
}

function checkAncestry(coordinator, root, application, external) {
  const pids = [coordinator, root.pid, application.pid, external.pid];
  assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0), 'all qualification PIDs must be live process IDs');
  assert.equal(root.parentPid, coordinator, 'excluded root must be a child of the test coordinator');
  assert.equal(application.parentPid, root.pid, 'application tone must descend from the excluded root');
  assert.equal(external.parentPid, coordinator, 'external tone must be a sibling of the excluded root');
  assert.equal(new Set(pids).size, 4,
    'coordinator, root and both stimulus processes must be distinct');
}

function bounded(promise, ms, message) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function owned(file, args, stdin = 'ignore') {
  const proc = spawn(file, args, { windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] });
  const exited = new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code) => resolve(code));
  });
  void exited.catch(() => {});
  return { proc, exited, async stop(graceful = false) {
    if (graceful) {
      proc.stdin?.end();
      try { await bounded(exited, 1200, 'Excluded root did not exit after its stimulus stopped'); return; }
      catch { /* The player's native parent handle still fences playback if its root dies. */ }
    }
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) proc.kill();
    await bounded(exited, 2000, 'Owned qualification process did not exit');
  } };
}

function jsonEvents(stream, listener, fail) {
  createInterface({ input: stream }).on('line', line => {
    try { listener(JSON.parse(line)); }
    catch (error) { fail(error); }
  });
}

function toneReceipt(child, root) {
  return bounded(new Promise((resolve, reject) => {
    let parent, player;
    jsonEvents(child.proc.stdout, event => {
      if (event.event === 'root-ready') parent = event;
      if (event.event === 'tone-ready') player = event;
      if (player && (!root || parent)) {
        const self = root ? parent : player;
        assert.equal(self.pid, child.proc.pid);
        assert.ok(Number.isInteger(player.pid) && player.pid > 0);
        resolve(root ? { parent, player } : player);
      }
    }, reject);
    void child.exited.then(() => reject(Error('Tone exited before readiness')), reject);
  }), 4000, 'Timed out awaiting bounded synthetic render readiness');
}

function readCapture(child, targetPid, mode) {
  const meter = createToneMeter();
  return bounded(new Promise((resolve, reject) => {
    let format = false, started = false, finished = false;
    const complete = () => {
      if (format && started && finished) resolve(meter.levels());
    };
    jsonEvents(child.proc.stderr, event => {
      if (event.event === 'error' || event.event === 'warning') throw Error('Production capture rejected this mode');
      if (event.event === 'format') {
        assert.equal(event.sampleRate, RATE);
        assert.equal(event.channels, 2);
        assert.equal(event.sampleFormat, 'f32le');
        assert.equal(event.interleaved, true);
        format = true;
      }
      if (event.event === 'started') {
        assert.equal(event.targetPid, targetPid);
        assert.equal(event.mode, mode);
        assert.equal(event.platform, 'win32');
        started = true;
      }
      complete();
    }, reject);
    child.proc.stdout.on('data', chunk => {
      if (finished) return;
      try { finished = meter.write(chunk); complete(); }
      catch (error) { reject(error); }
    });
    void child.exited.then(() => reject(Error('Production capture exited before its measurement')), reject);
  }), 7000, 'Timed out collecting live production capture controls');
}

async function excludedRoot(config) {
  const { player, endpoint } = config;
  const inside = owned(player, [endpoint, '500', String(process.pid)]);
  console.log(JSON.stringify({ event: 'root-ready', pid: process.pid, parentPid: process.ppid }));
  inside.proc.stdout.pipe(process.stdout, { end: false });
  inside.proc.stderr.resume();
  process.stdin.resume();
  try {
    await Promise.race([
      new Promise(resolve => process.stdin.once('end', resolve)),
      inside.exited.then(() => { throw Error('Application tone exited'); })
    ]);
  } finally {
    process.stdin.destroy();
    await inside.stop();
  }
}

async function run(config) {
  const { helper, player, endpoint } = config;
  const hash = createHash('sha256').update(readFileSync(helper)).digest('hex');
  const root = owned(process.execPath, [__filename, '--excluded-root'], 'pipe');
  const children = [];
  try {
    root.proc.stderr.resume();
    const outside = owned(player, [endpoint, '1300', String(process.pid)]);
    children.push(outside);
    outside.proc.stderr.resume();
    const [{ parent, player: inside }, externalPlayer] =
      await Promise.all([toneReceipt(root, true), toneReceipt(outside, false)]);
    checkAncestry(process.pid, parent, inside, externalPlayer);
    const capture = (pid, includeTarget) => {
      const args = ['--target-pid', String(pid)];
      if (includeTarget) args.push('--include-target');
      const child = owned(helper, args);
      children.push(child);
      return readCapture(child, pid, includeTarget ? 'application' : 'safe-system');
    };
    const [application, external, excluded] = await Promise.all([
      capture(parent.pid, true), capture(externalPlayer.pid, true), capture(parent.pid, false)
    ]);
    assert.ok([root, outside].every(({ proc }) => proc.exitCode === null && proc.signalCode === null),
      'both positive stimuli must remain alive through all measurements');
    return { helperSha256: hash, ...qualify({ application, external, excluded }) };
  } finally {
    const cleanup = await Promise.allSettled([...children.map(child => child.stop()), root.stop(true)]);
    assert.ok(cleanup.every(receipt => receipt.status === 'fulfilled'), 'owned qualification children must exit');
  }
}

if (require.main === module) {
  (async () => {
    const config = configuration(process.env);
    if (process.argv[2] === '--excluded-root') await excludedRoot(config);
    else console.log(JSON.stringify(await run(config)));
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { createToneMeter, qualify, configuration, checkAncestry };
