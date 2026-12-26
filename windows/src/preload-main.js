'use strict';
// Shim Capacitor: www/*.js memanggil window.Capacitor.Plugins.<Plugin>.<metode>(args). Di sini setiap panggilan diteruskan
// ke proses utama (main.js). Jendela utama memuat hanya file lokal, jadi contextIsolation dimatikan supaya objek ini langsung terpasang.
const { ipcRenderer } = require('electron');

const listeners = new Map();   // "Plugin:event" -> Set<fn>
ipcRenderer.on('plug:event', (_e, plugin, event, data) => {
  const set = listeners.get(plugin + ':' + event);
  if (set) for (const fn of [...set]) { try { fn(data); } catch (e) { console.error(e); } }
});

function makePlugin(name, methods) {
  const p = {};
  for (const m of methods) {
    p[m] = async (args) => {
      const r = await ipcRenderer.invoke('plug', name, m, args === undefined ? {} : args);
      if (!r || !r.ok) { const e = new Error((r && r.err) || 'gagal'); e.message = (r && r.err) || 'gagal'; throw e; }
      return r.value;
    };
  }
  p.addListener = async (event, fn) => {
    const k = name + ':' + event;
    if (!listeners.has(k)) listeners.set(k, new Set());
    listeners.get(k).add(fn);
    return { remove: async () => { const s = listeners.get(k); if (s) s.delete(fn); } };
  };
  p.removeAllListeners = async () => { for (const k of [...listeners.keys()]) if (k.startsWith(name + ':')) listeners.delete(k); };
  return p;
}

const Plugins = {
  Updater: makePlugin('Updater', ['info', 'check', 'install']),
  Preferences: makePlugin('Preferences', ['get', 'set', 'remove', 'keys', 'clear']),
  Clipboard: makePlugin('Clipboard', ['write', 'read']),
  AppLauncher: makePlugin('AppLauncher', ['openUrl', 'canOpenUrl']),
  LocalNotifications: makePlugin('LocalNotifications', ['checkPermissions', 'requestPermissions', 'getPending', 'cancel', 'schedule']),
  GeckoBrowser: makePlugin('GeckoBrowser', [
    'keepAlive', 'open', 'check', 'cancelCheck', 'deviceState', 'bait', 'workLive', 'takePending', 'setUploads',
    'saveFile', 'projWrite', 'projRead', 'projList', 'projDelete', 'projMove', 'projExport', 'projExtract', 'openFolder', 'openExported', 'openDownloads', 'pickNarasi',
    'bgConfigure', 'bgTake', 'bgStatus', 'bgOpen', 'bgTest', 'relayAlarm',
    'answerStart', 'answerStop', 'answerAlpha', 'answerState',
  ]),
};

window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'electron', Plugins };
