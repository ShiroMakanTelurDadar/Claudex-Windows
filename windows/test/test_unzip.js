'use strict';
// Uji src/unzip.js tanpa Electron: node test/test_unzip.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const { extractZip, cleanName } = require('../src/unzip');

const T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = T[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

// Pembuat zip minimal: [{ name, data: Buffer|string, store?: bool }]
function makeZip(list) {
  const parts = [], cd = [];
  let off = 0;
  for (const e of list) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const body = e.store ? raw : zlib.deflateRawSync(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(e.store ? 0 : 8, 8);
    lh.writeUInt32LE(crc(raw), 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(e.store ? 0 : 8, 10);
    ch.writeUInt32LE(crc(raw), 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    cd.push(ch, name);
    off += 30 + name.length + body.length;
  }
  const cdBuf = Buffer.concat(cd);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(list.length, 8); end.writeUInt16LE(list.length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unzip-'));
const zf = (n, list) => { const f = path.join(tmp, n); fs.writeFileSync(f, makeZip(list)); return f; };
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

// 1. zip proyek: satu folder teratas dibuang, render.bat diberi CRLF, deflate dan stored
{
  const f = zf('a.zip', [
    { name: 'vid/', data: '', store: true },
    { name: 'vid/render.bat', data: '@echo off\ngoto x\n:x\npause\n' },
    { name: 'vid/package.json', data: '{"a":1}', store: true },
    { name: 'vid/src/Main.tsx', data: 'x'.repeat(5000) },
  ]);
  const d = path.join(tmp, 'out1');
  const r = extractZip(f, d);
  assert.strictEqual(r.render, 'render.bat');
  assert.strictEqual(r.files, 3);
  assert.strictEqual(read(d, 'render.bat'), '@echo off\r\ngoto x\r\n:x\r\npause\r\n');
  assert.strictEqual(read(d, 'package.json'), '{"a":1}');
  assert.strictEqual(read(d, 'src', 'Main.tsx').length, 5000);
  assert.ok(!fs.existsSync(d + '.partial'));
}
// 2. CRLF yang sudah benar tidak digandakan
{
  const d = path.join(tmp, 'out2');
  extractZip(zf('b.zip', [{ name: 'render.bat', data: '@echo off\r\npause\r\n' }, { name: 'x.txt', data: 'a\nb\n' }]), d);
  assert.strictEqual(read(d, 'render.bat'), '@echo off\r\npause\r\n');
  assert.strictEqual(read(d, 'x.txt'), 'a\nb\n');   // hanya .bat / .cmd yang diubah
}
// 3. tanpa folder teratas tunggal: struktur dipertahankan; tanpa render.bat -> render kosong
{
  const d = path.join(tmp, 'out3');
  const r = extractZip(zf('c.zip', [{ name: 'a/x.txt', data: '1' }, { name: 'b/y.txt', data: '2' }]), d);
  assert.strictEqual(r.render, '');
  assert.strictEqual(read(d, 'a', 'x.txt'), '1');
  assert.strictEqual(read(d, 'b', 'y.txt'), '2');
}
// 4. zip-slip dan jalur berbahaya dilewati, file sah tetap diekstrak
{
  const d = path.join(tmp, 'out4');
  const r = extractZip(zf('d.zip', [
    { name: 'p/ok.txt', data: 'ok' },
    { name: 'p/../../evil.txt', data: 'x' },
    { name: '/abs.txt', data: 'x' },
    { name: 'C:/win.txt', data: 'x' },
    { name: 'p/a:b.txt', data: 'x' },
  ]), d);
  assert.strictEqual(r.skipped.length, 4);
  assert.strictEqual(read(d, 'ok.txt'), 'ok');
  assert.ok(!fs.existsSync(path.join(tmp, 'evil.txt')));
  assert.ok(!fs.existsSync(path.join(path.dirname(tmp), 'evil.txt')));
}
// 5. zip rusak: galat jelas, tidak ada folder tujuan maupun .partial
{
  const d = path.join(tmp, 'out5');
  const f = path.join(tmp, 'bad.zip'); fs.writeFileSync(f, Buffer.from('bukan zip sama sekali, hanya teks'));
  assert.throws(() => extractZip(f, d), /bukan file zip/);
  const g = makeZip([{ name: 'a/x.txt', data: 'hello world' }]);
  g[40] ^= 0xff;   // rusakkan data terkompresi
  const gf = path.join(tmp, 'bad2.zip'); fs.writeFileSync(gf, g);
  assert.throws(() => extractZip(gf, d));
  assert.ok(!fs.existsSync(d) && !fs.existsSync(d + '.partial'));
}
// 6. cleanName
assert.strictEqual(cleanName('a\\b/./c.txt'), 'a/b/c.txt');
assert.strictEqual(cleanName('../x'), null);
assert.strictEqual(cleanName('a/b.'), null);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('test_unzip OK');\
