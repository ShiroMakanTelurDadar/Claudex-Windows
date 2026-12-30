// Estafet: geser ke kiri di halaman utama (list akun) -> DAFTAR PROYEK (+ Proyek baru) -> ketuk satu proyek -> HALAMAN CHAT proyek itu:
// kolom chat di kiri (brief, rencana, tiap langkah, balasan Claude), panel di kanan (Cek akun, Pancing akun, Input file, Output file, List akun, Log).
// Panah bulat di pojok, tombol back Android, atau geser ke kanan dari tepi kiri = mundur satu halaman.
//
// Halaman ini hanya tampilan. Semua kerja estafet (rencana, langkah, ganti akun saat limit) tetap di relay.js, lewat window.Relay.
//   Kolom chat  : dibangun dari In/brief.md, State/log.jsonl, dan balasan mentah State/raw/*.md proyek yang dipilih.
//   Kotak ketik : tulis brief proyek (disimpan di In/brief.md). Hanya bisa sebelum rencana dibuat.
//   Input file  : file teks di In/ proyek (selain brief.md). Ikut ke prompt rencana dan tiap langkah.
//   Output file : file hasil di Out/ proyek. ⬇ menyalin ke folder Download.
//   List akun   : semua akun. Yang bernomor = ada di pool proyek (urutan = prioritas). Ketuk = masuk / keluar pool (saat proyek tidak berjalan).
(function () {
  'use strict';
  const RC = window.RelayCore;
  const R = () => window.Relay || null;
  const rready = () => { const r = R(); return !!(r && r.ready && r.ready()); };

  const MAX_FILE = 300 * 1024;    // byte: batas ukuran satu file input teks
  const MAX_ZIP = 30 * 1024 * 1024;   // byte: batas ukuran satu zip input (batas unggah claude.ai 30 MB per file)
  const LOG_SHOW = 150;           // jumlah catatan log terakhir yang ditampilkan di kolom chat

  // ---------- Keadaan ----------
  let page = null;           // halaman chat satu proyek
  let listPage = null, listEl = null;   // halaman daftar proyek
  let curName = '';          // nama proyek yang dipilih
  let job = null;            // job.json proyek itu (salinan terbaru)
  let timeline = '';         // penanda isi kolom chat terakhir (supaya tidak digambar ulang tanpa perubahan)
  let stagesOpen = false;    // panel Output: kelompok "Zip per tahap" terbuka atau tertutup
  let waitEl = null;          // gelembung "Bekerja di ..." yang sedang tampil (diperbarui langsung oleh liveUpdate)
  let liveBusy = false, liveSig = '';
  let accSig = '';            // tanda isi panel akun terakhir (supaya tidak digambar ulang kalau tidak berubah)
  let settleT = null;         // pewaktu: halaman geser selesai -> halaman di bawahnya disembunyikan (hemat gambar ulang)
  let pendingMark = '';       // penanda yang sedang digambar; jadi timeline setelah berhasil
  let timer = null;
  let titleEl = null, actBtn = null, moreBtn = null, barEl = null, stEl = null;
  let msgsEl = null, inputEl = null, sendBtn = null, cbarEl = null;
  let inEl = null, outEl = null, accEl = null, fileIn = null, logEl = null;
  let logText = '', logMark = '';
  let inFiles = [], outFiles = [];

  const name = (a) => (typeof shortName === 'function' ? shortName(a.name) : a.name);
  const accs = () => (typeof accounts !== 'undefined' ? accounts : []);
  const jp = (rest) => `${curName}/${rest}`;
  // Form aset: saat jeda aset, atau proyek selesai HANYA kalau diminta lewat ✎ Revisi > Upload ulang aset
  let assetFor = '';
  const assetMode = () => !!(job && job.type === 'shiro' && job.plan && (job.status === 'waiting_assets' || (job.status === 'done' && assetFor === curName)) && !running());
  const running = () => !!(R() && R().isRunning && R().isRunning(curName));
  const hhmm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

  // ---------- Isi pesan: teks + blok kode (tanpa innerHTML) ----------
  function fillBody(box, text) {
    box.replaceChildren();
    const parts = String(text || '').split(/```/);
    parts.forEach((p, i) => {
      if (i % 2 === 1) {
        const nl = p.indexOf('\n');
        const code = nl >= 0 && /^[\w+#.-]*$/.test(p.slice(0, nl).trim()) ? p.slice(nl + 1) : p;
        box.append(el('pre', { class: 'cmcode', text: code.replace(/\n$/, '') }));
      } else if (p.trim()) {
        box.append(el('div', { class: 'cmtext', text: p.replace(/^\n+|\n+$/g, '') }));
      }
    });
    if (!box.childNodes.length) box.append(el('div', { class: 'cmtext', text: '' }));
  }
  const bubble = (role, text) => { const b = el('div', { class: `cpmsg ${role}` }); fillBody(b, text); return b; };

  // ---------- Kolom chat: alur proyek ----------
  // Satu baris log -> kalimat singkat. null = tidak ditampilkan.
  function logLine(o) {
    const acc = o.account ? ` (${shortName(o.account)})` : '';
    switch (o.ev) {
      case 'created': return 'Proyek dibuat.';
      case 'start': return `Mulai. Akun di pool: ${o.pool}.`;
      case 'send': return `${o.tag === 'plan' ? 'Meminta rencana' : 'Mengirim langkah ' + o.tag} ke ${shortName(o.account || '')}...`;
      case 'plan': return `Rencana siap: ${o.steps} langkah.`;
      case 'plan-bad': return `Rencana belum valid (${o.err || ''}), diulang. Percobaan ${o.try}.`;
      case 'files': return `${o.saved} file disimpan (${o.got}/${o.of}).`;
      case 'step-done': return `Langkah ${o.tag} selesai${acc}${o.ms ? ' · ' + RC.fmtDur(o.ms) : ''}.`;
      case 'incomplete': return `Langkah ${o.tag} belum lengkap, kurang: ${(o.missing || []).join(', ')}`;
      case 'wait-limit': return `Semua akun limit. Lanjut otomatis jam ${atShort(o.until)}.`;
      case 'no-account': return 'Tidak ada akun yang bisa dipakai. Cek login akun.';
      case 'chat-del': return `Chat lama dihapus${acc}.`;
      case 'chat-del-fail': return `Gagal menghapus chat lama${acc} (percobaan ${o.try}).`;
      case 'assets': return `${o.files} file aset dikirim. Langkah ${o.tag} ditambahkan.`;
      case 'revision': return `Revisi ${o.n} diminta. Langkah ${o.tag} ditambahkan.`;
      case 'split-start': return `Memecah tahap ${o.tag || ''} jadi tahap yang lebih kecil...`;
      case 'split-ok': return `Tahap berhasil dipecah. Rencana sekarang ${o.steps} langkah.`;
      case 'stage-fail': return `Langkah ${o.tag} gagal di ${shortName(o.account || '')} (tanpa zip).`;
      case 'no-zip': return `Langkah ${o.tag}: zip belum terunduh (percobaan ${o.try}).`;
      case 'cancelled': return 'Dibatalkan.';
      case 'wait-assets': return 'Jeda: naskah dan narasi sudah jadi. Menunggu aset dari kamu.';
      case 'assets-skip': return 'Lanjut tanpa aset.';
      case 'ilus-siap': return `Contoh ilustrasi siap (${o.video} video). Menunggu persetujuan kamu.`;
      case 'ilus-kurang': return `Langkah ${o.tag}: contoh video belum ada, diminta ulang (percobaan ${o.try}).`;
      case 'ilus-setuju': return 'Ilustrasi disetujui. Lanjut ke tahap berikutnya.';
      case 'ilus-revisi': return `Revisi ilustrasi ${o.n} dikirim${o.gambar ? ` (${o.gambar} gambar)` : ''}.`;
      case 'done': return `Proyek selesai${o.total ? ` · total ${RC.fmtDur(o.total)} (kerja ${RC.fmtDur(o.work)}${o.wait >= 1000 ? ', tunggu limit ' + RC.fmtDur(o.wait) : ''})` : ''}.`;
      case 'failed': return 'Gagal: ' + (o.msg || '');
      case 'error': return 'Error: ' + (o.msg || '');
      case 'result': {
        if (o.state === 'limit') return `Akun ${shortName(o.account || '')} kena limit. Pindah ke akun berikutnya.`;
        if (o.state === 'loggedout') return `Akun ${shortName(o.account || '')} belum login. Dilewati.`;
        if (o.state === 'fail') return `Gagal di ${shortName(o.account || '')}${o.why ? ': ' + o.why : ''}.`;
        return `Balasan dari ${shortName(o.account || '')}: ${o.chars} karakter${o.ms ? ' · ' + RC.fmtDur(o.ms) : ''}${o.timedOut ? ' (waktu habis)' : ''}.`;
      }
      default: return null;
    }
  }

  async function buildTimeline() {
    const r = R();
    const fs = r.fs;
    const [brief, logTxt] = await Promise.all([fs.read(jp('In/brief.md')), fs.read(jp('State/log.jsonl'))]);
    const evs = [];
    for (const l of String(logTxt || '').split('\n')) { if (!l) continue; try { evs.push(JSON.parse(l)); } catch (_) {} }
    // Penanda perubahan: panjang log + status + jumlah balasan
    const mark = `${curName}|${evs.length}|${job && job.status}|${job && job.seq}|${job && job.lastAccount}|${job && job.current}|${running() ? 1 : 0}|${job && job.type}|${job && job.plan ? job.plan.steps.length : 0}|${(job && job.illus && job.illus.n) || 0}`;
    if (mark === timeline) return null;
    pendingMark = mark;   // baru dianggap tampil setelah berhasil digambar (kalau galat, dicoba lagi di detik berikutnya)

    const kids = [];
    // Jenis Doc, sebelum rencana dibuat: template menggantikan brief tertulis. Sesudahnya brief hasil template tampil sebagai gelembung biasa.
    const docForm = !!(job && job.type === 'doc' && !job.plan && window.DocTpl);
    if (docForm) kids.push(window.DocTpl.node(curName, job.form, { disabled: () => !!(job && job.plan) || running(), onChange: saveForm }));
    else if (brief) kids.push(bubble('user', brief));
    if (job && job.plan) {
      const lines = job.plan.steps.map((s, i) => `${(job.steps[s.id] || {}).status === 'done' ? '✓' : '○'} ${i + 1}. ${s.title}  →  ${(s.outputs || [s.zip]).join(', ')}`);
      kids.push(bubble('ai plan', 'Rencana:\n' + lines.join('\n')));
    }
    // Balasan mentah: Nth log "result" = seq N. Hanya beberapa terakhir yang masih tersimpan.
    const rawBySeq = new Map();
    for (const p of (job && job.raw) || []) { const m = /-(\d+)\.md$/.exec(p); if (m) rawBySeq.set(+m[1], p); }
    let seq = 0;
    const shown = evs.slice(-LOG_SHOW);
    const skippedResults = evs.length - shown.length ? evs.slice(0, evs.length - shown.length).filter((e) => e.ev === 'result').length : 0;
    seq = skippedResults;
    for (const o of shown) {
      if (o.ev === 'created' || o.ev === 'plan') { if (o.ev === 'plan') { /* ringkasan rencana sudah jadi gelembung sendiri */ } continue; }
      const line = logLine(o);
      if (!line) continue;
      kids.push(el('div', { class: `cpmsg sys ${/Gagal|Error|limit|belum/i.test(line) ? 'warn' : ''}${o.ev === 'done' ? ' fin' : ''}`, text: `${hhmm(o.t)}  ${o.ev === 'done' ? '✓ ' : ''}${line}` }));
      if (o.ev === 'result') {
        seq++;
        const raw = rawBySeq.get(seq);
        if (raw && o.state !== 'limit') {
          let t = '';
          try { t = await fs.read(raw); } catch (_) { t = ''; }
          if (t) kids.push(bubble('ai', t.length > 6000 ? t.slice(0, 6000) + '\n\n… (dipotong di tampilan, utuh ada di State/raw)' : t));
        }
      }
    }
    const finished = !!(job && (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled'));
    if (job && job.status === 'done' && !shown.some((o) => o.ev === 'done')) {
      // Proyek lama tanpa catatan "done": tetap tampilkan keterangan selesai
      const lastT = evs.length ? evs[evs.length - 1].t : Date.now();
      kids.push(el('div', { class: 'cpmsg sys fin', text: `${hhmm(lastT)}  ✓ Proyek selesai.` }));
    }
    // Contoh ilustrasi menunggu persetujuan: video + gambar, tombol Setujui / Revisi
    if (job && job.status === 'waiting_review' && !running() && window.IllusReview) {
      try { kids.push(await window.IllusReview.node({ name: curName, job })); } catch (e) { kids.push(el('div', { class: 'cpmsg sys warn', text: 'Contoh ilustrasi tidak bisa dibuka: ' + ((e && e.message) || e) })); }
    }
    // Form Asset Video (daftar aset dari zip), hanya saat assetMode(). Dikirim lewat tombol ➤, bukan ▶.
    if (assetMode() && window.AssetForm) {
      try {
        const gate = job.status === 'waiting_assets';
        const zip = (gate ? job.plan.steps.find((s) => s.gate) : job.plan.steps[job.plan.steps.length - 1]).zip;
        if ((await fs.list(jp('Out'))).some((f) => f.path === zip)) {
          kids.push(window.AssetForm.node({ name: curName, zip, gate }));
          if (!gate) kids.push(el('button', { type: 'button', class: 'btn-g rb', text: 'Batal upload aset', onclick: () => { assetFor = ''; refreshAll(true); } }));
        }
      } catch (_) { /* tanpa form kalau zip tidak terbaca */ }
    }
    if (job && job.type === 'shiro' && job.plan && !running() && !assetMode() && job.status !== 'done' && job.status !== 'cancelled' && job.status !== 'waiting_review' && window.AssetForm) {
      kids.push(window.AssetForm.latarButton(curName, () => inputEl.value.trim()));
    }
    if (running() && !finished) {
      waitEl = el('div', { class: 'cpmsg ai wait', text: `Bekerja${job && job.lastAccount ? ' di ' + shortName(job.lastAccount) : ''}...` });
      kids.push(waitEl);
      liveBusy = false; liveSig = '';
      setTimeout(liveUpdate, 0);   // isi langsung begitu gelembung terpasang, tanpa menunggu tick berikutnya
    } else waitEl = null;
    if (!kids.length) kids.push(el('div', { class: 'cmempty', text: (job && RC.typeInfo(job.type) ? RC.typeInfo(job.type).hint + '\n' : 'Tulis brief proyek di kolom chat bawah, lalu ➤.\n') + 'Setelah itu ketuk ▶ untuk mulai.' }));
    return kids;
  }

  // Kemajuan langsung: salinan balasan Claude yang sedang mengalir di sesi tersembunyi + fase + lama. Hanya mengubah teks satu gelembung.
  const FASE = { 'tunggu-composer': 'membuka chat', siap: 'siap', loginHelp: 'menyambung', unggah: 'mengunggah lampiran', kirim: 'mengirim prompt', kerja: 'Claude menulis', unduh: 'mengunduh zip', data: 'mengambil data chat' };
  // Status unggah. Persen = PERKIRAAN dari kecepatan unggahan sebelumnya (claude.ai tidak memberi persen asli), ditahan di 95%.
  const RATE_KEY = 'claudex.upRate';   // byte per detik
  const upRate = () => { try { return Number(localStorage.getItem(RATE_KEY)) || 0; } catch (_) { return 0; } };
  let upSeen = null;   // unggahan yang sedang diamati: { byte, detik }
  function upInfo(r) {
    if (r.upOn && r.upByte > 0) {
      upSeen = { byte: r.upByte, detik: r.upDetik };
      const rate = upRate();
      const pct = rate ? Math.min(95, Math.floor((r.upDetik * rate * 100) / r.upByte)) : null;
      const est = rate ? ` · ±${pct}% dari perkiraan ${RC.fmtDur((r.upByte / rate) * 1000)}` : ' · belum ada data kecepatan';
      return { pct, text: `Mengunggah ${(r.upByte / 1048576).toFixed(1)} MB · ${RC.fmtDur(r.upDetik * 1000)}${est}` };
    }
    // Unggahan tuntas (fase kerja): catat kecepatannya untuk perkiraan berikutnya
    if (upSeen && String(r.fase || '').startsWith('kerja')) {
      if (r.upDetik >= 5) { try { localStorage.setItem(RATE_KEY, String(Math.round(upSeen.byte / r.upDetik))); } catch (_) {} }
      upSeen = null;
    }
    return null;
  }

  async function liveUpdate() {
    if (liveBusy || !waitEl || !running() || !shown(page) || (job && (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled'))) return;
    const G = (typeof P !== 'undefined' && P.GeckoBrowser) || null;
    if (!G || !G.workLive) return;
    liveBusy = true;
    try {
      const r = await G.workLive();
      if (!waitEl || !r || !r.active) return;
      const f = String(r.fase || '').split(':')[0];
      const head = `Bekerja${job && job.lastAccount ? ' di ' + shortName(job.lastAccount) : ''} · ${FASE[f] || f || 'memulai'} · ${RC.fmtDur((r.detik || 0) * 1000)}`;
      const body = String(r.partial || '');
      const up = upInfo(r);
      const sig = head + '|' + body.length + '|' + (up ? up.text : '');
      if (sig === liveSig) return;
      liveSig = sig;
      // Ujung balasan saja (maks 1500 karakter) supaya gelembung tetap ringan
      const tail = body.length > 1500 ? '…' + body.slice(-1500) : body;
      waitEl.textContent = head + (tail ? '\n\n' + tail : '');
      waitEl.classList.toggle('live', !!tail);
      if (up) {
        const fill = el('i', up.pct == null ? { class: 'indet' } : { style: `width:${up.pct}%` });
        waitEl.append(el('div', { class: 'upbox' }, el('div', { text: up.text }), el('div', { class: 'rbar upbar' }, fill)));
      }
      const stick = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 160;
      if (stick) msgsEl.scrollTop = msgsEl.scrollHeight;
    } catch (_) { /* abaikan */ } finally { liveBusy = false; }
  }

  async function renderMsgs(force) {
    if (!msgsEl) return;
    if (force) timeline = '';
    if (!rready()) { msgsEl.replaceChildren(el('div', { class: 'cmempty', text: 'Fitur estafet hanya jalan di APK terbaru.' })); return; }
    if (!curName) { timeline = ''; msgsEl.replaceChildren(el('div', { class: 'cmempty', text: 'Pilih proyek dari daftar proyek.' })); return; }
    let kids = null;
    try { kids = await buildTimeline(); } catch (_) { return; }
    if (!kids) return;
    const stick = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 120;
    msgsEl.replaceChildren(...kids);
    timeline = pendingMark;
    if (stick) msgsEl.scrollTop = msgsEl.scrollHeight;
  }

  // ---------- Kepala: judul proyek, tombol aksi, progres ----------
  function syncJob() {
    const jobs = (R() && R().getJobs && R().getJobs()) || [];
    job = jobs.find((j) => j.name === curName) || null;
    return jobs;
  }

  // Tulis teks hanya kalau berubah: menulis teks yang sama tetap memaksa hitung ulang tata letak
  const setText = (e, t) => { if (e.textContent !== t) e.textContent = t; };

  let splitB = null;
  let revB = null;   // tombol ✎ Revisi (panel samping, di antara Output file dan List akun)
  function renderHead() {
    if (!titleEl) return;
    syncJob();
    setText(titleEl, curName || '');
    const run = running();
    const has = !!job;
    actBtn.disabled = !has || (!run && job.status === 'done');
    setText(actBtn, run ? '■' : '▶');
    actBtn.setAttribute('aria-label', run ? 'Batalkan proyek' : 'Mulai / lanjutkan proyek');
    actBtn.classList.toggle('stop', run);
    moreBtn.disabled = !has;
    if (splitB) { const ok = !!(job && job.plan && job.status === 'failed' && !run); splitB.disabled = !ok; splitB.classList.toggle('on', ok); }
    // Revisi: hanya proyek SELESAI jenis Claudex S / Doc / vid, dan hanya saat tidak berjalan
    if (revB) { const ok = !!(job && job.plan && job.status === 'done' && !run && RC.canRevise(job.type)); revB.disabled = !ok; revB.classList.toggle('on', ok); revB.hidden = !(job && RC.canRevise(job.type)); }
    const assets = assetMode();
    const locked = !!(job && job.plan) && !assets;
    inputEl.disabled = locked;
    inputEl.placeholder = assets ? 'catatan untuk aset (opsional), lalu ➤ untuk kirim' : locked ? 'rencana sudah dibuat' : job && job.type === 'doc' ? 'catatan tambahan (opsional)' : job && job.type === 'shiro' ? 'kolom chat (deskripsi video)' : job && RC.isBaseType(job.type) ? 'kolom chat (permintaan)' : 'kolom chat (brief proyek)';
    sendBtn.disabled = locked;
    // Jenis Doc memakai template, jadi kolom ketik dan tombol kirim (➤) disembunyikan
    { const hide = !!(job && job.type === 'doc'); if (cbarEl && (cbarEl.style.display === 'none') !== hide) cbarEl.style.display = hide ? 'none' : ''; }
    const total = job && job.plan ? job.plan.steps.length : 0;
    const done = job && job.plan ? job.plan.steps.filter((s) => (job.steps[s.id] || {}).status === 'done').length : 0;
    { const w = `${total ? Math.round((done / total) * 100) : 0}%`; if (barEl.firstChild.style.width !== w) barEl.firstChild.style.width = w; }
    const tv = job ? RC.timerView(job, Date.now()) : null;
    setText(stEl, job ? `${R().statusText(job)}${total ? ` · langkah ${done}/${total}` : ''}${tv ? ` · ⏱ ${RC.fmtDur(tv.total)}` : ''}` : (rready() ? '' : 'Butuh APK terbaru'));
  }

  async function onAct() {
    const r = R();
    if (!r || !job) return;
    if (running()) r.cancelRun(); else { await flushForm(); r.runJob(job.name); }
    setTimeout(refreshAll, 400);
  }

  // Revisi: kotak isian permintaan revisi. Kirim = tambah satu tahap revisi di ujung rencana, lalu proyek berjalan lagi dari zip hasil akhir.
  function onRevise() {
    const r = R();
    if (!r || !job || !curName) { toast('Pilih proyek dulu.'); return; }
    if (!RC.canRevise(job.type)) { toast('Revisi hanya ada di Claudex S, Claudex Doc, dan Claudex vid.', 5000); return; }
    if (job.status !== 'done') { toast('Revisi bisa diminta setelah proyek selesai.', 5000); return; }
    const name = curName;
    const ta = el('textarea', { class: 'cinput revta', rows: '6', maxlength: String(RC.REVISION_MAX), placeholder: job.type === 'doc' ? 'Tulis revisinya, mis. ganti judul BAB II, tambah 2 referensi, ubah margin kiri jadi 4 cm' : job.type === 'shiro' ? 'Tulis revisinya, mis. ubah narasi scene 3, kamera lebih dekat, tambah subtitle' : 'Tulis revisinya, mis. file mana yang diubah dan bagaimana', 'aria-label': 'Isi revisi' });
    const cnt = el('div', { class: 'hint2', text: `0/${RC.REVISION_MAX}` });
    ta.addEventListener('input', () => { cnt.textContent = `${ta.value.length}/${RC.REVISION_MAX}`; });
    const go = el('button', { type: 'button', class: 'btn sm rb', text: '➤ Kirim revisi' });
    // Claudex vid: form aset baru tampil kalau revisinya memang perlu upload ulang aset
    const up = job.type === 'shiro' ? el('button', { type: 'button', class: 'btn-g rb', text: '⬆ Upload ulang aset', onclick: () => { const t = ta.value.trim(); m.remove(); assetFor = name; inputEl.value = t; refreshAll(true); } }) : null;
    const m = r.modal(
      el('b', { text: `Revisi: ${name}` }),
      el('div', { class: 'hint2', text: 'Revisi dikerjakan dari hasil akhir yang sudah ada. Yang tidak kamu sebut tidak diubah.' }),
      ta, cnt,
      el('div', { class: 'rbtns' }, go, up, el('button', { type: 'button', class: 'btn-g rb', text: 'Batal', onclick: () => m.remove() })),
    );
    go.onclick = async () => {
      const t = ta.value.trim();
      if (t.length < 5) { toast('Tulis dulu apa yang mau direvisi.'); return; }
      go.disabled = true;
      m.remove();
      try { await r.addRevision(name, t); } catch (e) { toast('Revisi gagal: ' + ((e && e.message) || e), 7000); }
      setTimeout(refreshAll, 300);
    };
    setTimeout(() => { try { ta.focus(); } catch (_) {} }, 50);
  }

  function onMore() {
    const r = R();
    if (!r) return;
    const m = r.modal(
      el('b', { text: curName ? `Proyek: ${curName}` : 'Menu estafet' }),
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn sm rb', text: '+ Proyek baru', onclick: () => { m.remove(); newProject(); } }),
      ),
      ...(curName ? [el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: '📄 Log', onclick: () => { m.remove(); r.showLog(curName); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: '📋 Salin log', onclick: () => { m.remove(); r.copyLogText(curName); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: '🗑 Hapus', onclick: async () => { m.remove(); const n = curName; await r.deleteProject(n); const still = (r.getJobs() || []).some((j) => j.name === n); if (!still) closeChat(false); } }),
      )] : []),
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: '⚙ Pengaturan', onclick: () => { m.remove(); r.settingsForm(); } }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Tutup', onclick: () => m.remove() }),
      ),
    );
  }

  // ---------- Kotak ketik: brief proyek ----------
  // Brief disimpan di In/brief.md. Teks berikutnya (sebelum rencana dibuat) ditambahkan di bawahnya.
  async function onSend() {
    // Proyek vid selesai: ➤ = kirim aset dari form dan langsung jalankan proyek (isi kotak = catatan tambahan)
    if (assetMode() && window.AssetForm) {
      sendBtn.disabled = true;
      try { if (await window.AssetForm.submit(curName, inputEl.value.trim())) { assetFor = ''; inputEl.value = ''; autosize(); } } finally { sendBtn.disabled = false; }
      setTimeout(refreshAll, 400);
      return;
    }
    const t = inputEl.value.trim();
    if (!t) return;
    if (!rready()) { toast('Butuh APK versi terbaru (fitur estafet belum ada di APK ini).'); return; }
    if (!curName || !job) { toast('Pilih proyek dulu.'); return; }
    if (job.plan) { toast('Rencana sudah dibuat, brief tidak bisa diubah lagi.'); return; }
    if (running()) { toast('Proyek sedang berjalan.'); return; }
    const fs = R().fs;
    const old = ((await fs.read(jp('In/brief.md'))) || '').trim();
    { const L = RC.limitsFor(job.type);
      if (L && (old ? old.length + 2 : 0) + t.length > L.maxBrief) { toast(`Brief maks ${L.maxBrief} karakter di Claudex (sekarang ${(old ? old.length + 2 : 0) + t.length}). Persingkat atau pakai Claudex S.`, 6000); return; } }
    await fs.write(jp('In/brief.md'), old ? old + '\n\n' + t : t);
    inputEl.value = '';
    autosize();
    await renderMsgs(true);
    toast('Brief disimpan. Ketuk ▶ untuk memulai.', 5000);
  }

  // Template Doc: simpan pilihan ke job.form dan susun ulang In/brief.md. Ditunda 0,6 detik supaya tidak menulis tiap ketukan; flushForm() menuntaskan segera (dipanggil sebelum ▶).
  let formT = null, formPending = null;
  async function writeForm(name, form) {
    try {
      const cur = await R().loadJob(name);
      if (!cur || cur.plan || cur.type !== 'doc') return;
      cur.form = form;
      await R().saveJob(cur);
      await R().fs.write(`${name}/In/brief.md`, RC.buildDocBrief(form));
    } catch (_) { /* disimpan lagi pada ketikan berikutnya */ }
  }
  function saveForm(form) {
    formPending = { name: curName, form };
    clearTimeout(formT);
    formT = setTimeout(() => { const p = formPending; formPending = null; if (p) writeForm(p.name, p.form); }, 600);
  }
  async function flushForm() {
    clearTimeout(formT);
    const p = formPending; formPending = null;
    if (p) await writeForm(p.name, p.form);
  }

  function autosize() {
    if (!inputEl) return;
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + 'px';
  }

  // ---------- Panel kanan: file ----------
  async function refreshFiles() {
    inFiles = []; outFiles = [];
    if (curName && rready()) {
      try {
        const fs = R().fs;
        inFiles = (await fs.list(jp('In'))).filter((f) => f.path !== 'brief.md');
        outFiles = await fs.list(jp('Out'));
      } catch (_) {}
    }
    renderFiles();
  }

  function fileRow(f, kind) {
    const kids = [el('span', { class: 'cfname', text: f.path, title: f.path })];
    kids.push(el('button', { type: 'button', class: 'cfbtn', text: '✕', 'aria-label': 'Hapus', onclick: () => delFile(kind, f.path) }));
    return el('div', { class: 'cfile' }, ...kids);
  }

  function renderFiles() {
    const none = (t) => [el('div', { class: 'cfnone', text: t })];
    if (inEl) inEl.replaceChildren(...(inFiles.length ? inFiles.map((f) => fileRow(f, 'in')) : none('Kosong')));
    if (outEl) {
      if (!outFiles.length) { outEl.replaceChildren(...none('Kosong')); }
      else {
        // Proyek selesai: zip tahap terakhir = hasil akhir, ditampilkan sendiri di atas. Zip tahap lain dikelompokkan di bawahnya.
        const lastZip = job && job.status === 'done' && job.plan && job.plan.steps.length ? job.plan.steps[job.plan.steps.length - 1].zip : '';
        let fin = lastZip ? outFiles.find((f) => f.path === lastZip) : null;
        // Proyek belum selesai (mis. tertunda karena limit): zip tahap selesai yang paling akhir ditampilkan sendiri dan bisa diunduh; zip tahap sebelumnya dikelompokkan
        let finLabel = '★ Hasil akhir';
        if (!fin && job && job.status !== 'done' && job.plan && job.plan.steps.length) {
          const st = job.plan.steps;
          for (let i = st.length - 1; i >= 0; i--) {
            if (((job.steps || {})[st[i].id] || {}).status !== 'done') continue;
            const f = outFiles.find((x) => x.path === st[i].zip);
            if (f) { fin = f; finLabel = `◐ Tahap ${i + 1} dari ${st.length} (terakhir selesai, proyek belum tuntas)`; }
            break;
          }
        }
        const rest = outFiles.filter((f) => f !== fin);
        const kids = [];
        if (fin) {
          kids.push(el('div', { class: 'cfnone', text: finLabel }), fileRow(fin, 'out'));
          kids.push(el('button', { type: 'button', class: 'btn sm cfbig', text: '↓ Unduh', 'aria-label': 'Unduh hasil akhir ke penyimpanan perangkat', onclick: () => exportOne(fin.path) }));
          // Claudex vid di Windows: ekstrak zip proyek ke folder Download\Claudex supaya render.bat bisa diklik dua kali
          if (canExtract() && fin.path === lastZip) kids.push(el('button', { type: 'button', class: 'btn sm cfbig', text: '📂 Ekstrak', 'aria-label': 'Ekstrak zip proyek video ke folder Download', onclick: () => extractOne(fin.path) }));
        }
        if (rest.length) {
          if (fin) {
            // Zip per tahap bisa dibuka/ditutup (awalnya tertutup); daftar baris hanya digambar saat terbuka
            kids.push(el('button', { type: 'button', class: 'cfbtn', style: 'width:100%;text-align:left;padding:6px 8px', text: (stagesOpen ? '▾ ' : '▸ ') + `Zip per tahap (${rest.length})`, onclick: () => { stagesOpen = !stagesOpen; renderFiles(); } }));
            if (stagesOpen) kids.push(...rest.map((f) => fileRow(f, 'out')));
          } else kids.push(...rest.map((f) => fileRow(f, 'out')));
        }
        outEl.replaceChildren(...kids);
      }
    }
  }

  // ---- Saring zip input: buang aset berat (media, model biner, node_modules, dll) sebelum disimpan/dilampirkan ----
  const HEAVY_RE = /\.(mp4|mov|webm|mkv|avi|psd|glb|fbx|pmx|vrm|obj|wasm)$/i;   // selalu dibuang: video, model biner, wasm
  const MEDIA_RE = /\.(wav|mp3|ogg|flac|m4a|aac|png|jpe?g|gif|webp|bmp|svg)$/i;   // audio & gambar: boleh ikut, dengan batas
  const MEDIA_MAX = 1536 * 1024;          // per file media (ukuran di dalam zip)
  const ZIP_BUDGET = 22 * 1024 * 1024;    // total zip hasil saringan; media terbesar dibuang dulu kalau melebihi
  const HEAVY_DIR_RE = /(^|\/)(node_modules|\.git|dist|build|out|__MACOSX)\//;
  const HEAVY_SIZE = 2 * 1024 * 1024;   // file apapun di atas ini ikut dibuang

  // Baca daftar isi zip lalu tulis zip baru berisi entri yang dipertahankan. Entri disalin mentah (tanpa dekompresi).
  // Mengembalikan null kalau tidak ada yang dibuang atau zip tidak bisa dibaca (zip64, rusak): pakai zip asli.
  function filterZip(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let e = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) { if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; } }
    if (e < 0) return null;
    const total = dv.getUint16(e + 10, true), cdSize = dv.getUint32(e + 12, true), cdOff = dv.getUint32(e + 16, true);
    if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) return null;
    const dec = new TextDecoder();
    const ents = [];
    let p = cdOff;
    for (let k = 0; k < total; k++) {
      if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) return null;
      const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      ents.push({ cd: p, cdLen: 46 + nl + xl + cl, off: dv.getUint32(p + 42, true), usize: dv.getUint32(p + 24, true), name: dec.decode(u8.subarray(p + 46, p + 46 + nl)) });
      p += 46 + nl + xl + cl;
    }
    // Ujung data tiap entri = awal entri berikutnya (menangani data descriptor)
    const offs = ents.map((x) => x.off).sort((a, b) => a - b);
    for (const x of ents) { const i = offs.indexOf(x.off); x.end = i + 1 < offs.length ? offs[i + 1] : cdOff; }
    const keep = [], dropped = [];
    for (const x of ents) {
      const dir = /\/$/.test(x.name);
      const media = MEDIA_RE.test(x.name);
      const heavy = !dir && (HEAVY_RE.test(x.name) || HEAVY_DIR_RE.test(x.name) || (media ? (x.end - x.off) > MEDIA_MAX : x.usize > HEAVY_SIZE));
      (heavy ? dropped : keep).push(x);
    }
    // Anggaran total: kalau masih melebihi, buang media terbesar dulu
    let tot = keep.reduce((a, x) => a + (x.end - x.off), 0);
    if (tot > ZIP_BUDGET) {
      const med = keep.filter((x) => MEDIA_RE.test(x.name)).sort((a, b) => (b.end - b.off) - (a.end - a.off));
      for (const x of med) { if (tot <= ZIP_BUDGET) break; tot -= x.end - x.off; keep.splice(keep.indexOf(x), 1); dropped.push(x); }
    }
    if (!dropped.length) return null;
    let size = 22;
    for (const x of keep) size += (x.end - x.off) + x.cdLen;
    const out = new Uint8Array(size);
    const odv = new DataView(out.buffer);
    let w = 0;
    const newOff = [];
    for (const x of keep) { newOff.push(w); out.set(u8.subarray(x.off, x.end), w); w += x.end - x.off; }
    const cdStart = w;
    keep.forEach((x, i) => { out.set(u8.subarray(x.cd, x.cd + x.cdLen), w); odv.setUint32(w + 42, newOff[i], true); w += x.cdLen; });
    odv.setUint32(w, 0x06054b50, true);
    odv.setUint16(w + 8, keep.length, true); odv.setUint16(w + 10, keep.length, true);
    odv.setUint32(w + 12, w - cdStart, true); odv.setUint32(w + 16, cdStart, true);
    return { data: out, dropped: dropped.map((x) => ({ name: x.name, size: x.usize })), kept: keep.length };
  }

  async function writeBytes(path, u8) {
    const fs = R().fs;
    const CH = 3 * 128 * 1024;   // 384 KB per potongan (kelipatan 3 byte, supaya base64 tiap potongan tidak berpadding)
    for (let off = 0; off < u8.length; off += CH) {
      const buf = u8.subarray(off, off + CH);
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      await fs.writeB64(path, btoa(bin), off > 0);
    }
  }

  // Claudex (gratis): batas ukuran dan jumlah lampiran. true = ditolak (pesan sudah ditampilkan).
  async function freeBlocks(f) {
    const L = RC.limitsFor(job && job.type);
    if (!L) return false;
    if (f.size > L.maxFileBytes) { toast(`"${f.name}" ${(f.size / 1048576).toFixed(1)} MB. Claudex maks ${Math.round(L.maxFileBytes / 1048576)} MB per file. Pakai Claudex S untuk file lebih besar.`, 6000); return true; }
    const n = (await R().fs.list(jp('In'))).filter((x) => RC.isAttach(x.path, job.type)).length;
    if (n >= L.maxAttach) { toast(`Claudex maks ${L.maxAttach} lampiran. Hapus satu dulu atau pakai Claudex S.`, 6000); return true; }
    return false;
  }

  // File biner input (jenis Shiro / Doc): disimpan apa adanya di In/ dan dilampirkan ke chat saat rencana dan tahap 1
  async function addBin(f) {
    if (await freeBlocks(f)) return false;
    if (f.size > MAX_ZIP) { toast(`"${f.name}" terlalu besar (maks ${Math.round(MAX_ZIP / 1048576)} MB).`); return false; }
    const safe = (RC && RC.safePath ? RC.safePath(f.name) : f.name) || f.name.replace(/[^\w.-]/g, '_');
    try { await writeBytes(jp('In/' + safe), new Uint8Array(await f.arrayBuffer())); } catch (e) { toast(`Gagal menyimpan "${f.name}": ${(e && e.message) || e}`, 5000); return false; }
    const na = (await R().fs.list(jp('In'))).filter((x) => RC.isAttach(x.path, job.type)).length;
    if (na > RC.attachLimit(job.type)) toast(`Ada ${na} file lampiran. Hanya ${RC.attachLimit(job.type)} pertama yang dilampirkan ke chat.`, 5000);
    return true;
  }

  // Zip input: aset berat dibuang, sisanya disimpan di In/ lalu dilampirkan ke chat saat rencana dan tahap 1
  async function addZip(f) {
    const fs = R().fs;
    if (await freeBlocks(f)) return false;
    if (f.size > MAX_ZIP) { toast(`"${f.name}" terlalu besar (maks ${Math.round(MAX_ZIP / 1048576)} MB).`); return false; }
    let u8;
    try { u8 = new Uint8Array(await f.arrayBuffer()); } catch (e) { toast(`Gagal membaca "${f.name}": ${(e && e.message) || e}`, 5000); return false; }
    if (u8[0] !== 0x50 || u8[1] !== 0x4b) { toast(`"${f.name}" bukan file zip yang valid.`); return false; }
    const safe = (RC && RC.safePath ? RC.safePath(f.name) : f.name) || f.name.replace(/[^\w.-]/g, '_');
    let fl = null;
    if (!(job && RC.typeInfo(job.type))) { try { fl = filterZip(u8); } catch (_) { fl = null; } }   // jenis Shiro / Doc: zip dilampirkan utuh (GLB, mp3, dst. dibutuhkan skill)
    try {
      await writeBytes(jp('In/' + safe), fl ? fl.data : u8);
      if (fl) {
        const lines = fl.dropped.slice(0, 300).map((d) => `- ${d.name} (${Math.round(d.size / 1024)} KB)`);
        const note = `# Aset yang dibuang dari ${safe}\n\nFile berikut ADA di proyek asli tetapi tidak ikut zip (terlalu berat untuk dilampirkan). Kode boleh merujuknya lewat path ini; jangan dibuat ulang dan jangan dimasukkan ke zip hasil.\n\n${lines.join('\n')}${fl.dropped.length > 300 ? `\n- ...dan ${fl.dropped.length - 300} file lain` : ''}\n`;
        await fs.write(jp('In/ASSETS_' + safe.replace(/\.zip$/i, '') + '.md'), note);
        toast(`"${f.name}": ${fl.dropped.length} aset berat dibuang, ${Math.round(f.size / 1024)} KB jadi ${Math.round(fl.data.length / 1024)} KB.`, 5000);
      }
    } catch (e) { toast(`Gagal menyimpan "${f.name}": ${(e && e.message) || e}`, 5000); return false; }
    const nz = (await fs.list(jp('In'))).filter((x) => RC.attachRe(job && job.type).test(x.path)).length;
    const nmax = RC.attachLimit(job && job.type);
    if (nz > nmax) toast(`Ada ${nz} file lampiran. Hanya ${nmax} pertama yang dilampirkan ke chat.`, 5000);
    return true;
  }

  async function addInput(files) {
    if (!curName) { toast('Buat atau pilih proyek dulu.'); return; }
    const fs = R().fs;
    let n = 0;
    for (const f of files) {
      if (/\.zip$/i.test(f.name)) { if (await addZip(f)) n++; continue; }
      if (job && RC.isAttach(f.name, job.type)) { if (await addBin(f)) n++; continue; }   // jenis Shiro / Doc: mp3, glb, docx, pdf, gambar, dst. dilampirkan apa adanya
      if (f.size > MAX_FILE) { toast(`"${f.name}" terlalu besar (maks ${Math.round(MAX_FILE / 1024)} KB).`); continue; }
      let t = '';
      try { t = await f.text(); } catch (_) { t = ''; }
      if (!t || t.indexOf('\u0000') >= 0) { toast(`"${f.name}" bukan file teks.`); continue; }
      const safe = (RC && RC.safePath ? RC.safePath(f.name) : f.name) || f.name.replace(/[^\w.-]/g, '_');
      if (safe === 'brief.md') { toast('Nama brief.md dipakai untuk brief proyek. Ganti nama file.'); continue; }
      await fs.write(jp('In/' + safe), t);
      n++;
    }
    if (n) toast(`${n} file input ditambahkan. Ikut ke rencana dan langkah berikutnya.`);
    await refreshFiles();
  }

  async function delFile(kind, path) {
    try { await R().fs.del(jp((kind === 'in' ? 'In/' : 'Out/') + path)); } catch (_) {}
    await refreshFiles();
  }

  async function exportOne(path) {
    try {
      const have = (await window.Relay.fs.list(jp('Out'))).some((f) => f.path === path);
      if (!have) throw new Error('file tidak ada');
      const x = (typeof P !== 'undefined' && P.GeckoBrowser) || null;
      if (!x || !x.projExport) throw new Error('fitur simpan hanya ada di aplikasi Android (bukan di browser)');
      const res = await x.projExport({ path: jp('Out/' + path), name: `${curName}__${path.replace(/\//g, '__')}`, folder: curName });
      // Hasil akhir sudah aman di perangkat: zip tahap lain dihapus dari aplikasi (hanya kalau proyek selesai dan ini zip hasil akhir)
      let cleaned = 0;
      try {
        const lastZip = job && job.status === 'done' && job.plan && job.plan.steps.length ? job.plan.steps[job.plan.steps.length - 1].zip : '';
        if (lastZip && lastZip === path && R() && R().cleanStages) cleaned = await R().cleanStages(curName);
      } catch (_) {}
      toast('Tersimpan di ' + ((res && res.where) || 'folder Download') + (cleaned ? `. ${cleaned} zip tahap dihapus dari aplikasi.` : ''), 6000);
      if (cleaned) refreshFiles();
      showSaved(res || {}, path);
    } catch (e) { toast('Gagal menyimpan file: ' + ((e && e.message) || e), 8000); }
  }

  // Tombol Ekstrak hanya ada di proyek Claudex vid yang selesai, dan hanya bila aplikasi (Windows) punya projExtract
  function canExtract() {
    const x = (typeof P !== 'undefined' && P.GeckoBrowser) || null;
    return !!(x && x.projExtract && x.openFolder && job && job.type === 'shiro' && job.status === 'done');
  }

  async function extractOne(path) {
    const x = (typeof P !== 'undefined' && P.GeckoBrowser) || null;
    try {
      if (!x || !x.projExtract) throw new Error('fitur ekstrak hanya ada di aplikasi Windows');
      toast('Mengekstrak ' + path + ' ...', 3000);
      const res = await x.projExtract({ path: jp('Out/' + path), folder: curName, assets: ((job && job.assets) || []).map((p) => jp(p)) });
      showExtracted(res || {});
    } catch (e) { toast('Gagal mengekstrak: ' + ((e && e.message) || e), 8000); }
  }

  // Kotak setelah ekstrak: lokasi, ada/tidaknya render.bat, tombol Buka folder
  function showExtracted(res) {
    const r = R();
    const x = (typeof P !== 'undefined' && P.GeckoBrowser) || null;
    if (!r || !x) return;
    const kb = res.size ? (res.size >= 1048576 ? (res.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(res.size / 1024)) + ' KB') : '';
    const act = (fn, label) => async () => { try { await fn(); } catch (e) { toast(label + ': ' + ((e && e.message) || e), 6000); } };
    const m = r.modal(
      el('b', { text: '✓ Proyek diekstrak' }),
      el('div', { class: 'cfnone', text: `${res.where || ''}${res.files ? ` · ${res.files} file` : ''}${kb ? ' · ' + kb : ''}` }),
      el('div', { class: 'cfnone', text: res.render
        ? 'Klik dua kali render.bat di folder itu. Sebelumnya taruh narration.mp3 dan narration.srt di folder public (dan model/animasi yang diminta KEBUTUHAN_ASET).'
        : 'render.bat tidak ada di zip ini (dibuat skill shirovideo v2.5 ke atas). Jalankan manual: npm install, npm run prep, npm run render.' }),
      res.assets ? el('div', { class: 'cfnone', text: `${res.assets} file aset asli sudah dipasang ke folder public.` }) : el('div'),
      res.assetsMissed && res.assetsMissed.length ? el('div', { class: 'cfnone', text: `Tidak terpasang, salin manual: ${res.assetsMissed.join(', ')}` }) : el('div'),
      res.skipped ? el('div', { class: 'cfnone', text: `${res.skipped} entri dilewati karena nama tidak aman.` }) : el('div'),
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn sm rb', text: 'Buka folder', onclick: act(() => x.openFolder({ where: res.where }), 'Buka folder') }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Tutup', onclick: () => m.remove() }),
      ),
    );
  }

  // Kotak setelah file tersimpan: lokasi + Buka / Bagikan / Folder Download
  function showSaved(res, path) {
    const r = R();
    const x = (typeof P !== 'undefined' && P.GeckoBrowser) || null;
    if (!r || !x) return;
    const kb = res.size ? (res.size >= 1048576 ? (res.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(res.size / 1024)) + ' KB') : '';
    const act = (fn, label) => async () => { try { await fn(); } catch (e) { toast(label + ': ' + ((e && e.message) || e), 6000); } };
    const m = r.modal(
      el('b', { text: '✓ File tersimpan di perangkat' }),
      el('div', { class: 'cfnone', text: `${res.where || 'Download'}${kb ? ' · ' + kb : ''}` }),
      el('div', { class: 'rbtns' },
        ...(res.uri && x.openExported ? [
          el('button', { type: 'button', class: 'btn sm rb', text: 'Buka', onclick: act(() => x.openExported({ uri: res.uri, mime: res.mime || '*/*', mode: 'view' }), 'Buka') }),
          el('button', { type: 'button', class: 'btn-g rb', text: 'Bagikan', onclick: act(() => x.openExported({ uri: res.uri, mime: res.mime || '*/*', mode: 'send' }), 'Bagikan') }),
        ] : []),
        ...(x.openDownloads ? [el('button', { type: 'button', class: 'btn-g rb', text: 'Folder Download', onclick: act(() => x.openDownloads(), 'Folder') })] : []),
      ),
      el('div', { class: 'rbtns' }, el('button', { type: 'button', class: 'btn-g rb', text: 'Tutup', onclick: () => m.remove() })),
    );
  }

  // ---------- Panel kanan: list akun (pool proyek) ----------
  function renderAccounts() {
    if (!accEl) return;
    const list = accs();
    if (!list.length) { accEl.replaceChildren(el('div', { class: 'cfnone', text: 'Belum ada akun' })); return; }
    const pool = (job && job.pool) || [];
    const run = running();
    const sig = list.map((a) => `${a.id}|${a.status}|${a.resetAt || ''}|${pool.indexOf(a.id)}|${run && job && job.lastAccount === a.name ? 1 : 0}`).join(';') + `#${job ? 1 : 0}`;
    if (sig === accSig) return;
    accSig = sig;
    accEl.replaceChildren(...list.map((a) => {
      const lim = a.status === 'working';
      const idx = pool.indexOf(a.id);
      let sub = lim ? 'Limit' : 'Free';
      if (lim && a.resetAt) sub += ' · ' + atShort(a.resetAt);
      const now = run && job && job.lastAccount === a.name;
      if (now) sub = 'Bekerja...';
      return el('button', { type: 'button', class: `cacc ${now ? 'on' : ''} ${lim ? 'lim' : 'free'} ${job && idx < 0 ? 'out' : ''}`, onclick: () => togglePool(a) },
        el('i', { class: 'cdot' }),
        el('span', { class: 'cainfo' }, el('b', { text: (idx >= 0 ? `${idx + 1}. ` : '') + name(a) }), el('small', { text: sub })));
    }));
  }

  async function togglePool(a) {
    if (!job) { toast('Buat atau pilih proyek dulu.'); return; }
    if (running()) { toast('Batalkan proyek dulu untuk mengubah akun.'); return; }
    const cur = (await R().loadJob(curName)) || job;
    const i = cur.pool.indexOf(a.id);
    if (i >= 0) { if (cur.pool.length <= 1) { toast('Minimal satu akun di pool.'); return; } cur.pool.splice(i, 1); }
    else cur.pool.push(a.id);
    await R().saveJob(cur);
    await R().refreshJobs();
    toast(i >= 0 ? `${name(a)} dikeluarkan dari pool.` : `${name(a)} masuk pool (prioritas terakhir).`);
  }

  // ---------- Log proyek (untuk ditempel saat ada error) ----------
  async function refreshLog(force) {
    if (!logEl) return;
    if (!curName || !rready()) { logText = ''; logMark = ''; logEl.textContent = 'Belum ada proyek.'; return; }
    let raw = '';
    try { raw = (await R().fs.read(jp('State/log.jsonl'))) || ''; } catch (_) {}
    const mark = `${curName}|${raw.length}|${job && job.status}|${job && job.error}`;
    if (!force && mark === logMark) return;
    logMark = mark;
    const rows = raw.split('\n').filter(Boolean).slice(-120).map((l) => {
      try {
        const o = JSON.parse(l);
        const { t: at, ev, ...rest } = o;
        const d = new Date(at);
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${ev}${Object.keys(rest).length ? ' ' + JSON.stringify(rest) : ''}`;
      } catch (_) { return l; }
    });
    const head = [`Proyek: ${curName}`];
    if (job) {
      head.push(`Status: ${job.status}${job.current ? ' (' + job.current + ')' : ''}${job.waitUntil ? ' sampai ' + new Date(job.waitUntil).toISOString() : ''}`);
      if (job.error) head.push('Error: ' + job.error);
      head.push('Akun: ' + accs().map((a) => `${shortName(a.name)}=${a.status === 'working' ? 'limit' : 'free'}${a.check && a.check.state === 'loggedout' ? '/logout' : ''}`).join(', '));
    }
    logText = head.join('\n') + '\n---\n' + (rows.join('\n') || 'Belum ada catatan.');
    logEl.textContent = logText;
    logEl.scrollTop = logEl.scrollHeight;
  }

  async function copyLog() {
    await refreshLog(true);
    if (!logText) { toast('Belum ada log.'); return; }
    try { await copyText(logText); toast('Log disalin. Tinggal tempel.'); } catch (_) { toast('Gagal menyalin. Tahan teks log lalu salin manual.'); }
  }

  // ---------- Segarkan ----------
  async function refreshAll(force) {
    if (!page || !page.classList.contains('show') && !force) { /* tetap segar saat digeser */ }
    renderHead();
    renderAccounts();
    refreshLog(force);
    await renderMsgs(force);
  }

  function onJobsChange() {
    if (page && page.classList.contains('show')) { renderHead(); renderAccounts(); renderMsgs(); refreshLog(); }
    if (listPage && listPage.classList.contains('show')) renderProjects();
  }
  window.addEventListener('relaychange', onJobsChange);
  // Selama proyek berjalan, kejadian unggah ditulis langsung oleh aplikasi: segarkan log berkala
  setInterval(() => { if (page && page.classList.contains('show') && running()) refreshLog(); }, 5000);

  // ---------- Daftar proyek ----------
  function projCard(j) {
    const total = j.plan ? j.plan.steps.length : 0;
    const done = j.plan ? j.plan.steps.filter((s) => (j.steps[s.id] || {}).status === 'done').length : 0;
    const cur = j.plan ? j.plan.steps.find((s) => (j.steps[s.id] || {}).status !== 'done') : null;
    const info = [];
    if (RC.typeInfo(j.type)) info.push(`Jenis: ${RC.typeInfo(j.type).label} · ${RC.typeInfo(j.type).sub}`);
    if (j.plan) info.push(`Langkah ${done}/${total}${cur ? ` · berikutnya: ${cur.title}` : ''}`);
    else info.push('Rencana belum dibuat');
    info.push(...RC.timeLines(j, Date.now()));
    if (j.lastAccount) info.push(`Akun terakhir: ${shortName(j.lastAccount)}`);
    if (j.error && j.status !== 'done') info.push(j.error);
    const run = !!(R() && R().isRunning && R().isRunning(j.name));
    return el('div', { class: `ritem pcard ${j.status === 'failed' ? 'bad' : ''}`, 'data-name': j.name, role: 'button', tabindex: '0', onclick: () => openChat(j.name) },
      el('div', { class: 'rtop' }, el('b', { class: 'rname', text: j.name }), el('span', { class: 'rbadge', text: run ? 'Berjalan' : R().statusText(j) })),
      el('div', { class: 'rbar' }, el('i', { style: `width:${total ? Math.round((done / total) * 100) : 0}%` })),
      ...info.map((t) => el('div', { class: 'hint2', text: t })));
  }

  function renderProjects() {
    if (!listEl) return;
    if (!rready()) { listEl.replaceChildren(el('div', { class: 'cmempty', text: 'Fitur estafet hanya jalan di APK terbaru.' })); return; }
    const jobs = (R().getJobs && R().getJobs()) || [];
    if (!jobs.length) { listEl.replaceChildren(el('div', { class: 'cmempty', text: 'Belum ada proyek.\nKetuk "+ Proyek baru".' })); return; }
    listEl.replaceChildren(...jobs.map(projCard));
  }

  function newProject() {
    const r = R();
    if (!rready()) { toast('Butuh APK versi terbaru (fitur estafet belum ada di APK ini).'); return; }
    r.newProjectForm((n) => openChat(n));
  }

  // ---------- Buka / tutup halaman ----------
  const shown = (p) => !!(p && p.classList.contains('show'));
  const topPage = () => (shown(page) ? page : shown(listPage) ? listPage : null);
  function push(cam) { if (!(history.state && history.state.cam === cam)) { try { history.pushState({ cam }, ''); } catch (_) {} } }
  function back(cam) { try { if (history.state && history.state.cam === cam) history.back(); } catch (_) {} }
  // Setelah animasi geser selesai (±300 ms): halaman utama di bawah (wallpaper, kartu akun) disembunyikan supaya tidak ikut digambar ulang.
  // Dilepas lagi begitu halaman mulai ditutup atau ditarik (geser), karena halaman bawah harus kelihatan.
  function settle(p) {
    clearTimeout(settleT);
    settleT = setTimeout(() => { p.classList.remove('anim'); if (topPage()) document.body.classList.add('chat-settled'); }, 360);
  }
  function showPage(p) {
    p.style.transform = '';
    p.classList.remove('drag');
    p.classList.add('show', 'anim');
    document.body.classList.add('chat-open');
    settle(p);
    clearInterval(timer);
    timer = setInterval(tick, 2000);
  }
  function hidePage(p) {
    document.body.classList.remove('chat-settled');
    p.style.transform = '';
    p.classList.add('anim');
    p.classList.remove('drag', 'show');
    settle(p);
    if (!topPage()) { document.body.classList.remove('chat-open'); clearInterval(timer); }
  }
  function tick() {
    if (document.hidden) return;   // aplikasi di latar belakang: tidak perlu menggambar apa pun
    if (shown(page)) { renderHead(); renderAccounts(); renderMsgs(); refreshLog(); if (running()) { refreshFiles(); liveUpdate(); } }
    if (shown(listPage)) renderProjects();
  }

  function prepareList() {
    if (!listPage) buildList();
    const r = R();
    if (r && r.refreshJobs) r.refreshJobs().then(renderProjects).catch(() => {});
    renderProjects();
  }
  function openList() { prepareList(); showPage(listPage); push('list'); }
  function closeList(fromPop) {
    if (!shown(listPage)) return;
    hidePage(listPage);
    if (!fromPop) back('list');
  }

  function openChat(n) {
    if (!page) build();
    curName = n; job = null; timeline = ''; logMark = ''; accSig = ''; assetFor = '';
    flushForm(); if (window.DocTpl) window.DocTpl.reset();
    renderHead();      // ringan: judul dan status saja, supaya animasi geser langsung mulai
    showPage(page);
    push('chat');
    // Isi berat (pesan, akun, file, log) menunggu animasi geser selesai, lalu digambar sekali (bukan dua kali seperti sebelumnya)
    const fill = () => { if (curName !== n || !shown(page)) return; renderHead(); renderAccounts(); renderMsgs(true); refreshFiles(); refreshLog(true); };
    setTimeout(() => {
      const r = R();
      if (r && r.refreshJobs) r.refreshJobs().then(fill).catch(fill); else fill();
    }, 340);
  }
  function closeChat(fromPop) {
    if (!shown(page)) return;
    hidePage(page);
    if (!fromPop) back('chat');
    renderProjects();
  }

  // Tombol back Android / riwayat: halaman paling atas ditutup
  window.addEventListener('popstate', () => {
    const cam = history.state && history.state.cam;
    if (cam !== 'chat') closeChat(true);
    if (cam !== 'list' && cam !== 'chat') closeList(true);
  });

  // ---------- Geser ----------
  // Halaman utama: geser ke kiri = buka daftar proyek (halaman ikut mengikuti jari). Di daftar proyek atau halaman chat: geser ke kanan dari
  // tepi kiri atau dari baris atas = mundur satu halaman. Geser hanya dianggap kalau gerakannya jelas mendatar.
  const EDGE = 36;       // px: lebar zona tepi kiri untuk geser kembali
  const START = 12;      // px: gerak minimal sebelum arah dikunci
  let sw = null;         // {x, y, mode:'open'|'close', locked, w, p}

  function swipeBlocked(t) {
    if (!t || !t.closest) return false;
    if (t.closest('input, textarea, select, .cmcode, .cpcode, .cropview')) return true;
    if (document.getElementById('auth')) return true;                         // layar login
    if (document.querySelector('.rmodal, .rdrawer.open, .hdrawer.open, .rbackdrop.show, .cbackdrop.show, .cside.open')) return true;   // jendela / slide lain terbuka
    return false;
  }

  document.addEventListener('touchstart', (e) => {
    sw = null;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (swipeBlocked(e.target)) return;
    const top = topPage();
    // Halaman utama: daftar proyek hanya dibuka lewat gagang di tepi kanan (lihat bagian Gagang di bawah), bukan geser dari mana saja.
    if (!top) return;
    if (t.clientX <= EDGE || (e.target.closest && e.target.closest('.cphead'))) sw = { x: t.clientX, y: t.clientY, mode: 'close', locked: false, w: window.innerWidth, p: top };
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!sw) return;
    const t = e.touches[0];
    const dx = t.clientX - sw.x, dy = t.clientY - sw.y;
    if (!sw.locked) {
      if (Math.abs(dy) > START && Math.abs(dy) > Math.abs(dx)) { sw = null; return; }   // gerak tegak = gulir biasa
      if (Math.abs(dx) < START || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if ((sw.mode === 'open' && dx > 0) || (sw.mode === 'close' && dx < 0)) { sw = null; return; }
      sw.locked = true;
      if (sw.mode === 'open') { prepareList(); sw.p = listPage; }
      document.body.classList.remove('chat-settled');
      sw.p.classList.add('drag');
    }
    const w = sw.w;
    const x = sw.mode === 'open' ? Math.max(0, w + dx) : Math.min(w, Math.max(0, dx));
    sw.p.style.transform = `translateX(${x}px)`;
    sw.dx = dx;
    if (e.cancelable) e.preventDefault();
  }, { passive: false });

  function endSwipe() {
    if (!sw || !sw.locked) { sw = null; return; }
    const s = sw; sw = null;
    const far = Math.abs(s.dx || 0) > s.w * 0.25;
    s.p.classList.remove('drag');
    s.p.style.transform = '';
    if (s.mode === 'open') { if (far) openList(); }
    else if (far) { if (s.p === page) closeChat(false); else closeList(false); }
    else { s.p.classList.add('show'); settle(s.p); }
  }
  document.addEventListener('touchend', endSwipe, { passive: true });
  document.addEventListener('touchcancel', endSwipe, { passive: true });

  function build() {
    const holdBtn = (text, hint, run) => {
      const b = el('button', { type: 'button', class: 'tbtn hold chbtn', text, title: hint, 'aria-label': hint });
      holdPress(b, 1000, run, () => toast(hint));
      return b;
    };
    const busy = () => typeof checking !== 'undefined' && checking;
    const checkB = el('button', { type: 'button', class: 'tbtn primary chbtn', text: '⟳ Cek akun', 'aria-label': 'Cek semua akun', onclick: () => { if (busy()) toast('Sedang mengecek akun, tunggu sebentar.'); else { toast('Mengecek semua akun...'); checkAll(); } } });
    const baitB = holdBtn('🎣 Pancing akun', 'Tahan 1 detik: pancing semua akun sekarang, lalu cek', () => { if (busy()) toast('Sedang mengecek akun, tunggu sebentar.'); else { toast('Memancing semua akun...'); baitNow(); } });

    fileIn = el('input', { type: 'file', multiple: 'multiple', accept: 'text/*,.zip,application/zip,.mp3,.srt,.glb,.docx,.doc,.pdf,.pptx,.xlsx,.odt,image/*,.md,.json,.js,.ts,.tsx,.jsx,.py,.java,.kt,.html,.css,.csv,.xml,.yml,.yaml,.txt,.sh,.sql,.c,.cpp,.h,.go,.rs,.php,.rb', hidden: true, onchange: async (e) => { const fl = Array.from(e.target.files || []); e.target.value = ''; if (fl.length) await addInput(fl); } });
    inEl = el('div', { class: 'cflist' });
    outEl = el('div', { class: 'cflist' });
    accEl = el('div', { class: 'cflist caccs' });

    titleEl = el('div', { class: 'cpsel cptit' });
    logEl = el('pre', { class: 'cplog', text: 'Belum ada proyek.' });
    actBtn = el('button', { type: 'button', class: 'cpact', text: '▶', onclick: onAct });
    moreBtn = el('button', { type: 'button', class: 'cnew', text: '⋯', 'aria-label': 'Menu estafet', onclick: onMore });
    barEl = el('div', { class: 'rbar cpbar' }, el('i', { style: 'width:0%' }));
    stEl = el('div', { class: 'cpstat', text: '' });
    msgsEl = el('div', { class: 'cpmsgs', 'aria-live': 'polite' });
    inputEl = el('textarea', { class: 'cinput', rows: '1', placeholder: 'kolom chat (brief proyek)', 'aria-label': 'Kolom chat: tulis brief proyek baru', autocomplete: 'off' });
    inputEl.addEventListener('input', autosize);
    sendBtn = el('button', { type: 'button', class: 'btn sm csend', text: '➤', 'aria-label': 'Buat proyek baru dari brief ini', onclick: onSend });

    const back = el('button', { type: 'button', class: 'cback', 'aria-label': 'Kembali ke halaman utama', onclick: () => closeChat(false) },
      (() => {
        const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2.4'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', 'M19 12H5M11 6l-6 6 6 6');
        s.append(p);
        return s;
      })());

    // Panel file dan akun: laci dari kanan, tertutup secara bawaan supaya halaman chat bersih
    function openSide() { side.classList.add('open'); sideBd.classList.add('open'); }
    function closeSide() { side.classList.remove('open'); sideBd.classList.remove('open'); }
    const panelBtn = el('button', { type: 'button', class: 'cnew cpanelbtn', text: '☰', 'aria-label': 'Buka panel file dan akun', onclick: openSide });
    const chatCol = el('section', { class: 'cchat', 'aria-label': 'Estafet' },
      el('div', { class: 'cphead' }, back, titleEl, actBtn, panelBtn, moreBtn),
      el('div', { class: 'cpinfo' }, barEl, stEl),
      msgsEl,
      (cbarEl = el('div', { class: 'cbar' }, inputEl, sendBtn)));

    splitB = el('button', { type: 'button', class: 'tbtn chbtn splitbeat', text: '✂ Pecah tahap', 'aria-label': 'Pecah tahap yang gagal', disabled: true, onclick: async () => { if (!curName) { toast('Pilih proyek dulu.'); return; } try { await R().splitStage(curName); } catch (e) { toast('Pecah tahap gagal: ' + ((e && e.message) || e), 7000); } setTimeout(refreshAll, 300); } });
    revB = el('button', { type: 'button', class: 'tbtn chbtn revbtn', text: '✎ Revisi', 'aria-label': 'Revisi hasil proyek yang sudah selesai', disabled: true, hidden: true, onclick: () => { closeSide(); onRevise(); } });
    const sideBd = el('div', { class: 'cdbd', onclick: closeSide });
    const side = el('aside', { class: 'cside', 'aria-label': 'Panel' },
      el('div', { class: 'cdhead' }, el('b', { text: 'File dan akun' }), el('button', { type: 'button', class: 'cfbtn', text: '✕', 'aria-label': 'Tutup panel', onclick: closeSide })),
      checkB, baitB, splitB,
      el('div', { class: 'cpanel' },
        el('div', { class: 'cptitle' }, el('span', { text: 'Input file' }), el('button', { type: 'button', class: 'cfbtn add', text: '＋', 'aria-label': 'Tambah file input', onclick: () => { if (!curName) toast('Buat atau pilih proyek dulu.'); else fileIn.click(); } })),
        inEl),
      el('div', { class: 'cpanel' }, el('div', { class: 'cptitle' }, el('span', { text: 'Output file' })), outEl),
      revB,
      el('div', { class: 'cpanel' }, el('div', { class: 'cptitle' }, el('span', { text: 'List akun' })), accEl),
      fileIn);

    page = el('div', { class: 'chatpage cpchat', role: 'dialog', 'aria-label': 'Halaman chat proyek' }, chatCol, sideBd, side);
    document.body.append(page);
  }

  // Halaman daftar proyek: judul, + Proyek baru, kartu proyek
  function buildList() {
    const back = el('button', { type: 'button', class: 'cback', 'aria-label': 'Kembali ke halaman utama', onclick: () => closeList(false) },
      (() => {
        const sv = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        sv.setAttribute('viewBox', '0 0 24 24'); sv.setAttribute('fill', 'none'); sv.setAttribute('stroke', 'currentColor'); sv.setAttribute('stroke-width', '2.4'); sv.setAttribute('stroke-linecap', 'round'); sv.setAttribute('stroke-linejoin', 'round');
        const pt = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        pt.setAttribute('d', 'M19 12H5M11 6l-6 6 6 6');
        sv.append(pt);
        return sv;
      })());
    listEl = el('div', { class: 'cpmsgs cplist' });
    const col = el('section', { class: 'cchat', 'aria-label': 'Daftar proyek' },
      el('div', { class: 'cphead' }, back, el('div', { class: 'cpsel cptit', text: 'Proyek estafet' }), el('button', { type: 'button', class: 'btn sm cpnew', text: '+ Proyek baru', onclick: newProject })),
      listEl);
    listPage = el('div', { class: 'chatpage projpage', role: 'dialog', 'aria-label': 'Daftar proyek estafet' }, col);
    document.body.append(listPage);
  }

  // ---------- Seret-lepas file dari Explorer ----------
  // Di halaman proyek: file masuk ke Input file proyek itu. Di daftar proyek: lepas di kartu proyek. Aturan jenis, ukuran,
  // dan jumlah sama dengan tombol ＋ (addInput). Tanpa preventDefault, Chromium akan membuka file menggantikan halaman aplikasi.
  let dropEl = null, dropText = null, dropT = 0, dropCard = null;

  const hasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));

  // { name, card, hint }: name = proyek tujuan ('' = tidak bisa dilepas di sini, hint menjelaskan kenapa)
  function dropTarget(e) {
    if (document.querySelector('#auth, #modal, .rmodal, .cmodal, .ansmodal')) return { name: '', hint: 'Tutup jendela ini dulu' };
    if (shown(page) && curName) return { name: curName, hint: `Lepas untuk menambahkan ke ${curName}` };
    if (shown(listPage)) {
      const card = e.target && e.target.closest ? e.target.closest('.pcard') : null;
      if (card) return { name: card.dataset.name, card, hint: `Lepas untuk menambahkan ke ${card.dataset.name}` };
      return { name: '', hint: 'Lepas di salah satu kartu proyek' };
    }
    return { name: '', hint: 'Buka proyek dulu, lalu seret file ke sana' };
  }

  function dropHide() {
    clearTimeout(dropT);
    if (dropEl) dropEl.classList.remove('show');
    if (dropCard) dropCard.classList.remove('dropon');
    dropCard = null;
  }

  function dropShow(t) {
    if (!dropEl) {
      dropText = el('b', {});
      dropEl = el('div', { class: 'dropzone', 'aria-hidden': 'true' }, dropText);
      document.body.append(dropEl);
    }
    dropText.textContent = t.hint;
    dropEl.classList.toggle('no', !t.name);
    dropEl.classList.add('show');
    if (dropCard !== (t.card || null)) {
      if (dropCard) dropCard.classList.remove('dropon');
      dropCard = t.card || null;
      if (dropCard) dropCard.classList.add('dropon');
    }
    clearTimeout(dropT);
    dropT = setTimeout(dropHide, 200);   // dragover berulang selama file masih di atas jendela; berhenti = sudah keluar
  }

  function onDragOver(e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const t = dropTarget(e);
    e.dataTransfer.dropEffect = t.name ? 'copy' : 'none';
    dropShow(t);
  }
  document.addEventListener('dragenter', onDragOver);
  document.addEventListener('dragover', onDragOver);
  document.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const t = dropTarget(e);
    dropHide();
    if (!t.name) { toast(t.hint + '.'); return; }
    // dataTransfer hanya terbaca selama event ini berjalan: kumpulkan dulu sebelum await apa pun
    const items = Array.from(e.dataTransfer.items || []).filter((i) => i.kind === 'file');
    const files = [];
    let folders = 0;
    for (const it of items) {
      const entry = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) { folders++; continue; }
      const f = it.getAsFile();
      if (f) files.push(f);
    }
    if (curName !== t.name || !shown(page)) openChat(t.name);
    if (files.length) await addInput(files);
    if (folders) toast('Folder tidak bisa ditambahkan. Jadikan zip dulu, lalu seret zipnya.', 6000);
  });

  // ---------- Tombol ikon aplikasi (kanan bawah): tahan 0,5 detik untuk membuka dua pilihan ----------
  // 🔮 = halaman Claudex estafet, 💬 = Mode Jawab. Pilihan muncul bergantian dari tombol (gaya tombol Home / Refresh di dalam akun Claude).
  // Cara pakai: tahan 0,5 detik lalu geser jari ke ikon dan angkat jari, ATAU angkat jari dulu lalu ketuk ikonnya (menu menutup sendiri setelah 4,5 detik).
  // Ketukan singkat tidak membuka apa-apa. Selama disentuh dan sesaat sesudahnya, lapisan pelindung menutup seluruh halaman utama
  // supaya tidak ada tombol / kartu di belakangnya yang ikut tertekan (termasuk klik susulan setelah jari diangkat).
  const HOLD_MS = 500;       // lama menahan sebelum pilihan muncul
  const MENU_IDLE_MS = 4500; // menu terbuka tanpa disentuh: menutup sendiri
  const ACT_DIST = 72;       // jarak ikon dari tombol (px)
  function buildHandle() {
    if (document.getElementById('pgHandle')) return;
    const h = el('button', { id: 'pgHandle', type: 'button', class: 'pghandle', 'aria-label': 'Tahan untuk membuka Claudex estafet atau Mode Jawab' }, el('img', { src: 'assets/logo-icon.webp', alt: '', draggable: 'false' }));
    const shield = el('div', { id: 'pgShield', class: 'pgshield' });
    // dx, dy = arah ikon dari pusat tombol; delay = jeda munculnya (ms)
    const ACTS = [
      { key: 'estafet', icon: '🔮', label: 'Claudex estafet', dx: 0, dy: -1, delay: 0, run: () => openList() },
      { key: 'jawab', icon: '💬', label: 'Mode Jawab', dx: -1, dy: 0, delay: 70, run: () => toast('⚠️ Fitur masih dalam tahap pengembangan.', 3500) },   // sementara: Mode Jawab (AnswerMode.open) dinonaktifkan
    ];
    const actEls = ACTS.map((a) => {
      const b = el('button', { type: 'button', class: 'pgact', 'aria-label': a.label, title: a.label, text: a.icon });
      b.dataset.act = a.key;
      return b;
    });
    document.body.append(shield, ...actEls, h);

    let d = null;      // { id, x0, y0 }
    let holdT = 0, pressT = 0, idleT = 0;
    let menuOpen = false;
    const hold = (ms) => { shield.classList.add('on', 'keep'); clearTimeout(holdT); holdT = setTimeout(() => { if (!menuOpen) shield.classList.remove('on', 'keep'); }, ms); };
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
    const hot = (key) => actEls.forEach((b) => b.classList.toggle('hot', b.dataset.act === key));

    function openMenu() {
      if (menuOpen) return;
      menuOpen = true;
      shield.classList.add('on', 'keep');
      const r = h.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      ACTS.forEach((a, i) => {
        const b = actEls[i];
        b.style.left = (cx - 24) + 'px';
        b.style.top = (cy - 24) + 'px';
        b.style.setProperty('--dx', a.dx * ACT_DIST + 'px');
        b.style.setProperty('--dy', a.dy * ACT_DIST + 'px');
        b.style.transitionDelay = a.delay + 'ms';
        b.classList.add('show');
      });
      try { if (navigator.vibrate) navigator.vibrate(12); } catch (_) {}
      armIdle();
    }
    function closeMenu() {
      if (!menuOpen) return;
      menuOpen = false;
      clearTimeout(idleT);
      hot('');
      actEls.forEach((b, i) => { b.style.transitionDelay = (i * 30) + 'ms'; b.classList.remove('show'); });
      hold(500);
    }
    function armIdle() { clearTimeout(idleT); idleT = setTimeout(closeMenu, MENU_IDLE_MS); }
    function pick(key) {
      const a = ACTS.find((x) => x.key === key);
      if (!a) return;
      closeMenu();
      setTimeout(() => a.run(), 120);   // beri waktu animasi menutup mulai, lalu buka halamannya
    }
    const under = (e) => { const t = document.elementFromPoint(e.clientX, e.clientY); const b = t && t.closest && t.closest('.pgact'); return b ? b.dataset.act : ''; };

    h.addEventListener('pointerdown', (e) => {
      if (d || topPage() || swipeBlocked(h)) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      d = { id: e.pointerId, x0: e.clientX, y0: e.clientY };
      try { h.setPointerCapture(e.pointerId); } catch (_) {}
      hold(5000);
      h.classList.add('held');
      clearTimeout(pressT);
      pressT = setTimeout(() => { if (d && !menuOpen) { h.classList.remove('held'); openMenu(); } }, HOLD_MS);
      stop(e);
    });
    h.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.id) return;
      stop(e);
      if (menuOpen) { hot(under(e)); armIdle(); }
      else if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 24) clearTimeout(pressT);   // digeser sebelum 0,5 detik: bukan tahan
    });
    const finish = (e, cancelled) => {
      if (!d || e.pointerId !== d.id) return;
      const s = d; d = null;
      clearTimeout(pressT);
      try { h.releasePointerCapture(s.id); } catch (_) {}
      h.classList.remove('held');
      hold(500);   // klik susulan setelah jari diangkat jatuh ke lapisan ini, bukan ke tombol di belakangnya
      stop(e);
      if (menuOpen) {
        const k = cancelled ? '' : under(e);
        if (k) pick(k); else { hot(''); armIdle(); }   // jari diangkat di tempat lain: menu tetap terbuka, ikonnya bisa diketuk
        return;
      }
      if (!cancelled && Math.hypot(e.clientX - s.x0, e.clientY - s.y0) <= 24) toast('Tahan 0,5 detik untuk memilih 🔮 atau 💬', 2200);
    };
    h.addEventListener('pointerup', (e) => finish(e, false));
    h.addEventListener('pointercancel', (e) => finish(e, true));
    h.addEventListener('click', stop);
    h.addEventListener('contextmenu', (e) => e.preventDefault());
    actEls.forEach((b) => {
      b.addEventListener('click', (e) => { stop(e); if (menuOpen) pick(b.dataset.act); });
      b.addEventListener('contextmenu', (e) => e.preventDefault());
    });
    // Mouse (Windows): arahkan kursor ke tombol, menu langsung terbuka tanpa klik-tahan. Menutup sendiri sesaat setelah kursor pergi.
    // Hanya untuk pointerType "mouse": sentuhan di HP tetap tahan 0,5 detik seperti biasa.
    let hoverT = 0;
    const isMouse = (e) => e.pointerType !== 'touch' && e.pointerType !== 'pen';
    const hoverKeep = () => clearTimeout(hoverT);
    // Kursor meninggalkan tombol navigasi (dan ikon pilihan): ikon langsung menciut masuk lagi (jeda 120 ms hanya untuk menyeberangi celah ke ikon).
    // Muncul lagi hanya saat kursor diarahkan ke tombol navigasi.
    const hoverLeave = () => { clearTimeout(hoverT); hoverT = setTimeout(() => { if (menuOpen && !d) closeMenu(); }, 120); };
    h.addEventListener('pointerenter', (e) => { if (!isMouse(e)) return; hoverKeep(); if (!menuOpen && !d && !topPage()) openMenu(); });
    h.addEventListener('pointerleave', (e) => { if (isMouse(e)) hoverLeave(); });
    h.addEventListener('pointermove', (e) => { if (isMouse(e) && menuOpen && !d) { hoverKeep(); armIdle(); } });
    actEls.forEach((b) => {
      b.addEventListener('pointerenter', (e) => { if (isMouse(e)) { hoverKeep(); armIdle(); hot(b.dataset.act); } });
      b.addEventListener('pointerleave', (e) => { if (isMouse(e)) { hot(''); hoverLeave(); } });
    });
    // Ketuk di luar ikon saat menu terbuka: menu menutup
    shield.addEventListener('click', (e) => { stop(e); closeMenu(); });
    shield.addEventListener('pointerdown', (e) => { stop(e); if (menuOpen) closeMenu(); });
    shield.addEventListener('pointerup', stop);
    // Halaman lain terbuka (estafet, modal, dll.): menu ikut menutup
    new MutationObserver(() => { if (menuOpen && (document.body.classList.contains('chat-open') || document.querySelector('#modal, #auth, .ansmodal'))) closeMenu(); })
      .observe(document.body, { attributes: true, attributeFilter: ['class'], childList: true });
  }
  buildHandle();
  window.ChatPage = { open: openList, close: closeList };
})();
