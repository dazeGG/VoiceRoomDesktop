'use strict';

const assert = require('node:assert/strict');

require('node:test').it('Linux never substitutes Chromium loopback for safe system audio', () => {
  const { normalizeDesktopAudioCapture } = require('../electron/policies/desktop-capture');
  const source = { id: 'window:1:0' };
  for (const mode of ['loopback', 'safe-system', 'application']) {
    assert.equal(normalizeDesktopAudioCapture(source, mode, { modes: { safeSystem: false } }, 'linux').mode, 'none');
    assert.equal(normalizeDesktopAudioCapture(source, mode, { modes: { safeSystem: true } }, 'linux').mode, 'safe-system');
  }
});
const { describe, it } = require('node:test');
const {
  createScreenProfileId,
  getScreenQualityMaxHeight,
  getScreenQualityMaxWidth,
  getWindowSourceHandle,
  normalizeDesktopAudioCapture,
  normalizeDesktopCapturePickerSelection,
  normalizeScreenFpsId,
  normalizeScreenQualityId
} = require('../electron/policies/desktop-capture');

const screenSource = { id: 'screen:1:0', name: 'Display 1' };
const windowSource = { id: 'window:42:0', name: 'Browser' };

const nativeSafe = {
  modes: {
    application: false,
    loopback: true,
    none: true,
    safeSystem: true
  }
};

const nativeMissing = {
  modes: {
    application: false,
    loopback: true,
    none: true,
    safeSystem: false
  }
};

describe('normalizeDesktopAudioCapture', () => {
  it('disables capture when mode is none', () => {
    assert.deepEqual(
      normalizeDesktopAudioCapture(screenSource, { mode: 'none' }, nativeSafe),
      {
        mode: 'none',
        requestedMode: 'none',
        sourceType: 'screen',
        warning: ''
      }
    );
  });

  it('uses safe-system when native helper is available', () => {
    assert.deepEqual(
      normalizeDesktopAudioCapture(windowSource, { mode: 'safe-system' }, nativeSafe),
      {
        mode: 'safe-system',
        requestedMode: 'safe-system',
        sourceType: 'window',
        warning: ''
      }
    );
  });

  it('blocks capture when safe-system is unavailable and echo fallback is disabled', () => {
    assert.deepEqual(
      normalizeDesktopAudioCapture(screenSource, {
        allowEchoFallback: false,
        mode: 'safe-system'
      }, nativeMissing),
      {
        mode: 'none',
        requestedMode: 'safe-system',
        sourceType: 'screen',
        warning: 'safe-loopback-unavailable'
      }
    );
  });

  it('falls back to loopback with warning when safe-system is unavailable', () => {
    assert.deepEqual(
      normalizeDesktopAudioCapture(screenSource, {
        allowEchoFallback: true,
        mode: 'safe-system'
      }, nativeMissing),
      {
        mode: 'loopback',
        requestedMode: 'safe-system',
        sourceType: 'screen',
        warning: 'using-echo-prone-loopback'
      }
    );
  });

  it('accepts legacy string audio options', () => {
    assert.deepEqual(
      normalizeDesktopAudioCapture(screenSource, 'loopback', nativeMissing),
      {
        mode: 'loopback',
        requestedMode: 'loopback',
        sourceType: 'screen',
        warning: ''
      }
    );
  });
});

describe('picker profile normalization', () => {
  it('falls back to default quality and fps', () => {
    assert.equal(normalizeScreenQualityId('ultra'), 'balanced');
    assert.equal(normalizeScreenQualityId('source'), 'source');
    assert.equal(normalizeScreenFpsId('24'), '30');
  });

  it('accepts low-fps and 60fps profiles', () => {
    assert.equal(normalizeScreenFpsId('5'), '5');
    assert.equal(normalizeScreenFpsId('60'), '60');
  });

  it('maps quality profiles to max capture heights', () => {
    assert.equal(getScreenQualityMaxHeight('low'), 540);
    assert.equal(getScreenQualityMaxHeight('balanced'), 720);
    assert.equal(getScreenQualityMaxHeight('high'), 1080);
    assert.equal(getScreenQualityMaxHeight('source'), 2160);
    assert.equal(getScreenQualityMaxHeight('source', '30'), 2160);
    assert.equal(getScreenQualityMaxHeight('source', '60'), 1440);
    assert.equal(getScreenQualityMaxHeight('high', '60'), 1080);
    assert.equal(getScreenQualityMaxHeight('native'), 720);
  });

  it('maps quality profiles to max capture widths', () => {
    assert.equal(getScreenQualityMaxWidth('low'), 960);
    assert.equal(getScreenQualityMaxWidth('balanced'), 1280);
    assert.equal(getScreenQualityMaxWidth('high'), 1920);
    assert.equal(getScreenQualityMaxWidth('source'), 3840);
    assert.equal(getScreenQualityMaxWidth('source', '60'), 2560);
    assert.equal(getScreenQualityMaxWidth('native'), 1280);
  });

  it('normalizes picker selection', () => {
    assert.deepEqual(
      normalizeDesktopCapturePickerSelection({
        fpsId: '15',
        qualityId: 'source',
        sourceId: 'screen:9:0',
        streamAudioEnabled: false
      }),
      {
        appAudioOnly: false,
        fpsId: '15',
        qualityId: 'source',
        sourceId: 'screen:9:0',
        streamAudioEnabled: false
      }
    );
  });

  it('allows app-only sound only for a window share with sound on', () => {
    const pick = (overrides) => normalizeDesktopCapturePickerSelection({
      appAudioOnly: true,
      sourceId: 'window:4242:0',
      streamAudioEnabled: true,
      ...overrides
    }).appAudioOnly;
    assert.equal(pick({}), true);
    assert.equal(pick({ sourceId: 'screen:1:0' }), false);
    assert.equal(pick({ streamAudioEnabled: false }), false);
    assert.equal(pick({ appAudioOnly: 'yes' }), false);
  });

  it('reads the window handle from an Electron window source id', () => {
    assert.equal(getWindowSourceHandle('window:4242:0'), 4242);
    assert.equal(getWindowSourceHandle('screen:1:0'), 0);
    assert.equal(getWindowSourceHandle('window:abc:0'), 0);
    assert.equal(getWindowSourceHandle('window:0:0'), 0);
    assert.equal(getWindowSourceHandle(null), 0);
  });

  it('creates profile id from quality and fps', () => {
    assert.equal(createScreenProfileId('balanced', '30'), 'balanced-30');
  });
});
