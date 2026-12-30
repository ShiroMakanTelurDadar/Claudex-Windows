// Estafet: satu proyek dipecah jadi langkah kecil yang dikerjakan di chat baru, dan kalau akun kena limit, langkah yang sama diulang
// di akun berikutnya. Semua keadaan dipegang aplikasi (bukan Claude), jadi limit mendadak tidak menghilangkan hasil yang sudah tersimpan.
//
//   Penyimpanan  : <files>/Projects/<nama>/{In,Out,State}   (lewat plugin native projWrite / projRead / projList / projDelete)
//   In/brief.md  : brief dari pengguna
//   State/job.json, plan.json, progress.md, log.jsonl, raw/  : keadaan job, rencana, progres, catatan kejadian, balasan mentah + data percakapan
//   Out/         : file hasil tiap langkah
//
// Memakai sesi tersembunyi pancingan (mode "work" / "dump" di GeckoBrowser.bait). Logika murni ada di relay-core.js.
(function () {
  'use strict';
  const RC = window.RelayCore;
  const g = () => (typeof P !== 'undefined' && P.GeckoBrowser) || null;
  const ready = () => { const G = g(); return !!(typeof native !== 'undefined' && native && G && G.bait && G.projWrite); };

  const STEP_TIMEOUT = 40 * 60 * 1000;   // ms: batas MUTLAK satu tahap (sejak halaman siap). Tahap yang masih jalan tidak boleh dipotong lalu diulang dari awal; macet dideteksi terpisah (why:stuck)
  const PLAN_TIMEOUT = 6 * 60 * 1000;
  const DUMP_TIMEOUT = 120000;
  const MAX_TRIES = 3;                   // langkah yang selesai dijawab tapi file hasilnya tetap tidak lengkap: menyerah setelah ini
  const MAX_FAILS = 3;                   // chat tidak terkirim (belum ada balasan) berturut-turut di satu akun: baru setelah 3 kali akun itu dilewati
  const WAIT_COND_MS = 10 * 60 * 1000;   // syarat Wi-Fi / charging belum terpenuhi: cek lagi lewat alarm (bukan polling)
  const KEEP_CHATS = 2;                  // chat estafet yang disimpan per akun di claude.ai; yang lebih lama dihapus
  const RAW_KEEP = 8;                    // jumlah balasan mentah terakhir yang disimpan per proyek

  const STATUS_LABEL = {
    queued: 'Antre', running: 'Berjalan', waiting_limit: 'Menunggu limit', waiting_login: 'Perlu login',
    waiting_cond: 'Menunggu Wi-Fi/charging', waiting_manual: 'Perlu bantuan manual', waiting_assets: 'Menunggu aset', waiting_review: 'Menunggu persetujuan ilustrasi',
    done: 'Selesai', failed: 'Gagal', cancelled: 'Dibatalkan',
  };

  // ---------- File ----------
  const fs = {
    async write(path, content, append) { await g().projWrite({ path, content, append: !!append }); },
    // Tulis data biner (zip) per potongan base64
    async writeB64(path, b64, append) { await g().projWrite({ path, content: b64, b64: true, append: !!append }); },
    async read(path) { const r = await g().projRead({ path }); return r && r.exists ? r.content : null; },
    async list(path) { const r = await g().projList({ path }); return (r && r.items) || []; },
    async dirs(path) { const r = await g().projList({ path, dirs: true }); return (r && r.items) || []; },
    async del(path) { await g().projDelete({ path }); },
  };
  const jp = (name, rest) => `${name}/${rest}`;

  async function loadJob(name) {
    try {
      const t = await fs.read(jp(name, 'State/job.json'));
      const j = t ? JSON.parse(t) : null;
      if (j && j.type === 'plus') j.type = 'default';   // 'plus' pernah dipakai sebentar, kini jadi Claudex (id default)
      return j;
    } catch (_) { return null; }
  }
  const saveJob = (job) => {
    RC.timerTick(job, Date.now());
    const i = jobs.findIndex((x) => x.name === job.name);
    if (i >= 0) jobs[i] = job;   // tampilan (chat.js) membaca daftar ini: timer ikut hidup
    return fs.write(jp(job.name, 'State/job.json'), JSON.stringify(job, null, 1));
  };
  const logEv = (name, ev, extra) => fs.write(jp(name, 'State/log.jsonl'), JSON.stringify(Object.assign({ t: Date.now(), ev }, extra || {})) + '\n', true).catch(() => {});

  // Catatan lama unggah dari semua proyek, untuk perkiraan per MB
  const UP_KEY = 'claudex_upload_stats';
  const uploadSamples = () => { try { return JSON.parse(localStorage.getItem(UP_KEY)) || []; } catch (_) { return []; } };
  async function recordUpload(name, since) {
    try {
      const rows = ((await fs.read(jp(name, 'State/log.jsonl'))) || '').split('\n').map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter((r) => r && r.t >= since);
      const x = RC.uploadSample(rows);
      if (x) localStorage.setItem(UP_KEY, JSON.stringify(uploadSamples().concat(x).slice(-RC.UPLOAD_SAMPLES_MAX)));
    } catch (_) { /* statistik tidak boleh mengganggu proyek */ }
  }

  // ---------- Notifikasi ----------
  const hashId = (s) => { let h = 7; for (const c of s) h = (h * 33 + c.charCodeAt(0)) | 0; return (Math.abs(h) % 2147000000) + 100; };
  const waiting = new Map();   // nama proyek -> jam (ms) akun pertama reset
  // app.js (scheduleAll) menghapus semua notifikasi terjadwal lalu memasang ulang. Ini menitipkan notifikasi proyek ke daftar itu.
  window.relayNotifItems = () => [...waiting].filter(([, t]) => t > Date.now()).map(([name, t]) => ({
    id: hashId('w:' + name),
    title: `Proyek "${name}" bisa dilanjutkan`,
    body: 'Limit akun sudah reset. Ketuk untuk melanjutkan.',
    schedule: { at: new Date(t), allowWhileIdle: true },
    extra: { kind: 'relay', project: name },
  }));
  async function notifyNow(title, body, name) {
    try { toast(`${title}. ${body}`, 7000); } catch (_) {}
    try {
      if (P.LocalNotifications) await P.LocalNotifications.schedule({ notifications: [{ id: hashId('n:' + name + Date.now()), title, body, extra: { kind: 'relay', project: '' } }] });
    } catch (_) {}
  }
  const wakers = new Map();
  // Menunggu reset: tanpa polling. Hanya satu pewaktu JS (kalau aplikasi hidup) + alarm sistem (membangunkan walau layar mati / app ditutup).
  function armWake(job) {
    clearTimeout(wakers.get(job.name));
    wakers.delete(job.name);
    const waitingJob = (job.status === 'waiting_limit' || job.status === 'waiting_cond') && job.waitUntil;
    if (!waitingJob) { waiting.delete(job.name); try { const G = g(); if (G && G.relayAlarm) G.relayAlarm({ project: job.name, at: 0 }).catch(() => {}); } catch (_) {} return; }
    if (job.status === 'waiting_limit') waiting.set(job.name, job.waitUntil); else waiting.delete(job.name);
    const ms = Math.max(1000, job.waitUntil - Date.now() + 3000);
    if (ms < 2147000000) wakers.set(job.name, setTimeout(() => { wakers.delete(job.name); runJob(job.name); }, ms));
    try { const G = g(); if (G && G.relayAlarm) G.relayAlarm({ project: job.name, at: job.waitUntil + 3000 }).catch(() => {}); } catch (_) {}
    if (typeof scheduleAll === 'function') scheduleAll();
  }

  // Layanan latar depan: wake = true hanya saat tahap aktif; saat menunggu cukup notifikasi persisten.
  function keepOn(wake, text) { try { const G = g(); if (G && G.keepAlive) G.keepAlive({ on: true, wake: !!wake, text: text || '' }).catch(() => {}); } catch (_) {} }
  function keepOff() {
    try {
      const G = g();
      const want = !!(typeof settings !== 'undefined' && settings.firstDone && (settings.autoMin || settings.quietOn));
      const anyWait = jobs.some((j) => j.status === 'waiting_limit' || j.status === 'waiting_cond');
      if (anyWait) keepOn(false, 'Menunggu reset limit (hemat baterai)');
      else if (!want && G && G.keepAlive) G.keepAlive({ on: false }).catch(() => {});
    } catch (_) {}
  }

  // ---------- Akun ----------
  // Akun baru saja terbukti limit. Pastikan jam resetnya di masa depan, kalau tidak pemilih akun akan memakainya lagi dan job berputar terus
  // (mis. waktu manual lama yang sudah lewat, atau teks limit tidak terbaca).
  function markLimit(a, text, url) {
    onLimitSeen(a.id, text, url, Date.now());
    const ok = a.status === 'working' && a.resetAt && Date.parse(a.resetAt) > Date.now() + 30000;
    if (ok) return;
    const p = typeof parseResetAt === 'function' ? parseResetAt(text || '') : null;
    const future = p && p.getTime() > Date.now() ? p : null;
    a.status = 'working'; a.notified = false;
    a.resetAt = (future || new Date(Date.now() + 5 * 3600e3)).toISOString();
    a.resetSrc = future ? 'auto' : 'default';
    commit();
  }

  // ---------- Hapus chat lama ----------
  // Tiap langkah membuat chat baru di claude.ai. Paket serah-terima dibuat dari penyimpanan aplikasi (progress.md, file Out), bukan dari
  // chat lama, jadi chat yang sudah selesai tidak dibaca lagi. Yang disimpan hanya KEEP_CHATS terbaru per akun, sisanya dihapus lewat sesi tersembunyi.
  // Daftar chat disimpan di _chats/registry.json: { idAkun: [{url, at, project, fails}] }.
  const CHAT_RE = /^https:\/\/claude\.ai\/chat\/[0-9a-f-]{36}/i;
  async function loadReg() { try { const t = await fs.read('_chats/registry.json'); return t ? JSON.parse(t) : {}; } catch (_) { return {}; } }
  // registerOnly = hanya catat chat di daftar, jangan hapus sekarang (hapus di antara tahap memakan 1 sampai 7 menit per tahap; dihapus sekali setelah proyek selesai)
  async function trimChats(run, a, url, project, registerOnly) {
    const G = g();
    const reg = await loadReg();
    const list = reg[a.id] = reg[a.id] || [];
    const m = CHAT_RE.exec(url || '');
    if (m && !list.some((x) => x.url === m[0])) list.push({ url: m[0], at: Date.now(), project, fails: 0 });
    list.sort((x, y) => x.at - y.at);
    if (registerOnly) { await fs.write('_chats/registry.json', JSON.stringify(reg)); return; }
    while (list.length > KEEP_CHATS && !run.cancel) {
      const old = list[0];
      let dr;
      try { dr = await G.bait({ accountId: a.id, url: old.url, mode: 'delete', timeoutMs: 60000 }); }
      catch (e) { dr = { state: 'fail' }; }
      if (dr.error === 'cancel' || dr.error === 'busy' || run.cancel) break;
      if (dr.state === 'deleted') { list.shift(); await logEv(project, 'chat-del', { account: a.name }); continue; }
      // Gagal (mis. chat sudah dihapus manual, atau halaman belum siap): coba lagi di langkah berikutnya, menyerah setelah 3 kali
      old.fails = (old.fails || 0) + 1;
      await logEv(project, 'chat-del-fail', { account: a.name, try: old.fails, why: typeof baitWhy === 'function' ? baitWhy(dr.text) : '' });
      if (old.fails >= 2) { list.shift(); continue; }
      break;
    }
    await fs.write('_chats/registry.json', JSON.stringify(reg));
  }

  // Hapus SEMUA chat milik proyek ini (tanpa sisa KEEP_CHATS) di setiap akun yang pernah dipakai. Tiap chat dicoba 3 kali.
  async function purgeProjectChats(run, project) {
    const G = g();
    const reg = await loadReg();
    let del = 0, left = 0;
    for (const a of accounts) {
      const mine = (reg[a.id] || []).filter((x) => x.project === project);
      if (!mine.length) continue;
      const gone = new Set();
      for (const c of mine) {
        if (run.cancel) break;
        let ok = false;
        for (let t = 0; t < 3 && !ok && !run.cancel; t++) {
          let dr; try { dr = await G.bait({ accountId: a.id, url: c.url, mode: 'delete', timeoutMs: 60000 }); } catch (_) { dr = { state: 'fail' }; }
          if (dr.error === 'cancel' || dr.error === 'busy') { c.skip = true; break; }
          ok = dr.state === 'deleted';
        }
        // Gagal dicoba lagi oleh sweepDone. Setelah MAX_PURGE putaran dilepas dari daftar (hapus manual)
        if (!ok && !c.skip && !run.cancel) c.fails = (c.fails || 0) + 1;
        delete c.skip;
        if (ok) { gone.add(c.url); del++; }
        else { left++; if (c.fails >= MAX_PURGE) { gone.add(c.url); await logEv(project, 'chat-del-fail', { account: a.name, try: c.fails }); } }
      }
      reg[a.id] = (reg[a.id] || []).filter((x) => !(x.project === project && gone.has(x.url)));
      await fs.write('_chats/registry.json', JSON.stringify(reg));
    }
    await logEv(project, 'chat-purge', { del, left });
    return { del, left };
  }

  // Sapu chat sisa milik proyek yang sudah SELESAI (hapus gagal, atau aplikasi ditutup di tengah penghapusan).
  // Jalan saat aplikasi dibuka dan tiap SWEEP_MS. Proyek yang mau dijalankan menghentikannya lebih dulu (lihat runJob).
  const SWEEP_MS = 10 * 60000;
  const MAX_PURGE = 6;
  let sweep = null;   // {cancel, p}
  function sweepDone() {
    if (sweep || running || !ready() || (window.AnswerMode && window.AnswerMode.active)) return;
    if (typeof checking !== 'undefined' && (checking || (typeof resumeBusy !== 'undefined' && resumeBusy))) return;
    const run = sweep = { cancel: false, p: null };
    run.p = (async () => {
      let held = false;
      try {
        const projects = new Set(Object.values(await loadReg()).flat().map((x) => x.project));
        for (const name of projects) {
          if (run.cancel) break;
          const j = await loadJob(name);
          if (!j || j.status !== 'done') continue;
          if (!held) {
            if (typeof checking !== 'undefined') { if (checking) break; checking = true; held = true; }
          }
          await purgeProjectChats(run, name);
        }
      } catch (_) { /* dicoba lagi di putaran berikutnya */ }
      finally { if (held) checking = false; sweep = null; }
    })();
  }

  // ---------- Prompt ----------
  // File lampiran proyek (In/, selain brief.md). Hanya teks yang ditempel ke prompt; zip/biner dilampirkan sebagai file di tahap 1 (lihat attachmentsFor).
  const BIN_RE = /\.(zip|glb|gltf|pmx|vrm|fbx|png|jpe?g|gif|webp|mp4|mp3|wav|ttf|otf|woff2?)$/i;
  async function readInFiles(name, type) {
    const out = [];
    for (const f of await fs.list(jp(name, 'In'))) {
      if (f.path === 'brief.md' || BIN_RE.test(f.path) || (type && RC.isAttach(f.path, type)) || /\.(docx?|pdf|pptx?|xlsx?|odt)$/i.test(f.path)) continue;
      const c = await fs.read(jp(name, 'In/' + f.path));
      if (c != null) out.push({ path: f.path, content: c });
    }
    return out;
  }
  // Lampiran yang diunggah ke chat tahap ini (path relatif terhadap Projects). Tahap N>1: hanya zip tahap sebelumnya. Tahap 1: zip dari In/.
  // type = jenis proyek (shiro / doc / kosong = proyek lama: hanya zip). Jenis baru boleh melampirkan mp3, glb, docx, pdf, gambar, dst. (lihat RC.TYPES)
  async function inZips(name, type) {
    const re = RC.attachRe(type);
    const L = RC.limitsFor(type);
    return (await fs.list(jp(name, 'In'))).filter((f) => re.test(f.path)).slice(0, L ? Math.min(L.maxAttach, RC.attachLimit(type)) : RC.attachLimit(type));
  }
  // ---------- Byte berkas proyek ----------
  async function readBytes(path) {
    const r = await g().projRead({ path, b64: true });
    if (!r || !r.exists || !r.content) return null;
    const bin = atob(r.content);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  async function writeBytes(path, u8) {
    const CH = 3 * 128 * 1024;
    for (let off = 0; off < u8.length || off === 0; off += CH) {
      const buf = u8.subarray(off, off + CH);
      let b = '';
      for (let i = 0; i < buf.length; i += 0x8000) b += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      await fs.writeB64(path, btoa(b), off > 0);
    }
  }
    const sizeMB = (n) => Math.round(n / 104857.6) / 10;

  // Zip yang dilampirkan ulang (checkpoint / zip tahap) tidak perlu membawa model: salinan tanpa public/model/* yang diunggah
  async function lightZip(job, path) {
    if (!job.assetSplit) return path;
    try {
      const u8 = await readBytes(path);
      const res = u8 && RC.slimZip(u8, (n) => !RC.MODEL_BIN_RE.test(n), true);
      if (!res) return path;
      const out = jp(job.name, 'State/unggah/' + path.split('/').pop());
      await writeBytes(out, res.data);
      await logEv(job.name, 'zip-ringan', { zip: path.split('/').pop(), dariMB: sizeMB(u8.length), jadiMB: sizeMB(res.data.length), dibuang: res.dropped.length });
      return out;
    } catch (e) {
      await logEv(job.name, 'zip-ringan-gagal', { msg: String((e && e.message) || e).slice(0, 120) });
      return path;
    }
  }

  // Model di In/ (file langsung atau di dalam zip) yang totalnya besar dipecah jadi beberapa tahap "Pasang model".
  // File asli disimpan di Aset/ (dipakai tombol Ekstrak di Windows), sisa isi zip tetap di In/.
  const FULL_RE = /\.(gltf|pmx|fbx)$/i;   // GLB / VRM dikirim rangka saja, tidak perlu dibagi
  async function batchAssets(job) {
    const name = job.name;
    const zips = [], items = [], loose = [], shots = [];
    let zipped = false;
    const found = [];
    for (const f of await fs.list(jp(name, 'In'))) {
      if (RC.MODEL_FILE_RE.test(f.path)) { loose.push(f); continue; }
      if (RC.LATAR_RE.test(f.path)) { shots.push(f.path); continue; }
      if (!/\.zip$/i.test(f.path)) continue;
      const u8 = await readBytes(jp(name, 'In/' + f.path));
      const ents = u8 && RC.zipEntries(u8).filter((x) => !/\/$/.test(x.name));
      if (!ents || !ents.length || ents.some((x) => /(^|\/)(plan\/progress\.json|package\.json)$/.test(x.name))) continue;   // checkpoint / proyek lama: utuh
      const models = ents.filter((x) => RC.MODEL_FILE_RE.test(x.name) && (x.method === 0 || x.method === 8));
      if (models.length) found.push({ path: f.path, u8, models, count: ents.length });
    }
    // Lebih dari 2 GLB / VRM: semua model satu per satu. Selain itu hanya model FULL_RE yang besar dibagi.
    const many = RC.manyGlb(loose.map((f) => f.path).concat(...found.map((z) => z.models.map((x) => x.name))));
    const moved = many ? RC.MODEL_FILE_RE : FULL_RE;
    for (const f of loose) if (moved.test(f.path)) items.push({ name: f.path.split('/').pop(), size: f.size || 0, raw: f.path });
    for (const z of found) {
      const models = z.models.filter((x) => moved.test(x.name));
      if (!models.length) continue;
      zips.push({ path: z.path, u8: z.u8, models, rest: z.count - models.length });
      for (const x of models) { items.push({ name: x.name.split('/').pop(), size: x.csize, zip: zips.length - 1, entry: x.name }); zipped = true; }
    }
    const total = items.reduce((s, x) => s + x.size, 0);
    if (!items.length || (!many && total <= RC.ASSET_BATCH_BYTES)) return false;
    const batches = RC.assetBatches(items);
    const all = items.map((x) => x.name);
    const steps = [];
    job.assets = job.assets || [];
    for (let k = 0; k < batches.length; k++) {
      const dir = `Aset/bagian_${k + 1}`;
      const paths = [];
      for (const it of batches[k]) {
        if (it.raw) {
          await g().projMove({ from: jp(name, 'In/' + it.raw), to: jp(name, `${dir}/${it.name}`) });
          paths.push(`${dir}/${it.name}`);
          job.assets.push(`${dir}/${it.name}`);
        }
      }
      for (let z = 0; z < zips.length; z++) {
        const mine = new Set(batches[k].filter((x) => x.zip === z).map((x) => x.entry));
        if (!mine.size) continue;
        // GLB / VRM dari zip ditulis lepas supaya rigUploads mengirim versi rangka (latar tetap utuh)
        for (const x of zips[z].models.filter((m) => mine.has(m.name) && RIG_RE.test(m.name))) {
          const own = `${dir}/${x.name.split('/').pop()}`;
          await writeBytes(jp(name, own), await RC.zipRead(zips[z].u8, x));
          paths.push(own);
          job.assets.push(own);
          mine.delete(x.name);
        }
        if (!mine.size) continue;
        for (const x of zips[z].models.filter((m) => mine.has(m.name))) {
          const own = `Aset/asli/${x.name.split('/').pop()}`;
          await writeBytes(jp(name, own), await RC.zipRead(zips[z].u8, x));
          job.assets.push(own);
        }
        const part = RC.slimZip(zips[z].u8, (n) => mine.has(n), true);
        const out = `${dir}/model_${k + 1}${zips.length > 1 ? '_' + (z + 1) : ''}.zip`;
        await writeBytes(jp(name, out), part ? part.data : zips[z].u8);
        paths.push(out);
      }
      // Screenshot latar ikut kiriman model latarnya
      if (RC.LATAR_RE.test(batches[k][0].name)) {
        for (const f of shots.splice(0)) {
          await g().projMove({ from: jp(name, 'In/' + f), to: jp(name, `${dir}/${f}`) });
          paths.push(`${dir}/${f}`);
        }
      }
      steps.push(Object.assign(RC.assetBatchStep(batches[k].map((x) => x.name), all, k, batches.length), { assetPaths: paths }));
    }
    // Zip asli dipindah ke Aset/sumber; yang bukan model dikemas ulang di In/
    if (zipped) {
      for (const z of zips) {
        const rest = z.rest ? RC.slimZip(z.u8, (n) => !moved.test(n), true) : null;
        await g().projMove({ from: jp(name, 'In/' + z.path), to: jp(name, 'Aset/sumber/' + z.path) });
        if (rest) await writeBytes(jp(name, 'In/' + z.path), rest.data);
      }
    }
    const old = job.steps || {};
    const next = RC.addAssetBatches(job.plan, steps);
    const state = {};
    const at = job.plan.steps.findIndex((s) => s.gate) + 1;
    next.steps.forEach((s, i) => {
      const src = i < at ? i : i >= at + steps.length ? i - steps.length : -1;
      state[s.id] = (src >= 0 && old[job.plan.steps[src].id]) || { status: 'pending', got: [] };
    });
    job.plan = next; job.steps = state; job.assetSplit = true;
    await fs.write(jp(name, 'State/plan.json'), JSON.stringify(next, null, 1));
    await writeProgress(job);
    await logEv(name, 'aset-bagi', { model: all.length, totalMB: sizeMB(total), tahap: batches.map((b) => b.map((x) => x.name).join('+')) });
    return true;
  }

  // GLB / VRM tidak pernah diunggah utuh: yang dikirim versi "rangka saja" bernama sama. Asli dicatat di job.assets (dipulihkan saat Ekstrak).
  const RIG_RE = /\.(glb|vrm)$/i;
  async function rigCopy(job, fileName, u8) {
    const data = await window.AsetLite.rigOnly(u8, window.AsetLite.canvasEncode);
    const out = jp(job.name, 'State/unggah/rig/' + fileName);
    await writeBytes(out, data);
    await logEv(job.name, 'rangka', { file: fileName, dariMB: sizeMB(u8.length), jadiMB: sizeMB(data.length) });
    return out;
  }
  function keepOriginal(job, rel) {
    const base = rel.split('/').pop().toLowerCase();
    job.assets = job.assets || [];
    if (!job.assets.some((p) => p.split('/').pop().toLowerCase() === base)) job.assets.push(rel);
  }
  // Latar di atas 10 MB: kirim salinan bertekstur kecil (geometri utuh). Asli sudah dicatat keepOriginal dan dipulihkan saat Ekstrak.
  const LATAR_SLIM_BYTES = 10 * 1048576;
  async function slimLatar(job, path) {
    try {
      const u8 = await readBytes(path);
      if (!u8 || u8.length <= LATAR_SLIM_BYTES) return path;
      const L = window.AsetLite;
      const res = await L.lighten(u8, L.canvasEncode, 8 * 1048576).catch(() => L.lighten(u8, L.canvasEncode, Infinity));
      if (res.data.length >= u8.length) return path;
      const name = path.split('/').pop();
      const out = jp(job.name, 'State/unggah/latar/' + name);
      await writeBytes(out, res.data);
      await logEv(job.name, 'latar-ringan', { file: name, dariMB: sizeMB(u8.length), jadiMB: sizeMB(res.data.length) });
      return out;
    } catch (e) {
      await logEv(job.name, 'latar-ringan-gagal', { msg: String((e && e.message) || e).slice(0, 120) });
      return path;
    }
  }
  async function rigUploads(job, paths) {
    const out = [];
    for (const path of paths) {
      const rel = path.slice(job.name.length + 1);
      try {
        // Latar di atas 10 MB tidak ikut zip hasil: file aslinya harus dipasang lagi saat Ekstrak
        if (RIG_RE.test(path) && RC.LATAR_RE.test(path)) {
          keepOriginal(job, rel);
          out.push(await slimLatar(job, path));
          continue;
        }
        if (RIG_RE.test(path) && !RC.LATAR_RE.test(path)) {
          const u8 = await readBytes(path);
          const rig = await rigCopy(job, path.split('/').pop(), u8);
          keepOriginal(job, rel);
          out.push(rig);
          continue;
        }
        if (/^In\/.*\.zip$/i.test(rel)) {
          const u8 = await readBytes(path);
          const ents = u8 && RC.zipEntries(u8).filter((x) => !/\/$/.test(x.name));
          const models = (ents || []).filter((x) => RIG_RE.test(x.name) && !RC.LATAR_RE.test(x.name) && (x.method === 0 || x.method === 8));
          if (models.length && !ents.some((x) => /(^|\/)(plan\/progress\.json|package\.json)$/.test(x.name))) {
            const rigs = [];
            for (const x of models) {
              const n = x.name.split('/').pop();
              const full = await RC.zipRead(u8, x);
              await writeBytes(jp(job.name, 'Aset/asli/' + n), full);
              rigs.push(await rigCopy(job, n, full));
              keepOriginal(job, 'Aset/asli/' + n);
            }
            if (ents.length > models.length) {
              const rest = RC.slimZip(u8, (n) => !RIG_RE.test(n) || RC.LATAR_RE.test(n), true);
              const to = jp(job.name, 'State/unggah/' + path.split('/').pop());
              await writeBytes(to, rest ? rest.data : u8);
              out.push(to);
            }
            out.push(...rigs);
            continue;
          }
        }
      } catch (e) {
        await logEv(job.name, 'rangka-gagal', { file: path.split('/').pop(), msg: String((e && e.message) || e).slice(0, 120) });
      }
      out.push(path);
    }
    return out;
  }

  // ---------- Total lampiran per chat maksimal RC.UPLOAD_LIMIT_BYTES ----------
  async function sizeOfAll(paths) {
    let n = 0;
    for (const p of paths) {
      const i = p.lastIndexOf('/');
      const hit = (await fs.list(p.slice(0, i))).find((f) => f.path === p.slice(i + 1));
      n += (hit && hit.size) || 0;
    }
    return n;
  }
  // Satu file yang sendirian tidak muat: GLB / VRM diringankan, selain itu (atau tetap tidak muat) kirim ringkasan teks.
  // File asli tetap di komputer (job.assets) dan dipasang saat Ekstrak.
  async function shrinkAsset(job, rel, room) {
    const file = rel.split('/').pop();
    const u8 = await readBytes(jp(job.name, rel));
    const model = /\.(glb|vrm)$/i.test(file);
    if (model) {
      try {
        const r = await window.AsetLite.lighten(u8, window.AsetLite.canvasEncode, room);
        if (r.data.length <= room) {
          await writeBytes(jp(job.name, 'State/unggah/kecil/' + file), r.data);
          keepOriginal(job, rel);
          return 'State/unggah/kecil/' + file;
        }
      } catch (e) { await logEv(job.name, 'ringan-gagal', { file, msg: String((e && e.message) || e).slice(0, 120) }); }
    }
    const out = `State/unggah/kecil/${file}.info.txt`;
    await fs.write(jp(job.name, out), window.AsetLite.summary(file, u8.length, model ? u8 : null));
    keepOriginal(job, rel);
    return out;
  }
  // null = lampiran dipakai apa adanya; 'split' = tahap dipecah, ulangi putaran; array = lampiran pengganti
  async function fitUploads(job, cur, uploads) {
    const step = cur.step;
    if (!Array.isArray(step.assetPaths) || !step.assetPaths.length) return null;
    const LIMIT = RC.UPLOAD_LIMIT_BYTES;
    if (await sizeOfAll(uploads) <= LIMIT) return null;
    job.assetSplit = true;   // zip tahap sebelumnya dikirim tanpa file model
    let up = await attachmentsFor(job, cur);
    const total = await sizeOfAll(up);
    if (total <= LIMIT) return up;
    const items = [];
    for (const rel of step.assetPaths) items.push({ rel, size: await sizeOfAll(await rigUploads(job, [jp(job.name, rel)])) });
    const room = LIMIT - (total - items.reduce((s, x) => s + x.size, 0));   // sisa setelah zip tahap sebelumnya
    if (room <= 0) { await logEv(job.name, 'lampiran-besar', { tag: step.id, totalMB: sizeMB(total) }); return null; }
    for (const it of items) {
      if (it.size <= room) continue;
      it.rel = await shrinkAsset(job, it.rel, room);
      it.size = await sizeOfAll([jp(job.name, it.rel)]);
    }
    const groups = RC.packBySize(items, room);
    const parts = groups.map((group, k) => {
      const part = Object.assign({}, step, { assetPaths: group.map((x) => x.rel) });
      if (groups.length > 1) {
        part.instructions += `\nLAMPIRAN DIBAGI (kiriman ${k + 1} dari ${groups.length}) karena batas unggah. Chat ini hanya melampirkan: ${group.map((x) => x.rel.split('/').pop()).join(', ')} (dan zip). Pasang itu saja; file lain di daftar datang di kiriman lain: jangan diminta, jangan dikarang, jangan timpa hasil kiriman sebelumnya.`;
        part.title = `${step.title} (${k + 1}/${groups.length})`;
        if (k) delete part.id;
      }
      return part;
    });
    const all = job.plan.steps.slice(0, cur.index).concat(parts, job.plan.steps.slice(cur.index + 1));
    const next = RC.renumber(all);
    const state = {};
    all.forEach((s, i) => { state[next[i].id] = (s.id && job.steps[s.id]) || { status: 'pending', got: [] }; });
    job.plan.steps = next; job.steps = state;
    await saveJob(job);
    await fs.write(jp(job.name, 'State/plan.json'), JSON.stringify(job.plan, null, 1));
    await writeProgress(job);
    await logEv(job.name, 'lampiran-bagi', { tag: step.id, totalMB: sizeMB(total), kiriman: groups.length });
    return groups.length > 1 ? 'split' : attachmentsFor(job, { kind: 'step', step: next[cur.index], index: cur.index });
  }

  async function attachmentsFor(job, cur) {
    const raw = await rawAttachmentsFor(job, cur);
    const rev = cur.kind === 'step' && job.illus && job.illus.step === cur.step.id ? job.illus.rev : null;
    const shots = rev ? (rev.files || []).map((f) => jp(job.name, 'Aset/revisi/' + f)) : [];
    return (await rigUploads(job, raw.concat(await scanModels(job, cur, raw)))).concat(shots);
  }
  // Tahap Scan model harus menerima modelnya: zip tahap tidak membawa model, jadi tanpa ini rig.json tidak pernah
  // dibuat dan karakter diam berpose T. Yang terkirim versi rangka (lewat rigUploads), jadi kecil.
  async function scanModels(job, cur, have) {
    if (cur.kind !== 'step' || !String(cur.step.title || '').startsWith(RC.SHIRO_SCAN_TITLE)) return [];
    const base = (p) => p.split('/').pop().toLowerCase();
    const seen = new Set(have.map(base));
    const out = [];
    for (const rel of job.assets || []) {
      if (!RIG_RE.test(rel) || RC.LATAR_RE.test(rel) || seen.has(base(rel))) continue;
      const path = jp(job.name, rel), i = path.lastIndexOf('/');
      if (!(await fs.list(path.slice(0, i))).some((f) => f.path === path.slice(i + 1))) continue;
      seen.add(base(rel));
      out.push(path);
    }
    return out;
  }
  async function rawAttachmentsFor(job, cur) {
    // Permintaan rencana: zip dari pemilik proyek ikut dilampirkan supaya rencana dibuat berdasarkan isinya
    if (cur.kind === 'plan') return (await inZips(job.name, job.type)).map((f) => jp(job.name, 'In/' + f.path));
    if (cur.kind !== 'step') return [];
    if (ckptOf(job, cur.step)) {
      const own = cur.step.assetPaths || [];
      const extra = cur.index > 0 ? own : (await inZips(job.name, job.type)).map((f) => 'In/' + f.path).concat(own);
      return [await lightZip(job, jp(job.name, 'Out/' + CKPT))].concat(extra.map((p) => jp(job.name, p)));
    }
    if (cur.index > 0) {
      const prev = [await lightZip(job, jp(job.name, 'Out/' + job.plan.steps[cur.index - 1].zip))];
      // Tahap aset (form Claudex vid): file aset dari pemilik proyek ikut dilampirkan bersama zip hasil akhir
      if (cur.step && Array.isArray(cur.step.assetPaths)) for (const ap of cur.step.assetPaths) prev.push(jp(job.name, ap));
      return prev;
    }
    const ups = (await inZips(job.name, job.type)).map((f) => jp(job.name, 'In/' + f.path));
    for (const ap of cur.step.assetPaths || []) ups.push(jp(job.name, ap));
    // Doc: brief ringkas ikut dilampirkan di tahap 1 supaya skill membacanya lewat baca_brief.py (tahap berikutnya: brief.md ada di dalam zip)
    if (job.type === 'doc' && (await fs.read(jp(job.name, 'In/brief.md')))) ups.push(jp(job.name, 'In/brief.md'));
    return ups;
  }
  function hintFor(job) { return limitsOf(job) ? '' : RC.budgetHint(job.stats); }
  const maxStages = () => RC.clampSteps((typeof settings !== 'undefined' && settings.maxStages) || RC.MAX_STEPS);
  // Batas Claudex gratis (null = tanpa batas: Claudex S, jenis lain, atau proyek lama)
  const limitsOf = (job) => RC.limitsFor(job && job.type);
  const maxStagesFor = (job) => { const L = limitsOf(job); return L ? Math.min(maxStages(), L.maxSteps) : maxStages(); };
  // Claudex vid (kecuali revisi) memakai mode checkpoint
  const isShiroStep = (job, step) => !!(job && job.type === 'shiro' && job.shiroV2 && step && !step.revision);
  const ckptOf = (job, step) => (isShiroStep(job, step) && job.ckpt && job.ckpt.step === step.id ? job.ckpt : null);
  const CKPT = 'checkpoint.zip';

  // Ambil keluaran skill dari satu chat. final = zip tahap tuntas; progressed = ada tahap skill baru yang tersimpan.
  async function takeShiro(job, step, res) {
    const dl = (Array.isArray(res.downloads) ? res.downloads : []).filter((d) => d && d.size > 20);
    const base = step.zip.replace(/\.zip$/i, '').toLowerCase();
    const out = RC.pickOutputs(dl);
    const fin = dl.filter((d) => d.zip && String(d.name).toLowerCase().startsWith(base)).pop();
    const prev = ckptOf(job, step);
    let progressed = false, ckptStored = false, ho = null;
    if (out.checkpoint) {
      ho = out.lanjut ? RC.parseHandoff(await fs.read(out.lanjut.path)) : null;
      const done = ho && ho.ok ? ho.done : -1;
      const before = prev ? prev.done : (job.skillDone || 0);
      if (done < 0 || done >= before) {   // jangan pernah mundur ke checkpoint yang lebih lama
        progressed = done < 0 ? !prev || prev.size !== out.checkpoint.size : done > before;
        await g().projMove({ from: out.checkpoint.path, to: jp(job.name, 'Out/' + CKPT) });
        ckptStored = true;
        job.ckpt = { step: step.id, done: done < 0 ? before : done, size: out.checkpoint.size };
        if (done >= 0) job.skillDone = done;
        await logEv(job.name, 'checkpoint', { done, size: out.checkpoint.size });
      }
    }
    if (fin) await g().projMove({ from: fin.path, to: jp(job.name, 'Out/' + step.zip) });
    // File hasil terpisah (fishaudio_*, naskah_*, KEBUTUHAN_ASET_*): disimpan satu per satu di Out/extra/, tidak digabung ke zip
    const keep = new Set();
    for (const d of out.extras.concat(out.aset ? [out.aset] : [])) {
      const nm = String(d.name).split('/').pop().replace(/[^A-Za-z0-9._-]/g, '_');
      try { await g().projMove({ from: d.path, to: jp(job.name, 'Out/extra/' + nm) }); keep.add(d); job.extras = Array.from(new Set((job.extras || []).concat(nm))); }
      catch (e) { await logEv(job.name, 'extra-err', { nm, msg: String((e && e.message) || e).slice(0, 100) }); }
    }
    // Contoh ilustrasi (MP4 + PNG): disimpan di Out/ilustrasi/ untuk ditampilkan di kolom chat
    if (RC.isIllusStep(step)) {
      const got = new Set((job.illus && job.illus.step === step.id && job.illus.files) || []);
      for (const d of out.illus) {
        const nm = String(d.name).split('/').pop().replace(/[^A-Za-z0-9._-]/g, '_');
        try { await g().projMove({ from: d.path, to: jp(job.name, 'Out/ilustrasi/' + nm) }); keep.add(d); got.add(nm); }
        catch (e) { await logEv(job.name, 'extra-err', { nm, msg: String((e && e.message) || e).slice(0, 100) }); }
      }
      const same = job.illus && job.illus.step === step.id ? job.illus : {};
      job.illus = { step: step.id, files: Array.from(got).sort(), n: same.n || 0, rev: same.rev || null };
    }
    for (const d of dl) if (d !== fin && !keep.has(d)) await fs.del(d.path).catch(() => {});
    if (fin) job.lastZipSize = fin.size || 0;
    // Skill sudah menuntaskan tahap ini tetapi chat tidak menampilkan stage_NN.zip (hanya checkpoint + file hasil): checkpoint = zip tahap.
    let promoted = false;
    if (!fin && ckptStored && stageSkillsDone(step, out, ho)) {
      try {
        const u8 = await readBytes(jp(job.name, 'Out/' + CKPT));
        if (u8 && u8.length > 20) {
          await writeBytes(jp(job.name, 'Out/' + step.zip), u8);
          job.lastZipSize = u8.length; promoted = true;
          await logEv(job.name, 'zip-dari-ckpt', { tag: step.id, size: u8.length });
        }
      } catch (e) { await logEv(job.name, 'zip-err', { msg: String((e && e.message) || e) }); }
    }
    const noIllus = !!(ho && ho.ok && ho.rows.length && !ho.rows.some((x) => /\]\s+kode-illus\b/.test(x)));
    return { final: !!fin || promoted, progressed, noIllus };
  }
  // Tahap aplikasi dianggap tuntas bila: tahap jeda punya KEBUTUHAN_ASET, atau semua id skill tahap ini [x]/[-] di tabel LANJUT_DI_AKUN_LAIN.
  function stageSkillsDone(step, out, ho) {
    if (step && step.gate) return !!out.aset;
    const ids = (step && step.skillIds) || [];
    if (!ids.length || !ho || !ho.ok) return false;
    const mark = {};
    for (const r of ho.rows || []) { const m = /^\[([x\-])\]\s+(\S+)/i.exec(r); if (m) mark[m[2].toLowerCase()] = m[1].toLowerCase(); }
    const seen = ids.filter((id) => mark[id.toLowerCase()] !== undefined);
    return seen.length > 0 && seen.every((id) => mark[id.toLowerCase()] === 'x' || mark[id.toLowerCase()] === '-');
  }

  async function promptFor(job, cur) {
    if (cur.kind === 'plan') {
      let brief = await fs.read(jp(job.name, 'In/brief.md')) || '';
      const zs = await inZips(job.name, job.type);
      if (zs.length) brief += `\n\n[Lampiran dari pemilik proyek: ${zs.map((f) => f.path).join(', ')}. Buka lampiran itu dan pelajari isinya sebelum membuat rencana.]`;
      return RC.buildPlanPrompt(brief, await readInFiles(job.name, job.type), { maxSteps: maxStagesFor(job), hint: hintFor(job), type: job.type, saver: !limitsOf(job), gate: job.type === 'shiro' && isWin() });
    }
    if (cur.kind === 'split') return RC.buildSplitPrompt(job.plan, cur.index, job.split && job.split.why, Math.max(2, Math.min(5, maxStagesFor(job) - job.plan.steps.length + 1)));
    return stepPromptText(job, cur.step, cur.index, RC.buildProgress(job.name, job.plan, job.steps), await readInFiles(job.name, job.type), await fs.read(jp(job.name, 'In/brief.md')) || '');
  }
  // Satu-satunya tempat prompt tahap disusun: dipakai promptFor (JS) dan chainSpecFor (prompt untuk native), supaya keduanya tidak bisa berbeda
  function stepPromptText(job, step, index, progress, inFiles, brief) {
    const scan = String(step.title || '').startsWith(RC.SHIRO_SCAN_TITLE);   // tahap ini dilampiri model
    const latar = job.type === 'shiro' && (job.assets || []).some((p) => /\.glb$/i.test(p) && RC.LATAR_RE.test(p));
    return (job.assetSplit && !scan ? RC.MODEL_SKIP_NOTE + '\n\n' : '') + (latar ? RC.LATAR_PAKAI_NOTE + '\n\n' : '') + RC.buildStepPrompt({
      plan: job.plan, index, inFiles, type: job.type, saver: !limitsOf(job),
      // tahap ilustrasi: tambahkan kewajiban mengirim contoh video + gambar (dan permintaan revisi pemilik)
      step: job.type === 'shiro' && RC.isIllusStep(step) ? Object.assign({}, step, { instructions: step.instructions + '\n' + RC.illusText(job.illus && job.illus.step === step.id ? job.illus.rev : null) }) : step,
      // percobaan ke-2 dan ke-3 sebuah tahap: sertakan petunjuk cari penyebab (tahap yang belum pernah gagal: kosong)
      hint: [hintFor(job), RC.retryHint((job.tries && job.tries[step.id]) || 0, MAX_TRIES, job.tryWhy && job.tryWhy[step.id])].filter(Boolean).join('\n'),
      prevZip: ckptOf(job, step) ? CKPT : index > 0 ? job.plan.steps[index - 1].zip : '', progress, brief,
    });
  }
  // Spesifikasi untuk native: prompt tahap-tahap berikutnya (bagian PROGRES diisi native dari hasil tahap sebelumnya) dan syarat perangkat
  const PROGRESS_PLACE = '@@PROGRESS@@';
  async function chainSpecFor(job, cur, a) {
    if (cur.kind !== 'step' || !job.plan || job.type === 'shiro') return null;
    if (typeof settings !== 'undefined' && settings.relayNative === false) return null;
    if (!g().deviceState) return null;   // APK lama
    const inFiles = await readInFiles(job.name, job.type);
    const brief = await fs.read(jp(job.name, 'In/brief.md')) || '';
    const prompts = {};
    for (let i = cur.index + 1; i < job.plan.steps.length; i++) {
      const s = job.plan.steps[i];
      prompts[s.id] = stepPromptText(job, s, i, PROGRESS_PLACE, inFiles, brief);
    }
    const st = typeof settings !== 'undefined' ? settings : {};
    return {
      project: job.name, accountId: a.id, accountName: a.name, url: CLAUDE_URL, step: cur.step.id, zip: cur.step.zip,
      timeoutMs: STEP_TIMEOUT, prompts, wifi: !!st.relayWifi, charge: !!st.relayCharge,
      meteredMb: st.relayMeteredMb != null ? Number(st.relayMeteredMb) || 0 : 5,
    };
  }
  const isWin = () => !!(window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() === 'electron');
  // Tahap jeda sudah jadi tetapi form aset belum dikirim / dilewati
  const gateWaiting = (job) => !!(job.assetGate && !job.gateDone && job.plan && job.plan.steps.some((s) => s.gate && (job.steps[s.id] || {}).status === 'done'));
  const writeProgress = (job) => fs.write(jp(job.name, 'State/progress.md'), RC.buildProgress(job.name, job.plan, job.steps));

  function curStep(job) {
    if (!job.plan) return { kind: 'plan' };
    if (job.split && job.split.go) return { kind: 'split', index: job.split.index };
    for (let i = 0; i < job.plan.steps.length; i++) {
      const s = job.plan.steps[i];
      if ((job.steps[s.id] || {}).status !== 'done') return { kind: 'step', step: s, index: i };
    }
    return null;
  }

  // ---------- Satu putaran job ----------
  let running = null;   // {name, cancel}

  async function deviceOk() {
    if (typeof settings === 'undefined' || !(settings.relayWifi || settings.relayCharge)) return '';
    try {
      const d = await g().deviceState();
      if (settings.relayWifi && !d.wifi) return 'menunggu Wi-Fi';
      if (settings.relayCharge && !d.charging) return 'menunggu charger';
    } catch (_) { /* tidak bisa membaca: jangan menahan */ }
    return '';
  }

  async function askBatteryOnce() {
    try {
      if (typeof settings === 'undefined' || settings.battAsked) return;
      const st = await g().bgStatus();
      settings.battAsked = true;
      if (typeof saveSettings === 'function') saveSettings();
      if (st && st.battery === false) {
        toast('Izinkan aplikasi diabaikan dari penghematan baterai supaya estafet jalan saat HP tidur.', 8000);
        await g().bgOpen({ what: 'battery' });
      }
    } catch (_) { /* abaikan */ }
  }

  async function runJob(name) {
    if (window.AnswerMode && window.AnswerMode.active) { toast('Mode Jawab aktif. Estafet dijeda; matikan Mode Jawab dulu.', 5000); return; }
    if (running) { toast('Ada proyek lain yang sedang berjalan.'); return; }
    const G = g();
    if (!ready()) { toast('Butuh APK versi terbaru (fitur estafet belum ada di APK ini).'); return; }
    if (sweep) { sweep.cancel = true; toast('Menyelesaikan penghapusan chat lama...'); await sweep.p; if (running) return; }
    { const j0 = await loadJob(name); if (j0 && premiumLocked(j0.type)) { toast('Proyek ini memakai jenis yang belum ada di paketmu. Beli paketnya atau VIP, lalu aktifkan kode di Control > Premium.', 6000); return; } }
    { const j0 = await loadJob(name); if (j0 && !j0.plan && j0.type === 'doc' && !String((j0.form && j0.form.judul) || '').trim() && !(j0.form && j0.form.mode === 'format')) { toast('Isi judul laporan di template dulu.', 6000); return; } }
    { const j0 = await loadJob(name); if (j0 && !j0.plan && j0.type === 'doc' && j0.form && j0.form.mode === 'format' && !(await inZips(name, 'doc')).length) { toast('Lampirkan file .docx yang mau disesuaikan formatnya lewat Input file dulu.', 6000); return; } }
    { const j0 = await loadJob(name); if (j0 && !j0.plan) { const b0 = await fs.read(jp(name, 'In/brief.md')); if (!b0 || b0.trim().length < 20) { toast('Tulis brief proyek di kolom chat dulu (minimal 20 karakter).', 6000); return; } } }
    if (typeof checking !== 'undefined' && (checking || (typeof resumeBusy !== 'undefined' && resumeBusy))) { toast('Tunggu pengecekan akun selesai dulu.'); return; }
    { const j0 = await loadJob(name); if (j0 && j0.status === 'waiting_review' && reviewStep(j0)) { toast('Lihat contoh ilustrasi di kolom chat, lalu ketuk Setujui atau Revisi.', 6000); return; } }
    { const j0 = await loadJob(name); if (j0 && j0.status === 'waiting_assets' && gateWaiting(j0)) { toast('Isi form Input Model lalu ketuk ➤, atau ketuk "Lanjut tanpa aset".', 6000); return; } }
    const run = { name, cancel: false };
    running = run;
    checking = true;   // cegah cek otomatis memakai sesi tersembunyi selama job (satu sesi GeckoView hidup sekali)
    await askBatteryOnce();
    renderList();
    try {
      await loop(run);
    } catch (e) {
      try {
        const job = await loadJob(name);
        if (job) { job.status = 'failed'; job.error = 'Error: ' + ((e && e.message) || e); await saveJob(job); await logEv(name, 'error', { msg: job.error }); }
      } catch (_) {}
    } finally {
      running = null;
      checking = false;
      await refreshJobs();
      keepOff();
    }
  }

  async function loop(run) {
    const name = run.name;
    const G = g();
    let job = await loadJob(name);
    if (!job) throw new Error('job.json tidak ditemukan');
    job.stats = job.stats || { runs: [], streak: {} };
    job.stageFails = job.stageFails || {};
    const skip = new Set();
    const fails = new Map();
    if (job.status === 'failed') { job.idle = 0; job.sessions = 0; }
    if (job.type === 'shiro' && !job.shiroV2) {
      let plan = null;
      if (!job.plan) {
        plan = RC.shiroPlan(isWin());
        if (isWin()) { job.assetGate = true; job.gateDone = false; }
      } else plan = RC.shiroUpgrade(job.plan, job.steps || {});
      if (plan) {
        const old = job.steps || {};
        job.steps = {};
        for (const s of plan.steps) job.steps[s.id] = old[s.id] && old[s.id].status === 'done' ? old[s.id] : { status: 'pending', got: [] };
        job.plan = plan; job.shiroV2 = true; job.split = null; job.tries = {}; job.stageFails = {};
        await fs.write(jp(name, 'State/plan.json'), JSON.stringify(plan, null, 1));
        await writeProgress(job);
        await logEv(name, 'plan', { steps: plan.steps.length });
      }
    }
    // v1.35: tahap besar "Bangun video sampai zip final" dipecah jadi tahap kecil (satu chat pendek per tahap, seperti Claudex Doc)
    if (job.type === 'shiro' && job.plan && !job.shiroV3) {
      const p3 = RC.shiroSplitBuild(job.plan, job.steps || {});
      if (p3) {
        const old = job.steps || {};
        job.steps = {};
        for (const s of p3.steps) job.steps[s.id] = old[s.id] && old[s.id].status === 'done' ? old[s.id] : { status: 'pending', got: [] };
        job.plan = p3; job.split = null; job.tries = {}; job.stageFails = {}; job.idle = 0; job.sessions = 0;
        await fs.write(jp(name, 'State/plan.json'), JSON.stringify(p3, null, 1));
        await writeProgress(job);
        await logEv(name, 'plan-split', { steps: p3.steps.length });
      }
      job.shiroV3 = true;
    }
    // v1.36: proyek lama mendapat tahap Scan model sebelum tahap sinkron (sekali saja)
    if (job.type === 'shiro' && job.plan && !job.shiroV4) {
      const p4 = RC.shiroAddScan(job.plan, job.steps || {});
      if (p4) {
        const old = job.steps || {};
        job.steps = {};
        for (const s of p4.steps) job.steps[s.id] = old[s.id] && old[s.id].status === 'done' ? old[s.id] : { status: 'pending', got: [] };
        job.plan = p4; job.split = null; job.tries = {}; job.stageFails = {};
        await fs.write(jp(name, 'State/plan.json'), JSON.stringify(p4, null, 1));
        await writeProgress(job);
        await logEv(name, 'plan-scan', { steps: p4.steps.length });
      }
      job.shiroV4 = true;
    }
    // Skill v2.20: proyek lama mendapat tahap director sebelum tahap cek (sekali saja)
    if (job.type === 'shiro' && job.plan && !job.shiroV5) {
      const p5 = RC.shiroAddDirector(job.plan, job.steps || {});
      if (p5) {
        const old = job.steps || {};
        job.steps = {};
        for (const s of p5.steps) job.steps[s.id] = old[s.id] && old[s.id].status === 'done' ? old[s.id] : { status: 'pending', got: [] };
        job.plan = p5; job.split = null; job.tries = {}; job.stageFails = {};
        await fs.write(jp(name, 'State/plan.json'), JSON.stringify(p5, null, 1));
        await writeProgress(job);
        await logEv(name, 'plan-director', { steps: p5.steps.length });
      }
      job.shiroV5 = true;
    }
    // Model besar di In/ dibagi per tahap, sekali saja, selama belum ada tahap kode yang selesai
    if (job.type === 'shiro' && job.plan && !job.assetBatched && !job.plan.steps.some((s) => !s.gate && ((job.steps || {})[s.id] || {}).status === 'done') && !job.ckpt) {
      try { await batchAssets(job); job.assetBatched = true; await saveJob(job); }
      catch (e) { await logEv(name, 'aset-bagi-gagal', { msg: String((e && e.message) || e).slice(0, 160) }); }
    }
    job.status = 'running'; job.error = ''; job.waitUntil = 0;
    await saveJob(job);
    await logEv(name, 'start', { pool: job.pool.length });
    armWake(job);
    renderList();

    while (!run.cancel) {
      if (gateWaiting(job)) {
        job.status = 'waiting_assets'; job.error = ''; await saveJob(job);
        await logEv(name, 'wait-assets');
        await notifyNow(`Proyek "${name}" menunggu aset`, 'Naskah dan narasi sudah jadi. Isi form Input Model, lalu kirim.', name);
        return;
      }
      let cur = curStep(job);
      if (!cur) {
        job.status = 'done'; await saveJob(job);
        { const v = RC.timerView(job, Date.now()); await logEv(name, 'done', v ? { total: v.total, work: v.work, wait: v.wait } : {}); }
        if (!job.doneNotified) await notifyNow(`Proyek "${name}" selesai`, 'Semua tahap sudah dikerjakan. Zip terakhir = hasil akhir.', name);
        // Hapus chat lama sekali di akhir (waktunya tidak masuk total proyek)
        try {
          const pr = await purgeProjectChats(run, name);
          if (pr.del || pr.left) toast(`Chat proyek dihapus: ${pr.del}${pr.left ? `, gagal dihapus: ${pr.left} (hapus manual di claude.ai)` : ''}.`, 7000);
        } catch (_) { /* abaikan */ }
        return;
      }
      if (cur.kind === 'step' && (job.steps[cur.step.id] || {}).status === 'review') {
        job.status = 'waiting_review'; job.error = ''; await saveJob(job);
        await notifyNow(`Proyek "${name}" menunggu persetujuan`, 'Contoh ilustrasi sudah jadi. Lihat di kolom chat, lalu Setujui atau Revisi.', name);
        return;
      }
      const cond = await deviceOk();
      if (cond) {
        job.status = 'waiting_cond'; job.waitUntil = Date.now() + WAIT_COND_MS; job.error = 'Syarat belum terpenuhi: ' + cond;
        await saveJob(job); await logEv(name, 'wait-cond', { why: cond });
        armWake(job);
        return;
      }
      const pick = RC.pickAccount(accounts, job.pool, Date.now(), skip);
      if (pick.wait) {
        job.status = 'waiting_limit'; job.waitUntil = pick.wait; await saveJob(job);
        await logEv(name, 'wait-limit', { until: new Date(pick.wait).toISOString() });
        armWake(job);
        await notifyNow(`Semua akun limit`, `Proyek "${name}" dilanjutkan otomatis jam ${atShort(new Date(pick.wait).toISOString())}.`, name);
        return;
      }
      if (pick.none) {
        job.status = 'waiting_login'; job.error = 'Tidak ada akun di pool yang bisa dipakai (belum login atau gagal berulang).';
        await saveJob(job); await logEv(name, 'no-account');
        await notifyNow(`Proyek "${name}" berhenti`, 'Tidak ada akun yang bisa dipakai. Cek login akun.', name);
        return;
      }
      const a = pick.account;
      let tag = cur.kind === 'step' ? cur.step.id : cur.kind;
      await logEv(name, 'pick', { tag, account: a.name, skip: [...skip].length });
      const prompt = await promptFor(job, cur);
      let uploads = [];
      try { uploads = await attachmentsFor(job, cur); } catch (_) { uploads = []; }
      if (cur.kind === 'step' && cur.index > 0 && !(await fs.list(jp(name, 'Out'))).some((f) => f.path === job.plan.steps[cur.index - 1].zip)) {
        // zip tahap sebelumnya hilang (dihapus): tahap itu diulang
        const prev = job.plan.steps[cur.index - 1];
        job.steps[prev.id] = { status: 'pending', got: [] };
        await logEv(name, 'zip-missing', { zip: prev.zip });
        continue;
      }
      if (cur.kind === 'step') {
        try {
          const fit = await fitUploads(job, cur, uploads);
          if (fit === 'split') continue;
          if (fit) { uploads = fit; cur = curStep(job); }
        } catch (e) { await logEv(name, 'lampiran-bagi-gagal', { msg: String((e && e.message) || e).slice(0, 160) }); }
      }
      job.lastAccount = a.name; job.status = 'running'; job.current = tag;
      await saveJob(job);
      keepOn(true, `Mengerjakan ${tag} · ${shortName(a.name)}`);
      await logEv(name, 'send', cur.kind === 'step'
        ? { tag, tahap: `${cur.index + 1}/${job.plan.steps.length}`, judul: cur.step.title, chat: (job.sessions || 0) + 1, skill: isShiroStep(job, cur.step) ? `${(ckptOf(job, cur.step) || {}).done != null ? ckptOf(job, cur.step).done : (job.skillDone || 0)} selesai` : undefined, account: a.name, chars: prompt.length, attach: uploads.length }
        : { tag, account: a.name, chars: prompt.length, attach: uploads.length });
      const upSince = Date.now();
      if (uploads.length) {
        const files = [];
        for (const u of uploads) {
          const i = u.lastIndexOf('/');
          const hit = (await fs.list(u.slice(0, i))).find((f) => f.path === u.slice(i + 1));
          files.push({ file: u.slice(i + 1), mb: hit && hit.size != null ? sizeMB(hit.size) : '?' });
        }
        await logEv(name, 'lampiran', { tag, files });
      }
      renderList();

      let res;
      const t0 = Date.now();
      let chain = null;
      try { chain = await chainSpecFor(job, cur, a); } catch (_) { chain = null; }
      try {
        res = await G.bait({
          accountId: a.id, url: CLAUDE_URL, mode: 'work', command: prompt, uploads, project: name,
          expect: cur.kind === 'step' ? (isShiroStep(job, cur.step) ? 'shiro' : cur.step.zip) : '', timeoutMs: cur.kind === 'step' ? (isShiroStep(job, cur.step) ? RC.SHIRO_SESSION_MS : STEP_TIMEOUT) : PLAN_TIMEOUT,
          ...(chain ? { chain } : {}),
        });
      } catch (e) { res = { state: 'fail', text: 'why:error ' + ((e && e.message) || e) }; }
      res.ms = Date.now() - t0;
      if (uploads.length) await recordUpload(name, upSince);
      try {
        // Jeda di luar sesi halaman: lagMulai = dari perintah dikirim sampai halaman mulai, lagHasil = dari halaman selesai sampai hasil diterima JS (detik)
        const m = /t0=(\d+); t1=(\d+)/.exec(String(res.diag || ''));
        if (m && !res.chain) { res.lagStart = Math.round((+m[1] - t0) / 1000); res.lagEnd = Math.round((Date.now() - +m[2]) / 1000); }
      } catch (_) {}
      if (res.chain) {
        // Native menyelesaikan satu tahap atau lebih di latar belakang (JS beku saat layar mati). job.json sudah diperbarui native.
        const ch = res.chain;
        job = (await loadJob(name)) || job;
        job.stats = job.stats || { runs: [], streak: {} }; job.stageFails = job.stageFails || {};
        // Waktu beku (layar mati, menunggu JS bangun) bukan waktu kerja: tutup segmen di jam tahap terakhir, mulai lagi dari sekarang
        try { RC.timerTick(job, ch.lastAt || Date.now()); if (job.timer && job.timer.mode) job.timer.since = Date.now(); } catch (_) {}
        await logEv(name, 'native-chain', { steps: (ch.done || []).length, finished: !!ch.finished, why: ch.why || '' });
        if (res.state === 'chain-handback') {
          await saveJob(job);
          if (ch.lastUrl) { try { await trimChats(run, a, ch.lastUrl, name, true); } catch (e) { await logEv(name, 'trim-err', { msg: String((e && e.message) || e).slice(0, 120) }); } }
          if (run.cancel) break;
          renderList();
          continue;
        }
        // Hasil terakhir bukan tahap sukses (limit, gagal, zip tidak ada...): proses seperti biasa untuk tahap yang kini aktif
        res.ms = ch.lastMs || res.ms;
        const c2 = curStep(job);
        if (!c2) { await saveJob(job); continue; }
        cur = c2;
        tag = cur.kind === 'step' ? cur.step.id : cur.kind;
      }
      if (res.error === 'cancel' || run.cancel) {
        // Chat yang terlanjur dibuat tetap dicatat supaya ikut terhapus saat proyek selesai
        try { await trimChats(run, a, res.url, name, true); } catch (_) {}
        break;
      }
      if (res.error === 'busy') {
        job.status = 'queued'; job.error = 'Sesi tersembunyi sedang dipakai proses lain. Coba lagi sebentar.';
        await saveJob(job); return;
      }
      const verdict = await handleResult(job, cur, tag, a, res, skip, fails);
      await saveJob(job);
      if (res.state !== 'loggedout') { const tt = Date.now(); try { await trimChats(run, a, res.url, name, true); } catch (e) { await logEv(name, 'trim-err', { msg: String((e && e.message) || e).slice(0, 120) }); } await logEv(name, 'trim', { account: a.name, ms: Date.now() - tt }); }
      if (verdict === 'stop') { renderList(); return; }
    }
    if (run.cancel) {
      job = (await loadJob(name)) || job;
      job.status = 'cancelled'; job.error = ''; await saveJob(job); await logEv(name, 'cancelled');
    }
  }

  // Teks terbaik dari satu hasil: balasan akhir kalau selesai, kalau tidak salinan parsial terakhir
  function bestText(res) {
    const p = String(res.partial || '');
    if (res.state === 'limit') return p;   // pada limit, "text" adalah tulisan banner, bukan balasan Claude
    const t = /^why:/.test(String(res.text || '')) ? '' : String(res.text || '');
    return t.length >= p.length ? t : p;
  }

  // ---------- Pengukuran jatah ----------
  // Hitung tahap yang selesai berturut-turut oleh satu akun. Saat akun itu kena limit, satu "putaran" dicatat: itulah ukuran jatah akun.
  function countDone(job, a) { job.stats.streak[a.id] = (job.stats.streak[a.id] || 0) + 1; }
  function endRun(job, a) {
    const done = job.stats.streak[a.id] || 0;
    job.stats.streak[a.id] = 0;
    job.stats.runs.push({ acc: a.id, done, limited: true, at: Date.now() });
    if (job.stats.runs.length > 30) job.stats.runs.shift();
    return done;
  }

  // Pindahkan zip hasil dari _incoming ke Out/<zip tahap>. Hanya yang benar-benar zip (awalan PK) dan tidak kosong yang diterima.
  const ZIP_WARN = 24 * 1024 * 1024;
  async function takeZip(job, step, res) {
    const dl = (Array.isArray(res.downloads) ? res.downloads : []).filter((d) => d && d.zip && d.size > 100);
    if (!dl.length) return false;
    const base = step.zip.replace(/\.zip$/i, '').toLowerCase();
    const pick = dl.filter((d) => String(d.name || '').toLowerCase().includes(base)).pop() || dl[dl.length - 1];
    await g().projMove({ from: pick.path, to: jp(job.name, 'Out/' + step.zip) });
    for (const d of dl) if (d !== pick) await fs.del(d.path).catch(() => {});
    await logEv(job.name, 'zip', { zip: step.zip, from: pick.name, size: pick.size });
    job.lastZipSize = pick.size || 0;
    // Jenis Doc, tahap terakhir: zip hasil akhir hanya boleh berisi laporan.docx (atau <lampiran>-format.docx). Jaring pengaman kalau Claude tetap memasukkan file kerja.
    try { const slim = await slimFinalDoc(job, step); if (slim) job.lastZipSize = slim; } catch (e) { await logEv(job.name, 'slim-err', { msg: String((e && e.message) || e) }); }
    return true;
  }

  // Sisakan hanya file hasil akhir di zip tahap terakhir (jenis Doc). Zip asli tidak disentuh kalau file akhirnya tidak ditemukan atau ada kegagalan.
  // Mengembalikan ukuran zip baru (byte), atau 0 kalau tidak ada yang diubah.
  async function slimFinalDoc(job, step) {
    if (job.type !== 'doc' || !job.plan || !job.plan.steps.length) return 0;
    if (job.plan.steps[job.plan.steps.length - 1] !== step && job.plan.steps[job.plan.steps.length - 1].zip !== step.zip) return 0;
    const path = jp(job.name, 'Out/' + step.zip);
    const r = await g().projRead({ path, b64: true });
    if (!r || !r.exists || !r.content || r.size > 30 * 1024 * 1024) return 0;
    const bin = atob(r.content);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const brief = (await fs.read(jp(job.name, 'In/brief.md'))) || '';
    const re = RC.finalDocRe(brief);
    const res = RC.slimZip(u8, (n) => re.test(n));
    if (!res) { await logEv(job.name, 'slim-skip', { zip: step.zip }); return 0; }   // tidak ada file akhir, atau zip sudah bersih
    // Tulis ke berkas sementara dulu, baru menimpa zip asli (kalau gagal di tengah, zip asli tetap utuh)
    const tmp = path + '.slim';
    const CH = 3 * 128 * 1024;   // kelipatan 3 byte supaya base64 tiap potongan tidak berpadding
    try {
      for (let off = 0; off < res.data.length; off += CH) {
        const buf = res.data.subarray(off, off + CH);
        let b = '';
        for (let i = 0; i < buf.length; i += 0x8000) b += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        await fs.writeB64(tmp, btoa(b), off > 0);
      }
      await g().projMove({ from: tmp, to: path });
    } catch (e) { await fs.del(tmp).catch(() => {}); throw e; }
    await logEv(job.name, 'zip-slim', { zip: step.zip, kept: res.kept, dropped: res.dropped.length, size: res.data.length });
    return res.data.length;
  }

  // Memproses hasil satu percobaan. Mengembalikan 'stop' kalau job harus berhenti, selain itu lanjut ke putaran berikutnya.
  async function handleResult(job, cur, tag, a, res, skip, fails) {
    const name = job.name;
    const state = res.state || 'fail';
    const text = bestText(res);
    const why = typeof baitWhy === 'function' ? baitWhy(res.text) : '';

    // Timer: lama percobaan ini ditambahkan ke tahap (atau ke rencana)
    if (cur.kind === 'step') { const s0 = job.steps[cur.step.id] = job.steps[cur.step.id] || { status: 'pending', got: [] }; s0.ms = (s0.ms || 0) + (res.ms || 0); }
    else job.planMs = (job.planMs || 0) + (res.ms || 0);

    // Simpan jejak mentah (balasan + data percakapan) untuk diperiksa. Yang lama dibuang.
    job.seq = (job.seq || 0) + 1;
    job.raw = job.raw || [];
    if (text) { await fs.write(jp(name, `State/raw/${tag}-${job.seq}.md`), text); job.raw.push(`State/raw/${tag}-${job.seq}.md`); }
    if (res.data) { await fs.write(jp(name, `State/raw/${tag}-${job.seq}.json`), res.data); job.raw.push(`State/raw/${tag}-${job.seq}.json`); }
    while (job.raw.length > RAW_KEEP * 2) await fs.del(jp(name, job.raw.shift())).catch(() => {});
    await logEv(name, 'result', { tag, judul: cur.kind === 'step' ? cur.step.title : undefined, account: a.name, ms: res.ms || 0, lagMulai: res.lagStart, lagHasil: res.lagEnd, state, sent: !!res.sent, unggahDetik: res.upSec || 0, chars: text.length, dl: (res.downloads || []).length, timedOut: !!res.timedOut, why, cards: String(res.cards || '').slice(0, 300), diag: String(res.diag || '').slice(0, 1400) });

    if (state === 'loggedout') {
      skip.add(a.id);
      if (typeof noteCheck === 'function') noteCheck(a, 'loggedout', Date.now());
      return 'next';
    }
    if (state === 'limit') { markLimit(a, res.text, res.url); endRun(job, a); }
    if (state === 'fail' && /^why:challenge/.test(String(res.text || ''))) skip.add(a.id);

    // Lampiran gagal terpasang: bukan salah akun. Dua kali berturut-turut -> jalur manual (user pilih file sekali).
    if (res.upload) {
      job.uploadFails = (job.uploadFails || 0) + 1;
      if (job.uploadFails >= 2) return manual(job, cur, a, 'Lampiran otomatis gagal: ' + String(res.upload).slice(0, 160));
      return 'next';
    }
    job.uploadFails = 0;

    // Gagal tanpa hasil apa pun dan tanpa prompt terkirim (halaman tidak siap dsb.)
    if (state === 'fail' && !text && !res.sent) {
      const n = (fails.get(a.id) || 0) + 1;
      fails.set(a.id, n);
      if (n >= MAX_FAILS) skip.add(a.id);
      job.tries = job.tries || {};
      job.tries[tag + ':fail'] = (job.tries[tag + ':fail'] || 0) + 1;
      if (job.tries[tag + ':fail'] >= MAX_TRIES * 3) return fail(job, `Chat tidak terkirim ${MAX_TRIES * 3}x di ${tag}: ${why || 'tidak diketahui'}`);
      // Chat yang tidak terkirim bukan tanda akun rusak (tahap belum jalan, jatah akun tidak terbuang): beri jeda singkat lalu coba lagi
      if (!skip.has(a.id)) {
        await logEv(name, 'send-retry', { tag, account: a.name, n, max: MAX_FAILS, why });
        await new Promise((r) => setTimeout(r, Math.min(12000, 4000 * n)));
      }
      return 'next';
    }
    fails.delete(a.id);

    const counted = state !== 'limit';

    // ---- Rencana ----
    if (cur.kind === 'plan') {
      const r = RC.parsePlan(text, maxStagesFor(job));
      if (r.ok) {
        if (job.type === 'shiro' && isWin()) { job.assetGate = true; job.gateDone = false; r.plan.steps = RC.addGateStep(r.plan.steps); }
        job.plan = r.plan; job.steps = {};
        for (const s of r.plan.steps) job.steps[s.id] = { status: 'pending', got: [] };
        await fs.write(jp(name, 'State/plan.json'), JSON.stringify(r.plan, null, 1));
        await writeProgress(job);
        await logEv(name, 'plan', { steps: r.plan.steps.length });
        return 'next';
      }
      if (counted) {
        job.tries = job.tries || {};
        job.tries.plan = (job.tries.plan || 0) + 1;
        job.error = 'Rencana belum valid: ' + r.err;
        await logEv(name, 'plan-bad', { err: r.err, try: job.tries.plan, head: text.slice(0, 140), tail: text.slice(-100) });
        if (job.tries.plan >= MAX_TRIES) return fail(job, 'Rencana gagal dibuat ' + MAX_TRIES + 'x: ' + r.err);
      }
      return 'next';
    }

    // ---- Pecah tahap ----
    if (cur.kind === 'split') {
      const r = RC.applySplit(job.plan, cur.index, text, maxStagesFor(job));
      if (r.ok) {
        const old = job.steps; const steps = {};
        r.plan.steps.forEach((s, i) => { const prev = i < cur.index ? old['s' + (i + 1)] : null; steps[s.id] = prev || { status: 'pending', got: [] }; });
        job.plan = r.plan; job.steps = steps; job.split = null; job.stageFails = {}; job.tries = {};
        await fs.write(jp(name, 'State/plan.json'), JSON.stringify(r.plan, null, 1));
        await writeProgress(job);
        await logEv(name, 'split-ok', { steps: r.plan.steps.length });
        return 'next';
      }
      job.tries = job.tries || {};
      job.tries.split = (job.tries.split || 0) + (counted ? 1 : 0);
      job.error = 'Pecahan belum valid: ' + r.err;
      if (job.tries.split >= MAX_TRIES) { job.split = null; return fail(job, 'Tahap gagal dipecah: ' + r.err); }
      return 'next';
    }

    // ---- Tahap: berhasil kalau zip hasil sudah diunduh ----
    const st = job.steps[cur.step.id] = job.steps[cur.step.id] || { status: 'pending', got: [] };
    let got = false;
    if (isShiroStep(job, cur.step)) {
      let r = { final: false, progressed: false };
      try {
        // Sesi terputus (timeout / macet) sebelum sempat mengunduh: ambil dari chat yang sama
        let src = res;
        if (!(res.downloads || []).length && res.sent && CHAT_RE.test(res.url || '')) {
          src = await g().bait({ accountId: a.id, url: res.url, mode: 'collect', expect: 'shiro', timeoutMs: 120000 });
        }
        r = await takeShiro(job, cur.step, src);
      } catch (e) { await logEv(name, 'zip-err', { msg: String((e && e.message) || e) }); }
      got = r.final;
      if (!got) {
        if (!res.sent) return 'next';
        job.sessions = (job.sessions || 0) + 1;
        if (job.sessions >= RC.SHIRO_MAX_SESSIONS) return fail(job, `Sudah ${job.sessions} chat tanpa tahap ini tuntas. Periksa State/raw.`);
        job.tries = job.tries || {};
        if (r.progressed) {
          job.idle = 0; job.tries[tag] = 0; countDone(job, a);
          return 'next';
        }
        job.idle = (job.idle || 0) + 1;
        if (state !== 'limit') {
          job.tries[tag] = (job.tries[tag] || 0) + 1;
          job.tryWhy = job.tryWhy || {};
          job.tryWhy[tag] = String(res.cards || '').slice(0, 120) || state;
        }
        await logEv(name, 'no-zip', { tag, try: job.idle });
        if (job.idle >= RC.SHIRO_IDLE_MAX) return fail(job, `${job.idle} chat berturut-turut tidak menyimpan tahap baru (${state}). ${String(res.cards || '').slice(0, 160)}`);
        return 'next';
      }
      // Tahap ilustrasi tanpa cukup video: jangan lanjut. Chat berikutnya melanjutkan dari zip tahap ini dan hanya merender.
      if (needIllus(job, cur.step, r) && RC.illusVideos(job.illus && job.illus.files) < RC.ILLUS_MIN_VIDEO) {
        job.tries = job.tries || {};
        job.tries[tag] = (job.tries[tag] || 0) + 1;
        job.tryWhy = job.tryWhy || {};
        job.tryWhy[tag] = 'contoh video ILUSTRASI_*.mp4 belum ditampilkan (minimal 1)';
        await logEv(name, 'ilus-kurang', { tag, video: RC.illusVideos(job.illus && job.illus.files), try: job.tries[tag] });
        if (job.tries[tag] >= MAX_TRIES) return fail(job, `Tahap ${tag}: contoh ilustrasi tidak terkirim ${MAX_TRIES}x. Pastikan akun memakai skill shirovideo v2.37 atau lebih baru.`);
        await keepAsCheckpoint(job, cur.step);
        countDone(job, a);
        return 'next';
      }
      job.idle = 0; job.sessions = 0; job.ckpt = null;
      await fs.del(jp(name, 'Out/' + CKPT)).catch(() => {});
    }
    const illusStep = job.type === 'shiro' && RC.isIllusStep(cur.step);   // zip cadangan tidak boleh melompati pemeriksaan video ilustrasi
    try { if (!got && !illusStep) got = await takeZip(job, cur.step, res); } catch (e) { await logEv(name, 'zip-err', { msg: String((e && e.message) || e) }); }
    // Balasan selesai tapi zip belum terunduh: coba ambil lagi dari chat yang sama (tanpa kirim ulang prompt, jatah akun tidak terbuang)
    if (!got && !illusStep && (state === 'done' || state === 'paused') && !res.nativeCollect && CHAT_RE.test(res.url || '')) {
      try {
        const r2 = await g().bait({ accountId: a.id, url: res.url, mode: 'collect', expect: cur.step.zip, timeoutMs: 120000 });
        await logEv(name, 'collect', { tag, state: r2.state, dl: (r2.downloads || []).length, cards: String(r2.cards || '').slice(0, 400) });
        got = await takeZip(job, cur.step, r2);
        if (!got && r2.cards) res.cards = r2.cards;
      } catch (e) { await logEv(name, 'zip-err', { msg: String((e && e.message) || e) }); }
    }
    if (got) {
      const review = needIllus(job, cur.step);
      st.status = review ? 'review' : 'done'; st.doneAt = Date.now(); st.accountId = a.id;
      const note = RC.extractState(text);
      if (note) st.note = note;
      job.stageFails[cur.step.id] = [];
      countDone(job, a);
      await writeProgress(job);
      await logEv(name, review ? 'ilus-siap' : 'step-done', { tag, account: a.name, ms: st.ms || 0, video: review ? RC.illusVideos(job.illus.files) : undefined });
      // Zip besar: hanya peringatan (jangan menghentikan proyek di tengah jalan)
      if ((job.lastZipSize || 0) > ZIP_WARN) {
        await logEv(name, 'zip-big', { tag, size: job.lastZipSize });
        toast(`Zip ${cur.step.zip} ${Math.round(job.lastZipSize / 1048576)} MB, mendekati batas 30 MB unggah. Proyek tetap lanjut.`, 6000);
      }
      return 'next';
    }

    // Tidak ada zip. Kalau prompt sudah terkirim, ini tahap yang gagal di akun ini (jatah terbuang).
    // Limit bukan kegagalan tahap (akun kehabisan jatah di tengah jalan), jadi tidak dihitung sebagai kesempatan.
    if (res.sent && state !== 'limit') {
      const list = job.stageFails[cur.step.id] = job.stageFails[cur.step.id] || [];
      list.push(a.id);
      await logEv(name, 'stage-fail', { tag, account: a.name, n: list.length, state });
      // Tiga kesempatan: baru dianggap gagal kalau 3 percobaan tidak menghasilkan zip tahap. Percobaan 2 dan 3 membawa petunjuk "cari solusi dulu".
      if (RC.shouldStopStage(list, MAX_TRIES)) {
        job.split = { index: cur.index, why: `${tag} tidak menghasilkan zip setelah ${MAX_TRIES} kesempatan (${state})`, go: false };
        return fail(job, `Tahap ${tag} tidak menghasilkan zip setelah ${MAX_TRIES} kesempatan. Saran: ketuk "✂ Pecah tahap" agar tahap ini dibagi lebih kecil.`);
      }
    }
    if (state !== 'limit') {
      job.tries = job.tries || {};
      job.tries[tag] = (job.tries[tag] || 0) + 1;
      job.tryWhy = job.tryWhy || {};
      job.tryWhy[tag] = String(res.cards || '').slice(0, 120) || (state === 'done' ? 'balasan selesai tanpa zip' : state);
      job.error = `Tahap ${tag} selesai dijawab tapi zip tidak terunduh${res.cards ? ' (' + String(res.cards).slice(0, 120) + ')' : ''}`;
      await logEv(name, 'no-zip', { tag, try: job.tries[tag] });
      if (job.tries[tag] >= MAX_TRIES) return fail(job, `Tahap ${tag}: zip tidak terunduh ${MAX_TRIES}x. ${job.error}`);
    }
    return 'next';
  }

  // Tahap ilustrasi wajib disetujui. Pengecualian: tabel skill tidak punya `kode-illus` (jalur A), jadi tidak ada yang bisa dirender.
  function needIllus(job, step, res) {
    if (job.type !== 'shiro' || !RC.isIllusStep(step)) return false;
    if (job.illus && job.illus.step === step.id && job.illus.files.length) return true;
    if (res && res.noIllus) job.noIllus = step.id;
    return job.noIllus !== step.id;
  }
  // Zip tahap dijadikan checkpoint supaya chat berikutnya (render ulang / revisi) melanjutkan dari keadaan terbaru
  async function keepAsCheckpoint(job, step) {
    const u8 = await readBytes(jp(job.name, 'Out/' + step.zip));
    if (!u8 || u8.length <= 20) return;
    await writeBytes(jp(job.name, 'Out/' + CKPT), u8);
    job.ckpt = { step: step.id, done: job.skillDone || 0, size: u8.length };
  }

  const reviewStep = (job) => (job && job.plan ? job.plan.steps.find((s) => ((job.steps || {})[s.id] || {}).status === 'review') : null) || null;

  // Tombol Setujui: tahap ilustrasi selesai, proyek lanjut ke tahap berikutnya
  async function approveIllus(name) {
    if (running) { notice('Proyek sedang berjalan', 'Tunggu proyek lain selesai dulu.'); return false; }
    const job = await loadJob(name);
    const step = reviewStep(job);
    if (!step) { notice('Tidak ada yang menunggu', 'Tidak ada ilustrasi yang menunggu persetujuan.'); return false; }
    if (premiumLocked(job.type)) { notice('Paket belum aktif', 'Jenis proyek ini belum ada di paketmu. Aktifkan kodenya di Control > Premium dulu.'); return false; }
    job.steps[step.id].status = 'done';
    job.status = 'queued'; job.error = ''; job.stageFails = {}; job.tries = {}; job.tryWhy = {};
    if (job.illus) job.illus.rev = null;
    await saveJob(job);
    await writeProgress(job);
    await logEv(name, 'ilus-setuju', { tag: step.id });
    await refreshJobs();
    await runJob(name);
    return true;
  }

  // Tombol Revisi: teks dan gambar boleh kosong. images = [{ext, data: Uint8Array}]
  async function reviseIllus(name, text, images) {
    if (running) { notice('Proyek sedang berjalan', 'Tunggu proyek lain selesai dulu.'); return false; }
    const job = await loadJob(name);
    const step = reviewStep(job);
    if (!step) { notice('Tidak ada yang menunggu', 'Tidak ada ilustrasi yang menunggu persetujuan.'); return false; }
    if (premiumLocked(job.type)) { notice('Paket belum aktif', 'Jenis proyek ini belum ada di paketmu. Aktifkan kodenya di Control > Premium dulu.'); return false; }
    const n = ((job.illus && job.illus.n) || 0) + 1;
    const files = [];
    for (const [i, img] of (images || []).entries()) {
      const f = `revisi${n}_${i + 1}.${img.ext}`;
      await writeBytes(jp(name, 'Aset/revisi/' + f), img.data);
      files.push(f);
    }
    await keepAsCheckpoint(job, step);
    await fs.del(jp(name, 'Out/ilustrasi')).catch(() => {});
    const note = String(text || '').trim().slice(0, RC.REVISION_MAX);
    job.illus = { step: step.id, files: [], n, rev: { n, note, files } };
    job.steps[step.id].status = 'pending';
    job.status = 'queued'; job.error = ''; job.waitUntil = 0; job.stageFails = {}; job.tries = {}; job.tryWhy = {}; job.idle = 0; job.sessions = 0;
    await saveJob(job);
    await writeProgress(job);
    await logEv(name, 'ilus-revisi', { tag: step.id, n, chars: note.length, gambar: files.length });
    await refreshJobs();
    await runJob(name);
    return true;
  }

  async function fail(job, msg) {
    job.status = 'failed'; job.error = msg;
    await logEv(job.name, 'failed', { msg });
    await notifyNow(`Proyek "${job.name}" gagal`, msg, job.name);
    return 'stop';
  }

  // Jalur manual: lampiran otomatis gagal. Browser aplikasi dibuka di chat baru, lampiran sudah disiapkan: user cukup ketuk "+" lalu pilih
  // "Tambah file" (apa pun yang dipilih, aplikasi menjawab pemilih file dengan zip tahap sebelumnya), kirim prompt (sudah disalin), tunggu selesai,
  // lalu ketuk "Ambil hasil" di kartu proyek.
  async function manual(job, cur, a, why) {
    job.status = 'waiting_manual'; job.error = why;
    job.manual = { tag: cur.kind === 'step' ? cur.step.id : cur.kind, accountId: a.id };
    await logEv(job.name, 'manual', { why });
    try {
      const prompt = await promptFor(job, cur);
      const up = await attachmentsFor(job, cur);
      await g().setUploads({ uploads: up });
      await openAccount(a, prompt, CLAUDE_URL, false);
    } catch (e) { await logEv(job.name, 'manual-err', { msg: String((e && e.message) || e) }); }
    await notifyNow(`Proyek "${job.name}" butuh bantuan`, 'Lampiran otomatis gagal. Ikuti langkah di browser aplikasi.', job.name);
    return 'stop';
  }

  // Ambil zip dari chat terakhir di browser aplikasi (setelah jalur manual selesai)
  async function collectManual(name) {
    if (running) { toast('Ada proyek yang sedang berjalan.'); return; }
    const job = await loadJob(name);
    if (!job || !job.plan) { toast('Rencana belum ada.'); return; }
    const cur = curStep(job);
    if (!cur || cur.kind !== 'step') { toast('Tidak ada tahap yang menunggu.'); return; }
    let url = '';
    try { url = (await g().lastChatUrl()).url || ''; } catch (_) {}
    if (!CHAT_RE.test(url)) { toast('Belum ada chat yang terbaca. Buka dulu chat tahap ini di browser aplikasi.', 6000); return; }
    const acc = accounts.find((x) => x.id === (job.manual && job.manual.accountId)) || accounts[0];
    checking = true;
    let res;
    try { res = await g().bait({ accountId: acc.id, url, mode: 'collect', expect: isShiroStep(job, cur.step) ? 'shiro' : cur.step.zip, timeoutMs: 120000 }); }
    catch (e) { res = { state: 'fail', text: 'why:error ' + ((e && e.message) || e) }; }
    finally { checking = false; }
    try { await trimChats({ cancel: false }, acc, url, name, true); } catch (_) {}
    let ok = false;
    try {
      if (isShiroStep(job, cur.step)) {
        const r = await takeShiro(job, cur.step, res);
        ok = r.final;
        if (ok && needIllus(job, cur.step, r) && RC.illusVideos(job.illus && job.illus.files) < RC.ILLUS_MIN_VIDEO) {
          ok = false; toast('Contoh video ilustrasi di chat itu belum ada.', 8000);
        }
        if (ok) job.ckpt = null; else await saveJob(job);
      } else ok = await takeZip(job, cur.step, res);
    } catch (_) {}
    if (ok) {
      const review = needIllus(job, cur.step);
      job.steps[cur.step.id] = { status: review ? 'review' : 'done', got: [], doneAt: Date.now(), accountId: acc.id, ms: (job.steps[cur.step.id] || {}).ms || 0 };
      job.status = review ? 'waiting_review' : 'queued'; job.error = ''; job.manual = null; job.stageFails = {};
      await writeProgress(job); await saveJob(job); await logEv(name, 'step-done', { tag: cur.step.id, account: acc.name, via: 'manual' });
      toast('Zip diambil. Ketuk Lanjut untuk tahap berikutnya.', 6000);
    } else toast('Zip belum terunduh: ' + ((typeof baitWhy === 'function' && baitWhy(res.text)) || res.state || ''), 8000);
    await refreshJobs();
  }

  // Jendela pemberitahuan: pesan penting yang tidak boleh terlewat (toast bisa hilang sebelum terbaca)
  function notice(title, msg) {
    const m = modal(
      el('b', { text: title }),
      el('div', { class: 'hint2', style: 'white-space:pre-wrap;font-size:13px;line-height:1.5', text: msg }),
      el('div', { class: 'rbtns' }, el('button', { type: 'button', class: 'btn sm rb', text: 'Mengerti', onclick: () => m.remove() })),
    );
    return m;
  }

  // Pecah tahap yang gagal menjadi tahap lebih kecil (satu balasan teks berisi JSON), lalu lanjut seperti biasa.
  // Bisa dipakai untuk tahap gagal karena sebab apa pun (bukan hanya "gagal di 2 akun"): yang dipecah adalah tahap pertama yang belum selesai.
  async function splitStage(name) {
    if (running) { notice('Proyek sedang berjalan', 'Tahap hanya bisa dipecah saat proyek berhenti. Ketuk ■ dulu, lalu ketuk ✂ Pecah tahap lagi.'); return; }
    const job = await loadJob(name);
    if (!job) { notice('Proyek tidak ditemukan', 'File job.json proyek ini tidak terbaca.'); return; }
    if (job.type === 'shiro') { notice('Tidak perlu dipecah', 'Claudex vid sekarang menyimpan checkpoint tiap tahap skill. Ketuk ▶ untuk melanjutkan.'); return; }
    if (!job.plan) { notice('Belum ada rencana', 'Tahap baru bisa dipecah setelah rencana dibuat. Ketuk ▶ untuk membuat rencana lebih dulu.'); return; }
    if (job.status !== 'failed') { notice('Tidak ada tahap gagal', `Status proyek sekarang: ${statusText(job)}. Pecah tahap hanya dipakai setelah proyek berhenti dengan status Gagal.`); return; }
    if (!job.split) {
      const i = job.plan.steps.findIndex((s) => (job.steps[s.id] || {}).status !== 'done');
      if (i < 0) { notice('Semua tahap sudah selesai', 'Tidak ada tahap yang perlu dipecah.'); return; }
      job.split = { index: i, why: job.error || `tahap ${job.plan.steps[i].id} gagal`, go: false };
    }
    { const L = limitsOf(job); if (L && job.plan.steps.length >= L.maxSteps) { notice('Batas Claudex', `Claudex maksimal ${L.maxSteps} tahap, tahap tidak bisa dipecah lagi. Pakai Claudex S (premium, Control > Premium) atau ulangi tahap ini dengan ▶.`); return; } }
    if (job.plan.steps.length >= maxStages()) {
      // Batas tahap tercapai: naikkan sedikit otomatis (maksimal batas keras), jangan berhenti diam-diam
      const next = RC.clampSteps(maxStages() + 3);
      if (next <= maxStages()) { notice('Batas tahap tercapai', `Proyek sudah ${job.plan.steps.length} tahap, batas maksimal ${maxStages()} sudah tidak bisa dinaikkan lagi. Tunggu limit reset, pakai akun berbayar, atau ulangi tahap ini dengan ▶.`); return; }
      if (typeof settings !== 'undefined') { settings.maxStages = next; if (typeof saveSettings === 'function') saveSettings(); }
      toast(`Batas tahap dinaikkan jadi ${next} supaya tahap bisa dipecah.`, 5000);
    }
    const idx = job.split.index;
    job.split.go = true; job.status = 'queued'; job.error = ''; job.stageFails = {}; job.tries = Object.assign({}, job.tries, { split: 0 });
    await saveJob(job);
    await logEv(name, 'split-start', { index: idx, tag: job.plan.steps[idx] ? job.plan.steps[idx].id : '' });
    toast(`Memecah tahap ${job.plan.steps[idx] ? job.plan.steps[idx].id : idx + 1}...`, 4000);
    await refreshJobs();
    await runJob(name);
  }

  // Revisi: tambah satu tahap di ujung rencana proyek yang sudah SELESAI (Claudex S, Doc, vid). Tahap itu melampirkan zip hasil akhir sebelumnya,
  // mengerjakan permintaan revisi, dan menghasilkan zip hasil akhir baru. Hasil akhir lama tetap ada sampai tahap revisi berhasil.
  // Mengembalikan true kalau tahap revisi ditambahkan (dan proyek mulai berjalan).
  async function addRevision(name, text) {
    if (running) { notice('Proyek sedang berjalan', 'Revisi hanya bisa diminta setelah proyek selesai dan berhenti.'); return false; }
    const job = await loadJob(name);
    if (!job) { notice('Proyek tidak ditemukan', 'File job.json proyek ini tidak terbaca.'); return false; }
    if (!RC.canRevise(job.type)) { notice('Revisi tidak tersedia', 'Revisi hanya ada di proyek Claudex S, Claudex Doc, dan Claudex vid.'); return false; }
    if (premiumLocked(job.type)) { notice('Paket belum aktif', 'Jenis proyek ini belum ada di paketmu. Aktifkan kodenya di Control > Premium dulu.'); return false; }
    if (job.status !== 'done' || !job.plan || !job.plan.steps.length) { notice('Proyek belum selesai', `Status proyek sekarang: ${statusText(job)}. Revisi diminta setelah proyek selesai.`); return false; }
    const t = String(text || '').trim();
    if (t.length < 5) { toast('Tulis dulu apa yang mau direvisi.'); return false; }
    const prev = job.plan.steps[job.plan.steps.length - 1];
    const outs = await fs.list(jp(name, 'Out'));
    if (!outs.some((f) => f.path === prev.zip)) { notice('Hasil akhir tidak ditemukan', `File ${prev.zip} sudah tidak ada di Output file proyek ini, jadi tidak ada yang bisa direvisi. Buat proyek baru atau pulihkan file itu lebih dulu.`); return false; }
    const rn = job.plan.steps.filter((x) => x.revision).length + 1;
    const step = RC.revisionStep(job.type, job.plan.steps.length, t, rn);
    job.plan.steps.push(step);
    job.status = 'queued'; job.error = ''; job.waitUntil = 0; job.stageFails = {};
    await saveJob(job);
    await writeProgress(job);
    await logEv(name, 'revision', { n: rn, tag: step.id, chars: t.length });
    toast(`Revisi ${rn} ditambahkan. Memulai...`, 4000);
    await refreshJobs();
    await runJob(name);
    return true;
  }

  // Pasang aset (Claudex vid): tahap tambahan di ujung rencana proyek SELESAI. File aset di Aset/ dipindah ke Aset/<id tahap>/ (supaya tidak ikut terkirim dua kali),
  // lalu dilampirkan bersama zip hasil akhir dan proyek langsung berjalan. Mengembalikan true kalau tahap ditambahkan dan proyek mulai.
  const ASSET_MAX_FILES = 18;           // batas lampiran claude.ai 20 file, satu untuk zip hasil akhir dan satu cadangan
  // Pindahkan aset ke Aset/<tag>/asli (tetap di komputer) dan siapkan yang dikirim: versi ringan / ringkasan kalau ada.
  async function stashAssets(job, files, tag) {
    const name = job.name;
    const light = (await fs.list(jp(name, 'AsetRingan'))).map((f) => f.path);
    const send = [];
    for (const f of files) {
      const own = `Aset/${tag}/asli/${f}`;
      await g().projMove({ from: jp(name, 'Aset/' + f), to: jp(name, own) });
      const alt = light.find((p) => p === f || p === f + '.info.txt');
      let out = own;
      if (alt) { out = `Aset/${tag}/kirim/${alt}`; await g().projMove({ from: jp(name, 'AsetRingan/' + alt), to: jp(name, out) }); }
      send.push(out);
      job.assets = (job.assets || []).filter((p) => p.split('/').pop().toLowerCase() !== f.toLowerCase()).concat(own);
    }
    return send;
  }

  // Form aset saat jeda: skip = lanjut tanpa aset
  async function addGateAssets(name, o) {
    o = o || {};
    if (running) { notice('Proyek sedang berjalan', 'Tunggu proyek lain selesai dulu.'); return false; }
    const job = await loadJob(name);
    if (!job || job.status !== 'waiting_assets' || !gateWaiting(job)) { notice('Tidak sedang jeda', 'Proyek ini tidak menunggu aset.'); return false; }
    if (premiumLocked(job.type)) { notice('Paket belum aktif', 'Jenis proyek ini belum ada di paketmu. Aktifkan kodenya di Control > Premium dulu.'); return false; }
    if (!o.skip) {
      const have = (await fs.list(jp(name, 'Aset'))).map((f) => f.path).filter((p) => p.indexOf('/') < 0);
      const files = (o.files || []).filter((f) => have.indexOf(f) >= 0);
      if (!files.length) { toast('Belum ada file aset. Tambahkan file dulu.'); return false; }
      if (files.length > ASSET_MAX_FILES) { toast(`Maksimal ${ASSET_MAX_FILES} file per kiriman.`, 6000); return false; }
      const send = await stashAssets(job, files, 'awal');
      const at = job.plan.steps.findIndex((s) => s.gate) + 1;
      const sized = [];
      for (const p of send) {
        const i = p.lastIndexOf('/');
        const hit = (await fs.list(jp(name, p.slice(0, i)))).find((f) => f.path === p.slice(i + 1));
        sized.push({ name: p.slice(i + 1), size: (hit && hit.size) || 0, path: p });
      }
      const many = RC.manyGlb(sized.map((x) => x.name));
      const models = sized.filter((x) => (many ? /\.(glb|gltf|vrm|pmx|fbx)(\.info\.txt)?$/i : FULL_RE).test(x.name));
      let batches = [];
      let rest = send;
      if (many || models.reduce((s, x) => s + x.size, 0) > RC.ASSET_BATCH_BYTES) {
        const groups = RC.assetBatches(models);
        batches = groups.map((b, k) => Object.assign(RC.assetBatchStep(b.map((x) => x.name), models.map((x) => x.name), k, groups.length), { assetPaths: b.map((x) => x.path) }));
        rest = send.filter((p) => !models.some((m) => m.path === p));
        job.assetSplit = true;
        // Screenshot latar ikut kiriman model latarnya, bukan tahap pasang umum
        const at2 = batches.findIndex((s) => s.assetPaths.some((p) => RC.LATAR_RE.test(p)));
        if (at2 >= 0) {
          const shots = rest.filter((p) => RC.LATAR_RE.test(p));
          batches[at2].assetPaths = batches[at2].assetPaths.concat(shots);
          if (o.note) batches[at2].instructions += '\nCatatan posisi latar: ' + String(o.note).slice(0, 600);
          rest = rest.filter((p) => !shots.includes(p));
        }
      }
      batches.forEach((b) => { b.instructions += RC.roleText(o.roles, b.assetPaths); });
      const step = Object.assign(RC.installStep(rest.map((p) => p.split('/').pop()), o.missing, o.note, o.roles), { assetPaths: rest });
      const latar = rest.filter((p) => RC.LATAR_RE.test(p)).map((p) => p.split('/').pop());
      if (latar.length) step.instructions += RC.latarText(latar);
      const steps = job.plan.steps.slice(0, at).concat(batches, rest.length || !batches.length ? [step] : [], job.plan.steps.slice(at));
      // Tahap terakhir juga butuh narasi dan subtitle (file kecil) untuk pemeriksaan sinkronisasi
      const small = send.filter((p) => /\.(mp3|wav|m4a|ogg|srt|vtt)$/i.test(p));
      if (small.length && steps.length - 1 > at) steps[steps.length - 1] = Object.assign({}, steps[steps.length - 1], { assetPaths: small });
      const state = {};
      const next = RC.renumber(steps);
      steps.forEach((s, i) => { state[next[i].id] = (s.id && job.steps[s.id]) || { status: 'pending', got: [] }; });
      job.plan.steps = next; job.steps = state;
    }
    job.gateDone = true; job.status = 'queued'; job.error = ''; job.stageFails = {}; job.tries = {}; job.tryWhy = {};
    await saveJob(job);
    await writeProgress(job);
    await logEv(name, o.skip ? 'assets-skip' : 'assets', o.skip ? {} : { files: o.files.length, tag: (job.plan.steps[job.plan.steps.findIndex((s) => s.gate) + 1] || {}).id });
    await refreshJobs();
    await runJob(name);
    return true;
  }

  // Ubah latar saat proyek BELUM selesai (dijeda / berhenti): screenshot ditempel ke tahap berikutnya yang belum selesai.
  async function setLatar(name, o) {
    if (running) { notice('Proyek sedang berjalan', 'Jeda dulu proyeknya, lalu kirim latar.'); return false; }
    const job = await loadJob(name);
    if (!job || job.type !== 'shiro' || !job.plan) return false;
    const step = job.plan.steps.find((s) => !s.gate && ((job.steps || {})[s.id] || {}).status !== 'done');
    if (!step) { notice('Tidak ada tahap tersisa', 'Kirim latar lewat form Asset Video.'); return false; }
    const have = (await fs.list(jp(name, 'Aset'))).map((f) => f.path).filter((p) => p.indexOf('/') < 0);
    const files = (o.files || []).filter((f) => have.indexOf(f) >= 0 && RC.LATAR_RE.test(f));
    if (!files.length) return false;
    const send = await stashAssets(job, files, `latar_${Date.now()}`);
    const base = (p) => p.split('/').pop().toLowerCase();
    step.assetPaths = (step.assetPaths || []).filter((p) => !send.some((n) => base(n) === base(p))).concat(send);
    step.instructions += RC.latarText(files, o.note);
    await saveJob(job);
    await fs.write(jp(name, 'State/plan.json'), JSON.stringify(job.plan, null, 1));
    await logEv(name, 'latar', { tag: step.id, files: files.length });
    toast(`Latar masuk ke tahap "${step.title}". Ketuk ▶ untuk melanjutkan.`, 6000);
    await refreshJobs();
    return true;
  }

  async function addAssetStep(name, o) {
    o = o || {};
    if (running) { notice('Proyek sedang berjalan', 'Aset bisa dikirim setelah proyek selesai dan berhenti.'); return false; }
    const job = await loadJob(name);
    if (!job) { notice('Proyek tidak ditemukan', 'File job.json proyek ini tidak terbaca.'); return false; }
    if (job.type !== 'shiro') { notice('Tidak tersedia', 'Form aset hanya ada di proyek Claudex vid.'); return false; }
    if (premiumLocked(job.type)) { notice('Paket belum aktif', 'Jenis proyek ini belum ada di paketmu. Aktifkan kodenya di Control > Premium dulu.'); return false; }
    if (job.status !== 'done' || !job.plan || !job.plan.steps.length) { notice('Proyek belum selesai', `Status proyek sekarang: ${statusText(job)}. Aset dikirim setelah proyek selesai.`); return false; }
    const have = (await fs.list(jp(name, 'Aset'))).map((f) => f.path).filter((p) => p.indexOf('/') < 0);
    const files = (o.files || []).filter((f) => have.indexOf(f) >= 0);
    if (!files.length) { toast('Belum ada file aset. Tambahkan file dulu.'); return false; }
    if (files.length > ASSET_MAX_FILES) { toast(`Maksimal ${ASSET_MAX_FILES} file per kiriman (batas lampiran chat). Kurangi dulu.`, 6000); return false; }
    const prev = job.plan.steps[job.plan.steps.length - 1];
    const outs = await fs.list(jp(name, 'Out'));
    if (!outs.some((f) => f.path === prev.zip)) { notice('Hasil akhir tidak ditemukan', `File ${prev.zip} sudah tidak ada di Output file proyek ini, jadi aset tidak bisa dipasang.`); return false; }
    const idx = job.plan.steps.length;
    const n = job.plan.steps.filter((x) => x.assets).length + 1;
    // Lebih dari 2 GLB / VRM: satu tahap (satu kiriman) per model, file lain di tahap terakhir
    let groups = [files];
    if (RC.manyGlb(files)) {
      const models = RC.assetBatches(files.filter((f) => RC.MODEL_FILE_RE.test(f)).map((f) => ({ name: f }))).map((b) => [b[0].name]);
      let rest = files.filter((f) => !RC.MODEL_FILE_RE.test(f));
      const env = models.find((m) => RC.LATAR_RE.test(m[0]));
      if (env) { env.push(...rest.filter((f) => RC.LATAR_RE.test(f))); rest = rest.filter((f) => !RC.LATAR_RE.test(f)); }
      groups = rest.length ? models.concat([rest]) : models;
      job.assetSplit = true;
    }
    const send = await stashAssets(job, files, 's' + (idx + 1));
    groups.forEach((group, k) => {
      const step = RC.assetStep(idx + k, group, k === groups.length - 1 ? o.missing : [], o.note, n + k, o.roles);
      step.assetPaths = group.map((f) => send[files.indexOf(f)]);
      if (groups.length > 1) step.instructions += `\nKiriman ${k + 1} dari ${groups.length}: kerjakan hanya file terlampir. File lain datang di kiriman lain; jangan diminta, jangan dikarang.`;
      // Model menyusul setelah proyek jadi: kode harus disesuaikan ke rangka model itu, bukan sekadar disalin
      const latar = group.filter((x) => RC.LATAR_RE.test(x));
      if (latar.length) step.instructions += RC.latarText(latar, o.note);
      if (group.some((x) => /\.(glb|vrm)$/i.test(x) && !RC.LATAR_RE.test(x))) step.instructions += '\nADA MODEL BARU. Ini mengalahkan "jangan mengubah hal lain": pasang ke public/model/ sesuai slotnya, jalankan `python3 scripts/scan_model.py <proyek>`, `facing.py`, `theme.py` (folder skill shirovideo), baca plan/scan/*.md, lalu sesuaikan framing setengah badan dan ekspresi yang tidak cocok dengan rangka model itu. Baris CHECK / PERINGATAN: perbaiki dengan --set atau katakan terus terang, jangan menebak. File .glb / .vrm terlampir bisa versi rangka saja (tanpa geometri): itu normal. Tulis aset_peta.json.';
      if (step.assetPaths.some((p) => p.indexOf('/kirim/') >= 0)) step.instructions += '\nModel besar dilampirkan sebagai versi ringan (tekstur dikecilkan) atau *.info.txt (hanya daftar nama). Aplikasi menimpanya dengan file asli saat ekstrak; jangan masukkan ke zip.';
      step.instructions += '\nZip hasil harus di bawah 25 MB: kalau aset terlalu besar untuk dimasukkan, jangan dimasukkan ke zip; cukup dipakai untuk sinkronisasi dan dicatat di KEBUTUHAN_ASET.';
      job.plan.steps.push(step);
    });
    job.status = 'queued'; job.error = ''; job.waitUntil = 0; job.stageFails = {};
    await saveJob(job);
    await writeProgress(job);
    await logEv(name, 'assets', { n, tag: job.plan.steps[idx].id, files: files.length });
    toast(`${files.length} aset dikirim. Memulai...`, 4000);
    await refreshJobs();
    await runJob(name);
    return true;
  }

  // ---------- Proyek: buat, hapus, ekspor ----------
  // type: 'default' | 's' | 'shiro' | 'doc' | '' (kosong = proyek umum gaya lama). Doc menyimpan pilihan template di job.form dan menyusun brief.md darinya.
  async function createProject(name, brief, pool, type) {
    { const L = RC.limitsFor(type);
      if (L) {
        if (pool.length > L.maxPool) throw new Error(`Claudex maksimal ${L.maxPool} akun per proyek. Pakai Claudex S untuk lebih banyak.`);
        if (jobs.filter((j) => j.type === 'default').length >= L.maxProjects) throw new Error(`Claudex maksimal ${L.maxProjects} proyek. Hapus proyek lama atau pakai Claudex S.`);
      } }
    const dirs = await fs.dirs('');
    if (dirs.includes(name)) throw new Error('Nama proyek sudah dipakai');
    const t = RC.typeInfo(type) ? type : '';
    const form = t === 'doc' ? RC.normDocForm({}) : null;
    if (form) brief = RC.buildDocBrief(form);
    if (brief) await fs.write(jp(name, 'In/brief.md'), brief);
    const job = { v: 1, name, createdAt: Date.now(), status: 'queued', pool, plan: null, steps: {}, tries: {}, raw: [], seq: 0, waitUntil: 0, error: '' };
    if (t) job.type = t;
    if (form) job.form = form;
    await saveJob(job);
    await logEv(name, 'created', { pool: pool.length });
    return job;
  }

  // Setelah hasil akhir berhasil diunduh: hapus zip tahap lain dari aplikasi (hasil akhir tetap disimpan). Hanya untuk proyek yang sudah selesai.
  async function cleanStages(name) {
    const j = await loadJob(name);
    if (!j || j.status !== 'done' || !j.plan || !j.plan.steps.length) return 0;
    const last = j.plan.steps[j.plan.steps.length - 1].zip;
    const stageZips = new Set(j.plan.steps.map((s) => s.zip).filter((z) => z && z !== last));
    let n = 0;
    for (const f of await fs.list(jp(name, 'Out'))) {
      if (!stageZips.has(f.path)) continue;
      try { await fs.del(jp(name, 'Out/' + f.path)); n++; } catch (_) {}
    }
    if (n) await logEv(name, 'stages-cleaned', { n });
    return n;
  }

  // Hanya hasil akhir (zip tahap terakhir) yang boleh diunduh ke perangkat; zip tahap lain tetap di dalam aplikasi.
  async function exportProject(name) {
    const j = await loadJob(name);
    const last = j && j.status === 'done' && j.plan && j.plan.steps.length ? j.plan.steps[j.plan.steps.length - 1].zip : '';
    if (!last) { toast('Hasil akhir belum ada. Tombol unduh aktif setelah proyek selesai.'); return; }
    try {
      const res = await g().projExport({ path: jp(name, 'Out/' + last), name: `${name}__${last.replace(/\//g, '__')}`, folder: name });
      let ne = 0;
      for (const nm of (j.extras || [])) {
        try { await g().projExport({ path: jp(name, 'Out/extra/' + nm), name: `${name}__${nm}`, folder: name }); ne++; } catch (_) { /* file ini hilang: lanjut */ }
      }
      let n = 0;
      try { n = await cleanStages(name); } catch (_) {}
      if (ne) toast(`${ne} file hasil terpisah ikut tersimpan (naskah, narasi Fish Audio, kebutuhan aset).`, 6000);
      toast('Hasil akhir tersimpan di ' + ((res && res.where) || 'folder Download') + (n ? `. ${n} zip tahap dihapus dari aplikasi.` : ''), 7000);
    } catch (e) { toast('Gagal menyimpan hasil akhir: ' + ((e && e.message) || e), 8000); }
  }

  // Saat proyek baru dibuat: tawarkan menghapus file hasil proyek lama (hanya proyek yang sudah selesai atau berhenti, tidak yang sedang jalan).
  // Pilihan: hapus zip per tahap saja (hasil akhir disimpan), hapus semua file hasil, atau simpan semua. Resolve setelah pengguna memilih.
  async function oldOutputs(exceptName) {
    const out = [];
    let dirs = [];
    try { dirs = await fs.dirs(''); } catch (_) { return out; }
    for (const d of dirs) {
      if (d === exceptName || d.startsWith('_') || (running && running.name === d)) continue;
      let files = [];
      try { files = (await fs.list(jp(d, 'Out'))).filter((f) => /\.zip$/i.test(f.path)); } catch (_) { continue; }
      if (!files.length) continue;
      const j = await loadJob(d);
      if (j && (j.status === 'running' || j.status === 'queued' || j.status === 'waiting_limit' || j.status === 'waiting_cond' || j.status === 'waiting_assets' || j.status === 'waiting_review')) continue;   // masih akan dilanjutkan: jangan diusik
      const last = j && j.plan && j.plan.steps.length ? j.plan.steps[j.plan.steps.length - 1].zip : '';
      out.push({ name: d, files, final: files.find((f) => f.path === last) || null, size: files.reduce((a, f) => a + (f.size || 0), 0) });
    }
    return out;
  }
  const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
  function askCleanOld(list) {
    return new Promise((resolve) => {
      const nFiles = list.reduce((a, p) => a + p.files.length, 0);
      const total = list.reduce((a, p) => a + p.size, 0);
      const inter = list.reduce((a, p) => a + p.files.filter((f) => !p.final || f.path !== p.final.path).reduce((x, f) => x + (f.size || 0), 0), 0);
      let m;
      const done = (v) => { m.remove(); resolve(v); };
      const doDel = async (keepFinal) => {
        for (const p of list) for (const f of p.files) {
          if (keepFinal && p.final && f.path === p.final.path) continue;
          try { await fs.del(jp(p.name, 'Out/' + f.path)); } catch (_) {}
        }
        toast(keepFinal ? 'Zip per tahap proyek lama dihapus, hasil akhir disimpan.' : 'File hasil proyek lama dihapus.', 5000);
        done(true);
      };
      m = modal(
        el('b', { text: 'Hapus file hasil proyek lama?' }),
        el('div', { class: 'hint2', text: `${list.length} proyek lama punya ${nFiles} file zip (${mb(total)}): ${list.map((p) => p.name).join(', ')}.` }),
        el('div', { class: 'rbtns' },
          el('button', { type: 'button', class: 'btn sm rb', text: `Hapus zip per tahap (${mb(inter)})`, onclick: () => doDel(true) }),
          el('button', { type: 'button', class: 'btn-g rb', text: `Hapus semua (${mb(total)})`, onclick: () => doDel(false) }),
          el('button', { type: 'button', class: 'btn-g rb', text: 'Simpan semua', onclick: () => done(false) }),
        ),
      );
    });
  }

  async function deleteProject(name) {
    if (running && running.name === name) { toast('Batalkan dulu proyek yang sedang berjalan.'); return; }
    if (!confirm(`Hapus proyek "${name}" beserta semua filenya (In, Out, State)?`)) return;
    clearTimeout(wakers.get(name)); wakers.delete(name); waiting.delete(name);
    await fs.del(name);
    if (typeof scheduleAll === 'function') scheduleAll();
    await refreshJobs();
  }

  // ---------- Uji: ambil data percakapan sebuah chat ----------
  // Menjawab pertanyaan penting: apakah isi perintah/kode sandbox, rujukan file, dan teks yang sempat tertulis sebelum limit tersimpan di server?
  async function dumpChat(accountId, url, out) {
    if (!ready()) { out('Butuh APK versi terbaru.'); return; }
    if (running) { out('Ada proyek yang sedang berjalan. Tunggu atau batalkan dulu.'); return; }
    if (typeof checking !== 'undefined' && checking) { out('Tunggu pengecekan akun selesai dulu.'); return; }
    if (!/^https:\/\/claude\.ai\/chat\/[0-9a-f-]{36}/i.test(url)) { out('Alamat harus berbentuk https://claude.ai/chat/...'); return; }
    checking = true;
    out('Mengambil data percakapan di belakang layar...');
    let res;
    try { res = await g().bait({ accountId, url, mode: 'dump', timeoutMs: DUMP_TIMEOUT }); }
    catch (e) { res = { state: 'fail', text: 'why:error ' + ((e && e.message) || e) }; }
    finally { checking = false; }
    if (res.error) { out('Gagal: ' + (res.error === 'busy' ? 'sesi tersembunyi sedang dipakai.' : res.error)); return; }
    if (res.state !== 'dumped' || !res.data) { out('Gagal membaca chat: ' + ((typeof baitWhy === 'function' && baitWhy(res.text)) || res.state || 'tidak diketahui')); return; }
    let d = null;
    try { d = JSON.parse(res.data); } catch (_) {}
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = `_dump/dump-${stamp}.json`;
    await fs.write(file, res.data);
    let where = '';
    try { const r = await g().projExport({ path: file, name: `dump-${stamp}.json` }); where = r && r.where ? r.where : ''; } catch (_) {}
    const lines = [];
    if (!d) lines.push('Data tidak bisa dibaca sebagai JSON.');
    else if (d.err) lines.push('API percakapan gagal: ' + d.err);
    else {
      lines.push(`Ukuran data percakapan: ${Math.round((d.size || 0) / 1024)} KB${d.raw ? '' : ' (mentah tidak disimpan, terlalu besar)'}`);
      lines.push(`Perintah / kode sandbox yang terbaca (tool_use): ${(d.tools || []).length}`);
      const names = [...new Set((d.tools || []).map((t) => t.name))].slice(0, 6);
      if (names.length) lines.push('Nama tool: ' + names.join(', '));
      lines.push(`Rujukan file yang terbaca: ${(d.files || []).length}`);
      if (d.parseErr) lines.push('Catatan: ' + d.parseErr);
    }
    lines.push(`Teks balasan terakhir di halaman: ${(res.text || '').length} karakter.`);
    lines.push(where ? 'Disalin ke ' + where : 'Disimpan di folder aplikasi: Projects/' + file);
    out(lines.join('\n'));
  }

  // ---------- Tampilan ----------
  let drawer = null;
  let backdrop = null;
  let listEl = null;
  let jobs = [];

  async function refreshJobs() {
    if (!ready()) { jobs = []; renderList(); return; }
    const names = (await fs.dirs('')).filter((n) => !n.startsWith('_'));
    const out = [];
    for (const n of names) { const j = await loadJob(n); if (j) out.push(j); }
    out.sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
    jobs = out;
    renderList();
  }

  function statusText(j) {
    let t = STATUS_LABEL[j.status] || j.status;
    if (running && running.name === j.name) t = STATUS_LABEL.running;
    if (j.status === 'waiting_limit' && j.waitUntil) t += ` · reset ${atShort(new Date(j.waitUntil).toISOString())}`;
    return t;
  }

  function renderList() {
    try { window.dispatchEvent(new Event('relaychange')); } catch (_) {}
    if (!listEl) return;
    if (!ready()) {
      listEl.replaceChildren(el('p', { class: 'hint2 rempty', text: 'Fitur ini hanya jalan di APK terbaru. Pasang APK hasil build terbaru dulu.' }));
      return;
    }
    if (!jobs.length) {
      listEl.replaceChildren(el('p', { class: 'hint2 rempty', text: 'Belum ada proyek. Ketuk "+ Proyek baru".' }));
      return;
    }
    listEl.replaceChildren(...jobs.map(card));
  }

  function card(j) {
    const isRun = !!(running && running.name === j.name);
    const total = j.plan ? j.plan.steps.length : 0;
    const done = j.plan ? j.plan.steps.filter((s) => (j.steps[s.id] || {}).status === 'done').length : 0;
    const cur = j.plan ? j.plan.steps.find((s) => (j.steps[s.id] || {}).status !== 'done') : null;
    const info = [];
    if (j.plan) info.push(`Tahap ${done}/${total}${cur ? ` · berikutnya: ${cur.title}` : ''}`);
    else info.push('Rencana belum dibuat');
    { const m = RC.measure(j.stats); if (m.known) info.push(`Jatah terukur: ±${m.avg.toFixed(1)} tahap per akun (${m.n} akun limit)`); }
    info.push(...RC.timeLines(j, Date.now()));
    if (j.lastAccount) info.push(`Akun terakhir: ${shortName(j.lastAccount)}`);
    if (j.error && j.status !== 'done') info.push(j.error);
    const bar = el('div', { class: 'rbar' }, el('i', { style: `width:${total ? Math.round((done / total) * 100) : 0}%` }));
    const btns = [];
    if (isRun) btns.push(el('button', { type: 'button', class: 'btn-g rb', text: '■ Batal', onclick: () => cancelRun() }));
    else if (j.status !== 'done') btns.push(el('button', { type: 'button', class: 'btn sm rb', text: j.plan || j.status !== 'queued' ? '▶ Lanjut' : '▶ Mulai', onclick: () => runJob(j.name) }));
    if (!isRun && j.plan && j.type !== 'shiro' && j.status === 'failed') btns.push(el('button', { type: 'button', class: 'btn sm rb', text: '✂ Pecah tahap', onclick: () => splitStage(j.name) }));
    if (!isRun && j.status === 'waiting_manual') btns.push(el('button', { type: 'button', class: 'btn sm rb', text: '📥 Ambil hasil', onclick: () => collectManual(j.name) }));
    btns.push(
      el('button', { type: 'button', class: 'btn-g rb', text: '📄 Log', onclick: () => showLog(j.name) }),
      el('button', { type: 'button', class: 'btn-g rb', text: '📋 Salin', 'aria-label': 'Salin log', onclick: () => copyLogText(j.name) }),
      ...(j.status === 'done' ? [el('button', { type: 'button', class: 'btn sm rb', text: '⬇ Hasil akhir', onclick: () => exportProject(j.name) })] : []),
      el('button', { type: 'button', class: 'btn-g rb', text: '🗑', 'aria-label': 'Hapus proyek', onclick: () => deleteProject(j.name) }),
    );
    return el('div', { class: `ritem ${j.status === 'failed' ? 'bad' : ''}` },
      el('div', { class: 'rtop' }, el('b', { class: 'rname', text: j.name }), el('span', { class: 'rbadge', text: statusText(j) })),
      bar,
      ...info.map((t) => el('div', { class: 'hint2', text: t })),
      el('div', { class: 'rbtns' }, ...btns),
    );
  }

  function cancelRun() {
    if (!running) return;
    running.cancel = true;
    try { const G = g(); if (G && G.cancelCheck) G.cancelCheck(); } catch (_) {}
    toast('Membatalkan proyek...');
  }

  // Jendela kecil di tengah layar
  function modal(...kids) {
    const box = el('div', { class: 'rbox', role: 'dialog' }, ...kids);
    const m = el('div', { class: 'rmodal', onclick: (e) => { if (e.target === m) m.remove(); } }, box);
    document.body.append(m);
    return m;
  }

  // Teks log lengkap satu proyek (dipakai tampilan Log dan tombol Salin log, semua jenis estafet)
  async function buildLogText(name) {
    const t = (await fs.read(jp(name, 'State/log.jsonl'))) || '';
    const job = await loadJob(name);
    const tl = RC.timeLines(job, Date.now());
    const rows = t.split('\n').filter(Boolean).slice(-400).reverse().map((l) => {
      try {
        const o = JSON.parse(l);
        const { t: at, ev, ...rest } = o;
        for (const k of ['ms', 'total', 'work', 'wait']) if (typeof rest[k] === 'number') { rest[k] = RC.fmtDur(rest[k]); }
        const d = new Date(at);
        const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        return `${hm} ${ev} ${Object.keys(rest).length ? JSON.stringify(rest) : ''}`;
      } catch (_) { return l; }
    });
    return (tl.length ? tl.join('\n') + '\n\n' : '') + (rows.join('\n') || 'Belum ada catatan.');
  }

  async function copyLogText(name) {
    try {
      const txt = await buildLogText(name);
      await copyText(txt);
      toast('Log disalin. Tinggal tempel.');
    } catch (_) { toast('Gagal menyalin log.'); }
  }

  // Bar unggah di jendela log: rata-rata detik per MB dari unggahan yang pernah berhasil, dan perkiraan untuk kiriman ini
  const secText = (n) => (n >= 60 ? `${Math.floor(n / 60)}m ${Math.round(n % 60)}d` : `${Math.round(n)}d`);
  async function paintUpload(name, box) {
    let raw = '';
    try { raw = (await fs.read(jp(name, 'State/log.jsonl'))) || ''; } catch (_) {}
    const rows = raw.split('\n').map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    const rate = RC.uploadRate(uploadSamples());
    const cur = RC.uploadNow(rows, Date.now());
    const est = rate && cur && cur.mb ? Math.max(1, Math.round(rate.perMb * cur.mb)) : 0;
    const parts = [rate ? `Rata-rata ${rate.perMb.toFixed(1)} detik/MB (${rate.n} unggahan)` : 'Rata-rata unggah: belum ada data'];
    if (cur && cur.mb) parts.push(`${cur.jalan ? 'Mengunggah' : 'Terakhir'} ${cur.mb.toFixed(1)} MB: ${secText(cur.detik)}${est ? ` / perkiraan ${secText(est)}` : ''}${cur.jalan && est && cur.detik > est ? ' (lebih lama dari biasanya)' : ''}`);
    const bar = el('progress', { class: 'rupbar' });
    bar.max = 1;
    bar.value = cur && cur.jalan && est ? Math.min(0.99, cur.detik / est) : cur && !cur.jalan ? 1 : 0;
    box.replaceChildren(el('div', { text: parts.join(' · ') }), bar);
  }

  // Tes upload singkat ke server speed test Cloudflare (speedtest.net tidak menyediakan API web gratis)
  const SPEED_URL = 'https://speed.cloudflare.com/__up';
  const SPEED_BYTES = 500 * 1024;
  async function testUpload(out) {
    out.textContent = 'Mengetes upload...';
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 60000);
    try {
      const t0 = Date.now();
      await fetch(SPEED_URL, { method: 'POST', mode: 'no-cors', cache: 'no-store', body: new Blob([new Uint8Array(SPEED_BYTES)]), signal: stop.signal });
      const kbs = SPEED_BYTES / 1024 / Math.max(0.001, (Date.now() - t0) / 1000);
      out.textContent = `Upload: ${Math.round(kbs)} KB/s (${(kbs * 8 / 1024).toFixed(2)} Mbps)`;
    } catch (_) {
      out.textContent = stop.signal.aborted ? 'Upload: lebih lambat dari 9 KB/s (waktu habis)' : 'Tes upload gagal (tidak ada koneksi?)';
    } finally { clearTimeout(timer); }
  }

  async function showLog(name) {
    const text = await buildLogText(name);
    const up = el('div', { class: 'rup' });
    await paintUpload(name, up);
    const speed = el('div', { class: 'hint2' });
    const m = modal(
      el('b', { text: `Log: ${name}` }),
      up,
      speed,
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: '⚡ Tes upload', onclick: () => testUpload(speed) }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Speedtest.net', onclick: () => openClaude('https://www.speedtest.net/id') }),
      ),
      el('pre', { class: 'rlog', text }),
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: '📋 Salin log', onclick: () => copyLogText(name) }),
        el('button', { type: 'button', class: 'btn sm rb', text: 'Tutup', onclick: () => m.remove() }),
      ),
    );
    // Segarkan bar selama jendela log terbuka
    const tick = setInterval(() => { if (!up.isConnected) clearInterval(tick); else paintUpload(name, up); }, 1000);
  }

  // Form proyek baru: hanya judul dan akun. Brief ditulis nanti di kolom chat halaman proyek (halaman estafet), bukan di sini.
  // Akun dipilih dengan mengetuk gelembungnya. Angka di gelembung = urutan prioritas = urutan ketukan.
  // onCreated(nama) dipanggil setelah proyek dibuat.
  // Jenis premium terkunci kalau kode premium belum aktif
  // Jenis premium terbuka kalau fiturnya dibeli (doc = Claudex Doc, shiro = fitur 'vid') atau VIP. Claudex S ikut terbuka sebagai bonus dari paket apa pun. Jenis baru di masa depan otomatis terbuka untuk VIP.
  const featOf = (t) => (t === 'shiro' ? 'vid' : t);
  // Claudex S = bonus: terbuka oleh paket apa pun (Doc, vid, chat, tambahan akun, VIP). Premium.active() = ada paket aktif.
  const premiumLocked = (t) => RC.needsPremium(t) && !(window.Premium && (t === 's' ? Premium.active && Premium.active() : Premium.has && Premium.has(featOf(t))));
  function newProjectForm(onCreated) {
    if (!accounts.length) { toast('Tambahkan akun dulu.'); return; }
    const nameIn = el('input', { placeholder: 'Judul proyek (huruf, angka, - atau _)', autocomplete: 'off', maxlength: '40' });
    // Jenis proyek: Claudex = estafet biasa tanpa skill (bawaan, gratis, ada batas), Claudex S = estafet sama tanpa batas + hemat token (premium), Doc = laporan akademik (skill laporan-akademik), vid = video (skill shirovideo). Deretan kartu digeser kiri-kanan. Wajib dipilih satu.
    let type = 'default';
    const typeEl = el('div', { class: 'rtypes' });
    const paintType = () => {
      const sl = typeEl.scrollLeft;   // jaga posisi geser waktu kartu digambar ulang
      typeEl.replaceChildren(...Object.values(RC.TYPES).map((T) => el('button', {
        type: 'button', class: `rtcard ${type === T.id ? 'on' : ''}${premiumLocked(T.id) ? ' locked' : ''}`, 'aria-pressed': type === T.id ? 'true' : 'false',
        onclick: () => { if (premiumLocked(T.id)) { toast(`${T.label} belum ada di paketmu. Beli paketnya atau VIP, lalu masukkan kode di Control > Premium.`, 5000); return; } type = T.id; paintType(); },
      }, el('span', { class: 'rttitle', text: T.label }), (T.tier !== 'premium' ? el('span', { class: 'rttier free', text: 'FREE' }) : premiumLocked(T.id) ? el('img', { class: 'pbadge', src: 'assets/premium-badge.webp', alt: 'Premium', title: 'Fitur Premium', draggable: 'false' }) : null), el('span', { class: 'rtbody' }, ...T.about.split('\n').map((l) => el('span', { class: /^[A-Z ]+$/.test(l) ? 'rth' : 'rtp', text: l }))))));
      typeEl.scrollLeft = sl;
    };
    paintType();
    // pool = id akun yang dicentang, urut sesuai ketukan. Awalnya semua akun yang tidak limit, urut daftar.
    let pool = accounts.filter((a) => a.status !== 'working').map((a) => a.id);
    const poolEl = el('div', { class: 'rpool' });
    const paint = () => {
      poolEl.replaceChildren(...accounts.map((a) => {
        const i = pool.indexOf(a.id);
        const on = i >= 0;
        return el('button', {
          type: 'button', class: `rchip ${on ? 'on' : ''}`, 'aria-pressed': on ? 'true' : 'false',
          onclick: () => { if (on) pool = pool.filter((x) => x !== a.id); else pool.push(a.id); paint(); },
        },
          el('span', { class: 'rnum', text: on ? String(i + 1) : '' }),
          el('span', { class: 'rnm', text: shortName(a.name) + (a.status === 'working' ? ' (limit)' : '') }),
        );
      }));
    };
    paint();
    const errEl = el('div', { class: 'hint2 rerr' });
    const m = modal(
      el('b', { text: 'Proyek baru' }), nameIn,
      el('div', { class: 'hint2', text: 'Jenis proyek (geser ke kanan atau kiri):' }), typeEl,
      el('div', { class: 'hint2', text: 'Ketuk akun yang dipakai. Angka = urutan prioritas. Akun limit atau belum login dilewati.' }), poolEl, errEl,
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Batal', onclick: () => m.remove() }),
        el('button', {
          type: 'button', class: 'btn sm rb', text: 'Buat',
          onclick: async () => {
            const name = RC.safeName(nameIn.value);
            if (!name) { errEl.textContent = 'Judul proyek kosong atau tidak valid.'; return; }
            if (!pool.length) { errEl.textContent = 'Pilih minimal satu akun.'; return; }
            if (premiumLocked(type)) { errEl.textContent = 'Jenis ini khusus Premium.'; return; }
            try { const old = await oldOutputs(name); if (old.length) await askCleanOld(old); } catch (_) {}
            try { await createProject(name, '', pool, type); } catch (e) { errEl.textContent = String((e && e.message) || e); return; }
            m.remove();
            await refreshJobs();
            toast(type === 'doc' ? `Proyek "${name}" dibuat. Isi template di halaman proyek.` : `Proyek "${name}" dibuat. Tulis brief di kolom chat.`, 5000);
            if (typeof onCreated === 'function') onCreated(name);
          },
        }),
      ),
    );
  }

  function dumpForm() {
    const urlIn = el('input', { placeholder: 'https://claude.ai/chat/...', autocomplete: 'off' });
    const sel = el('select', { class: 'tsel' }, ...accounts.map((a) => el('option', { value: a.id, text: shortName(a.name) })));
    const outEl = el('pre', { class: 'rlog', text: 'Pilih akun pemilik chat, tempel alamat chat yang terpotong limit, lalu Ambil.' });
    const m = modal(
      el('b', { text: 'Uji: ambil data percakapan' }),
      el('div', { class: 'hint2', text: 'Hasilnya disalin ke folder Download (dump-....json). Dari sini terlihat apakah kode sandbox, file, dan teks sebelum limit tersimpan di server.' }),
      sel, urlIn, outEl,
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Tutup', onclick: () => m.remove() }),
        el('button', { type: 'button', class: 'btn sm rb', text: 'Ambil', onclick: () => dumpChat(sel.value, urlIn.value.trim(), (t) => { outEl.textContent = t; }) }),
      ),
    );
  }

  // ---------- Uji sebelum dipakai penuh ----------
  // (a) Unggah: lampirkan file uji ke chat baru lewat sentuhan asli + onFilePrompt, TANPA mengirim apa pun.
  // (b) Unduh: buka chat yang punya kartu zip, klik ikon unduh, lihat apakah zip masuk (nama, ukuran, awalan PK).
  async function testTransfer(kind, accountId, url, out) {
    if (!ready()) { out('Butuh APK versi terbaru.'); return; }
    if (running || (typeof checking !== 'undefined' && checking)) { out('Ada proses lain yang berjalan. Tunggu dulu.'); return; }
    checking = true;
    let res;
    try {
      if (kind === 'up') {
        await fs.write('_test/uji-unggah.zip', 'PK-uji-unggah: ini bukan zip sungguhan, hanya file uji.');
        out('Membuka chat baru di belakang layar, menekan "+", memilih file uji...');
        res = await g().bait({ accountId, url: CLAUDE_URL, mode: 'uploadtest', uploads: ['_test/uji-unggah.zip'], timeoutMs: 120000 });
      } else {
        if (!CHAT_RE.test(url)) { out('Alamat harus berbentuk https://claude.ai/chat/... (chat yang punya kartu zip).'); return; }
        out('Membuka chat, mencari kartu zip, mengklik unduh...');
        res = await g().bait({ accountId, url, mode: 'collect', expect: '', timeoutMs: 120000 });
      }
    } catch (e) { res = { state: 'fail', text: 'why:error ' + ((e && e.message) || e) }; }
    finally { checking = false; }
    if (res.error) { out('Gagal: ' + (res.error === 'busy' ? 'sesi tersembunyi sedang dipakai.' : res.error)); return; }
    const lines = [];
    if (kind === 'up') {
      lines.push(res.state === 'uploaded' ? 'BERHASIL: file uji terlampir di chat baru (tidak ada yang dikirim).' : 'GAGAL: ' + String(res.text || res.state).slice(0, 400));
      lines.push('Tampilan sesi: ' + (res.view || '?') + (res.view === 'none' ? ' (tanpa tampilan tersembunyi, sentuhan asli tidak bisa dikirim: beri izin "Tampil di atas aplikasi lain")' : ''));
    } else {
      const dl = Array.isArray(res.downloads) ? res.downloads : [];
      if (res.state === 'collected' && dl.length) {
        for (const d of dl) lines.push(`BERHASIL: ${d.name} · ${Math.round(d.size / 1024)} KB · ${d.zip ? 'zip valid (PK)' : 'BUKAN zip'}`);
        const first = dl.find((d) => d.zip);
        if (first) { try { const r = await g().projExport({ path: first.path, name: 'uji-' + first.name }); lines.push('Disalin ke ' + (r.where || 'Download')); } catch (_) {} }
        for (const d of dl) await fs.del(d.path).catch(() => {});
      } else lines.push('GAGAL: ' + String(res.text || res.state).slice(0, 500));
    }
    if (res.cards) lines.push('Catatan selector: ' + String(res.cards).slice(0, 500));
    if (res.diag) lines.push('Diagnosa: ' + String(res.diag).slice(0, 300));
    out(lines.join('\n'));
  }

  function transferForm() {
    const sel = el('select', { class: 'tsel' }, ...accounts.map((a) => el('option', { value: a.id, text: shortName(a.name) })));
    const urlIn = el('input', { placeholder: 'Uji unduh: tempel https://claude.ai/chat/... (chat dengan kartu zip)', autocomplete: 'off' });
    const outEl = el('pre', { class: 'rlog', text: 'Uji (a) unggah dan (b) unduh. Keduanya memakai akun yang dipilih. Jalankan dulu sebelum proyek besar.' });
    const m = modal(
      el('b', { text: 'Uji file: unggah dan unduh' }), sel, urlIn, outEl,
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn sm rb', text: '(a) Uji unggah', onclick: () => testTransfer('up', sel.value, '', (t) => { outEl.textContent = t; }) }),
        el('button', { type: 'button', class: 'btn sm rb', text: '(b) Uji unduh', onclick: () => testTransfer('down', sel.value, urlIn.value.trim(), (t) => { outEl.textContent = t; }) }),
      ),
      el('button', { type: 'button', class: 'btn-g rb', text: 'Tutup', onclick: () => m.remove() }),
    );
  }

  function settingsForm() {
    if (typeof settings === 'undefined') return;
    const mx = el('input', { type: 'number', min: '1', max: '30', value: String(settings.maxStages || 10), class: 'tsel' });
    const mk = (label, key) => {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = !!settings[key];
      return { cb, row: el('label', { class: 'hint2' }, cb, ' ' + label) };
    };
    const w = mk('Jalankan tahap hanya saat tersambung Wi-Fi', 'relayWifi');
    const c = mk('Jalankan tahap hanya saat sedang mengisi daya', 'relayCharge');
    const nb = el('input', { type: 'checkbox' });
    nb.checked = settings.relayNative !== false;
    const nbRow = el('label', { class: 'hint2' }, nb, ' Lanjutkan tahap di latar belakang saat layar mati (tanpa menunggu layar menyala)');
    const mb = el('input', { type: 'number', min: '0', max: '100', value: String(settings.relayMeteredMb != null ? settings.relayMeteredMb : 5), class: 'tsel' });
    const m = modal(
      el('b', { text: 'Pengaturan estafet' }),
      el('div', { class: 'hint2', text: 'Maksimal tahap per proyek (bawaan 10, tahap dijalankan satu per satu):' }), mx, w.row, c.row, nbRow,
      el('div', { class: 'hint2', text: 'Batas ukuran zip yang boleh diunggah lewat data seluler saat berjalan di latar belakang, dalam MB (0 = tanpa batas, bawaan 5). Di Wi-Fi tidak dibatasi:' }), mb,
      el('div', { class: 'hint2', text: 'Saat menunggu reset limit tidak ada polling: hanya alarm sistem dan notifikasi persisten.' }),
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: 'Batal', onclick: () => m.remove() }),
        el('button', { type: 'button', class: 'btn sm rb', text: 'Simpan', onclick: () => {
          settings.maxStages = RC.clampSteps(mx.value);
          settings.relayWifi = w.cb.checked; settings.relayCharge = c.cb.checked;
          settings.relayNative = nb.checked; settings.relayMeteredMb = Math.max(0, Math.min(100, Number(mb.value) || 0));
          if (typeof saveSettings === 'function') saveSettings();
          m.remove(); toast('Pengaturan estafet disimpan.');
        } }),
      ),
    );
  }

  function openDrawer() { if (!drawer) return; refreshJobs(); backdrop.classList.add('show'); drawer.classList.add('open'); }
  function closeDrawer() { if (!drawer) return; backdrop.classList.remove('show'); drawer.classList.remove('open'); }

  function build() {
    backdrop = el('div', { class: 'rbackdrop', onclick: closeDrawer });
    listEl = el('div', { class: 'rlist' });
    drawer = el('aside', { class: 'rdrawer', 'aria-label': 'Proyek estafet' },
      el('div', { class: 'hhead' },
        el('span', { class: 'htitle', text: 'Proyek estafet' }),
        el('button', { type: 'button', class: 'hx', text: '✕', 'aria-label': 'Tutup', onclick: closeDrawer }),
      ),
      el('div', { class: 'rbtns' },
        el('button', { type: 'button', class: 'btn sm rb', text: '+ Proyek baru', onclick: () => newProjectForm() }),
        el('button', { type: 'button', class: 'btn-g rb', text: '🔬 Uji chat', onclick: dumpForm }),
      ),
      listEl,
    );
    document.body.append(backdrop, drawer);
    // Tombol pembuka: di bawah baris alat (Cek akun, Auto cek, 🎣, 🌙)
    const mount = () => {
      const anchor = document.querySelector('.autohint') || document.querySelector('.tools');
      if (!anchor || document.getElementById('relayBtn')) return !!anchor;
      anchor.after(el('button', { id: 'relayBtn', type: 'button', class: 'tbtn relaybtn', text: '📁 Proyek estafet', onclick: openDrawer }));
      return true;
    };
    // Tombol "Proyek estafet" di halaman utama tidak dipasang lagi: estafet dibuka dengan geser ke kiri (lihat chat.js). Slide ini tetap ada di kode.
    void mount;
    renderList();
  }

  async function init() {
    build();
    if (!ready()) return;
    try {
      if (P.LocalNotifications) P.LocalNotifications.addListener('localNotificationActionPerformed', (ev) => {
        const x = (ev.notification && ev.notification.extra) || {};
        if (x.kind === 'relay' && x.project) runJob(x.project);
      });
    } catch (_) {}
    // Alarm reset berbunyi saat aplikasi hidup
    try { if (g() && g().addListener) g().addListener('relayWake', (ev) => { if (ev && ev.project) runJob(ev.project); }); } catch (_) {}
    // Job yang terputus karena aplikasi dimatikan sistem: status tersimpan di disk, jadi lanjut dari tahap yang belum punya zip.
    // Job yang menunggu limit: pasang lagi pewaktu dan alarmnya.
    const names = (await fs.dirs('')).filter((n) => !n.startsWith('_'));
    let launch = '';
    try { launch = ((await g().takeLaunch()) || {}).project || ''; } catch (_) {}
    for (const n of names) {
      const j = await loadJob(n);
      if (!j) continue;
      if (j.status === 'running') { if (j.timer) { j.timer.mode = ''; j.timer.since = 0; } j.status = 'queued'; j.error = 'Terputus (aplikasi dimatikan sistem). Dilanjutkan dari tahap yang belum selesai.'; await saveJob(j); if (n === launch || j.autoResume) launch = launch || n; }
      else if (j.status === 'waiting_limit' || j.status === 'waiting_cond') armWake(j);
    }
    await refreshJobs();
    if (launch) setTimeout(() => runJob(launch), 1500);
    setTimeout(sweepDone, 8000);
    setInterval(sweepDone, SWEEP_MS);
  }

  window.Relay = {
    uploadSamples, runJob, createProject, refreshJobs, dumpChat, markLimit, splitStage, addRevision, addAssetStep, addGateAssets, approveIllus, reviseIllus, setLatar, collectManual, transferForm, settingsForm, testTransfer,
    // dipakai halaman estafet (chat.js)
    ready, fs, loadJob, saveJob, modal, newProjectForm, dumpForm, showLog, copyLogText, exportProject, cleanStages, deleteProject, cancelRun, armWake,
    isRunning: (n) => !!(running && (!n || running.name === n)),
    getJobs: () => jobs,
    statusText,
  };
  if (window.Auth && Auth.ready) Auth.ready.then(() => setTimeout(init, 300)); else setTimeout(init, 1500);
})();
