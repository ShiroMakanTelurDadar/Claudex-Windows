// Uji persetujuan ilustrasi Claudex vid: pengenalan file, tahap yang wajib disetujui, teks prompt, dan unduhan dari chat.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const RC = require('../www/relay-core.js');

// Hanya tahap Ilustrasi yang minta persetujuan
const steps = RC.shiroPlan(true).steps.filter(RC.isIllusStep);
assert.strictEqual(steps.length, 1);
assert.strictEqual(steps[0].title, 'Ilustrasi');

// File contoh dikenali, tidak tertukar dengan zip / txt
assert.strictEqual(RC.classifyOutput('ILUSTRASI_1_S02.mp4'), 'ilus');
assert.strictEqual(RC.classifyOutput('/mnt/user-data/outputs/ILUSTRASI_4_S09.png'), 'ilus');
const out = RC.pickOutputs([
  { name: 'ILUSTRASI_1_S02.mp4', size: 900, zip: false },
  { name: 'ILUSTRASI_1_S02.png', size: 900, zip: false },
  { name: 'stage_06.zip', size: 900, zip: true },
]);
assert.strictEqual(out.illus.length, 2);
assert.strictEqual(out.final.name, 'stage_06.zip');
assert.strictEqual(RC.illusVideos(out.illus.map((d) => d.name)), 1);

// Prompt: kewajiban kirim; revisi membawa catatan, gambar, atau instruksi "buat berbeda" bila kosong
assert(RC.illusText(null).includes('render_illus.mjs'));
assert(!RC.illusText(null).includes('REVISI'));
assert(RC.illusText({ n: 1, note: 'lebih besar', files: ['revisi1_1.png'] }).includes('revisi1_1.png'));
assert(RC.illusText({ n: 2, note: '', files: [] }).includes('berbeda'));

// content.js harus mengambil SEMUA file contoh dari folder outputs (bukan hanya satu per jenis, bukan dari uploads)
(async () => {
  const src = fs.readFileSync(path.join(__dirname, '../www/limitwatch/content.js'), 'utf8');
  const body = src.slice(src.indexOf('  async function collectZip('), src.indexOf('  // Tunggu Claude bekerja sampai selesai'));
  const names = ['ILUSTRASI_1_S02.mp4', 'ILUSTRASI_1_S02.png', 'ILUSTRASI_2_S03.mp4', 'ILUSTRASI_3_S06.mp4', 'stage_06.zip'];
  const chat = JSON.stringify(names.map((n) => ({ path: '/mnt/user-data/outputs/' + n })).concat({ path: '/mnt/user-data/uploads/ILUSTRASI_9_x.png' }));
  const sent = [];
  const reply = (text) => ({ ok: true, status: 200, text: async () => text, clone: () => null, blob: async () => text });
  const apiGet = async (u) => {
    if (u === '/api/organizations') return reply('[{"uuid":"o1"}]');
    if (u.includes('download-file')) return reply(u.endsWith('.zip') ? 'PK' + 'x'.repeat(60) : 'MEDIA' + 'x'.repeat(60));
    return reply(chat);
  };
  class FR { readAsDataURL(t) { this.result = 'data:x;base64,' + Buffer.from(t).toString('base64'); setImmediate(this.onload); } }
  const make = new Function('phase', 'EXT_VER', 'location', 'apiGet', 'walkJson', 'document', 'send', 'FileReader', 'atob', 'bytesToB64', body + '\nreturn collectZip;');
  const collect = make(() => {}, 't', { pathname: '/chat/00000000-0000-0000-0000-000000000000' }, apiGet, () => {}, { querySelectorAll: () => [] },
    async (m) => { if (m.first) sent.push(m.name); return { ok: true }; }, FR, (b) => Buffer.from(b, 'base64').toString('binary'), () => '');
  const r = await collect('shiro');
  assert.deepStrictEqual(sent.slice().sort(), names.slice().sort(), r.cards);
  console.log('test_illus OK');
})().catch((e) => { console.error(e); process.exit(1); });
