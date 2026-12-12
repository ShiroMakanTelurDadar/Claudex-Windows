// Template brief untuk proyek jenis "Doc" (skill laporan-akademik). Hanya tampilan: pilihan pengguna disimpan oleh chat.js
// (job.form di job.json, dan In/brief.md disusun ulang oleh RelayCore.buildDocBrief). Tampil di kolom chat selama rencana belum dibuat.
//   Judul, jumlah + ketentuan referensi, empat mode (pilih salah satu: parafrase/ubah judul lampiran, laporan baru, makalah baru, sesuaikan dengan format lampiran),
//   daftar bagian (centang; makalah memakai daftar BAB sendiri sesuai contoh makalah), ukuran font, font, margin, tambahan.
//   Mode "Sesuaikan dengan format lampiran" tanpa daftar bagian: judul, referensi, dan identitas tetap tampil; ukuran font, font, margin kosong = biarkan seperti di lampiran; penjelasan tambahan = prioritas utama.
(function () {
  'use strict';
  const RC = window.RelayCore;
  let cache = { name: '', node: null, set: null };

  const SIZES = [10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24];
  const REFS = [3, 5, 8, 10, 12, 15, 20, 25, 30];

  // o = { disabled: () => bool, onChange: (form) => void }
  function make(form, o) {
    const f = RC.normDocForm(form);
    const dis = () => !!(o.disabled && o.disabled());
    const changed = () => { try { o.onChange(RC.normDocForm(f)); } catch (_) {} };
    const sync = [];   // fungsi yang menyetel ulang kolom dari f (dipakai set())

    const label = (t) => el('div', { class: 'dtl', text: t });
    const note = (t) => el('div', { class: 'dtnote', text: t });

    const text = (key, ph, extra) => {
      const i = el('input', Object.assign({ type: 'text', class: 'dti', placeholder: ph || '', autocomplete: 'off', value: f[key] }, extra || {}));
      i.addEventListener('input', () => { f[key] = i.value; changed(); });
      sync.push(() => { i.value = f[key]; });
      return i;
    };
    const area = (key, ph, rows) => {
      const a = el('textarea', { class: 'dti dta', rows: String(rows || 3), placeholder: ph || '', autocomplete: 'off' });
      a.value = f[key];
      a.addEventListener('input', () => { f[key] = a.value; changed(); });
      sync.push(() => { a.value = f[key]; });
      return a;
    };
    const select = (key, values) => {
      const vals = values.includes(f[key]) ? values : values.concat(f[key]).sort((a, b) => a - b);
      const s = el('select', { class: 'dti dts' }, ...vals.map((v) => el('option', { value: String(v), text: String(v) })));
      s.value = String(f[key]);
      s.addEventListener('change', () => { f[key] = Number(s.value); changed(); });
      sync.push(() => { s.value = String(f[key]); });
      return s;
    };
    // Ukuran font mode format: 0 = biarkan seperti di lampiran
    const selectKeep = (key) => {
      const s = el('select', { class: 'dti dts' }, el('option', { value: '0', text: 'Biarkan (sesuai lampiran)' }), ...SIZES.map((v) => el('option', { value: String(v), text: String(v) })));
      s.value = String(f[key] || 0);
      s.addEventListener('change', () => { f[key] = Number(s.value); changed(); });
      sync.push(() => { s.value = String(f[key] || 0); });
      return s;
    };
    // excl = kunci pilihan lain yang otomatis dimatikan saat ini dicentang (hanya satu yang boleh aktif)
    const check = (key, t, cls, excl) => {
      const c = el('input', { type: 'checkbox', class: 'dtc' });
      c.checked = !!f[key];
      c.addEventListener('change', () => {
        f[key] = c.checked;
        if (excl && c.checked) { f[excl] = false; sync.forEach((fn) => fn()); }
        changed();
      });
      sync.push(() => { c.checked = !!f[key]; });
      return el('label', { class: 'dtchk ' + (cls || '') }, c, el('span', { text: t }));
    };
    // Empat pilihan mode: hanya satu aktif. Memilih mode menukar kotak daftar bagian (laporan/lampiran vs makalah vs format).
    const MODES = [['lampiran', 'Parafrase/ubah judul lampiran'], ['laporan', 'Buat Laporan baru'], ['makalah', 'Buat makalah baru'], ['format', 'Sesuaikan dengan format lampiran']];
    const modeBtns = MODES.map(([key, t]) => {
      const b = el('button', { type: 'button', class: 'dtmode', text: t });
      b.addEventListener('click', () => {
        if (dis() || f.mode === key) return;
        f.mode = key; f.onlyAttach = key === 'lampiran';
        sync.forEach((fn) => fn());
        changed();
      });
      sync.push(() => { const on = f.mode === key; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      return b;
    });
    const bab = (t) => el('div', { class: 'dtbab', text: '• ' + t });
    const row = (t, sel) => el('div', { class: 'dtrow' }, el('span', { class: 'dtrl', text: t }), sel);

    const boxLaporan = el('div', { class: 'dtbox' },
        check('identitasOn', 'Nama/NIM/Kelas/Kelompok'),
        area('identitas', 'Isi identitas (kosong = [Nama] [NIM])', 2),
        bab('BAB I PENDAHULUAN'),
        check('lb', 'Latar belakang'), check('tujuan', 'Tujuan'), check('prinsip', 'Prinsip'),
        bab('BAB II TINJAUAN PUSTAKA'),
        check('tinjauan', 'Tinjauan pustaka'),
        bab('BAB III METODE KERJA'),
        check('metodeRef', 'Sesuaikan dengan refrensi', '', 'metodeOwn'),
        check('metodeOwn', 'Milikku', '', 'metodeRef'),
        area('metodeText', 'Tempel metode kerja milikmu di sini', 3),
        bab('BAB IV HASIL DAN PEMBAHASAN'),
        check('pembahasan', 'Pembahasan'),
        note('Hasil harus dikirim dilampirkan berupa angka atau kondisi sampel untuk bagian pembahasan, gambar dan keterangan harus di tambahkan manual'),
        bab('BAB V KESIMPULAN DAN SARAN'),
        check('kesimpulan', 'Kesimpulan'), check('saran', 'Saran'),
        check('pustaka', 'DAFTAR PUSTAKA', 'dtpus'),
        note('Daftar pustaka akan selalu menyesuaikan dengan refrensi'),
      
    );
    const boxMakalah = el('div', { class: 'dtbox' },
      check('mkSampul', 'Sampul (mata kuliah, dosen, kelompok, nama/NIM)'),
      area('mkIdentitas', 'Isi sampul: mata kuliah, dosen pengampu, kelompok, daftar nama + NIM (kosong = [Nama] [NIM])', 4),
      bab('BAGIAN AWAL'),
      check('mkKp', 'Kata pengantar'), check('mkDi', 'Daftar isi'),
      bab('BAB I PENDAHULUAN'),
      check('mkLb', '1.1 Latar belakang'), check('mkRumusan', '1.2 Rumusan masalah'), check('mkTujuan', '1.3 Tujuan'),
      bab('BAB II PEMBAHASAN'),
      check('mkPembahasan', 'Pembahasan'),
      area('mkSub', 'Sub-BAB pembahasan, satu per baris (kosong = disusun dari judul). Awali "-" untuk sub-sub-BAB.', 5),
      note('Contoh: Konsep dasar ... / - Definisi ... / - Fungsi utama ... / Karakteristik ... / Studi kasus ...  (jadi 2.1, 2.1.1, 2.1.2, 2.2, 2.3)'),
      bab('BAB III PENUTUP'),
      check('mkRekom', '3.1 Rekomendasi'), check('mkKesimpulan', '3.2 Kesimpulan'),
      check('mkPustaka', 'DAFTAR PUSTAKA', 'dtpus'),
      note('Daftar pustaka akan selalu menyesuaikan dengan refrensi'),
    );
    // Mode format: tanpa daftar bagian. Judul, referensi (boxHead) dan identitas tetap ada; font, ukuran, margin kosong = biarkan; tambahan = prioritas utama.
    const boxFormat = el('div', { class: 'dtbox' },
      note('Tanpa daftar bagian. Isi dokumen tidak diubah, hanya formatnya. Kolom yang dikosongkan dibiarkan seperti di lampiran. Lampirkan file .docx lewat Input file.'),
      check('identitasOn', 'Nama/NIM/Kelas/Kelompok'),
      area('identitas', 'Isi identitas (kosong = [Nama] [NIM])', 2),
      label('Ukuran Font'),
      row('Judul dan Blok institusi & Tahun', selectKeep('fmSampul')),
      row('Identitas', selectKeep('fmIdent')),
      row('BAB', selectKeep('fmBab')),
      row('Sub-BAB dan Isi', selectKeep('fmIsi')),
      el('div', { class: 'dtrow' }, el('span', { class: 'dtrl', text: 'Font' }), text('fmFont', 'Kosong = sesuai lampiran')),
      el('div', { class: 'dtrow' }, el('span', { class: 'dtrl', text: 'Margin' }), text('fmMargin', 'Kosong = sesuai lampiran', { inputmode: 'text' })),
      note('Margin: kiri.atas.kanan.bawah (cm), isi keempatnya. Contoh 4.4.3.3'),
      label('Penjelasan tambahan (prioritas utama)'),
      note('Dikerjakan paling dulu dan mengalahkan kolom di atas bila bertentangan. Contoh: spasi 1,5; judul BAB rata tengah dan tebal; daftar pustaka spasi 1; nomor halaman di tengah bawah.'),
      area('fmTambahan', 'Tulis apa saja yang harus disesuaikan', 7),
    );
    // Hanya kotak milik mode aktif yang tampil
    sync.push(() => {
      const fm = f.mode === 'format';
      boxLaporan.hidden = f.mode === 'makalah' || fm; boxMakalah.hidden = f.mode !== 'makalah'; boxFormat.hidden = !fm;
      boxCommon.hidden = fm;
    });

    // Judul + referensi tampil di semua mode. Blok font/margin/tambahan biasa disembunyikan di mode format (diganti kotak format; div polos: atribut hidden cukup)
    const boxHead = el('div', {},
      label('Judul laporan/makalah/referat'),
      text('judul', 'Pemeriksaan / pengamatan...', { maxlength: '300' }),
      label('Jumlah dan ketentuan referensi'),
      el('div', { class: 'dtrefs' }, select('refN', REFS), text('refRule', 'Batas tahun, luar/dalam negeri...')),
    );
    const boxCommon = el('div', {},
      label('Ukuran Font'),
      row('Judul dan Blok institusi & Tahun', select('fSampul', SIZES)),
      row('Identitas', select('fIdent', SIZES)),
      row('BAB', select('fBab', SIZES)),
      row('Sub-BAB dan Isi', select('fIsi', SIZES)),
      el('div', { class: 'dtrow' }, el('span', { class: 'dtrl', text: 'Font' }), text('font', 'Times New Roman')),
      el('div', { class: 'dtrow' }, el('span', { class: 'dtrl', text: 'Margin' }), text('margin', '4.4.3.3', { inputmode: 'text' })),
      note('Margin: kiri.atas.kanan.bawah (cm). Contoh 4.4.3.3'),
      label('Tambahan (prioritas utama bila diisi)'),
      area('tambahan', 'Permintaan lain (opsional). Bila diisi, dikerjakan paling dulu dan mengalahkan pilihan di atas', 4),
    );
    sync.forEach((fn) => fn());

    const root = el('div', { class: 'dtpl' },
      boxHead,
      el('div', { class: 'dtmodes' }, ...modeBtns),
      boxLaporan,
      boxMakalah,
      boxFormat,
      boxCommon,
    );
    const lock = () => {
      const d = dis();
      root.classList.toggle('off', d);
      root.querySelectorAll('input, textarea, select, button').forEach((x) => { x.disabled = d; });
    };
    lock();
    return { root, lock, set: (nf) => { Object.assign(f, RC.normDocForm(nf)); sync.forEach((fn) => fn()); } };
  }

  // Kembalikan kolom template untuk proyek ini. Kolom yang sama dipakai ulang selama proyek sama, supaya ketikan tidak hilang saat kolom chat digambar ulang.
  function node(name, form, o) {
    if (!cache.node || cache.name !== name) {
      const m = make(form, o);
      cache = { name, node: m.root, set: m.set, lock: m.lock };
    } else if (cache.lock) cache.lock();
    return cache.node;
  }
  function reset() { cache = { name: '', node: null, set: null }; }

  window.DocTpl = { node, reset };
})();
