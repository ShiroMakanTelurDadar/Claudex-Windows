const assert = require('assert');
const fs = require('fs');
const RC = require('../www/relay-core.js');
(async () => {
  // Sampel nyata: proyek "burger" (KEBUTUHAN_ASET_burger.txt + README.md + plan/narasi_fishaudio.txt)
  const u8 = new Uint8Array(fs.readFileSync(__dirname + '/assets_sample.zip'));
  const info = await RC.readAssetInfo(u8);
  const names = (a) => a.map((x) => x.file + (x.optional ? '?' : ''));
  assert.deepStrictEqual(names(info.groups.model), ['hypercar.glb?']);
  assert.deepStrictEqual(names(info.groups.anim), []);
  assert.deepStrictEqual(names(info.groups.audio), ['narration.mp3', 'narration.srt']);
  assert.strictEqual(info.groups.other.length, 0);
  assert.strictEqual(info.groups.audio[0].desc, 'suara narator, langkah 2');
  assert.strictEqual(info.groups.model[0].desc, 'mobil untuk lelucon singkat di latar');
  assert.strictEqual(info.narrName, 'narasi_fishaudio.txt');
  assert.strictEqual(info.narr, 'Hello [pause] burger.');
  assert(info.needsName && info.readmeName);
  // Tanpa judul bagian: seluruh teks, [x] dan bagian "sudah ada" dilewati
  const g = RC.parseAssetNeeds('SUDAH ADA:\n [x] a.glb\nHARUS:\n [ ] b.glb\nOPSIONAL:\n [ ] c.fbx\n', '', []);
  assert.deepStrictEqual(g.model.map((x) => x.file + (x.optional ? '?' : '')), ['b.glb']);
  assert.deepStrictEqual(g.anim.map((x) => x.file + (x.optional ? '?' : '')), ['c.fbx?']);
  const st = RC.assetStep(10, ['a.glb', 'b.mp3'], ['car.glb'], 'catatan', 1);
  assert.strictEqual(st.id, 's11'); assert.strictEqual(st.zip, 'stage_11.zip'); assert(st.revision && st.assets.length === 2);
  assert(/car\.glb/.test(st.instructions) && /catatan/.test(st.instructions) && st.instructions.length < 2500);
  const sl = RC.modelSlots([{ file: 'narrator1.glb', role: 'Narator' }, { file: 'kasir.glb', role: 'Kasir burger' }, { file: 'hypercar.glb', role: 'mobil' }]);
  assert.deepStrictEqual(sl.map((s) => s.key + ':' + s.file), ['narator:narrator1.glb', 'sidechar1:kasir.glb', 'sidechar2:sidechar2.glb', 'objek1:hypercar.glb', 'objek2:objek2.glb']);
  assert.strictEqual(RC.slotFileName(sl[0], 'Anby Model.VRM'), 'narrator1.vrm');
  const roles = [{ file: 'narrator1.vrm', label: 'Narator', target: 'narrator1.glb', orig: 'anby.vrm' }];
  assert(/narrator1\.vrm = Narator/.test(RC.installStep(['narrator1.vrm'], [], '', roles).instructions));
  assert(/anby\.vrm/.test(RC.assetStep(0, ['narrator1.vrm'], [], '', 1, roles).instructions));
  assert.strictEqual(RC.roleText(roles, ['suara.mp3']), '');
  assert.deepStrictEqual(RC.zipEntries(new Uint8Array(10)), []);
  console.log('assets ok');
})().catch((e) => { console.error(e); process.exit(1); });
