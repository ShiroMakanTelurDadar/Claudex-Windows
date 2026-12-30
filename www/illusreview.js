// Persetujuan contoh ilustrasi (Claudex vid). Tampil di kolom chat saat status proyek "waiting_review".
//   Video + gambar dibaca dari <proyek>/Out/ilustrasi/ dan bisa langsung dilihat / diputar.
//   Setujui = Relay.approveIllus (lanjut ke tahap berikutnya). Revisi = teks dan gambar (keduanya opsional) lalu Relay.reviseIllus.
// File tampilan murni: keadaan dan alur ada di relay.js.
(function () {
  'use strict';
  const R = () => window.Relay || null;
  const GB = () => (typeof P !== 'undefined' && P.GeckoBrowser) || null;
  const MIME = { mp4: 'video/mp4', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
  const MAX_IMG = 5, MAX_IMG_BYTES = 10 * 1024 * 1024;
  const extOf = (n) => String(n || '').split('.').pop().toLowerCase();

  // Satu panel per proyek + ronde, supaya video dan isian revisi tidak hilang saat kolom chat digambar ulang
  let cache = { key: '', built: null, urls: [] };

  async function blobUrl(path, urls) {
    const r = await GB().projRead({ path, b64: true });
    if (!r || !r.exists) throw new Error('file tidak ada: ' + path.split('/').pop());
    const bin = atob(r.content || '');
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([u8], { type: MIME[extOf(path)] || 'application/octet-stream' }));
    urls.push(url);
    return url;
  }

  function zoom(url, label) {
    const m = R().modal(el('img', { src: url, alt: label }), el('button', { type: 'button', class: 'btn sm rb', text: 'Tutup', onclick: () => m.remove() }));
    m.classList.add('ilvzoom');
  }

  async function items(name, files, urls) {
    const videos = files.filter((f) => extOf(f) === 'mp4');
    const images = files.filter((f) => extOf(f) !== 'mp4');
    const stem = (f) => f.replace(/\.[^.]+$/, '');
    const groups = Array.from(new Set(videos.concat(images).map(stem)));
    const out = [];
    for (const [i, g] of groups.entries()) {
      const v = videos.find((f) => stem(f) === g), p = images.find((f) => stem(f) === g);
      const label = v ? `Ilustrasi ${i + 1}` : 'Gambar';
      const box = el('div', { class: 'ilvitem' }, el('div', { class: 'ilvcap', text: label }));
      const img = p ? await blobUrl(`${name}/Out/ilustrasi/${p}`, urls) : '';
      if (v) {
        const video = el('video', { src: await blobUrl(`${name}/Out/ilustrasi/${v}`, urls), controls: true, playsinline: true, preload: 'metadata', 'aria-label': label });
        video.muted = true; video.loop = true;
        if (img) video.poster = img;
        else {
          // Tanpa gambar sampul, frame pertama sering masih kosong (benda belum masuk): tampilkan frame belakang, putar tetap dari awal
          video.addEventListener('loadedmetadata', () => { video.currentTime = Math.min(2.5, video.duration || 0); }, { once: true });
          video.addEventListener('play', () => { video.currentTime = 0; }, { once: true });
        }
        box.append(video);
      }
      if (img) box.append(el('img', { src: img, alt: `Gambar ${label}`, onclick: () => zoom(img, label) }));
      out.push(box);
    }
    return out;
  }

  async function build(name, job, urls) {
    const files = (job.illus && job.illus.files) || [];
    const picked = [];   // gambar revisi: { file, url }
    let busy = false;

    const ta = el('textarea', { class: 'cinput', rows: '3', maxlength: String(window.RelayCore.REVISION_MAX), placeholder: 'Apa yang mau diubah? (boleh dikosongkan)', 'aria-label': 'Catatan revisi' });
    const thumbs = el('div', { class: 'ilvthumbs' });
    const fileIn = el('input', { type: 'file', multiple: true, hidden: true, accept: '.png,.jpg,.jpeg,.webp' });

    function paintThumbs() {
      thumbs.replaceChildren(...picked.map((p, i) => el('div', { class: 'ilvthumb' },
        el('img', { src: p.url, alt: p.file.name }),
        el('button', { type: 'button', class: 'cfbtn', text: '✕', 'aria-label': `Hapus ${p.file.name}`, onclick: () => { URL.revokeObjectURL(p.url); picked.splice(i, 1); paintThumbs(); } }))));
    }
    fileIn.addEventListener('change', () => {
      for (const f of Array.from(fileIn.files || [])) {
        if (!/^(png|jpe?g|webp)$/.test(extOf(f.name))) { toast(`"${f.name}": hanya gambar PNG, JPG, atau WEBP.`, 5000); continue; }
        if (f.size > MAX_IMG_BYTES) { toast(`"${f.name}" di atas 10 MB.`, 5000); continue; }
        if (picked.length >= MAX_IMG) { toast(`Maksimal ${MAX_IMG} gambar revisi.`, 5000); break; }
        const url = URL.createObjectURL(f);
        urls.push(url);
        picked.push({ file: f, url });
      }
      fileIn.value = '';
      paintThumbs();
    });

    async function act(fn) {
      if (busy) return;
      busy = true;
      try { await fn(); } catch (e) { toast('Gagal: ' + ((e && e.message) || e), 7000); }
      finally { busy = false; }
    }
    const approve = () => act(() => R().approveIllus(name));
    const send = () => act(async () => {
      const images = [];
      for (const p of picked) images.push({ ext: extOf(p.file.name), data: new Uint8Array(await p.file.arrayBuffer()) });
      await R().reviseIllus(name, ta.value, images);
    });

    const rev = el('div', { class: 'ilvrev', hidden: true },
      ta, thumbs, fileIn,
      el('div', { class: 'ilvbtns' },
        el('button', { type: 'button', class: 'btn-g rb', text: '+ Gambar', onclick: () => fileIn.click() }),
        el('button', { type: 'button', class: 'btn sm rb', text: '➤ Kirim revisi', onclick: send }),
        el('button', { type: 'button', class: 'btn-g rb', text: 'Batal', onclick: () => { rev.hidden = true; main.hidden = false; } })));
    const main = el('div', { class: 'ilvbtns' },
      el('button', { type: 'button', class: 'btn sm rb', text: '✓ Setujui', onclick: approve }),
      el('button', { type: 'button', class: 'btn-g rb', text: '✎ Revisi', onclick: () => { main.hidden = true; rev.hidden = false; ta.focus(); } }));

    return el('div', { class: 'ilv' },
      el('div', { class: 'ilvh', text: 'Contoh Ilustrasi' }),
      el('div', { class: 'ilvgrid' }, ...(await items(name, files, urls))),
      main, rev);
  }

  // Yang disimpan adalah janjinya, bukan hasilnya: kolom chat bisa digambar ulang saat panel masih dibaca
  function node({ name, job }) {
    const key = `${name}|${job.illus && job.illus.step}|${(job.illus && job.illus.n) || 0}|${((job.illus && job.illus.files) || []).join(',')}`;
    if (cache.built && cache.key === key) return cache.built;
    cache.urls.forEach((u) => URL.revokeObjectURL(u));
    const urls = [];
    const built = build(name, job, urls);
    built.catch(() => { if (cache.built === built) cache.key = ''; });   // gagal dibaca: coba lagi pada gambar ulang berikutnya
    cache = { key, built, urls };
    return built;
  }

  window.IllusReview = { node };
})();
