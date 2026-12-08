'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const profiles = require('../electron/ui/private-media/profiles');

class VideoPreset {
  constructor(width, height, maxBitrate, maxFramerate) {
    this.settings = typeof width === 'object' ? width : { width, height, maxBitrate, maxFramerate };
  }
}
const sdk = { Track: { Source: { Camera: 'camera', ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio' } }, VideoPreset };
const sender = (...codecs) => ({ getCapabilities: () => ({ codecs: codecs.map(codec => ({ mimeType: `video/${codec}` })) }) });
const track = { kind: 'video', getSettings: () => ({ width: 3840, height: 2160 }) };

test('only bounded control intents cross the packaged profile boundary', () => {
  const parsed = profiles.parseIntent({ sources: ['screen_share', 'screen_share_audio'], screenProfileId: 'source-5' });
  assert.deepEqual(parsed, { sources: ['screen_share', 'screen_share_audio'], screenProfileId: 'source-5' });
  for (const bad of [
    { sources: ['microphone'] },
    { sources: ['screen_share_audio'] },
    { sources: ['camera', 'camera'] },
    { sources: ['camera'], screenProfileId: 'source-5' },
    { sources: ['screen_share'], screenProfileId: 'high-240' },
    { sources: ['screen_share'], screenProfileId: 'source-5', constraints: { width: 16384 } },
    { sources: ['camera'], deviceId: 'other-renderer-device-id' },
    { sources: [], key: new Uint8Array(32) }
  ]) assert.equal(profiles.parseIntent(bad), undefined);
});

test('packaged camera uses production resolution, H264 preference, fallback and simulcast', () => {
  assert.deepEqual(profiles.captureConstraints('camera'), {
    width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 24, max: 24 }
  });
  const options = profiles.publishOptions(sdk, 'camera', track, undefined, sender('VP9', 'H264'));
  assert.equal(options.videoCodec, 'h264');
  assert.equal(options.simulcast, true);
  assert.deepEqual(options.videoEncoding, { maxBitrate: 900000, maxFramerate: 24 });
  assert.deepEqual(options.backupCodec, { codec: 'vp8', encoding: options.videoEncoding });
  assert.deepEqual(options.videoSimulcastLayers.map(layer => layer.settings), [
    { width: 320, height: 180, maxBitrate: 150000, maxFramerate: 24 },
    { width: 640, height: 360, maxBitrate: 450000, maxFramerate: 24 }
  ]);
  const fallback = profiles.publishOptions(sdk, 'camera', track, undefined, sender('VP9'));
  assert.equal(fallback.videoCodec, 'vp8');
  assert.equal(fallback.backupCodec, false);
});

test('screen motion and text use production codec orders, layers and capture caps', () => {
  assert.deepEqual(profiles.captureConstraints('screen_share', 'high-60'), {
    width: { ideal: 1920, max: 1920 }, height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 60, max: 60 }
  });
  assert.deepEqual(profiles.captureConstraints('screen_share', 'source-5'), { frameRate: { ideal: 5, max: 5 } });
  const motion = profiles.publishOptions(sdk, 'screen_share', track, 'high-60', sender('VP9', 'H264'));
  assert.equal(motion.videoCodec, 'h264');
  assert.equal(motion.simulcast, true);
  assert.equal(motion.degradationPreference, 'maintain-resolution');
  assert.deepEqual(motion.screenShareEncoding, { maxBitrate: 10000000, maxFramerate: 60 });
  assert.deepEqual(motion.screenShareSimulcastLayers[0].settings, {
    width: 960, height: 540, maxBitrate: 2000000, maxFramerate: 60
  });
  assert.deepEqual(motion.backupCodec, { codec: 'vp8', encoding: motion.screenShareEncoding });
  const text = profiles.publishOptions(sdk, 'screen_share', track, 'source-5', sender('H264', 'VP9'));
  assert.equal(text.videoCodec, 'vp9');
  assert.deepEqual(text.screenShareEncoding, { maxBitrate: 7200000, maxFramerate: 5 });
  assert.equal(profiles.publishOptions(sdk, 'screen_share', track, 'source-5', sender('H264')).videoCodec, 'h264');
  assert.equal(profiles.publishOptions(sdk, 'screen_share', track, 'high-60', sender('VP9')).videoCodec, 'vp9');
  assert.equal(profiles.publishOptions(sdk, 'screen_share', track, 'source-5', sender('VP8')).backupCodec, false);
  assert.deepEqual(profiles.publishOptions(sdk, 'screen_share_audio', { kind: 'audio' }), {
    name: 'screen-audio', source: 'screen_share_audio', audioPreset: { maxBitrate: 192000, priority: 'low' },
    dtx: false, forceStereo: true, red: false
  });
  assert.throws(() => profiles.publishOptions(sdk, 'screen_share_audio', track), /private-media-source/);
});

test('applying a screen preset uses only the already consented track and keeps the previous hint on refusal', async () => {
  const seen = [];
  const selected = {
    kind: 'video', readyState: 'live', contentHint: 'motion',
    async applyConstraints(constraints) { seen.push(constraints); }
  };
  assert.equal(await profiles.applyScreenProfile(selected, 'source-5'), true);
  assert.deepEqual(seen, [{ frameRate: { max: 5, ideal: 5 } }]);
  assert.equal(selected.contentHint, 'detail');
  selected.applyConstraints = async () => { throw Error('unsupported'); };
  assert.equal(await profiles.applyScreenProfile(selected, 'high-60'), false);
  assert.equal(selected.contentHint, 'detail');
});
