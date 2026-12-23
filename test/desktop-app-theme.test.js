'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  APP_THEMES,
  GET_CHANNEL,
  SET_CHANNEL,
  createAppThemeController,
  normalizeAppTheme
} = require('../electron/app-theme');

function createHarness({ platform = 'win32', stored } = {}) {
  const store = { appIconTheme: stored };
  const changes = [];
  const controller = createAppThemeController({
    onChange: () => changes.push(store.appIconTheme),
    platform,
    settingsStore: {
      patch: (partial) => Object.assign(store, partial),
      read: () => store
    }
  });
  return { changes, controller, store };
}

describe('app theme controller', () => {
  it('knows the web colour themes', () => {
    assert.deepEqual(APP_THEMES, ['graphite-volt', 'graphite-ice', 'graphite-coral']);
    assert.equal(normalizeAppTheme('graphite-ice'), 'graphite-ice');
    assert.equal(normalizeAppTheme('hot-pink'), null);
    assert.equal(normalizeAppTheme('toString'), null);
    assert.equal(normalizeAppTheme(undefined), null);
  });

  it('starts with the stored theme and falls back to the default', () => {
    assert.deepEqual(createHarness().controller.getState(), { supported: true, theme: 'graphite-volt' });
    assert.equal(createHarness({ stored: 'graphite-coral' }).controller.getTheme(), 'graphite-coral');
    assert.equal(createHarness({ stored: 'nope' }).controller.getTheme(), 'graphite-volt');
  });

  it('stores a reported theme and announces it once', () => {
    const { changes, controller, store } = createHarness();

    assert.deepEqual(controller.setTheme('graphite-ice'), { supported: true, theme: 'graphite-ice' });
    assert.deepEqual(controller.setTheme('graphite-ice'), { supported: true, theme: 'graphite-ice' });

    assert.equal(store.appIconTheme, 'graphite-ice');
    assert.deepEqual(changes, ['graphite-ice']);
  });

  it('refuses unknown themes', () => {
    const { changes, controller, store } = createHarness();
    const refused = { reason: 'unknown-theme', supported: true, theme: 'graphite-volt' };

    assert.deepEqual(controller.setTheme('hot-pink'), refused);
    assert.deepEqual(controller.setTheme({ theme: 'graphite-ice' }), refused);

    assert.deepEqual(changes, []);
    assert.equal(store.appIconTheme, undefined);
  });

  it('reports an unsupported platform', () => {
    const { changes, controller } = createHarness({ platform: 'linux' });

    assert.deepEqual(controller.setTheme('graphite-ice'), {
      reason: 'unsupported',
      supported: false,
      theme: 'graphite-volt'
    });
    assert.deepEqual(changes, []);
  });

  it('serves the bridge channels to the trusted frame only', () => {
    const { controller } = createHarness();
    const handlers = new Map();
    controller.configureIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      isTrustedFrame: (frame) => frame === 'trusted'
    });

    assert.deepEqual(handlers.get(GET_CHANNEL)({ senderFrame: 'trusted' }), { supported: true, theme: 'graphite-volt' });
    assert.deepEqual(handlers.get(SET_CHANNEL)({ senderFrame: 'trusted' }, 'graphite-ice'), {
      supported: true,
      theme: 'graphite-ice'
    });
    assert.throws(() => handlers.get(SET_CHANNEL)({ senderFrame: 'other' }, 'graphite-coral'), /configured VoiceRoom URL/);
    assert.equal(controller.getTheme(), 'graphite-ice');
  });
});
