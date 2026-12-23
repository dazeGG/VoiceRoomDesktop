'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  checkSiteAvailability,
  createCheckingState,
  createDownloadingState,
  createInstallingState,
  createSiteUnavailableState,
  createUpdateErrorState,
  isSiteAvailabilityStatus
} = require('../electron/policies/update-gate-state');

describe('update gate site availability policy', () => {
  it('treats only successful or redirect app HTTP responses as site-available', () => {
    assert.equal(isSiteAvailabilityStatus(200), true);
    assert.equal(isSiteAvailabilityStatus(302), true);
    assert.equal(isSiteAvailabilityStatus(399), true);
    assert.equal(isSiteAvailabilityStatus(400), false);
    assert.equal(isSiteAvailabilityStatus(404), false);
    assert.equal(isSiteAvailabilityStatus(500), false);
    assert.equal(isSiteAvailabilityStatus(0), false);
  });

  it('uses HEAD success as site availability proof', async () => {
    const calls = [];
    const ok = await checkSiteAvailability('https://voiceroom.example', {
      fetchImpl: async (_url, options) => {
        calls.push(options.method);
        return { status: 200 };
      }
    });

    assert.equal(ok, true);
    assert.deepEqual(calls, ['HEAD']);
  });

  it('falls back to GET when HEAD is rejected', async () => {
    const calls = [];
    const ok = await checkSiteAvailability('https://voiceroom.example', {
      fetchImpl: async (_url, options) => {
        calls.push(options.method);
        if (options.method === 'HEAD') throw new Error('HEAD rejected');
        return { status: 200 };
      }
    });

    assert.equal(ok, true);
    assert.deepEqual(calls, ['HEAD', 'GET']);
  });

  it('falls back to GET when HEAD returns method-not-allowed', async () => {
    const calls = [];
    const ok = await checkSiteAvailability('https://voiceroom.example', {
      fetchImpl: async (_url, options) => {
        calls.push(options.method);
        if (options.method === 'HEAD') return { status: 405 };
        return { status: 200 };
      }
    });

    assert.equal(ok, true);
    assert.deepEqual(calls, ['HEAD', 'GET']);
  });

  it('treats app error responses as unavailable', async () => {
    const ok = await checkSiteAvailability('https://voiceroom.example', {
      fetchImpl: async () => ({ status: 404 })
    });

    assert.equal(ok, false);
  });

  it('returns unavailable when HEAD and GET fail', async () => {
    const ok = await checkSiteAvailability('https://voiceroom.example', {
      fetchImpl: async () => {
        throw new Error('offline');
      }
    });

    assert.equal(ok, false);
  });

  it('creates explicit updater-failed proceed and site-unavailable states', () => {
    assert.deepEqual(createUpdateErrorState({ canProceed: false }), {
      blocked: false,
      canProceed: false,
      currentVersion: null,
      message: 'Не удалось проверить или загрузить обновление. Проверяем доступ к VoiceRoom...',
      phase: 'update-error',
      progress: null
    });

    assert.deepEqual(createUpdateErrorState(), {
      blocked: false,
      canProceed: true,
      currentVersion: null,
      message: 'Не удалось проверить или загрузить обновление. Можно войти в приложение без обновления.',
      phase: 'update-error',
      progress: null
    });

    assert.deepEqual(createSiteUnavailableState(), {
      blocked: true,
      canProceed: false,
      currentVersion: null,
      message: 'Сайт VoiceRoom недоступен. Проверьте подключение к интернету.',
      phase: 'site-unavailable',
      progress: null
    });
  });

  it('carries the versions on every state of the window', () => {
    assert.equal(createCheckingState({ currentVersion: '1.11.0' }).currentVersion, '1.11.0');
    assert.equal(createUpdateErrorState({ currentVersion: '1.11.0' }).currentVersion, '1.11.0');
    assert.equal(createSiteUnavailableState({ currentVersion: '1.11.0' }).currentVersion, '1.11.0');

    const installing = createInstallingState({ currentVersion: '1.11.0', nextVersion: '1.12.0' });
    assert.equal(installing.phase, 'installing');
    assert.equal(installing.progress, 100);
    assert.equal(installing.nextVersion, '1.12.0');
  });

  it('carries the download size in bytes and leaves out what is missing', () => {
    const state = createDownloadingState({
      currentVersion: '1.11.0',
      nextVersion: '1.12.0',
      percent: 41.6,
      total: 91_400_000,
      transferred: 38_100_000
    });
    assert.equal(state.phase, 'downloading');
    assert.equal(state.progress, 42);
    assert.equal(state.transferred, 38_100_000);
    assert.equal(state.total, 91_400_000);
    assert.equal(state.nextVersion, '1.12.0');

    for (const sizes of [{}, { total: 0, transferred: 5 }, { total: 100 }, { transferred: 5 }, { total: NaN, transferred: NaN }]) {
      const partial = createDownloadingState({ percent: NaN, ...sizes });
      assert.equal(partial.total, null);
      assert.equal(partial.transferred, null);
      assert.equal(partial.progress, 0);
      assert.equal(partial.nextVersion, null);
      assert.equal(partial.currentVersion, null);
    }
  });
});
