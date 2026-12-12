// Sistem tema. Tema dipilih di Control > Tema, disimpan di perangkat, dan dipasang sebelum halaman tampil.
// Menambah tema baru: tambah satu entri di THEMES, lalu tambah blok html[data-theme="id"] di theme.css.
// Tema "premium: true" hanya bisa dipilih kalau Premium aktif (lihat premium.js).
(() => {
  'use strict';
  const KEY = 'theme';
  const FALLBACK = 'toska';   // tema bawaan untuk pengguna baru dan pengganti kalau tema premium tidak boleh dipakai
  // colors = isi kotak pilihan di Control (tiga warna palet, dari kiri atas ke kanan bawah)
  const THEMES = [
    // Default (id internal 'toska'): hitam-toska. Hanya gambar di halaman login yang dipakai dan bisa diganti pengguna (loginOnly = true). Gratis.
    { id: 'toska', name: 'Default', colors: ['#04090a', '#14b8a6', '#99f6e4'], bar: '#04090a', loginOnly: true },
    // Lite: warna polos, tanpa gambar / wallpaper / animasi (noImages = true). Gratis.
    { id: 'lite', name: 'Lite', colors: ['#0f1216', '#5b8def', '#e0b341'], bar: '#0f1216', noImages: true },
    // Id 'default' = Petronas dipertahankan supaya pilihan dan gambar buatan pengguna yang sudah ada tetap terbaca.
    { id: 'default', name: 'Petronas', colors: ['#04070c', '#38bdf8', '#bae6fd'], bar: '#04070c', premium: true },
    { id: 'oracle', name: 'Oracle', colors: ['#0a0504', '#dc2626', '#fbbf24'], bar: '#0a0504', premium: true },
  ];
  const byId = (id) => THEMES.find((t) => t.id === id) || THEMES.find((t) => t.id === FALLBACK);
  const read = () => { try { return localStorage.getItem(KEY) || FALLBACK; } catch (_) { return FALLBACK; } };
  const premiumOn = () => !!(window.Premium && window.Premium.active());

  function apply(id) {
    const t = byId(id);
    document.documentElement.setAttribute('data-theme', t.id);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t.bar);
    return t.id;
  }

  const api = window.Theme = {
    list: THEMES,
    get: () => byId(read()).id,
    noImages: () => !!byId(read()).noImages,       // true = tema ini tidak memakai gambar sama sekali (Lite)
    loginOnly: () => !!byId(read()).loginOnly,     // true = hanya gambar halaman login yang dipakai dan bisa diganti (tema Default)
    noWallpaper: () => { const t = byId(read()); return !!(t.noImages || t.loginOnly); },   // true = tanpa gambar beranda dan riwayat
    isPremium: (id) => !!byId(id).premium,
    // Tema premium dikunci kalau Premium tidak aktif. Mengembalikan false kalau ditolak.
    canUse: (id) => !byId(id).premium || premiumOn(),
    set(id) {
      if (!api.canUse(id)) return false;
      const t = apply(id);
      try { localStorage.setItem(KEY, t); } catch (_) { /* tema tetap terpasang untuk sesi ini */ }
      window.dispatchEvent(new Event('themechange'));
      return true;
    },
    // Kalau tema yang sedang dipakai premium tapi Premium tidak aktif (mis. langganan habis), kembali ke tema bawaan gratis.
    enforce() {
      const cur = api.get();
      if (api.canUse(cur)) return false;
      return api.set(FALLBACK);
    },
  };

  apply(read());
  // meta theme-color belum ada saat skrip ini jalan di <head>: pasang ulang setelah dokumen siap
  document.addEventListener('DOMContentLoaded', () => apply(read()));
  window.addEventListener('premiumchange', () => api.enforce());
})();
