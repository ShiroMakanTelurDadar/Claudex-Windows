'use strict';
// Setelah zip proyek diekstrak: salin file aset ASLI pemilik proyek ke tempat yang dibaca proyek,
// menimpa versi ringan. Urutan penentuan tujuan:
//   1) aset_peta.json buatan Claude {"nama file asli": "public/..."}
//   2) jalur public/... bernama sama di KEBUTUHAN_ASET*.txt
//   3) file bernama sama yang sudah ada di public/
//   4) menurut jenis file (mp3 / srt tunggal = narration.mp3 / narration.srt)
const fs = require('fs');
const path = require('path');

const extOf = (n) => path.extname(n).slice(1).toLowerCase();

function findByName(dir, name) {
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return ''; }
  for (const d of list) {
    const f = path.join(dir, d.name);
    if (d.isDirectory()) { const r = findByName(f, name); if (r) return r; } else if (d.name.toLowerCase() === name) return f;
  }
  return '';
}

// Tujuan harus di dalam <root>/public
function inPublic(root, rel) {
  if (typeof rel !== 'string') return '';
  const pub = path.resolve(root, 'public');
  const f = path.resolve(root, ...rel.replace(/\\/g, '/').split('/'));
  return f.startsWith(pub + path.sep) ? f : '';
}

function pasangAset(root, sources) {
  let map = {};
  try { map = JSON.parse(fs.readFileSync(path.join(root, 'aset_peta.json'), 'utf8')) || {}; } catch (_) { map = {}; }
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  let needs = '';
  try { for (const f of fs.readdirSync(root)) if (/^KEBUTUHAN_ASET.*\.txt$/i.test(f)) needs += fs.readFileSync(path.join(root, f), 'utf8') + '\n'; } catch (_) { /* tanpa daftar */ }
  const needPaths = needs.match(/public\/[^\s"'`<>|\])]+\.[A-Za-z0-9]{2,4}/g) || [];
  const count = (e) => sources.filter((s) => extOf(s) === e).length;
  const done = [], missed = [];
  for (const src of sources) {
    const name = path.basename(src), low = name.toLowerCase(), ext = extOf(name);
    if (!fs.existsSync(src)) { missed.push(name); continue; }
    let dst = inPublic(root, lower.get(low));
    if (!dst) dst = inPublic(root, needPaths.find((p) => path.posix.basename(p).toLowerCase() === low));
    if (!dst) dst = findByName(path.join(root, 'public'), low);
    if (!dst) {
      let rel = '';
      if (/^latar\d*\.glb$/i.test(name)) rel = `public/env/${name}`;
      else if (/^(glb|gltf|vrm|pmx)$/.test(ext)) rel = `public/model/${name}`;
      else if (/^(fbx|bvh)$/.test(ext)) rel = `public/anim/${name}`;
      else if ((ext === 'mp3' || ext === 'srt') && count(ext) === 1) rel = `public/narration.${ext}`;
      else rel = `public/${name}`;
      dst = inPublic(root, rel);
    }
    if (!dst) { missed.push(name); continue; }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    done.push(path.relative(root, dst).replace(/\\/g, '/'));
  }
  return { done, missed };
}

module.exports = { pasangAset };
