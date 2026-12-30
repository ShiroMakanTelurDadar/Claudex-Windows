// node windows/test/test_aset.js [model.glb ...]
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const L = require('../../www/asetlite.js');
const RC = require('../../www/relay-core.js');
const { pasangAset } = require('../src/asetpasang');

(async () => {
  // GLB buatan: satu tekstur + data geometri + tulang + morph
  const geo = Uint8Array.from({ length: 101 }, (_, i) => i), tex = new Uint8Array(4000).fill(7);
  const bin = new Uint8Array(104 + 4000); bin.set(geo, 0); bin.set(tex, 104);
  const json = { asset: { version: '2.0' }, buffers: [{ byteLength: bin.length }], bufferViews: [{ buffer: 0, byteOffset: 104, byteLength: 4000 }, { buffer: 0, byteOffset: 0, byteLength: 101 }],
    images: [{ bufferView: 0, mimeType: 'image/png' }], nodes: [{ name: 'Hips' }], skins: [{ joints: [0] }], meshes: [{ extras: { targetNames: ['Smile'] }, primitives: [{}] }], animations: [{ name: 'Walk' }] };
  const src = L.buildGlb(json, bin);
  const r = await L.lighten(src, async () => new Uint8Array(50).fill(1), 100000);
  const out = L.parseGlb(r.data);
  assert.deepStrictEqual(L.names(out.json), L.names(json));
  const g = out.json.bufferViews[1];
  assert.deepStrictEqual(Array.from(out.bin.subarray(g.byteOffset, g.byteOffset + g.byteLength)), Array.from(geo));
  assert(r.data.length < src.length);
  await assert.rejects(L.lighten(src, async () => null, 10), /masih di atas batas/);
  assert(/Hips/.test(L.summary('a.glb', src.length, src)) && /Smile/.test(L.summary('a.glb', src.length, src)));

  // Model asli sungguhan (opsional): geometri dan nama harus utuh
  for (const f of process.argv.slice(2)) {
    const u8 = new Uint8Array(fs.readFileSync(f));
    const a = L.parseGlb(u8), x = await L.lighten(u8, async (b) => b.subarray(0, 100), 1e9), b = L.parseGlb(x.data);
    const imgs = new Set((a.json.images || []).map((i) => i.bufferView));
    a.json.bufferViews.forEach((v, i) => {
      if (imgs.has(i)) return;
      const w = b.json.bufferViews[i];
      assert(Buffer.from(a.bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength)).equals(Buffer.from(b.bin.subarray(w.byteOffset, w.byteOffset + w.byteLength))), 'geometri berubah');
    });
    assert.deepStrictEqual(L.names(b.json), L.names(a.json));
    console.log(path.basename(f), 'geometri utuh, tekstur diganti:', x.shrunk);
  }

  // Jeda dan pecah tahap
  const steps = RC.addGateStep([{ title: 'kode', instructions: 'x' }]);
  assert(steps[0].gate && steps[1].zip === 'stage_02.zip');
  const sp = RC.applySplit({ steps }, 0, '```json\n{"steps":[{"title":"a"},{"title":"b"}]}\n```', 20);
  assert(sp.ok && !sp.plan.steps[0].gate && sp.plan.steps[1].gate && sp.plan.steps[2].id === 's3');

  // Timpa otomatis saat ekstrak
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aset-'));
  const root = path.join(d, 'proj'), ori = path.join(d, 'asli');
  fs.mkdirSync(path.join(root, 'public/model'), { recursive: true }); fs.mkdirSync(ori);
  fs.writeFileSync(path.join(root, 'public/model/narator.glb'), 'ringan');
  fs.writeFileSync(path.join(root, 'KEBUTUHAN_ASET_x.txt'), '  [ ] public/anim/Jump.fbx\n');
  fs.writeFileSync(path.join(root, 'aset_peta.json'), JSON.stringify({ 'kuda.glb': 'public/model/horse.glb', 'jahat.glb': '../../x.glb' }));
  const srcs = ['narator.glb', 'kuda.glb', 'jahat.glb', 'Jump.fbx', 'suara.mp3'].map((n) => { const f = path.join(ori, n); fs.writeFileSync(f, 'asli-' + n); return f; });
  const p = pasangAset(root, srcs);
  assert.deepStrictEqual(p.done, ['public/model/narator.glb', 'public/model/horse.glb', 'public/model/jahat.glb', 'public/anim/Jump.fbx', 'public/narration.mp3']);
  assert.strictEqual(fs.readFileSync(path.join(root, 'public/model/narator.glb'), 'utf8'), 'asli-narator.glb');
  assert(!fs.existsSync(path.join(d, 'x.glb')));
  console.log('test_aset OK');
})().catch((e) => { console.error(e); process.exit(1); });
