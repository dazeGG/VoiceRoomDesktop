'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { describe, it } = require('node:test');
const { pathToFileURL } = require('node:url');
const {
  MENU_VIEW_INSET,
  buildContextMenuModel,
  buildContextMenuTemplate,
  configureSpellChecker,
  installContextMenu,
  placeMenu,
  resolveSpellCheckerLanguages,
  toNativeTemplate
} = require('../electron/window/context-menu');

function createActions() {
  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  return {
    actions: {
      addWordToDictionary: record('addWordToDictionary'),
      copy: record('copy'),
      copyImageAt: record('copyImageAt'),
      cut: record('cut'),
      paste: record('paste'),
      replaceMisspelling: record('replaceMisspelling'),
      selectAll: record('selectAll'),
      writeText: record('writeText')
    },
    calls
  };
}

const labels = (template) => template.map((item) => (item.type === 'separator' ? '---' : item.label));

describe('context menu template', () => {
  it('offers spelling suggestions and edit commands in an input', () => {
    const { actions, calls } = createActions();
    const template = buildContextMenuTemplate({
      dictionarySuggestions: ['привет', 'приват', 'a', 'b', 'c', 'd'],
      editFlags: { canCopy: false, canCut: false, canPaste: true, canSelectAll: true },
      isEditable: true,
      misspelledWord: 'превет'
    }, actions);

    assert.deepEqual(labels(template), [
      'привет', 'приват', 'a', 'b', 'c', 'Добавить в словарь', '---',
      'Вырезать', 'Копировать', 'Вставить', '---', 'Выделить всё'
    ]);
    assert.deepEqual(template.filter((item) => item.enabled === false).map((item) => item.label), ['Вырезать', 'Копировать']);

    template[0].click();
    template[5].click();
    template.find((item) => item.label === 'Вставить').click();
    assert.deepEqual(calls, [['replaceMisspelling', 'привет'], ['addWordToDictionary', 'превет'], ['paste']]);
  });

  it('shows a disabled placeholder when the spellchecker has no suggestions', () => {
    const { actions } = createActions();
    const template = buildContextMenuTemplate({ editFlags: {}, isEditable: true, misspelledWord: 'qwzx' }, actions);

    assert.equal(template[0].label, 'Нет вариантов');
    assert.equal(template[0].enabled, false);
  });

  it('copies links, images and selected text outside inputs', () => {
    const { actions, calls } = createActions();
    const template = buildContextMenuTemplate({
      hasImageContents: true,
      linkURL: 'https://example.com/a',
      mediaType: 'image',
      selectionText: 'hello',
      x: 10,
      y: 20
    }, actions);

    assert.deepEqual(labels(template), ['Копировать ссылку', '---', 'Копировать изображение', '---', 'Копировать']);
    template[0].click();
    template[2].click();
    template[4].click();
    assert.deepEqual(calls, [['writeText', 'https://example.com/a'], ['copyImageAt', 10, 20], ['copy']]);
  });

  it('stays empty for a plain click and ignores non-web links', () => {
    const { actions } = createActions();
    assert.deepEqual(buildContextMenuTemplate({ selectionText: '   ' }, actions), []);
    assert.deepEqual(buildContextMenuTemplate({ linkURL: 'javascript:alert(1)' }, actions), []);
    assert.deepEqual(buildContextMenuTemplate(undefined, actions), []);
  });
});

describe('context menu model', () => {
  const FIELD = {
    dictionarySuggestions: ['привет', 'приветы'],
    editFlags: { canCopy: true, canCut: false, canPaste: true, canSelectAll: true },
    isEditable: true,
    misspelledWord: 'превет'
  };

  it('is plain data with icons, shortcuts and a handler only for enabled items', () => {
    const { actions } = createActions();
    const { handlers, items } = buildContextMenuModel(FIELD, actions, { platform: 'win32' });

    assert.deepEqual(items.map((item) => item.id || item.type), [
      'suggestion-0', 'suggestion-1', 'add-to-dictionary', 'separator', 'cut', 'copy', 'paste', 'separator', 'select-all'
    ]);
    assert.deepEqual(items[0], { bold: true, enabled: true, icon: 'spell-check', id: 'suggestion-0', label: 'привет', shortcut: '' });
    assert.deepEqual(items.find((item) => item.id === 'copy'), {
      bold: false, enabled: true, icon: 'copy', id: 'copy', label: 'Копировать', shortcut: 'Ctrl+C'
    });
    assert.deepEqual([...handlers.keys()].sort(), ['add-to-dictionary', 'copy', 'paste', 'select-all', 'suggestion-0', 'suggestion-1']);
    assert.equal(JSON.stringify(items).includes('function'), false);
    assert.doesNotThrow(() => structuredClone(items));
  });

  it('uses Command shortcuts on macOS and caps suggestions at five', () => {
    const { actions } = createActions();
    const { items } = buildContextMenuModel(
      { ...FIELD, dictionarySuggestions: ['1', '2', '3', '4', '5', '6', '7'] },
      actions,
      { platform: 'darwin' }
    );
    assert.equal(items.filter((item) => /^suggestion-/.test(item.id)).length, 5);
    assert.deepEqual(items.filter((item) => item.shortcut).map((item) => item.shortcut), ['⌘X', '⌘C', '⌘V', '⌘A']);
  });

  it('keeps the placeholder disabled and out of the handlers', () => {
    const { actions } = createActions();
    const { handlers, items } = buildContextMenuModel({ editFlags: {}, isEditable: true, misspelledWord: 'qwzx' }, actions);
    assert.equal(items[0].id, 'no-suggestions');
    assert.equal(items[0].enabled, false);
    assert.equal(handlers.has('no-suggestions'), false);
    assert.equal(handlers.has('cut'), false);
    assert.deepEqual(toNativeTemplate({ handlers, items }).map((item) => item.type || item.label).slice(0, 2), ['Нет вариантов', 'Добавить в словарь']);
  });
});

describe('menu placement', () => {
  const size = { height: 100, width: 200 };
  const content = { height: 600, width: 900 };

  it('opens at the click point', () => {
    assert.deepEqual(placeMenu({ x: 50, y: 60 }, size, content), { x: 50, y: 60 });
  });

  it('flips to the other side of the click near the right and bottom edges', () => {
    assert.deepEqual(placeMenu({ x: 880, y: 590 }, size, content), { x: 680, y: 490 });
  });

  it('never leaves the content area, also when the menu is larger than it', () => {
    assert.deepEqual(placeMenu({ x: 0, y: 0 }, size, content), { x: 4, y: 4 });
    assert.deepEqual(placeMenu({ x: 100, y: 100 }, { height: 700, width: 1000 }, content), { x: 4, y: 4 });
  });
});

class FakeContents extends EventEmitter {
  constructor(label) {
    super();
    this.label = label;
    this.calls = [];
    this.handlers = new Map();
    this.sent = [];
    this.destroyed = false;
    this.url = '';
    this.ipc = { handle: (channel, handler) => this.handlers.set(channel, handler) };
  }

  close() { this.destroyed = true; this.calls.push('close'); }
  focus() { this.calls.push('focus'); }
  getURL() { return this.url; }
  isDestroyed() { return this.destroyed; }
  loadFile(file, options) { this.loaded = { file, options }; return Promise.resolve(); }
  send(channel, payload) { this.sent.push({ channel, payload }); }
  setWindowOpenHandler() {}
}

describe('context menu view', () => {
  const PAGE = '/fake/context-menu.html';
  const OPEN = 'context-menu:open';

  function createHarness({ createView, platform = 'win32' } = {}) {
    const events = [];
    const timers = [];
    const views = [];
    const popups = [];
    const writes = [];
    const mainContents = new EventEmitter();
    Object.assign(mainContents, {
      copy: () => events.push('copy'),
      cut: () => events.push('cut'),
      focus: () => events.push('page-focus'),
      isDestroyed: () => false,
      paste: () => events.push('paste'),
      replaceMisspelling: (word) => events.push(`replace:${word}`),
      selectAll: () => events.push('selectAll'),
      session: { addWordToSpellCheckerDictionary: (word) => events.push(`dict:${word}`) }
    });
    const window = Object.assign(new EventEmitter(), {
      contentView: {
        addChildView: (view) => events.push(view === views.at(-1)?.self ? 'view-added' : 'other-added'),
        removeChildView: () => events.push('view-removed')
      },
      getContentSize: () => [900, 600],
      isDestroyed: () => false,
      webContents: mainContents
    });
    class FakeView {
      constructor(options) {
        if (createView) createView();
        this.options = options;
        this.bounds = null;
        this.visible = null;
        this.webContents = new FakeContents('menu');
        this.self = this;
        views.push(this);
      }

      setBackgroundColor(color) { this.color = color; }
      setBounds(bounds) { this.bounds = bounds; }
      setVisible(visible) { this.visible = visible; events.push(`visible:${visible}`); }
    }
    const fakeTimers = {
      clearTimeout: (id) => { const found = timers.find((timer) => timer.id === id); if (found) found.cancelled = true; },
      setTimeout: (callback, delay) => {
        const timer = { callback, cancelled: false, delay, id: timers.length + 1 };
        timers.push(timer);
        return timer.id;
      }
    };
    const controller = installContextMenu(window, {
      Menu: { buildFromTemplate: (template) => ({ popup: (options) => popups.push({ options, template }) }) },
      WebContentsView: FakeView,
      clipboard: { writeText: (text) => writes.push(text) },
      idleMs: 120_000,
      log: { warn() {} },
      pagePath: PAGE,
      platform,
      timers: fakeTimers
    });
    const flushTimers = (delay) => {
      for (const timer of timers.filter((candidate) => !candidate.cancelled && (delay === undefined || candidate.delay === delay))) {
        timer.cancelled = true;
        timer.callback();
      }
    };
    const frame = { parent: null, url: pathToFileURL(PAGE).href };
    const call = (channel, payload, view = views.at(-1)) => view.webContents.handlers.get(channel)(
      { sender: view.webContents, senderFrame: frame },
      payload
    );
    const rightClick = async (params = FIELD_PARAMS) => {
      mainContents.emit('context-menu', {}, params);
      await new Promise((resolve) => setImmediate(resolve));
      const view = views.at(-1);
      if (view && !view.webContents.loadedFinished) {
        view.webContents.loadedFinished = true;
        view.webContents.emit('did-finish-load');
        await new Promise((resolve) => setImmediate(resolve));
      }
      return views.at(-1);
    };
    const lastOpen = (view = views.at(-1)) => view.webContents.sent.filter(({ channel }) => channel === OPEN).at(-1)?.payload;
    return { call, controller, events, flushTimers, mainContents, popups, rightClick, lastOpen, timers, views, window, writes };
  }

  const FIELD_PARAMS = {
    dictionarySuggestions: ['привет'],
    editFlags: { canCopy: true, canCut: true, canPaste: true, canSelectAll: true },
    isEditable: true,
    misspelledWord: 'превет',
    x: 100,
    y: 80
  };

  it('keeps the native menu away and shows the menu page in a hidden, locked-down transparent view', async () => {
    const harness = createHarness();
    const view = await harness.rightClick();

    assert.equal(harness.popups.length, 0);
    assert.equal(view.color, '#00000000');
    assert.deepEqual(
      { ...view.options.webPreferences, preload: undefined },
      { contextIsolation: true, nodeIntegration: false, preload: undefined, sandbox: true, spellcheck: false }
    );
    assert.match(view.options.webPreferences.preload, /context-menu-preload\.js$/);
    assert.equal(view.webContents.loaded.file, PAGE);
    assert.match(view.webContents.loaded.options.query.theme, /^graphite-/);
    assert.equal(view.visible, false, 'hidden until the page has laid the menu out');

    const open = harness.lastOpen();
    assert.equal(open.serial, 1);
    assert.equal(open.focusFirst, false);
    assert.deepEqual(open.inset, MENU_VIEW_INSET);
    assert.deepEqual(open.items.map((item) => item.id || item.type), [
      'suggestion-0', 'add-to-dictionary', 'separator', 'cut', 'copy', 'paste', 'separator', 'select-all'
    ]);
    assert.equal(JSON.stringify(open).includes('handlers'), false);
  });

  it('places the view around the reported menu size, above the other views', async () => {
    const harness = createHarness();
    const view = await harness.rightClick();
    harness.events.length = 0;

    assert.equal(harness.call('context-menu:size', { height: 200, serial: 1, width: 248 }), true);
    assert.deepEqual(view.bounds, {
      height: 200 + MENU_VIEW_INSET.top + MENU_VIEW_INSET.bottom,
      width: 248 + MENU_VIEW_INSET.left + MENU_VIEW_INSET.right,
      x: 100 - MENU_VIEW_INSET.left,
      y: 80 - MENU_VIEW_INSET.top
    });
    assert.deepEqual(harness.events, ['view-added', 'visible:true']);
    assert.deepEqual(view.webContents.calls, ['focus']);
    assert.equal(harness.controller.isOpen(), true);
  });

  it('asks the page to focus the first item for a menu opened from the keyboard', async () => {
    const harness = createHarness();
    await harness.rightClick({ ...FIELD_PARAMS, menuSourceType: 'keyboard' });
    assert.equal(harness.lastOpen().focusFirst, true);
  });

  it('ignores sizes that are not plain positive numbers or belong to another menu', async () => {
    const harness = createHarness();
    const view = await harness.rightClick();
    for (const bad of [{ height: -1, serial: 1, width: 10 }, { height: 10, serial: 1, width: Infinity },
      { height: 10, serial: 1, width: 'x' }, { height: 10, serial: 7, width: 10 }, null]) {
      assert.equal(harness.call('context-menu:size', bad), false);
    }
    assert.equal(view.visible, false);
  });

  it('runs the chosen action only after focus went back to the page', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.events.length = 0;

    assert.equal(harness.call('context-menu:choose', { id: 'paste', serial: 1 }), true);
    assert.deepEqual(harness.events, ['page-focus'], 'focus first, the action is not run synchronously');
    harness.flushTimers(0);
    assert.deepEqual(harness.events, ['page-focus', 'paste']);
    assert.equal(harness.controller.isOpen(), false);
  });

  it('rejects ids that do not belong to the open menu, disabled items and stale answers', async () => {
    const harness = createHarness();
    await harness.rightClick({ ...FIELD_PARAMS, editFlags: { canPaste: true } });
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.events.length = 0;

    assert.equal(harness.call('context-menu:choose', { id: 'cut', serial: 1 }), false, 'disabled');
    assert.equal(harness.call('context-menu:choose', { id: 'copy-link', serial: 1 }), false, 'not in this menu');
    assert.equal(harness.call('context-menu:choose', { id: 'paste', serial: 2 }), false, 'another menu');
    assert.equal(harness.call('context-menu:choose', { id: { toString: () => 'paste' }, serial: 1 }), false);
    assert.equal(harness.call('context-menu:choose', null), false);
    harness.flushTimers();
    assert.deepEqual(harness.events, []);
    assert.equal(harness.controller.isOpen(), true);
  });

  it('only trusts the menu page itself', async () => {
    const harness = createHarness();
    const view = await harness.rightClick();
    const handler = view.webContents.handlers.get('context-menu:choose');
    const stranger = new EventEmitter();
    const frame = { parent: null, url: pathToFileURL(PAGE).href };

    assert.equal(handler({ sender: stranger, senderFrame: frame }, { id: 'paste', serial: 1 }), false);
    assert.equal(handler({ sender: view.webContents, senderFrame: { parent: {}, url: frame.url } }, { id: 'paste', serial: 1 }), false);
    assert.equal(handler({ sender: view.webContents, senderFrame: { parent: null, url: 'https://evil.example/' } }, { id: 'paste', serial: 1 }), false);
    assert.equal(harness.controller.isOpen(), true);
  });

  it('closes on Escape from the page, giving focus back to the page', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.events.length = 0;

    assert.equal(harness.call('context-menu:close', { serial: 1 }), true);
    assert.deepEqual(harness.events, ['page-focus']);
    assert.equal(harness.controller.isOpen(), false);
    assert.equal(harness.call('context-menu:close', { serial: 1 }), false);
  });

  it('empties the page first and hides the view only after it has repainted', async () => {
    const harness = createHarness();
    const view = await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.call('context-menu:close', { serial: 1 });

    assert.deepEqual(harness.lastOpen().items, []);
    assert.equal(view.visible, true);
    assert.equal(harness.call('context-menu:size', { height: 0, serial: 2, width: 0 }), true);
    assert.equal(view.visible, false);
  });

  it('hides after a short delay even when the page never confirms', async () => {
    const harness = createHarness();
    const view = await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.call('context-menu:close', { serial: 1 });
    harness.flushTimers(120);
    assert.equal(view.visible, false);
  });

  it('closes when the window blurs, resizes, moves, hides or leaves fullscreen', async () => {
    for (const event of ['blur', 'resize', 'move', 'hide', 'minimize', 'enter-full-screen', 'leave-full-screen']) {
      const harness = createHarness();
      await harness.rightClick();
      harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
      assert.equal(harness.controller.isOpen(), true, event);
      harness.window.emit(event);
      assert.equal(harness.controller.isOpen(), false, event);
      assert.equal(harness.window.listenerCount(event), 0, `${event} listener removed`);
    }
  });

  it('does not steal focus back when the window itself lost it', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.events.length = 0;
    harness.window.emit('blur');
    assert.deepEqual(harness.events, []);
  });

  it('closes when the page navigates', async () => {
    for (const [event, args] of [['did-start-navigation', [{ isMainFrame: true }]], ['did-navigate-in-page', []]]) {
      const harness = createHarness();
      await harness.rightClick();
      harness.mainContents.emit(event, ...args);
      assert.equal(harness.controller.isOpen(), false, event);
    }
    const harness = createHarness();
    await harness.rightClick();
    harness.mainContents.emit('did-start-navigation', { isMainFrame: false });
    assert.equal(harness.controller.isOpen(), true, 'a subframe does not close it');
  });

  it('reopens at the new place on a second right click, with one view', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    await harness.rightClick({ ...FIELD_PARAMS, x: 300, y: 250 });

    assert.equal(harness.views.length, 1);
    assert.equal(harness.lastOpen().serial, 2);
    assert.equal(harness.call('context-menu:choose', { id: 'paste', serial: 1 }), false, 'the first menu is gone');
    harness.call('context-menu:size', { height: 200, serial: 2, width: 248 });
    assert.equal(harness.views[0].bounds.x, 300 - MENU_VIEW_INSET.left);
    assert.equal(harness.window.listenerCount('blur'), 1);
  });

  it('keeps the view for reuse and destroys it after the idle time', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.call('context-menu:close', { serial: 1 });
    const idle = harness.timers.find((timer) => !timer.cancelled && timer.delay === 120_000);
    assert.ok(idle, 'an idle timer is armed');

    await harness.rightClick();
    assert.equal(harness.views.length, 1, 'reused');
    assert.equal(idle.cancelled, true, 'opening cancels the idle timer');
    harness.call('context-menu:close', { serial: 3 });

    harness.flushTimers(120_000);
    assert.equal(harness.views[0].webContents.destroyed, true);
    assert.ok(harness.events.includes('view-removed'));

    await harness.rightClick();
    assert.equal(harness.views.length, 2, 'rebuilt on demand');
  });

  it('never destroys the view while a menu is open', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.flushTimers(120_000);
    assert.equal(harness.views[0].webContents.destroyed, false);
  });

  it('falls back to the native menu with the same items when the page fails to load', async () => {
    const harness = createHarness();
    harness.mainContents.emit('context-menu', {}, FIELD_PARAMS);
    await new Promise((resolve) => setImmediate(resolve));
    harness.views[0].webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'file:///x', true);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(harness.popups.length, 1);
    assert.equal(harness.popups[0].options.window, harness.window);
    assert.deepEqual(labels(harness.popups[0].template), [
      'привет', 'Добавить в словарь', '---', 'Вырезать', 'Копировать', 'Вставить', '---', 'Выделить всё'
    ]);
    harness.popups[0].template[3].click();
    assert.deepEqual(harness.events.filter((event) => event === 'cut'), ['cut']);
    assert.equal(harness.controller.isOpen(), false);

    await harness.rightClick();
    assert.equal(harness.views.length, 2, 'a broken view is not reused');
  });

  it('falls back when the page never reports a size', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.flushTimers(5_500);
    assert.equal(harness.popups.length, 1);
    assert.equal(harness.controller.isOpen(), false);
  });

  it('falls back when the view cannot be created', async () => {
    const harness = createHarness({ createView: () => { throw new Error('no views'); } });
    harness.mainContents.emit('context-menu', {}, FIELD_PARAMS);
    assert.equal(harness.popups.length, 1);
  });

  it('falls back when the renderer of an open menu crashes and rebuilds the view next time', async () => {
    const harness = createHarness();
    await harness.rightClick();
    harness.call('context-menu:size', { height: 200, serial: 1, width: 248 });
    harness.views[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(harness.controller.isOpen(), false);
    await harness.rightClick();
    assert.equal(harness.views.length, 2);
    assert.equal(harness.popups.length, 0);
  });

  it('does nothing for a click without menu items', async () => {
    const harness = createHarness();
    harness.mainContents.emit('context-menu', {}, { selectionText: '' });
    assert.equal(harness.views.length, 0);
    assert.equal(harness.popups.length, 0);
  });

  it('writes link text through the clipboard', async () => {
    const harness = createHarness();
    await harness.rightClick({ linkURL: 'https://example.com/a', x: 5, y: 5 });
    harness.call('context-menu:size', { height: 60, serial: 1, width: 248 });
    harness.call('context-menu:choose', { id: 'copy-link', serial: 1 });
    harness.flushTimers(0);
    assert.deepEqual(harness.writes, ['https://example.com/a']);
  });
});

describe('context menu installation without the view', () => {
  it('pops the native menu over the window only when it has items', () => {
    const webContents = new EventEmitter();
    webContents.copy = () => {};
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents });
    const popups = [];
    const Menu = {
      buildFromTemplate: (template) => ({ popup: (options) => popups.push({ options, template }) })
    };
    installContextMenu(window, {
      Menu,
      WebContentsView: class { constructor() { throw new Error('no view'); } },
      clipboard: { writeText() {} },
      log: { warn() {} }
    });

    window.webContents.emit('context-menu', {}, { selectionText: '' });
    assert.equal(popups.length, 0);

    window.webContents.emit('context-menu', {}, { selectionText: 'hi' });
    assert.equal(popups.length, 1);
    assert.equal(popups[0].options.window, window);
    assert.deepEqual(labels(popups[0].template), ['Копировать']);
  });
});

describe('context menu page', () => {
  const uiDir = path.join(__dirname, '..', 'electron', 'ui');
  const read = (name) => fs.readFileSync(path.join(uiDir, name), 'utf8');

  it('has a strict CSP and no inline script or style', () => {
    const html = read('context-menu.html');
    const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] || '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /style-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-/);
    assert.doesNotMatch(html, /\sstyle=|\son\w+=|<script>/i);
    assert.match(html, /role="menu"/);
  });

  it('draws an icon for every id the model can send', () => {
    const { actions } = createActions();
    const everything = buildContextMenuModel({
      editFlags: { canCopy: true, canCut: true, canPaste: true, canSelectAll: true },
      hasImageContents: true,
      isEditable: true,
      linkURL: 'https://example.com',
      mediaType: 'image',
      misspelledWord: 'x'
    }, actions).items;
    const noSuggestions = buildContextMenuModel({ isEditable: true, misspelledWord: 'x' }, actions).items;
    const source = read('context-menu.js');
    for (const icon of new Set([...everything, ...noSuggestions].map((item) => item.icon).filter(Boolean))) {
      assert.match(source, new RegExp(`['"]?${icon}['"]?: \\[`), `icon ${icon}`);
    }
  });

  it('exposes only the bridge the page types declare', () => {
    const preload = read('context-menu-preload.js');
    for (const name of ['choose', 'close', 'onOpen', 'reportSize']) assert.match(preload, new RegExp(`\\b${name}\\b`));
    assert.match(preload, /exposeInMainWorld\('voiceRoomContextMenu'/);
  });
});

describe('spellchecker languages', () => {
  it('adds Russian and English to the OS locale when available', () => {
    assert.deepEqual(resolveSpellCheckerLanguages(['de'], ['de', 'en-US', 'ru']), ['de', 'ru', 'en-US']);
    assert.deepEqual(resolveSpellCheckerLanguages(['ru'], ['ru', 'en-US']), ['ru', 'en-US']);
    assert.deepEqual(resolveSpellCheckerLanguages([], ['en-US']), ['en-US']);
    assert.deepEqual(resolveSpellCheckerLanguages(['xx'], []), []);
  });

  function createSession(current, available) {
    const session = {
      availableSpellCheckerLanguages: available,
      getSpellCheckerLanguages: () => current,
      set: [],
      setSpellCheckerLanguages: (languages) => session.set.push(languages)
    };
    return session;
  }

  it('updates the session only when the list changes and never on macOS', () => {
    const changed = createSession(['ru'], ['ru', 'en-US']);
    configureSpellChecker(changed, { platform: 'win32' });
    assert.deepEqual(changed.set, [['ru', 'en-US']]);

    const unchanged = createSession(['ru', 'en-US'], ['ru', 'en-US']);
    configureSpellChecker(unchanged, { platform: 'win32' });
    assert.deepEqual(unchanged.set, []);

    const mac = createSession(['ru'], ['ru', 'en-US']);
    configureSpellChecker(mac, { platform: 'darwin' });
    assert.deepEqual(mac.set, []);
  });
});
