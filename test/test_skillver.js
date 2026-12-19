// Versi skill dibaca dari ISI file (VERSION di dalam zip), bukan dari nama file.
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const RC = require('../www/relay-core.js');
(async () => {
  // nama file kasar: "v2" saja
  assert.strictEqual(RC.skillVersionFromFile('shirovideo-v2.skill'), '2');
  assert.strictEqual(RC.skillDecide({ accounts: ['a'], accVer: { a: '2.9' } }, 'a', '2').act, 'skip');   // itu sebabnya nama saja tidak cukup
  assert.strictEqual(RC.skillDecide({ accounts: ['a'], accVer: { a: '2.9' } }, 'a', '2.16').act, 'update');
  assert.strictEqual(await RC.skillVersionFromBytes(new Uint8Array(10)), '');   // bukan zip
  assert.strictEqual(await RC.skillVersionFromBytes(null), '');
  let zipOk = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-'));
  try {
    fs.mkdirSync(path.join(dir, 'shirovideo'));
    fs.writeFileSync(path.join(dir, 'shirovideo', 'VERSION'), '2.16\n');
    fs.writeFileSync(path.join(dir, 'shirovideo', 'SKILL.md'), 'x'.repeat(5000));   // terkompresi (deflate)
    execFileSync('zip', ['-q', '-r', 'a.skill', 'shirovideo'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'shirovideo', 'VERSION'), 'bukan angka\n');
    execFileSync('zip', ['-q', '-r', 'b.skill', 'shirovideo'], { cwd: dir });
  } catch (_) { zipOk = false; }
  if (zipOk) {
    assert.strictEqual(await RC.skillVersionFromBytes(new Uint8Array(fs.readFileSync(path.join(dir, 'a.skill')))), '2.16');
    assert.strictEqual(await RC.skillVersionFromBytes(new Uint8Array(fs.readFileSync(path.join(dir, 'b.skill')))), '');
  } else console.log('zip CLI tidak ada: uji zip dilewati');
  console.log('test_skillver OK');
})().catch((e) => { console.error(e); process.exit(1); });
