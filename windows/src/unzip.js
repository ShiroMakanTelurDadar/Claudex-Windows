'use strict';
// Ekstraktor zip kecil tanpa dependensi (hanya zlib bawaan Node). Dipakai tombol "Ekstrak" proyek Claudex vid.
//  - Metode 0 (stored) dan 8 (deflate). Zip64 dan zip berkata sandi ditolak dengan pesan jelas.
//  - Anti zip-slip: entri dengan jalur mutlak, "..", atau huruf drive dilewati.
//  - Satu folder teratas yang dipakai semua entri dibuang (hasil zip proyek: <slug>/...), supaya tidak bertingkat dua.
//  - File .bat / .cmd dipaksa berakhir baris CRLF (label dan goto di cmd.exe bisa salah baca kalau hanya LF).
//  - Tulis ke folder sementara lalu di-rename: tidak pernah ada folder tujuan setengah jadi.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_ENTRIES = 50000;
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;   // 2 GB tidak terkompresi (batas pengaman zip bomb)
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
const BAD_NAME = /[<>:"|?*\u0000-\u001f]/;

function readEntries(buf) {
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  }
  if (e < 0) throw new Error('bukan file zip yang sah (daftar isi tidak ditemukan)');
  const total = buf.readUInt16LE(e + 10);
  const cdSize = buf.readUInt32LE(e + 12);
  const cdOff = buf.readUInt32LE(e + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new Error('zip64 tidak didukung');
  if (total > MAX_ENTRIES) throw new Error('zip berisi terlalu banyak file');
  const out = [];
  let p = cdOff;
  for (let k = 0; k < total; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip rusak (daftar isi terpotong)');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    out.push({ name, flags, method, crc, csize, usize, lho });
    p += 46 + nl + xl + cl;
  }
  return out;
}

function entryData(buf, x) {
  const o = x.lho;
  if (o + 30 > buf.length || buf.readUInt32LE(o) !== 0x04034b50) throw new Error('zip rusak: ' + x.name);
  const start = o + 30 + buf.readUInt16LE(o + 26) + buf.readUInt16LE(o + 28);
  const raw = buf.subarray(start, start + x.csize);
  if (raw.length !== x.csize) throw new Error('zip terpotong: ' + x.name);
  let data;
  if (x.method === 0) data = raw;
  else if (x.method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(x.usize, 1) });
  else throw new Error('metode kompresi ' + x.method + ' tidak didukung: ' + x.name);
  if (data.length !== x.usize || crc32(data) !== x.crc) throw new Error('zip rusak (CRC tidak cocok): ' + x.name);
  return data;
}

// Bersihkan nama entri; kembalikan jalur relatif berpemisah "/" atau null kalau tidak aman.
function cleanName(raw) {
  const n = String(raw).replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /^[A-Za-z]:/.test(n)) return null;
  const parts = n.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.includes('..')) return null;
  if (parts.some((s) => BAD_NAME.test(s) || /[. ]$/.test(s))) return null;
  return parts.join('/');
}

function crlf(data) {
  const s = data.toString('latin1');
  if (!/(^|[^\r])\n/.test(s)) return data;
  return Buffer.from(s.replace(/\r?\n/g, '\r\n'), 'latin1');
}

// extractZip(zipFile, destDir) -> { root, files, bytes, skipped: [nama], render: 'render.bat' | '' }
// destDir tidak boleh sudah ada (pemanggil memilih nama unik).
function extractZip(zipFile, destDir) {
  const buf = fs.readFileSync(zipFile);
  const ents = readEntries(buf);
  const items = [];
  const skipped = [];
  let declared = 0;
  for (const x of ents) {
    if (/\/$/.test(x.name.replace(/\\/g, '/'))) continue;   // folder: dibuat otomatis lewat jalur file
    if (x.flags & 1) throw new Error('zip dikunci dengan kata sandi');
    const rel = cleanName(x.name);
    if (!rel) { skipped.push(x.name); continue; }
    declared += x.usize;
    if (declared > MAX_TOTAL) throw new Error('isi zip terlalu besar');
    items.push({ x, rel });
  }
  if (!items.length) throw new Error('zip kosong');

  // Satu folder teratas yang sama untuk semua file = dibuang
  const tops = new Set(items.map((i) => i.rel.split('/')[0]));
  const strip = tops.size === 1 && items.every((i) => i.rel.includes('/'));
  if (strip) for (const i of items) i.rel = i.rel.split('/').slice(1).join('/');

  const tmp = destDir + '.partial';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  let bytes = 0, files = 0;
  try {
    const root = path.resolve(tmp);
    for (const { x, rel } of items) {
      let data = entryData(buf, x);
      if (/\.(bat|cmd)$/i.test(rel)) data = crlf(data);
      const f = path.resolve(root, ...rel.split('/'));
      if (!f.startsWith(root + path.sep)) { skipped.push(x.name); continue; }   // sabuk pengaman kedua
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, data);
      bytes += data.length;
      files++;
    }
    fs.renameSync(tmp, destDir);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  const render = fs.existsSync(path.join(destDir, 'render.bat')) ? 'render.bat' : '';
  return { root: destDir, files, bytes, skipped, render };
}

module.exports = { extractZip, cleanName, crlf };
