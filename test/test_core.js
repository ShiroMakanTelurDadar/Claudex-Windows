const assert = require('assert');
const fs = require('fs');
const RC = require('../www/relay-core.js');
const h = RC.parseHandoff(fs.readFileSync(__dirname + '/lanjut.txt', 'utf8'));
assert(h.ok); assert.strictEqual(h.title, 'Cheetah vs Bike'); assert.strictEqual(h.route, 'B');
assert.strictEqual(h.done, 6); assert.strictEqual(h.total, 20); assert.strictEqual(h.skillVersion, '2.3');
assert(!h.finished); assert(/^naskah|^prompt|^sync/.test(h.next) || h.next.length > 3, h.next);
assert.strictEqual(h.rows.length, 20);
assert(/^Lanjutkan proyek dari checkpoint terlampir/.test(h.message), h.message);
assert(/jangan tanya ulang brief\.$/.test(h.message), h.message);
const f = RC.parseHandoff(fs.readFileSync(__dirname + '/lanjut_done.txt', 'utf8'));
assert(f.finished && f.done === 20);
const dl = [
  { name: 'CHECKPOINT_x.zip', size: 500, zip: true, path: 'a' }, { name: 'LANJUT_DI_AKUN_LAIN_x.txt', size: 900, zip: false, path: 'b' },
  { name: 'x.zip', size: 700, zip: true, path: 'c' }, { name: 'KEBUTUHAN_ASET_x.txt', size: 300, zip: false, path: 'd' },
  { name: 'bad.zip', size: 700, zip: false, path: 'e' }, { name: 'notes.txt', size: 100, zip: false, path: 'f' },
];
const o = RC.pickOutputs(dl);
assert.strictEqual(o.checkpoint.path, 'a'); assert.strictEqual(o.lanjut.path, 'b'); assert.strictEqual(o.final.path, 'c'); assert.strictEqual(o.aset.path, 'd');
assert.strictEqual(RC.pickOutputs([{ name: 'LANJUT_DI_AKUN_LAIN_x.txt', size: 900, zip: true }]).lanjut, null);
assert.strictEqual(RC.classifyOutput('/mnt/user-data/outputs/CHECKPOINT_a-b.zip'), 'checkpoint');
const sp = RC.shiroStartPrompt('video cheetah vs motor', ['a.zip', 'narration.mp3'], { runs: [] });
assert(/shirovideo/.test(sp) && /a\.zip, narration\.mp3/.test(sp) && /tidak ada pengguna/.test(sp));
assert(/SETELAH SETIAP TAHAP/.test(sp) && /SETELAH SETIAP TAHAP/.test(RC.shiroResumePrompt(null, '', {})));
const rp = RC.shiroResumePrompt(h, 'CHECKPOINT_x.zip', { runs: [{ acc: 'a', done: 3, limited: true }] });
assert(/Pakai skill shirovideo/.test(rp) && /CHECKPOINT_x\.zip/.test(rp) && /±3\.0 tahap/.test(rp));
assert(/skill shirovideo/.test(RC.shiroResumePrompt(null, '', {})));
assert(RC.shiroProgressText('p', Object.assign({ rows: h.rows }, h)).includes('6/20'));
const sn = RC.skillNameFromFile;
assert.strictEqual(sn('shirovideo-v2.4.skill'), 'shirovideo'); assert.strictEqual(sn('Shirovideo_2.3.zip'), 'shirovideo'); assert.strictEqual(sn('my-skill.skill'), 'my-skill');
assert.strictEqual(RC.skillVerdict({ state: 'skill-ok', text: 'x' }).kind, 'ok'); assert.strictEqual(RC.skillVerdict({ state: 'skill-has' }).kind, 'has');
assert.strictEqual(RC.skillVerdict({ state: 'loggedout' }).kind, 'loggedout'); assert.strictEqual(RC.skillVerdict({ error: 'busy' }).kind, 'busy');
const nv = RC.skillVerdict({ state: 'fail', text: 'why:skill-no-upload url=/x' }); assert(nv.kind === 'fail' && nv.retryUrl);
assert(!RC.skillVerdict({ state: 'fail', text: 'why:skill-error already exists' }).retryUrl);
// ---- Jenis proyek: Claudex S (default), Doc dan Claudex vid (shiro) ----
assert(RC.typeInfo('default') && RC.typeInfo('default').label === 'Claudex' && RC.typeInfo('s').label === 'Claudex S' && RC.typeInfo('shiro').label === 'Claudex vid' && !RC.typeInfo('plus') && Object.keys(RC.TYPES).join() === 'default,s,doc,shiro');
assert(RC.isAttach('a.docx', 'default') && RC.isAttach('x.pdf', 'default') && RC.isAttach('a.py', 'default') && !RC.isAttach('a.txt', 'default') && RC.attachLimit('default') === 8);
const dfPlan = RC.buildPlanPrompt('ubah file a.docx jadi formal', [], { maxSteps: 5, type: 'default' });
assert(/Maksimal 5 tahap/.test(dfPlan) && /tanpa skill/.test(dfPlan) && !/shirovideo|laporan-akademik|caveman|ATURAN MODEL KARAKTER|Boleh membaca SKILL/.test(dfPlan) && /"steps"/.test(dfPlan));
assert(RC.typeInfo('shiro') && RC.typeInfo('doc') && !RC.typeInfo('') && !RC.typeInfo('x'));
assert(RC.isAttach('narration.mp3', 'shiro') && RC.isAttach('laporan.docx', 'doc') && RC.isAttach('laporan.docx', 'shiro') && RC.isAttach('a.docx', '') && !RC.isAttach('a.mp3', ''));
assert(RC.isAttach('x.zip', '') && RC.attachLimit('') === RC.MAX_ATTACH && RC.attachLimit('shiro') === 10);
const plan0 = { summary: 'ringkasan', steps: [{ id: 's1', title: 'A', instructions: 'id skill: proyek, brief', zip: 'stage_01.zip' }, { id: 's2', title: 'B', instructions: 'cek, aset, zip', zip: 'stage_02.zip' }] };
const dfS1 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: 'b', inFiles: [], prevZip: '', hint: '', type: 'default' });
assert(/^Kamu melanjutkan proyek Claudex/.test(dfS1) && /stage_01\.zip/.test(dfS1) && !/shirovideo|laporan-akademik|caveman|Pakai skill/.test(dfS1));
const dfS2 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[1], index: 1, progress: 'p', brief: 'b', inFiles: [], prevZip: 'stage_01.zip', hint: '', type: 'default' });
assert(/stage_01\.zip/.test(dfS2) && /stage_02\.zip/.test(dfS2));
const legacyPlan = RC.buildPlanPrompt('brief lama', [], { maxSteps: 5 });
assert(/ATURAN MODEL KARAKTER/.test(legacyPlan) && !/shirovideo/.test(legacyPlan));   // proyek lama tidak berubah
const shPlan = RC.buildPlanPrompt('video cheetah vs motor', [], { maxSteps: 8, type: 'shiro' });
assert(/skill shirovideo/.test(shPlan) && /Maksimal 8 tahap/.test(shPlan) && !/ATURAN MODEL KARAKTER/.test(shPlan) && /"steps"/.test(shPlan));
const shS1 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: 'b', inFiles: [], prevZip: '', hint: '', type: 'shiro' });
assert(/^Pakai skill shirovideo/.test(shS1) && /build_project\.py init/.test(shS1) && /checkpoint\.py pack <proyek> --out \/mnt\/user-data\/outputs\/stage_01\.zip/.test(shS1) && !/build_project\.py zip/.test(shS1));
const shS2 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[1], index: 1, progress: 'p', brief: 'b', inFiles: [], prevZip: 'stage_01.zip', hint: '', type: 'shiro' });
assert(/checkpoint\.py resume stage_01\.zip/.test(shS2) && /build_project\.py zip --project <proyek> --zip \/mnt\/user-data\/outputs\/stage_02\.zip/.test(shS2));
const dcPlan = RC.buildPlanPrompt('JUDUL: x', [], { maxSteps: 6, type: 'doc' });
assert(/skill laporan-akademik/.test(dcPlan) && /Maksimal 6 tahap/.test(dcPlan) && /referensi\.md/.test(dcPlan));
const dcS2 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[1], index: 1, progress: 'p', brief: 'JUDUL: x', inFiles: [], prevZip: 'stage_01.zip', hint: '', type: 'doc' });
assert(/^Pakai skill laporan-akademik/.test(dcS2) && /buat_docx\.py/.test(dcS2) && /zip \/mnt\/user-data\/outputs\/stage_02\.zip laporan\.docx/.test(dcS2) && /HANYA berisi `laporan\.docx`/.test(dcS2) && /DILARANG menulis penulis/.test(dcS2));
const dcS1 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: 'JUDUL: x', inFiles: [], prevZip: '', hint: '', type: 'doc' });
assert(/lampiran\//.test(dcS1) && !/buat_docx\.py isi\.json laporan\.docx/.test(dcS1));
// Template Doc -> brief
const d0 = RC.normDocForm({});
assert.strictEqual(d0.refN, 10); assert.strictEqual(d0.margin, '4.4.3.3'); assert(d0.onlyAttach && d0.lb && d0.metodeOwn && !d0.metodeRef);
const db = RC.buildDocBrief({ judul: 'Pemeriksaan Gula Darah', refN: 12, refRule: '10 tahun terakhir, 5 jurnal luar negeri', metodeOwn: false, metodeRef: true, saran: false, fIsi: 12, font: 'Arial', margin: '3,5.4.3.3', tambahan: 'Pakai bahasa baku' });
assert(/^#brief-laporan\nv: 1\njudul: Pemeriksaan Gula Darah\nmode: lampiran/.test(db) && /^ref: 12$/m.test(db) && /^ref_aturan: 10 tahun terakhir, 5 jurnal luar negeri$/m.test(db));
assert(/^bagian: lb,tujuan,prinsip,tinjauan,metode,pembahasan,kesimpulan,pustaka$/m.test(db) && /^metode: referensi$/m.test(db) && !/metode_teks/.test(db));
assert(/^font: Arial$/m.test(db) && /^margin: 3\.5\/4\/3\/3$/m.test(db) && /^tambahan: Pakai bahasa baku$/m.test(db) && !/^ukuran:/m.test(db));
const dbe = RC.buildDocBrief({});
assert(/\[judul belum diisi\]/.test(dbe) && !/^(ref|ukuran|margin|font):/m.test(dbe) && dbe.length < 260, dbe);
assert.deepStrictEqual(RC.parseMargin('4.4.3.3'), { kiri: 4, atas: 4, kanan: 3, bawah: 3 }); assert.strictEqual(RC.parseMargin('4.4.3'), null); assert.strictEqual(RC.parseMargin('a.b.c.d'), null);
assert.strictEqual(RC.normDocForm({ fIsi: 'x', refN: 0 }).fIsi, 12);
console.log('types OK');
console.log('core OK');
// Versi skill dari nama file
assert.strictEqual(RC.skillVersionFromFile('laporan-akademik-v2.2.zip'), '2.2');
assert.strictEqual(RC.skillVersionFromFile('shirovideo-v2.10.skill'), '2.10');
assert.strictEqual(RC.skillVersionFromFile('catatan.md'), '');
assert.strictEqual(RC.skillNameFromFile('laporan-akademik-v2.2.zip'), 'laporan-akademik');
assert.strictEqual(RC.cmpVersion('2.10', '2.9'), 1); assert.strictEqual(RC.cmpVersion('2.1', '2.2'), -1);
assert.strictEqual(RC.cmpVersion('2.2', '2.2.0'), 0); assert.strictEqual(RC.cmpVersion('', '2.2'), null);
console.log('skill version OK');
assert(!RC.needsPremium('default') && RC.needsPremium('s') && RC.needsPremium('shiro') && RC.needsPremium('doc') && !RC.needsPremium('') && !RC.needsPremium('x'));
// ---- Claudex Free: batas dan mode hemat token ----
assert(RC.limitsFor('default') === RC.FREE_LIMITS && !RC.limitsFor('s') && !RC.limitsFor('shiro') && !RC.limitsFor(''));
assert(RC.FREE_LIMITS.maxAccounts === 3 && RC.limitsFor('default').maxAccounts === 3 && !RC.limitsFor('s'));
const frS = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: 'b', inFiles: [], prevZip: '', hint: '', type: 'default', saver: false });
const prS = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: 'b', inFiles: [], prevZip: '', hint: '', type: 'default', saver: true });
assert(!/HEMAT TOKEN/.test(frS) && /HEMAT TOKEN/.test(prS));
assert(Object.values(RC.TYPES).every((T) => !/BATAS FREE|PREMIUM/.test(T.about) && /FUNGSI/.test(T.about)));
// ---- Claudex S (premium): prompt sama dengan Claudex, tapi hemat token dan tanpa batas ----
const sS = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: 'b', inFiles: [], prevZip: '', hint: '', type: 's', saver: true });
assert(/ATURAN JENIS CLAUDEX/.test(sS) && /HEMAT TOKEN/.test(sS) && RC.isBaseType('s') && RC.isBaseType('default') && !RC.isBaseType('doc'));
assert(RC.isAttach('a.py', 's') && RC.attachLimit('s') === 8);

// Mode format (Sesuaikan dengan format lampiran) + tiga kesempatan
const fmBrief = RC.buildDocBrief({ mode: 'format', fmFont: 'Arial', fmBab: 13, fmIsi: 11, fmMargin: '3,5.4.3.3', fmTambahan: 'spasi 1,5\njudul BAB rata tengah' });
assert(/^mode: format$/m.test(fmBrief) && /^ukuran: -\/-\/13\/11$/m.test(fmBrief) && /^margin: 3\.5\/4\/3\/3$/m.test(fmBrief) && !/^(bagian|sampul):/m.test(fmBrief));
const fmBrief2 = RC.buildDocBrief({ mode: 'format', judul: 'Gula Darah', refN: 12, refRule: '5 tahun', identitasOn: true, identitas: 'Budi\n123' });
assert(/^judul: Gula Darah$/m.test(fmBrief2) && /^mode: format$/m.test(fmBrief2) && /^ref: 12$/m.test(fmBrief2) && /^ref_aturan: 5 tahun$/m.test(fmBrief2) && /^identitas: Budi ; 123$/m.test(fmBrief2) && !/^bagian:/m.test(fmBrief2));
assert(/\n\nspasi 1,5\njudul BAB rata tengah$/.test(fmBrief));
assert.strictEqual(RC.buildDocBrief({ mode: 'format' }), '#brief-laporan\nv: 1\nmode: format');
assert(RC.isFormatBrief(fmBrief) && !RC.isFormatBrief(RC.buildDocBrief({})));
const fmPlan = RC.buildPlanPrompt(fmBrief, [], { maxSteps: 6, type: 'doc' });
assert(/mode: format/.test(fmPlan) && /rencanakan 1 tahap saja/.test(fmPlan) && /sesuaikan_format\.py/.test(fmPlan) && !/BAB IV/.test(fmPlan));
const fmS1 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: fmBrief, inFiles: [], prevZip: '', hint: '', type: 'doc' });
assert(/mode format/.test(fmS1) && /sesuaikan_format\.py/.test(fmS1) && /TAMBAHAN prioritas utama/.test(fmS1) && /zip -r \/mnt\/user-data\/outputs\/stage_01\.zip laporan/.test(fmS1) && !/buat_docx\.py/.test(fmS1));
assert(/mode: format/.test(dcS2) === false && /buat_docx\.py/.test(dcS2));   // mode lain tidak berubah
assert(/`format`/.test(RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: 'x', inFiles: [], prevZip: '', hint: '', type: 'doc' })));
// tiga kesempatan: berhenti hanya setelah 3 percobaan tanpa zip (akun mana pun)
assert(!RC.shouldStopStage([]) && !RC.shouldStopStage(['a']) && !RC.shouldStopStage(['a', 'b']) && RC.shouldStopStage(['a', 'b', 'c']) && RC.shouldStopStage(['a', 'a', 'a']));
assert.strictEqual(RC.retryHint(0, 3, 'x'), '');
// Tambahan terisi = prioritas utama di semua mode Doc
const tbBrief = RC.buildDocBrief({ judul: 'x', mode: 'laporan', tambahan: 'BAB III jangan dibuat' });
assert(RC.hasTambahan(tbBrief) && !RC.hasTambahan(RC.buildDocBrief({ judul: 'x' })));
const tbS1 = RC.buildStepPrompt({ plan: plan0, step: plan0.steps[0], index: 0, progress: 'p', brief: tbBrief, inFiles: [], prevZip: '', hint: '', type: 'doc' });
assert(/PRIORITAS UTAMA di semua mode/.test(tbS1) && /PRIORITAS: brief memuat `tambahan:`/.test(tbS1));
assert(!/PRIORITAS: brief memuat/.test(dcS2) && /PRIORITAS UTAMA di semua mode/.test(dcS2));
assert(/TAMBAHAN = prioritas utama/.test(RC.buildPlanPrompt(tbBrief, [], { maxSteps: 6, type: 'doc' })));
assert(/PERCOBAAN KE-2 DARI 3/.test(RC.retryHint(1, 3, 'zip tidak ada')) && /zip tidak ada/.test(RC.retryHint(1, 3, 'zip tidak ada')) && /PERCOBAAN KE-3/.test(RC.retryHint(2, 3, '')));
