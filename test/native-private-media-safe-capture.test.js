'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

test('packaged screen capture consumes only its own safe-system session and tears down the audio graph', async () => {
  let announce, event, pcm, stopped = 0, closed = 0, lost = 0;
  const samples = [];
  class Worklet {
    port = {
      postMessage(value) { samples.push(value.samples); },
      close() { closed++; }
    };
    connect() {}
    disconnect() {}
  }
  const track = { enabled: true, stop() { stopped++; } };
  class Context {
    audioWorklet = { async addModule() {} };
    async resume() {}
    async close() { closed++; }
    createMediaStreamDestination() { return { stream: { getAudioTracks: () => [track], getTracks: () => [track] } }; }
  }
  const src = readFileSync(path.resolve(__dirname, '../electron/ui/private-media/safe-capture.js'), 'utf8');
  const make = vm.runInNewContext(src + '\nmakePrivateSafeCapture', {
    window: { privateMedia: { safeAudio(a, b, c) { announce = a; event = b; pcm = c; } } },
    Float32Array, Uint8Array, setTimeout, clearTimeout, AudioWorkletNode: Worklet, AudioContext: Context
  });
  const capture = make(() => { lost++; });
  const opening = capture.track();
  announce('our-session');
  const format = { event: 'format', channels: 2, sampleRate: 48000 };
  event({ sessionId:'other-session',event:{...format,channels:6} });
  event({ sessionId:'our-session',event:format });
  assert.equal(await opening, track);
  assert.equal(track.enabled, false);
  const bytes = new Uint8Array(Float32Array.of(.25, -.25).buffer);
  pcm({ sessionId:'other-session',chunk:bytes });
  pcm({ sessionId:'our-session',chunk:bytes.subarray(0,7) });
  assert.equal(samples.length,0);
  pcm({ sessionId:'our-session',chunk:bytes });
  assert.deepEqual([...samples[0]],[.25,-.25]);
  event({ sessionId:'other-session',event:{event:'exit'} });
  assert.equal(lost,0);
  event({ sessionId:'our-session',event:{event:'exit'} });
  assert.equal(lost,1);
  capture.close();
  assert.equal(stopped,1);
  assert.equal(closed,2);
});
