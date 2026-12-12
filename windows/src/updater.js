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
  // Keadaan untuk bubble Pembaruan di menu Control (tanpa dialog): idle | checking | downloading | ready | none | error | off
  const st = { phase: enabled ? 'idle' : 'off', latest: '', percent: 0, err: '', checkedAt: 0 };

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
    au.on('checking-for-update', () => { if (st.phase !== 'ready') st.phase = 'checking'; });
    au.on('update-available', (i) => { st.phase = 'downloading'; st.latest = i.version; st.percent = 0; st.checkedAt = Date.now(); if (manual) info(`Mengunduh Claudex ${i.version}...`, 'Anda akan diberi tahu setelah siap dipasang.'); manual = false; });
    au.on('download-progress', (p) => { st.percent = Math.round((p && p.percent) || 0); });
    au.on('update-not-available', () => { st.phase = 'none'; st.latest = app.getVersion(); st.checkedAt = Date.now(); if (manual) info(`Claudex ${app.getVersion()} sudah versi terbaru.`); manual = false; });
    au.on('error', (e) => {
      console.error('update:', e && e.message);
      st.phase = 'error'; st.err = String((e && e.message) || e).slice(0, 300); st.checkedAt = Date.now();
      if (manual) info('Gagal memeriksa pembaruan.', String((e && e.message) || e).slice(0, 300));
      manual = false;
    });
    au.on('update-downloaded', (i) => { ready = i.version; st.phase = 'ready'; st.latest = i.version; st.percent = 100; onReady(); announce(); });
    setTimeout(() => check(false), 10000);
    setInterval(() => check(false), EVERY_MS);
  }

  // ---- Untuk bubble Pembaruan di Control (www/control.js lewat plugin Updater) ----
  const snapshot = () => ({
    enabled, current: app.getVersion(), phase: st.phase, latest: st.latest, percent: st.percent, err: st.err, checkedAt: st.checkedAt,
    note: enabled ? '' : 'Pembaruan otomatis hanya ada di aplikasi hasil installer dari GitHub Release.',
  });
  // Cek tanpa dialog. Kembali setelah pengecekan selesai; unduhan (kalau ada versi baru) berjalan di latar belakang dan bisa dipantau lewat info().
  async function checkQuiet() {
    if (!enabled || !au) return snapshot();
    if (ready || st.phase === 'checking' || st.phase === 'downloading') return snapshot();
    st.err = '';
    try { await au.checkForUpdates(); } catch (e) { st.phase = 'error'; st.err = String((e && e.message) || e).slice(0, 300); }
    return snapshot();
  }
  function install() {
    if (!ready || !au) throw new Error('Belum ada pembaruan yang siap dipasang.');
    beforeInstall();
    au.quitAndInstall(true, true);
  }

  return { start, check, readyVersion: () => ready, info: snapshot, checkQuiet, install };
}

module.exports = { createUpdater };
