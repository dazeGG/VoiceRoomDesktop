'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../../electron/preload.js'),
    sandbox: true, contextIsolation: true,
    additionalArguments: ['--voice-room-native-voice-origin=null', '--voice-room-defer-mic-warmup']
  } });
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
  ipcMain.on('desktop-native-voice:expose', event => { event.returnValue = event.senderFrame === win.webContents.mainFrame; });
  let received = 0;
  const four = Promise.withResolvers();
  ipcMain.handle('desktop-native-voice:owner-playout', async (event, { pcm, sequence }) => {
    assert.equal(event.senderFrame, win.webContents.mainFrame);
    assert.ok(pcm instanceof Int16Array);
    assert.equal(pcm.byteLength, 3840);
    assert.equal(pcm[0], -12345);
    assert.equal(pcm[1919], 12345);
    assert.equal(sequence, ++received);
    if (received === 4) four.resolve();
    await four.promise;
    return { ok: true };
  });
  await win.loadURL('data:text/html,<!doctype html>');
  const replies = await win.webContents.executeJavaScript(`(async () => {
    const pcm = new Int16Array(1920);
    pcm[0] = -12345;
    pcm[1919] = 12345;
    const ref = { callId:'call', leaseId:'5163cf8d-4c1b-4173-924f-45344ede2341', generation:'a'.repeat(32) };
    return Promise.all([1, 2, 3, 4, 5].map(sequence => window.voiceRoomDesktopNativeVoice.pushOwnerPlayout({ ...ref, sequence, pcm })));
  })()`);
  assert.equal(received, 4);
  assert.deepEqual(replies, [{ ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: false, code: 'too-many-requests' }]);
  win.destroy();
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
