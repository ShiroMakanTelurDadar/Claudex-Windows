'use strict';
// Menyalin ../www ke ./www lalu menyesuaikannya untuk Windows:
//  - gecko.js dipasang di index.html (sama seperti langkah build APK): Continue / Connect membuka jendela akun
//  - www/limitwatch/manifest.json dan background.js tidak dipakai (Electron menyuntikkan content.js sendiri)
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', '..', 'www');
const dst = path.join(__dirname, '..', 'www');

fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });

const idx = path.join(dst, 'index.html');
let html = fs.readFileSync(idx, 'utf8');
if (!html.includes('gecko.js')) {
  const tag = '<script src="app.js"></script>';
  if (!html.includes(tag)) throw new Error('index.html: tag app.js tidak ditemukan');
  html = html.replace(tag, tag + '\n  <script src="gecko.js"></script>');
}
fs.writeFileSync(idx, html);

for (const f of ['manifest.json', 'background.js']) fs.rmSync(path.join(dst, 'limitwatch', f), { force: true });
if (!fs.existsSync(path.join(dst, 'limitwatch', 'content.js'))) throw new Error('content.js hilang');
console.log('www siap:', dst);
