'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

// Match the test-only ADM's 400 Hz, signed 16-bit square wave.
function writeMicFixture(file) {
  const rate = 48000;
  const pcm = Buffer.alloc(44 + rate * 2);
  pcm.write('RIFF', 0);
  pcm.writeUInt32LE(pcm.length - 8, 4);
  pcm.write('WAVEfmt ', 8);
  pcm.writeUInt32LE(16, 16);
  pcm.writeUInt16LE(1, 20);
  pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(rate, 24);
  pcm.writeUInt32LE(rate * 2, 28);
  pcm.writeUInt16LE(2, 32);
  pcm.writeUInt16LE(16, 34);
  pcm.write('data', 36);
  pcm.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i++) pcm.writeInt16LE(i % 120 < 60 ? 4000 : -4000, 44 + 2 * i);
  fs.writeFileSync(file, pcm, { flag: 'wx' });
}

async function duplexObserver({ sibling, bundle, url, token }) {
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const fromWeb = createRequire(path.join(sibling, 'package.json'));
  const { chromium } = fromWeb('playwright');
  const browser = await chromium.launch({ args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
  try {
    const page = await browser.newPage();
    await page.goto(url.replace('ws:', 'http:'));
    await page.addScriptTag({ path: bundle });
    await page.evaluate(async ({ url, token }) => {
      const { Room, RoomEvent } = window.LivekitClient;
      const room = new Room();
      const context = new AudioContext();
      await context.resume();
      room.on(RoomEvent.TrackPublished, (pub, participant) => {
        if (participant.identity.startsWith('listener') && pub.source === 'microphone') pub.setSubscribed(true);
      });
      let active;
      room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if (!participant.identity.startsWith('listener') || publication.source !== 'microphone') return;
        const element = track.attach();
        document.body.appendChild(element);
        void element.play();
        const source = context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
        const analyser = context.createAnalyser();
        source.connect(analyser);
        active = { track, sid: publication.trackSid, analyser, source, element };
      });
      room.on(RoomEvent.TrackUnsubscribed, (_track, pub) => {
        if (active?.sid === pub.trackSid) {
          active.source.disconnect();
          active.track.detach(active.element);
          active.element.remove();
          active = undefined;
        }
      });
      await room.connect(url, token, { autoSubscribe: false });
      window.readBenchSender = async () => {
        const current = active;
        if (!current) return null;
        const stats = await current.track.getRTCStatsReport();
        const inbound = stats && [...stats.values()].find(s => s.type === 'inbound-rtp' && s.kind === 'audio');
        const pcm = new Float32Array(current.analyser.fftSize);
        current.analyser.getFloatTimeDomainData(pcm);
        let energy = 0;
        for (const sample of pcm) energy += sample * sample;
        return { sid: current.sid, samples: inbound?.jitterBufferEmittedCount || 0,
          energy: inbound?.totalAudioEnergy || 0, rms: Math.sqrt(energy / pcm.length) };
      };
    }, { url, token });
    return { close: () => browser.close(), read: () => page.evaluate(() => window.readBenchSender()) };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

module.exports = { duplexObserver, writeMicFixture };
