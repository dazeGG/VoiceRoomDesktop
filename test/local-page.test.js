'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { APP_ICON_THEMES } = require('../electron/app-icon');
const { DEFAULT_THEME, getTheme, localPageQuery, setThemeSource } = require('../electron/local-page');

test.afterEach(() => setThemeSource(() => DEFAULT_THEME));

test('shell pages open with the locale and the last colour theme', () => {
  setThemeSource(() => 'graphite-ice');
  assert.deepEqual(localPageQuery({ sessionId: '7' }), { sessionId: '7', locale: 'ru', theme: 'graphite-ice' });
});

test('an unreadable theme falls back to the default', () => {
  setThemeSource(() => { throw new Error('disk'); });
  assert.equal(getTheme(), DEFAULT_THEME);
});

function openPage(search) {
  const classes = new Set();
  const document = { documentElement: { classList: {
    toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); }
  } } };
  const window = { location: { search } };
  const source = fs.readFileSync(path.join(__dirname, '../electron/ui/theme.js'), 'utf8');
  vm.runInNewContext(source, { document, window, URLSearchParams });
  return { classes, window };
}

test('the page takes every app theme from the query, ignores others and switches live', () => {
  for (const theme of Object.keys(APP_ICON_THEMES)) {
    assert.deepEqual([...openPage(`?theme=${theme}`).classes], [`theme--${theme}`]);
  }
  const { classes, window } = openPage('?theme=evil');
  assert.deepEqual([...classes], [`theme--${DEFAULT_THEME}`]);
  window.voiceRoomTheme.set('graphite-coral');
  assert.deepEqual([...classes], ['theme--graphite-coral']);
});
