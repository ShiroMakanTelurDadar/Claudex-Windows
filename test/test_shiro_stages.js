// Uji tahap kecil Claudex vid (v1.35): rencana baru, pemecahan tahap besar lama, dan penempelan checkpoint.
const assert = require('assert');
const RC = require('../www/relay-core.js');

// Rencana baru: jeda aset + 7 tahap kecil, tiap tahap menyebut id skill-nya, zip berurutan
const p = RC.shiroPlan(true);
assert.strictEqual(p.steps.length, 1 + RC.SHIRO_GROUPS.length);
assert(p.steps[0].gate);
p.steps.forEach((s, i) => assert.strictEqual(s.zip, RC.stageName(i)));
for (const s of p.steps.slice(1)) { assert(s.skillIds.length >= 1); assert(s.instructions.includes('HANYA')); }
const ids = [].concat(...p.steps.slice(1).map((s) => s.skillIds));
assert.strictEqual(new Set(ids).size, ids.length, 'id skill tidak boleh dobel antar tahap');
assert.deepStrictEqual(ids.slice(-3), ['cek', 'aset', 'zip']);

// Tanpa jeda (non-Windows): tidak ada tahap gate
assert(!RC.shiroPlan(false).steps.some((s) => s.gate));

// Rencana v1.33 (tahap besar di ujung) -> dipecah; tahap lama yang selesai tetap; lampiran kecil pindah ke tahap terakhir
const old = { summary: 's', steps: RC.renumber([
  { gate: true, title: 'Naskah, narasi, kebutuhan aset', instructions: 'g' },
  { title: 'Pasang dan periksa aset', instructions: 'i', assetPaths: ['Aset/a.glb'] },
  { title: RC.SHIRO_BUILD_TITLE, instructions: 'b', assetPaths: ['Aset/n.mp3', 'Aset/n.srt'] },
]) };
const st = { s1: { status: 'done' } };
const n = RC.shiroSplitBuild(old, st);
assert(n && n.steps.length === 2 + RC.SHIRO_GROUPS.length);
assert.strictEqual(n.steps[1].title, 'Pasang dan periksa aset');
assert.deepStrictEqual(n.steps[1].assetPaths, ['Aset/a.glb']);
assert.strictEqual(n.steps[2].id, 's3', 'tahap kecil pertama memakai id tahap besar (checkpoint tetap menempel)');
assert.deepStrictEqual(n.steps[n.steps.length - 1].assetPaths, ['Aset/n.mp3', 'Aset/n.srt']);
n.steps.forEach((s, i) => assert.strictEqual(s.zip, RC.stageName(i)));
// Idempoten, dan tidak menyentuh tahap besar yang sudah selesai atau yang bukan terakhir
assert.strictEqual(RC.shiroSplitBuild(n, st), null);
assert.strictEqual(RC.shiroSplitBuild(old, { s3: { status: 'done' } }), null);
const rev = { summary: 's', steps: RC.renumber(old.steps.concat([{ title: 'Revisi', instructions: 'r', revision: true }])) };
assert.strictEqual(RC.shiroSplitBuild(rev, {}), null);

// Prompt tahap: memuat id skill, aturan zip tahap, dan melampirkan zip sebelumnya
const pr = RC.buildStepPrompt({ plan: n, step: n.steps[3], index: 3, inFiles: [], type: 'shiro', saver: true, hint: '', prevZip: n.steps[2].zip, progress: '', brief: 'burger' });
assert(pr.includes('`sync`') && pr.includes('checkpoint.py resume stage_03.zip'));
assert(pr.includes('pack <proyek> --out /mnt/user-data/outputs/stage_04.zip'));

// v1.36: tahap Scan model ada tepat sebelum tahap sinkron, dan memakai scan_model.py
assert.deepStrictEqual(p.steps[1].skillIds, ['scan']);
assert(p.steps[1].instructions.includes('scan_model.py') && p.steps[1].instructions.includes('HANYA'));
assert.strictEqual(n.steps[2].title, RC.SHIRO_SCAN_TITLE);
// Migrasi proyek v1.35: sisipkan sekali, hanya bila sinkron belum selesai
const legacy = { summary: 's', steps: RC.renumber(RC.shiroPlan(true).steps.filter((s) => !(s.skillIds || []).includes('scan'))) };
const withScan = RC.shiroAddScan(legacy, {});
assert(withScan && withScan.steps.length === legacy.steps.length + 1);
assert.deepStrictEqual(withScan.steps[1].skillIds, ['scan']);
withScan.steps.forEach((s, i) => assert.strictEqual(s.zip, RC.stageName(i)));
assert.strictEqual(RC.shiroAddScan(withScan, {}), null);
assert.strictEqual(RC.shiroAddScan(legacy, { [legacy.steps[1].id]: { status: 'done' } }), null);
const lastPr = RC.buildStepPrompt({ plan: n, step: n.steps[n.steps.length - 1], index: n.steps.length - 1, inFiles: [], type: 'shiro', saver: true, hint: '', prevZip: 'stage_07.zip', progress: '', brief: 'b' });
assert(lastPr.includes('build_project.py zip'));
// Skill v2.20: tahap director tepat sebelum cek; proyek lama mendapatnya sekali, tidak bila cek sudah selesai
const di = p.steps.findIndex((s) => (s.skillIds || []).includes('kode-director'));
assert.strictEqual(di, p.steps.length - 2);
assert(p.steps[di].instructions.includes('check_motion.py'));
const noDir = { summary: 's', steps: RC.renumber(p.steps.filter((s, i) => i !== di)) };
const withDir = RC.shiroAddDirector(noDir, {});
assert(withDir && withDir.steps.length === p.steps.length);
assert.deepStrictEqual(withDir.steps[di].skillIds, ['kode-director']);
withDir.steps.forEach((s, i) => assert.strictEqual(s.zip, RC.stageName(i)));
assert.strictEqual(RC.shiroAddDirector(withDir, {}), null);
assert.strictEqual(RC.shiroAddDirector(noDir, { [noDir.steps[noDir.steps.length - 1].id]: { status: 'done' } }), null);
console.log('test_shiro_stages OK');
