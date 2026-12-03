'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mixedBenchPlayout', {
  send: (sequence, pcm) => ipcRenderer.invoke('bench:mixed-playout', sequence, pcm)
});
