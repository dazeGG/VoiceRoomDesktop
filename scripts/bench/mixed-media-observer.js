'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createRequire } = require('node:module');

const SCREEN_PROFILE = 'balanced-30';
const SOURCES = ['microphone', 'camera', 'screen_share', 'screen_share_audio'];
const MEDIA_SOURCES = SOURCES.slice(1);
const EXPECTED = {
  microphone: ['microphone'],
  camera: ['camera', 960, 540],
  screen_share: ['screen', 1280, 720],
  screen_share_audio: ['screen-audio']
};

async function buildMixedBundle(sibling, output) {
  const { build } = createRequire(path.join(sibling, 'package.json'))('esbuild');
  await build({
    entryPoints: [path.join(__dirname, 'mixed-media-renderer.mjs')],
    nodePaths: [path.join(sibling, 'node_modules')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome149',
    define: { 'process.env.NODE_ENV': '"production"' },
    outfile: output
  });
}

function completeMedia(snapshot, expectedSources) {
  if (!snapshot?.connected || Object.keys(snapshot.tracks).length !== expectedSources.length) return false;
  return expectedSources.every(source => {
    const track = snapshot.tracks[source];
    if (!track?.name || !track.bytes) return false;
    const [name, width, height] = EXPECTED[source];
    return track.name === name && track.codec &&
      (width ? track.frames > 0 && track.width >= 320 && track.height > 0 && track.width <= width && track.height <= height
        && Math.abs(track.width / track.height - width / height) < 0.02 : track.samples > 0 && track.energy > 0);
  });
}

function compareDecodedProfiles(baseline, observed, expectedSources) {
  for (const source of expectedSources) {
    const definition = track => [track.name, track.codec, track.width, track.height];
    assert.deepEqual(definition(observed.tracks[source]), definition(baseline.tracks[source]),
      'Unequal decoded codec or dimensions for ' + source);
  }
}

function monitorMixedProgress(initial, sources, maxStallMs = 3500, decodedOnly = false) {
  const progress = new Map(sources.map(source => [source, {
    track: initial.tracks[source], lastAdvancedAt: initial.sampleTimeMs, longestGapMs: 0
  }]));
  return {
    observe(snapshot) {
      assert.ok(completeMedia(snapshot, sources), 'Mixed media was lost inside the measurement window');
      compareDecodedProfiles(initial, snapshot, sources);
      for (const [source, state] of progress) {
        const track = snapshot.tracks[source];
        assert.equal(track.sid, state.track.sid, source + ' publication changed inside the window');
        const gap = snapshot.sampleTimeMs - state.lastAdvancedAt;
        state.longestGapMs = Math.max(state.longestGapMs, gap);
        assert.ok(gap <= maxStallMs, source + ' stopped progressing for ' + Math.round(gap) + ' ms');
        const advanced = track.width ? (decodedOnly ? track.frames > state.track.frames
          : track.presentedFrames > state.track.presentedFrames)
          : track.samples > state.track.samples && track.energy > state.track.energy;
        if (advanced) {
          state.track = track;
          state.lastAdvancedAt = snapshot.sampleTimeMs;
        }
      }
    },
    longestGaps() {
      return Object.fromEntries([...progress].map(([source, state]) => [source, state.longestGapMs]));
    }
  };
}

function verifyProgress(start, end, expectedSources, decodedOnly = false) {
  assert.ok(completeMedia(start, expectedSources) && completeMedia(end, expectedSources),
    'Incomplete mixed media: ' + JSON.stringify({ start, end }));
  for (const source of expectedSources) {
    const before = start.tracks[source];
    const after = end.tracks[source];
    for (const key of ['sid', 'identity', 'codec', 'name', 'width', 'height']) {
      assert.equal(after[key], before[key], `${source} changed ${key}`);
    }
    assert.ok(after.bytes > before.bytes, source + ' did not receive data');
    if (before.width) {
      assert.ok(after.frames > before.frames, source + ' did not decode frames');
      assert.ok(decodedOnly || (before.presentedFrames > 0 && after.presentedFrames > before.presentedFrames),
        source + ' did not advance compositor output');
    } else {
      assert.ok(after.samples > before.samples && after.energy > before.energy, source + ' did not decode audio');
    }
  }
}

function layerMetadata(participant, expectedSources, requireStereo = true) {
  const allTracks = participant.tracks;
  const bySource = { 1: 'camera', 2: 'microphone', 3: 'screen_share', 4: 'screen_share_audio' };
  const tracks = {};
  for (const track of allTracks) {
    const source = bySource[track.source];
    if (!expectedSources.includes(source)) throw Error('SFU advertised unexpected source ' + track.source);
    if (tracks[source]) throw Error('SFU advertised duplicate source ' + track.source);
    tracks[source] = {
      name: track.name, width: track.width, height: track.height, mimeType: track.mimeType,
      ...(source === 'screen_share_audio' && { stereo: track.audioFeatures?.includes(0) || track.stereo === true }),
      codecs: (track.codecs ?? []).map(codec => ({
        mimeType: codec.mimeType,
        layers: (codec.layers ?? []).map(layer => [layer.quality, layer.width, layer.height, layer.bitrate])
          .sort((a, b) => a[0] - b[0])
      })).sort((a, b) => a.mimeType.localeCompare(b.mimeType)),
      layers: (track.layers ?? []).map(layer => [layer.quality, layer.width, layer.height, layer.bitrate])
        .sort((a, b) => a[0] - b[0])
    };
  }
  assert.deepEqual(Object.keys(tracks).sort(), [...expectedSources].sort());
  if (requireStereo && expectedSources.includes('screen_share_audio')) {
    assert.ok(tracks.screen_share_audio.stereo, 'SFU did not advertise stereo screen audio');
  }
  for (const source of expectedSources.filter(source => EXPECTED[source][1])) {
    const [name, width, height] = EXPECTED[source];
    assert.deepEqual([tracks[source].name, tracks[source].width, tracks[source].height], [name, width, height]);
    assert.ok(tracks[source].layers.length > 1 || tracks[source].codecs.some(codec => codec.layers.length > 1),
      source + ' did not advertise a multi-layer publication');
  }
  return tracks;
}

function screenAvOffset(snapshot) {
  const a = snapshot.tracks.screen_share_audio?.playoutTimestamp;
  const v = snapshot.tracks.screen_share?.playoutTimestamp;
  return Number.isFinite(a) && Number.isFinite(v) ? a - v : null;
}

async function mixedObserver({ sibling, bundle, url, token, peerIdentities, singleOwner = false, stereoScreenAudio = true }) {
  const { chromium } = createRequire(path.join(sibling, 'package.json'))('playwright');
  const browser = await chromium.launch({
    executablePath: process.env.VR_VOICE_TEST_CHROMIUM || undefined,
    args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling']
  });
  try {
    const page = await browser.newPage();
    await page.goto(url.replace('ws:', 'http:'));
    await page.addScriptTag({ content: fs.readFileSync(bundle, 'utf8') });
    await page.evaluate(options => window.mixedBench.connect(options),
      { url, token, peerIdentities, screenProfile: SCREEN_PROFILE, singleOwner, stereoScreenAudio });
    return {
      chromiumVersion: browser.version(),
      close: () => browser.close(),
      publish: () => page.evaluate(() => window.mixedBench.publish(true, 'far-tone')),
      read: () => page.evaluate(() => window.mixedBench.snapshot())
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

module.exports = { SCREEN_PROFILE, SOURCES, MEDIA_SOURCES, buildMixedBundle, completeMedia, verifyProgress, compareDecodedProfiles, monitorMixedProgress,
  layerMetadata, screenAvOffset, mixedObserver };
