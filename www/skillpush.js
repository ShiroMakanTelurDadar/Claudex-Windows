// Pasang satu file .skill ke semua akun Claude yang terdaftar dan sudah login di aplikasi.
// Tiap akun dibuka di sesi tersembunyi (mode "skill" di GeckoBrowser.bait), halaman Skills claude.ai dibuka, file diunggah lewat
// tombol halamannya, lalu hasilnya dibaca dari teks halaman. Tidak ada API resmi, jadi hasilnya dilaporkan per akun dan bisa diulang.
(function () {
  'use strict';
  const RC = window.RelayCore;
  const R = () => window.Relay;
  const tr = (level, msg, data) => { try { window.SkillTrace.log(level, msg, data); } catch (_) {} };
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
  // v2.10: catatan juga menyimpan nama file terakhir yang berhasil dipasang ({ file, ver }) sebagai pembanding file berikutnya.
  // v2.18: nama file yang dicatat selalu mengikuti versi dari ISI file: "<skill>-v<versi>.skill" (mis. shirovideo-v2.17.skill).
  // Judul di claude.ai: huruf pertama besar, tanda hubung jadi spasi ("laporan-akademik" -> "Laporan akademik", "shirovideo" -> "Shirovideo")
  const prettyName = (k) => { const t = String(k || '').replace(/[-_]+/g, ' ').trim(); return t ? t.charAt(0).toUpperCase() + t.slice(1) : ''; };
  // Sandaran pencarian = JUDUL yang tampil di daftar Plugins tiap akun (aplikasi membaca yang terlihat). Judul bisa diisi sendiri (disimpan per skill);
  // bawaannya "Shirovideo" / "Laporan akademik". Nama dari file ikut sebagai cadangan. Banyak judul dipisah "|" (content.js mencocokkan salah satunya).
  const getTitle = (skill) => String((readLog()[skill] || {}).title || '');
  const setTitle = (skill, title) => { const t = String(title || '').trim().slice(0, 60); const o = readLog(); const e = o[skill] || { at: 0, accounts: [] }; if (t) e.title = t; else delete e.title; o[skill] = e; writeLog(o); };
  // v2.20: judul tambahan (extra) = nama di frontmatter SKILL.md dan nama dari server. Judul di claude.ai mengikuti SKILL.md, bukan nama file,
  // jadi skill apa pun (nama file bebas) tetap ketemu. Tiap nama ikut dalam bentuk aslinya dan bentuk berhuruf besar di depan.
  const expectOf = (skill, title, extra) => Array.from(new Set([title || getTitle(skill)].concat(extra || [], [prettyName(skill), skill]).reduce((a, x) => a.concat(x, prettyName(x)), []).map((x) => String(x || '').trim()).filter(Boolean))).join('|');
  const canonFile = (skill, ver) => (skill && ver ? `${skill}-v${ver}.skill` : '');
  // Rapikan catatan lama: nama file disesuaikan dengan versi tercatat; versi kosong diisi dari versi tertinggi per akun. Aman diulang.
  function migrateLog() {
    const o = readLog(); let ch = false;
    for (const k of Object.keys(o)) {
      const e = o[k]; if (!e || typeof e !== 'object') { delete o[k]; ch = true; continue; }
      e.accounts = Array.from(new Set(e.accounts || []));
      const vs = Object.values(e.accVer || {}).filter((v) => /^\d+(\.\d+)*$/.test(v));
      if (!e.ver && vs.length) { e.ver = vs.sort((x, y) => RC.cmpVersion(y, x) || 0)[0]; ch = true; }
      const c = canonFile(k, e.ver);
      if (c && e.file !== c) { e.file = c; ch = true; }
    }
    if (ch) writeLog(o);
  }
  // Catatan tentang file di server: nama mentah dari server + versi yang benar-benar dibaca dari isinya (dipakai supaya nama kasar seperti "shirovideo-v2.skill" tidak menyesatkan)
  const noteServer = (skill, srvFile, realVer) => {
    const o = readLog(); const e = o[skill]; if (!e) return;
    e.srvFile = srvFile || ''; e.srvVer = realVer || ''; e.probeAt = Date.now(); writeLog(o);
  };
  const noteInstall = (skill, accName, ver, fileName, kept) => {
    const o = readLog(); const e = o[skill] || { at: 0, accounts: [] };
    tr('warn', `CATATAN DITULIS: "${skill}" ditandai terpasang di "${accName}"`, { versi: ver || '', file: fileName || '', tanpaUnggah: !!kept, sebelum: (e.accVer || {})[accName] });
    e.at = Date.now(); if (!e.accounts.includes(accName)) e.accounts.push(accName);
    e.accVer = e.accVer || {};
    if (kept) { if (!(accName in e.accVer)) e.accVer[accName] = ''; o[skill] = e; writeLog(o); return; }   // 'sudah ada': tidak ada unggahan, versi tercatat tidak boleh naik
    e.accVer[accName] = ver || '';
    if (fileName && (!e.ver || !ver || RC.cmpVersion(ver, e.ver) !== -1)) { e.file = canonFile(skill, ver) || fileName; e.ver = ver || ''; }
    o[skill] = e; writeLog(o);
  };
  // Perlu update untuk akun ini? Ya kalau skill tercatat terpasang di akun itu lewat aplikasi dan versi file lebih tinggi
  // (atau versi terpasang tidak diketahui sementara file bernomor versi). Versi file sama/lebih rendah: pasang biasa (timpa).
  const decide = (skillName, accName, fileVer) => RC.skillDecide(readLog()[skillName], accName, fileVer);
  const needsUpdate = (skillName, accName, fileVer) => decide(skillName, accName, fileVer).act === 'update';

  const ready = () => { const G = g(); return !!(typeof native !== 'undefined' && native && G && G.bait && G.projWrite && R() && R().ready()); };

  // Simpan file dari pemilih file ke Projects/_skill/<nama> per potongan (384 KB, kelipatan 3 supaya base64 tidak berpadding)
  async function saveFile(f) {
    // Nama file harus tetap berakhiran .skill / .zip / .md (RC.safeName membuang titik, claude.ai menolak file tanpa ekstensi)
    let safe = String(f.name || 'skill').split(/[\\/]/).pop().trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '').replace(/^\.+/, '').slice(0, 80);
    if (!SKILL_EXT_RE.test(safe)) safe += '.skill';
    const u8 = new Uint8Array(await f.arrayBuffer());
    const meta = await RC.skillMetaFromBytes(u8);   // v2.20: nama + versi dari SKILL.md di dalam file
    const realVer = (await RC.skillVersionFromBytes(u8)) || meta.version;   // versi dari ISI file (VERSION, lalu version: di SKILL.md)
    const skill = RC.skillNameFromFile(safe);
    const renamed = realVer && skill && /\.(skill|zip)$/i.test(safe) ? canonFile(skill, realVer) : '';
    if (renamed) safe = renamed;   // v2.18: nama file disesuaikan otomatis dengan versi di dalamnya
    const path = SKILL_DIR + '/' + safe;
    const CH = 3 * 128 * 1024;
    const fs = R().fs;
    try { for (const old of (await fs.list(SKILL_DIR)) || []) await fs.del(SKILL_DIR + '/' + old.path).catch(() => {}); } catch (_) {}   // hanya satu file sementara
    await fs.del(path).catch(() => {});
    for (let off = 0; off < u8.length; off += CH) {
      const buf = u8.subarray(off, off + CH);
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      await fs.writeB64(path, btoa(bin), off > 0);
    }
    return { path, name: safe, size: u8.length, ver: realVer, origName: f.name, titles: meta.name ? [meta.name] : [] };   // ver = versi dari ISI file ('' kalau tidak terbaca); titles = nama dari SKILL.md
  }
  async function readSaved(path) {
    const r = await g().projRead({ path, b64: true });
    if (!r || !r.exists || !r.content) return null;
    const bin = atob(r.content); const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  // Pemeriksaan ulang versi dari isi file (nama file server bisa kasar, mis. "v2"): paling sering tiap 6 jam per skill
  const PROBE_MS = 6 * 3600 * 1000;
  const probeDue = (e) => !e || !e.probeAt || Date.now() - e.probeAt > PROBE_MS;
  const markProbe = (skill) => { const o = readLog(); if (o[skill]) { o[skill].probeAt = Date.now(); writeLog(o); } };

  // Pasang ke satu akun. Mengembalikan { ok, kind, msg } dengan kind: ok | has | loggedout | busy | fail
  // v2.10: tidak ada lagi hapus-dulu. Selalu buka daftar Plugins dulu (command 'update'): kalau skill itu sudah ada di akun, ketuk
  // "Upload new version", jatuhkan file, setujui konfirmasi. Kalau belum ada ('why:skill-absent'), pasang biasa lewat halaman unggah.
  // Ini juga yang menjalankan protokol update bila aplikasi tidak punya catatan tetapi claude.ai sudah punya skill itu.
  async function installOne(a, file, skillName) {
    const G = g();
    if (cancelReq) return { ok: false, kind: 'fail', msg: 'dibatalkan' };
    let res;
    try { window.SkillTrace.setAccount(shortName(a.name)); } catch (_) {}
    const same = accounts.filter((x) => x.name === a.name).length;
    if (same > 1) tr('warn', `Ada ${same} akun bernama "${a.name}". Catatan disimpan per NAMA, jadi akun-akun ini tercampur.`);
    tr('info', 'Mulai akun', { id: a.id, nama: a.name, skill: skillName, file: file.name, judulDicari: expectOf(skillName, '', file.titles), catatan: readLog()[skillName] || null });
    const run = async (o) => {
      tr('info', `Buka sesi: command=${o.command}`, { url: o.url });
      let r;
      try { r = await G.bait(o); } catch (e) { r = { state: 'fail', text: 'why:error ' + ((e && e.message) || e) }; }
      const v = RC.skillVerdict(r);
      tr(v.kind === 'ok' ? 'ok' : 'err', `Hasil sesi: state=${r.state} -> ${v.label}`, { text: r.text, error: r.error, url: r.url, cards: r.cards });
      if (r.diag) tr('info', 'Diagnostik sesi', r.diag);
      return r;
    };
    res = await run({ accountId: a.id, url: UPDATE_URL, mode: 'skill', command: 'update', expect: expectOf(skillName, '', file.titles), uploads: [file.path], timeoutMs: TIMEOUT + 90000 });
    const absentSnap = (res && res.cards) || '';
    if (!(res && res.state === 'fail' && /why:skill-absent/.test(String(res.text || '')))) {
      const v = RC.skillVerdict(res);
      return Object.assign({ ok: v.kind === 'ok' || v.kind === 'has' }, v, v.kind === 'ok' && /versi baru/.test(String(res.text || '')) ? { label: 'diperbarui' } : {}, { cards: res.cards || '' });
    }
    let last = null;
    for (const url of SKILL_URLS) {
      if (cancelReq) return { ok: false, kind: 'fail', msg: 'dibatalkan' };
      res = await run({ accountId: a.id, url, mode: 'skill', command: 'force', expect: expectOf(skillName, '', file.titles), uploads: [file.path], timeoutMs: TIMEOUT });
      last = res;
      const v = RC.skillVerdict(res);
      if (v.kind !== 'fail' || !v.retryUrl) return Object.assign({ ok: v.kind === 'ok' || v.kind === 'has' }, v, { cards: ((v.kind === 'fail' && absentSnap ? 'DAFTAR PLUGINS (skill tidak ketemu di sana): ' + absentSnap + ' || ' : '') + (res.cards || '')).slice(0, 900) });
    }
    const v = RC.skillVerdict(last || {});
    return Object.assign({ ok: false }, v, { cards: ((absentSnap ? 'DAFTAR PLUGINS: ' + absentSnap + ' || ' : '') + ((last && last.cards) || '')).slice(0, 900) });
  }

  // ---------- Hapus skill tertentu dari akun (v2.18) ----------
  // Membuka claude.ai/plugins di sesi tersembunyi, mencari baris dengan judul PERSIS sama dengan nama skill (maksimal 3 baris kembar), titik tiga > Delete > setujui.
  async function removeOne(a, skillName, extra, key) {
    const G = g();
    if (cancelReq) return { ok: false, kind: 'fail', label: 'dibatalkan', detail: '' };
    let res;
    try { res = await G.bait({ accountId: a.id, url: UPDATE_URL, mode: 'skill', command: 'remove', expect: expectOf(key || skillName.replace(/\s+/g, '-'), skillName, extra), timeoutMs: TIMEOUT + 60000 }); }
    catch (e) { res = { state: 'fail', text: 'why:error ' + ((e && e.message) || e) }; }
    const r = res || {}; const tx = String(r.text || '');
    if (r.error === 'busy') return { ok: false, kind: 'busy', label: 'sesi tersembunyi sibuk', detail: '' };
    if (r.error) return { ok: false, kind: 'fail', label: 'gagal', detail: String(r.error).slice(0, 120) };
    if (r.state === 'skill-removed') return { ok: true, kind: 'removed', label: 'dihapus', detail: tx.slice(0, 80) };
    if (r.state === 'skill-none') return { ok: true, kind: 'none', label: 'tidak ada di akun ini', detail: '' };
    if (r.state === 'loggedout') return { ok: false, kind: 'loggedout', label: 'belum login', detail: '' };
    return { ok: false, kind: 'fail', label: 'gagal', detail: tx.replace(/^why:/, '').slice(0, 140), cards: r.cards || '' };
  }
  const forgetInstall = (skill, accName) => {
    const o = readLog(); const e = o[skill]; if (!e) return;
    e.accounts = (e.accounts || []).filter((x) => x !== accName);
    if (e.accVer) delete e.accVer[accName];
    if (!e.accounts.length) delete o[skill];
    writeLog(o);
  };
  // v2.20: sama seperti Pasang skill: skill dipilih dari FILE (nama dibaca dari SKILL.md), dari SERVER (daftar paket), atau dari catatan "List skill".
  // Judul yang dicari = nama dari SKILL.md + nama server + nama file, persis seperti saat memasang. Akun dikerjakan satu per satu,
  // ketuk dua kali untuk menghapus, tidak jalan bila ada proyek estafet / pengecekan akun.
  function openRemove(def) {
    if (!ready()) { toast('Butuh APK terbaru.'); return; }
    if (!accounts.length) { toast('Tambahkan akun dulu.'); return; }
    def = typeof def === 'string' ? { name: def, titles: [] } : (def || {});
    let key = String(def.name || ''), extra = (def.titles || []).slice();
    const nameIn = el('input', { type: 'text', class: 'afld', value: (extra[0] || prettyName(key)), placeholder: 'judul skill di claude.ai, mis. Laporan akademik', autocomplete: 'off', spellcheck: 'false' });
    const outEl = el('pre', { class: 'rlog', text: 'Pilih file, skill dari server, atau ketik judul skill. Lalu pilih akun dan ketuk Hapus. Hanya skill dengan judul persis sama yang dihapus.' });
    let sel = accounts.filter((a) => !(a.check && a.check.state === 'loggedout')).map((a) => a.id);
    const poolEl = el('div', { class: 'rpool spool' });
    let rbusy = false, armed = false;
    const goB = el('button', { type: 'button', class: 'btn sm rb', text: 'Hapus' });
    const disarm = () => { armed = false; goB.textContent = 'Hapus'; };
    const paint = () => poolEl.replaceChildren(...accounts.map((a) => {
      const on = sel.includes(a.id); const out = a.check && a.check.state === 'loggedout';
      return el('button', { type: 'button', class: `rchip ${on ? 'on' : ''}`, 'aria-pressed': on ? 'true' : 'false', onclick: () => { if (rbusy) return; disarm(); sel = on ? sel.filter((x) => x !== a.id) : sel.concat(a.id); paint(); } },
        el('span', { class: 'rnum', text: on ? '✓' : '' }), el('span', { class: 'rnm', text: shortName(a.name) + (out ? ' (belum login)' : '') }));
    }));
    paint();
    const pick = (k, titles, shown) => { key = k; extra = titles.filter(Boolean); nameIn.value = extra[0] || prettyName(k); disarm(); outEl.textContent = shown || ('Dipilih: ' + nameIn.value); };
    const fileIn = el('input', { type: 'file', hidden: true, onchange: async (e) => {
      const f = (e.target.files || [])[0]; e.target.value = '';
      if (!f) return;
      if (!SKILL_EXT_RE.test(f.name || '')) { toast('Pilih file .skill, .zip, atau .md.', 4000); return; }
      try {
        const u8 = new Uint8Array(await f.arrayBuffer());
        const mt = await RC.skillMetaFromBytes(u8);
        pick(RC.skillNameFromFile(f.name) || '', [mt.name], `File ${f.name}: nama di SKILL.md = ${mt.name || 'tidak terbaca'}. File TIDAK diunggah, hanya dibaca namanya.`);
      } catch (err) { outEl.textContent = 'Gagal membaca file: ' + ((err && err.message) || err); }
    } });
    const fromServer = async () => {
      const P = window.Premium;
      if (!P || !P.skillList) { toast('Modul premium tidak tersedia.'); return; }
      outEl.textContent = 'Memuat daftar skill dari server...';
      const L = await P.skillList();
      if (!L.ok) { outEl.textContent = L.err || 'Gagal membaca daftar skill.'; return; }
      if (!L.skills.length) { outEl.textContent = 'Paketmu tidak memuat skill.'; return; }
      outEl.replaceChildren(el('div', { class: 'hint2', text: 'Ketuk skill yang mau dihapus dari akun:' }), ...L.skills.map((s) => el('button', { type: 'button', class: 'btn-g rb', text: `${prettyName(s.name)} (${s.file})`, onclick: async () => {
        const k = RC.skillNameFromFile(s.file) || s.name;
        pick(k, [s.name], 'Membaca nama dari file server ...');
        try { const r = await P.skillFile(s.name); if (r && r.ok) { const mt = await RC.skillMetaFromBytes(r.bytes); pick(k, [mt.name, s.name], `Dari server: ${s.file} · nama di SKILL.md = ${mt.name || 'tidak terbaca'}`); } else outEl.textContent = 'Dipilih: ' + nameIn.value + ' (file server tidak terunduh: ' + ((r && r.err) || '?') + '; pakai nama dari daftar)'; }
        catch (_) { outEl.textContent = 'Dipilih: ' + nameIn.value + ' (pakai nama dari daftar server)'; }
      } })));
    };
    const fromLog = () => {
      const log = readLog(); const names = Object.keys(log).filter((k) => (log[k].accounts || []).length).sort((a, b) => log[b].at - log[a].at);
      if (!names.length) { outEl.textContent = 'Belum ada catatan skill yang dipasang lewat aplikasi.'; return; }
      outEl.replaceChildren(el('div', { class: 'hint2', text: 'Ketuk skill dari catatan pemasangan:' }), ...names.map((n) => el('button', { type: 'button', class: 'btn-g rb', text: `${prettyName(n)} · ${log[n].accounts.map(shortName).join(', ')}`, onclick: () => pick(n, [getTitle(n)], 'Dipilih dari catatan: ' + (getTitle(n) || prettyName(n))) })));
    };
    const m = R().modal(
      el('b', { class: 'stitle', text: '🗑 Hapus skill dari akun' }),
      el('div', { class: 'rbtns sbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Pilih file .skill', onclick: () => { if (!rbusy) fileIn.click(); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Dari server', onclick: () => { if (!rbusy) fromServer(); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'List skill', onclick: () => { if (!rbusy) fromLog(); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Log proses', onclick: () => { try { window.SkillTrace.open(); } catch (_) {} } }),
      ), fileIn,
      el('div', { class: 'slabel', text: 'Judul skill di daftar Plugins claude.ai (samakan persis dengan yang tampil)' }), nameIn,
      el('div', { class: 'slabel', text: 'Pilih akun' }), poolEl,
      el('div', { class: 'hint2', text: 'Dibuka di claude.ai/plugins lewat sesi tersembunyi, sama seperti Pasang skill, tetapi yang diketuk Delete (bukan Upload new version). Hanya baris yang judulnya persis sama yang dihapus (maksimal 3 baris kembar per akun), dan dialog konfirmasi harus menyebut skill itu. Penghapusan tidak bisa dibatalkan. Setelah itu pasang ulang lewat Pasang skill.' }),
      outEl,
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Tutup', onclick: () => { cancelReq = true; try { const G = g(); G && G.cancelCheck && G.cancelCheck(); } catch (_) {} m.remove(); } }),
        goB,
      ),
    );
    nameIn.addEventListener('input', () => { if (!rbusy) { disarm(); if (extra.length && nameIn.value.trim().toLowerCase() !== String(extra[0] || '').trim().toLowerCase()) { extra = []; key = ''; } } });
    goB.onclick = async () => {
      if (rbusy) { cancelReq = true; goB.textContent = 'Membatalkan...'; try { const G = g(); G && G.cancelCheck && G.cancelCheck(); } catch (_) {} return; }
      if (busy) { toast('Pemasangan skill sedang berjalan.'); return; }
      const nm = String(nameIn.value || '').trim().toLowerCase();
      if (!/^[\p{L}\p{N}][\p{L}\p{N} ._:-]{0,59}$/u.test(nm) || !nm.replace(/[^\p{L}\p{N}]/gu, '')) { toast('Nama skill tidak valid (isi judul skill seperti yang tampil di claude.ai).', 4000); return; }
      const list = accounts.filter((a) => sel.includes(a.id));
      if (!list.length) { toast('Pilih minimal satu akun.'); return; }
      if (!armed) { armed = true; goB.textContent = `Ketuk lagi: hapus "${nm}" dari ${list.length} akun`; return; }
      if (typeof checking !== 'undefined' && checking) { toast('Sedang mengecek akun, tunggu sebentar.'); disarm(); return; }
      if (R().isRunning && R().isRunning()) { toast('Ada proyek estafet yang berjalan. Tunggu atau hentikan dulu.', 5000); disarm(); return; }
      armed = false; rbusy = true; busy = true; cancelReq = false; checking = true; goB.textContent = 'Batal';
      const logKey = key || nm.replace(/[\s_]+/g, '-');
      const lines = []; const show = () => { outEl.textContent = lines.join('\n'); };
      let okN = 0, failN = 0;
      try {
        try { await window.SkillTrace.start(`Hapus "${nm}" dari ${list.length} akun`); } catch (_) {}
        for (let i = 0; i < list.length; i++) {
          const a = list[i];
          if (cancelReq) { lines.push('Dibatalkan.'); break; }
          lines.push(`(${i + 1}/${list.length}) ${shortName(a.name)} ...`); show();
          try { window.SkillTrace.setAccount(shortName(a.name)); } catch (_) {}
          const r = await removeOne(a, nm, extra, logKey);
          lines[lines.length - 1] = `(${i + 1}/${list.length}) ${shortName(a.name)}: ${r.label}${r.detail ? ' · ' + r.detail : ''}`;
          if (r.ok) { okN++; forgetInstall(logKey, a.name); } else { failN++; if (r.cards) lines.push('   ' + String(r.cards).slice(0, 300)); }
          show();
          if (r.kind === 'busy') { lines.push('Sesi tersembunyi sedang dipakai. Berhenti.'); break; }
        }
        lines.push('', `Selesai: ${okN} akun beres, ${failN} gagal. Cek di claude.ai/plugins bahwa skill sudah hilang sebelum memasang ulang.`); show();
      } finally { rbusy = false; busy = false; checking = false; goB.textContent = 'Hapus'; try { window.SkillTrace.end(); } catch (_) {} }
    };
  }

  function open() {
    migrateLog();
    if (!ready()) { toast('Butuh APK terbaru.'); return; }
    if (!accounts.length) { toast('Tambahkan akun dulu.'); return; }
    const outEl = el('pre', { class: 'rlog', text: 'pilih file (.skill / .Zip / .md) untuk dipasang pada semua akun yang terpilih' });
    const nameEl = el('div', { class: 'hint2', text: '' });
    const titleIn = el('input', { type: 'text', class: 'afld', placeholder: 'Judul di claude.ai, mis. Laporan akademik', autocomplete: 'off', spellcheck: 'false' });
    const titleLbl = el('div', { class: 'slabel', text: 'Judul skill di daftar Plugins claude.ai (dipakai aplikasi untuk mencari; samakan persis dengan yang tampil)' });
    let chosen = null;
    const okSet = new Set();   // akun yang sudah terpasang di sesi popup ini (tidak diulang)
    const startB = el('button', { type: 'button', class: 'btn sm rb', text: 'Pasang' });
    const fileVer = () => (chosen ? (chosen.ver || RC.skillVersionFromFile(chosen.name)) : '');   // isi file menang atas nama file
    const skillOf = () => (chosen ? RC.skillNameFromFile(chosen.name) : '');
    const defTitle = () => ((chosen && chosen.titles && chosen.titles[0]) || prettyName(skillOf()));   // judul bawaan = nama di SKILL.md (itu yang tampil di claude.ai)
    // Akun terpilih yang perlu update (versi file lebih tinggi dari yang tercatat). Tombol berubah jadi "Update" kalau ada.
    const updList = () => (chosen ? accounts.filter((a) => pool.includes(a.id) && !okSet.has(a.id) && needsUpdate(skillOf(), a.name, fileVer())) : []);
    const skipList = () => (chosen ? accounts.filter((a) => pool.includes(a.id) && !okSet.has(a.id) && decide(skillOf(), a.name, fileVer()).act === 'skip') : []);
    const syncBtn = () => { if (!busy) startB.textContent = updList().length ? 'Update' : 'Pasang'; };
    const describe = () => {
      if (chosen && document.activeElement !== titleIn && !titleIn.dataset.k) { titleIn.value = getTitle(skillOf()) || defTitle(); titleIn.dataset.k = skillOf(); }
      if (chosen && titleIn.dataset.k !== skillOf()) { titleIn.value = getTitle(skillOf()) || defTitle(); titleIn.dataset.k = skillOf(); }
      const e = chosen ? readLog()[skillOf()] : null;
      const have = e && e.accVer ? [...new Set(accounts.filter((a) => pool.includes(a.id)).map((a) => (e.accVer || {})[a.name]).filter(Boolean))].join(', ') : '';
      nameEl.textContent = chosen
        ? `${chosen.name} · ${(chosen.size / 1048576).toFixed(1)} MB · nama skill: ${prettyName(skillOf()) || '?'} · versi file: ${fileVer() || 'tidak terdeteksi'}${have ? ' · terpasang: ' + have : ''}${(readLog()[skillOf()] || {}).file ? ' · file terakhir: ' + readLog()[skillOf()].file : ''}${updList().length ? ' · akan diperbarui (Upload new version)' : ''}${!updList().length && skipList().length ? ' · akan dibatalkan: versi sama/lebih lama' : ''}`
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
      try { if (chosen && chosen.name !== f.name) await dropFile(); chosen = await saveFile(f); okSet.clear(); describe(); if (chosen.name !== String(f.name || '').trim().replace(/\s+/g, '-')) toast(`Nama file disesuaikan dengan isi: ${chosen.name}`, 4500); }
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
    describe();
    R().fs.list(SKILL_DIR).then(async (l) => { const f = (l || []).find((x) => SKILL_EXT_RE.test(x.path)); if (f && !chosen) { chosen = { path: SKILL_DIR + '/' + f.path, name: f.path, size: f.size || 0 }; describe(); try { const u8 = await readSaved(chosen.path); const mt = u8 ? await RC.skillMetaFromBytes(u8) : null; const v = u8 ? ((await RC.skillVersionFromBytes(u8)) || (mt && mt.version) || '') : ''; if (chosen) { if (v) chosen.ver = v; if (mt && mt.name) chosen.titles = [mt.name]; describe(); } } catch (_) {} } }).catch(() => {});
    const showList = () => {
      const log = readLog(); const names = Object.keys(log).filter((k) => (log[k].accounts || []).length).sort((a, b) => log[b].at - log[a].at);
      const fmt = (t) => { const d = new Date(t); const p2 = (n) => String(n).padStart(2, '0'); return `${p2(d.getDate())}/${p2(d.getMonth() + 1)} ${p2(d.getHours())}.${p2(d.getMinutes())}`; };
      const lines = names.length
        ? names.map((n) => `• ${prettyName(n)}\n   ${fmt(log[n].at)} · ${log[n].accounts.map((x) => shortName(x) + ((log[n].accVer || {})[x] ? ' v' + log[n].accVer[x] : '')).join(', ')}`)
        : ['Belum ada catatan. Skill yang berhasil dipasang lewat aplikasi ini akan tercatat di sini.'];
      outEl.textContent = 'Skill yang pernah dipasang lewat aplikasi:\n\n' + lines.join('\n');
    };
    const m = R().modal(
      el('b', { class: 'stitle', text: '🧩 Pasang skill ke akun' }),
      el('div', { class: 'rbtns sbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Pilih file .skill', onclick: () => fileIn.click() }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Buang file', onclick: async () => { if (busy) return; await dropFile(); okSet.clear(); toast('File sementara dihapus.'); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'List skill', onclick: showList }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Log proses', onclick: () => { try { window.SkillTrace.open(); } catch (_) {} } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Hapus skill', onclick: () => { if (busy) return; openRemove({ name: skillOf() || '', titles: (chosen && chosen.titles) || [] }); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Reset catatan', onclick: () => {
          if (busy) return;
          if (!chosen) { toast('Pilih file dulu supaya nama skill diketahui.'); return; }
          const o = readLog(); delete o[skillOf()]; writeLog(o); okSet.clear(); describe(); toast('Catatan skill ' + (skillOf() || '?') + ' dihapus.');
        } }),
      ), fileIn, nameEl, titleLbl, titleIn,
      el('div', { class: 'slabel', text: 'Pilih akun (akun yang belum login akan di lewati)' }), poolEl,
      el('div', { class: 'hint2', text: 'Dipasang lewat claude.ai/plugins/new/upload (cadangan: claude.ai/plugins > Add > Upload plugin). Skill butuh Code execution menyala di tiap akun (tidak diubah aplikasi). Aplikasi mencatat nama file terakhir yang terpasang dan membandingkan versinya dengan file baru: versi sama atau lebih lama dibatalkan (kecuali pemasangan pertama di akun itu). Versi lebih tinggi: aplikasi membuka claude.ai/plugins, ketuk Upload new version, jatuhkan file, setujui konfirmasi (tanpa menghapus skill lama). Kalau claude.ai sudah punya skill itu tetapi aplikasi belum punya catatan, update dijalankan juga. Tombol Reset catatan menghapus catatan skill ini (mis. skill dihapus manual di claude.ai).' }),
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
      const skillName = RC.skillNameFromFile(chosen.name);
      if (!skillName) { toast('Nama skill tidak terbaca dari nama file.', 4000); return; }
      setTitle(skillName, titleIn.value || prettyName(skillName));
      const ver = fileVer();
      // v2.10: bandingkan nama file baru dengan catatan; akun yang versinya sama/lebih lama dibatalkan
      const skipSet = new Set(); const skipLines = [];
      for (const a of list) { const d = decide(skillName, a.name, ver); if (d.act === 'skip') { skipSet.add(a.id); skipLines.push(`${shortName(a.name)}: dibatalkan, ${d.why}`); } }
      if (skipSet.size === list.length) { outEl.textContent = 'Pemasangan dibatalkan.\n' + skipLines.join('\n') + '\n\nGunakan file dengan nomor versi lebih tinggi, atau ketuk Reset catatan bila skill sudah dihapus manual di claude.ai.'; toast('Dibatalkan: versi file sama atau lebih lama.', 5000); return; }
      busy = true; cancelReq = false; checking = true; startB.textContent = 'Batal';
      const lines = skipLines.slice();
      const show = () => { outEl.textContent = lines.join('\n'); };
      try {
        try { await window.SkillTrace.start(`Pasang ${chosen.name} (versi ${ver || '?'}) ke ${list.length} akun`); } catch (_) {}
        skipLines.forEach((l) => tr('info', l));
        for (let i = 0; i < list.length; i++) {
          const a = list[i];
          if (skipSet.has(a.id)) continue;
          if (cancelReq) { lines.push('Dibatalkan.'); break; }
          lines.push(`(${i + 1}/${list.length}) ${shortName(a.name)} ...`); show();
          const r = await installOne(a, chosen, skillName);
          lines[lines.length - 1] = `(${i + 1}/${list.length}) ${shortName(a.name)}: ${r.label}${ver && r.ok && r.kind !== 'has' ? ' v' + ver : ''}${r.kind === 'has' ? ' (versi belum diperbarui; ketuk Reset catatan lalu Pasang lagi bila perlu)' : ''}${r.detail ? ' · ' + r.detail : ''}`;
          if (r.ok) { okSet.add(a.id); noteInstall(skillName, a.name, ver, chosen.name, r.kind === 'has'); }
          if (!r.ok && r.cards) lines.push('   ' + String(r.cards).slice(0, 900));
          show();
          if (r.kind === 'busy') { lines.push('Sesi tersembunyi sedang dipakai. Berhenti.'); break; }
        }
        const allOk = accounts.filter((a) => pool.includes(a.id)).every((a) => okSet.has(a.id) || skipSet.has(a.id));
        if (allOk && !cancelReq) { await dropFile(); lines.push('', 'Semua akun terpasang. File sementara dihapus dari penyimpanan aplikasi.'); }
        else lines.push('', `Terpasang ${okSet.size}/${pool.length} akun. File sementara disimpan supaya bisa diulang untuk akun yang gagal (ketuk Pasang lagi), atau pasang manual lewat Plugins > Add > Upload plugin.`);
        if (okSet.size) lines.push('', `Cek hasil: di chat baru akun itu kirim "jalankan: cat /mnt/skills/user/${skillName}/VERSION" (harus ${ver || 'versi file'}). Kalau masih lama, buka claude.ai/plugins dan periksa apakah ada dua skill ${skillName} (hapus yang lama), lalu ketuk Reset catatan dan Pasang lagi.`);
        show();
      } finally { busy = false; checking = false; describe(); try { window.SkillTrace.end(); } catch (_) {} }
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
    migrateLog();
    const L = await P.skillList();
    if (!L.ok) return info(L.err || 'Gagal membaca daftar skill.', !L.unsupported);
    // Akun yang masih perlu dikerjakan untuk tiap skill (belum tercatat terpasang, atau versinya lebih lama)
    const todo = [];
    for (const s of L.skills) {
      const name = RC.skillNameFromFile(s.file) || s.name;
      const e = readLog()[name];
      // Nama file dari server bisa kasar ("shirovideo-v2.skill"): pakai versi isi file yang sudah dibaca untuk nama yang sama (masih segar), bila ada
      const cached = e && e.srvFile === s.file && e.srvVer && !probeDue(e) ? e.srvVer : '';
      const ver = cached || RC.skillVersionFromFile(s.file);
      const list = [];
      for (const a of accounts) {
        if (a.check && a.check.state === 'loggedout') continue;
        const d = RC.skillDecide(e, a.name, ver);
        if (d.act !== 'skip') list.push({ a, upd: d.act === 'update' });
      }
      if (list.length) todo.push({ s, name, ver, list });
      else if ((!ver || !/\./.test(ver)) && probeDue(e)) {
        // Nama file tanpa versi desimal (mis. "shirovideo-v2.skill") tidak bisa dibandingkan dengan benar: unduh dan baca VERSION di dalamnya
        const all = accounts.filter((a) => !(a.check && a.check.state === 'loggedout')).map((a) => ({ a, upd: true }));
        if (all.length) todo.push({ s, name, ver, list: all, probe: true });
      }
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
    try { await window.SkillTrace.start('Pasang otomatis dari paket'); } catch (_) {}
    for (const t of todo) tr('info', `Rencana: ${t.name} v${t.ver || '?'}`, { akun: t.list.map((x) => `${x.a.name}${x.upd ? ' (update)' : ''}`), probe: !!t.probe });
    closeB.onclick = () => {
      if (busy) { cancelReq = true; closeB.textContent = 'Membatalkan...'; try { const G = g(); G && G.cancelCheck && G.cancelCheck(); } catch (_) { /* abaikan */ } return; }
      m.remove();
    };
    try {
      outer: for (const t of todo) {
        if (cancelReq) break;
        lines.push(`${prettyName(t.name)}${t.ver ? ' v' + t.ver : ''}: mengunduh...`); show();
        const r = await P.skillFile(t.s.name);
        if (!r.ok) { lines[lines.length - 1] = `${t.name}: gagal mengunduh (${r.err})`; fails += t.list.length; show(); continue; }
        // Versi dari ISI file menang atas nama file. Putuskan ulang per akun dengan versi itu.
        const real = (await RC.skillVersionFromBytes(r.bytes)) || (await RC.skillMetaFromBytes(r.bytes)).version;
        if (real) t.ver = real;
        lines[lines.length - 1] = `${t.name}${t.ver ? ' v' + t.ver : ''}: terunduh${real && real !== RC.skillVersionFromFile(r.file) ? ' (versi dibaca dari isi file; nama file: ' + r.file + ')' : ''}`;
        if (t.probe) markProbe(t.name);
        if (real && real !== RC.skillVersionFromFile(r.file)) lines.push(`  nama file server ${r.file} dicatat sebagai ${canonFile(t.name, real)}`);
        t.list = t.list.filter((it) => { const d = RC.skillDecide(readLog()[t.name], it.a.name, t.ver); it.upd = d.act === 'update'; return d.act !== 'skip'; });
        if (!t.list.length) { lines.push(`  semua akun sudah v${t.ver || '?'} atau lebih baru`); show(); continue; }
        const saved = await saveFile(new File([r.bytes], r.file, { type: 'application/octet-stream' }));
        saved.titles = Array.from(new Set((saved.titles || []).concat([t.s.name]).filter(Boolean)));   // v2.20: nama dari server + dari SKILL.md ikut dicari di claude.ai
        let allOk = true;
        for (let i = 0; i < t.list.length; i++) {
          if (cancelReq) { allOk = false; break; }
          const { a, upd } = t.list[i];
          lines.push(`  (${i + 1}/${t.list.length}) ${shortName(a.name)} ...`); show();
          const res = await installOne(a, saved, t.name);
          lines[lines.length - 1] = `  (${i + 1}/${t.list.length}) ${shortName(a.name)}: ${res.label}${res.detail ? ' · ' + res.detail : ''}`;
          if (res.ok) { noteInstall(t.name, a.name, t.ver, canonFile(t.name, t.ver) || t.s.file, res.kind === 'has'); noteServer(t.name, t.s.file, real); done++; } else { allOk = false; fails++; if (res.cards) lines.push('     ' + String(res.cards).slice(0, 200)); }
          show();
          if (res.kind === 'busy') { lines.push('Sesi tersembunyi sedang dipakai. Berhenti.'); allOk = false; await R().fs.del(saved.path).catch(() => {}); break outer; }
        }
        if (allOk) await R().fs.del(saved.path).catch(() => {});   // file sementara dihapus kalau semua akun beres
        else lines.push('  File disimpan sementara. Ketuk Pasang skill lagi untuk mengulang akun yang gagal.');
      }
      lines.push('', cancelReq ? 'Dibatalkan.' : fails ? `Selesai: ${done} terpasang, ${fails} gagal. Ketuk Pasang skill di Control > Premium untuk mengulang.` : `Selesai: ${done} pemasangan berhasil.`);
      show();
    } finally { busy = false; checking = false; closeB.textContent = 'Tutup'; try { window.SkillTrace.end(); } catch (_) {} }
    return { started: true, ok: !fails && !cancelReq, msg: '' };
  }
  window.SkillPush = { open, auto, installOne, saveFile, openRemove };
})();
