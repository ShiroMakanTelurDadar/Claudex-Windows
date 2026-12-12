'use strict';
// Jembatan untuk halaman claude.ai: content.js memanggil browser.runtime.sendMessage -> window.__lwBridge.send -> proses utama.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__lwBridge', {
  send: (m) => ipcRenderer.invoke('lw:msg', m),
});
