'use strict';
// Pembaruan otomatis dari GitHub Release (hanya aplikasi hasil installer). Unduh di latar belakang, lalu tawarkan pasang;
// kalau dipilih "Nanti", pembaruan terpasang sendiri saat aplikasi ditutup lewat menu baki.
const { app, dialog, Notification } = require('electron');
const fs = require('fs');
const path = require('path');

const EVERY_MS = 4 * 3600 * 1000;

function createUpdater({ getWindow, onReady, beforeInstall, icon }) {
  // app-update.yml hanya ada di build yang dibuat dengan pengaturan publish (lihat workflow Build Windows)
  const enabled = app.isPackaged && fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
  let au = null;
  let ready = '';        // versi yang sudah terunduh
  let manual = false;    // pemeriksaan diminta lewat menu: hasilnya selalu dikabarkan
  let asking = false;

  const visibleWin = () => { const w = getWindow(); return w && !w.isDestroyed() && w.isVisible() ? w : null; };
  const box = (opts) => { const w = visibleWin(); return w ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts); };
  const info = (message, detail) => box({ type: 'info', title: 'Claudex', message, detail: detail || '' });

  async function ask() {
    if (!ready || asking) return;
    asking = true;
    try {
      const r = await box({
        type: 'info', title: 'Pembaruan Claudex', message: `Claudex ${ready} siap dipasang.`,
        detail: 'Aplikasi ditutup sebentar lalu terbuka lagi. Cek atau estafet yang sedang berjalan akan berhenti.',
        buttons: ['Pasang sekarang', 'Nanti'], defaultId: 0, cancelId: 1,
      });
      if (r.response === 0) { beforeInstall(); au.quitAndInstall(true, true); }   // senyap, lalu buka lagi
    } finally { asking = false; }
  }

  function announce() {
    if (visibleWin()) { ask(); return; }
    // Jendela tersembunyi di baki: jangan memunculkan dialog tiba-tiba
    if (Notification.isSupported()) {
      const n = new Notification({ title: 'Pembaruan Claudex', body: `Versi ${ready} siap dipasang. Ketuk untuk memasang.`, icon });
      n.on('click', ask);
      n.show();
    }
  }

  function check(byUser) {
    if (!enabled) { if (byUser) info('Pembaruan otomatis hanya ada di aplikasi hasil installer dari GitHub Release.'); return; }
    if (ready) { if (byUser) ask(); return; }
    manual = manual || !!byUser;
    au.checkForUpdates().catch(() => {});   // kegagalan ditangani event 'error'
  }

  function start() {
    if (!enabled) return;
    au = require('electron-updater').autoUpdater;
    au.autoDownload = true;
    au.autoInstallOnAppQuit = true;
    au.on('update-available', (i) => { if (manual) info(`Mengunduh Claudex ${i.version}...`, 'Anda akan diberi tahu setelah siap dipasang.'); manual = false; });
    au.on('update-not-available', () => { if (manual) info(`Claudex ${app.getVersion()} sudah versi terbaru.`); manual = false; });
    au.on('error', (e) => {
      console.error('update:', e && e.message);
      if (manual) info('Gagal memeriksa pembaruan.', String((e && e.message) || e).slice(0, 300));
      manual = false;
    });
    au.on('update-downloaded', (i) => { ready = i.version; onReady(); announce(); });
    setTimeout(() => check(false), 10000);
    setInterval(() => check(false), EVERY_MS);
  }

  return { start, check, readyVersion: () => ready };
}

module.exports = { createUpdater };
