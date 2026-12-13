const assert = require('assert');
const fs = require('fs');
const RC = require('../www/relay-core.js');
(async () => {
  const u8 = new Uint8Array(fs.readFileSync(process.env.ZIP || __dirname + '/assets_sample.zip'));
  const info = await RC.readAssetInfo(u8);
  const names = (a) => a.map((x) => x.file + (x.optional ? '?' : ''));
  assert.deepStrictEqual(names(info.groups.model), ['narrator.glb', 'car.glb', 'flower.glb?', 'sidechar.glb?']);
  assert.deepStrictEqual(names(info.groups.anim), ['run.fbx', 'sit.fbx', 'fall.fbx?', 'kick.fbx?']);
  assert.deepStrictEqual(names(info.groups.audio), ['narration.mp3', 'narration.srt', 'sfx.srt?']);
  assert.strictEqual(info.groups.other.length, 0);          // out.mp4 dari README tidak ikut
  assert.strictEqual(info.groups.model[0].desc, 'model 3D narator');
  assert.strictEqual(info.narrName, 'narasi_en.txt');
  assert.strictEqual(info.narr, 'Hello world narration.');
  assert(info.needsName && info.readmeName);
  const st = RC.assetStep(10, ['a.glb', 'b.mp3'], ['car.glb'], 'catatan', 1);
  assert.strictEqual(st.id, 's11'); assert.strictEqual(st.zip, 'stage_11.zip'); assert(st.revision && st.assets.length === 2);
  assert(/car\.glb/.test(st.instructions) && /catatan/.test(st.instructions));
  assert(st.instructions.length < 2500);
  assert.deepStrictEqual(RC.zipEntries(new Uint8Array(10)), []);
  console.log('assets ok');
})().catch((e) => { console.error(e); process.exit(1); });
