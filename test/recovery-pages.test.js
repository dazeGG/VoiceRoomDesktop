'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { afterEach, beforeEach, describe, it, mock } = require('node:test');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function fakeButton(id, label, i18n, extra = {}) {
  const listeners = {};
  const classes = new Set(extra.classes || []);
  return {
    id,
    dataset: { i18n, ...extra.dataset },
    disabled: false,
    textContent: label,
    classList: {
      replace(from, to) {
        if (classes.delete(from)) classes.add(to);
      },
      has: (name) => classes.has(name)
    },
    addEventListener: (type, handler) => { listeners[type] = handler; },
    click: () => listeners.click?.(),
    focus() {}
  };
}

// Runs renderer-recovery.js against a minimal page.
function loadRecoveryScript({ connection, reload, openLogs }) {
  const reloadButton = fakeButton('recoveryReload', 'Check now', 'checkNow', {
    classes: ['ui-button--primary'],
    dataset: connection ? { busyLabel: 'checkingNow', busyMark: 'scan' } : {}
  });
  const logsButton = fakeButton('recoveryLogs', 'Open logs', 'openLogs', { classes: ['ui-button--plain'] });
  const marks = [];
  const markNode = {
    querySelector: () => ({ getAttribute: () => (marks.at(-1) || 'lost') })
  };
  const elements = { recoveryReload: reloadButton, recoveryMark: markNode };
  if (!connection) elements.recoveryLogs = logsButton;

  const labels = { checkNow: 'Check now', checkingNow: 'Checking...', openLogs: 'Open logs' };
  const context = {
    document: { getElementById: (id) => elements[id] || null, activeElement: null },
    Date,
    setTimeout,
    window: {
      voiceRoomI18n: { t: (key) => labels[key] },
      voiceRoomMark: { set: (_node, kind) => marks.push(kind) },
      voiceRoomRecovery: { reload, openLogs }
    }
  };
  vm.runInNewContext(read('electron/ui/renderer-recovery.js'), context);
  return { reloadButton, logsButton, marks };
}

async function settle() {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
}

describe('connection and crash pages', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }));
  afterEach(() => mock.timers.reset());

  it('shows the check on the button and the mark, and holds it for at least 600 ms', async () => {
    const { reloadButton, marks } = loadRecoveryScript({ connection: true, reload: async () => ({ ok: true }) });

    reloadButton.click();
    assert.equal(reloadButton.disabled, true);
    assert.equal(reloadButton.textContent, 'Checking...');
    assert.equal(reloadButton.dataset.i18n, 'checkingNow');
    assert.equal(reloadButton.classList.has('ui-button--ghost'), true);
    assert.deepEqual(marks, ['scan']);

    await settle();
    mock.timers.tick(599);
    await settle();
    assert.equal(reloadButton.disabled, true, 'a very fast check does not flash');

    mock.timers.tick(1);
    await settle();
    assert.equal(reloadButton.disabled, false);
    assert.equal(reloadButton.textContent, 'Check now');
    assert.equal(reloadButton.dataset.i18n, 'checkNow');
    assert.equal(reloadButton.classList.has('ui-button--primary'), true);
    assert.deepEqual(marks, ['scan', 'lost']);
  });

  it('keeps the busy look while a slow check runs, then goes back', async () => {
    let finish;
    const { reloadButton, marks } = loadRecoveryScript({
      connection: true,
      reload: () => new Promise((resolve) => { finish = resolve; })
    });

    reloadButton.click();
    mock.timers.tick(5_000);
    await settle();
    assert.equal(reloadButton.disabled, true);

    finish({ ok: true });
    await settle();
    assert.equal(reloadButton.disabled, false);
    assert.deepEqual(marks, ['scan', 'lost']);
  });

  it('comes back when the check cannot be asked for, and ignores a second click meanwhile', async () => {
    let calls = 0;
    const { reloadButton } = loadRecoveryScript({
      connection: true,
      reload: async () => {
        calls += 1;
        throw new Error('ipc');
      }
    });

    reloadButton.click();
    reloadButton.click();
    await settle();
    mock.timers.tick(600);
    await settle();

    assert.equal(calls, 1);
    assert.equal(reloadButton.disabled, false);
  });

  it('leaves the crash page button as it is while it reloads, and opens the logs folder', async () => {
    let logsOpened = 0;
    const { reloadButton, logsButton, marks } = loadRecoveryScript({
      connection: false,
      reload: async () => ({ ok: true }),
      openLogs: async () => { logsOpened += 1; }
    });

    reloadButton.click();
    assert.equal(reloadButton.disabled, true);
    assert.equal(reloadButton.textContent, 'Check now');
    await settle();
    assert.equal(reloadButton.disabled, false);

    logsButton.click();
    await settle();
    assert.equal(logsOpened, 1);
    assert.deepEqual(marks, []);
  });
});

describe('shell page markup', () => {
  const pages = ['connection-lost', 'renderer-recovery', 'update-splash'];

  it('gives every page the theme, the cat mark and a strict policy', () => {
    for (const page of pages) {
      const html = read(`electron/ui/${page}.html`);
      assert.match(html, /<script src="\.\/theme\.js"><\/script>/, page);
      assert.match(html, /cat-mark\.css/, page);
      assert.match(html, /cat-mark\.js/, page);
      assert.match(html, /Content-Security-Policy[^>]*script-src 'self'/, page);
      assert.doesNotMatch(html, /\sstyle=|\sonclick=/, `${page} has no inline style or script`);
    }
  });

  it('marks the connection page as lost and the crash page as an error', () => {
    assert.match(read('electron/ui/connection-lost.html'), /data-cat-mark="lost"/);
    assert.match(read('electron/ui/renderer-recovery.html'), /data-cat-mark="error"/);
    assert.match(read('electron/ui/renderer-recovery.html'), /id="recoveryLogs"[^>]*data-i18n="openLogs"/);
  });

  it('opens the pages with the shared query of locale and theme', () => {
    assert.match(read('electron/window/bootstrap.js'), /renderer-recovery\.html'\), \{ query: localPageQuery\(\) \}/);
    assert.match(read('electron/window/bootstrap.js'), /connection-lost\.html'\), \{ query: localPageQuery\(\) \}/);
    assert.match(read('electron/policies/update-gate.js'), /query: localPageQuery\(\)/);
  });

  it('exposes retry to the update window', () => {
    assert.match(read('electron/ui/update-preload.js'), /retry: \(\) => ipcRenderer\.invoke\('update-gate:retry'\)/);
  });
});
