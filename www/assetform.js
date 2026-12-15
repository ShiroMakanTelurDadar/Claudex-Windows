// Form aset proyek Claudex vid, dua bentuk: "Input Model (sebelum zip dibuat)" saat proyek dijeda setelah tahap 1 (ctx.gate), dan
// "Pasang Model ke Zip (zip sudah jadi)" setelah proyek selesai (zip hasil akhir sudah ada).
//   1. Membaca zip hasil akhir di Out/: KEBUTUHAN_ASET*.txt dan README (lihat RelayCore.readAssetInfo) -> daftar aset yang dibutuhkan,
//      dikelompokkan Model 3D / Animasi / Suara dan Subtitle (butir tanpa "opsional" = wajib).
//   2. Pemilik proyek menambahkan file lewat "+ Tambahkan file"; file disimpan di <proyek>/Aset/ (belum dikirim).
//   3. Tombol kirim (➤) di kolom chat = submit(): file dipindah dan dilampirkan bersama zip hasil akhir sebagai tahap baru,
//      proyek langsung berjalan (Relay.addAssetStep). Tombol ▶ hanya untuk berhenti / melanjutkan.
// File tampilan murni: logika baca zip dan parser ada di relay-core.js.
(function () {
  'use strict';
  const RC = window.RelayCore;
  const R = () => window.Relay || null;
  const GB = () => (typeof P !== 'undefined' && P.GeckoBrowser) || null;

  const MAX_BYTES = 30 * 1024 * 1024;   // batas unggah claude.ai per file
  const MAX_LOCAL = 500 * 1024 * 1024;  // batas file asli yang disimpan di komputer (Windows)
  const MAX_FILES = 18;
  const SECTIONS = [
    { key: 'model', title: 'Model 3D', need: 'Model yang dibutuhkan', accept: '.glb,.gltf,.vrm,.pmx' },
    { key: 'anim', title: 'Animasi', need: 'Animasi yang dibutuhkan', accept: '.fbx,.bvh' },
    { key: 'audio', title: 'Suara dan Subtitle', need: 'File yang dibutuhkan', accept: '.mp3,.wav,.ogg,.m4a,.srt,.vtt' },
    { key: 'other', title: 'Gambar dan lainnya', need: 'File yang dibutuhkan', accept: '.png,.jpg,.jpeg,.webp,.mp4,.ttf,.otf', optionalSection: true },
  ];
  const LINKS = [
    ['Fish audio', 'mp3', 'https://fish.audio', 'fish.audio'],
    ['Minimax', 'mp3', 'https://www.minimax.io/audio', 'minimax.io/audio'],
    ['Turboscribe', 'srt', 'https://turboscribe.ai', 'turboscribe.ai'],
    ['Kapwing', 'srt', 'https://www.kapwing.com/subtitles', 'kapwing.com/subtitles'],
  ];

  // Peran model dari nama file: narrator = narator, sidechar = karakter pendukung manusia, objek = benda / binatang (objek1 = hypercar)
  const SLOT_RE = /^(narrator|sidechar|objek)(\d+)\.[a-z0-9]+$/i;
  const SLOT_HINT = 'Peran model: narrator = narator, sidechar = karakter pendukung manusia, objek = benda atau binatang (objek1 = hypercar hanya bila kotak lelucon hypercar dicentang). Masukkan model sesuai keterangan di samping nama file, jangan tertukar.';
  function itemLabel(it, hyperOn) {
    const m = SLOT_RE.exec(it.file);
    let d = it.desc || '';
    if (m) {
      const kind = m[1].toLowerCase(), n = parseInt(m[2], 10);
      if (kind === 'objek' && n === 1 && hyperOn) { if (!/hypercar/i.test(d)) d = d ? 'Hypercar, ' + d : 'Hypercar'; }
      else if (!d) d = kind === 'narrator' ? 'Narator' : kind === 'sidechar' ? `Karakter pendukung ${n}` : `Objek ${n}`;
    }
    return `${d ? d + ' ' : ''}[${it.file}]${it.optional ? ' (opsional)' : ''}`;
  }

  let cache = { key: '', node: null, api: null };

  const extOf = (n) => String(n || '').split('.').pop().toLowerCase();
  const fmtSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

  function openLink(url) {
    if (typeof openClaude === 'function') openClaude(url); else window.open(url, '_blank');
  }

  async function writeBytes(path, u8) {
    const fs = R().fs;
    const CH = 3 * 128 * 1024;
    if (!u8.length) { await fs.write(path, ''); return; }
    for (let off = 0; off < u8.length; off += CH) {
      const buf = u8.subarray(off, off + CH);
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      await fs.writeB64(path, btoa(bin), off > 0);
    }
  }

  async function readZipBytes(path) {
    const G = GB();
    const r = await G.projRead({ path, b64: true });
    if (!r || !r.exists) throw new Error('zip hasil akhir tidak ada');
    const bin = atob(r.content || '');
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  // Versi ringan hanya di Windows (file asli ditimpakan lagi saat Ekstrak, fitur yang hanya ada di sana)
  const canLighten = () => !!(window.AsetLite && GB() && GB().projExtract);

  // ctx = { name, zip, gate }
  function build(ctx) {
    const name = ctx.name;
    let info = null;          // hasil readAssetInfo, null = sedang dibaca
    let loadErr = '';
    let attached = [];        // [{path, size, light}] isi <proyek>/Aset/ (tingkat atas saja); light = yang dikirim menggantikan file asli
    let busy = false;
    let brief = '';           // In/brief.md, untuk menebak lelucon hypercar
    let hyper = null;         // pilihan kotak centang lelucon hypercar; null = otomatis (brief / daftar Claude)

    const root = el('div', { class: 'avf' });
    const body = el('div', { class: 'avbody' });
    const fileIn = el('input', { type: 'file', multiple: true, hidden: true });
    let pickKey = 'model';
    fileIn.addEventListener('change', async () => {
      const fl = Array.from(fileIn.files || []);
      fileIn.value = '';
      if (fl.length) await addFiles(fl);
    });

    async function refreshAttached() {
      const top = async (d) => { try { return (await R().fs.list(`${name}/${d}`)).filter((f) => f.path.indexOf('/') < 0); } catch (_) { return []; } };
      const light = await top('AsetRingan');
      attached = (await top('Aset')).map((f) => ({ path: f.path, size: f.size || 0, light: light.find((l) => l.path === f.path || l.path === f.path + '.info.txt') || null }));
      paint();
    }

    async function dropLight(file) {
      for (const p of [file, file + '.info.txt']) { try { await R().fs.del(`${name}/AsetRingan/${p}`); } catch (_) {} }
    }

    // File di atas batas unggah: buat versi ringan; kalau tidak bisa, tawarkan ringkasan teks ("inspeksi saja")
    async function makeLight(safe, file, u8) {
      let why = 'jenis file ini tidak bisa diringankan';
      if (/\.(glb|vrm)$/i.test(safe)) {
        toast(`Membuat versi ringan ${safe}...`, 4000);
        try {
          const r = await window.AsetLite.lighten(u8, window.AsetLite.canvasEncode, MAX_BYTES - 512 * 1024);
          await writeBytes(`${name}/AsetRingan/${safe}`, r.data);
          toast(`${safe}: ${fmtSize(file.size)} menjadi ${fmtSize(r.data.length)} (tekstur maks ${r.side}px). File asli tetap dipakai saat render.`, 7000);
          return true;
        } catch (e) { why = (e && e.message) || String(e); }
      }
      if (!confirm(`"${safe}" ${fmtSize(file.size)} tidak bisa diunggah: ${why}.\n\nKirim ringkasan teksnya saja (inspeksi saja)? File asli tetap disimpan dan dipasang saat Ekstrak.`)) return false;
      await R().fs.write(`${name}/AsetRingan/${safe}.info.txt`, window.AsetLite.summary(safe, file.size, /\.(glb|vrm)$/i.test(safe) ? u8 : null));
      return true;
    }

    async function addFiles(files) {
      for (const f of files) {
        const ext = extOf(f.name);
        if (!/^(glb|gltf|vrm|pmx|fbx|bvh|mp3|wav|ogg|m4a|srt|vtt|png|jpe?g|webp|mp4|ttf|otf)$/.test(ext)) { toast(`"${f.name}": jenis file tidak dikenal untuk aset video.`, 5000); continue; }
        const big = f.size > MAX_BYTES;
        if (big && (!canLighten() || f.size > MAX_LOCAL)) { toast(`"${f.name}" ${fmtSize(f.size)}: terlalu besar (maks ${canLighten() ? '500' : '30'} MB per file).`, 6000); continue; }
        const safe = RC.safePath(f.name);
        if (!safe || safe.indexOf('/') >= 0) { toast(`Nama file "${f.name}" tidak valid. Ganti namanya (tanpa karakter khusus).`, 6000); continue; }
        if (!attached.some((a) => a.path === safe) && attached.length >= MAX_FILES) { toast(`Maksimal ${MAX_FILES} file per kiriman.`, 5000); break; }
        try {
          const u8 = new Uint8Array(await f.arrayBuffer());
          await dropLight(safe);
          if (big && !(await makeLight(safe, f, u8))) continue;
          await writeBytes(`${name}/Aset/${safe}`, u8);
        } catch (e) { toast(`Gagal menyimpan "${f.name}": ${(e && e.message) || e}`, 6000); continue; }
        await refreshAttached();
      }
    }

    async function removeFile(path) {
      try { await R().fs.del(`${name}/Aset/${path}`); } catch (_) {}
      await dropLight(path);
      await refreshAttached();
    }

    async function downloadNarr() {
      if (!info || !info.narrName) return;
      try {
        await R().fs.write(`${name}/State/${info.narrName}`, info.narr);
        const x = GB();
        if (!x || !x.projExport) throw new Error('fitur simpan tidak tersedia');
        const res = await x.projExport({ path: `${name}/State/${info.narrName}`, name: `${name}__${info.narrName}`, folder: name });
        toast('Tersimpan di ' + ((res && res.where) || 'folder Download'), 6000);
        if (res && res.uri && x.openExported) { try { await x.openExported({ uri: res.uri, mode: 'send' }); } catch (_) {} }
      } catch (e) { toast('Gagal menyimpan narasi: ' + ((e && e.message) || e), 6000); }
    }

    const has = (file) => attached.some((a) => a.path.toLowerCase() === file.toLowerCase());

    // ---- Lelucon hypercar: objek1.glb = hypercar hanya bila dicentang; selain itu objek pertama mulai dari objek1.glb
    const objNum = (f) => { const m = /^objek(\d+)\./i.exec(f); return m ? parseInt(m[1], 10) : 0; };
    const isCarItem = (it) => objNum(it.file) > 0 && /hypercar/i.test(it.desc || '');
    const baseModels = () => (info && info.groups && info.groups.model) || [];
    const autoHyper = () => RC.wantsHypercar(brief) || baseModels().some(isCarItem);
    const isHyper = () => (hyper === null ? autoHyper() : hyper);
    function modelList() {
      const base = baseModels();
      const on = isHyper();
      const car = base.find(isCarItem);
      const objs = base.filter((it) => objNum(it.file) > 0 && it !== car).sort((a, b) => objNum(a.file) - objNum(b.file));
      const out = base.filter((it) => objNum(it.file) === 0);
      if (on) out.push({ file: 'objek1.' + (car ? extOf(car.file) : 'glb'), desc: (car && car.desc) || 'Hypercar (lelucon)', optional: false });
      objs.forEach((it, i) => out.push({ file: `objek${i + (on ? 2 : 1)}.${extOf(it.file)}`, desc: it.desc, optional: it.optional }));
      return out;
    }
    function setHyper(v) {
      hyper = v;
      try { R().fs.write(`${name}/State/gag_hypercar.txt`, v ? '1' : '0'); } catch (_) {}
      paint();
    }
    function hyperBox() {
      const on = isHyper();
      const inp = el('input', { type: 'checkbox', 'aria-label': 'Tambahkan lelucon hypercar' });
      inp.checked = on;
      inp.addEventListener('change', () => setHyper(inp.checked));
      return el('div', { class: 'avneed' },
        el('label', { class: 'avline', style: 'cursor:pointer;gap:8px;align-items:center' }, inp,
          el('span', { class: 'avtxt', text: 'Tambahkan lelucon hypercar (wajib unggah model hypercar, nama file objek1.glb)' })),
        el('div', { class: 'avnone', text: on ? 'Dicentang: objek1.glb wajib berisi model hypercar.' : 'Tidak dicentang: tanpa lelucon hypercar. objek1.glb boleh diisi objek lain sesuai daftar.' }));
    }

    function sectionNode(sec) {
      const items = info && info.groups ? (sec.key === 'model' ? modelList() : info.groups[sec.key]) : [];
      const mine = attached.filter((a) => RC.assetGroup(a.path) === sec.key);
      if (sec.optionalSection && !items.length && !mine.length) return null;
      const add = el('div', { class: 'avadd' },
        el('button', { type: 'button', class: 'avplus', text: '+', 'aria-label': `Tambahkan file ${sec.title}`, onclick: () => { pickKey = sec.key; fileIn.accept = sec.accept; fileIn.click(); } }),
        el('button', { type: 'button', class: 'avaddt', text: 'Tambahkan file', onclick: () => { pickKey = sec.key; fileIn.accept = sec.accept; fileIn.click(); } }),
      );
      const need = items.length
        ? el('div', { class: 'avneed' }, ...items.map((it) => el('div', { class: `avline${has(it.file) ? ' ok' : ''}` },
          el('span', { class: 'avmark', text: has(it.file) ? '✓' : '•' }),
          el('span', { class: 'avtxt', text: itemLabel(it, sec.key === 'model' && isHyper()) }))))
        : el('div', { class: 'avnone', text: info ? 'Tidak ada daftar untuk bagian ini.' : 'Membaca zip proyek...' });
      const chips = mine.length
        ? el('div', { class: 'avfiles' }, ...mine.map((a) => el('div', { class: 'avchip' },
          el('span', { class: 'avcn', text: a.path, title: a.path }),
          el('span', { class: 'avcs', text: (a.size ? fmtSize(a.size) : '') + (a.light ? (/\.info\.txt$/.test(a.light.path) ? ' · ringkasan saja' : ` · dikirim ${fmtSize(a.light.size || 0)}`) : '') }),
          el('button', { type: 'button', class: 'cfbtn', text: '✕', 'aria-label': `Hapus ${a.path}`, onclick: () => removeFile(a.path) }))))
        : null;
      if (need && items.some((it) => SLOT_RE.test(it.file))) need.append(el('div', { class: 'avnone', text: SLOT_HINT }));
      const kids = [el('div', { class: 'avh2', text: sec.title }),
        el('div', { class: 'avbox' }, add, sec.key === 'model' && info ? hyperBox() : null, el('div', { class: 'avl', text: sec.need }), need, chips)];
      if (sec.key === 'audio') {
        if (info && info.narrName) kids[1].append(el('div', { class: 'avnarr' }, el('span', { class: 'avnn', text: `File ${info.narrName}` }), el('button', { type: 'button', class: 'avdl', text: 'Unduh', onclick: downloadNarr })));
        kids[1].append(el('div', { class: 'avl', text: 'link web' }),
          el('div', { class: 'avlinks' }, ...LINKS.map(([t, f, url, shown]) => el('div', { class: 'avlk' },
            el('span', { text: `${t} [${f}] : ` }),
            el('a', { href: url, target: '_blank', rel: 'noopener', text: shown, onclick: (e) => { e.preventDefault(); openLink(url); } })))));
      }
      return el('div', { class: 'avsec' }, ...kids);
    }

    function paint() {
      // Dua bentuk form yang sama-sama bernama Asset Video: judul dan keterangan singkat membedakannya
      const T = ctx.gate
        ? ['Input Model (sebelum zip dibuat)', 'Proyek dijeda sebelum kode video dibuat. Unggah model, narasi (mp3), dan subtitle (srt) di sini. Setelah dikirim, Claude menulis kode proyek lalu membuat zip.']
        : ['Pasang Model ke Zip (zip sudah jadi)', 'Zip proyek sudah selesai. Tambahkan model atau file yang kurang, lalu Claude memasangnya ke zip. Model besar ditimpa file aslinya saat Ekstrak.'];
      const kids = [el('div', { class: 'avh1', text: T[0] }), el('div', { class: 'avnone', text: T[1] })];
      if (loadErr) kids.push(el('div', { class: 'avwarn', text: loadErr }));
      if (info && !info.needsName && !info.readmeName) kids.push(el('div', { class: 'avwarn', text: 'KEBUTUHAN_ASET dan README tidak ditemukan di zip hasil akhir. Tambahkan aset yang kamu punya, lalu kirim.' }));
      const g = info && info.groups;
      const any = g && (g.model.length + g.anim.length + g.audio.length + g.other.length) > 0;
      if (info && !any && info.needs) kids.push(el('div', { class: 'avwarn', text: 'Daftar aset tidak terbaca otomatis. Isi file kebutuhan:' }), el('pre', { class: 'avraw', text: info.needs.slice(0, 2500) }));
      for (const sec of SECTIONS) { const n = sectionNode(sec); if (n) kids.push(n); }
      kids.push(fileIn);
      if (ctx.gate) kids.push(el('button', { type: 'button', class: 'btn-g rb', text: 'Lanjut tanpa aset', onclick: () => skip() }));
      const m = missing();
      kids.push(el('div', { class: 'avfoot', text: attached.length
        ? `${attached.length} file siap dikirim${m.length ? ` · belum ada (wajib): ${m.join(', ')}` : ''}. Ketuk ➤ di bawah untuk mengirim dan memulai.`
        : ctx.gate ? 'Proyek dijeda. Unduh narasi, buat mp3 dan srt, tambahkan aset, lalu ketuk ➤ di bawah.' : 'Tambahkan file aset, lalu ketuk ➤ di bawah. Proyek langsung berjalan.' }));
      body.replaceChildren(...kids);
    }

    // Butir wajib (tidak opsional) yang belum ada filenya
    function missing() {
      const g = info && info.groups;
      if (!g) return [];
      const out = [];
      for (const k of Object.keys(g)) for (const it of (k === 'model' ? modelList() : g[k])) if (!it.optional && !has(it.file)) out.push(it.file);
      return out;
    }

    async function skip() {
      if (busy) return;
      busy = true;
      try { await R().addGateAssets(name, { skip: true }); } catch (e) { toast('Gagal melanjutkan: ' + ((e && e.message) || e), 7000); }
      finally { busy = false; }
    }

    async function submit(note) {
      if (busy) return false;
      if (!R() || !R().addAssetStep) { toast('Fitur ini butuh aplikasi versi terbaru.'); return false; }
      await refreshAttached();
      if (!attached.length) { toast('Tambahkan file aset dulu lewat tombol +.', 5000); return false; }
      busy = true;
      try {
        const ok = await R()[ctx.gate ? 'addGateAssets' : 'addAssetStep'](name, { files: attached.map((a) => a.path), missing: missing(), note: note || '', roles: info && info.groups ? { hypercar: isHyper(), slots: modelList().map((it) => ({ file: it.file, desc: it.desc })) } : null });
        return !!ok;
      } catch (e) { toast('Gagal mengirim aset: ' + ((e && e.message) || e), 7000); return false; }
      finally { busy = false; }
    }

    root.append(body);
    paint();
    refreshAttached();
    (async () => {
      try { brief = (await R().fs.read(`${name}/In/brief.md`)) || ''; } catch (_) { brief = ''; }
      try { const g = ((await R().fs.read(`${name}/State/gag_hypercar.txt`)) || '').trim(); if (g === '1' || g === '0') hyper = g === '1'; } catch (_) {}
      try {
        info = await RC.readAssetInfo(await readZipBytes(`${name}/Out/${ctx.zip}`));
      } catch (e) { loadErr = 'Zip hasil akhir tidak bisa dibaca: ' + ((e && e.message) || e); info = { groups: { model: [], anim: [], audio: [], other: [] }, needs: '', readme: '', narr: '', narrName: '', needsName: 'x', readmeName: 'x' }; }
      paint();
    })();
    return { root, submit, count: () => attached.length };
  }

  // Satu form per proyek + zip hasil akhir (key berubah kalau ada tahap baru), supaya pilihan file tidak hilang saat kolom chat digambar ulang
  function node(ctx) {
    const key = `${ctx.name}|${ctx.zip}|${ctx.gate ? 1 : 0}`;
    if (!cache.node || cache.key !== key) {
      const b = build(ctx);
      cache = { key, node: b.root, api: b };
    }
    return cache.node;
  }
  function submit(name, note) { return cache.api && cache.key.indexOf(name + '|') === 0 ? cache.api.submit(note) : Promise.resolve(false); }
  function reset() { cache = { key: '', node: null, api: null }; }

  window.AssetForm = { node, submit, reset };
})();
