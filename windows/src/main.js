'use strict';
// Claudex untuk Windows (Electron). Menggantikan lapisan native Android (MainActivity.java: plugin GeckoBrowser, Preferences,
// LocalNotifications, Clipboard, AppLauncher). Antarmuka (www/) dipakai apa adanya lewat shim Capacitor di preload-main.js.
//
//  - Satu partisi sesi Chromium per akun (persist:acc-<id>)  = login terpisah per akun (setara contextId GeckoView).
//  - content.js (ekstensi limitwatch) disuntikkan ke halaman claude.ai; pesan browser.runtime.sendMessage -> IPC 'lw:msg'.
//  - Cek / pancingan / estafet berjalan di jendela tersembunyi (opacity 0), logikanya porting dari GeckoActivity.runCheck / runBait.
const { app, BrowserWindow, ipcMain, Notification, clipboard, shell, Tray, Menu, nativeImage, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL, fileURLToPath } = require('url');
const { createUpdater } = require('./updater');
const { extractZip } = require('./unzip');
const { pasangAset } = require('./asetpasang');

const APP_ID = 'com.claudex.app';
const EXT_VERSION = '1.35';
app.setAppUserModelId(APP_ID);

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const WWW = path.join(__dirname, '..', 'www');
const CONTENT_JS = path.join(WWW, 'limitwatch', 'content.js');
const ICON = path.join(__dirname, '..', 'build', 'icon.png');
const CLAUDE_HOST = /(^|\.)claude\.ai$/i;

let mainWin = null;
let tray = null;
let quitting = false;

const updater = createUpdater({
  getWindow: () => mainWin,
  onReady: () => setTrayMenu(),
  beforeInstall: () => { quitting = true; },   // supaya jendela tidak sekadar disembunyikan ke baki
  icon: path.join(__dirname, '..', 'build', 'icon.png'),
});

const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dataDir = () => app.getPath('userData');
const downloadsDir = () => app.getPath('downloads');
const projRoot = () => { const d = path.join(dataDir(), 'Projects'); fs.mkdirSync(d, { recursive: true }); return d; };

// ====================================================================================================================
// Preferences (setara @capacitor/preferences): satu file JSON di folder data aplikasi
// ====================================================================================================================
const prefsFile = () => path.join(dataDir(), 'prefs.json');
let prefs = null;
function loadPrefs() {
  if (prefs) return prefs;
  try { prefs = JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) || {}; } catch (_) { prefs = {}; }
  return prefs;
}
function savePrefs() {
  const f = prefsFile();
  const tmp = f + '.tmp';
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(prefs));
  fs.renameSync(tmp, f);
}

// ====================================================================================================================
// Notifikasi terjadwal (setara @capacitor/local-notifications). Disimpan ke file, jadi tetap jalan setelah aplikasi dibuka lagi.
// ====================================================================================================================
const notifFile = () => path.join(dataDir(), 'notifs.json');
const pendingNotifs = new Map();   // id -> {id,title,body,at,extra}
const notifTimers = new Map();
function saveNotifs() { try { fs.writeFileSync(notifFile(), JSON.stringify([...pendingNotifs.values()])); } catch (_) { /* abaikan */ } }
function loadNotifs() {
  try { for (const n of JSON.parse(fs.readFileSync(notifFile(), 'utf8'))) pendingNotifs.set(n.id, n); } catch (_) { /* belum ada */ }
  for (const n of [...pendingNotifs.values()]) armNotif(n);
}
function fireNotif(n) {
  pendingNotifs.delete(n.id);
  const t = notifTimers.get(n.id); if (t) clearTimeout(t); notifTimers.delete(n.id);
  saveNotifs();
  try {
    if (Notification.isSupported()) {
      const nt = new Notification({ title: n.title || 'Claudex', body: n.body || '', icon: ICON });
      nt.on('click', () => { showMain(); sendEvent('LocalNotifications', 'localNotificationActionPerformed', { actionId: 'tap', notification: { id: n.id, title: n.title, body: n.body, extra: n.extra || {} } }); });
      nt.show();
    }
  } catch (_) { /* abaikan */ }
}
function armNotif(n) {
  const old = notifTimers.get(n.id); if (old) clearTimeout(old);
  if (!n.at) { fireNotif(n); return; }
  const wait = n.at - now();
  if (wait <= 0) { fireNotif(n); return; }
  // setTimeout dibatasi ~24 hari; jadwal lebih jauh dipasang ulang berkala
  notifTimers.set(n.id, setTimeout(() => armNotif(n), Math.min(wait, 2147000000)));
}

// ====================================================================================================================
// Pengiriman event ke tampilan utama (addListener di shim)
// ====================================================================================================================
function sendEvent(plugin, event, data) {
  try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('plug:event', plugin, event, data); } catch (_) { /* abaikan */ }
}
function showMain() {
  if (!mainWin || mainWin.isDestroyed()) { createMain(); return; }
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

// ====================================================================================================================
// Sesi browser per akun
// ====================================================================================================================
const safeId = (s) => String(s || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
const partitionOf = (accountId) => 'persist:acc-' + safeId(accountId);
let contentSrc = null;
const getContentSrc = () => (contentSrc = contentSrc || fs.readFileSync(CONTENT_JS, 'utf8'));

// Setiap webContents milik akun punya konteks: { role: 'visible' | 'hidden', accountId, email, pendingCommand, pendingAt, pasteReqAt, win }
const ctxByWc = new Map();

function chromeUA() {
  // Tanpa "Electron/x" dan nama aplikasi: Google dan Cloudflare lebih mudah menerima login dan pemeriksaan keamanan
  return app.userAgentFallback.replace(/\s+Electron\/\S+/i, '').replace(/\s+claudex\S*/i, '').replace(/\s+Claudex\S*/i, '');
}

const SHIM = `(function(){
  if (window.browser && window.browser.__claudex) return;
  var b = window.__lwBridge;
  window.browser = { __claudex: true, runtime: {
    sendMessage: function (m) { return b.send(m); },
    getManifest: function () { return { version: ${JSON.stringify(EXT_VERSION)} }; }
  } };
})();`;

function injectContent(wc) {
  try {
    const u = new URL(wc.getURL());
    const testHost = process.env.CLAUDEX_TEST === '1' && u.protocol === 'http:' && u.hostname === '127.0.0.1';   // hanya untuk uji otomatis
    if (!testHost && (u.protocol !== 'https:' || !CLAUDE_HOST.test(u.hostname))) return;
  } catch (_) { return; }
  wc.executeJavaScript(SHIM + '\n' + getContentSrc(), true).catch((e) => trail('inject-gagal:' + (e && e.message)));
}

function makeAccountWindow(accountId, opts) {
  const win = new BrowserWindow(Object.assign({
    width: 1100, height: 800, backgroundColor: '#14161a', title: 'Claudex',
    icon: ICON,
    webPreferences: {
      partition: partitionOf(accountId),
      preload: path.join(__dirname, 'preload-web.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false,
    },
  }, opts || {}));
  const wc = win.webContents;
  try { wc.session.setUserAgent(chromeUA()); } catch (_) { /* abaikan */ }
  wc.setUserAgent(chromeUA());
  wc.on('did-finish-load', () => injectContent(wc));
  return win;
}

// ---------- Jendela akun yang terlihat (tombol 🔗 Connect / Continue) ----------
const visibleWins = new Map();   // accountId -> BrowserWindow

function openAccount({ accountId, url, email, command }) {
  accountId = accountId || 'default';
  url = url || 'https://claude.ai/new';
  const old = visibleWins.get(accountId);
  if (old && !old.isDestroyed()) {
    const c = ctxByWc.get(old.webContents.id);
    if (c) { c.email = email || ''; c.pendingCommand = command || ''; c.pendingAt = now(); }
    old.show(); old.focus();
    old.loadURL(url).catch(() => {});
    return;
  }
  const win = makeAccountWindow(accountId, {});
  const wc = win.webContents;
  const ctx = { role: 'visible', accountId, email: email || '', pendingCommand: command || '', pendingAt: now(), pasteReqAt: 0, win };
  ctxByWc.set(wc.id, ctx);
  visibleWins.set(accountId, win);
  win.setMenu(Menu.buildFromTemplate([
    { label: '← Beranda', accelerator: 'Alt+Home', click: () => { showMain(); win.close(); } },
    { label: '⟳ Muat ulang', accelerator: 'F5', click: () => wc.reloadIgnoringCache() },
    { label: '✉ Isi email akun', accelerator: 'Ctrl+E', click: () => { ctx.pasteReqAt = now(); } },
    { label: 'Salin tautan', click: () => clipboard.writeText(wc.getURL()) },
  ]));
  wc.setWindowOpenHandler(({ url: u }) => {
    if (/^https:\/\//i.test(u)) return { action: 'allow' };   // popup login (Google dan lainnya)
    return { action: 'deny' };
  });
  win.on('closed', () => { ctxByWc.delete(wc.id); if (visibleWins.get(accountId) === win) visibleWins.delete(accountId); });
  win.loadURL(url).catch(() => {});
}

// ====================================================================================================================
// Laporan halaman (dari sesi yang terlihat): antrean untuk takePending + event 'pageText'
// ====================================================================================================================
const PENDING = [];
function emitPage(accountId, state, text, url) {
  const t = now();
  const last = PENDING[PENDING.length - 1];
  let dup = false;
  if (last && last[0] === accountId && last[1] === state && last[2] === text) { last[3] = url; last[4] = t; dup = true; }
  if (!dup) { PENDING.push([accountId, state, text, url, t]); if (PENDING.length > 20) PENDING.shift(); }
  sendEvent('GeckoBrowser', 'pageText', { accountId, state, text, url, at: t });
}

// ====================================================================================================================
// Sesi tersembunyi: cek / pancingan / estafet (satu pada satu waktu). Porting dari GeckoActivity.runCheck / runBait.
// ====================================================================================================================
let run = null;                // proses latar belakang yang sedang berjalan (atau null)
let runDeadline = 0;
let cancelFlag = false;
const diag = { phase: '', phaseAt: 0, hb: '', hbAt: 0, hbN: 0, trail: '', counts: {}, hello: '', lastMsgAt: 0, up0: 0, pageStarts: 0, pageStops: 0, pageOk: false, lastUrl: '', pageUrl: '', ext: 'ok' };
function resetDiag() {
  Object.assign(diag, { phase: '', phaseAt: 0, hb: '', hbAt: 0, hbN: 0, trail: '', counts: {}, hello: '', lastMsgAt: now(), up0: now(), pageStarts: 0, pageStops: 0, pageOk: false, lastUrl: '', pageUrl: '' });
}
function trail(ev) {
  diag.trail += Math.round((now() - diag.up0) / 1000) + 'd:' + ev + ' ';
  if (diag.trail.length > 900) diag.trail = diag.trail.slice(-900);
}
function buildDiag() {
  const load = diag.pageStarts === 0 ? 'tidak mulai' : diag.pageStops === 0 ? 'belum selesai' : diag.pageOk ? 'selesai' : 'gagal';
  const t = now();
  return `ext=${diag.ext}; muat=${load}; hello=${diag.hello || 'tidak'}; url=${diag.lastUrl}; up=${Math.round((t - diag.up0) / 1000)}d; senyap=${Math.round((t - diag.lastMsgAt) / 1000)}d; lihat=window; fase=${diag.phase}${diag.phaseAt ? '(' + Math.round((t - diag.phaseAt) / 1000) + 'd lalu)' : ''}; hb=${diag.hbN}x${diag.hbAt ? ' terakhir ' + Math.round((t - diag.hbAt) / 1000) + 'd lalu: ' + diag.hb : ''}; n=${JSON.stringify(diag.counts)}; jejak=${diag.trail}`;
}

function newRun(accountId, mode) {
  return {
    accountId, mode: mode || '', cmd: '', expect: '', uploads: [],
    project: '', upStart: 0, upTotal: 0,
    ready: true, readyAt: 0, settled: false, settledAt: 0, seq: 0,
    checkState: '', checkText: '', checkUrl: '', checkStateAt: 0,
    bait: { done: false, outcome: '', text: '', url: '', deleted: false, data: '', sent: false, cards: '' },
    workPartial: '', downloads: [], win: null, wcId: 0,
  };
}
function resetCheck(r) { r.checkState = ''; r.checkText = ''; r.checkUrl = ''; r.checkStateAt = 0; }
function recordCheck(r, state, text, url) {
  if (state !== r.checkState) { r.checkState = state; r.checkStateAt = now(); }
  r.checkText = text; r.checkUrl = url;
}

function closeRunWindow(r) {
  try { if (r.win && !r.win.isDestroyed()) r.win.destroy(); } catch (_) { /* abaikan */ }
  if (r.wcId) ctxByWc.delete(r.wcId);
}
function killStale() { if (run) { closeRunWindow(run); run = null; } }

// need = true: muat -> tunggu selesai -> refresh (lewati cache) -> baru terima laporan. need = false: langsung terima laporan.
function setupSession(r, wc, need) {
  r.settled = false; r.settledAt = 0;
  const mine = () => run === r;
  if (!need) {
    r.ready = true; r.readyAt = now();
    wc.on('did-start-loading', () => { diag.pageStarts++; diag.lastUrl = wc.getURL(); });
    wc.on('did-stop-loading', () => { diag.pageStops++; diag.pageOk = true; r.settled = true; r.settledAt = now(); });
    wc.on('did-fail-load', (_e, code, _d, _u, isMain) => { if (isMain && code !== -3) { diag.pageStops++; diag.pageOk = false; } });
    return;
  }
  r.ready = false; r.readyAt = 0;
  let stage = 0;   // 0 = muat awal, 1 = refresh diminta, 2 = halaman hasil refresh sudah mulai
  const markReady = () => { resetCheck(r); r.readyAt = now(); r.ready = true; };
  const doReload = () => {
    if (!mine() || stage !== 0) return;
    stage = 1;
    try { wc.reloadIgnoringCache(); } catch (_) { stage = 2; markReady(); return; }
    setTimeout(() => { if (mine() && stage !== 2) { stage = 2; markReady(); } }, 5000);   // cadangan: awal muat ulang tidak terdeteksi
  };
  wc.on('did-stop-loading', () => {
    diag.pageStops++; diag.pageOk = true;
    if (!mine()) return;
    if (stage === 2) { r.settled = true; r.settledAt = now(); }
    if (stage === 0) setTimeout(doReload, 1500);   // beri waktu halaman menampilkan isi awal
  });
  wc.on('did-start-loading', () => {
    diag.pageStarts++; diag.lastUrl = wc.getURL();
    if (mine() && stage === 1) { stage = 2; markReady(); }
  });
  wc.on('did-fail-load', (_e, code, _d, _u, isMain) => { if (isMain && code !== -3) { diag.pageStops++; diag.pageOk = false; } });
  setTimeout(doReload, 12000);   // cadangan: muat awal terlalu lama
}

function hiddenWindow(accountId) {
  const win = makeAccountWindow(accountId, {
    width: 1280, height: 900, show: false, opacity: 0, skipTaskbar: true, focusable: false, frame: false,
  });
  try { win.setIgnoreMouseEvents(true); } catch (_) { /* abaikan */ }
  try { win.webContents.setAudioMuted(true); } catch (_) { /* abaikan */ }
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Tampil tak terlihat (opacity 0) supaya halaman mendapat ukuran layar dan status "terlihat" seperti saat dibuka manual
  win.showInactive();
  return win;
}

function failResult(kind, why) { return { state: kind, text: 'why:' + why, error: why }; }

async function runCheck({ accountId, url, timeoutMs }) {
  timeoutMs = timeoutMs || 240000;
  if (run && now() < runDeadline) return { state: 'unknown', error: 'busy' };
  killStale();
  cancelFlag = false;
  resetDiag();
  const r = newRun(accountId, '');
  run = r;
  runDeadline = now() + timeoutMs + 120000;
  try {
    const win = hiddenWindow(accountId);
    r.win = win; r.wcId = win.webContents.id;
    ctxByWc.set(r.wcId, { role: 'hidden', accountId, run: r, win });
    // Tanpa refresh paksa di awal: halaman dibaca apa adanya. Kalau 25 detik belum ada hasil, halaman di-refresh sekali.
    setupSession(r, win.webContents, false);
    win.loadURL(url || 'https://claude.ai/new').catch(() => {});
    const start = now();
    let reloaded = false;
    await sleep(2000);
    for (;;) {
      if (run !== r) return { state: 'unknown', error: 'cancel' };
      const t = now();
      const base = r.readyAt > 0 ? r.readyAt : start;
      const expired = t - base > timeoutMs || t - start > timeoutMs + 25000;
      const st = r.checkState, at = r.checkStateAt;
      if (!reloaded && !st && t - start >= 25000) {
        reloaded = true; resetCheck(r); r.settled = false;
        try { win.webContents.reload(); } catch (_) { /* abaikan */ }
      }
      const conclusive = !!st && (st !== 'idle' || (r.settled && t - Math.max(at, r.settledAt) >= 9000));
      if (cancelFlag) { cancelFlag = false; closeRunWindow(r); run = null; return { state: 'unknown', error: 'cancel' }; }
      if (conclusive || expired) {
        const res = { state: r.checkState || 'unknown', text: r.checkText, url: r.checkUrl, diag: buildDiag(), view: 'window' };
        closeRunWindow(r); run = null;
        return res;
      }
      await sleep(500);
    }
  } catch (ex) {
    closeRunWindow(r); if (run === r) run = null;
    return { state: 'unknown', text: 'why:error native ' + ex, error: String(ex) };
  }
}

// ---------- Pemantau pemasangan skill (overlay di jendela utama). Hanya mengamati. ----------
const skillTrace = (level, msg, data) => sendEvent('GeckoBrowser', 'skillTrace', { level: level || 'info', msg: String(msg || ''), data: data == null ? '' : data });
const redact = (s) => String(s || '').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>').replace(/"(access_token|token|sessionKey|secret)"\s*:\s*"[^"]*"/gi, '"$1":"<disensor>"');
function watchSkill(r, win) {
  const wc = win.webContents;
  const st = { writes: 0, okUploads: 0, stopped: false, busy: false };
  const reqs = new Map();
  wc.on('did-navigate', (_e, url) => skillTrace('net', 'Navigasi', url));
  wc.on('did-navigate-in-page', (_e, url, main) => { if (main) skillTrace('net', 'Navigasi (dalam halaman)', url); });
  wc.on('did-fail-load', (_e, code, desc, url, main) => { if (main) skillTrace('err', 'Gagal memuat', { code, desc, url }); });
  wc.on('render-process-gone', (_e, d) => skillTrace('err', 'Proses halaman mati', d));
  // Jaringan: request tulis (bukan GET) ke API claude.ai adalah bukti apakah server benar-benar menerima unggahan
  try {
    wc.debugger.attach('1.3');
    wc.debugger.on('message', (_e, method, p) => {
      if (method === 'Network.requestWillBeSent') {
        const q = p.request;
        if (q.method === 'GET' || q.method === 'OPTIONS' || !/^https:\/\/claude\.ai\/(v1\/)?api\/|^https:\/\/claude\.ai\/v1\//.test(q.url)) return;
        const u = new URL(q.url);
        const item = { method: q.method, path: u.pathname, rel: /skill|plugin|upload|marketplace/i.test(u.pathname), status: 0 };
        reqs.set(p.requestId, item);
        if (item.rel) { st.writes++; skillTrace('net', `-> ${item.method} ${item.path}`); }
      } else if (method === 'Network.responseReceived') {
        const item = reqs.get(p.requestId);
        if (item) item.status = p.response.status;
      } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        const item = reqs.get(p.requestId);
        if (!item) return;
        reqs.delete(p.requestId);
        if (!item.rel) return;
        const ok = method === 'Network.loadingFinished' && item.status >= 200 && item.status < 300;
        if (ok && /upload|version/i.test(item.path)) st.okUploads++;
        const done = (body) => skillTrace(ok ? 'net' : 'err', `<- ${item.status || p.errorText} ${item.method} ${item.path}`, redact(body).slice(0, 700));
        wc.debugger.sendCommand('Network.getResponseBody', { requestId: p.requestId }).then((b) => done(b.base64Encoded ? '' : b.body)).catch(() => done(''));
      }
    });
    wc.debugger.sendCommand('Network.enable').catch((e) => skillTrace('warn', 'Pemantau jaringan gagal', String(e)));
  } catch (e) { skillTrace('warn', 'Pemantau jaringan gagal', String(e)); }
  // Cuplikan langsung
  st.shot = async () => {
    if (st.busy || win.isDestroyed()) return;
    st.busy = true;
    try {
      const img = await Promise.race([wc.capturePage(), sleep(3000).then(() => null)]);
      if (img && !img.isEmpty()) sendEvent('GeckoBrowser', 'skillShot', { img: 'data:image/jpeg;base64,' + img.resize({ width: 900 }).toJPEG(60).toString('base64') });
    } catch (_) { /* cuplikan tidak boleh menggagalkan sesi */ }
    st.busy = false;
  };
  const timer = setInterval(st.shot, 1500);
  st.stop = () => { clearInterval(timer); st.stopped = true; };
  return st;
}

const UPLOAD_MAX_MS = 60 * 60 * 1000;   // waktu unggah tidak dihitung ke batas sesi, paling lama segini
const uploadMs = (r) => Math.min(UPLOAD_MAX_MS, r.upTotal + (r.upStart ? now() - r.upStart : 0));
// Kejadian dari halaman (unggah, kirim, balasan) langsung ditulis ke log proyek supaya terlihat saat masih berjalan
function projLog(r, ev, data) {
  if (!r.project || /[\\/]|\.\./.test(r.project)) return;
  try {
    const dir = path.join(projRoot(), r.project, 'State');
    if (!fs.existsSync(dir)) return;
    fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify(Object.assign({}, data, { t: Date.now(), ev: String(ev || '').slice(0, 30) })) + '\n');
  } catch (_) { /* log tidak boleh menggagalkan sesi */ }
}

async function runBait({ accountId, url, mode, command, timeoutMs, uploads, expect, project }) {
  timeoutMs = timeoutMs || 240000;
  if (run && now() < runDeadline) return { state: 'fail', error: 'busy' };
  killStale();
  cancelFlag = false;
  resetDiag();
  const r = newRun(accountId, mode);
  run = r;
  runDeadline = now() + timeoutMs + 120000 + UPLOAD_MAX_MS;
  r.project = String(project || '');
  r.cmd = command || '';
  r.expect = expect || '';
  const root = projRoot();
  for (const rel of uploads || []) {
    if (!rel || rel.includes('..') || rel.startsWith('/') || rel.startsWith('\\')) continue;
    const f = path.join(root, rel);
    try { if (fs.statSync(f).isFile()) r.uploads.push(f); } catch (_) { /* tidak ada */ }
  }
  let watch = null;
  try {
    const win = hiddenWindow(accountId);
    r.win = win; r.wcId = win.webContents.id;
    ctxByWc.set(r.wcId, { role: 'hidden', accountId, run: r, win });
    if (mode === 'skill') {
      watch = watchSkill(r, win);
      skillTrace('info', 'Sesi tersembunyi dibuka', { akun: accountId, partisi: partitionOf(accountId), url, command, file: r.uploads.map((f) => path.basename(f)) });
      if (r.uploads.length !== (uploads || []).length) skillTrace('err', 'File unggahan tidak ditemukan di disk', uploads);
    }
    // verify / continue / dump / collect: halaman di-refresh dulu. send / work / uploadtest / skill: chat baru, tidak perlu.
    setupSession(r, win.webContents, !['send', 'work', 'uploadtest', 'skill'].includes(mode));
    win.loadURL(url || 'https://claude.ai/new').catch(() => {});
    const start = now();
    await sleep(1000);
    for (;;) {
      if (run !== r) { if (watch) watch.stop(); return { state: 'fail', error: 'cancel' }; }
      const t = now();
      const base = r.readyAt > 0 ? r.readyAt : start;
      const silent = !!r.mode && t - Math.max(base, diag.lastMsgAt) > 240000;
      const up = uploadMs(r);
      const expired = silent || t - base - up > timeoutMs || t - start - up > timeoutMs + 25000;
      if (cancelFlag) { if (watch) watch.stop(); cancelFlag = false; closeRunWindow(r); run = null; return { state: 'fail', error: 'cancel' }; }
      if (r.bait.done || expired) {
        const b = r.bait;
        // Waktu habis / senyap SESUDAH prompt terkirim (fase kerja atau unduh) pada sesi skill (expect=shiro): Claude mungkin masih bekerja
        // atau sudah menyimpan checkpoint di chat itu. Laporkan sent=true dan alamat chat supaya aplikasi mengambil hasilnya
        // dan melanjutkan dari checkpoint, bukan membuang chat dan mengirim ulang prompt yang sama dari nol.
        const salv = !b.done && r.mode === 'work' && r.expect === 'shiro' && (diag.phase === 'kerja' || diag.phase === 'unduh')
          && /^https:\/\/claude\.ai\/chat\/[0-9a-f-]{36}/i.test(diag.pageUrl);
        const res = {
          state: b.done ? b.outcome : 'fail',
          text: b.done ? b.text : (silent ? 'why:silent fase=' + diag.phase : 'why:timeout fase=' + diag.phase),
          url: b.url || (salv ? diag.pageUrl : ''), deleted: b.deleted, data: b.data, partial: r.workPartial, timedOut: !b.done, sent: b.sent || salv, cards: b.cards,
          downloads: r.downloads.map((d) => ({ path: d.path, name: d.name, size: d.size, zip: d.zip })),
          diag: buildDiag(), view: 'window', upSec: Math.round(uploadMs(r) / 1000),
        };
        if (watch) {
          await sleep(1500);   // beri waktu respons jaringan terakhir dan gambar akhir
          await watch.shot(); watch.stop();
          skillTrace(res.state === 'skill-ok' && !watch.okUploads ? 'warn' : 'info', 'Ringkasan sesi', { hasil: res.state, requestTulis: watch.writes, unggahanDiterimaServer: watch.okUploads });
          if (res.state === 'skill-ok' && !watch.okUploads) skillTrace('warn', 'MENCURIGAKAN: hasil "sukses" tetapi tidak terlihat request unggah yang dijawab 2xx');
        }
        closeRunWindow(r); run = null;
        return res;
      }
      await sleep(100);
    }
  } catch (ex) {
    if (watch) { skillTrace('err', 'Galat sesi', String((ex && ex.stack) || ex)); watch.stop(); }
    closeRunWindow(r); if (run === r) run = null;
    return { state: 'fail', text: 'why:error native ' + ex, error: String(ex) };
  }
}

// ====================================================================================================================
// Pesan dari content.js (setara MESSAGE_DELEGATE di Java). Jawaban berupa teks JSON, seperti di Android.
// ====================================================================================================================
const safeName = (n) => {
  let r = String(n || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!r) r = 'file.bin';
  return r.length > 120 ? r.slice(-120) : r;
};

function handleLw(wcId, msg) {
  const ctx = ctxByWc.get(wcId);
  if (!ctx || !msg || typeof msg !== 'object') return undefined;
  const type = msg.type || 'pageState';
  const bg = ctx.role === 'hidden';
  const r = bg ? ctx.run : null;
  const active = bg && run === r;   // sesi tersembunyi ini memang yang sedang berjalan
  if (bg && !active) return undefined;
  if (bg) {
    if (type !== 'hb') diag.lastMsgAt = now();
    diag.counts[type] = (diag.counts[type] || 0) + 1;
  }

  switch (type) {
    case 'upload':
      if (bg) {
        if (msg.on) { if (!r.upStart) r.upStart = now(); }
        else if (r.upStart) { r.upTotal += now() - r.upStart; r.upStart = 0; }
      }
      return undefined;
    case 'log':
      if (bg && msg.ev === 'skill-trace') { const d = msg.data || {}; skillTrace(d.level, d.msg, d.data); return undefined; }
      if (bg) { trail(String(msg.ev || '')); projLog(r, msg.ev, msg.data); }
      return undefined;
    case 'phase':
      if (bg) { diag.phase = String(msg.p || ''); diag.phaseAt = now(); trail('f:' + diag.phase); }
      return undefined;
    case 'hb':
      if (bg) { diag.hb = String(msg.s || '').slice(0, 200); diag.hbAt = now(); diag.hbN++; if (msg.u) diag.pageUrl = String(msg.u).slice(0, 300); }
      return undefined;
    case 'loginHelp': {
      const o = {
        email: bg ? '' : ctx.email,
        command: !bg && now() - ctx.pendingAt < 180000 ? ctx.pendingCommand : '',
        bait: bg && r.ready ? r.mode : '',
        wait: bg && !r.ready,
        answer: false,
        baitCmd: bg && r.ready ? r.cmd : '',
        expect: bg && r.ready ? r.expect : '',
        uploads: bg && r.ready ? r.uploads.map((f) => { let size = 0; try { size = fs.statSync(f).size; } catch (_) { /* hilang */ } return { name: path.basename(f), size }; }) : [],
      };
      return JSON.stringify(o);
    }
    case 'answerCheck':
      return JSON.stringify({ text: '', id: 0 });
    case 'getNote':
      return JSON.stringify({ error: 'tidak ada' });
    case 'noteResult': case 'answerResult': case 'answerHighlight': case 'answerReply':
      return undefined;   // Mode Jawab hanya ada di Android
    case 'pasteCheck': {
      const fresh = !bg && now() - ctx.pasteReqAt < 5000;
      if (fresh) ctx.pasteReqAt = 0;
      return JSON.stringify({ email: fresh ? ctx.email : '', paste: fresh });
    }
    case 'hello': {
      if (!bg) return undefined;
      let hu = String(msg.url || ''), ht = String(msg.title || '');
      if (hu.length > 90) hu = hu.slice(0, 90);
      if (ht.length > 150) ht = ht.slice(0, 150);
      diag.hello = hu + ' | judul: ' + ht + (msg.challenge ? ' | PEMERIKSAAN KEAMANAN' : '');
      return undefined;
    }
    case 'commandDone':
      if (!bg) ctx.pendingCommand = '';
      return undefined;
    case 'baitResult':
      if (bg && r.ready && r.mode) {
        r.bait = {
          done: true, outcome: String(msg.outcome || 'fail'), text: String(msg.text || ''), url: String(msg.url || ''),
          deleted: !!msg.deleted, data: String(msg.data || ''), sent: !!msg.sent, cards: String(msg.cards || ''),
        };
      }
      return undefined;
    case 'getUpload': {
      const o = {};
      const idx = Number(msg.i) || 0;
      const off = Math.max(0, Number(msg.off) || 0);
      const len = Math.min(Number(msg.len) || 262144, 786432);
      if (!bg || idx < 0 || idx >= r.uploads.length) { o.error = 'tidak ada'; return JSON.stringify(o); }
      try {
        const f = r.uploads[idx];
        const fd = fs.openSync(f, 'r');
        try {
          const size = fs.fstatSync(fd).size;
          const buf = Buffer.alloc(len);
          const n = fs.readSync(fd, buf, 0, len, off);
          o.b64 = buf.subarray(0, n).toString('base64');
          o.size = size;
          o.eof = off + n >= size;
        } finally { fs.closeSync(fd); }
      } catch (e) { o.error = String(e && e.message || e); }
      return JSON.stringify(o);
    }
    case 'dlChunk': {
      const o = {};
      if (!bg) { o.error = 'tidak aktif'; return JSON.stringify(o); }
      try {
        const nm = safeName(msg.name);
        const dir = path.join(projRoot(), '_incoming');
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, nm);
        const data = Buffer.from(String(msg.b64 || ''), 'base64');
        if (msg.first) fs.writeFileSync(f, data); else fs.appendFileSync(f, data);
        if (msg.last) {
          let zip = false;
          const fd = fs.openSync(f, 'r');
          try { const b = Buffer.alloc(2); fs.readSync(fd, b, 0, 2, 0); zip = b[0] === 0x50 && b[1] === 0x4b; } finally { fs.closeSync(fd); }
          r.downloads.push({ path: '_incoming/' + nm, name: nm, size: fs.statSync(f).size, zip });
        }
        o.ok = true;
      } catch (e) { o.error = String(e && e.message || e); }
      return JSON.stringify(o);
    }
    case 'workPartial':
      if (bg && r.ready && r.mode === 'work') r.workPartial = String(msg.text || '');
      return undefined;
    default: {
      // pageState: { state, text, url }
      const state = String(msg.state || 'limit');
      const text = String(msg.text || '');
      const url = String(msg.url || '');
      if (bg) { if (r.ready) recordCheck(r, state, text, url); }   // sebelum refresh = basi, dibuang
      else if (state !== 'limit' || text) emitPage(ctx.accountId, state, text, url);
      return undefined;
    }
  }
}

ipcMain.handle('lw:msg', (e, msg) => {
  try { return handleLw(e.sender.id, msg); } catch (ex) { trail('GALAT:' + ex); return undefined; }
});

// ====================================================================================================================
// Penyimpanan proyek (estafet): <userData>/Projects/<nama>/{In,Out,State}
// ====================================================================================================================
function projFile(rel) {
  rel = String(rel || '').replace(/\\/g, '/');
  if (rel.startsWith('/') || rel.includes('..') || /^[A-Za-z]:/.test(rel)) throw new Error('path tidak valid');
  const root = projRoot();
  const f = rel ? path.join(root, rel) : root;
  const rr = path.resolve(root), ff = path.resolve(f);
  if (ff !== rr && !ff.startsWith(rr + path.sep)) throw new Error('path tidak valid');
  return ff;
}
function walk(dir, prefix, out) {
  let kids = [];
  try { kids = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const k of kids) {
    const rel = prefix ? prefix + '/' + k.name : k.name;
    const full = path.join(dir, k.name);
    if (k.isDirectory()) walk(full, rel, out);
    else { const st = fs.statSync(full); out.push({ path: rel, size: st.size, mtime: st.mtimeMs }); }
  }
}
function safeFolder(raw) {
  let t = String(raw || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  while (t.startsWith('.')) t = t.slice(1);
  if (t.length > 80) t = t.slice(0, 80).trim();
  return t;
}
const MIME = { zip: 'application/zip', txt: 'text/plain', md: 'text/markdown', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', mp3: 'audio/mpeg', mp4: 'video/mp4', pdf: 'application/pdf', glb: 'model/gltf-binary', srt: 'text/plain', html: 'text/html', js: 'text/javascript', ts: 'text/plain', css: 'text/css' };
function uniquePath(dir, name) {
  let f = path.join(dir, name);
  if (!fs.existsSync(f)) return f;
  const ext = path.extname(name), base = path.basename(name, ext);
  for (let i = 1; i < 1000; i++) { f = path.join(dir, `${base} (${i})${ext}`); if (!fs.existsSync(f)) return f; }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

// ====================================================================================================================
// Plugin: metode yang dipanggil www/*.js lewat shim Capacitor
// ====================================================================================================================
let keepBlocker = null;
const relayAlarms = new Map();

const plugins = {
  // Bubble Pembaruan di menu Control (lihat www/control.js)
  Updater: {
    info: () => updater.info(),
    check: () => updater.checkQuiet(),
    install: () => { updater.install(); },
  },
  Preferences: {
    get: ({ key }) => ({ value: Object.prototype.hasOwnProperty.call(loadPrefs(), key) ? loadPrefs()[key] : null }),
    set: ({ key, value }) => { loadPrefs()[key] = String(value); savePrefs(); },
    remove: ({ key }) => { delete loadPrefs()[key]; savePrefs(); },
    keys: () => ({ keys: Object.keys(loadPrefs()) }),
    clear: () => { prefs = {}; savePrefs(); },
  },
  Clipboard: {
    write: ({ string }) => { clipboard.writeText(String(string == null ? '' : string)); },
    read: () => ({ type: 'text/plain', value: clipboard.readText() }),
  },
  AppLauncher: {
    openUrl: ({ url }) => { if (/^(https?|mailto):/i.test(url)) { shell.openExternal(url); return { completed: true }; } return { completed: false }; },
    canOpenUrl: () => ({ value: true }),
  },
  LocalNotifications: {
    checkPermissions: () => ({ display: 'granted' }),
    requestPermissions: () => ({ display: 'granted' }),
    getPending: () => ({ notifications: [...pendingNotifs.values()].map((n) => ({ id: n.id, title: n.title, body: n.body, extra: n.extra })) }),
    cancel: ({ notifications }) => {
      for (const n of notifications || []) { const t = notifTimers.get(n.id); if (t) clearTimeout(t); notifTimers.delete(n.id); pendingNotifs.delete(n.id); }
      saveNotifs();
    },
    schedule: ({ notifications }) => {
      for (const n of notifications || []) {
        const at = n.schedule && n.schedule.at ? new Date(n.schedule.at).getTime() : 0;
        const item = { id: n.id, title: n.title, body: n.body, at, extra: n.extra || {} };
        if (at) { pendingNotifs.set(item.id, item); armNotif(item); } else fireNotif(item);
      }
      saveNotifs();
      return { notifications: (notifications || []).map((n) => ({ id: n.id })) };
    },
  },
  GeckoBrowser: {
    keepAlive: ({ on }) => {
      if (on === false) { if (keepBlocker != null && powerSaveBlocker.isStarted(keepBlocker)) powerSaveBlocker.stop(keepBlocker); keepBlocker = null; }
      else if (keepBlocker == null || !powerSaveBlocker.isStarted(keepBlocker)) keepBlocker = powerSaveBlocker.start('prevent-app-suspension');
    },
    open: (a) => { openAccount(a || {}); },
    check: (a) => runCheck({ accountId: a.accountId || 'default', url: a.url, timeoutMs: a.timeoutMs }),
    cancelCheck: () => { cancelFlag = true; },
    deviceState: () => ({ known: true, wifi: true, charging: true, metered: false }),
    bait: (a) => {
      const raw = a.mode || 'send';
      const modes = ['verify', 'delete', 'continue', 'work', 'dump', 'collect', 'uploadtest', 'skill'];
      return runBait({
        accountId: a.accountId || 'default', url: a.url, mode: modes.includes(raw) ? raw : 'send',
        command: a.command || '', timeoutMs: a.timeoutMs, uploads: Array.isArray(a.uploads) ? a.uploads : [], expect: a.expect || '', project: a.project || '',
      });
    },
    workLive: () => ({ active: !!run, partial: run ? run.workPartial : '', fase: diag.phase, detik: run ? Math.round((now() - diag.up0) / 1000) : 0 }),
    takePending: () => { const items = PENDING.map((p) => ({ accountId: p[0], state: p[1], text: p[2], url: p[3], at: p[4] })); PENDING.length = 0; return { items }; },
    setUploads: () => undefined,
    // Berkas
    saveFile: ({ name, content }) => {
      const dir = downloadsDir();
      fs.mkdirSync(dir, { recursive: true });
      const f = uniquePath(dir, safeName(name || 'backup.json'));
      fs.writeFileSync(f, String(content == null ? '' : content), 'utf8');
      return { saved: true, where: f };
    },
    projWrite: ({ path: p, content, b64, append }) => {
      const f = projFile(p);
      if (f === path.resolve(projRoot())) throw new Error('path kosong');
      const data = b64 ? Buffer.from(String(content || ''), 'base64') : Buffer.from(String(content || ''), 'utf8');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      if (append) fs.appendFileSync(f, data);
      else { const tmp = f + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); }
      return { size: fs.statSync(f).size };
    },
    projRead: ({ path: p, b64 }) => {
      const f = projFile(p);
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return { exists: false };
      const data = fs.readFileSync(f);
      return { exists: true, size: data.length, content: b64 ? data.toString('base64') : data.toString('utf8') };
    },
    projList: ({ path: p, dirs }) => {
      const d = projFile(p);
      const items = [];
      if (dirs) { try { for (const k of fs.readdirSync(d, { withFileTypes: true })) if (k.isDirectory()) items.push(k.name); } catch (_) { /* kosong */ } }
      else if (fs.existsSync(d) && fs.statSync(d).isDirectory()) walk(d, '', items);
      return { items };
    },
    projDelete: ({ path: p }) => {
      const f = projFile(p);
      if (f === path.resolve(projRoot())) throw new Error('tidak boleh menghapus folder utama');
      if (fs.existsSync(f)) fs.rmSync(f, { recursive: true, force: true });
    },
    projMove: ({ from, to }) => {
      const a = projFile(from), b = projFile(to);
      if (!fs.existsSync(a) || !fs.statSync(a).isFile()) throw new Error('file asal tidak ada');
      fs.mkdirSync(path.dirname(b), { recursive: true });
      if (fs.existsSync(b)) fs.unlinkSync(b);
      try { fs.renameSync(a, b); } catch (_) { fs.copyFileSync(a, b); fs.unlinkSync(a); }
      return { size: fs.statSync(b).size };
    },
    projExport: (a) => {
      const f = projFile(a.path);
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new Error('file tidak ada');
      const name = safeName(a.name || path.basename(f));
      const sub = safeFolder(a.folder);
      const dir = path.join(downloadsDir(), 'Claudex', sub);
      fs.mkdirSync(dir, { recursive: true });
      const out = path.join(dir, name);
      fs.copyFileSync(f, out);
      const ext = path.extname(name).slice(1).toLowerCase();
      return { where: out, uri: pathToFileURL(out).toString(), size: fs.statSync(out).size, mime: MIME[ext] || 'application/octet-stream' };
    },
    // Ekstrak zip proyek (Out/) ke Download\Claudex\<proyek>\<nama zip>. Folder selalu baru (nama unik), tidak menimpa hasil ekstrak lama.
    projExtract: (a) => {
      const f = projFile(a.path);
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new Error('file tidak ada');
      if (!/\.zip$/i.test(f)) throw new Error('bukan file zip');
      const sub = safeFolder(a.folder);
      const base = safeFolder(path.basename(f).replace(/\.zip$/i, '')) || 'hasil';
      const parent = path.join(downloadsDir(), 'Claudex', sub);
      fs.mkdirSync(parent, { recursive: true });
      const dest = uniquePath(parent, base);
      const r = extractZip(f, dest);
      const aset = pasangAset(r.root, (Array.isArray(a.assets) ? a.assets : []).map(projFile));
      return { assets: aset.done.length, assetsMissed: aset.missed, where: r.root, files: r.files, size: r.bytes, skipped: r.skipped.length, render: r.render };
    },
    // Buka folder di Explorer. Hanya folder di bawah Download\Claudex.
    openFolder: async ({ where }) => {
      const base = path.resolve(downloadsDir(), 'Claudex');
      const d = path.resolve(String(where || ''));
      if (d !== base && !d.startsWith(base + path.sep)) throw new Error('folder di luar Download\\Claudex');
      if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Error('folder tidak ada');
      const err = await shell.openPath(d);
      if (err) throw new Error(err);
    },
    openExported: async ({ uri, mode }) => {
      if (!uri) throw new Error('uri kosong');
      const f = fileURLToPath(uri);
      if (mode === 'send') shell.showItemInFolder(f);   // Windows: tampilkan di Explorer (tidak ada dialog bagikan bawaan)
      else { const err = await shell.openPath(f); if (err) throw new Error('Tidak ada aplikasi untuk membuka file ini: ' + err); }
    },
    openDownloads: async () => {
      const d = path.join(downloadsDir(), 'Claudex');
      fs.mkdirSync(d, { recursive: true });
      await shell.openPath(d);
    },
    // Cek saat aplikasi tertutup (Android: alarm sistem). Di Windows aplikasi tetap hidup di baki sistem, jadi jadwal JS cukup.
    bgConfigure: () => undefined,
    bgTake: () => ({ runs: [], lastAuto: 0, quietEndDay: '', quietPreDay: '' }),
    bgStatus: () => ({ overlay: true, battery: true, exact: true, next: 0 }),
    bgOpen: () => undefined,
    bgTest: () => undefined,
    relayAlarm: ({ project, at }) => {
      const old = relayAlarms.get(project); if (old) clearTimeout(old); relayAlarms.delete(project);
      if (!at || at <= 0) return;
      const arm = () => {
        const wait = at - now();
        if (wait > 2147000000) { relayAlarms.set(project, setTimeout(arm, 2147000000)); return; }
        relayAlarms.set(project, setTimeout(() => { relayAlarms.delete(project); sendEvent('GeckoBrowser', 'relayWake', { project }); }, Math.max(0, wait)));
      };
      arm();
    },
    // Mode Jawab (tombol ▶ di atas aplikasi lain, tangkap layar, Aksesibilitas) hanya ada di Android
    answerStart: () => { throw new Error('capture'); },
    answerStop: () => undefined,
    answerAlpha: () => undefined,
    answerState: () => ({ active: false, a11y: false, overlay: false, alpha: 0.7 }),
  },
};

ipcMain.handle('plug', async (_e, plugin, method, args) => {
  try {
    const p = plugins[plugin];
    const fn = p && p[method];
    if (!fn) return { ok: true, value: {} };   // metode yang tidak dikenal diterima saja (setara versi native lama)
    const v = await fn(args || {});
    return { ok: true, value: v === undefined ? {} : v };
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e) };
  }
});

// ====================================================================================================================
// Jendela utama + baki sistem
// ====================================================================================================================
function createMain() {
  mainWin = new BrowserWindow({
    // Bentuk aplikasi seperti HP (potret): tidak bisa di-maximize, tidak bisa layar penuh, lebar dibatasi
    width: 480, height: 860, minWidth: 360, maxWidth: 560, minHeight: 560, maxHeight: 1200,
    maximizable: false, fullscreenable: false, backgroundColor: '#14161a', title: 'Claudex',
    icon: ICON, autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-main.js'),
      contextIsolation: false, nodeIntegration: false, sandbox: false,
      backgroundThrottling: false,   // orkestrasi estafet dan cek otomatis ada di halaman ini: jangan dijeda saat di belakang
      webSecurity: false,            // halaman lokal tepercaya; API lisensi (fetch) tidak ditolak karena origin file://
    },
  });
  mainWin.removeMenu();
  // Cadangan: kalau Windows tetap memaksa (Win+Up, F11, seret ke tepi layar), kembalikan ke ukuran biasa
  mainWin.on('maximize', () => mainWin.unmaximize());
  mainWin.on('enter-full-screen', () => mainWin.setFullScreen(false));
  mainWin.webContents.on('before-input-event', (e, input) => { if (input.type === 'keyDown' && input.key === 'F11') e.preventDefault(); });
  mainWin.loadFile(path.join(WWW, 'index.html'));
  mainWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  mainWin.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); } });
  // Tutup jendela = sembunyikan ke baki (cek otomatis dan estafet tetap berjalan). Keluar penuh lewat menu baki.
  mainWin.on('close', (e) => { if (!quitting) { e.preventDefault(); mainWin.hide(); } });
  mainWin.on('closed', () => { mainWin = null; });
}

function setTrayMenu() {
  if (!tray) return;
  const v = updater.readyVersion();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Buka Claudex', click: showMain },
    { label: v ? `Pasang pembaruan ${v}` : 'Cek pembaruan', click: () => updater.check(true) },
    { type: 'separator' },
    { label: 'Keluar', click: () => { quitting = true; app.quit(); } },
  ]));
}

function createTray() {
  try {
    let img = nativeImage.createFromPath(ICON);
    if (!img.isEmpty()) img = img.resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('Claudex ' + app.getVersion());
    setTrayMenu();
    tray.on('click', showMain);
  } catch (_) { /* baki tidak wajib */ }
}

app.on('second-instance', showMain);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* tetap hidup di baki */ });

app.whenReady().then(() => {
  loadNotifs();
  createMain();
  createTray();
  updater.start();
  app.on('activate', showMain);
});

module.exports = { plugins, runCheck, runBait };
