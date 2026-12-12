'use strict';
// Uji asap: electron --no-sandbox test/smoke-main.js  (butuh display; di CI Linux pakai xvfb-run). Memakai server palsu sebagai "claude.ai".
process.env.CLAUDEX_TEST = '1';
const { app, BrowserWindow } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os'), http = require('http'), assert = require('assert');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'claudex-test-')));
const m = require('../src/main.js');

const pages = {
  '/limit': '<!doctype html><title>t</title><body><p>You are out of free messages until 12:30 PM</p></body>',
  '/send': '<!doctype html><title>t</title><body><p>hello</p></body>',
};
const srv = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(pages[req.url.split('?')[0]] || pages['/send']); });

(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  await app.whenReady();
  const P = m.plugins;
  const fail = (e) => { console.error('GAGAL', e); process.exit(1); };
  try {
    // Preferences + proyek
    await P.Preferences.set({ key: 'k', value: 'v' });
    assert.strictEqual((await P.Preferences.get({ key: 'k' })).value, 'v');
    assert.strictEqual((await P.Preferences.get({ key: 'x' })).value, null);
    await P.GeckoBrowser.projWrite({ path: 'p/In/brief.md', content: 'halo' });
    assert.strictEqual((await P.GeckoBrowser.projRead({ path: 'p/In/brief.md' })).content, 'halo');
    assert.deepStrictEqual((await P.GeckoBrowser.projList({ path: 'p', dirs: true })).items, ['In']);
    assert.throws(() => P.GeckoBrowser.projRead({ path: '../x' }));
    console.log('ok prefs+proyek');

    // Cek tersembunyi: halaman limit harus terbaca sebagai "limit"
    const t0 = Date.now();
    const r = await m.runCheck({ accountId: 'acc1', url: base + '/limit', timeoutMs: 40000 });
    console.log('hasil cek:', JSON.stringify({ state: r.state, text: r.text, ms: Date.now() - t0 }));
    assert.strictEqual(r.state, 'limit', JSON.stringify(r));
    assert(/12:30/.test(r.text || ''), 'jam reset ikut terbaca');
    assert.strictEqual(BrowserWindow.getAllWindows().length, 1, 'tinggal jendela utama (jendela tersembunyi sudah ditutup)');
    console.log('ok cek limit');

    // Dua pengecekan berurutan memakai partisi yang sama tanpa error
    const r2 = await m.runCheck({ accountId: 'acc1', url: base + '/limit', timeoutMs: 40000 });
    assert.strictEqual(r2.state, 'limit');
    console.log('ok cek ulang');

    // Pancingan mode "send" di halaman tanpa composer: harus selesai (gagal dengan alasan) dan tidak menggantung
    const b = await m.runBait({ accountId: 'acc2', url: base + '/send', mode: 'send', timeoutMs: 15000 });
    console.log('hasil bait:', JSON.stringify({ state: b.state, text: b.text }));
    assert(b.state, 'bait mengembalikan state');
    console.log('ok bait selesai');
  } catch (e) { return fail(e); }
  console.log('SEMUA UJI LULUS');
  process.exit(0);
})();
