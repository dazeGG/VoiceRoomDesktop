'use strict';

const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const dir = path.join(__dirname, '../ui/private-media');
const page = pathToFileURL(path.join(dir, 'index.html')).href;
const files = [
  'index.html', 'view.css', 'endpoint.js', 'entry.js', 'livekit-client.umd.js',
  'livekit-client.e2ee.worker.js', 'desktop-audio-source.worklet.js', 'playout.js', 'cues.js',
  'profiles.js', 'safe-capture.js', '../kit/voiceroom-kit.css',
  '../kit/fonts/onest-cyrillic.woff2', '../kit/fonts/onest-cyrillic-ext.woff2',
  '../kit/fonts/onest-latin.woff2', '../kit/fonts/onest-latin-ext.woff2'
];
const cueSounds = ['standard', 'newyear'].flatMap(set => ['peer-join', 'peer-leave', 'mic-mute', 'mic-unmute',
  'output-mute', 'output-unmute', 'stream-start', 'stream-stop', 'stream-viewer-join', 'stream-viewer-leave']
  .map(cue => `sounds/${set}/${cue}.ogg`));
files.push(...cueSounds);
const assets = new Set(files.map(file => pathToFileURL(path.join(dir, file)).href));

function privateMediaAssetsAvailable() {
  return [...files, 'preload.js', 'LIVEKIT-LICENSE'].every(file => existsSync(path.join(dir, file)));
}


function confirmPrivateMediaWindowClosed(window, contents) {
  const destroyed = () => window.isDestroyed() && contents.isDestroyed();
  if (destroyed()) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => finish(destroyed()), 1000);
    function finish(confirmed) {
      clearTimeout(timer);
      window.off('closed', check);
      contents.off('destroyed', check);
      resolve(confirmed);
    }
    function check() {
      if (destroyed()) finish(true);
    }
    window.on('closed', check);
    contents.on('destroyed', check);
    try { if (!window.isDestroyed()) window.destroy(); }
    catch { /* The deadline still requires both destruction receipts. */ }
    check();
  });
}

function createPrivateMediaHost({ electron, parent, pickDisplay, onLost, pushPlayout }) {
  if (!privateMediaAssetsAvailable() || !parent || parent.isDestroyed()) throw Error('private-media-unavailable');
  const isolated = electron.session.fromPartition('vr-private-media-' + randomUUID(), { cache: false });
  const window = new electron.BrowserWindow({ parent, show: false, width: 720, height: 440, autoHideMenuBar: true,
    webPreferences: { session: isolated, preload: path.join(dir,'preload.js'), sandbox: true,
      contextIsolation: true, autoplayPolicy: 'no-user-gesture-required', nodeIntegration: false, devTools: false, webviewTag: false } });
  const contents = window.webContents;
  const { ipcMain } = electron;
  const waiting = new Map();
  const sources = new Set();
  let active = true;
  let sfus = new Set();
  let closed;
  let counter = 0;
  let capture = false;
  let safeAudioSession;
  let frames = 0, pending = 0;
  const playoutChannel = 'private-media:playout:' + contents.id;

  const live = () => active && !contents.isDestroyed() && contents.getURL() === page;
  const caller = event => live() && event.sender === contents && event.senderFrame === contents.mainFrame;
  const lost = () => { if (active) onLost(); };
  function reply(event, id, ok, result) {
    if (caller(event)) waiting.get(id)?.(ok === true, result);
  }
  function reportLoss(event) { if (caller(event)) lost(); }

  function request(command, value, signal) {
    if (!live() || signal?.aborted) return Promise.reject(Error('private-media-closed'));
    return new Promise((resolve, reject) => {
      const id = ++counter;
      const rejectRequest = () => finish(false);
      const timeout = setTimeout(rejectRequest, command === 'enable' ? 45_000 : 8000);
      function finish(ok, receipt) {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', rejectRequest);
        waiting.delete(id);
        if (ok) resolve(receipt);
        else reject(Error(['private-media-room','private-media-cryptor','private-media-encryption','private-media-transform','private-media-admission',
          'private-media-source','private-media-playout','cancelled','unsupported-profile'].includes(receipt) ? receipt : 'private-media-closed'));
      }
      waiting.set(id, finish);
      signal?.addEventListener('abort', rejectRequest, { once: true });
      try { contents.mainFrame.send('private-media:request', id, command, value); }
      catch { rejectRequest(); }
    });
  }

  ipcMain.on('private-media:reply', reply);
  ipcMain.on('private-media:lost', reportLoss);
  ipcMain.handle(playoutChannel, async (event, sequence, pcm) => {
    if (!caller(event) || !pushPlayout || pending >= 4 || !(pcm instanceof Int16Array) ||
        pcm.length !== 1920 || !Number.isSafeInteger(sequence) || sequence !== frames + 1 ||
        (frames === 0 && pcm.some(sample => sample !== 0))) return false;
    frames = sequence;
    pending++;
    try { return await pushPlayout(sequence, pcm) === true && live(); }
    finally { pending--; pcm.fill(0); }
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', event => { event.preventDefault(); lost(); });
  contents.on('render-process-gone', lost);
  window.on('closed', lost);

  const camera = (target, permission, type) => capture && live() && target === contents &&
    permission === 'media' && type === 'video' && sources.has('camera');
  isolated.setPermissionCheckHandler((target, permission, _origin, details) =>
    camera(target, permission, details.mediaType) || (capture && live() && target === contents &&
      permission === 'display-capture' && sources.has('screen_share')));
  isolated.setPermissionRequestHandler((target, perm, callback, details) => callback(
    details.isMainFrame && (camera(target, perm,
      details.mediaTypes?.length === 1 ? details.mediaTypes[0] : '') ||
      (capture && live() && target === contents && perm === 'display-capture' && sources.has('screen_share')))
  ));
  isolated.setDisplayMediaRequestHandler(async (details, callback) => {
    let selection;
    if (capture && live() && details.frame === contents.mainFrame && details.videoRequested &&
        !details.audioRequested && sources.has('screen_share')) {
      try { selection = await pickDisplay(window, { audio: sources.has('screen_share_audio') }); }
      catch { selection = undefined; }
    }
    const current = capture && live() && details.frame === contents.mainFrame;
    if (current && selection?.unsupported) {
      selection = undefined;
      // The product's canonical encrypted route owns unsupported capture modes.
      lost();
    }
    if (current && selection && sources.has('screen_share_audio')) {
      try {
        if (selection.audio === true) {
          const { startSafeSystemAudioCapture } = require('./audio');
          safeAudioSession = startSafeSystemAudioCapture(contents).sessionId;
        }
        contents.mainFrame.send('private-media:safe-audio', safeAudioSession ?? null);
      } catch {
        selection = undefined;
      }
    }
    try { callback(current && selection ? {video: selection.video} : {}); }
    catch { /* Frame closed while picker was open. */ }
  });
  isolated.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({ cancel: !active || (!assets.has(url.href) && !sfus.has(url.origin)) });
  });

  return {
    async open(grant, signal) {
      for (const source of grant.sources) sources.add(source);
      if (!pushPlayout) throw Error('private-media-audio-unavailable');
      const origin = new URL(grant.url);
      sfus = new Set([origin.origin, 'https://' + origin.host]);
      await window.loadURL(page);
      return request('open', { ...grant, playoutChannel }, signal);
    },
    install({ key, index, identity, signal }) {
      return request('install', { key, index, identity }, signal);
    },
    setRemote(mapping) {
      return request('set-remote', mapping).then(() => {
        if (mapping?.sources.includes('camera') && live() && !window.isVisible()) window.showInactive();
      });
    },
    setOutput(settings) {
      return request('output', settings).then(() => {
        if (settings.screen && live() && !window.isVisible()) window.showInactive();
      });
    },
    enable(next, signal) {
      capture = true;
      if (next.sources.length && live() && !window.isVisible()) window.show();
      return request('enable', next, signal);
    },
    playCue(cue) { return request('cue', cue); },
    close() {
      if (active) {
        active = false;
        capture = false;
        ipcMain.off('private-media:reply', reply);
        ipcMain.off('private-media:lost', reportLoss);
        ipcMain.removeHandler(playoutChannel);
        for (const finish of waiting.values()) finish(false);
      }
      if (window.isDestroyed() && contents.isDestroyed() && !safeAudioSession) return Promise.resolve(true);
      if (closed) return closed;
      const windowStopped = confirmPrivateMediaWindowClosed(window, contents);
      const stopAudio = async () => {
        if (!safeAudioSession) return true;
        const { stopSafeSystemAudioCaptureConfirmed } = require('./audio');
        const confirmed = await stopSafeSystemAudioCaptureConfirmed(safeAudioSession);
        if (confirmed) safeAudioSession = undefined;
        return confirmed;
      };
      closed = Promise.all([windowStopped, stopAudio()]).then(result => result.every(Boolean), () => false)
        .finally(() => { closed = undefined; });
      return closed;
    }

  };
}
module.exports = { confirmPrivateMediaWindowClosed, createPrivateMediaHost, privateMediaAssetsAvailable };
