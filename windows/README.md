# Claudex untuk Windows

Versi Windows dari Claudex (Electron). Antarmuka `www/` sama persis dengan versi Android; lapisan native Android (GeckoView, Capacitor) diganti `windows/src/*`.

## Build di GitHub

1. Push repo ini ke GitHub (branch `main` atau `master`).
2. Workflow **Build Windows** (`.github/workflows/build-windows.yml`) jalan otomatis, atau manual: Actions > Build Windows > Run workflow.
3. Hasil ada di **Releases** (tag `windows-latest`) dan di artifact `Claudex-windows`:
   - `Claudex-<versi>-x64.exe` : installer (NSIS)
   - `Claudex-Portable-<versi>.exe` : portable, tanpa instal

Tidak perlu secret apa pun. Tidak ada tanda tangan kode, jadi Windows SmartScreen akan menampilkan "Windows protected your PC": klik **More info > Run anyway**.

## Build di komputer sendiri

```
cd windows
npm install
npm run start     # jalankan langsung
npm run dist      # buat installer di windows/dist
```

## Yang berubah dibanding Android

| Android | Windows |
| --- | --- |
| GeckoView, satu `contextId` per akun | Chromium, satu partisi `persist:acc-<id>` per akun (login terpisah) |
| Ekstensi `limitwatch` Firefox | `content.js` yang sama, disuntikkan ke halaman claude.ai; `browser.runtime.sendMessage` dijembatani IPC |
| Sesi tersembunyi (overlay 2 px) | Jendela tak terlihat (opacity 0, tanpa ikon taskbar) |
| Tombol melayang Home / Refresh / Paste | Menu jendela akun: Beranda (Alt+Home), Muat ulang (F5), Isi email akun (Ctrl+E) |
| Notifikasi alarm sistem, cek saat app tertutup | Notifikasi Windows; app tetap hidup di baki sistem saat jendela ditutup (Keluar lewat menu baki) |
| Download ke `Download/Claudex` | `Downloads\Claudex\<proyek>` |
| Data di `files/Projects` | `%APPDATA%\Claudex\Projects` |

## Belum ada di Windows

- **Mode Jawab** (tombol ▶ di atas aplikasi lain, OCR layar, Aksesibilitas): khusus Android. Tombolnya tetap tampil tapi menolak dengan pesan galat.
- **Cek saat aplikasi benar-benar tertutup** (alarm sistem): di Windows app harus tetap berjalan (baki sistem). Setelah "Keluar", jadwal berhenti.
- **Estafet latar belakang native** (`NativeChain`): tidak perlu, karena jendela utama tidak dijeda saat di belakang.
- **Pasang skill (🧩)** dan **estafet** memakai logika JS yang sama dan sudah porting jalurnya (unggah file, unduh zip), tetapi belum diuji di claude.ai sungguhan. Halaman Cloudflare dapat menolak sesi tersembunyi; kalau begitu, buka akun lewat 🔗 dan selesaikan pemeriksaannya sekali.

## Uji otomatis (Linux, opsional)

```
cd windows && npm install
xvfb-run -a npx electron --no-sandbox test/smoke-main.js
```
Menjalankan jendela tersembunyi terhadap server palsu: membuktikan jembatan IPC, deteksi limit, dan penyimpanan proyek.
