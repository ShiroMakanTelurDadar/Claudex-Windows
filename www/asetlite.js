// Versi ringan model GLB / VRM untuk diunggah ke chat (batas 30 MB). Hanya tekstur yang dikecilkan:
// node, tulang, morph, animasi, dan semua data geometri disalin byte demi byte. File asli tidak diubah.
(function (root) {
  'use strict';
  const MAGIC = 0x46546c67, JSON_T = 0x4e4f534a, BIN_T = 0x004e4942;
  const SIZES = [2048, 1024, 512, 256];   // sisi terpanjang tekstur, dicoba dari yang terbesar

  function parseGlb(u8) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (u8.length < 20 || dv.getUint32(0, true) !== MAGIC) throw new Error('bukan file GLB / VRM yang sah');
    let p = 12, json = null, bin = new Uint8Array(0);
    while (p + 8 <= u8.length) {
      const len = dv.getUint32(p, true), type = dv.getUint32(p + 4, true);
      if (p + 8 + len > u8.length) throw new Error('file GLB terpotong');
      const chunk = u8.subarray(p + 8, p + 8 + len);
      if (type === JSON_T) json = JSON.parse(new TextDecoder().decode(chunk));
      else if (type === BIN_T) bin = chunk;
      p += 8 + len;
    }
    if (!json) throw new Error('GLB tanpa bagian JSON');
    return { json, bin };
  }

  const pad4 = (n) => (n + 3) & ~3;
  function buildGlb(json, bin) {
    const j = new TextEncoder().encode(JSON.stringify(json));
    const jl = pad4(j.length), bl = pad4(bin.length);
    const out = new Uint8Array(12 + 8 + jl + (bl ? 8 + bl : 0));
    const dv = new DataView(out.buffer);
    dv.setUint32(0, MAGIC, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
    dv.setUint32(12, jl, true); dv.setUint32(16, JSON_T, true);
    out.fill(0x20, 20, 20 + jl); out.set(j, 20);
    if (bl) { dv.setUint32(20 + jl, bl, true); dv.setUint32(24 + jl, BIN_T, true); out.set(bin, 28 + jl); }
    return out;
  }

  // encode(bytes, mime, sisiMaks) -> Promise<Uint8Array> (mime sama dengan masukan)
  async function repack(src, encode, maxSide) {
    const json = JSON.parse(JSON.stringify(src.json));
    const views = json.bufferViews || [];
    // meshopt menyimpan posisi data di ekstensinya sendiri: menyusun ulang buffer akan merusaknya
    if (views.some((v) => v.extensions && v.extensions.EXT_meshopt_compression)) throw new Error('model memakai kompresi meshopt, teksturnya tidak bisa dikecilkan di sini');
    const repl = new Map();
    for (const img of json.images || []) {
      const i = img.bufferView;
      if (i == null || !/^image\/(png|jpeg)$/.test(img.mimeType || '') || repl.has(i)) continue;
      const v = views[i];
      if (!v || (v.buffer || 0) !== 0) continue;
      const old = src.bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
      const next = await encode(old, img.mimeType, maxSide);
      if (next && next.length < old.length) repl.set(i, next);
    }
    const parts = [];
    let at = 0;
    views.forEach((v, i) => {
      if ((v.buffer || 0) !== 0) return;
      const data = repl.get(i) || src.bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
      parts.push([at, data]);
      v.byteOffset = at; v.byteLength = data.length;
      at = pad4(at + data.length);
    });
    const bin = new Uint8Array(at);
    for (const [o, d] of parts) bin.set(d, o);
    if (json.buffers && json.buffers[0]) json.buffers[0].byteLength = at;
    return { glb: buildGlb(json, bin), shrunk: repl.size };
  }

  // Nama-nama yang dipakai kode proyek. Dipakai untuk membandingkan asli vs ringan dan untuk ringkasan teks.
  function names(json) {
    const nodes = json.nodes || [];
    const joints = new Set();
    for (const s of json.skins || []) for (const j of s.joints || []) joints.add((nodes[j] && nodes[j].name) || `node_${j}`);
    const morphs = new Set();
    for (const m of json.meshes || []) {
      const t = (m.extras && m.extras.targetNames) || ((m.primitives || [])[0] || {}).extras && m.primitives[0].extras.targetNames;
      for (const n of t || []) morphs.add(n);
    }
    return { nodes: nodes.map((n, i) => n.name || `node_${i}`), bones: [...joints], morphs: [...morphs], animations: (json.animations || []).map((a, i) => a.name || `anim_${i}`) };
  }

  async function lighten(u8, encode, maxBytes) {
    const src = parseGlb(u8);
    const want = JSON.stringify(names(src.json));
    let best = null;
    for (const side of SIZES) {
      const r = await repack(src, encode, side);
      best = { data: r.glb, side, shrunk: r.shrunk };
      if (r.glb.length <= maxBytes) break;
    }
    if (best.data.length > maxBytes) throw new Error('masih di atas batas walau tekstur sudah dikecilkan (geometri / morph-nya besar)');
    if (JSON.stringify(names(parseGlb(best.data).json)) !== want) throw new Error('nama tulang / morph / animasi berubah setelah diringankan');
    return best;
  }

  // Ringkasan teks ("inspeksi saja") untuk model yang tidak bisa diunggah
  function summary(fileName, size, u8) {
    const out = [`MODEL: ${fileName}`, `Ukuran asli: ${(size / 1048576).toFixed(1)} MB. File TIDAK diunggah; yang asli tetap di komputer pemilik proyek.`];
    let n = null;
    try { n = u8 ? names(parseGlb(u8).json) : null; } catch (_) { n = null; }
    if (!n) return out.concat('Isi file tidak bisa dibaca (bukan GLB / VRM). Jangan mengarang nama tulang atau morph.').join('\n');
    for (const [label, list] of [['TULANG', n.bones], ['MORPH', n.morphs], ['ANIMASI', n.animations], ['NODE', n.nodes]]) out.push('', `${label} (${list.length}):`, ...list.map((x) => '- ' + x));
    return out.join('\n');
  }

  // Penyandi tekstur di aplikasi (canvas). PNG tetap PNG supaya alpha tidak hilang.
  async function canvasEncode(bytes, mime, maxSide) {
    const bmp = await createImageBitmap(new Blob([bytes], { type: mime }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    if (k === 1) { bmp.close(); return null; }
    const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    const blob = await c.convertToBlob({ type: mime, quality: 0.9 });
    return new Uint8Array(await blob.arrayBuffer());
  }

  // Versi "rangka saja" untuk diunggah: JSON utuh (tulang, morph, hierarki, batas mesh) + tekstur kecil untuk warna (theme.py).
  // Data geometri dan animasi dibuang. File asli tetap di komputer dan menimpa versi ini saat Ekstrak.
  async function rigOnly(u8, encode) {
    const src = parseGlb(u8);
    const json = JSON.parse(JSON.stringify(src.json));
    const views = json.bufferViews || [];
    const keep = new Map();
    for (const img of json.images || []) {
      if (/^data:/.test(img.uri || '')) img.uri = '';
      const i = img.bufferView;
      if (i == null || keep.has(i) || !views[i] || (views[i].buffer || 0) !== 0) continue;
      const old = src.bin.subarray(views[i].byteOffset || 0, (views[i].byteOffset || 0) + views[i].byteLength);
      let next = null;
      try { if (/^image\/(png|jpeg)$/.test(img.mimeType || '')) next = await encode(old, img.mimeType, 128); } catch (_) { next = null; }
      keep.set(i, next && next.length < old.length ? next : old);
    }
    let at = 0;
    const parts = [];
    views.forEach((v, i) => {
      const d = keep.get(i);
      v.buffer = 0; v.byteOffset = at; v.byteLength = d ? d.length : 0;
      delete v.extensions;
      if (d) { parts.push([at, d]); at = pad4(at + d.length); }
    });
    const bin = new Uint8Array(at);
    for (const [o, d] of parts) bin.set(d, o);
    if (json.buffers) json.buffers = at ? [{ byteLength: at }] : [];
    json.asset = json.asset || { version: '2.0' };
    json.asset.extras = Object.assign({}, json.asset.extras, { claudexRig: true });
    return buildGlb(json, bin);
  }

  const api = { parseGlb, buildGlb, names, lighten, rigOnly, summary, canvasEncode };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AsetLite = api;
})(typeof window !== 'undefined' ? window : globalThis);
