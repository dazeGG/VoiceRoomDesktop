'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const { INACTIVE_CALL_STATE } = require('../electron/call-controls');
const {
  CALL_ICON_SIZES,
  CALL_ICONS_DIR,
  buildThumbarButtons,
  createCallSurfaces,
  resolveCallIconPath
} = require('../electron/window/call-surfaces');

const ACTIVE = { active: true, micMuted: true, outputMuted: false, roomId: 'abc123', roomName: 'Гостиная' };

class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.thumbarCalls = [];
  }

  isDestroyed() { return this.destroyed; }
  setThumbarButtons(buttons) { this.thumbarCalls.push(buttons); }
}

function createHarness({ platform = 'win32' } = {}) {
  const dispatched = [];
  const callMenus = [];
  const dockMenus = [];
  const loadedIcons = [];
  const window = new FakeWindow();
  const surfaces = createCallSurfaces({
    app: { dock: { setMenu: (menu) => dockMenus.push(menu) } },
    Menu: { buildFromTemplate: (template) => template },
    dispatch: (action) => dispatched.push(action),
    nativeImage: {
      createFromPath: (iconPath) => {
        loadedIcons.push(iconPath);
        return { iconPath };
      }
    },
    platform,
    windowLifecycle: {
      getMainWindow: () => window,
      setCallMenu: (menu) => callMenus.push(menu)
    }
  });
  return { callMenus, dispatched, dockMenus, loadedIcons, surfaces, window };
}

describe('call surface helpers', () => {
  it('uses one coloured tile per state for any taskbar theme', () => {
    assert.equal(resolveCallIconPath('mic'), path.join(CALL_ICONS_DIR, 'mic-16.png'));
    assert.equal(resolveCallIconPath('phone-off', { iconsDir: 'x' }), path.join('x', 'phone-off-16.png'));
    for (const icon of ['mic', 'mic-off', 'headphones', 'headphone-off', 'phone-off']) {
      for (const size of CALL_ICON_SIZES) {
        assert.ok(fs.existsSync(path.join(CALL_ICONS_DIR, `${icon}-${size}.png`)), `${icon}-${size}.png exists`);
      }
    }
  });

  it('picks the icon drawn for the display scale, or the next larger one', () => {
    const size = (scaleFactor) => path.basename(resolveCallIconPath('mic', { scaleFactor }));
    assert.deepEqual([1, 1.25, 1.5, 1.75, 2, 2.25, 3, 4].map(size), [
      'mic-16.png', 'mic-20.png', 'mic-24.png', 'mic-28.png', 'mic-32.png', 'mic-40.png', 'mic-48.png', 'mic-48.png'
    ]);
  });

  it('builds thumbar buttons that dispatch their action', () => {
    const dispatched = [];
    const buttons = buildThumbarButtons(ACTIVE, { dispatch: (action) => dispatched.push(action), loadIcon: (icon) => icon });

    assert.ok(buttons.every(({ flags }) => flags.includes('nobackground')));
    assert.deepEqual(buttons.map(({ icon, tooltip }) => [icon, tooltip]), [
      ['mic-off', 'Включить микрофон'],
      ['headphones', 'Выключить звук'],
      ['phone-off', 'Отключиться']
    ]);
    buttons.forEach((button) => button.click());
    assert.deepEqual(dispatched, ['toggle-mic', 'toggle-output', 'disconnect']);
    assert.deepEqual(buildThumbarButtons(INACTIVE_CALL_STATE, { dispatch() {}, loadIcon() {} }), []);
  });
});

describe('call surfaces on Windows', () => {
  it('mirrors the call into the tray and the taskbar toolbar', () => {
    const harness = createHarness();

    harness.surfaces.apply(ACTIVE);
    assert.equal(harness.callMenus.length, 1);
    assert.equal(harness.callMenus[0].inCall, true);
    assert.equal(harness.callMenus[0].tooltip, 'VoiceRoom — Гостиная');
    assert.deepEqual(harness.callMenus[0].items.map(({ label }) => label), ['Включить микрофон', 'Выключить звук', 'Отключиться от звонка']);
    harness.callMenus[0].items[2].click();
    assert.deepEqual(harness.dispatched, ['disconnect']);
    assert.equal(harness.window.thumbarCalls.at(-1).length, 3);
    assert.deepEqual(harness.window.thumbarCalls.at(-1)[0].icon, { iconPath: path.join(CALL_ICONS_DIR, 'mic-off-16.png') });

    harness.surfaces.apply(INACTIVE_CALL_STATE);
    assert.deepEqual(harness.callMenus.at(-1), { inCall: false, items: [], tooltip: 'VoiceRoom' });
    assert.deepEqual(harness.window.thumbarCalls.at(-1), []);
  });

  it('re-applies the toolbar when the window returns from the tray, with one listener', () => {
    const harness = createHarness();
    harness.surfaces.apply(ACTIVE);
    harness.surfaces.apply({ ...ACTIVE, micMuted: false });
    assert.equal(harness.window.listenerCount('show'), 1);

    const before = harness.window.thumbarCalls.length;
    harness.window.emit('show');
    assert.equal(harness.window.thumbarCalls.length, before + 1);
    assert.equal(harness.window.thumbarCalls.at(-1)[0].tooltip, 'Выключить микрофон');
  });

  it('loads each icon file once', () => {
    const harness = createHarness();
    harness.surfaces.apply(ACTIVE);
    harness.surfaces.apply({ ...ACTIVE, roomName: 'Другая' });
    assert.equal(harness.loadedIcons.length, 3);
  });

  it('applies the current call to a newly attached window', () => {
    const harness = createHarness();
    const lateWindow = new FakeWindow();
    harness.surfaces.attachWindow(lateWindow);
    assert.deepEqual(lateWindow.thumbarCalls, [], 'nothing known yet');

    harness.surfaces.apply(ACTIVE);
    harness.surfaces.attachWindow(lateWindow);
    assert.equal(lateWindow.thumbarCalls.at(-1).length, 3);
  });
});

describe('call surfaces on macOS', () => {
  it('fills and clears the Dock menu without touching the tray', () => {
    const harness = createHarness({ platform: 'darwin' });

    harness.surfaces.apply(ACTIVE);
    assert.deepEqual(harness.dockMenus.at(-1).map(({ label }) => label), ['Включить микрофон', 'Выключить звук', 'Отключиться от звонка']);
    harness.dockMenus.at(-1)[0].click();
    assert.deepEqual(harness.dispatched, ['toggle-mic']);

    harness.surfaces.apply(INACTIVE_CALL_STATE);
    assert.deepEqual(harness.dockMenus.at(-1), []);
    assert.deepEqual(harness.callMenus, []);
    assert.deepEqual(harness.window.thumbarCalls, []);
  });
});
