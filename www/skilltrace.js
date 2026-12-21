// Overlay pemantau pemasangan skill: log real time (aplikasi, halaman claude.ai, jaringan) + cuplikan langsung sesi tersembunyi.
// Hanya mengamati. Tidak mengubah cara skill dipasang.
(function () {
  'use strict';
  const MAX = 4000;
  const lines = [];
  let root = null, body = null, head = null, shot = null, pill = null, onlyWarn = false, listening = false, account = '-', t0 = 0, timer = null;
  const G = () => (typeof P !== 'undefined' && P.GeckoBrowser) || null;
  const pad = (n, w) => String(n).padStart(w || 2, '0');
  const clock = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`; };
  const COLOR = { info: '#cbd5e1', ok: '#4ade80', warn: '#fbbf24', err: '#f87171', net: '#7dd3fc', page: '#c4b5fd' };
  const fmt = (l) => `${clock(l.t)} [${l.level.toUpperCase()}] [${l.acc}] ${l.msg}${l.data ? ' ' + l.data : ''}`;
  const toText = () => lines.map(fmt).join('\n');

  function row(l) {
    const d = document.createElement('div');
    d.style.cssText = `color:${COLOR[l.level] || COLOR.info};padding:1px 0;border-bottom:1px solid rgba(255,255,255,.05)`;
    d.textContent = fmt(l);
    return d;
  }
  function paint() {
    if (!body) return;
    body.replaceChildren(...lines.filter((l) => !onlyWarn || l.level === 'warn' || l.level === 'err').map(row));
    body.scrollTop = body.scrollHeight;
  }
  function log(level, msg, data) {
    let s = '';
    if (data !== undefined && data !== '') { try { s = typeof data === 'string' ? data : JSON.stringify(data); } catch (_) { s = String(data); } }
    const l = { t: Date.now(), level: COLOR[level] ? level : 'info', acc: account, msg: String(msg), data: s.slice(0, 1500) };
    lines.push(l);
    if (lines.length > MAX) lines.shift();
    if (!body || (onlyWarn && l.level !== 'warn' && l.level !== 'err')) return;
    const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    body.append(row(l));
    while (body.childNodes.length > MAX) body.firstChild.remove();
    if (stick) body.scrollTop = body.scrollHeight;
  }
  async function listen() {
    const g = G();
    if (listening || !g || !g.addListener) return;
    listening = true;
    try {
      await g.addListener('skillTrace', (e) => log(e.level, e.msg, e.data));
      await g.addListener('skillShot', (e) => { if (shot && e && e.img) { shot.src = e.img; shot.style.display = 'block'; } });
    } catch (e) { log('warn', 'Peristiwa native tidak tersedia; hanya log aplikasi yang tampil', String((e && e.message) || e)); }
  }
  const btn = (text, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = text; b.onclick = fn;
    b.style.cssText = 'padding:6px 12px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#f1f5f9;cursor:pointer;font:12px system-ui';
    return b;
  };
  function hide() {
    if (root) root.style.display = 'none';
    if (pill) pill.style.display = 'block';
  }
  async function save() {
    const name = `log-skill-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    try { const r = await G().saveFile({ name, content: toText() }); log('ok', 'Log disimpan: ' + ((r && r.where) || name)); }
    catch (e) { log('err', 'Gagal menyimpan log', String((e && e.message) || e)); }
  }
  function build() {
    root = document.createElement('div');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Pemantau pemasangan skill');
    root.style.cssText = 'position:fixed;inset:0;z-index:100000;display:flex;flex-direction:column;gap:8px;padding:12px;background:#0b1120;color:#f1f5f9';
    head = document.createElement('div');
    head.style.cssText = 'font:600 13px system-ui';
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
    const filt = btn('Hanya peringatan', () => { onlyWarn = !onlyWarn; filt.textContent = onlyWarn ? 'Semua log' : 'Hanya peringatan'; paint(); });
    bar.append(filt,
      btn('Salin log', async () => { try { await navigator.clipboard.writeText(toText()); log('ok', 'Log disalin'); } catch (e) { log('err', 'Gagal menyalin', String(e)); } }),
      btn('Simpan log', save),
      btn('Bersihkan', () => { lines.length = 0; paint(); }),
      btn('Kecilkan', hide));
    shot = document.createElement('img');
    shot.alt = 'Cuplikan sesi tersembunyi';
    shot.style.cssText = 'display:none;width:100%;max-height:45vh;object-fit:contain;background:#000;border-radius:8px';
    body = document.createElement('div');
    body.style.cssText = 'flex:1;min-height:0;overflow:auto;font:11px/1.45 monospace;white-space:pre-wrap;word-break:break-all;user-select:text;background:#020617;border-radius:8px;padding:8px';
    root.append(head, bar, shot, body);
    pill = btn('🔍 Log skill', open);
    pill.style.cssText += ';position:fixed;right:10px;bottom:10px;z-index:100000;display:none';
    document.body.append(root, pill);
  }
  function title() {
    if (head) head.textContent = `Pemantau pemasangan skill · akun: ${account}${t0 ? ' · ' + Math.round((Date.now() - t0) / 1000) + ' dtk' : ''}`;
  }
  function open() {
    if (!root) build();
    root.style.display = 'flex'; pill.style.display = 'none';
    title(); paint(); listen();
  }
  async function start(label) {
    open(); t0 = Date.now(); account = '-';
    clearInterval(timer); timer = setInterval(title, 1000);
    log('info', '===== ' + label + ' =====');
    await listen();
  }
  const setAccount = (name) => { account = name || '-'; if (shot) { shot.removeAttribute('src'); shot.style.display = 'none'; } title(); };
  const end = () => { clearInterval(timer); title(); account = '-'; log('info', '===== selesai ====='); };
  window.SkillTrace = { open, start, log, setAccount, end, text: toText };
})();
