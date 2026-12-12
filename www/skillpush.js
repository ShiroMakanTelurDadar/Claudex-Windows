// Pasang satu file .skill ke semua akun Claude yang terdaftar dan sudah login di aplikasi.
// Tiap akun dibuka di sesi tersembunyi (mode "skill" di GeckoBrowser.bait), halaman Skills claude.ai dibuka, file diunggah lewat
// tombol halamannya, lalu hasilnya dibaca dari teks halaman. Tidak ada API resmi, jadi hasilnya dilaporkan per akun dan bisa diulang.
(function () {
  'use strict';
  const RC = window.RelayCore;
  const R = () => window.Relay;
  const g = () => (typeof P !== 'undefined' && P.GeckoBrowser) || null;
  const SKILL_DIR = '_skill';
  // Alamat unggah langsung dicoba dulu (tanpa klik Add > Upload plugin). Kalau tombol/input unggah tidak ketemu di sana
  // (skill-no-upload), otomatis lanjut ke halaman Plugins biasa. Akun ditentukan cookie sesi tersembunyi, jadi alamat sama dipakai semua akun.
  const SKILL_URLS = ['https://claude.ai/plugins/new/upload', 'https://claude.ai/plugins'];
  const UPDATE_URL = 'https://claude.ai/plugins';
  const TIMEOUT = 150000;
  const SKILL_EXT_RE = /\.(skill|zip|md)$/i;   // format yang diterima claude.ai: .skill, .zip, .md (.skill tidak harus zip)
  let busy = false, cancelReq = false;
  const LOG_KEY = 'cam_skill_log';   // { 'nama-skill': { at: ms, accounts: [nama akun] } } — catatan pemasangan yang berhasil lewat aplikasi ini
  const readLog = () => { try { return JSON.parse(localStorage.getItem(LOG_KEY) || '{}') || {}; } catch (_) { return {}; } };
  const writeLog = (o) => { try { localStorage.setItem(LOG_KEY, JSON.stringify(o)); } catch (_) {} };
  // Catatan juga menyimpan versi terpasang per akun ({ accVer: { 'nama akun': '2.1' } }), dari nama file saat dipasang
  const noteInstall = (skill, accName, ver) => {
    const o = readLog(); const e = o[skill] || { at: 0, accounts: [] };
    e.at = Date.now(); if (!e.accounts.includes(accName)) e.accounts.push(accName);
    e.accVer = e.accVer || {}; e.accVer[accName] = ver || '';
    o[skill] = e; writeLog(o);
  };
  // Perlu update untuk akun ini? Ya kalau skill tercatat terpasang di akun itu lewat aplikasi dan versi file lebih tinggi
  // (atau versi terpasang tidak diketahui sementara file bernomor versi). Versi file sama/lebih rendah: pasang biasa (timpa).
  function needsUpdate(skillName, accName, fileVer) {
    const e = readLog()[skillName];
    if (!e || !e.accounts.includes(accName) || !fileVer) return false;
    const have = (e.accVer || {})[accName] || '';
    const c = RC.cmpVersion(fileVer, have);
    return c === null ? true : c > 0;
  }

  const ready = () => { const G = g(); return !!(typeof native !== 'undefined' && native && G && G.bait && G.projWrite && R() && R().ready()); };

  // Simpan file dari pemilih file ke Projects/_skill/<nama> per potongan (384 KB, kelipatan 3 supaya base64 tidak berpadding)
  async function saveFile(f) {
    // Nama file harus tetap berakhiran .skill / .zip / .md (RC.safeName membuang titik, claude.ai menolak file tanpa ekstensi)
    let safe = String(f.name || 'skill').split(/[\\/]/).pop().trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').replace(/^\.+/, '').slice(0, 80);
    if (!SKILL_EXT_RE.test(safe)) safe += '.skill';
    const path = SKILL_DIR + '/' + safe;
    const u8 = new Uint8Array(await f.arrayBuffer());
    const CH = 3 * 128 * 1024;
    const fs = R().fs;
    await fs.del(path).catch(() => {});
    for (let off = 0; off < u8.length; off += CH) {
      const buf = u8.subarray(off, off + CH);
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      await fs.writeB64(path, btoa(bin), off > 0);
    }
    return { path, name: safe, size: u8.length };
  }

  // Pasang ke satu akun. Mengembalikan { ok, kind, msg } dengan kind: ok | has | loggedout | busy | fail
  // update = hapus versi lama di Plugins (titik tiga > Delete) dulu, lalu pasang file baru. Alamatnya daftar Plugins, bukan halaman unggah.
  async function installOne(a, file, skillName, force, update) {
    const G = g();
    let last = null;
    for (const url of (update ? [UPDATE_URL] : SKILL_URLS)) {
      if (cancelReq) return { ok: false, kind: 'fail', msg: 'dibatalkan' };
      let res;
      try { res = await G.bait({ accountId: a.id, url, mode: 'skill', command: update ? 'update' : force ? 'force' : '', expect: skillName, uploads: [file.path], timeoutMs: update ? TIMEOUT + 90000 : TIMEOUT }); }
      catch (e) { res = { state: 'fail', text: 'why:error ' + ((e && e.message) || e) }; }
      last = res;
      const v = RC.skillVerdict(res);
      if (v.kind !== 'fail' || !v.retryUrl) return Object.assign({ ok: v.kind === 'ok' || v.kind === 'has' }, v, update && v.kind === 'ok' ? { label: 'diperbarui' } : {}, { cards: res.cards || '' });
    }
    const v = RC.skillVerdict(last || {});
    return Object.assign({ ok: false }, v, { cards: (last && last.cards) || '' });
  }

  function open() {
    if (!ready()) { toast('Butuh APK terbaru.'); return; }
    if (!accounts.length) { toast('Tambahkan akun dulu.'); return; }
    const outEl = el('pre', { class: 'rlog', text: 'pilih file (.skill / .Zip / .md) untuk dipasang pada semua akun yang terpilih' });
    const nameEl = el('div', { class: 'hint2', text: '' });
    let chosen = null;
    const okSet = new Set();   // akun yang sudah terpasang di sesi popup ini (tidak diulang)
    const startB = el('button', { type: 'button', class: 'btn sm rb', text: 'Pasang' });
    const fileVer = () => (chosen ? RC.skillVersionFromFile(chosen.name) : '');
    const skillOf = () => (chosen ? RC.skillNameFromFile(chosen.name) : '');
    // Akun terpilih yang perlu update (versi file lebih tinggi dari yang tercatat). Tombol berubah jadi "Update" kalau ada.
    const updList = () => (chosen ? accounts.filter((a) => pool.includes(a.id) && !okSet.has(a.id) && needsUpdate(skillOf(), a.name, fileVer())) : []);
    const syncBtn = () => { if (!busy) startB.textContent = updList().length ? 'Update' : 'Pasang'; };
    const describe = () => {
      const e = chosen ? readLog()[skillOf()] : null;
      const have = e && e.accVer ? [...new Set(accounts.filter((a) => pool.includes(a.id)).map((a) => (e.accVer || {})[a.name]).filter(Boolean))].join(', ') : '';
      nameEl.textContent = chosen
        ? `${chosen.name} · ${(chosen.size / 1048576).toFixed(1)} MB · nama skill: ${skillOf() || '?'} · versi file: ${fileVer() || 'tidak terdeteksi'}${have ? ' · terpasang: ' + have : ''}${updList().length ? ' · akan dihapus lalu dipasang ulang' : ''}`
        : 'Belum ada file. File disimpan sementara dan dihapus otomatis setelah semua akun terpasang.';
      syncBtn();
    };
    const dropFile = async () => { if (chosen) await R().fs.del(chosen.path).catch(() => {}); chosen = null; describe(); };
    const fileIn = el('input', { type: 'file', hidden: true, onchange: async (e) => {
      const f = (e.target.files || [])[0]; e.target.value = '';
      if (!f) return;
      if (!SKILL_EXT_RE.test(f.name || '')) { toast('Pilih file .skill, .zip, atau .md.', 4000); return; }
      if (f.size > 30 * 1024 * 1024) { toast('File lebih dari 30 MB, batas unggah claude.ai.', 5000); return; }
      nameEl.textContent = 'Menyimpan ' + f.name + '...';
      try { if (chosen && chosen.name !== f.name) await dropFile(); chosen = await saveFile(f); okSet.clear(); describe(); }
      catch (err) { chosen = null; nameEl.textContent = 'Gagal menyimpan: ' + ((err && err.message) || err); }
    } });
    let pool = accounts.filter((a) => !(a.check && a.check.state === 'loggedout')).map((a) => a.id);
    const poolEl = el('div', { class: 'rpool spool' });
    const paint = () => { poolEl.replaceChildren(...accounts.map((a) => {
      const on = pool.includes(a.id);
      const out = a.check && a.check.state === 'loggedout';
      return el('button', { type: 'button', class: `rchip ${on ? 'on' : ''}`, 'aria-pressed': on ? 'true' : 'false', onclick: () => { pool = on ? pool.filter((x) => x !== a.id) : pool.concat(a.id); paint(); } },
        el('span', { class: 'rnum', text: on ? '✓' : '' }), el('span', { class: 'rnm', text: shortName(a.name) + (out ? ' (belum login)' : '') }));
    })); describe(); };
    paint();
    const forceCb = el('input', { type: 'checkbox' }); forceCb.checked = true;
    describe();
    R().fs.list(SKILL_DIR).then((l) => { const f = (l || []).find((x) => SKILL_EXT_RE.test(x.path)); if (f && !chosen) { chosen = { path: SKILL_DIR + '/' + f.path, name: f.path, size: f.size || 0 }; describe(); } }).catch(() => {});
    const showList = () => {
      const log = readLog(); const names = Object.keys(log).sort((a, b) => log[b].at - log[a].at);
      const fmt = (t) => { const d = new Date(t); const p2 = (n) => String(n).padStart(2, '0'); return `${p2(d.getDate())}/${p2(d.getMonth() + 1)} ${p2(d.getHours())}.${p2(d.getMinutes())}`; };
      const lines = names.length
        ? names.map((n) => `• ${n}\n   ${fmt(log[n].at)} · ${log[n].accounts.map((x) => shortName(x) + ((log[n].accVer || {})[x] ? ' v' + log[n].accVer[x] : '')).join(', ')}`)
        : ['Belum ada catatan. Skill yang berhasil dipasang lewat aplikasi ini akan tercatat di sini.'];
      outEl.textContent = 'Skill yang pernah dipasang lewat aplikasi:\n\n' + lines.join('\n');
    };
    const m = R().modal(
      el('b', { class: 'stitle', text: '🧩 Pasang skill ke akun' }),
      el('div', { class: 'rbtns sbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Pilih file .skill', onclick: () => fileIn.click() }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Buang file', onclick: async () => { if (busy) return; await dropFile(); okSet.clear(); toast('File sementara dihapus.'); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'List skill', onclick: showList }),
      ), fileIn, nameEl,
      el('div', { class: 'slabel', text: 'Pilih akun (akun yang belum login akan di lewati)' }), poolEl,
      el('label', { class: 'slabel scheck' }, forceCb, el('span', { text: 'Timpa skill yang sudah terpasang/update file skill' })),
      el('div', { class: 'hint2', text: 'Dipasang lewat claude.ai/plugins/new/upload (cadangan: claude.ai/plugins > Add > Upload plugin). Skill butuh Code execution menyala di tiap akun (tidak diubah aplikasi). Tombol Update (versi file lebih tinggi dari yang tercatat): aplikasi membuka claude.ai/plugins, menghapus skill lama (titik tiga > Delete), lalu memasang file baru.' }),
      outEl,
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Tutup', onclick: () => { cancelReq = true; try { const G = g(); G && G.cancelCheck && G.cancelCheck(); } catch (_) {} m.remove(); } }),
        startB,
      ),
    );
    startB.onclick = async () => {
      if (busy) { cancelReq = true; startB.textContent = 'Membatalkan...'; try { const G = g(); G && G.cancelCheck && G.cancelCheck(); } catch (_) {} return; }
      if (!chosen) { toast('Pilih file .skill dulu.'); return; }
      const list = accounts.filter((a) => pool.includes(a.id) && !okSet.has(a.id));
      if (!list.length) { toast(pool.length ? 'Semua akun terpilih sudah terpasang.' : 'Pilih minimal satu akun.'); return; }
      if (typeof checking !== 'undefined' && checking) { toast('Sedang mengecek akun, tunggu sebentar.'); return; }
      if (R().isRunning && R().isRunning()) { toast('Ada proyek estafet yang berjalan. Tunggu atau hentikan dulu.', 5000); return; }
      const skillName = RC.skillNameFromFile(chosen.name) || 'shirovideo';
      const ver = RC.skillVersionFromFile(chosen.name);
      busy = true; cancelReq = false; checking = true; startB.textContent = 'Batal';
      const lines = [];
      const show = () => { outEl.textContent = lines.join('\n'); };
      try {
        for (let i = 0; i < list.length; i++) {
          const a = list[i];
          if (cancelReq) { lines.push('Dibatalkan.'); break; }
          lines.push(`(${i + 1}/${list.length}) ${shortName(a.name)} ...`); show();
          const upd = needsUpdate(skillName, a.name, ver);
          const r = await installOne(a, chosen, skillName, forceCb.checked, upd);
          lines[lines.length - 1] = `(${i + 1}/${list.length}) ${shortName(a.name)}: ${r.label}${ver && r.ok ? ' v' + ver : ''}${r.detail ? ' · ' + r.detail : ''}`;
          if (r.ok) { okSet.add(a.id); noteInstall(skillName, a.name, ver); }
          if (!r.ok && r.cards) lines.push('   ' + String(r.cards).slice(0, 260));
          show();
          if (r.kind === 'busy') { lines.push('Sesi tersembunyi sedang dipakai. Berhenti.'); break; }
        }
        const allOk = accounts.filter((a) => pool.includes(a.id)).every((a) => okSet.has(a.id));
        if (allOk && !cancelReq) { await dropFile(); lines.push('', 'Semua akun terpasang. File sementara dihapus dari penyimpanan aplikasi.'); }
        else lines.push('', `Terpasang ${okSet.size}/${pool.length} akun. File sementara disimpan supaya bisa diulang untuk akun yang gagal (ketuk Pasang lagi), atau pasang manual lewat Plugins > Add > Upload plugin.`);
        show();
      } finally { busy = false; checking = false; describe(); }
    };
  }

  // ---------- Pasang otomatis skill dari paket yang dibeli ----------
  // Premium.skillList() menentukan skill apa yang berhak dipasang, Premium.skillFile() mengunduh filenya dari server.
  // Hanya akun yang belum punya skill itu (atau versinya lebih lama) yang dikerjakan, jadi aman diulang, termasuk setelah menambah akun.
  // opt.onStart dipanggil tepat sebelum jendela progres muncul (mis. menutup menu Control). opt.quiet: tidak melapor kalau tidak ada yang perlu dipasang.
  // Mengembalikan { started, ok, msg }. Pemanggil yang menampilkan msg.
  async function auto(opt) {
    opt = opt || {};
    const P = window.Premium;
    const info = (msg, hard) => ({ started: false, ok: false, msg: opt.quiet && !hard ? '' : msg });
    if (!P || !P.skillList) return info('Modul premium tidak tersedia.');
    if (busy) return info('Pemasangan skill sedang berjalan.', true);
    if (!ready()) return info('Pemasangan skill otomatis butuh APK terbaru.');
    if (!accounts.length) return info('Tambahkan akun dulu, lalu ketuk Pasang skill.');
    const L = await P.skillList();
    if (!L.ok) return info(L.err || 'Gagal membaca daftar skill.', !L.unsupported);
    // Akun yang masih perlu dikerjakan untuk tiap skill (belum tercatat terpasang, atau versinya lebih lama)
    const todo = [];
    for (const s of L.skills) {
      const name = RC.skillNameFromFile(s.file) || s.name;
      const ver = RC.skillVersionFromFile(s.file);
      const e = readLog()[name];
      const list = [];
      for (const a of accounts) {
        if (a.check && a.check.state === 'loggedout') continue;
        const upd = needsUpdate(name, a.name, ver);
        if (!(e && e.accounts.includes(a.name)) || upd) list.push({ a, upd });
      }
      if (list.length) todo.push({ s, name, ver, list });
    }
    if (!todo.length) return info(L.skills.length ? 'Semua skill sudah terpasang di akun yang sudah login.' : 'Paketmu tidak memuat skill.');
    if (typeof checking !== 'undefined' && checking) return info('Sedang mengecek akun. Coba lagi sebentar lagi.', true);
    if (R().isRunning && R().isRunning()) return info('Ada proyek estafet yang berjalan. Ketuk Pasang skill di Control > Premium setelah selesai.', true);

    const lines = [];
    const outEl = el('pre', { class: 'rlog', text: 'Menyiapkan...' });
    const closeB = el('button', { type: 'button', class: 'btn-g rb', text: 'Batal' });
    const m = R().modal(
      el('b', { class: 'stitle', text: '🧩 Memasang skill dari paketmu' }),
      el('div', { class: 'hint2', text: 'Tiap akun dibuka di sesi tersembunyi, jadi butuh beberapa menit per akun. Jangan tutup aplikasi sampai selesai. Akun yang belum login dilewati.' }),
      outEl, el('div', { class: 'rbtns' }, closeB),
    );
    if (opt.onStart) { try { opt.onStart(); } catch (_) { /* abaikan */ } }
    const show = () => { outEl.textContent = lines.join('\n'); };
    busy = true; cancelReq = false; checking = true;
    let fails = 0, done = 0;
    closeB.onclick = () => {
      if (busy) { cancelReq = true; closeB.textContent = 'Membatalkan...'; try { const G = g(); G && G.cancelCheck && G.cancelCheck(); } catch (_) { /* abaikan */ } return; }
      m.remove();
    };
    try {
      outer: for (const t of todo) {
        if (cancelReq) break;
        lines.push(`${t.name}${t.ver ? ' v' + t.ver : ''}: mengunduh...`); show();
        const r = await P.skillFile(t.s.name);
        if (!r.ok) { lines[lines.length - 1] = `${t.name}: gagal mengunduh (${r.err})`; fails += t.list.length; show(); continue; }
        lines[lines.length - 1] = `${t.name}${t.ver ? ' v' + t.ver : ''}: terunduh`;
        const saved = await saveFile(new File([r.bytes], r.file, { type: 'application/octet-stream' }));
        let allOk = true;
        for (let i = 0; i < t.list.length; i++) {
          if (cancelReq) { allOk = false; break; }
          const { a, upd } = t.list[i];
          lines.push(`  (${i + 1}/${t.list.length}) ${shortName(a.name)} ...`); show();
          const res = await installOne(a, saved, t.name, true, upd);
          lines[lines.length - 1] = `  (${i + 1}/${t.list.length}) ${shortName(a.name)}: ${res.label}${res.detail ? ' · ' + res.detail : ''}`;
          if (res.ok) { noteInstall(t.name, a.name, t.ver); done++; } else { allOk = false; fails++; if (res.cards) lines.push('     ' + String(res.cards).slice(0, 200)); }
          show();
          if (res.kind === 'busy') { lines.push('Sesi tersembunyi sedang dipakai. Berhenti.'); allOk = false; await R().fs.del(saved.path).catch(() => {}); break outer; }
        }
        if (allOk) await R().fs.del(saved.path).catch(() => {});   // file sementara dihapus kalau semua akun beres
        else lines.push('  File disimpan sementara. Ketuk Pasang skill lagi untuk mengulang akun yang gagal.');
      }
      lines.push('', cancelReq ? 'Dibatalkan.' : fails ? `Selesai: ${done} terpasang, ${fails} gagal. Ketuk Pasang skill di Control > Premium untuk mengulang.` : `Selesai: ${done} pemasangan berhasil.`);
      show();
    } finally { busy = false; checking = false; closeB.textContent = 'Tutup'; }
    return { started: true, ok: !fails && !cancelReq, msg: '' };
  }

  window.SkillPush = { open, auto, installOne, saveFile };
})();
