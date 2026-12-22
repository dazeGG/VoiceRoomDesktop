// @ts-check
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Every answer carries the serial of the menu it is about, so a late answer for
// a menu that was replaced is dropped in the main process.
let serial = 0;

contextBridge.exposeInMainWorld('voiceRoomContextMenu', {
  choose: (/** @type {string} */ id) => ipcRenderer.invoke('context-menu:choose', { id, serial }),
  close: () => ipcRenderer.invoke('context-menu:close', { serial }),
  onOpen: (/** @type {(menu: any) => void} */ handler) => {
    if (typeof handler !== 'function') return () => {};
    const listener = (/** @type {unknown} */ _event, /** @type {any} */ menu) => {
      serial = Number(menu?.serial) || 0;
      handler(menu);
    };
    ipcRenderer.on('context-menu:open', listener);
    return () => ipcRenderer.removeListener('context-menu:open', listener);
  },
  reportSize: (/** @type {{ height: number, width: number }} */ size) => ipcRenderer.invoke('context-menu:size', {
    height: size?.height,
    serial,
    width: size?.width
  })
});
