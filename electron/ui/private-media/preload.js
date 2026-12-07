'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('privateMedia', {
  bind(run) {
    ipcRenderer.on('private-media:request', (_event, id, command, payload) => {
      Promise.resolve().then(() => run(command, payload)).then(
        receipt => ipcRenderer.send('private-media:reply', id, true, receipt),
        error => {
          const message = error?.message;
          const safe = ['private-media-room','private-media-cryptor','private-media-encryption','private-media-transform','private-media-admission',
            'private-media-source','private-media-playout','cancelled','unsupported-profile'].includes(message) ? message : 'private-media-closed';
          ipcRenderer.send('private-media:reply', id, false, safe);
        }
      );
    });
  },
  safeAudio(onSession, onEvent, onData) {
    ipcRenderer.on('private-media:safe-audio', (_event, id) => onSession(id));
    ipcRenderer.on('desktop-audio:event', (_event, detail) => onEvent(detail));
    ipcRenderer.on('desktop-audio:data', (_event, detail) => onData(detail));
  },
  pushPlayout(channel, sequence, pcm) {
    if (!/^private-media:playout:[0-9]+$/.test(channel)) return Promise.resolve(false);
    return ipcRenderer.invoke(channel, sequence, pcm);
  },
  lost() { ipcRenderer.send('private-media:lost'); }
});
