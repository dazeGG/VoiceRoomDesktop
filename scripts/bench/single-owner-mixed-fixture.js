'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');
const { SOURCES, SCREEN_PROFILE, completeMedia, monitorMixedProgress, verifyProgress } = require('./mixed-media-observer');

const ready = process.env.VOICEROOM_TRIAL_READY;
const temp = process.env.VOICEROOM_TRIAL_TEMP;
const { VR_BENCH_URL: url, VR_BENCH_TOKEN: token, VR_BENCH_NATIVE_MIXED: nativeExe } = process.env;
const stereoScreenAudio = process.env.VR_BENCH_MONO_SCREEN !== '1';
const peers = [{ identity: 'bench-mixed-peer', sources: SOURCES }];
const names = { camera: 'camera', microphone: 'microphone', screen_share: 'screen', screen_share_audio: 'screen-audio' };

function nativeClient() {
  const child = spawn(nativeExe, [url], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let closed = false;
  child.once('close', () => { closed = true; });
  // The protocol reports failures on stdout/EOF. A write can race with EOF.
  child.stdin.on('error', () => {});
  const exit = once(child, 'close');
  exit.catch(() => {});
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const messages = lines[Symbol.asyncIterator]();
  async function exchange(line, expected) {
    child.stdin.write(line + '\n');
    const response = await messages.next();
    assert.ok(!response.done, `Native benchmark exited before ${expected}`);
    const payload = JSON.parse(response.value);
    if (payload.event === 'error' && /^[a-z0-9 -]{1,60}$/i.test(payload.code)) {
      fs.writeFileSync(ready + '.native-error', payload.code + '\n');
    }
    assert.equal(payload.event, expected);
    return payload;
  }
  return {
    async connect() {
      const state = await exchange(JSON.stringify({ token, publish: true, peers, ...(!stereoScreenAudio && { stereoScreenAudio }) }), 'ready');
      assert.equal(state.hardware, true, 'Native helper did not require a hardware encoder');
      assert.equal(state.pid, child.pid);
      if (!stereoScreenAudio) assert.equal(state.stereoScreenAudio, false, 'Native helper did not select mono screen audio');
      assert.deepEqual(Object.keys(state.tracks).sort(), [...SOURCES].sort());
      assert.ok(Object.values(state.tracks).every(sid => /^TR_/.test(sid)));
      return state;
    },
    async read() {
      const snapshot = await exchange('snapshot', 'snapshot');
      const tracks = {};
      for (const track of Object.values(snapshot.tracks)) {
        assert.ok(peers.some(peer => peer.identity === track.identity && peer.sources.includes(track.source)));
        assert.ok(!tracks[track.source], 'Native benchmark received duplicate sources');
        tracks[track.source] = { ...track, name: names[track.source], width: track.width ?? 0, height: track.height ?? 0,
          bytes: track.bytesReceived, frames: track.framesDecoded, samples: track.audioSamples, energy: track.signalBlocks };
      }
      return { ...snapshot, connected: true, tracks, sampleTimeMs: performance.now() };
    },
    async close() {
      child.stdin.end('stop\n');
      const deadline = setTimeout(() => child.kill(), 5000);
      try {
        if (!closed) await exit;
      } finally {
        clearTimeout(deadline);
        lines.close();
      }
      assert.equal(child.exitCode, 0, 'Native benchmark failed to stop cleanly');
    }
  };
}

function browserClient(evaluate) {
  return {
    async connect() {
      const options = { url, token, singleOwner: true, decodeOnly: true, screenProfile: SCREEN_PROFILE,
        peerIdentities: peers, stereoScreenAudio };
      await evaluate(`mixedBench.connect(${JSON.stringify(options)})`);
      await evaluate("mixedBench.publish(true, 'far-tone')");
    },
    read: () => evaluate('mixedBench.snapshot()'),
    close: () => evaluate('mixedBench.disconnect()')
  };
}

async function listen() {
  assert.equal(new URL(url).hostname, '127.0.0.1');
  app.setPath('userData', temp);
  app.commandLine.appendSwitch('disable-audio-output');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  const stage = name => fs.writeFileSync(ready + '.stage', name);
  stage('launch');
  await app.whenReady();
  const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  const html = path.join(temp, 'listener.html');
  fs.writeFileSync(html, '<!doctype html><meta charset="utf-8"><title>Voice benchmark</title>');
  await window.loadFile(html);
  const evaluate = source => window.webContents.executeJavaScript(source);
  // Load the same Electron document and bundle in both arms. Only A connects from Chromium.
  await evaluate(fs.readFileSync(process.env.VR_BENCH_BUNDLE, 'utf8'));
  const client = nativeExe ? nativeClient() : browserClient(evaluate);
  try {
    stage('connect');
    const native = await client.connect();
    stage('decode');
    const deadline = performance.now() + 26000;
    let start;
    let progress;
    let proven = false;
    while (true) {
      const view = await client.read();
      if (!proven && completeMedia(view, SOURCES)) {
        fs.writeFileSync(ready, '', { flag: 'wx' });
        proven = true;
      }
      if (!proven && performance.now() > deadline) {
        fs.writeFileSync(ready + '.last.json', JSON.stringify(view) + '\n');
        throw Error('Client did not decode all four media sources');
      }
      if (!start && fs.existsSync(ready + '.start')) {
        start = view;
        progress = monitorMixedProgress(start, SOURCES, 3500, true);
        stage('measure');
      }
      if (progress) {
        try { progress.observe(view); } catch (error) {
          fs.writeFileSync(ready + '.last.json', JSON.stringify({ issue: error.message, view }) + '\n');
          throw error;
        }
      }
      if (fs.existsSync(ready + '.done')) {
        verifyProgress(start, view, SOURCES, true);
        fs.writeFileSync(ready + '.media.json', JSON.stringify({ start, end: view, native, chromiumVersion: process.versions.chrome,
          samples: view.tracks.microphone.samples - start.tracks.microphone.samples,
          longestSourceGapsMs: progress.longestGaps(), pids: app.getAppMetrics().map(proc => proc.pid) }) + '\n', { flag: 'wx' });
        break;
      }
      await delay(500);
    }
    stage('disconnect');
  } finally {
    try { await client.close(); } finally { window.destroy(); }
  }
  fs.rmSync(ready + '.stage', { force: true });
}

listen().then(() => app.exit(0), error => {
  // Exceptions from SDKs can contain credentials. Save a local source frame only.
  const location = String(error.stack).match(/single-owner-mixed-fixture\.js:\d+:\d+/);
  fs.writeFileSync(ready + '.error', location?.[0] ?? 'fixture failed');
  app.exit(1);
});
