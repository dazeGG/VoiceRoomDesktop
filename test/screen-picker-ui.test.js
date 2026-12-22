'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { describe, it } = require('node:test');
const vm = require('node:vm');
const { translate } = require('../electron/localization/catalog');

class FakeElement {
  constructor({ id = '', tagName = 'div', className = '' } = {}) {
    this.attributes = new Map();
    this.children = [];
    this.className = className;
    this.dataset = {};
    this.disabled = false;
    this.hidden = false;
    this.id = id;
    this.listeners = new Map();
    this.parent = null;
    this.tabIndex = 0;
    this.tagName = tagName.toUpperCase();
    this.textContent = '';
    this.focused = () => {};
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  append(...children) {
    for (const child of children) {
      child.remove();
      child.parent = this;
      this.children.push(child);
    }
  }

  prepend(child) {
    child.parent = this;
    this.children.unshift(child);
  }

  replaceChildren(...children) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...children);
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name);
  }

  focus() {
    this.focused(this);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector, found = []) {
    for (const child of this.children) {
      if (matches(child, selector)) found.push(child);
      child.querySelectorAll(selector, found);
    }
    return found;
  }
}

function matches(element, selector) {
  if (selector === 'button') return element.tagName === 'BUTTON';
  if (selector.startsWith('.')) return String(element.className || '').split(/\s+/).includes(selector.slice(1));
  const value = /^\[data-value="(.+)"\]$/.exec(selector);
  if (value) return element.dataset.value === value[1];
  return false;
}

function makeSegment(id, role, values, { itemRole = role === 'tablist' ? 'tab' : 'radio' } = {}) {
  const group = new FakeElement({ id });
  group.setAttribute('role', role);
  for (const value of values) {
    const item = new FakeElement({ tagName: 'button' });
    item.dataset.value = value;
    item.setAttribute('role', itemRole);
    group.append(item);
  }
  return group;
}

function pick(group, value) {
  return group.children.find((item) => item.dataset.value === value);
}

function createPickerHarness({
  appAudioSupported = true,
  defaultStreamAudioEnabled = true,
  locale = 'ru',
  refresh,
  select,
  sources
} = {}) {
  const tabs = makeSegment('screenSourceTabs', 'tablist', ['screen', 'window']);
  const [screensTab, windowsTab] = tabs.children;
  screensTab.id = 'screenSourceScreensTab';
  windowsTab.id = 'screenSourceWindowsTab';
  const elements = {
    closeButton: new FakeElement({ id: 'screenSourceClose', tagName: 'button' }),
    empty: new FakeElement({ id: 'screenSourceEmpty' }),
    emptyAction: new FakeElement({ id: 'screenSourceEmptyAction', tagName: 'button' }),
    emptyText: new FakeElement({ id: 'screenSourceEmptyText' }),
    emptyTitle: new FakeElement({ id: 'screenSourceEmptyTitle' }),
    modeGroup: makeSegment('screenModeGroup', 'radiogroup', ['games', 'text']),
    options: new FakeElement({ id: 'screenSourceOptions' }),
    qualityGroup: makeSegment('screenQualityGroup', 'radiogroup', ['balanced', 'high']),
    screensTab,
    soundGroup: makeSegment('screenSoundGroup', 'radiogroup', ['window', 'all', 'none']),
    startButton: new FakeElement({ id: 'screenSourceStart', tagName: 'button' }),
    tabpanel: new FakeElement({ id: 'screenSourceTabpanel' }),
    tabs,
    windowsTab
  };
  elements.empty.hidden = true;
  elements.startButton.disabled = true;
  elements.soundGroup.children[0].hidden = true;
  const byId = new Map(Object.values(elements).map((element) => [`#${element.id}`, element]));
  byId.set('#screenSourceScreensTab', screensTab);
  byId.set('#screenSourceWindowsTab', windowsTab);

  const documentListeners = new Map();
  const document = {
    addEventListener(type, listener) {
      documentListeners.set(type, [...(documentListeners.get(type) || []), listener]);
    },
    createElement: (tagName) => new FakeElement({ tagName }),
    querySelector: (selector) => byId.get(selector) || null
  };

  const calls = { cancel: 0, refresh: 0, select: [] };
  const window = {
    addEventListener() {},
    getComputedStyle: (element) => ({
      gridTemplateColumns: element.dataset.kind === 'screen' ? '1fr 1fr' : '1fr 1fr 1fr'
    }),
    voiceRoomI18n: { t: (key, values) => translate(locale, key, values), subscribe() {} },
    voiceRoomScreenPicker: {
      cancel: async () => { calls.cancel += 1; },
      getState: async () => ({
        appAudioSupported,
        defaultFpsId: '30',
        defaultQualityId: 'balanced',
        defaultStreamAudioEnabled,
        sources: sources || [{ id: 'screen:1:0', name: 'Display 1', thumbnail: '', type: 'screen' }]
      }),
      refresh: async () => {
        calls.refresh += 1;
        return refresh();
      },
      select: async (selection) => {
        calls.select.push(selection);
        return select ? select(selection) : undefined;
      }
    }
  };

  vm.runInNewContext(fs.readFileSync('electron/ui/screen-picker.js', 'utf8'), {
    console,
    document,
    window
  });

  // Delivers an event to the target, its ancestors and then the document.
  function fire(target, type, event = {}) {
    const result = { defaultPrevented: false, repeat: false, target, ...event };
    result.preventDefault = () => { result.defaultPrevented = true; };
    for (let node = target; node; node = node.parent) {
      for (const listener of node.listeners.get(type) || []) listener(result);
    }
    for (const listener of documentListeners.get(type) || []) listener(result);
    return result;
  }

  return {
    calls,
    elements,
    fire,
    click: (target) => fire(target, 'click'),
    key: (target, key, event = {}) => fire(target, 'keydown', { key, ...event })
  };
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

async function ready(options) {
  const harness = createPickerHarness(options);
  await flush();
  return harness;
}

const SCREEN = { id: 'screen:1:0', name: 'Display 1', thumbnail: '', type: 'screen' };
const GAME = { id: 'window:4242:0', name: 'Dota 2', thumbnail: '', type: 'window' };
const NOTES = { id: 'window:77:0', name: 'Notes', thumbnail: '', type: 'window' };

function selected(group) {
  return group.children.find((item) => item.getAttribute('aria-checked') === 'true' || item.getAttribute('aria-selected') === 'true')?.dataset.value;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

describe('screen picker stream profile UI', () => {
  it('hides quality in sharp mode and submits source quality at 5 fps', async () => {
    const { calls, click, elements } = await ready();

    click(pick(elements.modeGroup, 'text'));
    assert.equal(elements.qualityGroup.hidden, true);
    assert.equal(selected(elements.modeGroup), 'text');
    click(elements.startButton);

    assert.deepEqual(plain(calls.select.at(-1)), {
      appAudioOnly: false,
      fpsId: '5',
      qualityId: 'source',
      sourceId: 'screen:1:0',
      streamAudioEnabled: true
    });
  });

  it('keeps 720p/1080p for smooth mode and submits high-30', async () => {
    const { calls, click, elements } = await ready();

    assert.equal(elements.qualityGroup.hidden, false);
    assert.equal(selected(elements.qualityGroup), 'balanced');
    click(pick(elements.qualityGroup, 'high'));
    click(elements.startButton);

    assert.equal(selected(elements.qualityGroup), 'high');
    assert.deepEqual(plain(calls.select.at(-1)), {
      appAudioOnly: false,
      fpsId: '30',
      qualityId: 'high',
      sourceId: 'screen:1:0',
      streamAudioEnabled: true
    });
  });

  it('lays screens out in two columns and windows in three', async () => {
    const { click, elements } = await ready({ sources: [SCREEN, GAME] });
    assert.equal(elements.options.dataset.kind, 'screen');
    click(elements.windowsTab);
    assert.equal(elements.options.dataset.kind, 'window');
  });
});

describe('screen picker sound', () => {
  it('sends a real false when the user picks no sound (regression: the switch had no .checked)', async () => {
    const { calls, click, elements } = await ready();

    click(pick(elements.soundGroup, 'none'));
    click(elements.startButton);

    const sent = calls.select.at(-1);
    assert.equal(sent.streamAudioEnabled, false);
    assert.equal(sent.appAudioOnly, false);
  });

  it('always sends a boolean for sound', async () => {
    const { calls, click, elements } = await ready();
    click(elements.startButton);
    assert.equal(calls.select.at(-1).streamAudioEnabled, true);
  });

  it('offers all sound or none for screens and keeps screens on system sound', async () => {
    const { calls, click, elements } = await ready();

    assert.equal(pick(elements.soundGroup, 'window').hidden, true);
    assert.equal(selected(elements.soundGroup), 'all');
    click(elements.startButton);
    assert.equal(calls.select.at(-1).appAudioOnly, false);
  });

  it('defaults to window sound for a window and sends app-only sound', async () => {
    const { calls, click, elements } = await ready({ sources: [GAME] });

    assert.equal(pick(elements.soundGroup, 'window').hidden, false);
    assert.equal(selected(elements.soundGroup), 'window');
    click(elements.startButton);
    await flush();
    assert.equal(calls.select.at(-1).appAudioOnly, true);
    assert.equal(calls.select.at(-1).streamAudioEnabled, true);
    assert.equal(calls.select.at(-1).sourceId, 'window:4242:0');

    click(pick(elements.soundGroup, 'all'));
    click(elements.startButton);
    assert.equal(calls.select.at(-1).appAudioOnly, false);
    assert.equal(calls.select.at(-1).streamAudioEnabled, true);
  });

  it('has no window sound where the platform cannot capture one app', async () => {
    const { calls, click, elements } = await ready({ appAudioSupported: false, sources: [GAME] });

    assert.equal(pick(elements.soundGroup, 'window').hidden, true);
    assert.equal(selected(elements.soundGroup), 'all');
    click(elements.startButton);
    assert.equal(calls.select.at(-1).appAudioOnly, false);
  });

  it('starts muted on both tabs when the default says no sound', async () => {
    const { click, elements } = await ready({ defaultStreamAudioEnabled: false, sources: [SCREEN, GAME] });

    assert.equal(selected(elements.soundGroup), 'none');
    click(elements.windowsTab);
    assert.equal(selected(elements.soundGroup), 'none');
  });

  it('remembers the choice per tab and keeps "no sound" across tabs', async () => {
    const { calls, click, elements } = await ready({ sources: [SCREEN, GAME] });

    click(elements.windowsTab);
    assert.equal(selected(elements.soundGroup), 'window');
    click(pick(elements.soundGroup, 'all'));
    click(elements.screensTab);
    assert.equal(selected(elements.soundGroup), 'all');
    click(elements.windowsTab);
    assert.equal(selected(elements.soundGroup), 'all');

    click(pick(elements.soundGroup, 'none'));
    click(elements.screensTab);
    assert.equal(selected(elements.soundGroup), 'none');
    click(elements.startButton);
    assert.equal(calls.select.at(-1).streamAudioEnabled, false);

    click(pick(elements.soundGroup, 'all'));
    click(elements.windowsTab);
    assert.equal(selected(elements.soundGroup), 'all');
  });
});

describe('screen picker empty and closed sources', () => {
  it('shows the empty state on Windows with no windows and goes back to screens', async () => {
    const { click, elements } = await ready();

    assert.equal(elements.windowsTab.disabled, false);
    click(elements.windowsTab);

    assert.equal(elements.empty.hidden, false);
    assert.equal(elements.options.hidden, true);
    assert.equal(elements.emptyTitle.textContent, translate('ru', 'noWindowsTitle'));
    assert.equal(elements.emptyText.textContent, translate('ru', 'noWindowsText'));
    assert.equal(elements.emptyAction.textContent, translate('ru', 'showScreen'));
    assert.equal(elements.startButton.disabled, true);

    click(elements.emptyAction);
    assert.equal(selected(elements.tabs), 'screen');
    assert.equal(elements.empty.hidden, true);
    assert.equal(elements.options.hidden, false);
    assert.equal(elements.startButton.disabled, false);
  });

  for (const locale of ['en', 'fr']) {
    it(`localizes the empty and closed texts in ${locale}`, async () => {
      const { click, elements } = await ready({
        locale,
        select: () => ({ ok: false, reason: 'source-gone' }),
        sources: [SCREEN, GAME]
      });
      click(elements.windowsTab);
      click(elements.startButton);
      await flush();
      assert.equal(elements.emptyTitle.textContent, translate(locale, 'sourceClosedTitle'));
      assert.equal(elements.emptyAction.textContent, translate(locale, 'refreshList'));
    });
  }

  it('shows the closed-window state when start answers source-gone, then refreshes', async () => {
    let listed = [SCREEN, GAME, NOTES];
    const { calls, click, elements } = await ready({
      refresh: () => ({ sources: listed }),
      select: () => ({ ok: false, reason: 'source-gone' }),
      sources: [SCREEN, GAME, NOTES]
    });

    click(elements.windowsTab);
    click(elements.startButton);
    await flush();

    assert.equal(calls.cancel, 0);
    assert.equal(elements.empty.hidden, false);
    assert.equal(elements.empty.dataset.kind, 'gone');
    assert.equal(elements.emptyTitle.textContent, translate('ru', 'sourceClosedTitle'));
    assert.equal(elements.emptyText.textContent, translate('ru', 'sourceClosedText'));
    assert.equal(elements.emptyAction.textContent, translate('ru', 'refreshList'));
    assert.equal(elements.startButton.disabled, true);

    listed = [SCREEN, NOTES];
    click(elements.emptyAction);
    await flush();

    assert.equal(calls.refresh, 1);
    assert.equal(elements.empty.hidden, true);
    assert.equal(elements.options.children.length, 1);
    assert.equal(elements.options.children[0].dataset.sourceId, 'window:77:0');
    assert.equal(elements.options.children[0].getAttribute('aria-checked'), 'true');
    assert.equal(elements.startButton.disabled, false);
  });

  it('shows the empty state after a refresh left no windows', async () => {
    const { click, elements } = await ready({
      refresh: () => ({ sources: [SCREEN] }),
      select: () => ({ ok: false, reason: 'source-gone' }),
      sources: [SCREEN, GAME]
    });
    click(elements.windowsTab);
    click(elements.startButton);
    await flush();
    click(elements.emptyAction);
    await flush();

    assert.equal(elements.empty.dataset.kind, 'empty');
    assert.equal(elements.emptyTitle.textContent, translate('ru', 'noWindowsTitle'));
    assert.equal(elements.startButton.disabled, true);
  });

  it('keeps the picker usable when a refresh fails', async () => {
    const { click, elements } = await ready({
      refresh: () => { throw new Error('no capture'); },
      select: () => ({ ok: false, reason: 'source-gone' }),
      sources: [SCREEN, GAME]
    });
    click(elements.windowsTab);
    click(elements.startButton);
    await flush();
    click(elements.emptyAction);
    await flush();

    assert.equal(elements.emptyAction.disabled, false);
    assert.equal(elements.empty.dataset.kind, 'gone');
  });
});

describe('screen picker keyboard', () => {
  it('moves through the segments with arrows and a roving tabindex', async () => {
    const { elements, key } = await ready({ sources: [SCREEN, GAME] });
    const mode = elements.modeGroup;

    key(pick(mode, 'games'), 'ArrowRight');
    assert.equal(selected(mode), 'text');
    assert.equal(pick(mode, 'text').tabIndex, 0);
    assert.equal(pick(mode, 'games').tabIndex, -1);
    key(pick(mode, 'text'), 'ArrowRight');
    assert.equal(selected(mode), 'games', 'wraps around');
    key(pick(mode, 'games'), 'End');
    assert.equal(selected(mode), 'text');

    key(pick(elements.tabs, 'screen'), 'ArrowRight');
    assert.equal(selected(elements.tabs), 'window');
    assert.equal(elements.windowsTab.getAttribute('aria-selected'), 'true');
    assert.equal(elements.tabpanel.getAttribute('aria-labelledby'), 'screenSourceWindowsTab');
  });

  it('skips the hidden window-sound item when moving through the sound segment', async () => {
    const { elements, key } = await ready();
    key(pick(elements.soundGroup, 'all'), 'ArrowLeft');
    assert.equal(selected(elements.soundGroup), 'none');
  });

  it('moves through the source grid with arrows', async () => {
    const windows = [GAME, NOTES, { ...GAME, id: 'window:3:0' }, { ...GAME, id: 'window:4:0' }];
    const { click, elements, key } = await ready({ sources: [SCREEN, ...windows] });
    click(elements.windowsTab);
    const [first, second, , fourth] = elements.options.children;
    key(first, 'ArrowRight');
    assert.equal(second.getAttribute('aria-checked'), 'true');
    key(second, 'ArrowLeft');
    key(first, 'ArrowDown');
    assert.equal(fourth.getAttribute('aria-checked'), 'true', 'three columns for windows');
    assert.equal(fourth.tabIndex, 0);
    assert.equal(first.tabIndex, -1);
  });

  it('starts on Enter from a source card or the page, once', async () => {
    let finish;
    const { calls, elements, fire, key } = await ready({
      select: () => new Promise((resolve) => { finish = resolve; })
    });
    assert.equal(elements.startButton.disabled, false);
    const card = elements.options.children[0];

    const result = key(card, 'Enter');
    assert.equal(result.defaultPrevented, true);
    assert.equal(calls.select.length, 1);
    key(card, 'Enter');
    key(card, 'Enter', { repeat: true });
    assert.equal(calls.select.length, 1, 'no second start while one is pending');
    assert.equal(elements.startButton.disabled, true);
    finish({ ok: false, reason: 'other' });
    await flush();
    assert.equal(elements.startButton.disabled, false);

    fire({ listeners: new Map(), tagName: 'BODY' }, 'keydown', { key: 'Enter' });
    assert.equal(calls.select.length, 2);
  });

  it('leaves Enter on any other focused button to that button', async () => {
    const { calls, elements, key } = await ready({ sources: [SCREEN, GAME] });

    for (const button of [elements.windowsTab, pick(elements.modeGroup, 'text'), elements.closeButton, elements.startButton]) {
      const result = key(button, 'Enter');
      assert.equal(result.defaultPrevented, false);
    }
    assert.equal(calls.select.length, 0);
  });

  it('closes on Escape and on a click outside the dialog', async () => {
    const { calls, elements, fire, key } = await ready();
    key(elements.options.children[0], 'Escape');
    assert.equal(calls.cancel, 1);
    fire({ classList: { contains: (name) => name === 'screen-picker-shell' }, listeners: new Map() }, 'pointerdown');
    assert.equal(calls.cancel, 2);
  });

  it('keeps Start off once the main process accepted the pick', async () => {
    const { click, elements } = await ready({ select: () => ({ ok: true }) });
    click(elements.startButton);
    await flush();
    assert.equal(elements.startButton.disabled, true);
  });

  it('disables Start for good when the main process rejects the pick', async () => {
    const { click, elements } = await ready({ select: () => { throw new Error('boom'); } });
    const originalError = console.error;
    console.error = () => {};
    try {
      click(elements.startButton);
      await flush();
    } finally {
      console.error = originalError;
    }
    assert.equal(elements.startButton.disabled, true);
  });
});
