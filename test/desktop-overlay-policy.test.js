'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  DEFAULT_OVERLAY_SETTINGS,
  boundsOverlap,
  isOverlayHtmlUrl,
  mergeOverlaySettings,
  resolveOverlayBounds,
  sanitizeOverlaySettings,
  sanitizeOverlaySnapshot,
  shouldShowOverlay
} = require('../electron/policies/overlay');

describe('overlay settings', () => {
  it('fills defaults and drops preferences the overlay no longer has', () => {
    assert.deepEqual({ ...sanitizeOverlaySettings(undefined) }, { ...DEFAULT_OVERLAY_SETTINGS });
    assert.deepEqual({ ...DEFAULT_OVERLAY_SETTINGS, allowedExecutables: [] }, {
      allowedExecutables: [],
      anchor: 'top-left',
      avatarSize: 'medium',
      enabled: true,
      nameBackground: 60,
      nameMode: 'always',
      participants: 'all',
      showViewers: true
    });
    assert.deepEqual({
      ...sanitizeOverlaySettings({
        anchor: 'nope',
        avatarSize: 'huge',
        clickThrough: false,
        enabled: false,
        interactiveBinding: { code: 'Backquote', ctrlKey: true },
        opacity: 1,
        showControls: true,
        showNames: false,
        version: 2
      })
    }, {
      ...DEFAULT_OVERLAY_SETTINGS,
      enabled: false,
      nameMode: 'never'
    });
    assert.equal(sanitizeOverlaySettings({ avatarSize: 'large' }).avatarSize, 'large');
  });

  it('sanitizes the name, participant and viewer preferences', () => {
    const read = (patch) => sanitizeOverlaySettings(patch);
    assert.equal(read({ nameMode: 'speaking' }).nameMode, 'speaking');
    assert.equal(read({ nameMode: 'speaking', showNames: false }).nameMode, 'speaking');
    assert.equal(read({ nameMode: 'bogus' }).nameMode, 'always');
    assert.equal(read({ nameMode: 'bogus', showNames: false }).nameMode, 'never');
    assert.equal(read({ showNames: false }).nameMode, 'never');
    assert.equal(read({ showNames: true }).nameMode, 'always');
    assert.equal(read({ participants: 'speaking' }).participants, 'speaking');
    assert.equal(read({ participants: 'nobody' }).participants, 'all');
    assert.equal(read({ showViewers: false }).showViewers, false);
    assert.equal(read({ showViewers: 'no' }).showViewers, true);
    assert.equal(read({ nameBackground: 5 }).nameBackground, 20);
    assert.equal(read({ nameBackground: 99 }).nameBackground, 80);
    assert.equal(read({ nameBackground: 42.6 }).nameBackground, 43);
    for (const garbage of ['50', NaN, Infinity, null, {}, undefined]) {
      assert.equal(read({ nameBackground: garbage }).nameBackground, 60);
    }
  });

  it('merges a patch without resetting values the patch gets wrong', () => {
    const current = sanitizeOverlaySettings({
      anchor: 'bottom-right',
      avatarSize: 'large',
      nameBackground: 30,
      nameMode: 'speaking',
      participants: 'speaking',
      showViewers: false
    });
    const merged = mergeOverlaySettings(current, {
      anchor: 'middle',
      avatarSize: 7,
      enabled: 'yes',
      nameBackground: 'dark',
      nameMode: 'sometimes',
      participants: 1,
      showViewers: 'x'
    });
    assert.deepEqual({ ...merged }, { ...current });
    assert.equal(mergeOverlaySettings(current, { nameBackground: 500 }).nameBackground, 80);
    assert.equal(mergeOverlaySettings(current, { nameMode: 'never' }).nameMode, 'never');
    assert.equal(mergeOverlaySettings(current, undefined).nameMode, 'speaking');
  });

  it('maps showNames from older web apps onto nameMode', () => {
    const speaking = sanitizeOverlaySettings({ nameMode: 'speaking' });
    const never = sanitizeOverlaySettings({ nameMode: 'never' });
    assert.equal(mergeOverlaySettings(speaking, { showNames: false }).nameMode, 'never');
    assert.equal(mergeOverlaySettings(speaking, { showNames: true }).nameMode, 'speaking');
    assert.equal(mergeOverlaySettings(DEFAULT_OVERLAY_SETTINGS, { showNames: true }).nameMode, 'always');
    assert.equal(mergeOverlaySettings(never, { showNames: true }).nameMode, 'always');
    assert.equal(mergeOverlaySettings(never, { showNames: 'maybe' }).nameMode, 'never');
    // nameMode wins when a patch carries both.
    assert.equal(mergeOverlaySettings(never, { nameMode: 'speaking', showNames: false }).nameMode, 'speaking');
  });
});

describe('overlay snapshot', () => {
  it('keeps https avatars and drops anything else', () => {
    const [participant] = sanitizeOverlaySnapshot({
      participants: [{
        avatarAccent: 'oklch(58% 0.26 278)',
        avatarColorKey: 'blurple',
        avatarUrl: 'https://voiceroom.ru/avatars/a.png',
        id: 'a',
        name: 'Ann'
      }, {
        avatarUrl: 'javascript:alert(1)',
        id: 'b',
        name: 'Bad'
      }]
    }).participants;
    assert.equal(participant.avatarUrl, 'https://voiceroom.ru/avatars/a.png');
    assert.equal(participant.avatarColorKey, 'blurple');
    assert.equal(sanitizeOverlaySnapshot({
      participants: [{ avatarUrl: 'http://evil.example/a.png', id: 'b', name: 'Bad' }]
    }).participants[0].avatarUrl, '');
  });

  it('resolves same-origin avatar paths against the VoiceRoom URL', () => {
    const baseUrl = 'https://voiceroom.ru';
    const avatarOf = (avatarUrl, options) => sanitizeOverlaySnapshot({
      participants: [{ avatarUrl, id: 'a', name: 'Ann' }]
    }, options).participants[0].avatarUrl;
    assert.equal(avatarOf('/api/avatars/key%201', { baseUrl }), 'https://voiceroom.ru/api/avatars/key%201');
    assert.equal(avatarOf('/api/avatars/key-1'), '');
    assert.equal(avatarOf('//evil.example/a.png', { baseUrl }), '');
    assert.equal(avatarOf('/api/avatars/key-1', { baseUrl: 'http://voiceroom.ru' }), '');
  });

  it('keeps a bounded unique participant list', () => {
    assert.deepEqual(sanitizeOverlaySnapshot(null), { participants: [] });
    const snapshot = sanitizeOverlaySnapshot({
      participants: [
        { id: 'a', name: `  Ann${String.fromCharCode(7)}  `, speaking: true, micMuted: 1, self: true, streaming: true, watching: true },
        { id: 'a', name: 'dup' },
        { id: 'bad id', name: 'x' },
        { id: 'b', name: 'Bob', outputMuted: true, streaming: 'yes', watching: 'yes' }
      ]
    });
    assert.deepEqual(snapshot.participants, [
      {
        avatarAccent: '',
        avatarColorKey: '',
        avatarUrl: '',
        id: 'a',
        micMuted: false,
        name: 'Ann',
        outputMuted: false,
        self: true,
        speaking: true,
        streaming: true,
        watching: true
      },
      {
        avatarAccent: '',
        avatarColorKey: '',
        avatarUrl: '',
        id: 'b',
        micMuted: false,
        name: 'Bob',
        outputMuted: true,
        self: false,
        speaking: false,
        streaming: false,
        watching: false
      }
    ]);
  });
});

describe('overlay visibility', () => {
  it('shows only over a detected game, or during an explicit preview', () => {
    assert.equal(shouldShowOverlay({ callActive: true, enabled: true, gameActive: false }), false);
    assert.equal(shouldShowOverlay({ callActive: true, enabled: true, gameActive: true }), true);
    assert.equal(shouldShowOverlay({ callActive: false, enabled: true, gameActive: true }), false);
    assert.equal(shouldShowOverlay({ callActive: true, enabled: false, gameActive: true }), false);
    assert.equal(shouldShowOverlay({
      callActive: false,
      enabled: true,
      gameActive: false,
      previewing: true
    }), true);
  });
});

describe('overlay bounds', () => {
  it('pins the HUD to the requested work-area corner', () => {
    const workArea = { height: 1000, width: 1600, x: 100, y: 40 };
    assert.deepEqual(resolveOverlayBounds({
      anchor: 'top-left',
      height: 120,
      width: 280,
      workArea
    }), { height: 120, width: 280, x: 110, y: 50 });
    assert.deepEqual(resolveOverlayBounds({
      anchor: 'bottom-right',
      height: 120,
      width: 280,
      workArea
    }), { height: 120, width: 280, x: 1410, y: 910 });
  });
});

describe('overlay coverage', () => {
  it('treats a window as covering the game only when it overlaps it', () => {
    const game = { height: 1080, width: 1920, x: 0, y: 0 };
    assert.equal(boundsOverlap({ height: 700, width: 900, x: 300, y: 200 }, game), true);
    // A maximized window on the next monitor pokes 8 px into this one.
    assert.equal(boundsOverlap({ height: 1096, width: 1936, x: 1912, y: -8 }, game), false);
    assert.equal(boundsOverlap({ height: 400, width: 400, x: -2000, y: 0 }, game), false);
    assert.equal(boundsOverlap(null, game), false);
  });
});

describe('overlay helpers', () => {
  it('recognizes the overlay page', () => {
    assert.equal(isOverlayHtmlUrl('file:///C:/app/electron/ui/overlay.html'), true);
    assert.equal(isOverlayHtmlUrl('https://voiceroom.ru/'), false);
  });
});
