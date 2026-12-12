// Modul lisensi Premium. Muat SEBELUM control.js, app.js, dan relay.js (index.html).
// Alur: kode CDX1.xxxx.xxxx -> Worker (/activate) -> token bertanda tangan ECDSA P-256 -> diverifikasi offline di sini.
// Satu kode per pengguna. Token memuat fitur apa saja yang aktif: { f: { chat|doc|vid|vip: 0 (permanen) atau waktu habis (ms) }, acc: akun tambahan }.
// Token berlaku 7 hari tanpa internet; selama app terbuka dan online, token diperbarui otomatis. Pembelian baru muncul setelah "Segarkan".
(() => {
  'use strict';

  // ISI DUA BARIS INI. Alamat Worker, dan isi halaman <alamat Worker>/pubkey (satu baris teks).
  const API = 'https://floral-pine-11d4claudex-api.shirojustneko00.workers.dev';
  const PUBKEY = 'BGRG5yu82tkAC4HDvZGw+bhxhK2LglRGQ0gT1SpTDAl2DBp/snhK3Afj9Cpx/h6Dwd0mCaE2Mj3LqZY+mJdxUJU=';

  const K_CODE = 'cdx_code', K_TOKEN = 'cdx_token', K_DEV = 'cdx_dev';
  const RECHECK_MS = 6 * 3600 * 1000;   // cek ulang ke server paling cepat tiap 6 jam
  const LABEL = { vip: 'VIP (semua fitur)', chat: 'Claudex S', doc: 'Claudex Doc', vid: 'Claudex vid' };
  const dec = new TextDecoder(), enc = new TextEncoder();

  const ls = {
    get: (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) { /* penyimpanan tidak tersedia */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch (_) { /* abaikan */ } },
  };
  const b64 = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
  const configured = () => PUBKEY.length > 40 && !/^ISI_/.test(PUBKEY);

  const device = () => {
    let d = ls.get(K_DEV);
    if (!d || d.length < 8) {
      d = (crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join(''));
      ls.set(K_DEV, d);
    }
    return d;
  };

  // Platform perangkat untuk batas "1 Android + 1 Windows" per kode (dihitung server). Windows = Electron, selain itu Android.
  const platform = () => { try { return window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() === 'electron' ? 'windows' : 'android'; } catch (_) { return 'android'; } };

  let state = null;   // isi token yang sudah terverifikasi: { f, acc, dev, iat, ttl }
  const notify = () => { try { window.dispatchEvent(new Event('premiumchange')); } catch (_) { /* abaikan */ } };

  // Verifikasi tanda tangan token dengan kunci publik yang tertanam di app.
  async function verify(token) {
    try {
      if (!configured() || typeof token !== 'string') return null;
      const [body, sig] = token.split('.');
      if (!body || !sig) return null;
      const key = await crypto.subtle.importKey('raw', b64(PUBKEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64(sig), enc.encode(body));
      if (!ok) return null;
      const p = JSON.parse(dec.decode(b64(body)));
      return p && p.f && typeof p.f === 'object' && p.dev === device() ? p : null;   // token dari perangkat lain ditolak
    } catch (_) { return null; }
  }

  const live = () => !!state && Date.now() < state.ttl;
  const fOn = (k) => { if (!live()) return false; const v = state.f[k]; return v !== undefined && (v === 0 || Date.now() < v); };
  const keys = () => (live() ? Object.keys(state.f).filter(fOn) : []);
  const extra = () => (live() ? Math.max(0, Number(state.acc) || 0) : 0);

  async function call(code) {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetch(API + '/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, device: device(), platform: platform() }), signal: ctl.signal });
      return await r.json();
    } finally { clearTimeout(to); }
  }

  // POST JSON ke Worker. Mengembalikan { status, j } (j = isi JSON, atau null kalau bukan JSON).
  async function post(path, body, ms) {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), ms || 12000);
    try {
      const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
      let j = null;
      try { j = await r.json(); } catch (_) { /* bukan JSON */ }
      return { status: r.status, j };
    } finally { clearTimeout(to); }
  }

  function clearAll() { ls.del(K_CODE); ls.del(K_TOKEN); state = null; }

  async function apply(r, code) {
    const p = await verify(r.token);
    if (!p) return false;
    ls.set(K_CODE, code); ls.set(K_TOKEN, r.token);
    state = p;
    return true;
  }

  // Cek ulang ke server. Galat jaringan diabaikan (token lama tetap berlaku sampai ttl). Penolakan pasti dari server menghapus lisensi.
  async function refresh() {
    const code = ls.get(K_CODE);
    if (!code) return { ok: false, err: 'Belum ada kode.' };
    if (!configured()) return { ok: false, err: 'App belum diisi kunci publik server (premium.js).' };
    try {
      const r = await call(code);
      if (r && r.ok) {
        if (await apply(r, code)) { notify(); return { ok: true }; }
        return { ok: false, err: 'Tanda tangan token tidak cocok.' };
      }
      if (r && r.fatal) { clearAll(); notify(); return { ok: false, err: r.err || 'Kode ditolak.' }; }
      return { ok: false, err: (r && r.err) || 'Server menolak.' };
    } catch (_) { return { ok: false, offline: true, err: 'Tidak bisa terhubung ke server.' }; }
  }

  const Premium = {
    // Ada paket apa pun yang aktif (fitur, VIP, atau tambahan akun). Dipakai untuk membuka tema.
    active: () => keys().length > 0 || extra() > 0,
    // Fitur tertentu terbuka? 'chat' | 'doc' | 'vid' | fitur baru nanti. VIP membuka semuanya, termasuk fitur yang belum ada.
    // Claudex S (kunci 'chat') ikut status paket: terbuka selama VIP (permanen atau berlangganan), Doc, atau vid aktif, atau paket Claudex S sendiri. Tambahan akun TIDAK membukanya.
    has: (k) => fOn('vip') || fOn(k) || (k === 'chat' && (fOn('doc') || fOn('vid'))),
    vip: () => fOn('vip'),
    // Jumlah akun tambahan di atas batas Free (paket akun + bonus VIP).
    extraAccounts: extra,
    // Masa berlaku terjauh dari langganan yang aktif; null kalau VIP/permanen atau tidak ada.
    exp() {
      const t = keys().map((k) => state.f[k]);
      if (!t.length || t.includes(0)) return null;
      return Math.max(...t);
    },
    // Daftar baris untuk ditampilkan di panel Premium.
    summary() {
      const out = keys().sort((a, b) => (a === 'vip' ? -1 : b === 'vip' ? 1 : 0)).map((k) => `${LABEL[k] || k}: ${state.f[k] === 0 ? 'permanen' : 'sampai ' + new Date(state.f[k]).toLocaleDateString('id-ID')}`);
      if (extra() > 0) out.push(`Tambahan akun: +${extra()}`);
      if (Premium.has('chat') && !fOn('vip') && !fOn('chat')) {   // Claudex S ikut paket Doc / vid: masa berlakunya mengikuti yang terjauh
        const t = ['doc', 'vid'].filter(fOn).map((k) => state.f[k]);
        out.push(`Claudex S (ikut paket): ${t.includes(0) ? 'permanen' : 'sampai ' + new Date(Math.max(...t)).toLocaleDateString('id-ID')}`);
      }
      return out;
    },
    token: () => (live() ? ls.get(K_TOKEN) : null),
    hasCode: () => !!ls.get(K_CODE),   // kode tersimpan (walau semua langganan sudah habis)
    async activate(input) {
      if (!configured()) return { ok: false, err: 'App belum diisi kunci publik server (premium.js).' };
      const code = String(input || '').trim().toUpperCase();
      if (!/^CDX1\.[A-HJ-NP-Z2-9]{8}\.[A-HJ-NP-Z2-9]{8}$/.test(code)) return { ok: false, err: 'Format kode salah. Contoh: CDX1.ABCD2345.EFGH6789' };
      let r;
      try { r = await call(code); } catch (_) { return { ok: false, err: 'Tidak bisa terhubung ke server. Cek internet lalu coba lagi.' }; }
      if (!r || !r.ok) return { ok: false, err: (r && r.err) || 'Aktivasi gagal.' };
      if (!(await apply(r, code))) return { ok: false, err: 'Tanda tangan token tidak cocok. Periksa PUBKEY di premium.js.' };
      notify();
      return { ok: true };
    },
    async remove() { clearAll(); notify(); },
    // Skill yang berhak dipasang oleh paket ini (VIP = semua). Server: POST /skills { token, device } -> { ok, skills: [{ name, file }] }
    // "file" memuat versi, mis. "shirovideo-v2.4.skill". File skill TIDAK ada di dalam app: dikirim server hanya kalau token sah.
    async skillList() {
      const token = live() ? ls.get(K_TOKEN) : null;
      if (!token) return { ok: false, err: 'Belum ada paket aktif.' };
      try {
        const { status, j } = await post('/skills', { token, device: device() });
        if (status === 404) return { ok: false, unsupported: true, err: 'Server belum mendukung pemasangan skill otomatis.' };
        if (!j || !j.ok || !Array.isArray(j.skills)) return { ok: false, err: (j && j.err) || 'Server menolak.' };
        return { ok: true, skills: j.skills.filter((s) => s && s.name && s.file) };
      } catch (_) { return { ok: false, offline: true, err: 'Tidak bisa terhubung ke server.' }; }
    },
    // Unduh satu file skill. Server: POST /skill { token, device, name } -> { ok, file, b64 }
    async skillFile(name) {
      const token = live() ? ls.get(K_TOKEN) : null;
      if (!token) return { ok: false, err: 'Belum ada paket aktif.' };
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 120000);
      try {
        const r = await fetch(API + '/skill', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, device: device(), name }), signal: ctl.signal });
        const file = r.headers.get('x-skill-file');
        if (!r.ok || !file) { let j = null; try { j = await r.json(); } catch (_) { /* bukan JSON */ } return { ok: false, err: (j && j.err) || 'Server menolak.' }; }
        return { ok: true, file, bytes: new Uint8Array(await r.arrayBuffer()) };
      } catch (_) { return { ok: false, err: 'Tidak bisa terhubung ke server.' }; }
      finally { clearTimeout(to); }
    },
    // Tes koneksi bertahap supaya kelihatan di mana putusnya: alamat -> CORS -> kunci publik -> endpoint /activate.
    async diagnose() {
      const withTimeout = async (url, init) => {
        const ctl = new AbortController();
        const to = setTimeout(() => ctl.abort(), 12000);
        try { return await fetch(url, Object.assign({ signal: ctl.signal }, init || {})); } finally { clearTimeout(to); }
      };
      if (!configured()) return { ok: false, err: 'Kunci publik belum diisi di premium.js.' };
      // 1. Server terjangkau? (no-cors: hasilnya tidak bisa dibaca, tapi gagal hanya kalau alamat/jaringan bermasalah)
      try { await withTimeout(API + '/pubkey', { mode: 'no-cors' }); }
      catch (_) { return { ok: false, err: 'Langkah 1 gagal: server tidak terjangkau. Alamat Worker di premium.js salah (' + API.replace('https://', '') + '), Worker belum di-deploy, atau HP tidak ada internet. Buka alamat itu di browser HP untuk memastikan.' }; }
      // 2. Bisa dibaca dari app? (butuh header CORS)
      let txt = '';
      try {
        const r = await withTimeout(API + '/pubkey');
        txt = (await r.text()).trim();
        if (!r.ok) return { ok: false, err: 'Langkah 2: server menjawab HTTP ' + r.status + ' untuk /pubkey. Pastikan Worker punya route /pubkey.' };
      } catch (_) { return { ok: false, err: 'Langkah 2 gagal: server terjangkau tapi jawabannya diblokir (CORS). Worker harus mengirim header Access-Control-Allow-Origin di setiap respons.' }; }
      if (txt !== PUBKEY) return { ok: false, err: 'Langkah 3: kunci publik di server berbeda dengan PUBKEY di premium.js. Salin ulang isi ' + API.replace('https://', '') + '/pubkey ke premium.js.' };
      // 3. POST JSON (memicu preflight OPTIONS) ke /activate dengan kode palsu: yang penting jawabannya JSON, bukan terputus.
      try {
        const r = await withTimeout(API + '/activate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'CDX1.AAAAAAAA.AAAAAAAA', device: device(), platform: platform() }) });
        let j = null; try { j = await r.json(); } catch (_) { /* bukan JSON */ }
        if (!j) return { ok: false, err: 'Langkah 4: /activate menjawab HTTP ' + r.status + ' tapi bukan JSON. Cek kode Worker.' };
      } catch (_) { return { ok: false, err: 'Langkah 4 gagal: POST ke /activate diblokir. Worker harus membalas permintaan OPTIONS (preflight) dengan status 204 dan header Access-Control-Allow-Methods / Allow-Headers: content-type.' }; }
      return { ok: true, msg: 'Koneksi ke server normal, kunci publik cocok.' };
    },
    refresh,
  };
  window.Premium = Premium;

  // Mulai: muat token tersimpan, verifikasi, lalu cek ulang ke server.
  (async () => {
    const t = ls.get(K_TOKEN);
    if (t) { state = await verify(t); if (!state) ls.del(K_TOKEN); notify(); }
    if (ls.get(K_CODE)) refresh();
    const due = () => !state || Date.now() - state.iat > RECHECK_MS;
    setInterval(() => { if (ls.get(K_CODE) && due()) refresh(); }, 15 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && ls.get(K_CODE) && due()) refresh(); });
  })();
})();
