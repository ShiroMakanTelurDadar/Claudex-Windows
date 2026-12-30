// Form "Asset Video" untuk proyek Claudex vid. Tampil di kolom chat SETELAH proyek selesai (zip hasil akhir sudah ada).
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
    { key: 'latar', title: 'Latar tempat', need: 'Model tempat (.glb) dan screenshot bagian yang jadi latar (boleh dilingkari). Catatan posisi bisa ditulis di kolom chat.', accept: '.glb,.png,.jpg,.jpeg,.webp' },
    { key: 'anim', title: 'Animasi', need: 'Animasi yang dibutuhkan', accept: '.fbx,.bvh' },
    { key: 'audio', title: 'Suara dan Subtitle', need: 'File yang dibutuhkan', accept: '.mp3,.wav,.ogg,.m4a,.srt,.vtt' },
    { key: 'other', title: 'Gambar dan lainnya', need: 'File yang dibutuhkan', accept: '.png,.jpg,.jpeg,.webp,.mp4,.ttf,.otf', optionalSection: true },
  ];
  const LINKS = [
    ['Fish audio', 'mp3', 'https://fish.audio', 'fish.audio'],
    ['Minimax', 'mp3', 'https://www.minimax.io/audio', 'minimax.io/audio'],
  ];

  let cache = { key: '', node: null, api: null };

  // "MODEL 3D: Kasir burger" -> "Kasir burger" (judul bagian di form sudah menyebut jenisnya)
  const tidyDesc = (d) => String(d).replace(/^\s*(model\s*3d|animasi|audio|subtitle|suara)\s*[:\-]\s*/i, '').trim();
  const extOf = (n) => String(n || '').split('.').pop().toLowerCase();
  const fmtSize = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

  function openLink(url) {
    if (typeof openClaude === 'function') openClaude(url); else window.open(url, '_blank');
  }

  // Nama file latar diseragamkan supaya skill mengenalinya: latar1.glb, latar1_lihat.png, latar1_lihat2.png, ...
  function latarName(file, taken) {
    const ext = extOf(file);
    if (ext === 'glb') return 'latar1.glb';
    if (!/^(png|jpe?g|webp)$/.test(ext)) return '';
    let n = 1, out = `latar1_lihat.${ext}`;
    while (taken.indexOf(out) >= 0) out = `latar1_lihat${++n}.${ext}`;
    return out;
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
    let origNames = {};       // {nama simpan: nama asli} untuk model yang masuk lewat slot peran
    const PERAN = `${name}/State/model_peran.json`;

    const root = el('div', { class: 'avf' });
    const body = el('div', { class: 'avbody' });
    const fileIn = el('input', { type: 'file', multiple: true, hidden: true });
    let pickKey = 'model';
    let pickSlot = null;
    fileIn.addEventListener('change', async () => {
      const fl = Array.from(fileIn.files || []);
      fileIn.value = '';
      if (fl.length) await addFiles(fl, pickKey, pickSlot);
    });

    async function refreshAttached() {
      const top = async (d) => { try { return (await R().fs.list(`${name}/${d}`)).filter((f) => f.path.indexOf('/') < 0); } catch (_) { return []; } };
      try { origNames = JSON.parse(await R().fs.read(PERAN)) || {}; } catch (_) { origNames = {}; }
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

    const slots = () => RC.assetSlots(info && info.groups);
    const inSlot = (slot) => attached.filter((a) => RC.assetGroup(a.path) !== 'latar' && RC.fitsSlot(slot, a.path));

    async function addFiles(files, key, slot) {
      for (let f of files) {
        if (key === 'latar') {
          const n = latarName(f.name, attached.map((a) => a.path));
          if (!n) { toast(`"${f.name}": latar hanya menerima .glb atau gambar.`, 5000); continue; }
          f = new File([f], n);
        }
        const orig = f.name;
        if (slot) {
          const fam = RC.familyOf(slot.file);
          if (fam.indexOf(extOf(f.name)) < 0) { toast(`"${f.name}": slot ${slot.label} hanya menerima .${fam.join(', .')}.`, 5000); continue; }
          // Nama sudah sesuai daftar kebutuhan: tidak diubah
          if (f.name.toLowerCase() !== slot.file.toLowerCase()) f = new File([f], RC.slotFileName(slot, f.name));
        }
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
          if (slot) {
            // Satu slot satu file: file lama dengan ekstensi lain dibuang
            for (const a of inSlot(slot)) if (a.path !== safe) { try { await R().fs.del(`${name}/Aset/${a.path}`); } catch (_) {} await dropLight(a.path); }
            origNames[safe] = orig;
            await R().fs.write(PERAN, JSON.stringify(origNames));
          }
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

    // Tool narasi: sekali unduh, dipakai untuk semua proyek (karena itu namanya tanpa nama proyek)
    async function downloadTool() {
      try {
        const x = GB();
        if (!x || !x.projExport || !window.NARASI_TOOL_ZIP) throw new Error('fitur simpan tidak tersedia');
        await R().fs.writeB64(`${name}/State/narasi_tool.zip`, window.NARASI_TOOL_ZIP, false);
        const res = await x.projExport({ path: `${name}/State/narasi_tool.zip`, name: 'narasi_tool.zip', folder: '' });
        toast('Tersimpan di ' + ((res && res.where) || 'folder Download'), 6000);
        if (res && res.uri && x.openExported) { try { await x.openExported({ uri: res.uri, mode: 'send' }); } catch (_) {} }
      } catch (e) { toast('Gagal menyimpan tool narasi: ' + ((e && e.message) || e), 6000); }
    }

    // Windows: dialog pilih file langsung terbuka di folder tool narasi. Selain itu pakai pemilih file biasa.
    const canPickNarasi = () => !!(window.Capacitor && window.Capacitor.getPlatform() === 'electron' && GB() && GB().pickNarasi);

    async function pickNarasi(slot) {
      try {
        const r = await GB().pickNarasi({});
        const fl = ((r && r.files) || []).map((f) => new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name));
        if (!slot) { if (fl.length) await addFiles(fl, 'audio'); return; }
        // File pertama yang jenisnya cocok masuk slot ini; jenis lain (mis. srt ikut terpilih) masuk slotnya sendiri
        const used = new Set();
        for (const s of [slot, ...slots().filter((x) => x.group === 'audio' && !inSlot(x).length)]) {
          const file = fl.find((x) => !used.has(x) && RC.familyOf(s.file).indexOf(extOf(x.name)) >= 0 && (s === slot || RC.familyOf(s.file) !== RC.familyOf(slot.file)));
          if (file) { used.add(file); await addFiles([file], 'audio', s); }
        }
        if (fl.length && !used.size) toast('Tidak ada file yang cocok untuk slot ini.', 5000);
      } catch (e) { toast('Gagal membuka file: ' + ((e && e.message) || e), 6000); }
    }

    // Model cocok menurut nama tanpa ekstensi (slot boleh diisi .vrm walau daftar menulis .glb)
    const has = (file) => attached.some((a) => a.path.toLowerCase() === file.toLowerCase() ||
      (RC.assetGroup(file) !== 'latar' && RC.fitsSlot({ file }, a.path)));

    const chip = (a) => el('div', { class: 'avchip' },
      el('span', { class: 'avcn', text: a.path, title: origNames[a.path] || a.path }),
      el('span', { class: 'avcs', text: (a.size ? fmtSize(a.size) : '') + (a.light ? (/\.info\.txt$/.test(a.light.path) ? ' · ringkasan saja' : ` · dikirim ${fmtSize(a.light.size || 0)}`) : '') }),
      el('button', { type: 'button', class: 'cfbtn', text: '✕', 'aria-label': `Hapus ${a.path}`, onclick: () => removeFile(a.path) }));

    function slotNode(slot) {
      const mine = inSlot(slot), it = slot.item;
      const pick = () => {
        if (slot.group === 'audio' && canPickNarasi()) { pickNarasi(slot); return; }
        pickKey = slot.group; pickSlot = slot; fileIn.accept = RC.familyOf(slot.file).map((e) => '.' + e).join(','); fileIn.click();
      };
      return el('div', { class: 'avslot' },
        el('div', { class: `avslothead${mine.length ? ' ok' : ''}` },
          el('div', { class: 'avtxt' },
            el('div', { class: 'avrole', text: `${mine.length ? '✓ ' : ''}${slot.label}${it && !it.optional ? '' : ' (opsional)'}` }),
            it && it.role !== slot.label ? el('div', { class: 'avshape', text: it.role }) : null,
            it && it.shape ? el('div', { class: 'avshape', text: `Bentuk: ${it.shape}` }) : null,
            el('div', { class: 'avfile', text: `[${slot.file}]${it && it.scene ? ' muncul di ' + it.scene : ''}` })),
          el('button', { type: 'button', class: 'avplus', text: '+', title: `Pilih file ${slot.label}`, 'aria-label': `Pilih file ${slot.label}`, onclick: pick })),
        ...mine.map(chip));
    }

    function sectionNode(sec) {
      const items = info && info.groups ? info.groups[sec.key] : [];
      const mine = attached.filter((a) => RC.assetGroup(a.path) === sec.key);
      if (sec.optionalSection && !items.length && !mine.length) return null;
      // Daftar kebutuhan terbaca: satu kolom per file yang diminta, tanpa kolom tambahan
      const own = sec.key === 'latar' ? [] : slots().filter((s) => s.group === sec.key);
      // Daftar terbaca dan tidak meminta model / animasi: bagiannya disembunyikan. Daftar tidak terbaca: tombol + tetap ada.
      const listed = slots().length > 0;
      if (info && listed && (sec.key === 'model' || sec.key === 'anim') && !own.length && !mine.length) return null;
      const loose = mine.filter((x) => !slots().some((s) => inSlot(s).includes(x)));
      const need = sec.key === 'latar' && !items.length ? null : items.length && sec.key === 'latar'
        ? el('div', { class: 'avneed' }, ...items.map((it) => el('div', { class: `avline${has(it.file) ? ' ok' : ''}` },
          el('span', { class: 'avmark', text: has(it.file) ? '✓' : '•' }),
          el('span', { class: 'avtxt', text: `${it.desc ? tidyDesc(it.desc) + ' ' : ''}[${it.file}]${it.optional ? ' (opsional)' : ''}` }))))
        : own.length ? el('div', { class: 'avneed' }, ...own.map(slotNode))
          : el('div', { class: 'avnone', text: info ? 'Tidak ada daftar untuk bagian ini.' : 'Membaca zip proyek...' });
      const rest = own.length ? loose : mine;
      const chips = rest.length ? el('div', { class: 'avfiles' }, ...rest.map(chip)) : null;
      // Tombol + di samping judul bagian (kecil, tidak memakan baris sendiri)
      const pick = () => {
        if (sec.key === 'audio' && canPickNarasi()) { pickNarasi(); return; }
        pickKey = sec.key; pickSlot = null; fileIn.accept = sec.accept; fileIn.click();
      };
      const head = el('div', { class: 'avhead' },
        el('div', { class: 'avh2', text: sec.title }),
        own.length ? null : el('button', { type: 'button', class: 'avplus', text: '+', title: 'Tambahkan file', 'aria-label': `Tambahkan file ${sec.title}`, onclick: pick }));
      const kids = [head, el('div', { class: 'avbox' }, el('div', { class: 'avl', text: own.length ? 'Pilih file sesuai kolomnya. Nama file disesuaikan otomatis.' : sec.need }), need, chips)];
      if (sec.key === 'audio') {
        if (info && info.narrName) kids[1].append(el('div', { class: 'avnarr' }, el('span', { class: 'avnn', text: `File ${info.narrName}` }), el('button', { type: 'button', class: 'avdl', text: 'Unduh', onclick: downloadNarr })));
        kids[1].append(el('div', { class: 'avnarr' }, el('span', { class: 'avnn', text: 'File narasi_tool.zip' }), el('button', { type: 'button', class: 'avdl', text: 'Unduh', onclick: downloadTool })));
        kids[1].append(el('div', { class: 'avl', text: 'link web' }),
          el('div', { class: 'avlinks' }, ...LINKS.map(([t, f, url, shown]) => el('div', { class: 'avlk' },
            el('span', { text: `${t} [${f}] : ` }),
            el('a', { href: url, target: '_blank', rel: 'noopener', text: shown, onclick: (e) => { e.preventDefault(); openLink(url); } })))));
      }
      return el('div', { class: 'avsec' }, ...kids);
    }

    function paint() {
      const kids = [el('div', { class: 'avh1', text: 'Asset Video' })];
      if (loadErr) kids.push(el('div', { class: 'avwarn', text: loadErr }));
      if (info && !info.needsName && !info.readmeName) kids.push(el('div', { class: 'avwarn', text: 'KEBUTUHAN_ASET dan README tidak ditemukan di zip hasil akhir. Tambahkan aset yang kamu punya, lalu kirim.' }));
      const g = info && info.groups;
      const any = g && (g.model.length + g.latar.length + g.anim.length + g.audio.length + g.other.length) > 0;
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
      for (const k of Object.keys(g)) for (const it of g[k]) if (!it.optional && !has(it.file)) out.push(it.file);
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
      const roles = [];
      for (const s of slots()) for (const x of inSlot(s)) roles.push({ file: x.path, label: s.group === 'model' && s.item.role !== s.label ? `${s.label}: ${s.item.role}` : s.label, target: s.file, orig: origNames[x.path] || x.path });
      busy = true;
      try {
        const ok = await R()[ctx.gate ? 'addGateAssets' : 'addAssetStep'](name, { files: attached.map((a) => a.path), missing: missing(), note: note || '', roles });
        return !!ok;
      } catch (e) { toast('Gagal mengirim aset: ' + ((e && e.message) || e), 7000); return false; }
      finally { busy = false; }
    }

    root.append(body);
    paint();
    refreshAttached();
    (async () => {
      try {
        info = await RC.readAssetInfo(await readZipBytes(`${name}/Out/${ctx.zip}`));
      } catch (e) { loadErr = 'Zip hasil akhir tidak bisa dibaca: ' + ((e && e.message) || e); info = { groups: { model: [], latar: [], anim: [], audio: [], other: [] }, needs: '', readme: '', narr: '', narrName: '', needsName: 'x', readmeName: 'x' }; }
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

  // Proyek belum selesai dan sedang tidak berjalan: kirim / ganti screenshot latar tanpa menunggu selesai
  function latarButton(name, noteOf) {
    const input = el('input', { type: 'file', multiple: true, hidden: true, accept: '.glb,.png,.jpg,.jpeg,.webp' });
    input.addEventListener('change', async () => {
      const list = Array.from(input.files || []);
      input.value = '';
      try {
        const taken = [];
        for (const f of list) {
          const n = latarName(f.name, taken);
          if (!n) { toast(`"${f.name}": latar hanya menerima .glb atau gambar.`, 5000); continue; }
          if (f.size > MAX_BYTES) { toast(`"${f.name}" di atas 30 MB. Perkecil dulu.`, 6000); continue; }
          await writeBytes(`${name}/Aset/${n}`, new Uint8Array(await f.arrayBuffer()));
          taken.push(n);
        }
        if (taken.length) await R().setLatar(name, { files: taken, note: noteOf() });
      } catch (e) { toast('Gagal mengirim latar: ' + ((e && e.message) || e), 7000); }
    });
    return el('div', { class: 'avf' }, el('button', { type: 'button', class: 'btn-g rb', text: 'Ubah latar (screenshot)', onclick: () => input.click() }), input);
  }

  window.AssetForm = { node, submit, reset, latarButton };
})();
