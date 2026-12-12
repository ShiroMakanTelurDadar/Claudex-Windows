// Uji zip hasil akhir jenis Doc: slimZip (menyisakan hanya file hasil akhir) dan aturan prompt tahap terakhir.
const assert = require('assert');
const zlib = require('zlib');
const RC = require('../www/relay-core.js');

// Penulis zip minimal (deflate), cukup untuk uji
function crc32(b) { let c, crc = ~0; for (let i = 0; i < b.length; i++) { c = (crc ^ b[i]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crc = (crc >>> 8) ^ c; } return ~crc >>> 0; }
function makeZip(files) {
  const parts = [], cds = []; let off = 0;
  for (const [name, content] of files) {
    const nb = Buffer.from(name), raw = Buffer.from(content), def = zlib.deflateRawSync(raw), crc = crc32(raw);
    const extra = Buffer.from([0x55, 0x54, 0x01, 0x00, 0x00]);   // extra field ringan
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(def.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(extra.length, 28);
    parts.push(lh, nb, extra, def);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(def.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(nb.length, 28); cd.writeUInt16LE(extra.length, 30); cd.writeUInt32LE(off, 42);
    cds.push(cd, nb, extra);
    off += 30 + nb.length + extra.length + def.length;
  }
  const cdBuf = Buffer.concat(cds), eo = Buffer.alloc(22);
  eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(files.length, 8); eo.writeUInt16LE(files.length, 10); eo.writeUInt32LE(cdBuf.length, 12); eo.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...parts, cdBuf, eo]));
}
// Pembaca zip minimal: nama -> isi (untuk memastikan hasil tulis ulang valid)
function readZip(u8) {
  const b = Buffer.from(u8); let e = b.length - 22; while (b.readUInt32LE(e) !== 0x06054b50) e--;
  const n = b.readUInt16LE(e + 10); let p = b.readUInt32LE(e + 16); const out = {};
  for (let i = 0; i < n; i++) {
    assert.strictEqual(b.readUInt32LE(p), 0x02014b50);
    const nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), lo = b.readUInt32LE(p + 42), cs = b.readUInt32LE(p + 20), crc = b.readUInt32LE(p + 16);
    const name = b.slice(p + 46, p + 46 + nl).toString();
    assert.strictEqual(b.readUInt32LE(lo), 0x04034b50);
    const lnl = b.readUInt16LE(lo + 26), lxl = b.readUInt16LE(lo + 28);
    assert.strictEqual(b.slice(lo + 30, lo + 30 + lnl).toString(), name, 'nama header lokal = nama central');
    const data = zlib.inflateRawSync(b.slice(lo + 30 + lnl + lxl, lo + 30 + lnl + lxl + cs));
    assert.strictEqual(crc32(data), crc, 'crc cocok');
    out[name] = data.toString(); p += 46 + nl + xl + cl;
  }
  return out;
}

const all = [
  ['laporan/', ''],
  ['laporan/brief.md', 'brief'], ['laporan/peta.md', 'peta'], ['laporan/referensi.md', 'ref'], ['laporan/rencana_edit.md', 'rencana'],
  ['laporan/tahap_3.docx', 'T3'], ['laporan/tahap_9.docx', 'T9'], ['laporan/format.json', '{}'],
  ['laporan/catatan.md', 'cat'], ['laporan/log.md', 'log'], ['laporan/laporan.docx', 'FINAL ISI LAPORAN '.repeat(50)],
];
const z = makeZip(all);

// Mode laporan: hanya laporan.docx, diratakan ke akar zip
const r = RC.slimZip(z, (n) => RC.finalDocRe('mode: laporan').test(n));
assert(r, 'hasil tidak boleh null');
assert.deepStrictEqual(r.kept, ['laporan.docx']);
assert.strictEqual(r.dropped.length, all.length - 1);
assert(r.dropped.includes('laporan/tahap_9.docx') && r.dropped.includes('laporan/brief.md'));
const back = readZip(r.data);
assert.deepStrictEqual(Object.keys(back), ['laporan.docx']);
assert.strictEqual(back['laporan.docx'], 'FINAL ISI LAPORAN '.repeat(50));
assert(r.data.length < z.length);

// Mode format: <nama>-format.docx saja
const zf = makeZip([['laporan/brief.md', 'b'], ['laporan/lampiran/tugas.docx', 'asli'], ['laporan/tugas-format.docx', 'rapi'], ['laporan/laporan.docx', 'bukan ini']]);
const rf = RC.slimZip(zf, (n) => RC.finalDocRe('mode: format').test(n));
assert.deepStrictEqual(rf.kept, ['tugas-format.docx']);
assert.deepStrictEqual(readZip(rf.data), { 'tugas-format.docx': 'rapi' });

// Tidak ada file akhir: null (zip asli dipakai, tidak ada yang dihapus)
assert.strictEqual(RC.slimZip(makeZip([['laporan/brief.md', 'b'], ['laporan/tahap_3.docx', 'x']]), (n) => RC.finalDocRe('').test(n)), null);
// Sudah bersih (hanya laporan.docx di akar): null
assert.strictEqual(RC.slimZip(makeZip([['laporan.docx', 'x']]), (n) => RC.finalDocRe('').test(n)), null);
// Bukan zip: null
assert.strictEqual(RC.slimZip(new Uint8Array(100), () => true), null);

// Prompt: tahap terakhir jenis Doc = hanya file akhir; tahap lain = kumulatif tanpa tahap_N.docx
const plan = { summary: 's', steps: [{ id: 's1', title: 'A', instructions: 'a', zip: 'stage_01.zip' }, { id: 's2', title: 'B', instructions: 'b', zip: 'stage_02.zip' }] };
const mk = (index, brief) => RC.buildStepPrompt({ plan, step: plan.steps[index], index, progress: 'p', brief, inFiles: [], prevZip: index ? 'stage_01.zip' : '', hint: '', type: 'doc' });
const last = mk(1, 'mode: laporan');
assert(/ZIP HASIL AKHIR/.test(last) && /HANYA berisi `laporan\.docx`/.test(last) && /zip \/mnt\/user-data\/outputs\/stage_02\.zip laporan\.docx/.test(last) && /unzip -l/.test(last));
assert(!/zip -r \/mnt\/user-data\/outputs\/stage_02\.zip laporan/.test(last));
const mid = mk(0, 'mode: laporan');
assert(/zip -r \/mnt\/user-data\/outputs\/stage_01\.zip laporan/.test(mid) && /Jangan menyimpan salinan \.docx per tahap/.test(mid) && !/ZIP HASIL AKHIR/.test(mid));
const lastFmt = RC.buildStepPrompt({ plan, step: plan.steps[1], index: 1, progress: 'p', brief: 'mode: format', inFiles: [], prevZip: 'stage_01.zip', hint: '', type: 'doc' });
assert(/HANYA berisi `<nama lampiran>-format\.docx`/.test(lastFmt));
console.log('test_zip OK');
