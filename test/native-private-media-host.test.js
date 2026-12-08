'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { confirmPrivateMediaWindowClosed } = require('../electron/native/voice-private-media-host');

function lifecycle() {
  const window = new EventEmitter(), contents = new EventEmitter();
  let windowDestroyed = false, renderDestroyed = false;
  window.isDestroyed = () => windowDestroyed;
  contents.isDestroyed = () => renderDestroyed;
  window.destroy = () => { windowDestroyed = true; window.emit('closed'); };
  const destroyContents = () => { renderDestroyed = true; contents.emit('destroyed'); };
  return { window, contents, destroyContents };
}

test('confirmed private window close waits for WebContents destruction after BrowserWindow.closed', async () => {
  const { window, contents, destroyContents } = lifecycle();
  let receipt;
  const pending = confirmPrivateMediaWindowClosed(window, contents).then(result => { receipt = result; });
  await Promise.resolve();
  assert.equal(window.isDestroyed(), true);
  assert.equal(contents.isDestroyed(), false);
  assert.equal(receipt, undefined);
  destroyContents();
  await pending;
  assert.equal(receipt, true);
  assert.equal(window.listenerCount('closed'), 0);
  assert.equal(contents.listenerCount('destroyed'), 0);
});

test('a destroyed WebContents also waits for its BrowserWindow receipt', async () => {
  const { window, contents, destroyContents } = lifecycle();
  const closeWindow = window.destroy;
  window.destroy = destroyContents;
  let receipt;
  const pending = confirmPrivateMediaWindowClosed(window, contents).then(result => { receipt = result; });
  await Promise.resolve();
  assert.equal(contents.isDestroyed(), true);
  assert.equal(window.isDestroyed(), false);
  assert.equal(receipt, undefined);
  closeWindow();
  await pending;
  assert.equal(receipt, true);
});

test('missing private WebContents closure fails closed until an actual later receipt', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const { window, contents, destroyContents } = lifecycle();
  const pending = confirmPrivateMediaWindowClosed(window, contents);
  t.mock.timers.tick(1000);
  assert.equal(await pending, false);
  assert.equal(window.listenerCount('closed'), 0);
  assert.equal(contents.listenerCount('destroyed'), 0);
  destroyContents();
  assert.equal(await confirmPrivateMediaWindowClosed(window, contents), true);
});
