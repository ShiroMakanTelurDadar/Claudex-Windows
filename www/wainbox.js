// Antrean prompt dari bot WhatsApp (khusus Windows). Bot menulis Projects/_wa/in/<id>/{lampiran..., req.json};
// di sini dibuat proyek estafet biasa (batas Free dan kunci Premium tetap berlaku) lalu dijalankan bergantian.
(function () {
  'use strict';
  const Cap = window.Capacitor;
  if (!Cap || !Cap.getPlatform || Cap.getPlatform() !== 'electron') return;
  const RC = window.RelayCore;
  const QUEUE = '_wa/queue.json';
  const EVERY = 10000;
  let busy = false, running = false;

  const fs = () => window.Relay.fs;
  const reply = (id, text) => fs().write(`_wa/out/${id}.txt`, text);
  const locked = (t) => RC.needsPremium(t) && !(window.Premium && (t === 's' ? Premium.active && Premium.active() : Premium.has && Premium.has(t === 'shiro' ? 'vid' : t)));
  async function readQueue() { try { return JSON.parse((await fs().read(QUEUE)) || '[]'); } catch (_) { return []; } }
  const writeQueue = (q) => fs().write(QUEUE, JSON.stringify(q));

  async function accept(id) {
    const dir = `_wa/in/${id}`;
    const raw = await fs().read(`${dir}/req.json`);
    if (!raw) return;   // draf belum dikirim
    try {
      const req = JSON.parse(raw);
      const type = req.type, T = RC.typeInfo(type), L = RC.limitsFor(type);
      const name = RC.safeName(req.name), prompt = String(req.prompt || '').trim();
      if (!T || !name) throw new Error('permintaan tidak dikenal');
      if (locked(type)) throw new Error(`${T.label} belum ada di paketmu`);
      if (prompt.length < 20) throw new Error('prompt minimal 20 karakter');
      if (L && prompt.length > L.maxBrief) throw new Error(`prompt maksimal ${L.maxBrief} karakter`);
      const sizes = new Map((await fs().list(dir)).map((f) => [f.path, f.size]));
      const files = (req.files || []).filter((f) => sizes.has(f) && RC.safePath(f) === f && !f.includes('/'));
      const bad = files.filter((f) => !RC.isAttach(f, type));
      if (bad.length) throw new Error('jenis file ditolak: ' + bad.join(', '));
      const max = L ? L.maxAttach : RC.attachLimit(type);
      if (files.length > max) throw new Error(`maksimal ${max} lampiran`);
      if (L && files.some((f) => sizes.get(f) > L.maxFileBytes)) throw new Error(`lampiran maksimal ${Math.round(L.maxFileBytes / 1048576)} MB per file`);
      // Urutan akun: yang siap dulu, lalu yang resetnya paling dekat
      const at = (a) => (a.status === 'working' && Date.parse(a.resetAt) > Date.now() ? Date.parse(a.resetAt) : 0);
      let pool = accounts.filter((a) => !(a.check && a.check.state === 'loggedout')).sort((a, b) => at(a) - at(b)).map((a) => a.id);
      if (!pool.length) throw new Error('tidak ada akun yang login');
      if (L) pool = pool.slice(0, L.maxPool);
      await window.Relay.refreshJobs();
      const job = await window.Relay.createProject(name, prompt, pool, type);
      if (type === 'doc') {   // Doc memakai template: baris pertama = judul, seluruh prompt = catatan tambahan
        job.form = RC.normDocForm({ judul: prompt.split('\n')[0].slice(0, 200), tambahan: prompt, mode: files.some((f) => /\.(docx?|pdf)$/i.test(f)) ? 'lampiran' : 'laporan' });
        await fs().write(`${name}/In/brief.md`, RC.buildDocBrief(job.form));
        await window.Relay.saveJob(job);
      }
      for (const f of files) await Cap.Plugins.GeckoBrowser.projMove({ from: `${dir}/${f}`, to: `${name}/In/${f}` });
      await writeQueue((await readQueue()).concat({ id, name }));
      await reply(id, `Claudex menerima "${name}" (${files.length} lampiran).`);
    } catch (e) {
      await reply(id, 'Claudex menolak: ' + ((e && e.message) || e));
    }
    await fs().del(dir);
  }

  async function start() {
    if (running || window.Relay.isRunning() || (typeof checking !== 'undefined' && (checking || resumeBusy))) return;
    if (window.AnswerMode && window.AnswerMode.active) return;
    const q = await readQueue();
    if (!q.length) return;
    const { id, name } = q[0];
    running = true;
    // runJob baru selesai setelah proyek selesai / berhenti: tidak ditunggu di sini supaya permintaan baru tetap diterima
    window.Relay.runJob(name).then(async () => {
      const j = await window.Relay.loadJob(name);
      if (j && j.status === 'queued') return;   // belum sempat jalan: dicoba lagi
      await writeQueue((await readQueue()).filter((x) => x.id !== id));
    }).catch((e) => console.error(e)).finally(() => { running = false; });
  }

  async function tick() {
    if (busy || !window.Relay || !window.Relay.ready() || typeof accounts === 'undefined' || !accounts.length) return;
    busy = true;
    try {
      for (const id of await fs().dirs('_wa/in')) await accept(id);
      await start();
    } catch (e) { console.error(e); }
    finally { busy = false; }
  }

  Auth.ready.then(() => setInterval(tick, EVERY));
})();
