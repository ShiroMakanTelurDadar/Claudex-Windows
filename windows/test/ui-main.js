'use strict';
// Uji tampilan: buka jendela utama, tambah satu akun lewat form, simpan tangkapan layar ke argumen 1.
const { app, BrowserWindow } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'claudex-ui-')));
require('../src/main.js');
const errors = [];
app.whenReady().then(async () => {
  await new Promise((r) => setTimeout(r, 500));
  const win = BrowserWindow.getAllWindows()[0];
  win.webContents.on('console-message', (_e, lvl, msg) => { if (lvl >= 2) errors.push(msg); });
  win.webContents.reload();
  await new Promise((r) => setTimeout(r, 4000));
  const js = (c) => win.webContents.executeJavaScript(c);
  console.log('native:', await js('!!(window.Capacitor && Capacitor.isNativePlatform())'));
  await js(`document.getElementById('newName').value='tes@contoh.com'; document.getElementById('addForm').requestSubmit();`);
  await new Promise((r) => setTimeout(r, 1500));
  console.log('rows:', await js(`document.querySelectorAll('#list > *').length`));
  console.log('saved:', await js(`window.Capacitor.Plugins.Preferences.get({key:'accounts'}).then(r=>(r.value||'').slice(0,80))`));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(process.argv[process.argv.length - 1], img.toPNG());
  console.log('errors:', JSON.stringify(errors));
  process.exit(0);
});
