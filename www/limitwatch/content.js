// Pembaca halaman claude.ai (ekstensi limitwatch). Berjalan di dalam halaman claude.ai milik sesi GeckoView aplikasi.
// Tugasnya:
//   1. Melaporkan status halaman ke aplikasi: limit, busy, resume, idle, loggedout (pesan "pageState").
//   2. Mengisi email di halaman login dan mengirim command Continue (pesan "loginHelp" / "commandDone").
//   3. Pancingan di sesi tersembunyi: mode "send" (kirim "Hi"), "verify" (baca status chat pancingan), "delete" (hapus chat pancingan), "continue" (kirim command).
//      Hasilnya dikirim sebagai "baitResult". Kalau gagal, teksnya berbentuk "why:kode detail".
// Kata-kata deteksi ada di bagian atas (LIMIT_RE, RESUME_BTN_RE). Ubah di sini kalau tampilan claude.ai berubah.
(() => {
  'use strict';
  if (window.__limitwatch) return;
  window.__limitwatch = true;

  const LIMIT_RE = /out of (free )?messages|usage limit|limit (will )?reset|kehabisan pesan|batas penggunaan|upgrade to keep chatting|keep chatting with claude pro|free messages return|keep going now with pro|free usage ran out|usage ran out|hit your [^\n]{0,40}limit/i;
  // Potongan teks yang mungkin bagian dari banner limit (teks banner sering terpecah per elemen, mis. link "messages")
  const FRAG_RE = /out of|usage|limit|upgrade|chatting|return|ran out|free|kehabisan|batas/i;
  const RESUME_BTN_RE = /^(continue|try again|retry|lanjutkan|coba lagi)$/i;
  const CHALLENGE_RE = /just a moment|attention required|verify you are human|checking your browser|performing security verification/i;
  const SEND_LABEL_RE = /^(send|send message|submit|kirim|kirim pesan)/i;
  const STOP_LABEL_RE = /^(stop|stop response|stop generating|berhenti|hentikan)/i;
  // Teks status yang berdiri sendiri saat Claude bekerja ("Working on it", "Run a command"). "Ran 5 commands" (sudah selesai) sengaja tidak cocok.
  const BUSY_TEXT_RE = /^(working on it|thinking|run(ning)? (a |\d+ )?commands?|sedang bekerja|sedang berpikir|menjalankan perintah)\s*(\.{2,}|…)?$/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastSendErr = '';
  let lastSendDiag = '';   // keadaan tombol kirim saat gagal terkirim (ikut di pesan galat)
  // Fase kerja sekarang: dilaporkan ke aplikasi tiap berganti, dan ikut di detak jantung (hb) supaya terlihat macet di mana
  let PHASE = 'mulai';
  const phase = (p) => { PHASE = p; try { browser.runtime.sendMessage({ type: 'phase', p }).catch(() => {}); } catch (_) {} };
  const send = async (m) => {
    try {
      // Jawaban aplikasi yang tidak pernah datang tidak boleh menggantung selamanya: 60 detik lalu dianggap gagal (dan tercatat)
      let r = await Promise.race([
        browser.runtime.sendMessage(m),
        new Promise((res) => setTimeout(() => res({ __timeout: true }), 60000)),
      ]);
      if (r && r.__timeout) { lastSendErr = 'timeout-' + (m && m.type); return null; }
      if (typeof r === 'string') { try { r = JSON.parse(r); } catch (_) {} }   // aplikasi menjawab berupa teks JSON
      return r;
    } catch (e) { lastSendErr = String((e && e.message) || e); return null; }
  };
  // Sesi tersembunyi tidak punya layar, jadi ukuran elemen bisa 0. Jangan pakai ukuran: cukup cek tidak di-hide lewat CSS.
  const vis = (e) => {
    if (!e || !e.isConnected) return false;
    try {
      if (typeof e.checkVisibility === 'function') return e.checkVisibility({ visibilityProperty: true });
      const cs = getComputedStyle(e);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    } catch (_) { return true; }
  };
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const labelOf = (b) => (b.getAttribute('aria-label') || txt(b) || '').trim();

  function click(e) {
    try {
      e.focus && e.focus();
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        e.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
      }
    } catch (_) { try { e.click(); } catch (__) { /* abaikan */ } }
  }

  // ---------- Elemen halaman ----------
  function composer() {
    // Urutan prioritas: ProseMirror, textbox, contenteditable lain, textarea. Dalam satu tingkat, yang di dalam form/fieldset dipilih dulu
    // (setelah lampiran dipasang, ada elemen editable lain di halaman yang bukan kolom chat).
    const sels = ['div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'div[contenteditable="true"]', 'textarea'];
    for (const sel of sels) {
      const c = [...document.querySelectorAll(sel)].filter((e) => vis(e) && !e.closest('[role="dialog"]'));
      if (c.length) return c.find((e) => e.closest('form, fieldset')) || c[0];
    }
    return null;
  }
  // textContent, bukan innerText: innerText bergantung pada layout dan terpotong di sesi tersembunyi (teks 27 ribu karakter terbaca ~5 ribu padahal sudah masuk semua)
  const composerText = (c) => (c ? (c.value !== undefined ? c.value : c.textContent || c.innerText || '') : '').replace(/​/g, '').trim();

  function buttons() { return [...document.querySelectorAll('button, [role="button"]')].filter(vis); }
  // Tombol kirim: dikenali dari label atau data-testid. Tombol yang masih nonaktif (mis. lampiran belum selesai diunggah) tidak dihitung.
  const isOff = (b) => b.disabled || b.getAttribute('aria-disabled') === 'true' || b.getAttribute('data-disabled') === 'true';
  const sendBtnAny = () => buttons().find((b) => SEND_LABEL_RE.test(labelOf(b)) || /send/i.test(b.getAttribute('data-testid') || ''));
  const sendBtn = () => { const b = sendBtnAny(); return b && !isOff(b) ? b : null; };
  const stopBtn = () => buttons().find((b) => STOP_LABEL_RE.test(labelOf(b)));
  const resumeBtn = () => buttons().find((b) => RESUME_BTN_RE.test(txt(b)));

  const isChallenge = () => CHALLENGE_RE.test((document.title || '') + ' ' + ((document.body && document.body.innerText) || '').slice(0, 700));

  function isLoggedOut() {
    if (composer()) return false;
    if (/^\/(login|logout|signup|onboarding)/.test(location.pathname)) return true;
    if ([...document.querySelectorAll('input[type="email"]')].some(vis)) return true;
    return buttons().some((b) => /^continue with (google|email|apple|sso)/i.test(txt(b)));
  }

  // Banner / popup limit. Cocokkan teks gabungan elemen (bukan per node teks), karena banner terpecah:
  // "You are out of free " + <a>messages</a> + " until 5:20 AM". Teks di dalam pesan chat diabaikan.
  const CHAT_SEL = '[data-testid="user-message"], [class*="font-claude-message"], [class*="font-claude-response"], [class*="font-user-message"], [data-is-streaming]';
  const HAS_TIME = /\d{1,2}[:.]\d{2}/;
  function limitText() {
    if (!document.body) return '';
    if (!LIMIT_RE.test(document.body.textContent || '')) return '';
    const found = [];
    const seen = new Set();
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const v = n.nodeValue;
      if (!v || v.length > 300 || !FRAG_RE.test(v)) continue;
      let e = n.parentElement;
      if (!e || !vis(e)) continue;
      for (let i = 0; i < 5 && e; i++, e = e.parentElement) {
        const t = txt(e);
        if (t.length > 300) break;
        if (!LIMIT_RE.test(t)) continue;
        if (seen.has(e)) break;
        seen.add(e);
        if (!e.closest(CHAT_SEL)) found.push(t);
        break;
      }
    }
    if (!found.length) return '';
    // utamakan teks yang memuat jam reset (banner dan popup bisa muncul bersamaan)
    return (found.find((t) => HAS_TIME.test(t)) || found[0]).slice(0, 300);
  }

  function hasBusyText() {
    if (!document.body) return false;
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const v = (n.nodeValue || '').trim();
      if (v.length > 0 && v.length < 30 && BUSY_TEXT_RE.test(v) && vis(n.parentElement)) return true;
    }
    return false;
  }

  const hasMessages = () => !!document.querySelector('[data-testid="user-message"], [class*="font-claude-message"], [class*="font-claude-response"], [data-test-render-count]');

  function readState() {
    const lt = limitText();
    // Tombol Continue / Try again terlihat dan teks limit tanpa jam reset (mis. "Paused when your free usage ran out"): sudah bisa dilanjutkan
    if (lt && !(HAS_TIME.test(lt) || !resumeBtn())) return { state: 'resume', text: '' };
    if (lt) return { state: 'limit', text: lt };
    if (isLoggedOut()) return { state: 'loggedout', text: '' };
    if (stopBtn() || hasBusyText()) return { state: 'busy', text: '' };
    if (resumeBtn()) return { state: 'resume', text: '' };
    // Di chat yang sudah ada, "free" baru pasti kalau pesan chat sudah tampil dan tidak ada tanda limit. Kolom chat saja belum cukup.
    if (composer()) return (/^\/chat\//.test(location.pathname) && !hasMessages()) ? { state: 'unknown', text: '' } : { state: 'idle', text: '' };
    return { state: 'unknown', text: '' };
  }

  // ---------- Mengisi dan mengirim ----------
  function setValue(el, value) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    el.focus();
    try {
      const sel = window.getSelection();
      const r = document.createRange();
      r.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(r);
      if (!document.execCommand('insertText', false, value)) throw new Error('execCommand');
    } catch (_) {
      const para = document.createElement('p');   // struktur yang dipakai kolom chat (ProseMirror): <p>teks</p>
      para.textContent = value;
      el.replaceChildren(para);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
    }
  }

  // Batas tunggu lampiran: 60 menit untuk SEMUA lampiran terpasang dan selesai diunggah (unggahan besar / jaringan lambat).
  const ATTACH_WAIT_MS = 60 * 60 * 1000;   // batas satu tunggu lampiran (tombol kirim, kartu, progres unggah)
  const ATTACH_TOTAL_MS = 60 * 60 * 1000;  // batas SEMUA pemasangan lampiran (semua gelombang). Hanya batas gagal: begitu siap langsung lanjut.
  async function waitFor(fn, ms, step = 200) {
    const end = Date.now() + ms;
    let lastPing = 0;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      // Tunggu panjang: kabari aplikasi tiap 30 detik, supaya tidak dianggap diam (why:silent setelah 4 menit tanpa kabar)
      if (ms > 60000 && Date.now() - lastPing > 30000) { lastPing = Date.now(); send({ type: 'ping' }); }
      await sleep(step);
    }
  }

  // ---------- Status mengunggah ----------
  // claude.ai menulis "Uploading..." di kartu lampiran dan "Uploading 8s" di bawah pesan yang sudah dikirim. Selama itu chat BELUM
  // terbentuk di server: jangan dianggap gagal, dan aplikasi tidak menghitung waktunya ke batas sesi (pesan 'upload').
  const UPLOAD_MAX_MS = 60 * 60 * 1000;
  // Batas MACET (bukan batas total): unggahan kecil yang tidak selesai dalam beberapa menit dianggap tersangkut di server claude.ai.
  // 4 menit + 90 detik per MB (tertinggi 25 menit). 3 png + 1 txt kecil = sekitar 5 menit, bukan 60 menit.
  let UPLOAD_BYTES = 0;
  const upStallMs = () => Math.min(25 * 60 * 1000, 4 * 60 * 1000 + 90 * 1000 * (UPLOAD_BYTES / 1048576));
  const upStallTxt = () => Math.round(upStallMs() / 60000) + ' menit';
  // Sinyal yang membuat halaman dianggap \"masih mengunggah\" (untuk log: apa persisnya yang menahan)
  const upSignals = () => `teks=${uploadingText() || '-'} progressbar=${document.querySelectorAll('[role=\"progressbar\"]').length} loading=${document.querySelectorAll('[data-testid*=\"upload\" i][data-state=\"loading\"]').length}`;
  const UPLOAD_TEXT_RE = /^(uploading|mengunggah|sedang mengunggah)( files?| attachments?| lampiran)?\s*(\.{2,}|…)?\s*(\d+\s*(h|j|m|s|d|mnt)\s*)*$/i;
  const UPLOAD_SKIP = '[contenteditable="true"], textarea, [data-testid="user-message"], [class*="font-claude-message"], [class*="font-claude-response"]';
  function uploadingText() {
    for (const e of document.querySelectorAll('div, span, p')) {
      if (e.childElementCount > 2) continue;
      const t = (e.textContent || '').trim();
      if (!t || t.length > 40 || !UPLOAD_TEXT_RE.test(t) || !vis(e) || e.closest(UPLOAD_SKIP)) continue;
      return t;
    }
    return '';
  }
  const isUploading = () => uploadingText() || (document.querySelector('[data-testid*="upload" i][data-state="loading"]') ? 'loading' : '');
  const attachIdle = () => !document.querySelector('[role="progressbar"], [data-testid*="upload" i][data-state="loading"]') && !uploadingText();
  const logUp = (ev, data) => { send({ type: 'log', ev, data: data || {} }); };
  let UP = null;   // sesi unggah yang sedang dihitung: { t0, stage, n, timer }
  const upSecs = () => Math.round((Date.now() - UP.t0) / 1000);
  function uploadBegin(stage) {
    if (UP) return;
    UP = { t0: Date.now(), stage, n: 0 };
    upErrSeen = '';
    send({ type: 'upload', on: true });
    logUp('unggah-mulai', { tahap: stage });
    UP.timer = setInterval(() => {
      send({ type: 'upload', on: true });
      if (++UP.n % 3 === 0) logUp('unggah-jalan', { tahap: UP.stage, detik: upSecs(), batasDetik: Math.round(upStallMs() / 1000), status: uploadingText() || 'memproses lampiran', sinyal: upSignals() });
    }, 10000);
  }
  function uploadEnd(hasil) {
    if (!UP) return;
    clearInterval(UP.timer);
    send({ type: 'upload', on: false });
    logUp('unggah-selesai', { tahap: UP.stage, detik: upSecs(), hasil: hasil || 'selesai' });
    UP = null;
  }
  async function waitUploadDone(stage) {
    if (!isUploading()) return true;
    uploadBegin(stage);
    const end = Date.now() + upStallMs();
    let quiet = 0;   // harus hilang dua kali berturut-turut: teksnya bisa berkedip saat halaman digambar ulang
    while (quiet < 2 && Date.now() < end) {
      await sleep(1000);
      quiet = isUploading() ? 0 : quiet + 1;
    }
    uploadEnd(quiet >= 2 ? 'selesai' : 'macet lebih dari ' + upStallTxt());
    return quiet >= 2;
  }

  // ---------- Pemberitahuan / popup di halaman chat ----------
  // Semua banner, toast, dan dialog yang muncul dicatat ke log ('notif'). Yang ditutup otomatis HANYA popup informasi (tombol "Got it",
  // "Not now", dan sejenisnya). Persetujuan, izin, hapus, dan upgrade tidak pernah diklik.
  // Peringatan "Use caution before running this prompt" hanya dicatat: isi kolom chat ditulis aplikasi sendiri, jadi pengiriman diteruskan.
  const NOTICE_SEL = '[role="alert"], [role="status"], [role="alertdialog"], [role="dialog"], [data-sonner-toast], [class*="toast" i]';
  const CAUTION_RE = /^use caution before running this prompt/i;
  const UPLOAD_ERR_RE = /upload(ing)? (has )?failed|failed to upload|could ?n[o'’]t upload|unable to upload|too many files|maximum (number of )?(files|attachments)|at most \d+ attachments|upload of .{1,120} (timed out|was interrupted)|files? can[’'`]?t be sent|gagal (meng)?unggah/i;
  let upErrSeen = '';   // galat unggah terakhir: popup-nya langsung ditutup scanNotices, jadi teksnya disimpan
  const DISMISS_RE = /^(got it|close|dismiss|not now|maybe later|no thanks|mengerti|tutup|nanti saja|lain kali)$/i;
  const KEEP_RE = /delete|hapus|terms|privacy|consent|permission|allow|izin|ketentuan|privasi|setuju/i;
  const seenNotice = new Set();
  function notices() {
    const out = [...document.querySelectorAll(NOTICE_SEL)];
    for (const e of document.querySelectorAll('div, p, span')) if (e.childElementCount <= 2 && CAUTION_RE.test((e.textContent || '').trim())) out.push(e);
    return out.filter((e) => vis(e) && !e.closest(UPLOAD_SKIP));
  }
  const uploadError = () => notices().map(txt).find((t) => t.length < 300 && UPLOAD_ERR_RE.test(t)) || '';
  function scanNotices() {
    for (const e of notices()) {
      const t = txt(e).slice(0, 200);
      if (!t || UPLOAD_TEXT_RE.test(t)) continue;
      const dialog = /dialog$/.test(e.getAttribute('role') || '');
      if (UPLOAD_ERR_RE.test(t)) upErrSeen = t;
      if (!seenNotice.has(t)) { seenNotice.add(t); logUp('notif', { jenis: CAUTION_RE.test(t) ? 'peringatan-prompt' : dialog ? 'dialog' : 'pesan', teks: t }); }
      if (!dialog || KEEP_RE.test(txt(e))) continue;
      const b = [...e.querySelectorAll('button')].find((x) => vis(x) && DISMISS_RE.test(labelOf(x)));
      if (b) { click(b); logUp('notif-ditutup', { teks: t.slice(0, 80), tombol: labelOf(b) }); }
    }
  }
  // claude.ai menyimpan draf: lampiran dari percobaan yang gagal muncul lagi di chat baru dan menumpuk. Buang dulu sebelum memasang.
  // Tombol hapus pada kartu lampiran di kotak kolom chat (satu tombol = satu kartu)
  function draftButtons() {
    let box = composer();
    for (let up = 0; box && up < 6; up++) {
      box = box.parentElement;
      if (!box || box === document.body || box.tagName === 'MAIN') break;
      const b = [...box.querySelectorAll('button')].filter((x) => /^(remove|hapus)\b/i.test(x.getAttribute('aria-label') || ''));
      if (b.length) return b;
    }
    return [];
  }
  async function clearDraftFiles() {
    let n = 0;
    for (let i = 0; i < 25; i++) {
      const b = draftButtons()[0];
      if (!b) break;
      click(b); n++;
      await sleep(250);
    }
    if (n) logUp('draf-dibersihkan', { lampiran: n });
  }

  // Isi kolom chat lalu kirim. Hasil: kode kegagalan ('' = terkirim).
  // hasAttach = ada lampiran yang baru dipasang: tombol kirim di claude.ai nonaktif sampai lampiran selesai diproses server,
  // jadi tombolnya ditunggu jauh lebih lama (bukan 3 detik) sebelum dianggap tidak ada.
  async function typeAndSend(text, hasAttach = false) {
    phase('kirim:tunggu-composer');
    const c = await waitFor(composer, 25000);
    if (!c) return 'no-composer';
    phase('kirim:ketik');
    c.focus();
    // Bandingkan tanpa beda spasi/newline: innerText ProseMirror menggandakan baris (<p>), jadi "a\nb" menjadi "a\n\nb".
    // Teks panjang dengan lampiran butuh waktu diproses editor: tunggu sampai 12 detik, bukan 0,2 detik.
    const norm = (t) => String(t || '').replace(/\s+/g, '');
    const probe = norm(text).slice(0, 20);
    const probeEnd = norm(text).slice(-20);
    const inserted = () => { const v = norm(composerText(composer())); return v.includes(probe) && v.includes(probeEnd); };
    const pasteText = (el, value) => {   // cara cadangan: tempel lewat event paste (jalur yang dipakai ProseMirror untuk teks besar)
      el.focus();
      try { const sel = window.getSelection(); const r = document.createRange(); r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r); } catch (_) {}   // ganti isi lama, jangan menambah
      const dt = new DataTransfer();
      dt.setData('text/plain', value);
      let ev;
      try { ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }); } catch (_) { ev = new Event('paste', { bubbles: true, cancelable: true }); }
      try { if (!ev.clipboardData) Object.defineProperty(ev, 'clipboardData', { value: dt }); } catch (_) {}
      el.dispatchEvent(ev);
    };
    // Teks besar sekali masuk hanya terisi sebagian (log: 6019/27658), jadi diisi per potongan di akhir isi kolom.
    // Tiap potongan dicek tumbuh dulu sebelum lanjut; potongan yang macet diulang sekali.
    const lenNow = () => norm(composerText(composer())).length;
    const total = norm(text).length;
    const chunks = [];
    for (let i = 0; i < text.length;) {
      let j = Math.min(i + 2500, text.length);
      if (j < text.length) { const nl = text.lastIndexOf('\n', j); if (nl > i + 500) j = nl + 1; }
      chunks.push(text.slice(i, j));
      i = j;
    }
    const putChunk = (el, part, first) => {
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') { setValue(el, first ? part : el.value + part); return; }
      el.focus();
      try {
        const sel = window.getSelection();
        const r = document.createRange();
        r.selectNodeContents(el);
        if (!first) r.collapse(false);   // akhir isi: potongan ditambahkan, bukan menimpa
        sel.removeAllRanges();
        sel.addRange(r);
        if (!document.execCommand('insertText', false, part)) throw new Error('execCommand');
      } catch (_) { pasteText(el, first ? part : composerText(el) + part); }
    };
    let ok = false;
    if (chunks.length === 1) {
      setValue(c, text);
      ok = !!(await waitFor(inserted, 4000, 200));
    } else {
      let good = true;
      for (let k = 0; k < chunks.length && good; k++) {
        const before = lenNow();
        const want = norm(chunks[k]).length;
        for (let tr = 0; tr < 2; tr++) {
          putChunk(composer() || c, chunks[k], k === 0);
          if (await waitFor(() => lenNow() >= (k === 0 ? 0 : before) + want * 0.98, 6000, 100)) break;
          if (tr === 1) good = false;
        }
        await sleep(30);
      }
      ok = good && !!(await waitFor(() => lenNow() >= total * 0.98 && inserted(), 5000, 200));
    }
    if (!ok && text.length > 3000) {
      // Log: editor berhenti menerima teks di ~5-6 ribu karakter walau lampiran sudah beres dan waktu cukup. Jalur cadangan: teks panjang
      // dipasang sebagai lampiran instruksi.txt (seperti yang dilakukan claude.ai sendiri untuk tempelan panjang), pesannya cuma baris pertama + rujukan.
      phase('kirim:teks-jadi-lampiran');
      const cc = composer() || c;
      if (cc.tagName === 'TEXTAREA' || cc.tagName === 'INPUT') setValue(cc, '');
      else {
        cc.focus();
        try { const sel = window.getSelection(); const r = document.createRange(); r.selectNodeContents(cc); sel.removeAllRanges(); sel.addRange(r); document.execCommand('delete'); } catch (_) {}
      }
      const aerr = await attachFiles([new File([text], 'instruksi.txt', { type: 'text/plain' })]);
      if (aerr) { lastSendDiag = 'instruksi.txt=' + aerr; return 'text-not-inserted'; }
      hasAttach = true;
      const first = text.trim().split('\n')[0].slice(0, 300);
      const short = `${first}\n\n(Instruksi lengkap ada di lampiran instruksi.txt. Baca seluruh isinya, lalu kerjakan persis seperti tertulis di sana.)`;
      setValue(composer() || c, short);
      ok = !!(await waitFor(() => norm(composerText(composer())).includes(norm(short).slice(0, 20)), 5000, 200));
    }
    if (!ok) {
      lastSendDiag = `isi=${norm(composerText(composer())).length}/${norm(text).length} editable=${document.querySelectorAll('[contenteditable="true"]').length}`;
      return 'text-not-inserted';
    }
    const pressEnter = () => {
      const t = composer() || c;
      t.focus();
      for (const n of ['keydown', 'keypress', 'keyup']) {
        t.dispatchEvent(new KeyboardEvent(n, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }
    };
    const submitted = () => !!stopBtn() || (composer() ? !composerText(composer()) : hasMessages());   // kolom chat hilang sesaat tanpa pesan = belum terkirim
    // Chat baru: URL pindah ke /chat/... = pesan sudah terkirim, walau halaman chat belum selesai digambar
    const startNew = location.pathname === '/new';
    const sudah = () => submitted() || (startNew && /^\/chat\//.test(location.pathname));
    const BTN_WAIT_MS = 5 * 60 * 1000;   // di bawah batas sesi aplikasi, supaya diagnosa tombol sempat dilaporkan
    // Sampai 3 putaran: tunggu tombol kirim menyala, tekan, tunggu pesan terkirim. Putaran berikutnya mencoba Enter juga.
    for (let attempt = 0; attempt < 3; attempt++) {
      phase('kirim:tunggu-tombol' + (attempt ? '#' + (attempt + 1) : ''));
      const t0 = Date.now();
      // Dengan lampiran, tombol yang ada tapi nonaktif ditunggu sampai 60 detik. Kalau tombol kirim tidak ada sama sekali (tampilan berubah), jangan menunggu lama.
      // Dengan lampiran, tombol kirim bisa hilang / nonaktif beberapa detik selama lampiran diproses: jangan menganggap "tidak ada" sebelum 45 detik
      let b = await waitFor(() => (attempt && sudah() ? 'sent' : null) || sendBtn() || (!sendBtnAny() && Date.now() - t0 > (hasAttach ? ATTACH_WAIT_MS : 6000) ? 'none' : null), attempt === 0 ? (hasAttach ? BTN_WAIT_MS : 4000) : (hasAttach ? BTN_WAIT_MS : 10000), 200);
      if (b === 'sent') return '';   // terkirim terlambat (koneksi lambat): jangan menunggu tombol lagi
      if (b === 'none') b = null;
      // Tombol kirim bisa sudah menyala walau lampiran masih "Uploading...": tunggu unggahan tuntas dulu
      if (hasAttach && !(await waitUploadDone('sebelum-kirim'))) return 'upload-too-slow';
      if (attempt && sudah()) return '';   // bisa terkirim selama menunggu unggahan: jangan kirim dua kali
      b = sendBtn() || b;
      phase('kirim:klik' + (attempt ? '#' + (attempt + 1) : ''));
      if (b) click(b); else pressEnter();
      phase('kirim:tunggu-terkirim');
      if (await waitFor(sudah, 4500, 150)) return '';
      if (b) {   // tombol sudah ditekan tapi belum terkirim: coba Enter
        pressEnter();
        if (await waitFor(sudah, 3000, 150)) return '';
      }
    }
    if (sudah()) return '';
    const any = sendBtnAny();
    lastSendDiag = `kirimBtn=${any ? (isOff(any) ? 'nonaktif' : 'aktif') : 'tidak-ada'} lampiran=${hasAttach ? 1 : 0} tombol=[${buttons().map(labelOf).filter(Boolean).slice(-8).map((x) => x.slice(0, 20)).join('|')}]`;
    return 'not-submitted';
  }

  // Versi ekstensi yang benar-benar berjalan: ikut di setiap pesan galat, supaya terlihat kode lama atau baru yang dipakai
  const EXT_VER = (() => { try { return (typeof browser !== 'undefined' && browser.runtime.getManifest().version) || '?'; } catch (_) { return '?'; } })();
  const where = () => `url=${location.pathname} judul=${(document.title || '').slice(0, 40)} ext=v${EXT_VER} fase=${PHASE}${lastSendErr ? ' sendErr=' + lastSendErr : ''}${lastSendDiag ? ' ' + lastSendDiag : ''}${delDiag ? ' del=' + delDiag : ''}${attachDiag ? ' lampiran=' + attachDiag : ''}`;

  // ---------- Pancingan ----------
  async function stopResponse() {
    for (let i = 0; i < 6; i++) {
      const b = stopBtn();
      if (b) { click(b); await sleep(300); }
      if (!stopBtn()) return;
    }
  }

  // Teks balasan Claude di chat (kosong = belum ada). Dipakai pancingan: begitu ada kalimat balasan, pancingan dianggap selesai.
  const REPLY_NOISE_RE = /can make mistakes|double-check|dapat membuat kesalahan|periksa kembali/i;
  function claudeReplyText() {
    for (const e of document.querySelectorAll('[class*="font-claude-message"], [class*="font-claude-response"], [data-is-streaming]')) {
      const t = txt(e);
      if (t) return t;
    }
    // Cadangan kalau nama class berubah: teks apa pun yang muncul setelah pesan pengguna terakhir di halaman chat
    if (!/^\/chat\//.test(location.pathname)) return '';
    const users = [...document.querySelectorAll('[data-testid="user-message"]')];
    const last = users[users.length - 1];
    if (!last) return '';
    const c = composer();
    for (const e of document.querySelectorAll('p, li, pre')) {
      if (last.contains(e) || !(last.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if ((c && c.contains(e)) || e.closest('nav, aside, header, form, fieldset, [role="dialog"]') || !vis(e)) continue;
      const t = txt(e);
      if (t && !REPLY_NOISE_RE.test(t) && !LIMIT_RE.test(t)) return t;
    }
    return '';
  }

  async function waitOutcome(ms, needText) {
    const end = Date.now() + ms;
    let stopSince = 0;
    while (Date.now() < end) {
      const lt = limitText();
      if (lt) { await stopResponse(); return { outcome: 'limit', text: lt }; }
      if (isLoggedOut()) return { outcome: 'loggedout', text: '' };
      if (needText) {
        // Pancingan: selesai begitu ada kalimat balasan. Tombol stop yang menyala 8 detik tanpa teks juga dianggap sudah dibalas.
        const reply = claudeReplyText();
        let streaming = false;
        if (!reply && stopBtn()) { if (!stopSince) stopSince = Date.now(); streaming = Date.now() - stopSince > 8000; } else if (!stopBtn()) stopSince = 0;
        if (!reply && !streaming) { await sleep(200); continue; }
        await stopResponse();
        await sleep(700);
        const again = limitText();   // limit kadang muncul sesaat setelah balasan mulai
        return again ? { outcome: 'limit', text: again } : { outcome: 'free', text: '' };
      }
      if (stopBtn() || document.querySelector('[class*="font-claude-message"], [class*="font-claude-response"]')) {
        await stopResponse();
        await sleep(700);
        const again = limitText();   // limit kadang muncul sesaat setelah respon mulai
        return again ? { outcome: 'limit', text: again } : { outcome: 'free', text: '' };
      }
      await sleep(200);
    }
    return null;
  }

  // Cara 1: API internal claude.ai. Halaman sudah login, jadi cookie ikut terkirim. Cepat dan tidak bergantung pada tampilan.
  let attachDiag = '';   // ringkasan percobaan lampiran (ikut di catatan kalau gagal)
  let delDiag = '';   // status tiap permintaan hapus lewat API (ikut di catatan kalau gagal)
  async function deleteChatApi() {
    const m = /^\/chat\/([0-9a-f-]{36})/i.exec(location.pathname);
    if (!m) { delDiag = 'bukan-halaman-chat'; return false; }
    const init = { credentials: 'include', headers: { accept: 'application/json' } };
    for (let round = 0; round < 3; round++) {
      const notes = [];
      try {
        const r = await apiGet('/api/organizations', init);
        if (!r.ok) { notes.push('org=' + r.status); }
        else {
          const orgs = await r.json();
          let all404 = true, any = false;
          for (const o of Array.isArray(orgs) ? orgs : []) {
            if (!o || !o.uuid) continue;
            any = true;
            const d = await apiGet(`/api/organizations/${o.uuid}/chat_conversations/${m[1]}`, { method: 'DELETE', credentials: 'include', headers: { accept: 'application/json' } });
            notes.push('del=' + d.status);
            if (d.ok) { delDiag = ''; return true; }
            if (d.status !== 404) all404 = false;
          }
          if (any && all404) { delDiag = 'sudah-hilang(404)'; return true; }   // chat sudah tidak ada di akun mana pun: tujuan tercapai
        }
      } catch (e) { notes.push('err=' + String((e && e.message) || e).slice(0, 80)); }
      delDiag = `api[${round + 1}] ` + notes.join(',');
      await sleep(1500 * (round + 1));
    }
    return false;
  }

  // Cara 2: lewat sidebar, seperti dilakukan manual di HP: buka sidebar, titik tiga di chat ini, lalu Delete (dan konfirmasi)
  const DEL_ITEM_RE = /^(delete|hapus)( chat| percakapan)?$/i;
  function findDeleteItem() {
    const c = [...document.querySelectorAll('button, [role="menuitem"], [role="option"], [role="button"], a, div, span')].filter((e) => vis(e) && DEL_ITEM_RE.test(txt(e)));
    const leaf = c.filter((e) => !c.some((o) => o !== e && e.contains(o)));   // elemen paling dalam
    const e = leaf[leaf.length - 1];   // menu yang baru muncul ada di akhir dokumen
    return e ? (e.closest('button, [role="menuitem"], [role="option"], [role="button"], a') || e) : null;
  }
  function rowMenuButton(id) {
    const link = document.querySelector(`a[href*="${id}"]`);
    if (!link) return null;
    let row = link;
    for (let i = 0; i < 4 && row; i++, row = row.parentElement) {
      const bs = [...row.querySelectorAll('button, [role="button"]')];
      if (!bs.length) continue;
      return bs.find((b) => b.getAttribute('aria-haspopup') || /more|option|menu|action|opsi|lainnya/i.test(labelOf(b))) || bs[bs.length - 1];
    }
    return null;
  }
  async function openSidebar() {
    const cands = buttons().filter((b) => !b.getAttribute('aria-haspopup'));
    const byLabel = cands.find((b) => /sidebar|navigation|toggle|open menu|buka/i.test(labelOf(b)));
    const byPos = cands.find((b) => { const r = b.getBoundingClientRect(); return r.left < 100 && r.top < 150 && r.width > 0; });
    const t = byLabel || byPos;
    if (t) { click(t); await sleep(900); }
  }
  async function deleteChatSidebar(idArg) {
    const m = /^\/chat\/([0-9a-f-]{36})/i.exec(location.pathname);
    const id = idArg || (m && m[1]);
    if (!id) return false;
    const isCur = location.pathname.includes(id);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt === 1 || !rowMenuButton(id)) {
        await openSidebar();
        await waitFor(() => rowMenuButton(id), 3000, 200);
      }
      const dots = rowMenuButton(id);
      if (!dots) continue;
      click(dots);
      await sleep(800);
      const del = await waitFor(findDeleteItem, 2500, 200);
      if (!del) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(300);
        continue;
      }
      click(del);
      await sleep(900);
      const ok = [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find((e) => e !== del && vis(e) && /^(delete|hapus)\b/i.test(txt(e)));
      if (ok) click(ok);
      const gone = await waitFor(() => !document.querySelector(`a[href*="${id}"]`) || (isCur && !location.pathname.includes(id)), 4000, 300);
      if (gone || ok) return true;
    }
    return false;
  }

  // Cara 3 (cadangan terakhir): menu di header halaman chat
  async function deleteChatMenu() {
    const DEL_RE = /^(delete|hapus)\b/i;
    const title = (document.title || '').replace(/\s*[-–|]\s*Claude\s*$/i, '').trim();
    const triggers = [];
    const add = (e) => { if (e && !triggers.includes(e)) triggers.push(e); };
    if (title) buttons().filter((b) => txt(b) && (txt(b) === title || title.startsWith(txt(b)))).forEach(add);
    document.querySelectorAll('[data-testid*="chat-title" i], [data-testid*="chat-menu" i], [data-testid*="conversation" i]').forEach((e) => { if (vis(e)) add(e); });
    buttons().filter((b) => b.getAttribute('aria-haspopup') === 'menu' || /options|menu|more|opsi|lainnya|actions/i.test(labelOf(b))).forEach(add);
    const findDelete = () => {
      const all = [...document.querySelectorAll('[role="menuitem"], [role="option"], [role="menu"] button, [role="menu"] a, [role="menu"] div, [data-radix-popper-content-wrapper] button, [data-radix-popper-content-wrapper] div, [role="dialog"] button')]
        .filter((e) => vis(e) && txt(e).length < 30 && DEL_RE.test(txt(e)));
      return all.find((e) => e.getAttribute('role') === 'menuitem') || all[0];
    };
    for (const t of triggers.slice(0, 8)) {
      click(t);
      await sleep(700);
      const item = findDelete();
      if (!item) { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await sleep(300); continue; }
      click(item);
      await sleep(800);
      const ok = [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find((e) => vis(e) && DEL_RE.test(txt(e)));
      if (ok) click(ok);
      await sleep(1500);
      if (ok || !/^\/chat\//.test(location.pathname)) return true;
    }
    return false;
  }

  async function deleteChat() {
    if (await deleteChatApi()) { await sleep(500); return true; }
    if (await deleteChatSidebar()) return true;
    return deleteChatMenu();
  }

  // Hapus SEMUA chat berjudul "Greeting"/"Greetings" di akun ini (chat pancingan lama yang tertinggal ikut terhapus)
  const GREETING_RE = /^greetings?$/i;
  async function deleteGreetingsApi() {   // jumlah terhapus, atau -1 kalau API tidak bisa dipakai
    let n = 0;
    try {
      const r = await fetch('/api/organizations', { credentials: 'include', headers: { accept: 'application/json' } });
      if (!r.ok) return -1;
      const orgs = await r.json();
      for (const o of Array.isArray(orgs) ? orgs : []) {
        if (!o || !o.uuid) continue;
        const l = await fetch(`/api/organizations/${o.uuid}/chat_conversations`, { credentials: 'include', headers: { accept: 'application/json' } });
        if (!l.ok) continue;
        const chats = await l.json();
        for (const c of (Array.isArray(chats) ? chats : []).filter((x) => x && x.uuid && GREETING_RE.test(String(x.name || '').trim())).slice(0, 40)) {
          const d = await fetch(`/api/organizations/${o.uuid}/chat_conversations/${c.uuid}`, { method: 'DELETE', credentials: 'include', headers: { accept: 'application/json' } });
          if (d.ok) n++;
        }
      }
    } catch (e) {
      return n || -1;
    }
    return n;
  }
  async function deleteGreetingsUi() {
    const rows = () => [...document.querySelectorAll('a[href^="/chat/"]')].filter((a) => GREETING_RE.test(txt(a)))
      .map((a) => (/\/chat\/([0-9a-f-]{36})/i.exec(a.getAttribute('href')) || [])[1]).filter(Boolean);
    if (!rows().length) { await openSidebar(); await sleep(1200); }
    let n = 0;
    for (const id of [...new Set(rows())].slice(0, 10)) {
      if (await deleteChatSidebar(id)) n++;
    }
    return n;
  }
  async function deleteGreetings() {
    let n = await deleteGreetingsApi();
    if (n < 0) n = await deleteGreetingsUi();
    return Math.max(n, 0);
  }

  // ---------- Estafet: kerja satu langkah, salin balasan, ambil data percakapan ----------
  // Balasan terakhir Claude diubah ke teks bergaya markdown. Blok kode (<pre>) menjadi ```bahasa ... ```, sehingga aplikasi bisa
  // memisahkan file. Selama Claude masih menulis, blok kode terakhir dianggap belum selesai: penutup ``` sengaja dibuang.
  const MSG_SEL = '[class*="font-claude-message"], [class*="font-claude-response"]';
  function replyEls() {
    const all = [...document.querySelectorAll(MSG_SEL)].filter((e) => !(e.parentElement && e.parentElement.closest(MSG_SEL)));
    const users = [...document.querySelectorAll('[data-testid="user-message"]')];
    const last = users[users.length - 1];
    return last ? all.filter((e) => last.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING) : all;
  }
  function mdOf(root) {
    let out = '';
    const walk = (n) => {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      const t = n.tagName;
      if (t === 'PRE') {
        const code = n.querySelector('code');
        const body = ((code || n).textContent || '').replace(/\n$/, '');
        const lang = code ? ((/language-([\w+-]+)/.exec(code.className || '') || [])[1] || '') : '';
        if (out && !out.endsWith('\n')) out += '\n';
        out += '```' + lang + '\n' + body + '\n```\n';
        return;
      }
      if (t === 'BR') { out += '\n'; return; }
      const block = /^(P|DIV|LI|H[1-6]|UL|OL|BLOCKQUOTE|TABLE|TR)$/.test(t);
      if (block && out && !out.endsWith('\n')) out += '\n';
      if (t === 'LI') out += '- ';
      for (const c of n.childNodes) walk(c);
      if (block && !out.endsWith('\n')) out += '\n';
    };
    walk(root);
    return out;
  }
  function replyMarkdown(streaming) {
    let md = replyEls().map(mdOf).join('\n').replace(/​/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (!md) md = claudeReplyText();   // cadangan kalau nama class pesan berubah: teks polos tanpa pemisah blok kode
    // Berakhir tepat di penutup blok kode = tidak ada tulisan setelahnya: selama masih mengalir, blok itu belum tentu utuh
    if (streaming && /\n```$/.test(md)) md = md.slice(0, -4).trimEnd();
    return md;
  }

  // Data percakapan dari API internal claude.ai (cookie halaman ikut terkirim). Memuat isi perintah / kode yang dijalankan Claude di
  // sandbox dan rujukan file, walau di layar semuanya tertutup ("Ran a command"). Tidak resmi: bentuk datanya bisa berubah,
  // jadi hasil mentahnya ikut disimpan untuk diperiksa.
  async function fetchConvo() {
    const m = /^\/chat\/([0-9a-f-]{36})/i.exec(location.pathname);
    if (!m) return { err: 'bukan halaman chat' };
    try {
      const r = await fetch('/api/organizations', { credentials: 'include', headers: { accept: 'application/json' } });
      if (!r.ok) return { err: 'organizations ' + r.status };
      const orgs = await r.json();
      let last = '';
      for (const o of Array.isArray(orgs) ? orgs : []) {
        if (!o || !o.uuid) continue;
        for (const q of ['?tree=True&rendering_mode=messages&render_all_tools=true', '']) {
          const c = await fetch(`/api/organizations/${o.uuid}/chat_conversations/${m[1]}${q}`, { credentials: 'include', headers: { accept: 'application/json' } });
          last = String(c.status);
          if (c.ok) return { text: await c.text() };
        }
      }
      return { err: 'chat_conversations ' + last };
    } catch (e) { return { err: String((e && e.message) || e) }; }
  }
  function walkJson(v, fn, depth) {
    if (v == null || depth > 40) return;
    if (Array.isArray(v)) { for (const x of v) walkJson(x, fn, depth + 1); return; }
    if (typeof v === 'object') { fn(v); for (const k of Object.keys(v)) walkJson(v[k], fn, depth + 1); }
  }
  // Ringkasan yang pasti berguna: isi tiap tool_use (nama + input) dan objek yang tampak seperti rujukan file
  function extractConvo(text) {
    const out = { tools: [], files: [] };
    let j;
    try { j = JSON.parse(text); } catch (_) { out.err = 'bukan JSON'; return out; }
    const seen = new Set();
    walkJson(j, (o) => {
      if (o.type === 'tool_use' && o.input !== undefined) {
        const input = JSON.stringify(o.input);
        out.tools.push({ name: String(o.name || ''), id: String(o.id || ''), input: input.length > 300000 ? input.slice(0, 300000) : input, cut: input.length > 300000 });
      }
      if (o.file_uuid || o.file_name || (o.file_kind && o.path)) {
        const flat = {};
        for (const k of Object.keys(o)) { const v = o[k]; if ((typeof v === 'string' && v.length < 400) || typeof v === 'number' || typeof v === 'boolean') flat[k] = v; }
        const key = JSON.stringify(flat);
        if (!seen.has(key)) { seen.add(key); out.files.push(flat); }
      }
    }, 0);
    return out;
  }
  async function buildData() {
    phase('data');
    const c = await fetchConvo();
    if (!c.text) return JSON.stringify({ at: Date.now(), url: location.href, err: c.err || 'kosong' });
    const ex = extractConvo(c.text);
    return JSON.stringify({ at: Date.now(), url: location.href, size: c.text.length, tools: ex.tools, files: ex.files, parseErr: ex.err || '', raw: c.text.length <= 900000 ? c.text : '' });
  }


  // ---------- Estafet: unggah lampiran dan ambil zip hasil ----------
  const b64ToBytes = (b64) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
  const bytesToB64 = (u) => { let o = ''; for (let i = 0; i < u.length; i += 8192) o += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(o); };

  // Ambil file lampiran dari aplikasi (potongan base64) lalu pasang ke input file chat. Hasil: '' = berhasil, selain itu kode kegagalan.
  async function readUploadFiles(list, kind = 'getUpload') {
    phase('unggah:baca');
    const files = [];
    for (let i = 0; i < list.length; i++) {
      const chunks = [];
      let off = 0;
      for (let guard = 0; guard < 400; guard++) {
        const r = await send({ type: kind, i, off, len: 262144 });
        if (!r || r.error || typeof r.b64 !== 'string') return 'upload-read';
        const u = b64ToBytes(r.b64);
        chunks.push(u);
        off += u.length;
        if (r.eof || u.length === 0) break;
      }
      const fnm = list[i].name || ('file' + i + '.zip');
      const MIME = { zip: 'application/zip', skill: 'application/zip', txt: 'text/plain', md: 'text/markdown', srt: 'application/x-subrip', mp3: 'audio/mpeg', wav: 'audio/wav', glb: 'model/gltf-binary', fbx: 'application/octet-stream', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
      const ext = ((/\.([A-Za-z0-9]+)$/.exec(fnm) || [])[1] || '').toLowerCase();
      files.push(new File(chunks, fnm, { type: MIME[ext] || 'application/octet-stream' }));
    }
    return files;
  }
  async function attachUploads(list, kind = 'getUpload') {
    const files = await readUploadFiles(list, kind);
    if (typeof files === 'string') return files;
    if (await waitFor(composer, 60000, 300)) await clearDraftFiles();   // draf yang terlambat muncul ditangkap hitungan kartu di bawah
    // Jumlah kartu tidak boleh melebihi jumlah file. Dobel: buang semua, pasang ulang sekali. Gagal: jangan tinggalkan draf.
    for (let tr = 0; tr < 2; tr++) {
      const err = await attachFiles(files);
      const cards = draftButtons().length;
      if (!err && cards <= files.length) return '';
      if (!err) logUp('lampiran-dobel', { kartu: cards, file: files.length });
      await clearDraftFiles();
      if (err) return err;
    }
    return 'upload-duplicate';
  }
  // Pasang objek File ke chat (bergelombang). Dipakai attachUploads dan cadangan "teks panjang jadi lampiran" di typeAndSend.
  async function attachFiles(files) {
    // Halaman chat harus sudah siap (kolom chat ada) sebelum mencari input file; kalau terlalu cepat, input belum dibuat
    phase('unggah:tunggu-halaman');
    UPLOAD_BYTES = files.reduce((n, f) => n + (f.size || 0), 0);
    const attachEnd = Date.now() + ATTACH_TOTAL_MS;
    const attLeft = (cap) => Math.max(5000, Math.min(cap, attachEnd - Date.now()));   // sisa jatah total; waitFor tetap kembali begitu kondisi terpenuhi
    if (!(await waitFor(composer, attLeft(5 * 60 * 1000), 300))) { attachDiag = 'composer-tidak-ada'; return 'no-file-input'; }
    if (performance.now() < 8000) await sleep(800);   // halaman baru dimuat: beri jeda; chat yang sudah terbuka tidak perlu
    // Antrean lampiran: audio (mp3/wav) paling akhir, lalu 2 file per gelombang. Tiap gelombang ditunggu sampai kartunya tampil dan
    // selesai diunggah sebelum gelombang berikutnya, supaya halaman tidak menerima 6 unggahan sekaligus.
    const AUDIO_RE = /\.(mp3|wav|m4a|ogg)$/i;
    const ordered = [...files.filter((f) => !AUDIO_RE.test(f.name)), ...files.filter((f) => AUDIO_RE.test(f.name))];
    const WAVE = 2;
    let hasImgAll = false;
    for (let bi = 0; bi < ordered.length; bi += WAVE) {
      const batch = ordered.slice(bi, bi + WAVE);
      if (batch.some((f) => /^image\//.test(f.type))) hasImgAll = true;
      const err = await (async () => {
    phase('unggah:pasang');
    for (const f of batch) logUp('unggah-file', { file: f.name, mb: Math.round(f.size / 104857.6) / 10 });
    const dt = new DataTransfer();
    for (const f of batch) dt.items.add(f);
    // Semua file harus tampil sebagai kartu lampiran (awalan nama, karena nama panjang bisa dipotong di tampilan)
    const hasImg = batch.some((f) => /^image\//.test(f.type));
    const keys = batch.filter((f) => !/^image\//.test(f.type)).map((f) => f.name.replace(/\.[^.]+$/, '').toLowerCase().slice(0, 12));
    const seen = () => { const t = (document.body.innerText || '').toLowerCase(); return keys.every((k) => t.includes(k)); };
    const fileInput = () => document.querySelector('input[type="file"]');   // input file sering tersembunyi: tidak perlu terlihat
    const attachBtn = () => [...document.querySelectorAll('button')].find((b) => vis(b) && /attach|add files|upload|lampir|unggah|tambah|add content|plus/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '')));
    // Cara 1: isi input file. Cara 2: jatuhkan file ke kolom chat (drag and drop), ke beberapa elemen sekaligus.
    const viaInput = () => {
      const input = fileInput();
      if (!input) return false;
      try {
        input.files = dt.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      } catch (_) { return false; }
    };
    const dropOnto = () => {
      const c = composer();
      const targets = [c, c && c.closest('form, fieldset, [data-testid*="input" i]'), document.querySelector('main'), document.body].filter(Boolean);
      for (const t of [...new Set(targets)].slice(0, 3)) {
        for (const n of ['dragenter', 'dragover', 'drop']) {
          let ev;
          try { ev = new DragEvent(n, { bubbles: true, cancelable: true, dataTransfer: dt }); } catch (_) { ev = new Event(n, { bubbles: true, cancelable: true }); try { ev.dataTransfer = dt; } catch (_2) {} }
          t.dispatchEvent(ev);
        }
      }
    };
    // Tiga putaran: tiap putaran mencoba input file (kalau ada, setelah menekan tombol lampiran bila perlu), lalu drop, lalu menunggu kartu muncul
    let shown = false;
    for (let round = 0; round < 3 && !shown; round++) {
      let used = 'none';
      if (!fileInput()) {
        const ab = attachBtn();
        if (ab) { try { ab.click(); } catch (_) {} await sleep(700); }
        await waitFor(fileInput, 6000, 300);
        if (ab && !seen()) { try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (_) {} }   // tutup menu lampiran kalau terbuka
      }
      if (viaInput()) used = 'input'; else { dropOnto(); used = 'drop'; }
      // Tunggu LAMA sampai kartu tampil: unggahan lambat bukan gagal. Jangan menjatuhkan file lagi selama menunggu (menggandakan lampiran).
      shown = !!(await waitFor(seen, attLeft(Math.min(ATTACH_WAIT_MS, upStallMs())), 500));
      if (!shown && used === 'input') { dropOnto(); shown = !!(await waitFor(seen, attLeft(120000), 500)); }
      attachDiag = `putaran=${round + 1} cara=${used} input=${document.querySelectorAll('input[type="file"]').length} tombol=${attachBtn() ? 1 : 0}`;
    }
    if (!shown) return fileInput() ? 'upload-not-shown' : 'no-file-input';
    phase('unggah:gelombang-' + (Math.floor(bi / WAVE) + 1));
    if ((await waitFor(() => (uploadError() ? 'galat' : attachIdle()), attLeft(Math.min(ATTACH_WAIT_MS, upStallMs())), 500)) !== true) { logUp('unggah-macet', { tahap: 'gelombang-' + (Math.floor(bi / WAVE) + 1), batas: upStallTxt(), sinyal: upSignals(), galat: uploadError() }); return 'upload-stalled'; }   // gelombang ini selesai diunggah dulu; macet = gagal, aplikasi coba ulang di chat baru
    await sleep(hasImg ? 700 : 400);
      return '';
      })();
      if (err) return err;
    }
    const hasImg = hasImgAll;
    // Kartu lampiran tampil: beri waktu selesai mengunggah
    phase('unggah:tunggu-kartu');
    if ((await waitFor(() => (uploadError() ? 'galat' : attachIdle()), attLeft(Math.min(ATTACH_WAIT_MS, upStallMs())), 500)) !== true) { logUp('unggah-macet', { tahap: 'akhir', batas: upStallTxt(), sinyal: upSignals(), galat: uploadError() }); return 'upload-stalled'; }
    await sleep(hasImg ? 700 : 300);   // gambar tampil sebagai thumbnail tanpa teks nama; tombol kirim yang menunggu lampiran selesai diurus typeAndSend
    return '';
  }

  // fetch untuk API claude.ai dari content script. Percobaan 1: fetch bawaan ekstensi. Percobaan 2: fetch milik halaman (asal-usul halaman,
  // cookie sama persis dengan yang dipakai situs). Kalau keduanya gagal, pesan galat aslinya ikut dilaporkan (bukan hanya "org-err").
  async function apiGet(url, init) {
    const errs = [];
    for (let i = 0; i < 2; i++) {
      try { return await fetch(url, init); } catch (e) { errs.push('cs:' + String((e && ((e.name || '') + ' ' + (e.message || ''))) || e).trim().slice(0, 70)); }
      try {
        const w = window.wrappedJSObject;
        if (w && typeof w.fetch === 'function') return await w.fetch(url, cloneInto(init || {}, window));
      } catch (e) { errs.push('pg:' + String((e && ((e.name || '') + ' ' + (e.message || ''))) || e).trim().slice(0, 70)); }
      await sleep(1500);
    }
    throw new Error(errs.join(' / '));
  }

  // Cari zip hasil di percakapan lalu unduh dengan fetch (cookie halaman ikut). Hasil dikirim ke aplikasi per potongan.
  // Mengembalikan { got: jumlah file terkirim, cards: catatan diagnosis }.
  async function collectZip(expect) {
    phase('unduh');
    const notes = ['v' + EXT_VER];
    const note = (t) => { if (notes.join(' | ').length < 900) notes.push(t); };
    const m = /^\/chat\/([0-9a-f-]{36})/i.exec(location.pathname);
    if (!m) return { got: 0, cards: 'bukan halaman chat' };
    const conv = m[1];
    const want = String(expect || '').toLowerCase();
    const shiro = want === 'shiro';   // mode shirovideo: ambil keluaran skill (CHECKPOINT_*.zip, LANJUT_DI_AKUN_LAIN_*.txt, <slug>.zip, KEBUTUHAN_ASET_*.txt)
    let orgs = [];
    try {
      const r = await apiGet('/api/organizations', { credentials: 'include', headers: { accept: 'application/json' } });
      note('org=' + r.status);
      if (r.ok) orgs = JSON.parse(await r.text()).map((o) => o && o.uuid).filter(Boolean);
    } catch (e) { note('org-err ' + String((e && e.message) || e).slice(0, 160)); }
    // Kandidat dari JSON percakapan: jalur file sandbox dan rujukan file
    const paths = [];
    const uuids = [];
    let raw = '';
    for (const org of orgs) {
      for (const q of ['?tree=True&rendering_mode=messages&render_all_tools=true', '']) {
        try {
          const c = await apiGet(`/api/organizations/${org}/chat_conversations/${conv}${q}`, { credentials: 'include', headers: { accept: 'application/json' } });
          note('conv' + (q ? '+' : '') + '=' + c.status);
          if (c.ok) { raw = await c.text(); break; }
        } catch (e) { note('conv-err ' + String((e && e.message) || e).slice(0, 100)); }
      }
      if (raw) { orgs.splice(0, orgs.length, org); break; }
    }
    note('json=' + raw.length);
    const SHIRO_TXT = /(LANJUT_DI_AKUN_LAIN_|KEBUTUHAN_ASET_)[^/]*\.txt$/i;
    const SHIRO_MEDIA = /\/ILUSTRASI_[^/]*\.(mp4|png|jpe?g|webp)$/i;   // contoh ilustrasi untuk disetujui pemilik
    const addPath = (p) => {
      p = String(p).replace(/\\\//g, '/').replace(/[\\"'\s,;)]+$/, '');
      const okp = shiro ? (/^\/mnt\/user-data\/outputs\//.test(p) && (/\.zip$/i.test(p) || SHIRO_TXT.test(p) || SHIRO_MEDIA.test(p))) : /\.zip$/i.test(p);   // shiro: hanya folder outputs (bukan uploads: lampiran kita sendiri)
      if (okp && !paths.includes(p)) paths.push(p);
    };
    for (const mm of raw.matchAll(/\/mnt\/user-data\/outputs\/[^"\\\s,;)]+/g)) addPath(mm[0]);
    if (!shiro && want && !paths.some((p) => p.toLowerCase().endsWith(want))) paths.push('/mnt/user-data/outputs/' + expect);
    try {
      walkJson(JSON.parse(raw || 'null'), (o) => {
        const nm = String(o.file_name || o.name || '');
        if (!shiro && o.file_uuid && /\.zip$/i.test(nm) && !uuids.includes(o.file_uuid)) uuids.push(o.file_uuid);
        if (typeof o.path === 'string') addPath(o.path);
      }, 0);
    } catch (_) {}
    for (const a of document.querySelectorAll('a[href]')) { const h = a.getAttribute('href') || ''; if (/\.zip(\?|$)/i.test(h)) note('a=' + h.slice(0, 80)); }
    // Urutan = yang PALING BARU dulu. Posisi kemunculan terakhir di JSON percakapan (yang dibuat/disebut belakangan ada di bagian akhir) jadi penentu.
    // Nama yang diminta (expect) tetap didahulukan; kalau tidak ada, zip terbaru dipakai sebagai cadangan.
    const lastPos = (x) => raw.lastIndexOf(x);
    const wantBase = shiro ? '' : want.replace(/\.zip$/i, '');
    const isWant = (x) => !!wantBase && x.toLowerCase().includes(wantBase);
    paths.sort((a, b) => (isWant(b) ? 1 : 0) - (isWant(a) ? 1 : 0) || lastPos(b) - lastPos(a));
    uuids.sort((a, b) => lastPos(b) - lastPos(a));
    if (paths.length) note('terbaru=' + paths[0].split('/').pop());
    note('path=' + paths.length + ' uuid=' + uuids.length);

    const urls = [];
    for (const org of orgs) {
      for (const p of paths) {
        const e = encodeURIComponent(p);
        urls.push({ n: p.split('/').pop(), u: `/api/organizations/${org}/conversations/${conv}/wiggle/download-file?path=${e}` });
        urls.push({ n: p.split('/').pop(), u: `/api/organizations/${org}/chat_conversations/${conv}/wiggle/download-file?path=${e}` });
      }
      for (const id of uuids) {
        urls.push({ n: 'file-' + id + '.zip', u: `/api/organizations/${org}/files/${id}/content` });
        urls.push({ n: 'file-' + id + '.zip', u: `/api/${org}/files/${id}/document` });
      }
    }
    let got = 0;
    const doneNames = new Set();
    let fallbackNoted = false;
    // Baca isi unduhan sebagai base64 lewat FileReader: hasilnya teks biasa, jadi tidak kena galat lintas-compartment
    // ('Permission denied to access property "constructor"') yang muncul bila array byte dari respons dipakai langsung.
    const blobB64 = (blob) => new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result || '').split(',')[1] || '');
      fr.onerror = () => rej(new Error('filereader'));
      fr.readAsDataURL(blob);
    });
    const errMsg = (e) => String((e && ((e.name || '') + ' ' + (e.message || ''))) || e).trim().slice(0, 60);
    const fetchSendShiro = async (u, nm, isZip) => {
      const r = await apiGet(u, { credentials: 'include' });
      if (!r.ok) { note(nm + ':' + r.status); return false; }
      let b64 = '';
      let spare = null;
      try { spare = r.clone(); } catch (_) { spare = null; }
      try { b64 = await blobB64(await r.blob()); } catch (e1) {
        note(nm + ':blob ' + errMsg(e1));
        try { b64 = bytesToB64(new Uint8Array(await (spare || r).arrayBuffer())); } catch (e2) { note(nm + ':ab ' + errMsg(e2)); return false; }
      }
      let head = '';
      try { head = atob(b64.slice(0, 8)); } catch (_) { head = ''; }
      const isPK = head.charCodeAt(0) === 0x50 && head.charCodeAt(1) === 0x4b;
      if (b64.length < 28 || isPK !== isZip || (!isZip && head.charAt(0) === '<')) { note(nm + ':tak-sesuai(' + Math.floor(b64.length * 3 / 4) + ')'); return false; }
      const CHB = 524288;
      for (let off = 0; off < b64.length; off += CHB) {
        const rr = await send({ type: 'dlChunk', name: nm, b64: b64.slice(off, off + CHB), first: off === 0, last: off + CHB >= b64.length });
        if (!rr || !rr.ok) { note(nm + ':kirim-gagal'); return false; }
      }
      note(nm + ':ok ' + Math.floor(b64.length * 3 / 4));
      return true;
    };
    if (shiro) {
      // Satu file terbaru per jenis. Urutan di paths sudah "paling baru dulu".
      const cls = (p) => { const n = p.split('/').pop(); return /^CHECKPOINT_.+\.zip$/i.test(n) ? 'ck' : /^LANJUT_DI_AKUN_LAIN_.+\.txt$/i.test(n) ? 'lj' : /^KEBUTUHAN_ASET_.+\.txt$/i.test(n) ? 'as' : /\.zip$/i.test(n) ? 'fin' : ''; };
      const by = {};
      for (const p of paths) { const c = cls(p); if (c) (by[c] = by[c] || []).push(p); }
      for (const c of Object.keys(by)) {
        let okc = false;
        for (const p of by[c]) {
          if (okc) break;
          const e = encodeURIComponent(p);
          const nm = p.split('/').pop();
          for (const org of orgs) {
            if (okc) break;
            for (const u of [`/api/organizations/${org}/conversations/${conv}/wiggle/download-file?path=${e}`, `/api/organizations/${org}/chat_conversations/${conv}/wiggle/download-file?path=${e}`]) {
              try { if (await fetchSendShiro(u, nm, c === 'ck' || c === 'fin')) { okc = true; got++; break; } } catch (e3) { note(nm + ':err ' + errMsg(e3)); }
            }
          }
        }
      }
      // Contoh ilustrasi: SEMUA file diambil (bukan hanya satu yang terbaru per jenis)
      const doneMedia = new Set();
      for (const p of paths.filter((x) => SHIRO_MEDIA.test(x))) {
        const e = encodeURIComponent(p);
        const nm = p.split('/').pop();
        for (const org of orgs) {
          if (doneMedia.has(nm)) break;
          for (const u of [`/api/organizations/${org}/conversations/${conv}/wiggle/download-file?path=${e}`, `/api/organizations/${org}/chat_conversations/${conv}/wiggle/download-file?path=${e}`]) {
            try { if (await fetchSendShiro(u, nm, false)) { doneMedia.add(nm); got++; break; } } catch (e3) { note(nm + ':err ' + errMsg(e3)); }
          }
        }
      }
      return { got, cards: notes.join(' | ') };
    }
    for (const it of urls) {
      if (doneNames.has(it.n)) continue;
      if (wantBase && !isWant(it.n) && !fallbackNoted) { fallbackNoted = true; note('cadangan:zip-terbaru'); }
      try {
        const r = await apiGet(it.u, { credentials: 'include' });
        if (!r.ok) { note(it.n + ':' + r.status); continue; }
        let b64 = '';
        let spare = null;
        try { spare = r.clone(); } catch (_) { spare = null; }
        try { b64 = await blobB64(await r.blob()); } catch (e1) {
          note(it.n + ':blob ' + errMsg(e1));
          try { b64 = bytesToB64(new Uint8Array(await (spare || r).arrayBuffer())); } catch (e2) { note(it.n + ':ab ' + errMsg(e2)); continue; }
        }
        let head = '';
        try { head = atob(b64.slice(0, 8)); } catch (_) { head = ''; }
        if (b64.length < 140 || head.charCodeAt(0) !== 0x50 || head.charCodeAt(1) !== 0x4b) { note(it.n + ':bukan-zip(' + Math.floor(b64.length * 3 / 4) + ')'); continue; }
        const CHB = 524288;   // karakter base64 per potongan (kelipatan 4, jadi tiap potongan bisa didekode sendiri)
        let ok = true;
        for (let off = 0; off < b64.length; off += CHB) {
          const rr = await send({ type: 'dlChunk', name: it.n, b64: b64.slice(off, off + CHB), first: off === 0, last: off + CHB >= b64.length });
          if (!rr || !rr.ok) { ok = false; note(it.n + ':kirim-gagal'); break; }
        }
        if (ok) { got++; doneNames.add(it.n); note(it.n + ':ok ' + Math.floor(b64.length * 3 / 4)); break; }   // satu zip cukup
      } catch (e) { note(it.n + ':err ' + errMsg(e)); }
    }
    return { got, cards: notes.join(' | ') };
  }

  // Tunggu Claude bekerja sampai selesai atau kena limit. Salinan balasan dikirim ke aplikasi tiap kali berubah (paling cepat tiap 2,5 detik),
  // sehingga kalau sesi terputus oleh limit, teks terakhir sudah ada di aplikasi. Perubahan halaman dipantau lewat MutationObserver.
  async function watchWork() {
    phase('kerja');
    let dirty = true;
    const mo = new MutationObserver(() => { dirty = true; });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    let started = Date.now();
    let chatLogged = false;
    let lastSent = '';
    let lastSentAt = 0;
    let idleSince = 0;
    let lastPing = 0;
    let lastChange = Date.now();   // terakhir teks halaman benar-benar berubah (bukan sekadar mutasi DOM: pencacah waktu / animasi membuatnya selalu "berubah")
    let lastLen = -1;
    let lastLenAt = 0;
    let everMd = false;
    const push = (md) => { lastSent = md; lastSentAt = Date.now(); return send({ type: 'workPartial', text: md }); };
    try {
      for (;;) {
        await sleep(600);
        // Pesan terkirim tetapi lampiran masih diunggah ("Uploading 8s"): semua hitungan diam / gagal ditunda
        if (isUploading() && !limitText() && !isLoggedOut()) {
          uploadBegin('sesudah-kirim');
          // Chat belum terbentuk dan claude.ai sudah melaporkan galat unggah: jangan menunggu sampai batas macet
          const gagal = /^\/chat\//.test(location.pathname) ? '' : (upErrSeen || uploadError());
          if (gagal) { logUp('unggah-macet', { tahap: 'sesudah-kirim', batas: 'galat', galat: gagal.slice(0, 160) }); uploadEnd('galat unggah'); return { outcome: 'fail', text: 'why:upload-stalled ' + where() }; }
          if (Date.now() - UP.t0 > upStallMs()) { logUp('unggah-macet', { tahap: 'sesudah-kirim', batas: upStallTxt(), sinyal: upSignals() }); uploadEnd('macet lebih dari ' + upStallTxt()); return { outcome: 'fail', text: 'why:upload-stalled ' + where() }; }
          phase('unggah:menunggu');
          started = lastChange = Date.now();
          idleSince = 0;
          continue;
        }
        if (UP) { uploadEnd(); phase('kerja'); }
        if (!chatLogged && /^\/chat\//.test(location.pathname)) { chatLogged = true; logUp('chat-terbentuk', { url: location.href }); }
        if (Date.now() - lastPing > 15000) { lastPing = Date.now(); send({ type: 'ping' }); }   // jantung: aplikasi tahu halaman masih hidup
        if (Date.now() - lastLenAt > 5000) {
          lastLenAt = Date.now();
          let l = 0; try { l = ((document.body && document.body.innerText) || '').length; } catch (_) {}
          if (l !== lastLen) { lastLen = l; lastChange = Date.now(); }
        }
        const lt = limitText();
        const busy = !!stopBtn() || hasBusyText();
        if (lt) {
          await stopResponse();
          const md = replyMarkdown(true);
          if (md && md !== lastSent) await push(md);
          return { outcome: 'limit', text: lt };
        }
        if (isLoggedOut()) return { outcome: 'loggedout', text: '' };
        if (isChallenge()) return { outcome: 'fail', text: 'why:challenge ' + where() };
        const md = replyMarkdown(busy);
        if (md && !everMd) logUp('balasan-mulai', { detik: Math.round((Date.now() - started) / 1000) });
        if (md) everMd = true;
        if (md && md !== lastSent && (dirty || Date.now() - lastSentAt > 5000) && Date.now() - lastSentAt > 2500) { await push(md); lastChange = Date.now(); }
        dirty = false;
        if (!busy && md) {
          if (!idleSince) idleSince = Date.now();
          if (Date.now() - idleSince > 2500) {
            const fin = replyMarkdown(false);
            await push(fin);
            if (limitText()) return { outcome: 'limit', text: limitText() };
            return { outcome: resumeBtn() ? 'paused' : 'done', text: fin };
          }
        } else idleSince = 0;
        if (!busy && !md && Date.now() - started > 90000) return { outcome: 'fail', text: 'why:no-response ' + where() };
        // Macet: tombol stop menyala tapi teks halaman tidak berubah sama sekali 10 menit. Menyerah lebih awal daripada menunggu batas waktu tahap.
        // Tidak pernah mulai: pesan terkirim, tombol stop menyala, tapi tidak ada satu huruf balasan pun dan halaman diam 4 menit.
        // Biasanya permintaan kirim menggantung (chat tidak pernah tersimpan di server). Gagal cepat dan boleh dikirim ulang tanpa menghitung sebagai tahap gagal.
        if (busy && !md && !everMd && Date.now() - lastChange > 4 * 60 * 1000) return { outcome: 'fail', text: 'why:no-start ' + where() };
        if (busy && Date.now() - lastChange > 10 * 60 * 1000) return { outcome: 'fail', text: 'why:stuck ' + where() };
      }
    } finally { mo.disconnect(); }
  }


  // ---------- Pasang skill ke akun (halaman Skills claude.ai) ----------
  // Tanpa API resmi: halaman Skills dibuka, tombol unggah ditekan, file .skill dipasang ke input file, lalu hasilnya dicek dari teks halaman.
  // Selector dibuat longgar (teks tombol), dan kalau gagal, daftar tombol yang terlihat ikut dilaporkan supaya mudah disesuaikan.
  const SKILL_ERR_RE = /already exists|sudah ada|duplicate|invalid|not a valid|failed to|couldn.t|could not|too large|terlalu besar|something went wrong|gagal|unsupported|not allowed|upgrade/i;
  const SKILL_UPD_RE = /updated|replaced|diganti|new version|version (was )?(uploaded|added|created|saved)|diperbarui|versi baru|berhasil/i;
  const SKILL_OK_RE = /uploaded|added|installed|created|berhasil|ditambahkan|terpasang/i;
  // v2.20g: toast hijau berisi centang ("Skill has been removed", "... has been added/uploaded/updated") = tanda berhasil dari claude.ai sendiri.
  // Dianggap sukses hanya bila toast itu BARU (berbeda dari toast yang sudah ada sebelum tombol konfirmasi ditekan) dan setelah konfirmasi kita tekan.
  const SKILL_DONE_RE = /\b(has|have) been (uploaded|added|installed|created|updated|replaced|saved)|\bwas (uploaded|added|installed|created|updated|replaced|saved)|\b(uploaded|added|installed|created|updated|replaced) successfully|berhasil (diunggah|ditambahkan|dipasang|diperbarui)|(telah|sudah) (diunggah|ditambahkan|dipasang|diperbarui)/i;
  const DEL_DONE_RE = /\b(has|have) been (removed|deleted)|\bwas (removed|deleted)|\b(removed|deleted) successfully|berhasil dihapus|(telah|sudah) dihapus/i;
  const toastNow = () => [...document.querySelectorAll('[role="alert"], [role="status"], [data-sonner-toast], [class*="toast" i]')].filter(vis).map(txt).join(' ').trim();
  // Pelacakan untuk overlay aplikasi: hanya mencatat, tidak mengubah alur
  const sk = () => {};   // log rinci pemasangan dimatikan; hasil per akun tetap dilaporkan
  const desc = (e) => {
    if (!e) return null;
    const s = (x) => String((x && (x.innerText || x.textContent)) || '').replace(/\s+/g, ' ').trim();
    let row = e; for (let i = 0; i < 4 && row.parentElement && s(row).length < 40; i++) row = row.parentElement;
    return { tag: e.tagName, label: ((e.getAttribute('aria-label') || '') + ' ' + s(e)).trim().slice(0, 60), sekitar: s(row).slice(0, 160) };
  };
  async function installSkill0(help, update, inplace) {
    // help.expect boleh memuat beberapa judul dipisah "|" (judul tampilan di claude.ai lebih dulu, nama dari file sebagai cadangan)
    const names = String(help.expect || '').split('|').map((x) => normName(x)).filter(Boolean);
    const force = help.baitCmd === 'force';
    const pageText = () => ((document.body && document.body.innerText) || '').toLowerCase();
    // v2.20: nama pendek/umum ("pdf", "docx") ada di teks halaman mana pun, jadi cocokkan judul PERSIS (teks milik elemen itu sendiri).
    // Substring di seluruh halaman hanya untuk nama panjang (>= 8 huruf), supaya perilaku untuk nama seperti "shirovideo" tidak berubah.
    const ownTxt = (e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
    const exactTitle = () => [...document.querySelectorAll('a, h1, h2, h3, h4, h5, p, span, div')].some((e) => vis(e) && !e.closest('[role="dialog"], [role="alertdialog"], [role="menu"], nav, aside, [role="navigation"]') && names.includes(normName(ownTxt(e))));
    const hasName = () => { if (!names.length) return false; if (exactTitle()) return true; const t = normName(pageText()); return names.some((n) => n.length >= 8 && t.includes(n)); };   // judul di claude.ai berbeda ejaan: "Laporan akademik" vs laporan-akademik
    const clickable = () => [...document.querySelectorAll('button, [role="menuitem"], [role="button"], a')].filter(vis);
    const labelTxt = (b) => ((b.getAttribute('aria-label') || '') + ' ' + txt(b)).trim();
    const clickBy = (re) => { const b = clickable().find((x) => re.test(labelTxt(x))); if (!b) return false; try { b.click(); } catch (_) { return false; } return true; };
    const diag = () => 'tombol: ' + clickable().map(labelTxt).filter(Boolean).slice(0, 25).map((x) => x.slice(0, 28)).join(' | ');

    phase('skill:halaman');
    await waitFor(() => pageText().length > 300 || isLoggedOut(), 60000, 400);
    if (isLoggedOut()) return { outcome: 'loggedout', text: '' };
    if (isChallenge()) return { outcome: 'fail', text: 'why:challenge ' + where() };
    await sleep(3000);   // daftar skill dimuat belakangan
    // Halaman unggah langsung (/plugins/new/upload): tidak ada daftar skill, jadi "sudah ada" tidak bisa dicek dari teks halaman,
    // dan nama file yang dipilih ikut tampil di halaman (jangan dianggap tanda sukses).
    const isUploadPath = () => /\/plugins\/new\/upload/i.test(location.pathname);
    const onUploadPage = isUploadPath();
    const already = inplace ? true : (update || onUploadPage ? false : hasName());   // inplace (v2.10): skill sudah ada dan kita mengunggah versi baru; tidak ada penghapusan
    sk('Halaman siap', { url: location.href, judul: document.title, command: help.baitCmd, inplace: !!inplace, halamanUnggah: onUploadPage, sudahAda: already, namaDicari: names });
    if (already && !force && !inplace) return { outcome: 'skill-has', text: 'sudah terpasang' };

    const files = await readUploadFiles(help.uploads || []);
    if (typeof files === 'string') return { outcome: 'fail', text: 'why:skill-' + files + ' ' + where() };
    sk('File terbaca', files.map((f) => ({ nama: f.name, byte: f.size })));

    phase('skill:tombol');
    // Halaman claude.ai/plugins: tombol "Add" (kanan atas) -> "Upload plugin". Kalau tombol Add tidak ada (tampilan sempit / halaman lain),
    // buka panel samping (tombol kiri atas) lalu pilih Plugins. Kalau input file tidak pernah muncul, file dijatuhkan seperti drag and drop.
    const uploadItem = () => clickable().find((x) => /upload (a )?(plugin|skill)|unggah (plugin|skill)/i.test(labelTxt(x)));
    const addBtn = () => clickable().find((x) => /^add\b/i.test(labelTxt(x)) && !/connector|marketplace/i.test(labelTxt(x)));
    // Jatuhkan file seperti drag and drop ke kotak unggah
    const dropOn = async (tg) => {
      const dt0 = new DataTransfer();
      for (const f of files) dt0.items.add(f);
      for (const n of ['dragenter', 'dragover', 'drop']) {
        let ev;
        try { ev = new DragEvent(n, { bubbles: true, cancelable: true, dataTransfer: dt0 }); } catch (_) { ev = new Event(n, { bubbles: true, cancelable: true }); try { ev.dataTransfer = dt0; } catch (_2) {} }
        tg.dispatchEvent(ev);
        await sleep(120);   // beri React waktu memproses tiap tahap drag
      }
    };
    // Pasang lewat input file tersembunyi (kotak unggah react-dropzone selalu punya satu)
    const setInput = (inp) => {
      try {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(f);
        inp.files = dt.files;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      } catch (_) { return false; }
    };
    // Kotak unggah = elemen berteks "Drag and drop ..." (di halaman nyata berupa tombol). Cadangan: selector class/aria, lalu main.
    const zone = () => clickable().find((x) => /drag\s*(and|&)?\s*drop/i.test(labelTxt(x)))
      || [...document.querySelectorAll('[class*="drop" i], [data-testid*="drop" i], [aria-label*="drop" i]')].filter(vis)[0]
      || document.querySelector('main') || document.body;
    const isOn = (x) => !!x && !x.disabled && x.getAttribute('aria-disabled') !== 'true';
    // Tombol kirim "Upload" (persis itu saja, bukan "Upload plugin"); aktif hanya setelah file diterima
    const submitBtn = () => clickable().find((x) => /^(upload|unggah)$/i.test(labelTxt(x)));
    // Tanda file diterima: nama file tampil di halaman (kartu "Plugin file"). Tombol Upload sendiri bukan tanda (bisa sudah menyala sebelum ada file).
    const fileShown = () => files.some((f) => pageText().includes(String(f.name || '').toLowerCase()));
    let dropped = false;
    // Halaman /plugins/new/upload: jatuhkan file ke kotak unggah, lalu tunggu kartu file + tombol Upload di bawah. Kalau 4 detik tidak muncul, coba input file.
    if (onUploadPage) {
      try { await dropOn(zone()); } catch (_) {}
      if (await waitFor(fileShown, 4000, 250)) dropped = true;
      else {
        const inp = document.querySelector('input[type="file"]');
        if (inp && setInput(inp) && await waitFor(fileShown, 4000, 250)) dropped = true;
      }
    }
    let input = dropped ? null : document.querySelector('input[type="file"]');
    if (inplace && !input && !dropped) input = await waitFor(() => document.querySelector('input[type="file"]'), 4000, 250);
    if (!input && onUploadPage && !dropped) input = await waitFor(() => document.querySelector('input[type="file"]'), 4000, 250);
    for (let i = 0; i < 4 && !input && !dropped && !inplace; i++) {
      if (!uploadItem()) {
        const ab = addBtn();
        if (ab) { try { ab.click(); } catch (_) {} await sleep(900); }
        else if (i === 1) {
          const sb = clickable().find((x) => /sidebar|menu|navigation|panel|samping/i.test(labelTxt(x)));
          if (sb) { try { sb.click(); } catch (_) {} await sleep(900); }
          const pl = clickable().find((x) => /^plugins?\b/i.test(labelTxt(x)));
          if (pl) { try { pl.click(); } catch (_) {} await sleep(2500); }
        }
      }
      const it = uploadItem();
      if (it) { try { it.click(); } catch (_) {} await sleep(900); }
      input = await waitFor(() => document.querySelector('input[type="file"]'), 3000, 250);
    }
    if (!input && !dropped) {
      if (!inplace && !uploadItem() && !addBtn() && !onUploadPage) return { outcome: 'fail', text: 'why:skill-no-upload ' + where(), cards: diag() };
      // Cadangan: jatuhkan file ke halaman
      try { await dropOn(zone()); dropped = true; } catch (_) {}
      if (!dropped) return { outcome: 'fail', text: 'why:skill-no-upload ' + where(), cards: diag() };
    }

    phase('skill:pasang');
    sk('Penyerahan file', { dijatuhkan: dropped, adaInput: !!input, namaFileTampil: fileShown() });
    if (input && !dropped) {
      try {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(f);
        input.files = dt.files;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) { return { outcome: 'fail', text: 'why:skill-set-file ' + ((e && e.message) || e), cards: diag() }; }
    }

    phase('skill:tunggu');
    const end = Date.now() + 150000;   // unggahan besar kadang lama (toast "Uploading...")
    const toast0 = toastNow();   // toast yang sudah ada sebelum konfirmasi: bukan bukti sukses
    let sawDialog = false, clicked = 0, errTxt = '', closedAt = 0, lastState = '';
    const won = (rule, text) => {
      sk('SUKSES diakui lewat aturan: ' + rule, { klikKonfirmasi: clicked, dialogPernahMuncul: sawDialog, namaFileTampil: fileShown(), url: location.href, bukti: text }, clicked ? 'ok' : 'warn');
      if (!clicked) sk('MENCURIGAKAN: dinyatakan sukses tanpa satu pun tombol konfirmasi ditekan', null, 'warn');
      return { outcome: 'skill-ok', text };
    };
    while (Date.now() < end) {
      await sleep(1000);
      const dlg = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(vis);
      const alerts = [...document.querySelectorAll('[role="alert"], [role="status"], [data-sonner-toast], [class*="toast" i]')].filter(vis).map(txt).join(' ');
      const dtxt = dlg.map(txt).join(' ');
      if (dlg.length) sawDialog = true;
      const state = JSON.stringify({ path: location.pathname, dialog: dtxt.slice(0, 160), toast: alerts.slice(0, 200), fileTampil: fileShown(), tombolUpload: isOn(submitBtn()), klik: clicked });
      if (state !== lastState) { lastState = state; sk('Keadaan halaman', state); }
      const bad = SKILL_ERR_RE.exec(alerts + ' ' + dtxt);
      if (bad) { errTxt = (alerts + ' ' + dtxt).slice(0, 200); break; }
      // v2.20g: toast sukses baru dari claude.ai (centang hijau) setelah kita menekan konfirmasi
      if (clicked >= 1 && alerts && alerts !== toast0 && SKILL_DONE_RE.test(alerts)) return won('toast sukses claude.ai', alerts.slice(0, 120));
      // Halaman unggah: setelah kartu file tampil, cari tombol "Upload" di bagian bawah dan tekan sekali, hanya kalau menyala. Tombol nonaktif tidak dihitung.
      if (onUploadPage && clicked < 1 && fileShown() && isOn(submitBtn())) { try { sk('Klik tombol kirim', desc(submitBtn())); submitBtn().click(); clicked++; } catch (_) {} await sleep(1500); continue; }
      // Dialog konfirmasi (halaman Plugins biasa): tekan tombol utama yang aktif, maksimal dua kali
      if (!onUploadPage && dlg.length && clicked < 2) {
        const b = [...dlg[0].querySelectorAll('button')].filter(vis).find((x) => isOn(x) && /^(upload|install|add|confirm|save|continue|create|unggah|pasang|simpan|lanjut)\b/i.test(labelTxt(x)));
        if (b) { try { sk('Klik konfirmasi dialog', desc(b)); b.click(); clicked++; } catch (_) {} await sleep(1500); continue; }
      }
      // Update di tempat: kata longgar (uploaded/added/created) bisa muncul dari kartu file atau toast lama sebelum versi baru benar-benar tersimpan.
      // Sukses hanya diakui bila tombol konfirmasi sudah kita tekan dan toast menyebut update / versi baru; selain itu lanjut menunggu, lalu 'skill-unsure'.
      // v2.19: server menjawab 200 lalu halaman pindah ke /plugins/id/<nama>@My Uploads dengan toast "Replaced <nama>" (di dalam role=dialog, jadi !dlg.length tidak pernah benar)
      if (inplace && clicked >= 1) {
        const pn = normName(decodeURIComponent(location.pathname)), tn = normName(alerts + ' ' + dtxt);
        if (names.some((n) => tn.includes('replaced' + n))) return won('toast Replaced <nama>', (alerts + ' ' + dtxt).trim().slice(0, 120));
        if (names.some((n) => pn.includes(n)) && pn.includes('myuploads')) return won('URL pindah ke halaman skill (My Uploads)', location.pathname.slice(0, 80));
      }
      if (inplace) { if (clicked >= 1 && !dlg.length && SKILL_UPD_RE.test(alerts)) return won('toast update', alerts.slice(0, 120)); }
      else if (SKILL_OK_RE.test(alerts)) return won('toast cocok SKILL_OK_RE', alerts.slice(0, 120));
      if (onUploadPage && !isUploadPath() && !dlg.length) return won('URL pindah dari halaman unggah', 'halaman pindah setelah unggah: ' + location.pathname.slice(0, 40));
      if (!onUploadPage && !already && hasName() && !dlg.length) return won('nama skill ada di teks halaman', 'nama skill tampil di daftar');
      if (already && sawDialog && !dlg.length && (clicked < 1 || (closedAt = closedAt || Date.now()) < Date.now() - 6000)) return { outcome: 'skill-unsure', text: 'dialog tertutup tanpa pesan sukses; versi baru BELUM terbukti terpasang' };   // dulu dilaporkan skill-ok (positif palsu)
    }
    if (errTxt) return { outcome: 'fail', text: 'why:skill-error ' + errTxt, cards: diag() };
    {
      const alertsNow = [...document.querySelectorAll('[role="alert"], [role="status"], [data-sonner-toast], [class*="toast" i]')].filter(vis).map(txt).join(' ').slice(0, 160);
      const dlgNow = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(vis).map(txt).join(' ').slice(0, 160);
      const mainNow = String(((document.querySelector('main') || document.body) || {}).innerText || '').replace(/\s+/g, ' ').slice(0, 300);
      return { outcome: 'fail', text: 'why:skill-timeout ' + where() + ` dropped=${dropped ? 1 : 0} input=${input ? 1 : 0} diterima=${fileShown() ? 1 : 0} klik=${clicked}`, cards: `toast: ${alertsNow.slice(0, 90) || '-'} | dialog: ${dlgNow.slice(0, 90) || '-'}` };
    }
  }

  // ---------- Update skill: hapus versi lama dulu ----------
  // Dibuka di claude.ai/plugins (daftar). Cari baris skill (judul persis sama dengan nama skill), ketuk titik tiga di baris itu, pilih Delete,
  // setujui dialog konfirmasi, tunggu barisnya hilang. Hanya baris dengan judul persis sama yang dihapus, maksimal 3 kali (kalau ada kembar).
  // Kalau baris tidak ada, tidak ada yang dihapus dan pemasangan lanjut (skill belum pernah terpasang di akun itu).
  const normName = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');   // v2.20: huruf/angka bahasa apa pun (dulu hanya a-z, nama non-Latin jadi kosong)
  async function deleteOldSkill(help) {
    const wants = String(help.expect || '').split('|').map((x) => normName(x)).filter(Boolean);
    const lbl = (b) => ((b.getAttribute('aria-label') || '') + ' ' + txt(b)).trim();
    const clickables = () => [...document.querySelectorAll('button, [role="menuitem"], [role="button"], a')].filter(vis);
    const ownText = (e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
    const titles = () => [...document.querySelectorAll('a, h1, h2, h3, h4, h5, p, span, div')]
      .filter((e) => vis(e) && !e.closest('[role="dialog"], [role="alertdialog"], [role="menu"], nav, aside, [role="navigation"]') && wants.includes(normName(ownText(e))));
    const pageLen = () => ((document.body && document.body.innerText) || '').length;
    const errNow = () => { const al = [...document.querySelectorAll('[role="alert"], [role="status"], [data-sonner-toast], [class*="toast" i]')].filter(vis).map(txt).join(' '); return SKILL_ERR_RE.test(al) ? al.slice(0, 160) : ''; };
    const MORE_RE = /more|option|menu|action|opsi|lainnya|^[.…⋯·\s]+$/i;
    const diag = () => 'tombol: ' + clickables().map(lbl).filter(Boolean).slice(0, 25).map((x) => x.slice(0, 28)).join(' | ');

    if (!wants.length) return { stop: { outcome: 'fail', text: 'why:skill-no-name nama skill kosong, tidak ada yang dihapus' } };
    phase('skill:hapus');
    await waitFor(() => pageLen() > 300 || isLoggedOut(), 60000, 400);
    if (isLoggedOut()) return { stop: { outcome: 'loggedout', text: '' } };
    if (isChallenge()) return { stop: { outcome: 'fail', text: 'why:challenge ' + where() } };
    await sleep(3000);   // daftar plugin dimuat belakangan
    if (!titles().length) {   // daftar awal hanya memuat sebagian: buka "Show all", lalu tab Skills
      const sa = clickables().find((x) => /^(show all|lihat semua)\b/i.test(lbl(x)));
      if (sa) { try { sa.click(); } catch (_) {} await sleep(2500); }
      if (!titles().length) {
        const tab = clickables().find((x) => /^skills?$/i.test(lbl(x)));
        if (tab) { try { tab.click(); } catch (_) {} await sleep(2000); }
      }
    }
    let removed = 0;
    for (let k = 0; k < 3; k++) {
      const ts = titles();
      if (!ts.length) break;
      const t = ts[0];
      // tombol titik tiga milik baris ini: naik dari judul sampai ketemu induk yang punya tepat satu kandidat
      let mb = null;
      for (let n = t.parentElement, i = 0; n && n !== document.body && i < 8; n = n.parentElement, i++) {
        const bs = [...n.querySelectorAll('button, [role="button"]')].filter((b) => vis(b) && !b.contains(t) && !t.contains(b));
        let c = bs.filter((b) => { const l = lbl(b); return !l || MORE_RE.test(l) || (b.querySelector('svg') && l.length < 3); });
        if (c.length > 1) c = c.filter((b) => MORE_RE.test(lbl(b)) && lbl(b));
        if (c.length === 1) { mb = c[0]; break; }
        if (bs.length > 1 && !c.length) break;
      }
      if (!mb) return { stop: { outcome: 'fail', text: 'why:skill-delete-menu ' + where(), cards: diag() } };
      try { mb.click(); } catch (_) {}
      await sleep(900);
      const delItem = () => [...document.querySelectorAll('[role="menuitem"], [role="option"], button, a, li, div, span')]
        .filter((e) => vis(e) && /^(delete|hapus|remove)$/i.test(txt(e)) && ![...e.children].some((c) => /^(delete|hapus|remove)$/i.test(txt(c))))[0];
      if (!(await waitFor(delItem, 4000, 250))) return { stop: { outcome: 'fail', text: 'why:skill-delete-item ' + where(), cards: diag() } };
      const di = delItem();
      try { (di.closest('[role="menuitem"], [role="option"], button, a, li') || di).click(); } catch (_) {}
      const before = titles().length;
      // dialog konfirmasi (kalau ada): tombol Delete di dalamnya
      let confirmed = false;
      const end = Date.now() + 25000;
      while (Date.now() < end) {
        await sleep(800);
        const bad = errNow();
        if (bad) return { stop: { outcome: 'fail', text: 'why:skill-delete-error ' + bad, cards: diag() } };
        const dlg = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(vis);
        if (dlg.length && !confirmed) {
          const b = [...dlg[0].querySelectorAll('button')].filter(vis).find((x) => !x.disabled && x.getAttribute('aria-disabled') !== 'true' && /^(delete|hapus|remove|confirm|yes|ya)\b/i.test(lbl(x)));
          if (b) { try { b.click(); confirmed = true; } catch (_) {} await sleep(1200); continue; }
        }
        if (!dlg.length && titles().length < before) { removed++; break; }
      }
      if (titles().length >= before) return { stop: { outcome: 'fail', text: 'why:skill-delete-timeout ' + where() + ` konfirmasi=${confirmed ? 1 : 0}`, cards: diag() } };
      await sleep(1200);
    }
    return { note: removed ? `versi lama dihapus (${removed})` : 'versi lama tidak ditemukan' };
  }

  // ---------- Update skill di tempat (v2.10): ketuk "Upload new version", tanpa menghapus versi lama ----------
  // Dibuka di claude.ai/plugins. Cari baris skill (judul persis sama dengan nama skill). Tombol "Upload new version" dicari berurutan:
  // (1) langsung di halaman, (2) di menu titik tiga baris itu, (3) setelah baris dibuka (halaman detail), langsung atau lewat titik tiga di sana.
  // Skill tidak ada di daftar: { absent: true } (pemanggil memasang biasa). Tombol tidak ketemu: gagal dengan daftar tombol yang terlihat.
  const NEWVER_RE = /(upload|unggah)\s+(a\s+)?(new|newer|baru)\s+(version|versi)|(upload|unggah)\s+(version|versi)\s+(baru)|new version|versi baru/i;
  // v2.20: mode 'delete' memakai pencarian baris yang sama persis (tab Skills, Show all, judul persis, titik tiga, halaman detail, Your library),
  // tetapi yang diketuk item "Delete", bukan "Upload new version". Item Delete hanya diterima di dalam menu baris itu, atau di halaman detail
  // yang judul h1/h2-nya persis nama skill (tombol "Delete" sembarang di halaman tidak disentuh).
  async function openNewVersion(help, mode) {
    const del = mode === 'delete';
    const wants = String(help.expect || '').split('|').map((x) => normName(x)).filter(Boolean);
    const lbl = (b) => ((b.getAttribute('aria-label') || '') + ' ' + txt(b)).trim();
    const clickables = () => [...document.querySelectorAll('button, [role="menuitem"], [role="button"], a')].filter(vis);
    const ownText = (e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
    // v2.10b: judul boleh sedikit berbeda dari nama skill (huruf besar, akhiran pendek), dan tidak boleh berasal dari sidebar (judul chat)
    // v2.20f: baris HANTU. Log akun shirojustneko00: judul "Shirovideo" cocok pada kotak abu-abu (pointer-events-none, tanpa tombol View / More actions)
    // padahal baris asli tersembunyi di balik "Show all" (Your plugins hanya menampilkan 4). Karena judul sudah "ketemu", Show all tidak pernah diketuk.
    // Baris asli = ada tombol "View <nama>" atau "More actions/options for <nama>" di leluhur dekat. UI tanpa tombol berlabel begitu (bahasa lain): syarat dilewati.
    const rowLabelRe = (w) => ['view' + w, 'moreactionsfor' + w, 'moreoptionsfor' + w];
    const anyRowLabels = () => clickables().some((b) => /^(view|more (actions|options)) /i.test(lbl(b).trim()));
    const realRow = (e) => {
      if (!anyRowLabels()) return true;
      for (let n = e, i = 0; n && n !== document.body && i < 9; n = n.parentElement, i++) {
        for (const b of n.querySelectorAll('button, [role="button"], a')) { if (!vis(b)) continue; const l = normName(lbl(b)); if (wants.some((w) => rowLabelRe(w).includes(l))) return true; }
      }
      return false;
    };
    const titles = () => [...document.querySelectorAll('a, h1, h2, h3, h4, h5, p, span, div')]
      .filter((e) => { if (!vis(e) || e.closest('[role="dialog"], [role="alertdialog"], [role="menu"], nav, aside, [role="navigation"]')) return false; return wants.includes(normName(ownText(e))) && realRow(e); });   // v2.19: nama harus PERSIS sama dengan skill yang dipasang (tanpa toleransi akhiran)
    const pageLen = () => ((document.body && document.body.innerText) || '').length;
    const MORE_RE = /more|option|menu|action|opsi|lainnya|^[.…⋯·\s]+$/i;
    const diag = () => 'tombol: ' + clickables().filter((b) => !b.closest('nav, aside, [role="navigation"]')).map(lbl).filter(Boolean).slice(0, 25).map((x) => x.slice(0, 28)).join(' | ');
    const listSnap = () => { const m = document.querySelector('main') || document.body; return 'teks halaman: ' + String((m && m.innerText) || '').replace(/\s+/g, ' ').slice(0, 520); };
    const DEL_RE = /^(delete|hapus|remove)$/i;
    const ITEM_RE = del ? DEL_RE : NEWVER_RE;
    const onDetail = () => del && [...document.querySelectorAll('h1, h2')].some((h) => vis(h) && !h.closest('[role="dialog"], [role="alertdialog"], [role="menu"], nav, aside, [role="navigation"]') && wants.includes(normName(txt(h))));
    // v2.20b: menu aksi kadang tanpa role=menu (log: menu terbuka tetapi Delete baru ketemu 7 detik kemudian lewat halaman detail). Menu dikenali dari
    // leluhur kecil (< 260 huruf) yang juga memuat item aksi tetangga (Rename / Duplicate / Download / Upload new version / Edit with Claude).
    const inActionMenu = (e) => { let n = e.parentElement; for (let i = 0; n && n !== document.body && i < 6; n = n.parentElement, i++) { const t = txt(n); if (t.length < 260 && /rename|duplicate|download|upload new version|edit with claude|ganti nama|duplikat|unduh/i.test(t)) return true; } return false; };
    const delOk = (e) => !del || !!e.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]') || inActionMenu(e) || (onDetail() && !!e.closest('button, [role="button"]'));
    const newVerItem = () => [...document.querySelectorAll('[role="menuitem"], [role="option"], button, a, li, div, span')]
      .filter((e) => vis(e) && ITEM_RE.test(txt(e)) && txt(e).length < (del ? 20 : 60) && ![...e.children].some((c) => ITEM_RE.test(txt(c))) && delOk(e))[0];
    const clickIt = (e) => { sk(del ? 'Klik "Delete"' : 'Klik "Upload new version"', desc(e), 'warn'); try { (e.closest('[role="menuitem"], [role="option"], button, a, li') || e).click(); return true; } catch (_) { return false; } };
    // v2.20c: pemicu menu (Radix/shadcn) selalu punya aria-haspopup / aria-expanded, apa pun label-nya. Sesi tersembunyi tidak punya layar,
    // jadi posisi (getBoundingClientRect) tidak bisa dipakai; urutan DOM bisa: dari judul naik sampai leluhur pertama yang memuat pemicu,
    // lalu ambil pemicu pertama yang LETAKNYA SETELAH judul. Salah baris tertangkap oleh cek dialog (nama skill harus cocok).
    const popTriggers = (n, t) => [...n.querySelectorAll('[aria-haspopup]:not([aria-haspopup="false"]), button[aria-expanded], [role="button"][aria-expanded]')]
      .filter((b) => vis(b) && !b.contains(t) && !t.contains(b) && !b.closest('nav, aside, [role="navigation"], [role="dialog"], [role="menu"]'));
    const popNear = (t) => {
      for (let n = t.parentElement, i = 0; n && n !== document.body && i < 10; n = n.parentElement, i++) {
        const c = popTriggers(n, t);
        if (!c.length) continue;
        if (c.length === 1) return c[0];
        const after = c.filter((b) => t.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        return after[0] || null;
      }
      return null;
    };
    const moreBtnNear = (t) => {
      { const pb = popNear(t); if (pb) return pb; }
      for (let n = t.parentElement, i = 0; n && n !== document.body && i < 8; n = n.parentElement, i++) {
        const bs = [...n.querySelectorAll('button, [role="button"]')].filter((b) => vis(b) && !b.contains(t) && !t.contains(b));
        let c = bs.filter((b) => { const l = lbl(b); return !l || MORE_RE.test(l) || (b.querySelector('svg') && l.length < 3); });
        if (c.length > 1) c = c.filter((b) => MORE_RE.test(lbl(b)) && lbl(b));
        if (c.length === 1) return c[0];
        if (c.length > 1) {   // v2.20b: beberapa baris sekaligus di leluhur ini: ambil yang sejajar dengan judul (selisih tinggi < 48px)
          try {
            const tr = t.getBoundingClientRect(), ty = tr.top + tr.height / 2;
            const near = c.map((b) => { const r = b.getBoundingClientRect(); return { b, d: Math.abs(r.top + r.height / 2 - ty) }; }).sort((x, y) => x.d - y.d);
            if (near[0].d < 48 && (!near[1] || near[1].d - near[0].d > 20)) return near[0].b;
          } catch (_) {}
        }
        if (bs.length > 1 && !c.length) break;
      }
      return null;
    };
    // Titik tiga kadang baru muncul saat baris disentuh (hover) atau diklik. Tombol yang label-nya memuat nama skill dipilih lebih dulu
    // (mis. "More options for Shirovideo"), supaya tidak salah baris.
    // v2.19: label harus "More actions/options for <nama skill>" PERSIS, di luar sidebar. Dulu tombol sidebar "More options for <judul chat ... shirovideo>" ikut cocok.
    const labeledMore = () => clickables().find((b) => {
      if (b.closest('nav, aside, [role="navigation"], [role="dialog"], [role="menu"]')) return false;
      const l = normName(lbl(b));
      return wants.some((w) => l === 'moreactionsfor' + w || l === 'moreoptionsfor' + w);
    });
    const labeledMoreLoose = () => clickables().find((b) => !b.closest('nav, aside, [role="navigation"], [role="dialog"], [role="menu"]') && /more|option|action|opsi|menu/i.test(lbl(b)) && wants.some((w) => w.length >= 3 && normName(lbl(b)).includes(w)));
    const hover = (t) => {
      let n = t;
      for (let i = 0; i < 5 && n && n !== document.body; i++, n = n.parentElement) {
        for (const ev of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) { try { n.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window })); } catch (_) {} }
      }
    };
    // buka menu titik tiga di dekat elemen t, cari item versi baru
    const viaMenu = async (t) => {
      let mb = labeledMore() || moreBtnNear(t) || labeledMoreLoose();
      if (!mb) { hover(t); await sleep(600); mb = labeledMore() || moreBtnNear(t) || labeledMoreLoose(); }
      if (!mb) {
        // v2.20b: tidak ada tombol titik tiga untuk baris ini: laporkan tombol di sekitar judul supaya penyebabnya kelihatan di Log proses
        const near = []; for (let n = t.parentElement, i = 0; n && n !== document.body && i < 6; n = n.parentElement, i++) near.push({ naik: i, tombol: [...n.querySelectorAll('button, [role="button"]')].filter(vis).slice(0, 8).map((b) => (lbl(b) || '(tanpa label)').slice(0, 30)) });
        let html = ''; try { let a = t; for (let i = 0; i < 3 && a.parentElement && a.parentElement !== document.body; i++) a = a.parentElement; html = String(a.outerHTML || '').replace(/\s+/g, ' ').slice(0, 700); } catch (_) {}
        sk('Tombol titik tiga TIDAK ketemu untuk baris ini', { judul: desc(t), sekitar: near, html }, 'warn');
        return false;
      }
      sk('Klik menu titik tiga', desc(mb));
      try { mb.click(); } catch (_) { return false; }
      await sleep(900);
      if (!(await waitFor(newVerItem, 3500, 250))) { try { document.body.click(); } catch (_) {} return false; }
      return clickIt(newVerItem());
    };

    if (!wants.length) return { stop: { outcome: 'fail', text: 'why:skill-no-name nama skill kosong' } };
    phase(del ? 'skill:hapus' : 'skill:versi-baru');
    await waitFor(() => pageLen() > 300 || isLoggedOut(), 60000, 400);
    if (isLoggedOut()) return { stop: { outcome: 'loggedout', text: '' } };
    if (isChallenge()) return { stop: { outcome: 'fail', text: 'why:challenge ' + where() } };
    await sleep(3000);   // daftar plugin dimuat belakangan

    // v2.19: urutan: (1) tab Skills, (2) cari judul PERSIS sama di daftar (Show all, scroll), (3) kotak Search, (4) kalau tetap tidak ada: Your library > Plugins, ulangi.
    // Kotak Search hanya cadangan: di beberapa akun ia memindahkan halaman ke ?in=explore (hasil pencarian tanpa menu titik tiga).
    const inSide = (b) => !!b.closest('nav, aside, [role="navigation"], [role="dialog"]');
    // v2.20e: halaman Plugins (tab All) hanya menampilkan sebagian di "Your plugins". Kalau judul tidak ada di halaman: ketuk "Show all" milik
    // "Your plugins" (bukan "Show all" milik "Popular plugins"), bukan tab Skills. listComplete = daftar sudah lengkap (Show all diketuk, atau memang tidak ada tombolnya).
    let listComplete = false;
    const searchBox = () => [...document.querySelectorAll('input')].find((i) => vis(i) && !inSide(i) && /search|cari/i.test((i.getAttribute('placeholder') || '') + ' ' + (i.getAttribute('aria-label') || '')));
    const settle = async (ms) => { await sleep(ms); await waitFor(() => pageLen() > 300, 10000, 400); };
    const showAllAndScroll = async () => {
      for (let k = 0; k < 3 && !titles().length; k++) {
        const sas = clickables().filter((x) => !inSide(x) && /^(show all|lihat semua)\b/i.test(lbl(x)));
        const mine = sas.find((x) => { let n = x.parentElement; for (let i = 0; n && n !== document.body && i < 4; n = n.parentElement, i++) { if (/^\s*(your plugins|plugin(s)? kamu|plugin anda)/i.test(txt(n))) return true; } return false; });
        const sa = mine || sas[0];
        if (sa) { sk('Ketuk Show all', desc(sa)); try { sa.click(); } catch (_) {} listComplete = true; await settle(2500); }
        else listComplete = true;   // tidak ada tombol Show all: semua plugin sudah tampil
        if (!titles().length) {
          try { const m = document.querySelector('main') || document.scrollingElement; if (m) m.scrollTop = m.scrollHeight; window.scrollTo(0, document.body.scrollHeight); } catch (_) {}
          await waitFor(() => titles().length > 0, 3000, 400);
        }
      }
    };
    const byTitle = async () => {
      await waitFor(() => titles().length > 0, 7000, 400);   // baris dimuat belakangan (sempat tampil kerangka kosong)
      if (!titles().length) await showAllAndScroll();
      if (!titles().length) {
        const sb = searchBox(); const q = String(help.expect || '').split('|')[0] || '';
        if (sb && q) { sk('Cari nama skill', { q }); try { setValue(sb, q); } catch (_) {} await sleep(1800); await waitFor(() => titles().length > 0, 5000, 400); }
      }
      return titles().length;
    };
    // Dari daftar judul yang cocok: coba tiap kandidat (maks 4), bukan hanya yang pertama
    const openFromTitles = async () => {
      const ts = titles();
      sk(`Judul cocok di halaman: ${ts.length}`, { dicari: wants, cocok: ts.slice(0, 6).map(desc), url: location.href }, ts.length === 1 ? 'page' : 'warn');
      if (!ts.length) return null;
      if (newVerItem() && clickIt(newVerItem())) return { ok: true, how: 'tombol' };
      for (let i = 0; i < Math.min(ts.length, 4); i++) { if (await viaMenu(ts[i])) return { ok: true, how: i ? 'menu-' + (i + 1) : 'menu' }; }
      // ketuk barisnya: titik tiga muncul di baris itu, atau halaman detail skill terbuka
      const t = ts[0];
      try { (t.closest('a') || t).click(); } catch (_) {}
      await sleep(2200);
      if (newVerItem() && clickIt(newVerItem())) return { ok: true, how: 'detail' };
      const t2 = titles()[0] || [...document.querySelectorAll('h1, h2')].filter(vis)[0] || t;
      if (await viaMenu(t2)) return { ok: true, how: 'klik-baris-menu' };
      if (await waitFor(newVerItem, 3000, 250) && clickIt(newVerItem())) return { ok: true, how: 'detail-lambat' };
      { const t3 = titles()[0] || [...document.querySelectorAll('h1, h2')].filter(vis)[0]; if (t3) hover(t3); await sleep(600); }
      if (await viaMenu(titles()[0] || t2)) return { ok: true, how: 'cari-ulang-menu' };
      return { fail: true };
    };
    // Jalur cadangan: sidebar "Your library" (atau "Library"), lalu "Plugins", lalu cari lagi
    const toLibrary = async () => {
      const lib = clickables().find((x) => /^(your library|library)$/i.test(lbl(x)));
      if (!lib) { sk('Your library tidak ada', null, 'warn'); return false; }
      sk('Jalur cadangan: Your library', desc(lib), 'warn');
      try { lib.click(); } catch (_) { return false; }
      await settle(2500);
      const pl = clickables().find((x) => /^plugins?$/i.test(lbl(x)));
      if (pl) { sk('Ketuk Plugins', desc(pl), 'warn'); try { pl.click(); } catch (_) {} await settle(2500); }
      return true;
    };

    let res = null;
    if (await byTitle()) res = await openFromTitles();
    if (!res || res.fail) {
      const hadTitle = !!(res && res.fail);
      if (await toLibrary()) {
        if (await byTitle()) { const r2 = await openFromTitles(); if (r2) res = r2; }
      }
      if (!res) return { absent: true, snap: listSnap(), complete: listComplete };   // tidak ketemu di semua jalur: pemanggil menjalankan skenario Add
      if (res.fail) return { stop: { outcome: 'fail', text: 'why:skill-newversion-button ' + where() + (hadTitle ? ' judul=ada' : ''), cards: diag() } };
    }
    return res;
  }

  // v2.20: hapus skill dengan prosedur yang sama dengan update: cari baris dengan judul PERSIS (openNewVersion mode 'delete'), ketuk Delete,
  // pastikan dialog konfirmasi memang untuk skill ini, setujui, tunggu barisnya hilang. Ulang maksimal 3 kali (baris kembar); baris tidak ada lagi = selesai.
  const DEL_OK_RE = /deleted|removed|dihapus|terhapus/i;
  async function removeSkill(help) {
    const wants = String(help.expect || '').split('|').map((x) => normName(x)).filter(Boolean);
    if (!wants.length) return { outcome: 'fail', text: 'why:skill-no-name nama skill kosong, tidak ada yang dihapus' };
    const dlgs = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(vis);
    const rowCount = () => [...document.querySelectorAll('a, h1, h2, h3, h4, h5, p, span, div')].filter((e) => vis(e) && !e.closest('[role="dialog"], [role="alertdialog"], [role="menu"], nav, aside, [role="navigation"]') && wants.includes(normName([...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('')))).length;
    const toastTxt = () => [...document.querySelectorAll('[role="alert"], [role="status"], [data-sonner-toast], [class*="toast" i]')].filter(vis).map(txt).join(' ');
    let removed = 0;
    for (let k = 0; k < 3; k++) {
      const o = await openNewVersion(help, 'delete');
      if (o.stop) return removed ? { outcome: 'fail', text: 'why:skill-delete-partial dihapus=' + removed + ' lalu: ' + String(o.stop.text || '').slice(0, 120), cards: o.stop.cards } : o.stop;
      if (o.absent) {
        // v2.20e: "tidak ada" hanya dipercaya setelah daftar lengkap (Show all diketuk, atau memang tidak ada tombolnya). Selain itu gagal, bukan "tidak ada".
        if (!o.complete) return { outcome: 'fail', text: 'why:skill-list-incomplete ' + where() + (removed ? ' dihapus=' + removed : ''), cards: o.snap || '' };
        break;
      }
      sk('Jalur hapus', 'item Delete ditemukan lewat: ' + o.how);
      const before = rowCount(), url0 = location.pathname, toast0 = toastNow();
      await waitFor(() => dlgs().length > 0, 8000, 250);
      if (dlgs().length) {
        // dialog harus untuk skill ini ("Delete <nama>?"); salah sasaran: tutup, jangan hapus apa pun
        const dl = dlgs().map(txt).join(' ');
        const hd = [...document.querySelectorAll('[role="dialog"] h1, [role="dialog"] h2, [role="dialog"] h3, [role="dialog"] [role="heading"], [role="alertdialog"] h2, [role="alertdialog"] [role="heading"]')].filter(vis).map(txt).find((x) => /(delete|remove|hapus)/i.test(x));
        const cand = hd ? normName(hd.replace(/^\s*(delete|remove|hapus)\s+(skill|plugin)?\s*/i, '')) : '';
        const okT = (cand && wants.includes(cand)) || wants.some((w) => (!hd || w.length >= 8) && normName(dl).includes(w));
        if (!okT) {
          sk('Dialog hapus salah sasaran, ditutup', { dialog: dl.slice(0, 100), dicari: wants }, 'warn');
          const cb = [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].filter(vis).find((x) => /^(cancel|batal|close|tutup)\b/i.test(((x.getAttribute('aria-label') || '') + ' ' + txt(x)).trim()));
          try { if (cb) cb.click(); else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (_) {}
          return { outcome: 'fail', text: 'why:skill-wrong-target ' + where() + ' dialog=' + dl.slice(0, 80) };
        }
        const cbtn = [...dlgs()[0].querySelectorAll('button')].filter(vis).find((x) => !x.disabled && x.getAttribute('aria-disabled') !== 'true' && /^(delete|hapus|remove|confirm|yes|ya)\b/i.test(((x.getAttribute('aria-label') || '') + ' ' + txt(x)).trim()));
        if (!cbtn) return { outcome: 'fail', text: 'why:skill-delete-confirm ' + where(), cards: 'tombol dialog: ' + [...dlgs()[0].querySelectorAll('button')].filter(vis).map(txt).join(' | ').slice(0, 160) };
        sk('Klik konfirmasi hapus', desc(cbtn)); try { cbtn.click(); } catch (_) {}
      }
      // tunggu: dialog tertutup dan baris berkurang / halaman pindah / toast "deleted"
      const end = Date.now() + 25000; let done = false;
      while (Date.now() < end) {
        await sleep(800);
        const al = toastTxt();
        const bad = SKILL_ERR_RE.exec(al);
        if (bad) return { outcome: 'fail', text: 'why:skill-delete-error ' + al.slice(0, 160) };
        if (al && al !== toast0 && DEL_DONE_RE.test(al)) { sk('Hapus berhasil: toast claude.ai', al.slice(0, 120), 'ok'); done = true; break; }   // v2.20g: toast hijau "Skill has been removed"
        if (!dlgs().length && (rowCount() < before || location.pathname !== url0 || DEL_OK_RE.test(al))) { done = true; break; }
      }
      if (!done) return { outcome: 'fail', text: 'why:skill-delete-timeout ' + where() + ` baris=${rowCount()}/${before}`, cards: 'toast: ' + (toastTxt().slice(0, 90) || '-') };
      removed++;
      await sleep(1500);
    }
    return removed ? { outcome: 'skill-removed', text: `dihapus (${removed})` } : { outcome: 'skill-none', text: 'tidak ditemukan di akun ini' };
  }

  async function installSkill(help) {
    // Hapus skill (v2.18): hanya baris yang judulnya persis sama dengan nama skill; tidak memasang apa pun
    if (help.baitCmd === 'remove') return removeSkill(help);
    const update = help.baitCmd === 'update';
    if (!update) return installSkill0(help, false, false);
    const o = await openNewVersion(help);
    if (o.stop) return o.stop;
    sk('Jalur update', o.absent ? 'skill tidak ketemu di daftar' : 'tombol versi baru ditemukan lewat: ' + o.how);
    if (o.absent) return { outcome: 'fail', text: 'why:skill-absent ' + where(), cards: o.snap || '' };   // belum ada di akun ini: aplikasi memasang lewat halaman unggah
    await sleep(1200);   // dialog unggah versi baru terbuka
    // v2.19: pastikan dialog memang untuk skill ini ("Upload a new version of <nama>"). Salah sasaran: tutup dialog, jangan unggah apa pun.
    {
      const wants = String(help.expect || '').split('|').map((x) => normName(x)).filter(Boolean);
      const dl = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(vis).map(txt).join(' ');
      await waitFor(() => /upload a new version of/i.test(dl()), 8000, 250);   // dialog bisa masih "Loading"
      const head = normName(dl()).slice(0, 80);
      // v2.20: bandingkan seluruh judul dialog dengan nama skill (awalan saja menyamakan "Pdf" dengan "Pdf reading"); tanpa elemen judul: cara lama
      const hd = [...document.querySelectorAll('[role="dialog"] h1, [role="dialog"] h2, [role="dialog"] h3, [role="dialog"] [role="heading"], [role="alertdialog"] h2, [role="alertdialog"] [role="heading"]')].filter(vis).map(txt).find((x) => /upload a new version of/i.test(x));
      const rest = hd ? normName(hd.replace(/^.*?upload a new version of/i, '')) : '';
      const okTarget = (hd && rest && wants.includes(rest)) || wants.some((w) => (!hd || w.length >= 8) && head.includes('uploadanewversionof' + w));
      if (head.includes('uploadanewversionof') && !okTarget) {
        sk('Dialog salah sasaran, ditutup', { dialog: dl().slice(0, 100), dicari: wants }, 'warn');
        const cb = [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].filter(vis).find((x) => /^(cancel|batal|close|tutup)\b/i.test(((x.getAttribute('aria-label') || '') + ' ' + txt(x)).trim()));
        try { if (cb) cb.click(); else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch (_) {}
        return { outcome: 'fail', text: 'why:skill-wrong-target ' + where() + ' dialog=' + dl().slice(0, 80) };
      }
    }
    const r = await installSkill0(help, true, true);
    if (r.outcome === 'skill-ok') r.text = ('versi baru diunggah (' + o.how + '); ' + (r.text || '')).slice(0, 140);
    return r;
  }


  async function runBait(help) {
    const mode = help.bait;
    phase('tunggu-composer');
    // Detak jantung tiap 10 detik (tidak dihitung sebagai kemajuan oleh aplikasi): isinya potret halaman, untuk melihat kenapa diam
    const snap = () => {
      const n = (q) => document.querySelectorAll(q).length;
      let t = 0; try { t = ((document.body && document.body.innerText) || '').length; } catch (_) {}
      return [`vis=${document.visibilityState}`, `fase=${PHASE}`, `comp=${composer() ? 1 : 0}`, `file=${n('input[type="file"]')}`, `stop=${stopBtn() ? 1 : 0}`, `lim=${limitText() ? 1 : 0}`, `path=${location.pathname.slice(0, 22)}`, `len=${t}`, `err=${lastSendErr}`].join(' ');
    };
    setInterval(() => { try { send({ type: 'hb', s: snap(), u: location.href }); } catch (_) {} }, 10000);
    let res = { outcome: 'fail', text: 'why:no-response', deleted: false };
    let pre = '';
    let data = '';
    let sent = false;
    let cards = '';
    // Lama tiap fase (detik) supaya ketahuan waktu terbuang di mana: siap, unggah, kirim, kerja (Claude menjawab), unduh, data
    const T0 = Date.now();
    let tPrev = T0;
    const phases = [];
    const lap = (k) => { const n = Date.now(); phases.push(k + ' ' + Math.round((n - tPrev) / 1000) + 'd'); tPrev = n; };
    const skillMode = mode === 'skill';
    try {
      if (!skillMode && !(await waitFor(() => composer() || isLoggedOut() || isChallenge(), 120000))) {
        res = { outcome: 'fail', text: 'why:no-composer ' + where() };
      } else if (isChallenge()) {
        res = { outcome: 'fail', text: 'why:challenge ' + where() };
      } else if (isLoggedOut()) {
        res = { outcome: 'loggedout', text: '' };
      } else if (skillMode) {
        const r = await installSkill(help);
        if (r.cards) cards = r.cards;
        res = { outcome: r.outcome, text: r.text || '' };
      } else if (mode !== 'verify' && mode !== 'delete' && mode !== 'dump' && mode !== 'collect' && (pre = limitText())) {
        // Banner limit sudah tampil sebelum mengirim apa pun: itu sudah jawabannya (kolom chat sering dikunci saat limit)
        res = { outcome: 'limit', text: pre };
      } else if (mode === 'dump') {
        // Hanya ambil data percakapan chat ini (tanpa mengirim apa pun). Dipakai untuk menguji apa yang tersimpan di server.
        const r = await waitFor(() => hasMessages(), 60000, 300);
        if (!r) res = { outcome: 'fail', text: `why:no-response ${where()}` };
        else { data = await buildData(); res = { outcome: 'dumped', text: replyMarkdown(false) }; }
      } else if (mode === 'collect') {
        // Hanya ambil zip hasil dari chat yang sudah ada (tanpa mengirim apa pun)
        const r = await waitFor(() => hasMessages(), 60000, 300);
        if (!r) res = { outcome: 'fail', text: `why:no-response ${where()}` };
        else {
          const c = await collectZip(help.expect || '');
          cards = c.cards;
          res = c.got ? { outcome: 'collected', text: '' } : { outcome: 'fail', text: `why:no-zip ${where()}` };
        }
      } else if (mode === 'uploadtest') {
        // Hanya lampirkan file uji ke chat baru, tanpa mengirim apa pun
        const e = await attachUploads(help.uploads || []);
        res = e ? { outcome: 'fail', text: 'why:attach-' + e + ' ' + where() } : { outcome: 'uploaded', text: '' };
      } else if (mode === 'work') {
        phase('siap');
        lap('siap');
        setInterval(scanNotices, 2000);
        let upErr = '';
        if (Array.isArray(help.uploads) && help.uploads.length) {
          uploadBegin('pasang lampiran');
          upErr = await attachUploads(help.uploads);
          uploadEnd(upErr ? 'gagal: ' + upErr : 'terpasang');
          lap('unggah');
        }
        const err = upErr ? 'attach-' + upErr : await typeAndSend(help.baitCmd || '', Array.isArray(help.uploads) && help.uploads.length > 0);
        if (!upErr) lap('kirim');
        if (err) await clearDraftFiles();   // pesan tidak terkirim: lampiran jangan tertinggal di draf
        let gotZip = false;
        if (err) res = limitText() ? { outcome: 'limit', text: limitText() } : { outcome: 'fail', text: `why:${err} ${where()}` };
        else {
          sent = true;
          logUp('terkirim', { karakter: (help.baitCmd || '').length, lampiran: (help.uploads || []).length });
          res = await watchWork();
          uploadEnd('sesi selesai');
          lap('kerja');
          if (/^why:no-start/.test(res.text || '')) sent = false;   // chat tidak pernah terbentuk: aplikasi mengirim ulang tanpa menghitung percobaan tahap
          if (help.expect === 'shiro' && res.outcome !== 'loggedout') {
            const c = await collectZip('shiro');
            cards = c.cards;
            gotZip = c.got > 0;
            lap('unduh');
          } else if ((res.outcome === 'done' || res.outcome === 'paused') && help.expect) {
            const c = await collectZip(help.expect);
            cards = c.cards;
            gotZip = c.got > 0;
            lap('unduh');
          }
        }
        // Data percakapan hanya untuk diagnosa: lewati kalau tahap sukses (hemat satu unduhan JSON besar). Tetap diambil saat limit/gagal.
        const needData = !(res.outcome === 'done' && (gotZip || !help.expect));
        if (res.outcome !== 'loggedout' && needData) { data = await buildData(); lap('data'); }
      } else if (mode === 'send' || mode === 'continue') {
        const cmd = mode === 'send' ? 'Hi' : (help.baitCmd || 'Continue');
        const err = await typeAndSend(cmd);
        // Gagal terkirim karena kolom chat dikunci banner limit yang baru muncul: itu hasil limit, bukan kegagalan
        if (err) res = limitText() ? { outcome: 'limit', text: limitText() } : { outcome: 'fail', text: `why:${err} ${where()}` };
        else {
          const r = await waitOutcome(mode === 'send' ? 90000 : 15000, mode === 'send');
          if (!r) res = { outcome: 'fail', text: `why:no-response ${where()}` };
          else if (mode === 'continue') res = { outcome: r.outcome === 'free' ? 'sent' : r.outcome, text: r.text };
          else res = r;
        }
      } else if (mode === 'verify') {
        const r = await waitFor(() => limitText() || hasMessages(), 90000, 300);
        if (!r) res = { outcome: 'fail', text: `why:no-response ${where()}` };
        else {
          const lt = limitText();
          res = lt ? { outcome: 'limit', text: lt } : { outcome: 'free', text: '' };
        }
      } else if (mode === 'delete') {
        // Dijalankan app setelah pancingan dan pengecekan akun ini selesai: hapus chat pancingan
        const r = await waitFor(() => hasMessages(), 60000, 300);
        if (!r) res = { outcome: 'fail', text: `why:no-response ${where()}` };
        else {
          let ok = await deleteChat();
          const swept = await deleteGreetings();   // sapu juga chat "Greeting" lain di akun ini
          if (swept > 0) ok = true;
          res = ok ? { outcome: 'deleted', text: '', deleted: true } : { outcome: 'fail', text: `why:delete-failed ${where()}` };
        }
      }
    } catch (e) {
      res = { outcome: 'fail', text: `why:error ${(e && e.message) || e}` };
    }
    if (phases.length) cards = 'fase: ' + phases.join(', ') + (cards ? ' | ' + cards : '');
    await send({ type: 'baitResult', outcome: res.outcome, text: res.text || '', url: location.href, deleted: !!res.deleted, data, sent, cards });
  }

  // ---------- Isi email dan command ----------
  async function fillEmail(email) {
    const end = Date.now() + 25000;
    while (Date.now() < end) {
      const i = [...document.querySelectorAll('input[type="email"]')].find(vis);
      if (i) {
        if (!i.value) { i.focus(); setValue(i, email); }
        return;
      }
      if (composer()) return;
      await sleep(800);
    }
  }

  async function sendCommand(text) {
    const err = await typeAndSend(text);
    if (!err) await send({ type: 'commandDone' });
  }

  // ---------- Pelaporan status ----------
  function startReporting() {
    let last = '';
    let lastAt = 0;
    const tick = () => {
      const s = readState();
      if (s.state === 'unknown') return;   // halaman belum siap: jangan dilaporkan
      const key = `${s.state}|${s.text}|${location.pathname}`;
      const now = Date.now();
      if (key !== last || (s.state === 'busy' && now - lastAt > 4000)) {
        last = key;
        lastAt = now;
        send({ type: 'pageState', state: s.state, text: s.text, url: location.href });
      }
    };
    setInterval(tick, 1000);
    tick();
    // Kalau 15 detik tidak ada status yang dikenal: kirim sonde supaya aplikasi bisa menampilkan apa yang dilihat skrip
    setTimeout(() => {
      if (last) return;
      const n = (q) => document.querySelectorAll(q).length;
      const sonde = `sonde: composer=${composer() ? 1 : 0} editable=${n('[contenteditable="true"]')} textarea=${n('textarea')} tombol=${n('button')} panjang=${((document.body && document.body.innerText) || '').length} lebar=${window.innerWidth}`;
      send({ type: 'hello', url: location.href, title: sonde, challenge: isChallenge() });
    }, 15000);
  }

  // ---------- Tombol Paste email (tombol melayang aplikasi) ----------
  // Aplikasi menandai permintaan paste; skrip ini menanyakannya tiap 600 ms dan mengisi kolom yang sedang aktif.
  function pasteTarget() {
    const a = document.activeElement;
    if (a && a !== document.body && vis(a) && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return a;
    return [...document.querySelectorAll('input[type="email"]')].find(vis) || composer();
  }
  function startPasteWatcher() {
    setInterval(async () => {
      if (document.hidden) return;
      const r = await send({ type: 'pasteCheck' });
      if (!r || !r.paste || !r.email) return;
      const t = pasteTarget();
      if (t) { t.focus(); setValue(t, r.email); }
    }, 600);
  }

  // ---------- Mode Jawab ----------
  // Tombol ▶ di aplikasi menitipkan prompt soal. Skrip ini mengambilnya tiap 400 ms, mengisi kolom chat, mengirim, menunggu balasan
  // Claude selesai, lalu mengirim teks balasan (satu baris JSON berisi nomor pilihan) ke aplikasi lewat "answerReply".
  // Balasan dibaca hanya dari pesan Claude SETELAH pesan pengguna terakhir, supaya chat yang dipakai ulang tidak membawa jawaban lama.
  const USER_MSG_SEL = '[data-testid="user-message"]';
  const JSON_RE = /\{[^{}]*\}/;
  const answerText = () => replyEls().map(mdOf).join('\n').replace(/\u200b/g, '').trim();
  async function waitAnswerReply(before, ms) {
    const end = Date.now() + ms;
    // Pesan pengguna yang baru harus sudah tampil dulu, kalau tidak "pesan Claude setelah pesan terakhir" masih balasan lama
    await waitFor(() => document.querySelectorAll(USER_MSG_SEL).length > before, 8000, 150);
    let last = '', stable = 0, n = 0;
    while (Date.now() < end) {
      if (++n % 4 === 0) {
        const lt = limitText();
        if (lt) { await stopResponse(); return { err: 'limit: ' + lt.slice(0, 80) }; }
        if (isLoggedOut()) return { err: 'logout' };
      }
      const streaming = !!stopBtn();
      const cur = answerText();
      if (cur && JSON_RE.test(cur)) {   // JSON lengkap sudah ada: cukup, tidak perlu menunggu sisa balasan
        await sleep(200);
        const again = answerText();
        if (JSON_RE.test(again)) { if (stopBtn()) await stopResponse(); return { text: again }; }
      }
      if (cur && !streaming) {   // balasan tanpa JSON: selesai kalau tidak berubah ~1 detik
        if (cur === last) { if (++stable >= 4) return { text: cur }; } else { stable = 0; last = cur; }
      }
      await sleep(250);
    }
    return { err: 'waktu habis menunggu balasan' };
  }

  // Balasan skill scx-jawab: kode jawaban "[[SCX|no|kunci|isi]]" di baris pertama, lalu "[[SCX-INFO]]" + penjelasan, ditutup "[[SCX-END]]".
  // Begitu kode jawaban lengkap terbaca, onHigh(teks) dipanggil (aplikasi langsung menampilkan highlight). Penjelasan menyusul:
  // fungsi ini baru kembali setelah balasan selesai ditulis (penutup terbaca, atau teks tidak berubah ~1,5 detik).
  const SCX_CODE_RE = /\[\[SCX\|[^|\]\n]{0,12}\|[^|\]\n]{0,24}\|[^\]\n]{0,300}\]\]/g;
  const scxCount = (t) => (t.match(SCX_CODE_RE) || []).length;
  async function waitScxReply(before, ms, onHigh) {
    const end = Date.now() + ms;
    await waitFor(() => document.querySelectorAll(USER_MSG_SEL).length > before, 15000, 150);
    let last = '', stable = 0, n = 0, sent = 0, cur = '';
    while (Date.now() < end) {
      if (++n % 4 === 0) {
        const lt = limitText();
        if (lt) {
          if (scxCount(cur)) return { text: cur };   // jawaban utama sudah ada: pakai yang ada
          await stopResponse();
          return { err: 'limit: ' + lt.slice(0, 80) };
        }
        if (isLoggedOut() && !scxCount(cur)) return { err: 'logout' };
      }
      const streaming = !!stopBtn();
      cur = answerText();
      const c = scxCount(cur);
      if (c && c !== sent) { sent = c; try { await onHigh(cur); } catch (_) {} }
      if (cur.includes('[[SCX-END]]') && !streaming) return { text: cur };
      if (cur && !streaming) {
        if (cur === last) { if (++stable >= 6) return { text: cur }; } else { stable = 0; last = cur; }
      } else { stable = 0; }
      await sleep(250);
    }
    if (scxCount(cur)) return { text: cur };
    return { err: 'waktu habis menunggu balasan' };
  }

  function startAnswerWatcher() {
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      const r = await send({ type: 'answerCheck' });
      if (r && r.note && r.note.id) {   // catatan materi: lampirkan file, kirim, selesai begitu terkirim (Claude langsung bekerja)
        busy = true;
        const nid = r.note.id;
        try {
          const beforeNote = document.querySelectorAll(USER_MSG_SEL).length;   // jumlah pesan pengguna sebelum kirim: balasan lama tidak ikut terbaca
          let err = '';
          const lt0 = limitText();
          if (lt0) err = 'limit: ' + lt0.slice(0, 80);
          else if (isLoggedOut()) err = 'logout';
          if (!err && stopBtn()) await stopResponse();   // jawaban sebelumnya masih berjalan: hentikan supaya pesan baru bisa terkirim
          if (!err) {
            err = await attachUploads((r.note.files || []).map((f) => ({ name: f.name })), 'getNote');
            if (err) err = 'attach-' + err;
            else err = await typeAndSend(r.note.prompt || '', true);
          }
          if (err && !/^limit|^logout/.test(err)) {   // gagal karena akun limit / belum login: lapor supaya aplikasi pindah ke akun berikutnya
            const lt1 = limitText();
            if (lt1) err = 'limit: ' + lt1.slice(0, 80);
            else if (isLoggedOut()) err = 'logout';
          }
          if (!err) {   // terkirim: pantau ~2,5 detik kalau limit muncul tepat setelah kirim
            for (let k = 0; k < 8 && !err; k++) {
              await sleep(300);
              const lt2 = limitText();
              if (lt2) err = 'limit: ' + lt2.slice(0, 80);
              else if (isLoggedOut()) err = 'logout';
            }
          }
          await send({ type: 'noteResult', id: nid, err: err || '' });
          if (!err) {   // terkirim: tunggu jawaban skill, kirim highlight begitu kodenya ada, lalu balasan lengkap (dengan penjelasan)
            const rep = await waitScxReply(beforeNote, 100000, (t) => send({ type: 'answerHighlight', id: nid, text: t }));
            await send({ type: 'answerReply', id: nid, text: rep.text || '', err: rep.err || '' });
          }
        } catch (e) {
          await send({ type: 'noteResult', id: nid, err: String((e && e.message) || e) });
        }
        busy = false;
        return;
      }
      if (!r || !r.text) return;
      busy = true;
      const id = r.id || 0;
      try {
        const before = document.querySelectorAll(USER_MSG_SEL).length;
        const err = await typeAndSend(r.text);
        await send({ type: 'answerResult', id, err: err || '' });
        if (!err) {
          const rep = await waitAnswerReply(before, 70000);
          await send({ type: 'answerReply', id, text: rep.text || '', err: rep.err || '' });
        }
      } catch (e) {
        await send({ type: 'answerResult', id, err: String((e && e.message) || e) });
      }
      busy = false;
    }, 150);
  }

  async function main() {
    // Tanda hidup: aplikasi tahu skrip ini benar-benar jalan di halaman (dipakai untuk penjelasan kalau gagal)
    send({ type: 'hello', url: location.href, title: document.title || '', challenge: isChallenge() });

    phase('loginHelp');
    let help = null;
    let helpErr = '';
    for (let i = 0; i < 80; i++) {   // wait=true: halaman belum di-refresh. Jawaban kosong/error: coba lagi ~10 detik (jalur ke aplikasi kadang belum siap)
      help = await send({ type: 'loginHelp' });
      if (help && help.error) { helpErr = help.error; help = null; }
      if (help && !help.wait) break;
      if (!help && i >= 20) break;
      await sleep(500);
    }
    if (!help || help.wait) send({ type: 'hello', url: location.href, title: 'loginHelp-gagal: ' + (helpErr || (help && help.wait ? 'masih wait' : 'kosong')), challenge: false });
    help = help || {};
    if (help.bait) { await runBait(help); return; }
    if (help.email) fillEmail(help.email);
    startReporting();
    if (help.command) sendCommand(help.command);
    startPasteWatcher();
    if (help.answer) startAnswerWatcher();
  }
  main().catch((e) => { send({ type: 'hello', url: location.href, title: 'error: ' + ((e && e.message) || e), challenge: false }); });
})();
