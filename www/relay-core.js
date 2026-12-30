// Logika murni estafet (tanpa tampilan dan tanpa akses perangkat), supaya bisa diuji di Node.
// Dipakai relay.js lewat window.RelayCore. Isi: pembaca file dari balasan Claude, pembaca rencana, penyusun prompt, pemilih akun.
(function (root) {
  'use strict';

  const MAX_STEPS = 10;           // tahap per proyek (bawaan; bisa diatur di pengaturan estafet)
  const HARD_MAX_STEPS = 30;
  const MAX_ATTACH = 4;           // lampiran zip per tahap (batas claude.ai 20 file; dibuat kecil supaya hemat)
  const SUMMARY_MAX = 1500;
  const IN_BUDGET = 30000;        // karakter: batas isi file Input yang disertakan di prompt
  const BRIEF_MAX = 12000;

  // ---------- Path ----------
  // Path relatif yang aman di dalam folder Out. Kembalikan '' kalau tidak aman.
  function safePath(p) {
    let s = String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    s = s.replace(/^`+|`+$/g, '').replace(/^\*+|\*+$/g, '');
    if (!s || s.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(s) || /[\0:*?"<>|]/.test(s) || s.length > 120) return '';
    if (/\/\//.test(s) || s.endsWith('/')) return '';
    return s;
  }

  // Nama proyek yang aman dipakai sebagai nama folder
  function safeName(n) {
    return String(n || '').trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  }

  // ---------- Blok kode dari balasan ----------
  // Balasan (markdown buatan content.js) berisi blok ```bahasa ... ```. Blok yang tidak tertutup = file setengah jadi (complete: false).
  // Sebuah blok dianggap file kalau tepat sebelumnya ada baris "FILE: path" (boleh diberi #, **, atau backtick).
  const FILE_LINE = /^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*`?FILE\s*:\s*`?([^\s`*]+)`?\s*(?:\*\*)?\s*$/i;
  function extractBlocks(md) {
    const lines = String(md || '').split('\n');
    const out = [];
    let pending = '';
    let blank = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const f = FILE_LINE.exec(line);
      if (f) { pending = safePath(f[1]); blank = 0; continue; }
      const open = /^(`{3,})([\w+.#-]*)\s*$/.exec(line);
      if (open) {
        const fence = open[1];
        const body = [];
        let complete = false;
        let j = i + 1;
        for (; j < lines.length; j++) {
          if (new RegExp('^`{' + fence.length + ',}\\s*$').test(lines[j])) { complete = true; break; }
          body.push(lines[j]);
        }
        out.push({ lang: (open[2] || '').toLowerCase(), path: pending, content: body.join('\n'), complete });
        pending = '';
        blank = 0;
        i = complete ? j : lines.length;
        continue;
      }
      if (!line.trim()) { if (++blank > 2) pending = ''; continue; }
      pending = '';   // tulisan lain di antara baris FILE dan blok kode: baris FILE itu batal
      blank = 0;
    }
    return out;
  }

  // File utuh (blok tertutup, ada path). Path yang sama muncul dua kali: yang terakhir dipakai.
  function extractFiles(md) {
    const map = new Map();
    for (const b of extractBlocks(md)) {
      if (!b.path || !b.complete) continue;
      map.set(b.path, { path: b.path, lang: b.lang, content: b.content });
    }
    return [...map.values()];
  }

  // Blok terakhir berbahasa "state" yang utuh: catatan keputusan untuk langkah berikutnya
  function extractState(md) {
    const bs = extractBlocks(md).filter((b) => b.lang === 'state' && b.complete);
    return bs.length ? bs[bs.length - 1].content.trim().slice(0, 1500) : '';
  }

  // ---------- Tahap ----------
  const stageName = (i) => 'stage_' + String(i + 1).padStart(2, '0') + '.zip';   // i = indeks 0
  const clampSteps = (n) => Math.max(1, Math.min(HARD_MAX_STEPS, Math.floor(Number(n)) || MAX_STEPS));

  // Balasan langkah 0 harus memuat satu blok ```json berisi {summary, steps:[{title, instructions}]}
  // Cadangan kalau blok kode tidak terbaca: cari objek JSON berisi "steps" langsung di teks
  function findJsonWithSteps(text) {
    const s = String(text || '');
    let tried = 0;
    for (let i = s.indexOf('{'); i >= 0 && tried < 60; i = s.indexOf('{', i + 1)) {
      tried++;
      let depth = 0, inStr = false, esc = false;
      for (let k = i; k < s.length; k++) {
        const c = s[k];
        if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) {
          try { const j = JSON.parse(s.slice(i, k + 1)); if (j && Array.isArray(j.steps)) return j; } catch (_) { /* bukan objek yang dicari */ }
          break;
        }
      }
    }
    return null;
  }

  // Tiap tahap otomatis menghasilkan SATU zip kumulatif: stage_NN.zip (isi proyek sampai tahap itu). Tahap N hanya melampirkan stage_(N-1).zip.
  function parsePlan(md, maxSteps) {
    const max = clampSteps(maxSteps || MAX_STEPS);
    const blocks = extractBlocks(md).filter((b) => b.complete);
    let raw = null;
    let err = 'tidak ada JSON rencana di balasan';
    for (const b of blocks) {
      if (b.lang && b.lang !== 'json' && b.lang !== 'plan') continue;
      try {
        const j = JSON.parse(b.content);
        if (j && Array.isArray(j.steps)) { raw = j; break; }
        err = 'json tidak punya daftar "steps"';
      } catch (e) { err = 'json tidak valid: ' + e.message; }
    }
    if (!raw) raw = findJsonWithSteps(md);
    if (!raw) return { ok: false, err };
    if (!raw.steps.length) return { ok: false, err: 'daftar tahap kosong' };
    if (raw.steps.length > max) return { ok: false, err: `terlalu banyak tahap (${raw.steps.length}, maksimal ${max})` };
    const steps = raw.steps.map((s, i) => {
      s = s || {};
      return {
        id: 's' + (i + 1),
        title: String(s.title || `Tahap ${i + 1}`).trim().slice(0, 80),
        instructions: String(s.instructions || s.title || '').trim().slice(0, 2500),
        zip: stageName(i),
      };
    });
    return { ok: true, plan: { summary: String(raw.summary || '').trim().slice(0, SUMMARY_MAX), steps } };
  }

  // Nomor dan nama zip mengikuti posisi. Hanya dipakai untuk tahap yang belum punya zip.
  const renumber = (steps) => steps.map((s, i) => Object.assign({}, s, { id: 's' + (i + 1), zip: stageName(i) }));

  // ---------- Jeda aset (Claudex vid, Windows) ----------
  // Tahap pertama hanya menulis naskah, narasi, dan daftar kebutuhan aset. Sesudahnya aplikasi berhenti menunggu form aset.
  function addGateStep(steps) {
    return renumber([{
      gate: true,
      title: 'Naskah, narasi, kebutuhan aset',
      instructions: 'HANYA siapkan bahan teks sesuai brief: buka ruang kerja (build_project.py init), lalu tulis plan/brief.md, plan/narasi_fishaudio.txt, plan/scenes.json, plan/naskah_<slug>.txt (validasi dengan skrip skill), dan plan/karakter.json (karakter selain narator yang tampil menurut naskah, termasuk binatang). ' +
        'BACA references/anti-kaku.md sebelum menulis narasi. Jumlah pembicara ikut brief; 2+ pembicara: tiap giliran di narasi diawali `@id:`. Buat juga versi situs Fish Audio (split_fish.py) dan tampilkan kedua file fishaudio_* (present_files). ' +
        'Buat KEBUTUHAN_ASET_<slug>.txt (make_asset_list.py, pakai --extra untuk model / animasi baru) DI DALAM folder proyek supaya ikut zip. ' +
        'JANGAN menulis kode topik, pose, kamera, atau scene 3D. Aplikasi akan berhenti setelah tahap ini supaya pemilik proyek membuat suara narasi dan menambahkan aset.',
    }].concat(steps));
  }
  // Disisipkan tepat setelah tahap jeda kalau pemilik proyek mengirim aset
  function installStep(files, missing, note, roles) {
    const list = files.map((f) => '- ' + f).join('\n');
    const miss = (missing || []).length ? '\nAset wajib yang belum dikirim (pakai placeholder, jangan dikarang): ' + missing.join(', ').slice(0, 300) + '.' : '';
    const nt = String(note || '').trim().slice(0, ASSET_NOTE_MAX);
    return {
      title: 'Pasang dan periksa aset',
      instructions: `Chat ini melampirkan zip tahap sebelumnya dan aset pemilik proyek:\n${list.slice(0, 700)}${miss}\n` +
        'File .glb / .vrm yang terlampir adalah versi RANGKA SAJA (tulang, morph, hierarki, tekstur kecil; tanpa geometri): pasang dan pindai seperti biasa, jangan dirender; aplikasi menimpanya dengan file asli saat ekstrak. File *.info.txt = model yang tidak diunggah, isinya daftar nama tulang / morph / animasi. ' +
        'Tahap ini HANYA memasang: taruh tiap file di public/ (model ke public/model/ sesuai peran: narrator1.glb, sidechar1.glb, objek1.glb, dst.), salin narration.mp3 dan narration.srt, sesuaikan timing dan subtitle dengan durasi mp3 dan isi srt. ' +
        'JANGAN memetakan tulang, mengubah rigMap.ts, atau memeriksa isi model di sini: tahap berikutnya, Scan model (scan_model.py), memindai SETIAP model secara umum dan menulis public/model/rig.json. Jangan membaca file biner utuh, jangan mencoba ulang berkali-kali. Satu chat pendek. ' +
        'WAJIB tulis aset_peta.json di akar proyek: {"nama file asli": "public/..."} untuk SETIAP aset (untuk *.info.txt pakai nama tanpa .info.txt). Model besar jangan dimasukkan ke zip.' +
        roleText(roles, files) +
        (nt ? `\nCatatan pemilik proyek: ${nt}` : ''),
    };
  }

  // ---------- Aset besar dibagi per tahap (Claudex vid): model dulu, tiap tahap satu kiriman kecil ----------
  const ASSET_BATCH_BYTES = 8 * 1024 * 1024;
  const MODEL_FILE_RE = /\.(glb|gltf|vrm|pmx|fbx)$/i;
  const MODEL_BIN_RE = /(^|\/)public\/model\/[^/]+\.(glb|gltf|vrm|pmx)$/i;
  const MODEL_SKIP_NOTE = 'MODEL DAN LAMPIRAN: file public/model/*.glb / .vrm / .pmx sengaja TIDAK ikut zip yang dilampirkan supaya unggahan kecil. Laporan HILANG dari `checkpoint.py resume` untuk file itu diabaikan; jangan kerjakan ulang dan jangan memintanya. Pakai nama tulang / morph / animasi dari plan/aset.md. Model itu sudah dipindai saat dipasang (public/model/rig.json dan plan/scan/): di tahap Scan model cukup periksa laporan itu, jangan tandai --skip hanya karena file modelnya tidak ada. Jangan masukkan file model ke zip tahap.';
  // Lebih dari MANY_GLB file .glb / .vrm (karakter, kota, latar, apa pun): kirim satu per satu, berapa pun ukurannya.
  const MANY_GLB = 2;
  const manyGlb = (names) => names.filter((n) => /\.(glb|vrm)(\.info\.txt)?$/i.test(String(n))).length > MANY_GLB;
  // Total lampiran per chat paling besar segini. Batas resmi claude.ai 500 MB per file, maksimal 20 file per chat
  // (tidak ada batas total yang tertulis); total dibatasi 500 MB supaya tiap file pasti di bawah batas per file.
  const UPLOAD_LIMIT_BYTES = 500 * 1000 * 1000;
  // Kelompokkan berurutan supaya total tiap kelompok <= room. File yang sendirian melebihi room jadi kelompok sendiri.
  function packBySize(items, room) {
    const out = [];
    let cur = [], used = 0;
    for (const it of items) {
      if (cur.length && used + it.size > room) { out.push(cur); cur = []; used = 0; }
      cur.push(it); used += it.size;
    }
    if (cur.length) out.push(cur);
    return out;
  }
  // items = [{ name, size }] -> [[item], [item], ...]. Satu model per tahap; narator lebih dulu, sisanya menurut nama.
  function assetBatches(items) {
    const rank = (x) => (/narr?at[oe]r/i.test(String(x.name)) ? 0 : 1);
    return items.slice().sort((a, b) => rank(a) - rank(b) || String(a.name).localeCompare(String(b.name))).map((it) => [it]);
  }
  // Tahap pasang untuk satu kiriman. names = isi kiriman ini, all = semua model, k mulai 0.
  function assetBatchStep(names, all, k, n) {
    if (LATAR_RE.test(names[0])) return {
      title: `Pasang model ${k + 1}/${n}`,
      assetBatch: true,
      instructions: `HANYA pasang dan pindai model latar kiriman ${k + 1} dari ${n}: ${names[0]}. Semua model pemilik proyek: ${all.join(', ')} (yang lain datang di kiriman lain; jangan diminta, jangan dikarang). ` +
        'Bila belum ada ruang kerja, buka dengan build_project.py init. Bila narration.mp3 / narration.srt terlampir, salin ke public/. Jangan jalankan scan_model.py untuk file latar. Sertakan hasilnya di zip tahap tanpa menimpa isi kiriman sebelumnya. Jangan masukkan file model ke zip. Satu chat pendek.' +
        latarText(names),
    };
    return {
      title: `Pasang model ${k + 1}/${n}`,
      assetBatch: true,
      instructions: `HANYA pasang dan periksa model kiriman ${k + 1} dari ${n}: ${names.join(', ')}. Semua model pemilik proyek: ${all.join(', ')} (yang lain datang di kiriman lain; jangan diminta, jangan dikarang). ` +
        'Bila belum ada ruang kerja, buka dengan build_project.py init. Bila narration.mp3 / narration.srt terlampir, salin ke public/. Lampiran lain (naskah, narasi txt, gambar) simpan di folder proyek supaya ikut zip tahap. Pasang model ke public/model/ sesuai perannya (jangan memetakan tulang dengan tangan). Lalu pindai HANYA model ini selagi filenya ada: `python3 scripts/scan_model.py <proyek> --file <nama file hasil pasang>` (di folder skill shirovideo; hasilnya digabung ke public/model/rig.json; lewati untuk .fbx / .pmx). Kalau model ini bukan karakter (kota, ruangan, properti), jangan dipaksa punya rig: cukup catat jenis dan perannya di plan/aset.md. Sertakan public/model/rig.json dan plan/scan/ di zip tahap. TAMBAHKAN catatan pasang ke plan/aset.md dan aset_peta.json {"nama file asli": "public/..."} tanpa menimpa isi kiriman sebelumnya. ' +
        'Jangan kerjakan tahap skill lain. Jangan masukkan file model ke zip. Satu chat pendek.',
    };
  }
  // Sisipkan tahap-tahap pasang: sesudah tahap jeda (kalau ada), kalau tidak di paling depan.
  function addAssetBatches(plan, steps) {
    const at = plan.steps.findIndex((s) => s.gate) + 1;
    return Object.assign({}, plan, { steps: renumber(plan.steps.slice(0, at).concat(steps, plan.steps.slice(at))) });
  }
  // Ganti satu tahap dengan beberapa tahap lebih kecil. Total tahap tidak boleh melebihi max. Tahap setelahnya dinomori ulang (zip lama belum ada, jadi aman).
  function applySplit(plan, stepIndex, md, maxSteps) {
    const max = clampSteps(maxSteps || MAX_STEPS);
    const r = parsePlan(md, HARD_MAX_STEPS);
    if (!r.ok) return r;
    const total = plan.steps.length - 1 + r.plan.steps.length;
    if (total > max) return { ok: false, err: `hasil pecahan membuat total ${total} tahap (maksimal ${max})` };
    const raw = plan.steps.slice(0, stepIndex).concat(r.plan.steps, plan.steps.slice(stepIndex + 1));
    // Tahap pengganti mewarisi lampiran aset; tanda jeda pindah ke pecahan terakhir
    const old = plan.steps[stepIndex] || {};
    const n = r.plan.steps.length;
    for (let k = 0; k < n; k++) {
      if (old.assetPaths) raw[stepIndex + k] = Object.assign({}, raw[stepIndex + k], { assetPaths: old.assetPaths.slice() });
      if (old.gate && k === n - 1) raw[stepIndex + k] = Object.assign({}, raw[stepIndex + k], { gate: true });
    }
    const steps = renumber(raw);
    return { ok: true, plan: Object.assign({}, plan, { steps }) };
  }

  // ---------- Pengukuran jatah akun ----------
  // stats = { runs: [{acc, done, limited}] }: berapa tahap selesai oleh satu akun berturut-turut sebelum limit.
  function measure(stats) {
    const runs = ((stats && stats.runs) || []).filter((r) => r.limited);
    if (!runs.length) return { known: false, avg: 0, n: 0 };
    const avg = runs.reduce((s, r) => s + r.done, 0) / runs.length;
    return { known: true, avg, n: runs.length };
  }
  function budgetHint(stats) {
    const m = measure(stats);
    if (!m.known) return '';
    if (m.avg < 1) return 'CATATAN JATAH: akun-akun sebelumnya kehabisan jatah sebelum satu tahap selesai. Kerjakan tahap ini SEHEMAT mungkin: kode ringkas, jangan jalankan banyak percobaan, jangan menjelaskan panjang.';
    return `CATATAN JATAH: rata-rata satu akun menyelesaikan sekitar ${m.avg.toFixed(1)} tahap sebelum limit. Tetap hemat: jangan menjalankan perintah yang tidak perlu.`;
  }
  // Tiga kesempatan: satu tahap baru dianggap gagal kalau 3 percobaan (akun mana pun) sudah terkirim tetapi tidak ada yang menghasilkan zip.
  // Sebelumnya berhenti setelah 2 akun berbeda gagal; itu terlalu cepat untuk gangguan sesaat.
  const STAGE_TRIES = 3;
  function shouldStopStage(failAccounts, max) {
    return (failAccounts || []).length >= (max || STAGE_TRIES);
  }
  // Tambahan prompt untuk percobaan ke-(n+1) sebuah tahap: percobaan sebelumnya tidak menghasilkan zip, jadi carikan solusinya dulu.
  function retryHint(n, max, why) {
    if (!(n > 0)) return '';
    return [
      `PERCOBAAN KE-${n + 1} DARI ${max || STAGE_TRIES} untuk tahap ini. Percobaan sebelumnya tidak menghasilkan zip yang terunduh${why ? ' (' + String(why).replace(/\s+/g, ' ').slice(0, 120) + ')' : ''}.`,
      'Cari penyebabnya dulu, lalu pakai cara yang lebih sederhana: baca pesan error skrip dan perbaiki, kerjakan bagian yang pasti saja dan tandai sisanya `[...]`, pastikan zip dibuat di /mnt/user-data/outputs/ dengan nama persis dan ditampilkan lewat present_files. Jangan menjelaskan panjang, langsung kerjakan.',
    ].join('\n');
  }
  // Brief Doc bermode format (Sesuaikan dengan format lampiran)
  // Brief memuat `tambahan:` yang terisi (semua mode Doc): prioritas utama
  const hasTambahan = (b) => /^tambahan:\s*\S/mi.test(String(b || ''));
  const isFormatBrief = (b) => /^mode:\s*format\s*$/mi.test(String(b || ''));

  // ---------- Prompt ----------
  const MODEL_RULES = [
    'ATURAN MODEL KARAKTER (.pmx / .vrm / FBX):',
    '- Model asli TIDAK diunggah ke chat dan kamu TIDAK membuat model karakter. Kode membaca model dari `public/model/` lewat `public/model/model.json` (mendukung `.vrm` dan `.pmx`).',
    '- Kalau file model tidak ada, kode memakai placeholder mannequin sederhana, sehingga `tsc` tetap lolos tanpa model asli.',
    '- Sediakan `src/rigMap.ts` (pemetaan nama bone) dan `src/expressionMap.ts` (pemetaan morph / ekspresi), plus composition `PoseDebug`.',
    '- Kalau kamu butuh nama bone/morph yang sebenarnya, minta saja pemilik proyek menempelkan daftar namanya sebagai teks kecil. Jangan minta file model.',
  ].join('\n');

  function stageRules(zip, prevZip) {
    return [
      'ATURAN TAHAP (wajib):',
      '- Kamu BOLEH memakai sandbox, tapi KERJA CEPAT: tulis file langsung, jangan `npm install`, jangan merender atau menjalankan proyek, jangan mengulang pengecekan. Cukup periksa sintaks ringan (misalnya `node --check` / `python -m py_compile`) bila perlu.',
      '- Jangan menulis penjelasan panjang. Tulis kode, buat zip, tampilkan zip, dan akhiri dengan blok `state`.',
      prevZip
        ? `- Lampiran chat ini: \`${prevZip}\` = isi proyek sampai tahap sebelumnya. Ekstrak dulu ke folder kerja, lanjutkan dari situ, jangan menulis ulang dari nol.`
        : '- Ini tahap pertama: mulai dari kosong (kecuali ada lampiran dari pemilik proyek).',
      `- Hasil akhir tahap ini = SATU file zip bernama persis \`${zip}\` di /mnt/user-data/outputs/, berisi SELURUH proyek sampai tahap ini (kumulatif), dengan struktur folder proyek di akar zip.`,
      '- Jangan masukkan ke zip: node_modules, out/, dist/, build/, .git/, video (.mp4 .mov .webm), model biner (.glb .fbx .pmx .vrm .obj), .wasm, .psd, dan file teks/kode di atas 2 MB. Gambar dan audio BOLEH ikut zip asal kecil (maksimal 1 MB per file dan total zip di bawah 22 MB); yang lebih besar jangan dimasukkan, cukup rujuk lewat path-nya (mis. `public/...`), pemilik proyek menyimpannya sendiri.',
      '- Tulis/perbarui `ASSETS.md` di akar zip: daftar aset yang dirujuk kode tetapi tidak ikut zip (path, jenis, fungsi). Zip harus di bawah 25 MB.',
      `- Setelah zip jadi, tampilkan sebagai file yang bisa diunduh (present_files) dan jangan menulis zip lain.`,
      '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): keputusan penting dan hal yang perlu diketahui tahap berikutnya.',
    ].join('\n');
  }

  function buildPlanPrompt(brief, inFiles, opts) {
    const o = opts || {};
    if (TYPES[o.type]) return typedPlanPrompt(brief, inFiles, o);
    const max = clampSteps(o.maxSteps || MAX_STEPS);
    const b = String(brief || '').trim().slice(0, BRIEF_MAX);
    const files = (inFiles || []).map((f) => `### ${f.path}\n${f.content}`).join('\n\n');
    return [
      'Kamu akan mengerjakan proyek di bawah ini, tetapi pekerjaannya dibagi menjadi TAHAP kecil yang dikerjakan di chat terpisah (kadang oleh akun berbeda yang tidak tahu apa-apa soal chat ini). Tiap tahap menghasilkan satu zip kumulatif.',
      'SEKARANG JANGAN MENGERJAKAN APA PUN. Hanya buat rencana.',
      '',
      'PROYEK:',
      b,
      files ? '\nLAMPIRAN:\n' + files : '',
      '',
      MODEL_RULES,
      '',
      'Balas dengan SATU blok kode berbahasa `json` berisi persis bentuk ini, tanpa tulisan lain di luar blok:',
      '```json',
      '{',
      '  "summary": "ringkasan proyek, tujuan, teknologi, struktur folder, dan aturan penting (maksimal 1200 karakter), cukup untuk dipahami orang yang belum melihat apa pun",',
      '  "steps": [',
      '    { "title": "judul pendek", "instructions": "apa yang harus dikerjakan di tahap ini, rinci dan mandiri" }',
      '  ]',
      '}',
      '```',
      'Syarat rencana:',
      `- Maksimal ${max} tahap. Tahap 1 = kerangka proyek + timing. Lalu satu scene 3D per tahap, satu scene 2D per tahap, dan seterusnya.`,
      '- Tiap tahap HARUS kecil: cukup dikerjakan dalam satu chat pendek (beberapa file, tanpa riset panjang). Lebih baik tahap kecil dan banyak daripada tahap besar.',
      '- Tiap tahap mengubah proyek yang sama dan menghasilkan satu zip kumulatif; jangan merencanakan nama file zip, aplikasi yang menentukan.',
      '- Jangan merencanakan render video atau pembuatan model karakter. Render dilakukan di luar chat.',
      o.hint ? '\n' + o.hint : '',
    ].filter((x) => x !== '').join('\n');
  }

  function buildSplitPrompt(plan, index, why, maxNew) {
    const s = plan.steps[index];
    return [
      'Sebuah tahap proyek terlalu besar: dua chat berturut-turut kehabisan jatah sebelum selesai. SEKARANG JANGAN MENGERJAKAN APA PUN. Pecah tahap ini menjadi beberapa tahap yang jauh lebih kecil.',
      '',
      'RINGKASAN PROYEK:', plan.summary,
      '',
      `TAHAP YANG DIPECAH: ${s.title}`, s.instructions,
      why ? '\nCatatan kegagalan: ' + why : '',
      '',
      `Balas dengan SATU blok kode \`json\` bentuk {"summary": "", "steps": [{"title": "", "instructions": ""}]} berisi 2 sampai ${maxNew} tahap pengganti saja (bukan seluruh proyek). Tidak ada tulisan lain.`,
    ].filter((x) => x !== '').join('\n');
  }

  // Prompt satu tahap: paket serah-terima (ringkasan, progres, aturan). Berkas lama dilampirkan sebagai zip, bukan ditempel.
  function buildStepPrompt(o) {
    if (TYPES[o.type]) return typedStepPrompt(o);
    const { plan, step, index, progress, brief, inFiles, prevZip, hint } = o;
    let inUsed = 0;
    const ins = [];
    for (const f of inFiles || []) {
      if (inUsed + f.content.length > IN_BUDGET) continue;
      inUsed += f.content.length;
      ins.push(`### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``);
    }
    return [
      `Kamu melanjutkan proyek yang dikerjakan bertahap. Ini tahap ${index + 1} dari ${plan.steps.length}. Kamu belum pernah melihat chat sebelumnya, semua yang perlu diketahui ada di bawah.`,
      '',
      'RINGKASAN PROYEK:',
      plan.summary || String(brief || '').slice(0, SUMMARY_MAX),
      '',
      'PROGRES SAAT INI:',
      progress,
      ins.length ? '\nCATATAN DARI PEMILIK PROYEK:\n' + ins.join('\n\n') : '',
      '',
      `TUGAS TAHAP INI: ${step.title}`,
      step.instructions,
      '',
      MODEL_RULES,
      '',
      stageRules(step.zip, prevZip),
      hint ? '\n' + hint : '',
    ].filter((x) => x !== '').join('\n');
  }

  // ---------- Progres ----------
  // progress.md dibuat ulang oleh aplikasi dari rencana dan hasil, bukan ditulis Claude, jadi selalu utuh walau Claude terputus.
  function buildProgress(name, plan, stepState) {
    const lines = [`# Progres: ${name}`, ''];
    if (!plan) { lines.push('Rencana belum dibuat.'); return lines.join('\n'); }
    for (const s of plan.steps) {
      const st = stepState[s.id] || {};
      const mark = st.status === 'done' ? '[x]' : '[ ]';
      lines.push(`- ${mark} ${s.id} ${s.title} — zip: ${s.zip}`);
    }
    const notes = plan.steps.filter((s) => (stepState[s.id] || {}).note);
    if (notes.length) {
      lines.push('', '## Catatan dari tahap selesai');
      for (const s of notes) lines.push(`- ${s.id}: ${stepState[s.id].note.replace(/\n+/g, ' / ')}`);
    }
    return lines.join('\n');
  }

  // ---------- Akun ----------
  // Pilih akun berikutnya dari pool (urutan = prioritas). Akun Limit yang jam resetnya sudah lewat dianggap bisa dipakai.
  // skip = Set id akun yang dilewati untuk putaran ini. Hasil: {account} | {wait: ms-epoch jam reset paling awal} | {none: true}
  function pickAccount(accounts, pool, now, skip) {
    let earliest = 0;
    for (const id of pool) {
      const a = accounts.find((x) => x.id === id);
      if (!a || (skip && skip.has(id))) continue;
      if (a.check && a.check.state === 'loggedout') continue;
      if (a.status === 'working') {
        const t = a.resetAt ? Date.parse(a.resetAt) : 0;
        if (t && t > now) { if (!earliest || t < earliest) earliest = t; continue; }
      }
      return { account: a };
    }
    return earliest ? { wait: earliest } : { none: true };
  }

  // ---------- Timer ----------
  // job.timer = { firstAt, lastAt, endAt, workMs, waitMs, mode: 'work'|'wait'|'', since }
  //   work = status running (kirim prompt, Claude bekerja). wait = menunggu reset limit / syarat Wi-Fi-charging.
  //   Status lain (queued, failed, cancelled) tidak dihitung ke work/wait. Total = dari mulai pertama sampai selesai (atau aktivitas terakhir).
  // Dipanggil tiap job disimpan (saveJob): menutup segmen lama, membuka segmen sesuai status baru.
  function timerTick(job, now) {
    const t = job.timer = job.timer || { firstAt: 0, lastAt: 0, endAt: 0, workMs: 0, waitMs: 0, mode: '', since: 0 };
    if (t.mode && t.since) {
      const d = Math.max(0, now - t.since);
      if (t.mode === 'work') t.workMs += d; else t.waitMs += d;
    }
    const s = job.status;
    const m = s === 'running' ? 'work' : (s === 'waiting_limit' || s === 'waiting_cond') ? 'wait' : '';
    if (m && !t.firstAt) t.firstAt = now;
    t.mode = m; t.since = m ? now : 0; t.lastAt = now;
    if (s === 'done') { if (!t.endAt) t.endAt = now; } else t.endAt = 0;
    return t;
  }
  // Angka untuk ditampilkan (termasuk segmen yang sedang jalan). null = belum pernah mulai.
  function timerView(job, now) {
    const t = job && job.timer;
    if (!t || !t.firstAt) return null;
    let work = t.workMs || 0, wait = t.waitMs || 0;
    if (t.mode && t.since) {
      const d = Math.max(0, now - t.since);
      if (t.mode === 'work') work += d; else wait += d;
    }
    const end = t.endAt || (t.mode ? now : t.lastAt) || now;
    return { work, wait, total: Math.max(0, end - t.firstAt), running: !!t.mode };
  }
  function fmtDur(ms) {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), d = s % 60;
    if (h) return `${h}j ${String(m).padStart(2, '0')}m`;
    if (m) return `${m}m ${String(d).padStart(2, '0')}d`;
    return `${d}d`;
  }
  // Baris teks untuk kartu / log. Satu baris waktu + (kalau ada) satu baris rata-rata per tahap.
  function timeLines(job, now) {
    const v = timerView(job, now);
    if (!v) return [];
    const out = [`⏱ Total ${fmtDur(v.total)} · kerja ${fmtDur(v.work)}${v.wait >= 1000 ? ' · tunggu limit ' + fmtDur(v.wait) : ''}`];
    const ms = Object.values((job && job.steps) || {}).filter((s) => s && s.status === 'done' && s.ms > 0).map((s) => s.ms);
    if (ms.length) out.push(`⏱ Rata-rata per tahap ${fmtDur(ms.reduce((a, b) => a + b, 0) / ms.length)} (${ms.length} tahap)`);
    return out;
  }

  // ---------- Mode shirovideo (skill terpasang di semua akun) ----------
  // Satu "sesi" = satu chat baru di satu akun. Skill yang mengerjakan semuanya (tahap, checkpoint, zip); aplikasi hanya:
  //   1) kirim brief + lampiran (sesi pertama) atau checkpoint terakhir (sesi lanjutan),
  //   2) unduh keluaran skill (CHECKPOINT_*.zip, LANJUT_DI_AKUN_LAIN_*.txt, <slug>.zip, KEBUTUHAN_ASET_*.txt),
  //   3) kalau akun kena limit, kirim checkpoint terakhir ke akun berikutnya.
  const SHIRO_MAX_ATTACH = 10;                 // lampiran sesi pertama (batas claude.ai 20 file)
  const SHIRO_MAX_SESSIONS = 40;               // pengaman: jumlah sesi per proyek
  const SHIRO_RESUME_MSG = 'Lanjutkan proyek dari checkpoint terlampir dengan skill shirovideo. Jangan ulang tahap yang sudah selesai dan jangan tanya ulang brief.';
  // Tampilan wajib (skill shirovideo v2.37), ikut di setiap prompt Claudex vid
  const SHIRO_LOOK = 'TAMPILAN VIDEO (wajib, skill shirovideo v2.37): model karakter DAN model latar pixelated (dirender 270x480, diperbesar 4x nearest-neighbour), karakter selalu setengah badan (tidak ada shot full-body), ilustrasi pixel art, subtitle dan judul piksel. Ikuti references/design-spec.md dan gaya-video.md.';
  const SHIRO_AUTO = [
    SHIRO_LOOK,
    'Pekerjaan ini dijalankan otomatis oleh aplikasi dan tidak ada pengguna yang menjawab pertanyaan.',
    'Jangan mengajukan pertanyaan: ambil asumsi paling masuk akal dan tulis satu baris. Jangan menjelaskan panjang.',
    'HEMAT TOKEN: aktifkan skill caveman (mode caveman) untuk semua teks balasan di chat: singkat, tanpa pembuka, tanpa penutup, tanpa rangkuman ulang. Aturan ini hanya untuk teks chat. Isi file, kode, naskah, narasi, dokumen, nama file, perintah, dan blok `state`/`json` tetap lengkap dan normal.',
    'ATURAN SIMPAN (wajib, limit bisa datang kapan saja): simpan checkpoint SETELAH SETIAP TAHAP selesai, bukan hanya di TITIK SIMPAN. Jangan mulai tahap berikutnya sebelum itu.',
    'Caranya: tandai tahap dengan checkpoint.py done (skill v2.4 otomatis pack; kalau tidak, jalankan checkpoint.py pack sendiri), lalu present_files untuk zip checkpoint dan LANJUT_DI_AKUN_LAIN txt. Satu tahap = satu checkpoint. Tahap yang terpotong limit boleh hilang, tahap yang sudah selesai tidak boleh.',
    'Kerjakan satu tahap kecil per giliran dan jangan menggabung beberapa tahap dalam satu langkah panjang.',
    'BATAS SESI (wajib): chat ini mengerjakan PALING BANYAK 2 tahap skill (hanya 1 bila tahapnya kode-boards atau kode-illus). Setelah checkpoint tahap terakhir itu ditampilkan (present_files), tulis satu baris `SESI SELESAI` lalu BERHENTI. Jangan lanjut ke tahap berikutnya: chat baru yang melanjutkan dari checkpoint. Pengecualian: tahap terakhir (cek + zip) boleh dituntaskan penuh.',
    'BACA SEDIKIT: baca SKILL.md hanya bagian Langkah yang dipakai tahap ini (grep/sed), bukan seluruhnya. JANGAN membaca references/examples/naskah_* dan prompt_* utuh; pakai grep atau head -c 3000 pada bagian yang perlu. Tahap `prompt` dan `naskah` setelah gerbang: tandai `checkpoint.py done <proyek> <id> --skip` (naskah sudah dibuat di tahap pertama, prompt tidak dipakai).',
    'EDIT, JANGAN TULIS ULANG: file template (boards, pixScenes, pixprops, talkSets, overlays) diubah dengan str_replace pada bagian topiknya saja, bukan ditulis ulang penuh. Jangan menjalankan percobaan atau pemeriksaan yang tidak diminta tahap ini.',
    'HASIL AKHIR: pada tahap terakhir, present_files SATU PER SATU (jangan digabung ke satu zip): zip proyek, KEBUTUHAN_ASET_<slug>.txt, fishaudio_gabung_<slug>.txt, fishaudio_terpisah_<slug>.zip.',
  ].join('\n');
  const SHIRO_SESSION_MS = 20 * 60 * 1000;   // batas satu chat Claudex vid; sisa pekerjaan diambil dari chat yang sama lalu dilanjutkan di chat baru

  // ---------- Persetujuan ilustrasi (skill shirovideo v2.36) ----------
  // Tahap yang memuat `kode-illus` tidak boleh lanjut sebelum pemilik melihat contoh video + gambar dan menyetujuinya.
  const ILLUS_RE = /^ILUSTRASI_[A-Za-z0-9._-]+\.(mp4|png|jpe?g|webp)$/i;
  const ILLUS_MIN_VIDEO = 1;
  const isIllusStep = (step) => !!(step && !step.revision && (step.skillIds || []).includes('kode-illus'));
  const illusVideos = (names) => (names || []).filter((n) => /\.mp4$/i.test(n)).length;
  // rev = { note, files:[nama gambar], n } bila pemilik meminta revisi
  function illusText(rev) {
    const base = 'CONTOH ILUSTRASI (wajib, mengalahkan larangan render): setelah `kode-illus`, jalankan `node <skill>/scripts/render_illus.mjs <proyek> --out /mnt/user-data/outputs`, lalu present_files SEMUA file ILUSTRASI_* (maksimal 3 video MP4, minimal 1, dan 1 gambar PNG, satu per satu, jangan di-zip) di chat ini juga, sebelum `SESI SELESAI`. Pemilik harus menyetujuinya sebelum tahap berikutnya.';
    if (!rev) return base;
    return base + '\nREVISI ILUSTRASI ke-' + rev.n + ': pemilik belum setuju dengan contoh sebelumnya. Kerjakan ulang ilustrasinya (src/pixScenes.ts, src/pixprops.ts) walaupun `kode-illus` sudah [x], render ulang, tampilkan lagi hasilnya, dan kemas ulang zip tahap.'
      + (rev.note ? '\nPermintaan pemilik: ' + rev.note : '')
      + (rev.files && rev.files.length ? '\nGambar revisi terlampir (buka dan ikuti): ' + rev.files.join(', ') : '')
      + (!rev.note && !(rev.files && rev.files.length) ? '\nTidak ada catatan: buat versi yang jelas berbeda dan lebih bagus.' : '');
  }

  // Jenis file keluaran skill menurut namanya: checkpoint | lanjut | aset | ilus | extra | final | ''
  function classifyOutput(name) {
    const n = String(name || '').split('/').pop();
    if (/^CHECKPOINT_.+\.zip$/i.test(n)) return 'checkpoint';
    if (/^LANJUT_DI_AKUN_LAIN_.+\.txt$/i.test(n)) return 'lanjut';
    if (/^KEBUTUHAN_ASET_.+\.txt$/i.test(n)) return 'aset';
    if (ILLUS_RE.test(n)) return 'ilus';
    if (/^(fishaudio_(gabung|terpisah)_.+\.(txt|zip)|naskah_.+\.txt)$/i.test(n)) return 'extra';
    if (/\.zip$/i.test(n)) return 'final';
    return '';
  }

  // Dari daftar unduhan satu sesi ([{path,name,size,zip}]): satu file terbaik per jenis. Zip harus berawalan PK, txt tidak boleh.
  function pickOutputs(downloads) {
    const out = { checkpoint: null, lanjut: null, aset: null, final: null, extras: [], illus: [] };
    for (const d of Array.isArray(downloads) ? downloads : []) {
      if (!d || !(d.size > 20)) continue;
      const k = classifyOutput(d.name);
      if (!k) continue;
      if (k === 'ilus') { if (!d.zip) out.illus.push(d); continue; }
      if (k === 'extra') { if (!!d.zip === /\.zip$/i.test(d.name)) out.extras.push(d); continue; }
      if ((k === 'checkpoint' || k === 'final') !== !!d.zip) continue;
      out[k] = d;   // yang muncul belakangan menang
    }
    return out;
  }

  // Baca LANJUT_DI_AKUN_LAIN_<slug>.txt buatan checkpoint.py (handoff_text). Semua bagian opsional.
  // Header tabel: "<judul>  |  jalur B  |  5/20 tahap  |  skill v2.3"
  function parseHandoff(txt) {
    const t = String(txt || '');
    const r = { ok: false, title: '', route: '', done: 0, total: 0, skillVersion: '', next: '', finished: false, rows: [], message: '' };
    const h = /^(.*?)\s+\|\s+jalur\s+([AB])\s+\|\s+(\d+)\/(\d+)\s+tahap\s+\|\s+skill v(\S+)\s*$/mi.exec(t);
    if (h) { r.ok = true; r.title = h[1].trim(); r.route = h[2].toUpperCase(); r.done = +h[3]; r.total = +h[4]; r.skillVersion = h[5]; }
    const nx = /^BERIKUTNYA:\s*(.+?)\s*$/mi.exec(t);
    if (nx) { r.next = nx[1]; r.finished = /semua tahap selesai/i.test(nx[1]); }
    r.rows = t.split('\n').filter((l) => /^\s+\[[x \-]\]\s/.test(l)).map((l) => l.trim());
    const lines = t.split('\n');
    const at = lines.findIndex((l) => /Kirim pesan ini apa adanya/i.test(l));
    if (at >= 0) {
      const msg = [];
      for (let i = at + 1; i < lines.length; i++) {
        const l = lines[i].trim();
        if (!l) { if (msg.length) break; continue; }
        if (/^CATATAN/i.test(l)) break;
        msg.push(l);
      }
      r.message = msg.join(' ');
    }
    return r;
  }

  const shiroHint = (stats) => {
    const m = measure(stats);
    if (!m.known) return '';
    return `CATATAN JATAH: rata-rata satu akun hanya menyelesaikan ±${m.avg.toFixed(1)} tahap checkpoint sebelum limit. Hemat jatah dan simpan checkpoint (pack + present_files) segera setelah tiap tahap kecil selesai.`;
  };

  // Daftar lampiran sesi pertama dalam kalimat. files = nama file di In/ yang ikut dilampirkan.
  function shiroStartPrompt(brief, files, stats) {
    const b = String(brief || '').trim().slice(0, BRIEF_MAX);
    const f = (files || []).slice(0, SHIRO_MAX_ATTACH);
    return [
      'Pakai skill shirovideo untuk membuat video berikut.',
      '',
      b || '(Tidak ada deskripsi tertulis: pakai lampiran sebagai bahan. Kalau lampiran juga tidak cukup untuk menentukan topik, pilih topik yang paling masuk akal dari lampiran.)',
      f.length ? '\nLampiran chat ini: ' + f.join(', ') + '. Periksa isinya sebagai bahan (zip checkpoint = lanjutkan, zip proyek lama = bahan, GLB = subjek, narration.mp3 / narration.srt = narasi final, txt = narasi atau naskah).' : '',
      '',
      SHIRO_AUTO,
      shiroHint(stats) ? '\n' + shiroHint(stats) : '',
    ].filter((x) => x !== '').join('\n');
  }

  // Sesi lanjutan: pesan dari LANJUT_DI_AKUN_LAIN txt (kalau terbaca) + aturan otomatis. Checkpoint dilampirkan oleh aplikasi.
  function shiroResumePrompt(handoff, ckptName, stats) {
    const h = handoff && handoff.message ? handoff.message : SHIRO_RESUME_MSG;
    return [
      'Pakai skill shirovideo.',
      h,
      ckptName ? `Zip checkpoint terlampir: ${ckptName}.` : '',
      '',
      SHIRO_AUTO,
      shiroHint(stats) ? '\n' + shiroHint(stats) : '',
    ].filter((x) => x !== '').join('\n');
  }

  // Teks progres untuk State/progress.md dan kolom chat
  function shiroProgressText(name, s) {
    const lines = [`# Progres: ${name}`, ''];
    if (!s || !s.total) { lines.push('Belum ada checkpoint dari skill.'); return lines.join('\n'); }
    lines.push(`${s.title || name} · ${s.done}/${s.total} tahap · skill v${s.skillVersion || '?'}`);
    for (const r of s.rows || []) lines.push(r);
    lines.push('BERIKUTNYA: ' + (s.finished ? 'semua tahap selesai' : (s.next || '?')));
    return lines.join('\n');
  }

  // ---------- Claudex vid: rencana tetap + checkpoint per tahap skill ----------
  // Tanpa chat rencana dan tanpa "pecah tahap": satu tahap aplikasi boleh memakan banyak chat,
  // tiap chat melanjutkan dari checkpoint terakhir. Zip stage_NN.zip hanya dibuat saat tahap tuntas.
  const SHIRO_IDLE_MAX = 4;   // chat berturut-turut tanpa satu pun tahap skill baru: berhenti
  // v1.35: kembali ke tahap kecil seperti Claudex Doc. Satu tahap aplikasi = satu chat pendek = satu zip stage_NN.zip kumulatif.
  // Tiap tahap menyebut persis id tahap skill (checkpoint.py) yang boleh dikerjakan. Checkpoint per tahap skill tetap dipakai
  // sebagai jaring pengaman kalau jatah habis di tengah tahap aplikasi (chat berikutnya melanjutkan dari checkpoint itu).
  const SHIRO_BUILD_TITLE = 'Bangun video sampai zip final';   // tahap besar lama (v1.33), dipecah otomatis oleh shiroSplitBuild
  // v1.36: tahap Scan model. Skill memindai SETIAP model kiriman pemilik (tulang, wajah, morph, tinggi) ke public/model/rig.json
  // supaya kode topik tidak bergantung pada satu model. Berjalan tepat setelah model terpasang, sebelum sinkron dan kode topik.
  const SHIRO_SCAN_TITLE = 'Scan model';
  const SHIRO_SCAN_TEXT = [
    'Kerjakan HANYA tahap skill ini menurut tabel checkpoint.py: `scan`.',
    'Model pemilik proyek sudah ada di public/model/ (file asli, versi ringan, atau *.info.txt). Jalankan `python3 scripts/scan_model.py <proyek>` (di folder skill shirovideo). Skrip ini memindai model APA PUN tanpa nama model yang tertanam, lalu menulis public/model/rig.json dan plan/scan/<file>.md.',
    'Baca plan/scan/*.md. Baris `CHECK` atau `PERINGATAN` = jangan menebak: perbaiki satu tulang dengan `scan_model.py <proyek> --set <file> core.<peran>=<NamaTulang>`, atau tulis terus terang di plan/aset.md bahwa rig tidak bisa dipetakan. Wajah (skill v2.26/v2.31): mode `bones` / `morph` dipakai langsung. Mode `none` pada file yang masih punya geometri: jalankan `python3 scripts/tambah_wajah.py <model.glb>`, pasang hasil `_wajah.glb` ke slot bernama sama, scan ulang, buka foto ekspresinya, dan sertakan foto itu di zip tahap; bila gagal, pakai mulut 2D (dipasang otomatis oleh scan_model.py, periksa plan/scan/<file>.mulut.png). Versi rangka dari aplikasi (asset.extras.claudexRig) tidak punya geometri: jangan jalankan tambah_wajah.py, catat di plan/aset.md dan blok `state` bahwa kedip dan mulut belum ditambahkan. Bone yang kosong diisi otomatis dari template proporsi yang diskalakan ke model itu (cadangan, dicatat di laporan). Jangan mengubah rigMap.ts, faceRig.ts, atau mesin lain.',
    'Salin ringkasan hasil scan (konvensi nama, keyakinan, mode wajah, rambut dan aksesori ada atau tidak, peringatan) ke plan/aset.md. Tanpa model berrangka: `checkpoint.py done <proyek> scan --skip`.',
    'Setelah `scan` [x] langsung buat zip tahap sesuai ATURAN TAHAP (sertakan public/model/rig.json dan plan/scan/), lalu BERHENTI.',
  ].join(' ');
  // Skill v2.20: tahap kode-director (public/director.json: lelucon visual + gerak), dicek check_motion.py
  const SHIRO_DIRECTOR_TITLE = 'Gerak dan lelucon (director)';
  const SHIRO_DIRECTOR_TEXT = [
    'Kerjakan HANYA tahap skill ini menurut tabel checkpoint.py: `kode-director`.',
    'Baca references/anti-kaku.md, lalu tulis public/director.json sesuai format di situ.',
    'check_motion.py butuh public/captions.json dan public/timing.json. Kalau narration.srt ASLI pemilik ada di public/, jalankan `node scripts/timing.mjs --force` dan JANGAN memakai `sync --preview` (menimpa srt asli). Kalau belum ada, jalankan `build_project.py sync --project <proyek> --preview`.',
    'Perbaiki director.json sampai `python3 scripts/check_motion.py <proyek>` OK, lalu `checkpoint.py done <proyek> kode-director`. Bila id itu tidak ada di tabel (checkpoint lama), tetap kerjakan tanpa `done`.',
    'Setelah selesai langsung buat zip tahap sesuai ATURAN TAHAP, lalu BERHENTI.',
  ].join(' ');
  const SHIRO_GROUPS = [
    { title: SHIRO_SCAN_TITLE, ids: ['scan'], scan: true },
    { title: 'Sinkron dan papan', ids: ['sync', 'kode-boards'], pre: true },
    { title: 'Ilustrasi', ids: ['kode-illus'] },
    { title: 'Overlay dan timing', ids: ['kode-overlays', 'kode-timing'] },
    { title: SHIRO_DIRECTOR_TITLE, ids: ['kode-director'], director: true },
    { title: 'Cek dan zip final', ids: ['cek', 'aset', 'zip'], last: true },
  ];
  const shiroBuildStep = () => ({
    title: SHIRO_BUILD_TITLE,
    instructions: 'Kerjakan SEMUA tahap skill yang masih [ ] di tabel checkpoint.py, berurutan, satu per satu, sampai zip final. Jangan membuat rencana baru dan jangan memecah tahap. Kalau jatah habis di tengah, chat berikutnya melanjutkan dari checkpoint.',
  });
  function shiroGroupSteps() {
    return SHIRO_GROUPS.map((g) => {
      const ids = g.ids.map((x) => '`' + x + '`').join(', ');
      if (g.scan) return { title: g.title, skillIds: g.ids.slice(), instructions: SHIRO_SCAN_TEXT };
      if (g.director) return { title: g.title, skillIds: g.ids.slice(), instructions: SHIRO_DIRECTOR_TEXT };
      return {
        title: g.title,
        skillIds: g.ids.slice(),
        instructions: [
          `Kerjakan HANYA tahap skill ini menurut tabel checkpoint.py, berurutan, satu per satu: ${ids}.`,
          'Id yang sudah [x] dilewati. Id yang tidak ada di tabel diabaikan. Jangan mengerjakan tahap skill lain: chat lain mengerjakan tahap berikutnya.',
          g.pre ? 'Sebelum menulis kode, jalankan `python3 scripts/facing.py <proyek>` dan `python3 scripts/theme.py <proyek>` (SKILL.md "Wajib setiap video"); baris `CHECK` jangan ditebak.' : '',
          g.pre ? 'Tahap `sync`: kalau narration.srt asli sudah ada di public/, jangan pakai `--preview` (menimpa srt asli).' : '',
          g.ids.some((x) => /^kode-/.test(x)) ? 'Sebelum menulis kode, baca references/anti-kaku.md (bust bergantian, dunia piksel bergerak, TalkShot / PixelWorld), references/gaya-video.md (termasuk "Cara memakai di kode"), references/background.md, dan bagian SKILL.md "Wajah berkedip dan berekspresi". Karakter yang bicara wajib ada di frame. Kalau public/env/latar.json ada, shot percakapan memakai <TalkShot set="latar" /> (references/latar.md).' : '',
          g.pre ? 'Lebih dulu, tahap `prompt` dan `naskah` yang masih [ ] ditandai `checkpoint.py done <proyek> <id> --skip` (tanpa menulis apa pun).' : '',
          g.last ? 'Ini tahap terakhir: jalankan `check_cues.py` dan `check_motion.py` (keduanya harus OK), pastikan KEBUTUHAN_ASET ada, lalu kemas zip final sesuai ATURAN TAHAP.' : 'Setelah semua id di atas [x] (atau tidak ada pekerjaan), langsung buat zip tahap sesuai ATURAN TAHAP, lalu BERHENTI.',
          'Baca hanya bagian SKILL.md yang dipakai. Ubah file template dengan str_replace pada bagian topik saja, jangan tulis ulang penuh. Jangan membaca references/examples/naskah_* atau prompt_* utuh.',
        ].filter(Boolean).join(' '),
      };
    });
  }
  function shiroPlan(gate) {
    const steps = shiroGroupSteps();
    return { summary: 'Video explainer dengan skill shirovideo. Progres dicatat skill di plan/progress.json.', steps: gate ? addGateStep(steps) : renumber(steps) };
  }
  // Rencana v1.33 (satu tahap besar di ujung) -> tahap kecil. Hanya kalau tahap besar itu terakhir dan belum selesai. null = tidak ada yang diubah.
  // Id tahap besar dipakai tahap kecil pertama, jadi checkpoint yang sudah ada tetap menempel. Lampiran kecil (mp3/srt) pindah ke tahap terakhir.
  function shiroSplitBuild(plan, state) {
    if (!plan || !Array.isArray(plan.steps)) return null;
    const i = plan.steps.findIndex((s) => s && s.title === SHIRO_BUILD_TITLE && !s.revision);
    if (i < 0 || i !== plan.steps.length - 1) return null;
    if (((state || {})[plan.steps[i].id] || {}).status === 'done') return null;
    const carry = plan.steps[i].assetPaths;
    const groups = shiroGroupSteps();
    if (Array.isArray(carry) && carry.length) groups[groups.length - 1].assetPaths = carry.slice();
    return Object.assign({}, plan, { steps: renumber(plan.steps.slice(0, i).concat(groups)) });
  }
  // Proyek v1.35 yang belum punya tahap Scan model: sisipkan tepat sebelum tahap sinkron, hanya bila sinkron belum selesai.
  // null = tidak ada yang diubah (sudah ada, atau terlalu jauh: skill menandai `scan` sebagai skip di proyek lama).
  function shiroAddScan(plan, state) {
    if (!plan || !Array.isArray(plan.steps)) return null;
    if (plan.steps.some((s) => s && (s.skillIds || []).includes('scan'))) return null;
    const i = plan.steps.findIndex((s) => s && (s.skillIds || []).includes('sync'));
    if (i < 0 || ((state || {})[plan.steps[i].id] || {}).status === 'done') return null;
    const g = SHIRO_GROUPS[0];
    const step = { title: g.title, skillIds: g.ids.slice(), instructions: SHIRO_SCAN_TEXT };
    return Object.assign({}, plan, { steps: renumber(plan.steps.slice(0, i).concat([step], plan.steps.slice(i))) });
  }
  // Proyek lama tanpa tahap director: sisipkan tepat sebelum tahap cek, hanya bila cek belum selesai. null = tidak ada yang diubah.
  function shiroAddDirector(plan, state) {
    if (!plan || !Array.isArray(plan.steps)) return null;
    if (plan.steps.some((s) => s && (s.skillIds || []).includes('kode-director'))) return null;
    const i = plan.steps.findIndex((s) => s && (s.skillIds || []).includes('cek'));
    if (i < 0 || ((state || {})[plan.steps[i].id] || {}).status === 'done') return null;
    const step = { title: SHIRO_DIRECTOR_TITLE, skillIds: ['kode-director'], instructions: SHIRO_DIRECTOR_TEXT };
    return Object.assign({}, plan, { steps: renumber(plan.steps.slice(0, i).concat([step], plan.steps.slice(i))) });
  }
  // Proyek lama (rencana banyak tahap / hasil pecahan): tahap yang sudah selesai dipertahankan, sisanya diringkas.
  function shiroUpgrade(plan, state) {
    let i = 0;
    while (i < plan.steps.length && (state[plan.steps[i].id] || {}).status === 'done') i++;
    const rest = plan.steps.slice(i);
    if (!rest.length || rest.some((s) => s.revision)) return null;
    const steps = plan.steps.slice(0, i);
    if (rest.some((s) => s.gate)) steps.push(addGateStep([])[0]);
    const a = rest.find((s) => s.assetPaths);
    if (a) steps.push(Object.assign(installStep(a.assetPaths.map((p) => p.split('/').pop())), { assetPaths: a.assetPaths.slice() }));
    steps.push(shiroBuildStep());
    return Object.assign({}, plan, { steps: renumber(steps) });
  }

  // ---------- Jenis proyek: Claudex (id 'default': gratis, tanpa skill, selalu ada batas), Claudex S (id 's': premium, estafet yang sama tanpa batas + mode hemat token), Claudex Doc (laporan akademik, skill laporan-akademik) dan Claudex vid (id 'shiro': video, skill shirovideo) ----------
  // Proyek lama tanpa job.type tetap memakai prompt umum di atas. Jenis baru memakai alur estafet yang sama (rencana -> tahap -> zip kumulatif),
  // hanya prompt, aturan tahap, dan jenis lampiran yang menyesuaikan skill.
  // Batas jenis Claudex (gratis). Claudex S (premium): tanpa batas ini + mode hemat token. maxAccounts = akun yang boleh dimasukkan ke aplikasi. Ubah angka di sini saja.
  const FREE_LIMITS = { maxSteps: 3, maxAttach: 3, maxFileBytes: 2 * 1024 * 1024, maxBrief: 3000, maxPool: 3, maxProjects: 3, maxAccounts: 3 };
  const limitsFor = (type) => (type === 'default' ? FREE_LIMITS : null);
  // Claudex dan Claudex S memakai alur, prompt, dan aturan yang sama (chat biasa tanpa skill). Bedanya hanya batas dan mode hemat token.
  const isBaseType = (t) => t === 'default' || t === 's';
  const BASE_ATTACH = /\.(zip|docx?|pdf|pptx?|xlsx?|odt|csv|json|xml|html?|css|jsx?|tsx?|py|java|kt|c|cpp|h|go|rs|php|rb|sql|sh|ya?ml|png|jpe?g|webp)$/i;

  const TYPES = {
    default: {
      id: 'default', tier: 'free', label: 'Claudex', sub: 'Estafet akun biasa, chat biasa tanpa skill (gratis, ada batas)', skill: '',
      about: [
        'Tulis permintaan di kolom chat, lampirkan file bila perlu. Hasil: zip berisi file hasil kerja.',
        'FUNGSI',
        'Estafet akun biasa tanpa skill apa pun. Pekerjaan dibagi tahap; kalau satu akun kena limit, pindah ke akun berikutnya sampai selesai. Cocok untuk mengubah file, menulis, atau kode umum.',
      ].join('\n'),
      hint: 'Tulis permintaan di kolom chat (mis. file apa yang diubah dan bagaimana). Lampirkan file lewat Input file.',
      attach: BASE_ATTACH, attachMax: 8,
    },
    s: {
      id: 's', tier: 'premium', label: 'Claudex S', sub: 'Estafet akun biasa tanpa batas, hemat token (premium)', skill: '',
      about: [
        'Tulis permintaan di kolom chat, lampirkan file bila perlu. Hasil: zip berisi file hasil kerja.',
        'FUNGSI',
        'Sama seperti Claudex, tetapi tanpa batas tahap, lampiran, ukuran file, panjang brief, akun per proyek, dan jumlah proyek. Balasan chat dibuat singkat supaya jatah akun lebih awet.',
      ].join('\n'),
      hint: 'Tulis permintaan di kolom chat (mis. file apa yang diubah dan bagaimana). Lampirkan file lewat Input file.',
      attach: BASE_ATTACH, attachMax: 8,
    },
    doc: {
      id: 'doc', tier: 'premium', label: 'Claudex Doc', sub: 'Laporan akademik .docx (skill laporan-akademik)', skill: 'laporan-akademik',
      about: [
        'Isi template (judul, referensi, bagian, font, margin) atau pilih Sesuaikan dengan format lampiran. Hasil: zip berisi file .docx.',
        'FUNGSI',
        'Membuat laporan praktikum, makalah, atau referat dalam file Word, lengkap dengan referensi dan daftar pustaka. Pilih satu: parafrase/ubah judul lampiran, laporan baru, makalah baru, atau sesuaikan dengan format lampiran (font, ukuran, margin, dan penjelasan tambahan, tanpa mengubah isi).',
      ].join('\n'),
      hint: 'Isi template di bawah, lampirkan file pendukung lewat Input file, lalu ketuk ▶.',
      attach: /\.(zip|docx?|pdf|pptx?|xlsx?|odt|png|jpe?g|webp)$/i, attachMax: 6,
    },
    shiro: {
      id: 'shiro', tier: 'premium', label: 'Claudex vid', sub: 'Video explainer sains 9:16 (skill shirovideo)', skill: 'shirovideo',
      about: [
        'Tulis topik video, lampirkan aset. Hasil: naskah, narasi, dan proyek Remotion (zip).',
        'FUNGSI',
        'Membuat video penjelasan singkat dengan resolusi 9:16 menggunakan model 3D, Subtitle, dan SFX. Diperlukan perangkat komputer untuk merender video.',
      ].join('\n'),
      hint: 'Tulis deskripsi video di kolom chat (topik "A vs B", sudut pandang, permintaan khusus). Lampirkan zip aset, mp3, srt, atau checkpoint lewat Input file.',
      attach: /\.(zip|docx?|mp3|srt|glb|vrm|png|jpe?g|webp)$/i, attachMax: 10,
    },
  };
  const typeInfo = (t) => TYPES[t] || null;
  // Jenis premium butuh kode premium (lihat premium.js). Proyek lama tanpa jenis dan jenis default (Claudex) gratis.
  const needsPremium = (t) => !!(TYPES[t] && TYPES[t].tier === 'premium');
  const attachRe = (t) => (TYPES[t] ? TYPES[t].attach : /\.(zip|docx)$/i);
  const attachLimit = (t) => (TYPES[t] ? TYPES[t].attachMax : MAX_ATTACH);
  const isAttach = (name, t) => attachRe(t).test(String(name || ''));

  // Aturan umum jenis baru: tanpa pengguna yang menjawab, tanpa kerja berat di sandbox
  const TYPED_AUTO = [
    'Pekerjaan ini dijalankan otomatis oleh aplikasi dan tidak ada pengguna yang menjawab pertanyaan.',
    'Jangan mengajukan pertanyaan: ambil asumsi paling masuk akal, tulis satu baris, lalu lanjut. Jangan menjelaskan panjang.',
    'HEMAT TOKEN: aktifkan skill caveman (mode caveman) untuk semua teks balasan di chat: singkat, tanpa pembuka, tanpa penutup, tanpa rangkuman ulang. Aturan ini hanya untuk teks chat. Isi file, kode, naskah, narasi, dokumen, nama file, perintah, dan blok `state`/`json` tetap lengkap dan normal.',
  ].join('\n');

  const SHIRO_RULES = [
    'ATURAN JENIS SHIRO (video explainer):',
    '- Semua pekerjaan memakai skill shirovideo (cari foldernya: `ls -d /mnt/skills/*/shirovideo`). Baca SKILL.md-nya dulu dan ikuti Aturan keras-nya.',
    '- Model: narator (narrator1) WAJIB di tiap proyek. Karakter lain (sidechar) dan benda 3D (objek) hanya bila naskah butuh. Label tiap model SELALU peran dulu baru nama ("Narator Anby", bukan "Anby (narator)"); tanpa nama cukup tulis perannya. Ikuti skema plan/karakter.json dan "bentuk" / "narator_bentuk" persis seperti ditulis di SKILL.md skill shirovideo (versi skema bisa berubah; SKILL.md yang berlaku, bukan aturan ini).',
    '- ' + SHIRO_LOOK,
    '- Nama model di daftar aset: ambil dari brief atau nama file lampiran. Dilarang mengarang nama orang (mis. Vera, Bimo). Narator tanpa nama = "Narator". Karakter pendukung tanpa nama = sebut perannya di naskah (mis. "Kasir burger"). Benda atau binatang = nama bendanya.',
    '- Gaya, gerak, dan jumlah pembicara mengikuti references/anti-kaku.md (mengalahkan design-spec.md); wajib dibaca sebelum menulis narasi atau kode, walau aturan hemat baca berlaku.',
    '- Sandbox tidak punya jaringan: jangan mengunduh aset, jangan `npm install`, jangan merender video, jangan menjalankan `tsc`. Video dirender pemilik proyek di laptopnya.',
    '- Mesin skill (mocap, rig, wajah, lip-sync, toon, PixelStage, subtitle, audio) tidak boleh diubah. Narasi video selalu bahasa Inggris.',
  ].join('\n');

  const DOC_RULES = [
    'ATURAN JENIS DOC (laporan akademik):',
    '- Semua pekerjaan memakai skill laporan-akademik (cari foldernya: `ls -d /mnt/skills/*/laporan-akademik`). Baca SKILL.md-nya dulu, lalu references/ yang relevan (struktur.md, referensi-apa.md, pola-praktikum.md).',
    '- Brief berbentuk `kunci: nilai`. `bagian:` memakai kode lb (latar belakang), tujuan, prinsip, tinjauan, metode (BAB III), pembahasan, kesimpulan, saran, pustaka. Yang tidak tertulis memakai default skill: ref 10, ukuran 16/14/14/12, margin 4/4/3/3 (kiri/atas/kanan/bawah, cm), font Times New Roman.',
    '- Brief `mode:` ada empat dan hanya satu yang berlaku: `format` (sesuaikan dengan format lampiran: hanya font, ukuran, margin, dan TAMBAHAN yang diterapkan ke file lampiran .docx, isi tidak diubah, tanpa daftar bagian; judul, referensi, dan identitas di brief tetap ada sebagai bahan, dipakai hanya bila TAMBAHAN atau lampiran memerlukannya; jalankan scripts/sesuaikan_format.py, baca references/format-lampiran.md; TAMBAHAN = prioritas utama), `lampiran` (parafrase / ubah judul lampiran, bagian lain tidak disentuh), `baru` (laporan baru dari nol, lampiran = template atau contoh), `makalah` (makalah baru: ikuti langkah Makalah di SKILL.md, references/makalah.md, assets/contoh-makalah.json; kode bagian makalah: kp, di, lb, rumusan, tujuan, pembahasan, rekomendasi, kesimpulan, pustaka; `subbab:` = rincian sub-BAB pembahasan dipisah " ; ", awalan "-" = sub-sub-BAB).',
    '- Hasil akhir laporan = file .docx. Bagian, jumlah dan ketentuan referensi, ukuran font, jenis font, dan margin mengikuti PILIHAN TEMPLATE di brief persis. Pilihan pengguna mengalahkan default skill.',
    '- TAMBAHAN: bila brief memuat `tambahan:` (atau catatan setelah baris kosong), itu PRIORITAS UTAMA di semua mode. Baca dan pecah jadi instruksi lebih dulu, kerjakan paling teliti, dan bila bertentangan dengan pilihan template (bagian, susunan, font, ukuran, margin) atau default skill, TAMBAHAN menang. Yang tidak bisa dikalahkan: referensi harus nyata dan sudah dilihat, data dan identitas tidak dikarang. Tambahan yang tidak bisa dipenuhi disebut di blok `state`.',
    '- REFERENSI: hanya yang benar-benar dilihat di chat ini (hasil pencarian web atau lampiran). DILARANG menulis penulis, judul, tahun, DOI, atau URL dari ingatan. Kurang dari jumlah diminta: sebutkan jumlah sebenarnya, jangan dikarang.',
    '- Sitasi APA 7 di akhir paragraf. Pembahasan, tujuan, hasil, kesimpulan, dan saran tanpa sitasi. Daftar pustaka selalu menyesuaikan referensi yang disitasi.',
    '- Hasil pengamatan hanya dari data pengguna (angka atau kondisi sampel di brief atau lampiran). Tanpa data, tulis `[Isi hasil pengamatan]`. Gambar dan keterangan gambar ditambahkan pengguna secara manual.',
    '- Identitas yang tidak diberikan ditulis `[Nama]`, `[NIM]`, dan seterusnya. Jangan dikarang.',
  ].join('\n');
  // Jenis default (Claudex) dan s (Claudex S): chat biasa, tanpa skill apa pun, tanpa aturan khusus bidang
  const DEFAULT_RULES = [
    'ATURAN JENIS CLAUDEX (chat biasa, tanpa skill):',
    '- JANGAN memakai skill apa pun. Kerjakan sebagai chat biasa dengan kemampuan bawaan: baca lampiran, tulis atau ubah file di sandbox.',
    '- Lampiran dari pemilik proyek = bahan atau file yang harus diubah. Baca isinya dulu, lalu ikuti permintaan di brief persis.',
    '- Mengubah file: kerjakan pada salinan, pertahankan format dan nama file aslinya, ubah hanya bagian yang diminta.',
    '- Jangan mengarang data, fakta, atau referensi. Kalau informasi kurang, ambil asumsi paling masuk akal dan tulis satu baris.',
    '- Jangan menginstal paket dari internet: pakai yang sudah tersedia di sandbox.',
  ].join('\n');
  const DEFAULT_AUTO = [
    'Pekerjaan ini dijalankan otomatis oleh aplikasi dan tidak ada pengguna yang menjawab pertanyaan.',
    'Jangan mengajukan pertanyaan: ambil asumsi paling masuk akal, tulis satu baris, lalu lanjut. Jangan memakai skill.',
  ].join('\n');
  // Mode hemat token: hanya untuk Claudex S (Claudex gratis tidak menyalakannya)
  const DEFAULT_SAVER = 'HEMAT TOKEN: balasan chat singkat, tanpa pembuka, tanpa penutup, tanpa rangkuman ulang, tanpa penjelasan panjang. Isi file tetap lengkap dan normal. Kerjakan langsung, jangan mengulang pemeriksaan yang tidak perlu.';
  const typedRules = (t) => (isBaseType(t) ? DEFAULT_RULES : t === 'shiro' ? SHIRO_RULES : DOC_RULES);
  const typedAuto = (t, saver) => (isBaseType(t) ? (saver ? DEFAULT_AUTO + '\n' + DEFAULT_SAVER : DEFAULT_AUTO) : TYPED_AUTO);

  function typedPlanPrompt(brief, inFiles, o) {
    const T = TYPES[o.type];
    const max = clampSteps(o.maxSteps || MAX_STEPS);
    const b = String(brief || '').trim().slice(0, BRIEF_MAX);
    const files = (inFiles || []).map((f) => `### ${f.path}\n${f.content}`).join('\n\n');
    const syarat = isBaseType(o.type) ? [
      `- Maksimal ${max} tahap. Sesuaikan dengan ukuran pekerjaan: permintaan kecil (mis. mengubah satu file) cukup 1 sampai 3 tahap, jangan dipecah berlebihan.`,
      '- Tiap tahap kecil: satu chat pendek. Pekerjaan besar dibagi per bagian atau per file, urut dari yang paling dasar.',
      '- Tahap pertama membaca lampiran dan permintaan, lalu mengerjakan bagian awal. Tahap terakhir memastikan semua hasil akhir lengkap di folder kerja dan menulis CATATAN.md berisi ringkasan perubahan.',
      '- Jangan memakai skill. Jangan merencanakan nama zip, aplikasi yang menentukan.',
    ] : o.type === 'shiro' ? [
      `- Maksimal ${max} tahap. Susun dari tahap skill (checkpoint.py): proyek, brief, scenes, narasi, validasi, naskah, prompt, scan, sync, kode-boards, kode-illus, kode-overlays, kode-timing, kode-director, cek, aset, zip.`,
      '- Kelompokkan tahap skill yang berdekatan supaya muat dalam batas, tetapi tiap tahap tetap kecil (cukup satu chat pendek). Di "instructions" tulis persis id tahap skill yang dicakup, mis. "id skill: scenes, narasi, validasi".',
      '- Tahap pertama membuka ruang kerja (build_project.py init) dan menyimpan brief + asumsi di plan/brief.md. Tahap terakhir mencakup cek, aset, dan zip.',
      '- Jangan merencanakan render, tsc, atau unduhan aset. Jangan merencanakan nama zip, aplikasi yang menentukan.',
    ] : (o.type === 'doc' && isFormatBrief(b)) ? [
      `- Maksimal ${max} tahap, tetapi pekerjaan ini kecil: rencanakan 1 tahap saja (2 tahap hanya bila TAMBAHAN di brief panjang dan rumit).`,
      '- Brief `mode: format` (Sesuaikan dengan format lampiran): hanya FORMAT file lampiran .docx yang diubah (font, ukuran, margin, dan permintaan TAMBAHAN). Isi tulisan tidak diubah. Tanpa daftar bagian. Judul, referensi (jumlah dan ketentuan), dan identitas di brief tetap ada sebagai bahan: dipakai hanya bila TAMBAHAN atau lampiran memerlukannya (mis. sampul masih [Nama]/[NIM], daftar pustaka diminta dirapikan atau ditambah), selain itu isi tidak diubah.',
      '- TAMBAHAN di brief = prioritas utama: dikerjakan lebih dulu dan paling teliti; bila bertentangan dengan font, ukuran, atau margin, TAMBAHAN menang. Field yang kosong (tanda `-` atau tidak ada) dibiarkan seperti di lampiran.',
      '- Urutan kerja: baca_brief.py (menulis format.json dan mencetak TAMBAHAN), pecah TAMBAHAN jadi instruksi, sesuaikan_format.py pada file lampiran, sisa TAMBAHAN dengan python-docx, lalu periksa (baca_format.py, teks sebelum dan sesudah harus sama).',
      '- Tahap terakhir menghasilkan <nama lampiran>-format.docx. Jangan merencanakan nama zip, aplikasi yang menentukan.',
    ] : [
      `- Maksimal ${max} tahap. Urutan yang disarankan: (1) baca lampiran, kumpulkan dan verifikasi referensi sesuai jumlah dan ketentuan di brief (simpan di referensi.md), jalankan baca_brief.py (menulis format.json otomatis) dan tulis kerangka isi.json; (2) BAB I; (3) BAB II; (4) BAB III; (5) BAB IV dan BAB V; (6) daftar pustaka, bangun laporan.docx, periksa. Gabungkan atau hapus tahap untuk bagian yang tidak dicentang di brief.`,
      '- Bila brief `mode: lampiran` (parafrase / ubah judul lampiran): rencanakan mode edit file lampiran di formatnya sendiri, bagian lain tidak disentuh.',
      '- Bila brief `mode: makalah`: susunan = sampul, kata pengantar, daftar isi, BAB I (1.1 latar belakang, 1.2 rumusan masalah, 1.3 tujuan), BAB II pembahasan (sub-BAB dari `subbab:`), BAB III penutup (3.1 rekomendasi, 3.2 kesimpulan), daftar pustaka; penomoran angka (1.1, 2.1.1). Tahap disesuaikan: (1) referensi + kerangka; (2) BAB I; (3) BAB II (boleh dibagi per sub-BAB); (4) BAB III + bagian awal; (5) bangun dan periksa.',
      ...(hasTambahan(b) ? ['- Brief memuat TAMBAHAN = prioritas utama: pecah jadi instruksi, tulis di instructions tahap yang mengerjakannya, dan bila bertentangan dengan pilihan template, TAMBAHAN menang.'] : []),
      '- Tiap tahap kecil: satu chat pendek. Pencarian referensi yang panjang boleh dibagi dua tahap.',
      '- Tahap terakhir menghasilkan laporan.docx dan memeriksanya. Jangan merencanakan nama zip, aplikasi yang menentukan.',
    ];
    return [
      `Kamu akan mengerjakan proyek ${T.label} (${T.sub}) di bawah ini, tetapi pekerjaannya dibagi menjadi TAHAP kecil yang dikerjakan di chat terpisah (kadang oleh akun berbeda yang tidak tahu apa-apa soal chat ini). Tiap tahap menghasilkan satu zip kumulatif.`,
      T.skill
        ? `SEKARANG JANGAN MENGERJAKAN APA PUN. Hanya buat rencana. Boleh membaca SKILL.md skill ${T.skill} untuk menyusun rencana, tetapi jangan membuat file proyek.`
        : 'SEKARANG JANGAN MENGERJAKAN APA PUN. Hanya buat rencana, jangan membuat file proyek.',
      '',
      'PROYEK:',
      b,
      files ? '\nLAMPIRAN:\n' + files : '',
      '',
      typedRules(o.type),
      '',
      typedAuto(o.type, o.saver),
      '',
      'Balas dengan SATU blok kode berbahasa `json` berisi persis bentuk ini, tanpa tulisan lain di luar blok:',
      '```json',
      '{',
      '  "summary": "ringkasan proyek, tujuan, aturan penting, dan asumsi (maksimal 1200 karakter), cukup untuk dipahami orang yang belum melihat apa pun",',
      '  "steps": [',
      '    { "title": "judul pendek", "instructions": "apa yang harus dikerjakan di tahap ini, rinci dan mandiri" }',
      '  ]',
      '}',
      '```',
      'Syarat rencana:',
      ...syarat,
      o.hint ? '\n' + o.hint : '',
      o.gate ? '- Tahap pertama (brief, naskah, narasi, kebutuhan aset) sudah dibuat aplikasi. JANGAN merencanakannya; rencana dimulai dari pekerjaan sesudah aset diterima.' : '',
    ].filter((x) => x !== '').join('\n');
  }

  // Aturan zip tahap jenis Doc. Tahap terakhir: zip hanya berisi file hasil akhir (rata di akar zip).
  // Tahap lain: zip kumulatif seperti biasa (dibutuhkan tahap berikutnya), tetapi tanpa salinan .docx per tahap.
  function docZipRules(zip, last, finalName) {
    if (last) {
      return [
        `- ZIP HASIL AKHIR (ini tahap terakhir): satu file zip bernama persis \`${zip}\` di /mnt/user-data/outputs/ yang HANYA berisi \`${finalName}\` di akar zip, tanpa folder dan tanpa file lain. JANGAN masukkan brief.md, peta.md, referensi.md, rencana_edit.md, catatan.md, log.md, format.json, isi.json, lampiran, atau tahap_N.docx. Contoh: \`cd /home/claude/laporan && zip /mnt/user-data/outputs/${zip} ${finalName}\`.`,
        '- Sebelum menutup: jalankan `unzip -l` pada zip itu dan pastikan daftarnya hanya satu file. Bila ada file lain, buat zip ulang.',
        '- Setelah zip jadi, tampilkan HANYA zip itu (present_files). Jangan menampilkan .docx terpisah dan jangan menulis zip lain. Zip harus di bawah 25 MB.',
      ];
    }
    return [
      `- Hasil akhir tahap ini = SATU file zip bernama persis \`${zip}\` di /mnt/user-data/outputs/, berisi SELURUH folder laporan (kumulatif) dengan folder itu di akar zip. Contoh: \`cd /home/claude && zip -r /mnt/user-data/outputs/${zip} laporan\`.`,
      '- Jangan menyimpan salinan .docx per tahap (tahap_N.docx dan sejenisnya). Draf .docx cukup SATU file bernama `laporan.docx` yang ditimpa tiap kali dibangun; file pemeriksaan sementara taruh di /tmp, bukan di folder laporan.',
      '- Setelah zip jadi, tampilkan HANYA zip itu (present_files). Jangan menampilkan .docx terpisah dan jangan menulis zip lain. Zip harus di bawah 25 MB.',
    ];
  }

  // ---------- Revisi: tahap tambahan di ujung rencana proyek yang sudah selesai ----------
  // Tahap revisi melampirkan zip hasil akhir sebelumnya, mengerjakan permintaan revisi, lalu menghasilkan zip hasil akhir yang baru (stage_NN.zip berikutnya).
  // Hanya jenis s (Claudex S), doc (Claudex Doc), dan shiro (Claudex vid). Claudex gratis dan proyek lama tanpa jenis tidak punya revisi.
  const REVISION_MAX = 1800;   // panjang maksimal teks revisi (instructions tahap dibatasi 2500 karakter)
  const canRevise = (t) => t === 's' || t === 'doc' || t === 'shiro';
  function revisionStep(type, index, text, n) {
    const t = String(text || '').trim().slice(0, REVISION_MAX);
    return {
      id: 's' + (index + 1),
      title: `Revisi ${n}`,
      instructions: `REVISI dari pemilik proyek (kerjakan semua poin, ini prioritas utama; yang tidak disebut jangan diubah):\n${t}`,
      zip: stageName(index),
      revision: true,
    };
  }
  function revisionStageRules(t, zip, prevZip, brief) {
    if (t === 'doc') {
      const fin = isFormatBrief(brief) ? '<nama lampiran>-format.docx' : 'laporan.docx';
      return [
        'ATURAN TAHAP (wajib, jenis Doc, REVISI):',
        '- Ini REVISI laporan yang sudah jadi, bukan laporan baru. Ruang kerja: /home/claude/laporan.',
        `- Lampiran chat ini: \`${prevZip}\` = hasil akhir sebelumnya (hanya berisi file .docx; isi.json dan file kerja lain TIDAK ada). Ekstrak zip itu, lalu ubah file .docx-nya langsung dengan python-docx atau skrip skill (rapikan_docx.py, sesuaikan_format.py). Jangan menulis ulang dari nol dan jangan mengubah bagian yang tidak diminta.`,
        '- Baca SKILL.md skill laporan-akademik untuk cara mengedit .docx yang sudah ada. Referensi baru hanya yang benar-benar dilihat di chat ini; jangan mengarang. Sitasi dan daftar pustaka tetap konsisten setelah revisi.',
        `- Nama file di dalam zip tetap sama persis dengan file di lampiran (\`${fin}\`). Jangan ganti nama dan jangan membuat file .docx kedua.`,
        '- Setelah mengubah: periksa dengan `baca_format.py` (bila ada) bahwa font, ukuran, dan margin masih sesuai brief, dan perbaiki semua `GAGAL`.',
        ...docZipRules(zip, true, fin),
        '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): perubahan yang diterapkan, poin revisi yang tidak bisa dipenuhi, asumsi.',
      ].join('\n');
    }
    if (t === 'shiro') {
      return [
        'ATURAN TAHAP (wajib, jenis Shiro, REVISI):',
        '- Ini REVISI video yang sudah jadi, bukan video baru. Ruang kerja: /home/claude/work/<slug>, slug = nama proyek dalam huruf kecil. Skill ada di folder skill shirovideo (<skill>).',
        `- Lampiran chat ini: \`${prevZip}\` = zip hasil akhir sebelumnya. Ekstrak. Kalau di dalamnya ada checkpoint, pulihkan dengan \`python3 <skill>/scripts/checkpoint.py resume ${prevZip} --out /home/claude/work\`; kalau tidak, ekstrak langsung ke /home/claude/work. Baca plan/brief.md supaya brief tidak ditanya ulang.`,
        '- Ubah HANYA file yang berkaitan dengan permintaan revisi (naskah, narasi, scenes, kode scene/pose/kamera/overlay, dsb.). Jangan mengubah mesin skill dan jangan membuat ulang dari nol. Narasi tetap bahasa Inggris. Kalau narasi atau scene berubah, perbarui file turunannya (timing, subtitle, prompt, public/director.json, fishaudio) supaya tetap sinkron, dan `check_motion.py` harus OK.',
        '- Tidak ada render, tidak ada npm install, tidak ada tsc.',
        `- Setelah selesai: perbarui KEBUTUHAN_ASET_<slug>.txt (make_asset_list.py) di dalam folder proyek, lalu kemas zip final: \`python3 <skill>/scripts/build_project.py zip --project <proyek> --zip /mnt/user-data/outputs/${zip}\`.`,
        '- Setelah zip jadi, tampilkan HANYA zip itu (present_files). Jangan menampilkan CHECKPOINT_*.zip atau file lain dan jangan menulis zip lain. Zip harus di bawah 25 MB.',
        '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): perubahan yang diterapkan, poin revisi yang tidak bisa dipenuhi, asumsi.',
      ].join('\n');
    }
    return [
      'ATURAN TAHAP (wajib, jenis Claudex S, REVISI):',
      '- Ini REVISI hasil yang sudah jadi, bukan proyek baru. Ruang kerja: /home/claude/kerja.',
      `- Lampiran chat ini: \`${prevZip}\` = hasil akhir sebelumnya (isi folder kerja). Ekstrak ke /home/claude, ubah HANYA yang diminta di TUGAS. File lain, format, dan nama file tetap seperti semula.`,
      '- Kerjakan semua poin revisi. Poin yang tidak bisa dipenuhi disebut di blok `state`.',
      '- Tambahkan bagian \"Revisi\" di CATATAN.md (ringkas: apa yang diubah). Isi lama CATATAN.md jangan dihapus.',
      `- Hasil akhir tahap ini = SATU file zip bernama persis \`${zip}\` di /mnt/user-data/outputs/, berisi SELURUH folder kerja (kumulatif) dengan folder itu di akar zip. Contoh: \`cd /home/claude && zip -r /mnt/user-data/outputs/${zip} kerja\`.`,
      '- Setelah zip jadi, tampilkan HANYA zip itu (present_files). Jangan menulis zip lain. Zip harus di bawah 25 MB.',
      '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): perubahan yang diterapkan, poin yang tidak bisa dipenuhi.',
    ].join('\n');
  }

  function typedStageRules(t, zip, prevZip, last, brief, rev) {
    if (rev && prevZip) return revisionStageRules(t, zip, prevZip, brief);
    if (t === 'doc' && isFormatBrief(brief)) {
      return [
        'ATURAN TAHAP (wajib, jenis Doc, mode format):',
        '- Ruang kerja: /home/claude/laporan. Hanya FORMAT yang diubah, isi tulisan tidak. Judul, referensi, dan identitas di brief = bahan: dipakai hanya bila TAMBAHAN atau lampiran memerlukannya (mis. sampul masih [Nama]/[NIM], daftar pustaka diminta dirapikan atau ditambah; referensi yang dipakai tetap harus nyata dan sudah dilihat). Sampul atau daftar isi baru hanya bila TAMBAHAN memintanya.',
        prevZip
          ? `- Lampiran chat ini: \`${prevZip}\` = isi ruang kerja sampai tahap sebelumnya. Ekstrak ke /home/claude, lanjutkan dari situ.`
          : '- Ini tahap pertama: salin file lampiran .docx ke /home/claude/laporan/lampiran/ (aslinya jangan ditimpa). Lampiran .doc diubah ke .docx dulu; PDF atau gambar tidak bisa diformat ulang, katakan apa adanya.',
        '- Ketentuan: jalankan `python3 <skill>/scripts/baca_brief.py <jalur brief.md> --out /home/claude/laporan` (menulis format.json yang hanya berisi field terisi, dan mencetak TAMBAHAN). TAMBAHAN prioritas utama: bila bertentangan dengan font, ukuran, atau margin, ubah format.json mengikuti TAMBAHAN.',
        '- Terapkan: `python3 <skill>/scripts/sesuaikan_format.py lampiran.docx <nama>-format.docx --config /home/claude/laporan/format.json`, lalu kerjakan sisa TAMBAHAN dengan python-docx pada file hasil (panduan: references/format-lampiran.md di skill). Jangan membangun ulang dokumen.',
        last
          ? '- Tahap terakhir: periksa dengan `baca_format.py` pada hasil, pastikan teks sama dengan aslinya, perbaiki semua `GAGAL`.'
          : '- Tahap ini hanya mengerjakan bagian yang diminta di TUGAS.',
        ...docZipRules(zip, last, '<nama lampiran>-format.docx'),
        '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): perubahan yang diterapkan, instruksi TAMBAHAN yang tidak bisa dipenuhi, asumsi.',
      ].join('\n');
    }
    if (isBaseType(t)) {
      return [
        'ATURAN TAHAP (wajib, jenis Claudex):',
        '- Ruang kerja: /home/claude/kerja. Semua file hasil kerja ada di folder itu.',
        prevZip
          ? `- Lampiran chat ini: \`${prevZip}\` = isi folder kerja sampai tahap sebelumnya. Ekstrak ke /home/claude, lanjutkan dari situ, jangan menulis ulang dari nol.`
          : '- Ini tahap pertama: mulai dari kosong. Lampiran dari pemilik proyek disalin ke /home/claude/kerja (file yang diubah tetap memakai nama aslinya) lalu dikerjakan di sana.',
        last
          ? '- Tahap terakhir: pastikan semua hasil akhir lengkap dan rapi di folder kerja, periksa sekali, lalu tulis CATATAN.md singkat (apa yang diubah atau dibuat).'
          : '- Kerjakan hanya tahap ini. Jangan melompat ke tahap berikutnya.',
        `- Hasil akhir tahap ini = SATU file zip bernama persis \`${zip}\` di /mnt/user-data/outputs/, berisi SELURUH folder kerja (kumulatif) dengan folder itu di akar zip. Contoh: \`cd /home/claude && zip -r /mnt/user-data/outputs/${zip} kerja\`.`,
        '- Setelah zip jadi, tampilkan HANYA zip itu (present_files). Jangan menulis zip lain. Zip harus di bawah 25 MB.',
        '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): keputusan penting dan hal yang perlu diketahui tahap berikutnya.',
      ].join('\n');
    }
    if (t === 'shiro') {
      return [
        'ATURAN TAHAP (wajib, jenis Shiro):',
        '- Ruang kerja: /home/claude/work/<slug>, slug = nama proyek dalam huruf kecil. Skill ada di folder skill shirovideo (selanjutnya <skill>).',
        prevZip
          ? `- Lampiran chat ini: \`${prevZip}\` = checkpoint proyek terakhir. Pulihkan dengan \`python3 <skill>/scripts/checkpoint.py resume ${prevZip} --out /home/claude/work\` (memverifikasi isi). Lanjutkan dari situ: jangan ulang tahap yang sudah [x], jangan tanya ulang brief (baca plan/brief.md).`
          : '- Ini tahap pertama: mulai dengan `build_project.py init` (jalur A atau B sesuai skill), simpan brief dan asumsi di plan/brief.md. Lampiran dari pemilik proyek (zip aset, mp3, srt, GLB, checkpoint) = bahan; periksa isinya sesuai Langkah 0 skill. Lampiran checkpoint = pulihkan dengan `checkpoint.py resume`.',
        '- WAJIB tiap SATU tahap skill selesai: `python3 <skill>/scripts/checkpoint.py done <proyek> <id>` (otomatis membuat CHECKPOINT_*.zip dan LANJUT_DI_AKUN_LAIN_*.txt), lalu LANGSUNG present_files kedua file itu sebelum mulai tahap berikutnya. Limit bisa datang kapan saja; yang belum ditampilkan hilang.',
        last
          ? `- Tahap terakhir: buat KEBUTUHAN_ASET_<slug>.txt (make_asset_list.py) langsung ke dalam folder proyek, lalu kemas zip final: \`python3 <skill>/scripts/build_project.py zip --project <proyek> --zip /mnt/user-data/outputs/${zip}\`.`
          : `- Hasil akhir tahap ini = SATU zip bernama persis \`${zip}\` di /mnt/user-data/outputs/, dibuat dengan \`python3 <skill>/scripts/checkpoint.py pack <proyek> --out /mnt/user-data/outputs/${zip}\`.`,
        `- Setelah SEMUA tugas tahap ini tuntas (bukan sebelumnya), buat dan tampilkan \`${zip}\` (present_files). Zip harus di bawah 25 MB.`,
        '- Kerjakan hanya tugas tahap ini. Tidak ada render, tidak ada npm install, tidak ada tsc.',
        '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): keputusan penting dan hal yang perlu diketahui tahap berikutnya.',
      ].join('\n');
    }
    return [
      'ATURAN TAHAP (wajib, jenis Doc):',
      '- Ruang kerja: /home/claude/laporan. File kerja: isi.json (isi laporan, bentuk assets/contoh-isi.json), brief.md dan format.json (dibuat otomatis oleh baca_brief.py), referensi.md (referensi terverifikasi: penulis, tahun, judul, sumber, URL atau DOI), catatan.md.',
      prevZip
        ? '- Ketentuan laporan: jalankan `python3 <skill>/scripts/baca_brief.py /home/claude/laporan/brief.md --out /home/claude/laporan` dan ikuti keluarannya (brief di atas hanya ringkasan; kalau brief.md tidak ada di zip, pakai brief di atas).'
        : '- Ketentuan laporan: `brief.md` terlampir. Jalankan `python3 <skill>/scripts/baca_brief.py <jalur brief.md terlampir> --out /home/claude/laporan` dan ikuti keluarannya. Skrip menyalin brief.md dan menulis format.json ke ruang kerja supaya ikut zip. Kalau brief.md tidak terlampir, pakai brief di atas dan tulis format.json sendiri.',
      prevZip
        ? `- Lampiran chat ini: \`${prevZip}\` = isi ruang kerja sampai tahap sebelumnya. Ekstrak ke /home/claude, lanjutkan dari situ, jangan menulis ulang dari nol.`
        : '- Ini tahap pertama: mulai dari kosong. Lampiran dari pemilik proyek (docx, pdf, gambar, zip) dibaca sesuai Langkah 2 skill, lalu disalin ke /home/claude/laporan/lampiran/ supaya ikut zip tahap berikutnya.',
      ...(hasTambahan(brief) ? ['- PRIORITAS: brief memuat `tambahan:`. Baca dulu, kerjakan paling teliti, dan bila bertentangan dengan pilihan template atau default skill, tambahan menang (kecuali referensi harus nyata dan data tidak dikarang).'] : []),
      last
        ? '- Tahap terakhir: bangun laporan.docx (`python3 <skill>/scripts/buat_docx.py isi.json laporan.docx`; atau edit file lampiran dengan python-docx / rapikan_docx.py bila `mode: lampiran`; makalah: isi.json berpenomoran angka sesuai assets/contoh-makalah.json), periksa sesuai Langkah 6 skill, perbaiki semua `GAGAL`. laporan.docx ikut di dalam zip.'
        : '- Tahap ini hanya menulis bagian yang diminta di TUGAS. Jangan membangun .docx kecuali tugas menyebutnya.',
      ...docZipRules(zip, last, 'laporan.docx'),
      '- Akhiri jawaban dengan satu blok kode berbahasa `state` (maksimal 8 baris): jumlah referensi terverifikasi, bagian yang masih `[...]`, asumsi.',
    ].join('\n');
  }

  function typedStepPrompt(o) {
    const { plan, step, index, progress, brief, inFiles, prevZip, hint } = o;
    const T = TYPES[o.type];
    let inUsed = 0;
    const ins = [];
    for (const f of inFiles || []) {
      if (inUsed + f.content.length > IN_BUDGET) continue;
      inUsed += f.content.length;
      ins.push(`### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``);
    }
    return [
      `${T.skill ? `Pakai skill ${T.skill}. ` : ''}Kamu melanjutkan proyek ${T.label} yang dikerjakan bertahap. Ini tahap ${index + 1} dari ${plan.steps.length}. Kamu belum pernah melihat chat sebelumnya, semua yang perlu diketahui ada di bawah.`,
      '',
      'BRIEF PEMILIK PROYEK:',
      String(brief || '').trim().slice(0, BRIEF_MAX),
      '',
      'RINGKASAN RENCANA:',
      plan.summary || '',
      '',
      'PROGRES SAAT INI:',
      progress,
      ins.length ? '\nCATATAN DARI PEMILIK PROYEK:\n' + ins.join('\n\n') : '',
      '',
      `TUGAS TAHAP INI: ${step.title}`,
      step.instructions,
      '',
      typedRules(o.type),
      '',
      typedAuto(o.type, o.saver),
      '',
      typedStageRules(o.type, step.zip, prevZip, index === plan.steps.length - 1, brief, !!step.revision),
      hint ? '\n' + hint : '',
    ].filter((x) => x !== '').join('\n');
  }

  // ---------- Template Doc: pilihan pengguna -> brief ----------
  const DOC_FORM_DEFAULT = {
    judul: '', refN: 10, refRule: '',
    mode: 'lampiran',   // lampiran = parafrase/ubah judul lampiran | laporan = laporan baru | makalah = makalah baru | format = sesuaikan dengan format lampiran (pilih salah satu)
    onlyAttach: true,   // turunan dari mode (dipertahankan untuk proyek lama)
    identitasOn: true, identitas: '',
    lb: true, tujuan: true, prinsip: true, tinjauan: true,
    metodeRef: false, metodeOwn: true, metodeText: '',
    pembahasan: true, kesimpulan: true, saran: true, pustaka: true,
    // Makalah (susunan mengikuti contoh Makalah TSIL): sampul, kata pengantar, daftar isi, BAB I-III, daftar pustaka
    mkSampul: true, mkIdentitas: '', mkKp: true, mkDi: true,
    mkLb: true, mkRumusan: true, mkTujuan: true,
    mkPembahasan: true, mkSub: '',
    mkRekom: true, mkKesimpulan: true, mkPustaka: true,
    fSampul: 16, fIdent: 14, fBab: 14, fIsi: 12, font: '', margin: '4.4.3.3', tambahan: '',
    // Mode format (Sesuaikan dengan format lampiran): kosong / 0 = biarkan seperti di lampiran
    fmSampul: 0, fmIdent: 0, fmBab: 0, fmIsi: 0, fmFont: '', fmMargin: '', fmTambahan: '',
  };
  const DOC_MODES = ['lampiran', 'laporan', 'makalah', 'format'];
  const DOC_NUM = ['refN', 'fSampul', 'fIdent', 'fBab', 'fIsi'];
  const DOC_NUM0 = ['fmSampul', 'fmIdent', 'fmBab', 'fmIsi'];   // boleh 0 = biarkan
  const DOC_BOOL = ['mkSampul', 'mkKp', 'mkDi', 'mkLb', 'mkRumusan', 'mkTujuan', 'mkPembahasan', 'mkRekom', 'mkKesimpulan', 'mkPustaka', 'identitasOn', 'lb', 'tujuan', 'prinsip', 'tinjauan', 'metodeRef', 'metodeOwn', 'pembahasan', 'kesimpulan', 'saran', 'pustaka'];
  function normDocForm(f) {
    const o = Object.assign({}, DOC_FORM_DEFAULT, f || {});
    // Proyek lama hanya punya onlyAttach (true = lampiran, false = laporan baru). Mode lain selalu salah satu dari tiga.
    if (!(f && DOC_MODES.includes(f.mode))) o.mode = (f && f.onlyAttach === false) ? 'laporan' : 'lampiran';
    o.onlyAttach = o.mode === 'lampiran';
    for (const k of DOC_NUM) o[k] = Math.max(1, Math.min(200, Math.floor(Number(o[k])) || DOC_FORM_DEFAULT[k]));
    for (const k of DOC_NUM0) o[k] = Math.max(0, Math.min(200, Math.floor(Number(o[k])) || 0));
    for (const k of DOC_BOOL) o[k] = !!o[k];
    if (o.metodeRef && o.metodeOwn) o.metodeRef = false;   // BAB III: hanya satu (sesuaikan dengan referensi ATAU milikku)
    for (const k of ['judul', 'refRule', 'identitas', 'mkIdentitas', 'mkSub', 'metodeText', 'font', 'margin', 'tambahan', 'fmFont', 'fmMargin', 'fmTambahan']) o[k] = String(o[k] == null ? '' : o[k]).slice(0, 4000);
    return o;
  }
  // "4.4.3.3" = kiri.atas.kanan.bawah dalam cm (urutan sama dengan margin_cm di format-default.json skill). Desimal pakai koma: "3,5.4.3.3".
  function parseMargin(s) {
    const m = String(s || '').trim().split(/[.\s/x;-]+/).filter(Boolean).map((x) => Number(x.replace(',', '.')));
    if (m.length !== 4 || m.some((x) => !isFinite(x) || x < 0 || x > 10)) return null;
    return { kiri: m[0], atas: m[1], kanan: m[2], bawah: m[3] };
  }
  // Brief ringkas "kunci: nilai" yang dibaca skill laporan-akademik lewat scripts/baca_brief.py (default di skill: ref 10, ukuran 16/14/14/12, margin 4/4/3/3, font Times New Roman).
  // Hanya field yang berbeda dari default ditulis. Teks setelah baris kosong = catatan bebas pemilik proyek.
  const flat = (t) => String(t || '').trim().replace(/\s*\n\s*/g, ' ; ');
  function buildDocBrief(form) {
    const f = normDocForm(form);
    const D = DOC_FORM_DEFAULT;
    if (f.mode === 'format') {
      // Tanpa daftar bagian. Judul, referensi, identitas tetap dikirim. Font, ukuran, margin kosong = '-' (biarkan seperti di lampiran).
      const B = ['#brief-laporan', 'v: 1'];
      if (f.judul.trim()) B.push(`judul: ${flat(f.judul)}`);
      B.push('mode: format');
      if (f.refN !== D.refN) B.push(`ref: ${f.refN}`);
      if (f.refRule.trim()) B.push(`ref_aturan: ${flat(f.refRule)}`);
      if (f.identitasOn && f.identitas.trim()) B.push(`identitas: ${flat(f.identitas)}`);
      const uk = [f.fmSampul, f.fmIdent, f.fmBab, f.fmIsi].map((n) => (n > 0 ? String(n) : '-'));
      if (uk.some((x) => x !== '-')) B.push(`ukuran: ${uk.join('/')}`);
      if (f.fmFont.trim()) B.push(`font: ${flat(f.fmFont)}`);
      const fm = parseMargin(f.fmMargin);
      if (fm) B.push(`margin: ${[fm.kiri, fm.atas, fm.kanan, fm.bawah].join('/')}`);
      else if (f.fmMargin.trim()) B.push(`margin: ${flat(f.fmMargin)}`);
      // Penjelasan tambahan = prioritas utama. Ditulis apa adanya (baris dipertahankan) setelah baris kosong = catatan pemilik di baca_brief.py
      if (f.fmTambahan.trim()) B.push('', f.fmTambahan.trim());
      return B.join('\n');
    }
    const L = ['#brief-laporan', 'v: 1', `judul: ${flat(f.judul) || '[judul belum diisi]'}`];
    L.push(`mode: ${f.mode === 'makalah' ? 'makalah' : f.mode === 'laporan' ? 'baru' : 'lampiran'}`);
    if (f.refN !== D.refN) L.push(`ref: ${f.refN}`);
    if (f.refRule.trim()) L.push(`ref_aturan: ${flat(f.refRule)}`);
    const bagian = [];
    if (f.mode === 'makalah') {
      // Kode bagian makalah: kp, di, lb, rumusan, tujuan, pembahasan, rekomendasi, kesimpulan, pustaka (urutan = urutan contoh makalah)
      L.push(`sampul: ${f.mkSampul ? 'ya' : 'tidak'}`);
      if (f.mkSampul && f.mkIdentitas.trim()) L.push(`identitas: ${flat(f.mkIdentitas)}`);
      for (const [on, k] of [[f.mkKp, 'kp'], [f.mkDi, 'di'], [f.mkLb, 'lb'], [f.mkRumusan, 'rumusan'], [f.mkTujuan, 'tujuan'], [f.mkPembahasan, 'pembahasan'], [f.mkRekom, 'rekomendasi'], [f.mkKesimpulan, 'kesimpulan'], [f.mkPustaka, 'pustaka']]) if (on) bagian.push(k);
      L.push(`bagian: ${bagian.join(',') || '-'}`);
      if (f.mkPembahasan && f.mkSub.trim()) L.push(`subbab: ${flat(f.mkSub)}`);
    } else {
      L.push(`sampul: ${f.identitasOn ? 'ya' : 'tidak'}`);
      if (f.identitasOn && f.identitas.trim()) L.push(`identitas: ${flat(f.identitas)}`);
      for (const [on, k] of [[f.lb, 'lb'], [f.tujuan, 'tujuan'], [f.prinsip, 'prinsip'], [f.tinjauan, 'tinjauan'], [f.metodeRef || f.metodeOwn, 'metode'], [f.pembahasan, 'pembahasan'], [f.kesimpulan, 'kesimpulan'], [f.saran, 'saran'], [f.pustaka, 'pustaka']]) if (on) bagian.push(k);
      L.push(`bagian: ${bagian.join(',') || '-'}`);
      if (f.metodeRef) L.push('metode: referensi');
      if (f.metodeOwn && f.metodeText.trim()) L.push(`metode_teks: ${flat(f.metodeText)}`);
    }
    const uk = [f.fSampul, f.fIdent, f.fBab, f.fIsi];
    if (uk.join('/') !== [D.fSampul, D.fIdent, D.fBab, D.fIsi].join('/')) L.push(`ukuran: ${uk.join('/')}`);
    if (f.font.trim()) L.push(`font: ${flat(f.font)}`);
    const m = parseMargin(f.margin);
    const mg = m ? [m.kiri, m.atas, m.kanan, m.bawah].join('/') : '';
    if (mg && mg !== '4/4/3/3') L.push(`margin: ${mg}`);
    else if (!m && f.margin.trim()) L.push(`margin: ${flat(f.margin)}`);
    if (f.tambahan.trim()) L.push(`tambahan: ${flat(f.tambahan)}`);
    return L.join('\n');
  }

  // ---------- Pasang skill ke akun ----------
  // "shirovideo-v2.4.skill" -> "shirovideo" (nama skill = nama file tanpa akhiran versi dan ekstensi)
  // v2.10: pemisah versi boleh "v2.9", "v.2.9", "v2_9", "v2-9", "_2.9". Awalan "v" atau pemisah wajib ada, jadi "app2" tetap bernama "app2".
  // Akhiran "_skill" dibuang bila ada nomor versi ("shirovideo_skill_v2_9.skill" -> "shirovideo").
  const VER_TAIL_RE = /^(.*?)(?:[-_ .]*v\.?[-_ ]*|[-_ ]+)(\d+(?:[._-]\d+)*)$/i;
  const stripExt = (name) => String(name || '').split(/[\\/]/).pop().replace(/\.(skill|zip|md)$/i, '');
  function skillNameFromFile(name) {
    const n = stripExt(name);
    const m = VER_TAIL_RE.exec(n);
    if (!m) return n.toLowerCase();
    return m[1].replace(/[-_ ]skill$/i, '').toLowerCase() || n.toLowerCase();
  }
  // "laporan-akademik-v2.2.zip" -> "2.2" ('' kalau nama file tidak memuat versi)
  function skillVersionFromFile(name) {
    const m = VER_TAIL_RE.exec(stripExt(name));
    return m ? m[2].replace(/[_-]/g, '.') : '';
  }
  // Versi SEBENARNYA dari isi file skill: entri VERSION di akar zip (atau satu folder di bawahnya). '' kalau tidak ada / bukan angka / bukan zip.
  // Nama file bisa menyesatkan (mis. server mengirim "shirovideo-v2.skill" padahal isinya 2.16), jadi isi file menang.
  async function skillVersionFromBytes(u8) {
    try {
      const ent = zipEntries(u8).filter((e) => /^(?:[^\/]+\/)?VERSION$/.test(e.name)).sort((a, b) => a.name.length - b.name.length)[0];
      if (!ent) return '';
      const t = new TextDecoder('utf-8').decode(await zipRead(u8, ent)).trim();
      return /^\d+(?:\.\d+)*$/.test(t) ? t : '';
    } catch (_) { return ''; }
  }
  // Metadata dari frontmatter SKILL.md: { name, version }. Nama ini yang tampil sebagai judul skill di claude.ai, jadi ia yang dicari
  // aplikasi (nama file bisa beda total, mis. "paket-1.zip"). Sumber: SKILL.md di akar zip atau satu folder di bawahnya; kalau bukan zip
  // (mis. file .md polos), isi file dibaca sebagai teks. { name:'', version:'' } kalau tidak terbaca.
  function parseSkillFrontmatter(text) {
    const out = { name: '', version: '' };
    const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(String(text || ''));
    if (!m) return out;
    const unq = (v) => String(v || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^(\s*)(name|version)\s*:\s*(.*)$/i.exec(line);   // version boleh di bawah "metadata:" (diindentasi)
      if (!kv) continue;
      const k = kv[2].toLowerCase(), v = unq(kv[3]);
      if (k === 'name' && !kv[1] && v) out.name = v.slice(0, 80);
      if (k === 'version' && /^\d+(?:\.\d+)*$/.test(v) && !out.version) out.version = v;
    }
    return out;
  }
  async function skillMetaFromBytes(u8) {
    const none = { name: '', version: '' };
    try {
      if (!u8 || !u8.length) return none;
      const ents = zipEntries(u8);
      if (ents.length) {
        const ent = ents.filter((e) => /^(?:[^\/]+\/)?SKILL\.md$/i.test(e.name)).sort((a, b) => a.name.length - b.name.length)[0];
        if (!ent) return none;
        return parseSkillFrontmatter(new TextDecoder('utf-8').decode(await zipRead(u8, ent)));
      }
      return parseSkillFrontmatter(new TextDecoder('utf-8').decode(u8.subarray(0, 8192)));
    } catch (_) { return none; }
  }
  // Bandingkan versi "2.10" vs "2.9": 1 kalau a lebih tinggi, -1 kalau lebih rendah, 0 sama. null kalau salah satu kosong.
  function cmpVersion(a, b) {
    if (!a || !b) return null;
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  }
  // Putuskan tindakan untuk satu akun dari catatan pemasangan (rec = { file, ver, accounts, accVer }) dan versi file baru.
  //  install = belum pernah tercatat di akun ini (pertama kali, atau aplikasi tidak punya catatan): pasang, atau update bila claude.ai sudah punya skill itu
  //  update  = versi file lebih tinggi dari yang tercatat di akun ini: unggah versi baru
  //  skip    = versi file sama / lebih rendah / tidak terbaca: batalkan untuk akun ini
  function skillDecide(rec, accName, fileVer) {
    const known = !!(rec && Array.isArray(rec.accounts) && rec.accounts.includes(accName));
    if (!known) return { act: 'install', why: '' };
    const have = ((rec.accVer || {})[accName]) || '';
    if (!fileVer) return { act: 'skip', why: 'nama file tidak memuat nomor versi (contoh: nama_v2.10.skill)' };
    if (!have) return { act: 'update', why: '' };
    const c = cmpVersion(fileVer, have);
    if (c > 0) return { act: 'update', why: '' };
    return { act: 'skip', why: c === 0 ? `versi ${fileVer} sama dengan yang terpasang` : `versi ${fileVer} lebih lama dari yang terpasang (v${have})` };
  }
  // Hasil G.bait mode "skill" -> { kind: ok|has|loggedout|busy|fail, label, detail, retryUrl }
  // retryUrl = tombol unggah tidak ditemukan di halaman ini, coba alamat Skills yang lain.
  function skillVerdict(res) {
    const r = res || {};
    if (r.error === 'busy') return { kind: 'busy', label: 'sesi tersembunyi sibuk', detail: '', retryUrl: false };
    if (r.error) return { kind: 'fail', label: 'gagal', detail: String(r.error).slice(0, 120), retryUrl: false };
    const st = r.state || 'fail';
    const tx = String(r.text || '');
    if (st === 'skill-ok') return { kind: 'ok', label: 'terpasang', detail: tx.slice(0, 100), retryUrl: false };
    if (st === 'skill-has') return { kind: 'has', label: 'sudah ada', detail: '', retryUrl: false };
    if (st === 'skill-unsure') return { kind: 'unsure', label: 'belum pasti', detail: tx.replace(/^why:/, '').slice(0, 140), retryUrl: false };
    if (st === 'loggedout') return { kind: 'loggedout', label: 'belum login', detail: '', retryUrl: false };
    return { kind: 'fail', label: 'gagal', detail: tx.replace(/^why:/, '').slice(0, 140), retryUrl: /why:skill-no-upload/.test(tx) };
  }

  // ---------- Zip hasil akhir jenis Doc ----------
  // Tahap terakhir jenis Doc hanya boleh membawa file hasil akhir (laporan.docx, atau <lampiran>-format.docx untuk mode format).
  // File kerja (brief.md, peta.md, referensi.md, rencana_edit.md, catatan.md, log.md, format.json) dan salinan per tahap (tahap_N.docx) tidak ikut.
  const finalDocRe = (brief) => (isFormatBrief(brief) ? /(^|\/)[^\/]*-format\.docx$/i : /(^|\/)laporan\.docx$/i);

  // Tulis ulang zip: hanya entri yang lolos pick(nama) yang dipertahankan, namanya diratakan ke akar zip (tanpa folder).
  // Entri disalin mentah (tanpa dekompresi). Mengembalikan null bila tidak ada entri yang cocok, zip tidak terbaca (zip64, rusak),
  // atau zip sudah berisi persis entri itu di akar: pemanggil memakai zip asli. Hasil: { data, kept: [nama baru], dropped: [nama] }.
  // keepPaths = true: jalur folder dipertahankan (hanya menyaring isi). null = tidak ada yang berubah.
  function slimZip(u8, pick, keepPaths) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let e = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) { if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; } }
    if (e < 0) return null;
    const total = dv.getUint16(e + 10, true), cdSize = dv.getUint32(e + 12, true), cdOff = dv.getUint32(e + 16, true);
    if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) return null;
    const dec = new TextDecoder(), enc = new TextEncoder();
    const ents = [];
    let p = cdOff;
    for (let k = 0; k < total; k++) {
      if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) return null;
      const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      ents.push({ cd: p, nl, xl, cl, off: dv.getUint32(p + 42, true), name: dec.decode(u8.subarray(p + 46, p + 46 + nl)) });
      p += 46 + nl + xl + cl;
    }
    // Ujung data tiap entri = awal entri berikutnya (menangani data descriptor)
    const offs = ents.map((x) => x.off).sort((a, b) => a - b);
    for (const x of ents) { const i = offs.indexOf(x.off); x.end = i + 1 < offs.length ? offs[i + 1] : cdOff; }
    const keep = ents.filter((x) => !/\/$/.test(x.name) && pick(x.name));
    if (!keep.length) return null;
    // Satu nama dasar hanya sekali (dua laporan.docx di folder berbeda: yang terakhir di zip dipakai)
    const base = (n) => (keepPaths ? n : n.split('/').pop());
    const byBase = new Map();
    for (const x of keep) byBase.set(base(x.name), x);
    const fin = Array.from(byBase.values());
    if (fin.length === ents.length && (keepPaths || fin.every((x) => x.name.indexOf('/') < 0))) return null;   // sudah bersih
    const parts = [];
    const cds = [];
    let w = 0;
    for (const x of fin) {
      const nb = enc.encode(base(x.name));
      if (dv.getUint32(x.off, true) !== 0x04034b50) return null;
      const lnl = dv.getUint16(x.off + 26, true), lxl = dv.getUint16(x.off + 28, true);
      const dataStart = x.off + 30 + lnl + lxl;
      if (dataStart > x.end) return null;
      const lh = new Uint8Array(30 + nb.length + lxl);
      lh.set(u8.subarray(x.off, x.off + 30), 0);
      lh.set(nb, 30);
      lh.set(u8.subarray(x.off + 30 + lnl, x.off + 30 + lnl + lxl), 30 + nb.length);
      new DataView(lh.buffer).setUint16(26, nb.length, true);
      const data = u8.subarray(dataStart, x.end);
      const cd = new Uint8Array(46 + nb.length + x.xl + x.cl);
      cd.set(u8.subarray(x.cd, x.cd + 46), 0);
      cd.set(nb, 46);
      cd.set(u8.subarray(x.cd + 46 + x.nl, x.cd + 46 + x.nl + x.xl + x.cl), 46 + nb.length);
      const cdv = new DataView(cd.buffer);
      cdv.setUint16(28, nb.length, true);
      cdv.setUint32(42, w, true);
      parts.push(lh, data);
      cds.push(cd);
      w += lh.length + data.length;
    }
    const cdStart = w;
    let cdTotal = 0;
    for (const c of cds) cdTotal += c.length;
    const out = new Uint8Array(w + cdTotal + 22);
    let q = 0;
    for (const x of parts) { out.set(x, q); q += x.length; }
    for (const c of cds) { out.set(c, q); q += c.length; }
    const odv = new DataView(out.buffer);
    odv.setUint32(q, 0x06054b50, true);
    odv.setUint16(q + 8, fin.length, true); odv.setUint16(q + 10, fin.length, true);
    odv.setUint32(q + 12, cdTotal, true); odv.setUint32(q + 16, cdStart, true);
    return { data: out, kept: fin.map((x) => x.name.split('/').pop()), dropped: ents.filter((x) => fin.indexOf(x) < 0).map((x) => x.name) };
  }

  // ---------- Akun ganda ----------
  // Identitas akun = nama (huruf kecil, spasi dirapikan) dan email login. Gmail: titik dan "+tag" diabaikan, googlemail.com = gmail.com.
  function normIdent(v) {
    let t = String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ');
    if (!t) return '';
    const at = t.lastIndexOf('@');
    if (at > 0) {
      let loc = t.slice(0, at), dom = t.slice(at + 1);
      if (dom === 'googlemail.com') dom = 'gmail.com';
      if (dom === 'gmail.com') loc = loc.split('+')[0].replace(/\./g, '');
      t = loc + '@' + dom;
    }
    return t;
  }
  function acctKeys(a) {
    const out = [];
    if (!a) return out;
    for (const v of [a.name, a.email]) { const k = normIdent(v); if (k && out.indexOf(k) < 0) out.push(k); }
    return out;
  }
  // Akun lain (bukan ignoreId) yang berbagi identitas dengan calon; null kalau tidak ada.
  function findDupAccount(list, cand, ignoreId) {
    const ks = acctKeys(cand);
    if (!ks.length) return null;
    for (const x of list || []) {
      if (!x || (ignoreId != null && x.id === ignoreId)) continue;
      const xs = acctKeys(x);
      if (ks.some((k) => xs.indexOf(k) >= 0)) return x;
    }
    return null;
  }
  const acctScore = (a) => (a.projects || []).length + (a.notes || []).length + (a.chatUrl ? 2 : 0) + (a.email ? 1 : 0) + (a.check ? 1 : 0);
  // Gabungkan akun ganda (berbagi nama atau email, termasuk berantai). Yang paling lengkap dipertahankan (id-nya tetap), isi yang kosong diambil dari duplikat.
  function dedupeAccounts(list) {
    const arr = (list || []).filter((a) => a && typeof a === 'object');
    const parent = arr.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const seen = new Map();
    arr.forEach((a, i) => {
      for (const k of acctKeys(a)) {
        if (seen.has(k)) parent[find(i)] = find(seen.get(k)); else seen.set(k, i);
      }
    });
    const groups = new Map();
    arr.forEach((a, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(a); });
    const kept = [], removed = [];
    for (const g of groups.values()) {
      let keep = g[0];
      for (const x of g) if (acctScore(x) > acctScore(keep)) keep = x;
      for (const x of g) {
        if (x === keep) continue;
        for (const f of ['email', 'chatUrl']) if (!keep[f] && x[f]) keep[f] = x[f];
        const seenP = new Set((keep.projects || []).map((p) => JSON.stringify(p)));
        for (const p of x.projects || []) { const j = JSON.stringify(p); if (!seenP.has(j)) { seenP.add(j); (keep.projects = keep.projects || []).push(p); } }
        const seenN = new Set((keep.notes || []).map((p) => JSON.stringify(p)));
        for (const p of x.notes || []) { const j = JSON.stringify(p); if (!seenN.has(j)) { seenN.add(j); (keep.notes = keep.notes || []).push(p); } }
        removed.push({ id: x.id, name: x.name, into: keep.id });
      }
      kept.push(keep);
    }
    kept.sort((a, b) => arr.indexOf(a) - arr.indexOf(b));
    return { list: kept, removed };
  }

  // ---------- Form aset Claudex vid: baca zip hasil akhir, daftar kebutuhan aset ----------
  // Baca daftar entri zip (direktori pusat). Mengembalikan [{name, method, csize, usize, off}]; [] kalau bukan zip.
  function zipEntries(u8) {
    const out = [];
    if (!u8 || u8.length < 22) return out;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let e = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) { if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; } }
    if (e < 0) return out;
    const n = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    const td = new TextDecoder('utf-8');
    for (let k = 0; k < n && p + 46 <= u8.length; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      out.push({
        name: td.decode(u8.subarray(p + 46, p + 46 + nl)), method: dv.getUint16(p + 10, true),
        csize: dv.getUint32(p + 20, true), usize: dv.getUint32(p + 24, true), off: dv.getUint32(p + 42, true),
      });
      p += 46 + nl + xl + cl;
    }
    return out;
  }
  // Isi satu entri (Uint8Array). Metode 0 = simpan, 8 = deflate (lewat DecompressionStream).
  async function zipRead(u8, ent) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const o = ent.off;
    if (dv.getUint32(o, true) !== 0x04034b50) throw new Error('entri zip rusak');
    const start = o + 30 + dv.getUint16(o + 26, true) + dv.getUint16(o + 28, true);
    const raw = u8.subarray(start, start + ent.csize);
    if (ent.method === 0) return raw;
    if (ent.method !== 8) throw new Error('metode zip tidak didukung: ' + ent.method);
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter();
    w.write(raw); w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
  const baseName = (n) => String(n || '').split('/').pop();
  const ASSET_EXT = {
    model: ['glb', 'gltf', 'vrm', 'pmx'],
    anim: ['fbx', 'bvh'],
    audio: ['mp3', 'wav', 'ogg', 'm4a', 'srt', 'vtt'],
    other: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'ttf', 'otf'],
  };
  const ASSET_RE = /[\w\-.()\/\\]+\.(glb|gltf|vrm|pmx|fbx|bvh|mp3|wav|ogg|m4a|srt|vtt|png|jpe?g|webp|mp4|ttf|otf)\b/gi;
  // Latar tempat (skill shirovideo v2.27): latar1.glb = model lingkungan, latar1_lihat*.png = screenshot bagian yang jadi latar
  const LATAR_RE = /(^|\/)latar\d*(_lihat\d*)?\.(glb|png|jpe?g|webp)(\.info\.txt)?$/i;
  const latarText = (files, note) => '\nLATAR TEMPAT dari pemilik proyek: ' + files.join(', ') + '. Salin ke public/env/ dengan nama yang sama, lalu ikuti references/latar.md skill shirovideo (scripts/latar.py): screenshot menunjukkan bagian yang harus jadi latar. File latar .glb dikirim UTUH (bukan versi rangka). Ini mengalahkan batasan "tahap ini HANYA" dan "jangan mengubah hal lain" untuk urusan latar. Sertakan public/env/latar.json, plan/latar/, dan screenshot di zip tahap.' + (note ? '\nCatatan posisi latar: ' + String(note).slice(0, 600) : '');
  const LATAR_PAKAI_NOTE = 'LATAR MILIK PEMILIK: proyek ini punya model latar di public/env/. Bila public/env/latar.json sudah ada, shot percakapan memakai <LatarSet /> (src/StreetSet.tsx), bukan StreetSet / TalkSet. GLB latar yang tidak ikut zip jangan diminta ulang: aplikasi menaruhnya saat Ekstrak.';
  function assetGroup(file) {
    if (LATAR_RE.test(String(file))) return 'latar';
    const ext = String(file).split('.').pop().toLowerCase();
    for (const k of Object.keys(ASSET_EXT)) if (ASSET_EXT[k].indexOf(ext) >= 0) return k;
    return 'other';
  }
  // Teks KEBUTUHAN_ASET + README -> {model:[], anim:[], audio:[], other:[]}, tiap butir {file, desc, optional}.
  // KEBUTUHAN_ASET adalah sumber utama (semua jenis file aset). README hanya menambah file model/animasi/suara yang disebut dalam kalimat
  // tentang kebutuhan / penempatan aset dan belum ada di zip. Tidak tergantung susunan baris: yang dicari nama file bertitik.
  function parseAssetNeeds(needsTxt, readmeTxt, zipNames) {
    const res = { model: [], latar: [], anim: [], audio: [], other: [] };
    const seen = new Map();
    const inZip = new Set((zipNames || []).map((n) => baseName(n).toLowerCase()));
    const add = (file, desc, optional, fromReadme) => {
      const f = baseName(String(file).replace(/\\/g, '/'));
      const key = f.toLowerCase();
      const grp = assetGroup(f);
      if (fromReadme && (grp === 'other' || inZip.has(key))) return;
      const cur = seen.get(key);
      if (cur) { if (!cur.desc && desc) cur.desc = desc; if (!optional) cur.optional = false; return; }
      const it = { file: f, desc: desc || '', optional: !!optional };
      seen.set(key, it); res[grp].push(it);
    };
    const clean = (line, tok) => String(line)
      .replace(tok, ' ').replace(/\(\s*(opsional|optional)\s*\)|\[\s*(opsional|optional)\s*\]|\b(opsional|optional)\b/gi, ' ')
      .replace(/[\[\]()`*_|]/g, ' ').replace(/^[\s\-•·>\d.:)]+/, '').replace(/[\s:=\-–—>→,;]+$/, '').replace(/\s+/g, ' ').trim();
    const scan = (txt, fromReadme) => {
      let lines = String(txt || '').split(/\r?\n/);
      let mode = '';   // '' = wajib | 'opt' = opsional | 'skip' = sudah ada / dibuat otomatis (judul bagian di KEBUTUHAN_ASET)
      if (!fromReadme) {
        // Hanya bagian "1. DAFTAR ASET" (bagian lain berisi langkah-langkah yang menyebut nama file lagi). Tanpa judul itu: seluruh teks.
        const st = lines.findIndex((l) => /^\s*1\.\s+DAFTAR\b/i.test(l));
        if (st >= 0) {
          let en = lines.findIndex((l, i) => i > st && /^\s*\d+\.\s+\S/.test(l));
          if (en < 0) en = lines.length;
          lines = lines.slice(st + 1, en);
        }
      }
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (fromReadme && !/(aset|asset|butuh|perlu|wajib|taruh|letak|pasang|simpan|salin|copy|place|put|needs?)/i.test(line)) continue;
        const toks = line.match(ASSET_RE);
        if (!toks) {
          if (!fromReadme && /:\s*$/.test(line)) {
            if (/\b(opsional|optional)\b/i.test(line)) mode = 'opt';
            else if (/(sudah ada|dibuat otomatis|otomatis|included|generated)/i.test(line)) mode = 'skip';
            else mode = '';
          }
          continue;
        }
        // make_asset_list.py menaruh keterangan di baris BAWAH nama file ("      MODEL 3D: Hypercar"). Baris itu milik file ini,
        // jadi tidak dibaca lagi sebagai baris aset (mis. "SUBTITLE: Transkripsi narration.mp3" bukan keterangan mp3).
        let below = '';
        const nx = !fromReadme && /^\s{4,}(MODEL(?: 3D)?|ANIMASI|AUDIO|SUBTITLE|SUARA|GAMBAR|FONT|VIDEO)\s*:\s*(.+)$/i.exec(lines[i + 1] || '');
        if (nx) { below = nx[2].replace(/\s*\[TAMBAHAN[^\]]*\]/i, '').trim(); i++; }
        if (!fromReadme && (mode === 'skip' || /^\s*\[x\]/i.test(line))) continue;
        const opt = mode === 'opt' || /\b(opsional|optional)\b/i.test(line);
        for (const t of toks) add(t, toks.length === 1 ? below || clean(line, t) : '', opt, fromReadme);
      }
    };
    scan(needsTxt, false);
    scan(readmeTxt, true);
    for (const k of Object.keys(res)) res[k].sort((a, b) => (a.optional - b.optional));
    return res;
  }
  // Peran dan bentuk tiap model: {role, shape, scene}. Sumber: baris keterangan KEBUTUHAN_ASET saja (skill shirovideo menulis "; bentuk: ..."
  // dari plan/karakter.json di situ sendiri), jadi parsernya tidak terikat ke satu skema karakter.json dan tetap berfungsi walau skill diperbarui.
  const SLOT_ROLE = { narrator1: 'Narator', narrator2: 'Narator, kostum kedua' };
  function describeModel(item) {
    const slot = String(item.file).replace(/\.[^.]+$/, '').toLowerCase();
    let desc = String(item.desc || '').replace(/^\s*model\s*3d\s*:\s*/i, '');
    let scene = '';
    desc = desc.replace(/\(\s*muncul di ([^)]*)\)/i, (_, s) => { scene = s.trim(); return ''; }).replace(/\(\s*wajib[^)]*\)/i, '').trim();
    let shape = '';
    desc = desc.replace(/;\s*bentuk\s*:\s*([^;]+)/i, (_, s) => { shape = s.trim(); return ''; });
    const animal = /;\s*binatang\b/i.test(desc);
    desc = desc.replace(/;\s*binatang\b.*$/i, '').replace(/\s{2,}/g, ' ').trim();
    const role = desc || SLOT_ROLE[slot] || 'Peran belum tercatat';
    if (!shape && animal) shape = 'binatang, berrig dengan animasi jalan';
    return { role, shape, scene };
  }
  // Slot model di form: Narator, Sidechar 1-2, Objek 1-2 (bertambah kalau daftar aset meminta lebih). file = nama yang diminta proyek.
  const OBJEK_RE = /\b(objek|benda|properti|prop|mobil|motor|kendaraan|hypercar|pesawat|kapal|gedung|bangunan|meja|kursi|statis)\b/i;
  const stemOf = (n) => baseName(n).replace(/\.info\.txt$/i, '').replace(/\.[^.]+$/, '').toLowerCase();
  function modelSlots(items) {
    const slots = [['narator', 'Narator', 'narrator1'], ['sidechar1', 'Sidechar 1', 'sidechar1'], ['sidechar2', 'Sidechar 2', 'sidechar2'], ['objek1', 'Objek 1', 'objek1'], ['objek2', 'Objek 2', 'objek2']]
      .map(([key, label, stem]) => ({ key, label, file: stem + '.glb', item: null }));
    const put = (key, label, it) => {
      let s = slots.find((x) => x.key === key);
      if (!s) slots.push(s = { key, label, file: '', item: null });
      s.file = it.file; s.item = it;
    };
    const rest = [];
    let nar = 0;
    for (const it of items || []) {
      const stem = stemOf(it.file);
      const m = /^(sidechar|objek)_?(\d+)$/.exec(stem);
      if (/^narr?ator/.test(stem) || /^narator\b/i.test(it.role || '')) { nar++; put(nar === 1 ? 'narator' : 'narator' + nar, nar === 1 ? 'Narator' : 'Narator ' + nar, it); }
      else if (m) put(m[1] + m[2], (m[1] === 'objek' ? 'Objek ' : 'Sidechar ') + m[2], it);
      else rest.push(it);
    }
    for (const it of rest) {
      const kind = OBJEK_RE.test(`${it.role || ''} ${it.shape || ''} ${stemOf(it.file)}`) ? 'objek' : 'sidechar';
      let n = 1;
      while (slots.some((s) => s.key === kind + n && s.item)) n++;
      put(kind + n, (kind === 'objek' ? 'Objek ' : 'Sidechar ') + n, it);
    }
    return slots;
  }
  // Keluarga ekstensi: slot boleh diisi ekstensi lain sekeluarga (png/jpg), tetapi narration.mp3 dan narration.srt tetap dua slot
  const FAMILIES = [['glb', 'gltf', 'vrm', 'pmx'], ['fbx', 'bvh'], ['mp3', 'wav', 'ogg', 'm4a'], ['srt', 'vtt'], ['png', 'jpg', 'jpeg', 'webp'], ['mp4'], ['ttf', 'otf']];
  const familyOf = (n) => { const e = String(n).split('.').pop().toLowerCase(); return FAMILIES.find((f) => f.indexOf(e) >= 0) || [e]; };
  const fitsSlot = (slot, name) => familyOf(slot.file) === familyOf(name) && stemOf(slot.file) === stemOf(name);
  // Semua slot form = persis butir di daftar kebutuhan aset (kecuali latar, yang punya aturan nama sendiri)
  function assetSlots(groups) {
    const g = groups || {};
    const models = modelSlots(g.model || []).filter((s) => s.item).map((s) => Object.assign(s, { group: 'model' }));
    const rest = [];
    for (const group of ['anim', 'audio', 'other']) for (const it of g[group] || []) {
      rest.push({ key: group + ':' + it.file, label: String(it.desc || '').replace(/^\s*(animasi|audio|subtitle|suara|gambar|video|font)\s*[:\-]\s*/i, '').trim() || it.file, file: it.file, item: it, group });
    }
    return models.concat(rest);
  }
  // Nama simpan file yang masuk ke sebuah slot: nama yang diminta proyek, ekstensi mengikuti file asli
  const slotFileName = (slot, orig) => baseName(slot.file).replace(/\.[^.]+$/, '') + '.' + String(orig).split('.').pop().toLowerCase();
  // roles = [{file, label, target, orig}]; files = isi kiriman ini (hanya perannya yang disebut)
  function roleText(roles, files) {
    const have = new Set((files || []).map((f) => baseName(f).replace(/\.info\.txt$/i, '').toLowerCase()));
    const list = (roles || []).filter((r) => have.has(r.file.toLowerCase()));
    if (!list.length) return '';
    return '\nPERAN FILE (dipilih pemilik di form, nama file sudah disesuaikan aplikasi):\n' +
      list.map((r) => `- ${r.file} = ${r.label}${r.orig && r.orig !== r.file ? ` (nama asli: ${r.orig})` : ''}${r.target && r.target !== r.file ? `; proyek meminta ${r.target}` : ''}`).join('\n') +
      '\nPakai tiap file sesuai peran ini. Nama di zip video harus sama dengan nama yang diminta KEBUTUHAN_ASET / kode proyek: kalau berbeda, pasang dengan nama yang diminta dan catat di aset_peta.json {"nama file terlampir": "public/..."}.';
  }

  // Cari isi teks yang dibutuhkan form dari zip hasil akhir: KEBUTUHAN_ASET, README, narasi. Tahan galat tiap entri.
  async function readAssetInfo(u8) {
    const ents = zipEntries(u8).filter((e) => !/\/$/.test(e.name));
    const pick = (re, ex) => ents.filter((e) => re.test(baseName(e.name)) && !(ex && ex.test(baseName(e.name)))).sort((a, b) => a.name.split('/').length - b.name.split('/').length || a.name.length - b.name.length);
    const txt = async (e) => { try { return new TextDecoder('utf-8').decode(await zipRead(u8, e)); } catch (_) { return ''; } };
    const needsE = pick(/^KEBUTUHAN_ASET.*\.txt$/i)[0];
    const readmeE = pick(/^README(\.md|\.txt)?$/i)[0];
    // Teks narasi untuk Fish Audio: narasi_fishaudio > narasi > narration > naskah > script (yang lebih spesifik menang)
    const narrRank = (n) => { n = baseName(n).toLowerCase(); return /fish/.test(n) ? 0 : /narasi/.test(n) ? 1 : /narrat/.test(n) ? 2 : /naskah/.test(n) ? 3 : 4; };
    const narrE = pick(/(narasi|narration|naskah|narrat|script).*\.txt$/i, /^(KEBUTUHAN|LANJUT|README)/i).sort((x, y) => narrRank(x.name) - narrRank(y.name))[0];
    const needs = needsE ? await txt(needsE) : '';
    const readme = readmeE ? await txt(readmeE) : '';
    const narr = narrE ? await txt(narrE) : '';
    const groups = parseAssetNeeds(needs, readme, ents.map((e) => e.name));
    for (const it of groups.model) Object.assign(it, describeModel(it));
    return {
      needs, readme, narrName: narrE ? baseName(narrE.name) : '', narr,
      needsName: needsE ? baseName(needsE.name) : '', readmeName: readmeE ? baseName(readmeE.name) : '',
      groups,
    };
  }
  // Tahap aset: tambahan di ujung rencana, melampirkan zip hasil akhir + file aset dari pemilik proyek.
  const ASSET_NOTE_MAX = 600;
  function assetStep(index, files, missing, note, n, roles) {
    const list = files.map((f) => '- ' + f).join('\n');
    const miss = (missing || []).length ? '\nAset wajib yang belum dikirim (pakai placeholder yang sudah ada, jangan dikarang): ' + missing.join(', ') + '.' : '';
    const nt = String(note || '').trim().slice(0, ASSET_NOTE_MAX);
    return {
      id: 's' + (index + 1),
      title: `Pasang aset ${n}`,
      instructions: `PASANG ASET dari pemilik proyek. Selain zip hasil akhir, chat ini melampirkan file aset berikut (nama file asli, jangan diganti):\n${list}${miss}\n` +
        'Pasang tiap file ke lokasi yang dibaca proyek sesuai KEBUTUHAN_ASET dan README di dalam zip (public/models, public/animations, public/audio, dst.). Gunakan skrip skill bila ada (mis. pasang_aset / build_project.py). ' +
        'Perbarui daftar KEBUTUHAN_ASET (aset yang sudah terpasang dicentang; yang masih kurang tetap ditulis) dan sinkronkan timing / subtitle bila narasi atau srt baru terpasang. Jangan mengubah hal lain.' +
        roleText(roles, files) +
        (nt ? `\nCatatan pemilik proyek: ${nt}` : ''),
      zip: stageName(index),
      revision: true,
      assets: files.slice(),
    };
  }

  // ---------- Lama unggah per MB ----------
  // rows = baris log satu sesi kirim. Lama = jumlah semua tahap unggah (pasang, sebelum dan sesudah kirim). Gagal / macet = bukan sampel.
  const UPLOAD_SAMPLES_MAX = 100;
  function uploadSample(rows) {
    const files = rows.filter((r) => r.ev === 'lampiran').pop();
    const mb = files ? (files.files || []).reduce((n, f) => n + (Number(f.mb) || 0), 0) : 0;
    const ends = rows.filter((r) => r.ev === 'unggah-selesai' && r.hasil !== 'sesi selesai');
    if (!mb || !ends.length || !rows.some((r) => r.ev === 'terkirim') || ends.some((r) => !/^(terpasang|selesai)$/.test(r.hasil))) return null;
    return { mb: Math.round(mb * 10) / 10, detik: ends.reduce((n, r) => n + (r.detik || 0), 0) };
  }
  function uploadRate(samples) {
    const list = samples || [];
    const mb = list.reduce((n, x) => n + x.mb, 0);
    return mb ? { perMb: list.reduce((n, x) => n + x.detik, 0) / mb, n: list.length } : null;
  }
  // Keadaan unggahan terakhir di log: { mb, jalan, detik }
  function uploadNow(rows, now) {
    let i = rows.length - 1;
    while (i >= 0 && rows[i].ev !== 'lampiran') i--;
    if (i < 0) return null;
    const after = rows.slice(i);
    const mb = (after[0].files || []).reduce((n, f) => n + (Number(f.mb) || 0), 0);
    let detik = 0, open = 0;
    for (const r of after) {
      if (r.ev === 'unggah-mulai') open = r.t;
      else if (r.ev === 'unggah-selesai' && r.hasil !== 'sesi selesai') { detik += r.detik || 0; open = 0; }
    }
    const over = after.some((r) => r.ev === 'result');
    if (open && !over) detik += Math.max(0, Math.round((now - open) / 1000));
    return { mb, detik, jalan: !over && (!!open || !after.some((r) => r.ev === 'terkirim')) };
  }

  const api = {
    uploadSample, uploadRate, uploadNow, UPLOAD_SAMPLES_MAX,
    ILLUS_RE, ILLUS_MIN_VIDEO, isIllusStep, illusVideos, illusText, LATAR_RE, latarText, renumber, shiroAddDirector, SHIRO_DIRECTOR_TITLE, addGateStep, installStep, zipEntries, zipRead, parseAssetNeeds, readAssetInfo, modelSlots, assetSlots, fitsSlot, familyOf, slotFileName, roleText, assetStep, assetGroup,
    normIdent, acctKeys, findDupAccount, dedupeAccounts,
    TYPES, typeInfo, needsPremium, isBaseType, canRevise, revisionStep, REVISION_MAX, FREE_LIMITS, limitsFor, attachRe, attachLimit, isAttach, DOC_FORM_DEFAULT, normDocForm, parseMargin, buildDocBrief,
    skillNameFromFile, skillVersionFromFile, skillVersionFromBytes, skillMetaFromBytes, parseSkillFrontmatter, cmpVersion, skillDecide, skillVerdict, SHIRO_MAX_ATTACH, SHIRO_MAX_SESSIONS, SHIRO_RESUME_MSG, classifyOutput, pickOutputs, parseHandoff, shiroPlan, shiroUpgrade, shiroSplitBuild, shiroAddScan, SHIRO_SCAN_TITLE, SHIRO_GROUPS, SHIRO_BUILD_TITLE, SHIRO_IDLE_MAX, SHIRO_SESSION_MS, shiroStartPrompt, shiroResumePrompt, shiroProgressText, shiroHint,
    timerTick, timerView, fmtDur, timeLines,
    safePath, safeName, extractBlocks, extractFiles, extractState, parsePlan, applySplit, buildPlanPrompt, buildSplitPrompt, buildStepPrompt,
    buildProgress, finalDocRe, slimZip, assetBatches, assetBatchStep, addAssetBatches, ASSET_BATCH_BYTES, UPLOAD_LIMIT_BYTES, LATAR_PAKAI_NOTE, packBySize, manyGlb, MODEL_FILE_RE, MODEL_BIN_RE, MODEL_SKIP_NOTE, pickAccount, measure, budgetHint, shouldStopStage, retryHint, STAGE_TRIES, isFormatBrief, hasTambahan, stageName, clampSteps, MODEL_RULES, MAX_STEPS, MAX_ATTACH,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RelayCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
