package com.claudex.app;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.Settings;
import android.media.projection.MediaProjectionManager;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;
import android.widget.Toast;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;
import org.mozilla.geckoview.GeckoResult;
import org.mozilla.geckoview.GeckoRuntime;
import org.mozilla.geckoview.GeckoSession;
import org.mozilla.geckoview.GeckoSessionSettings;
import org.mozilla.geckoview.GeckoView;
import org.mozilla.geckoview.WebExtension;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Locale;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(GeckoBrowser.class);
        super.onCreate(savedInstanceState);
        sActivityAlive = true;
    }

    @Override
    public void onDestroy() {
        sActivityAlive = false;
        super.onDestroy();
    }

    // Hasil pengecekan satu akun di sesi browser tersembunyi
    interface CheckCallback {
        void done(JSObject res);
    }

    // Jembatan JS -> native: open, check, takePending
    @CapacitorPlugin(name = "GeckoBrowser")
    public static class GeckoBrowser extends Plugin {
        private static GeckoBrowser sInstance;
        // Status halaman (limit / busy / reset / idle / loggedout) yang terdeteksi saat layar utama sedang di belakang browser.
        // Tiap item: {accountId, state, text, url, waktu-ms}
        private static final ArrayList<String[]> PENDING = new ArrayList<>();

        @Override
        public void load() {
            try { keepWebViewRunning(); } catch (Throwable ignored) { }
            sInstance = this;
            GeckoActivity.sHost = new WeakReference<>(getActivity());
        }

        @Override
        protected void handleOnResume() {
            super.handleOnResume();
            GeckoActivity.sHost = new WeakReference<>(getActivity());
            GeckoActivity.sHostVisible = true;
        }

        @Override
        protected void handleOnPause() {
            super.handleOnPause();
            GeckoActivity.sHostVisible = false;
            keepWebViewRunning();
        }

        @Override
        protected void handleOnStop() {
            super.handleOnStop();
            keepWebViewRunning();
        }

        // Saat aplikasi di belakang, jangan biarkan timer/JS tampilan utama dijeda (orkestrasi proyek ada di sana)
        private void keepWebViewRunning() {
            try {
                android.webkit.WebView w = getBridge().getWebView();
                if (w != null) {
                    w.onResume();
                    w.resumeTimers();
                    if (Build.VERSION.SDK_INT >= 26) w.setRendererPriorityPolicy(android.webkit.WebView.RENDERER_PRIORITY_IMPORTANT, false);
                }
            } catch (Throwable ignored) { }
        }

        // Layanan latar depan: menjaga proses aplikasi tetap hidup supaya cek otomatis dan pancingan jalan walau layar mati / aplikasi diminimalkan
        @PluginMethod
        public void keepAlive(PluginCall call) {
            boolean on = call.getBoolean("on", true);
            try {
                Intent i = new Intent(getContext(), KeepAliveService.class);
                if (on) {
                    if (Build.VERSION.SDK_INT >= 26) getContext().startForegroundService(i);
                    else getContext().startService(i);
                } else {
                    getContext().stopService(i);
                }
                call.resolve();
            } catch (Exception e) {
                call.reject("keepAlive gagal: " + e.getMessage());
            }
        }

        // Dipanggil dari GeckoActivity saat halaman melapor status
        static synchronized void emit(String accountId, String state, String text, String url) {
            long now = System.currentTimeMillis();
            boolean dup = false;
            if (!PENDING.isEmpty()) {
                String[] last = PENDING.get(PENDING.size() - 1);
                if (last[0].equals(accountId) && last[1].equals(state) && last[2].equals(text)) {
                    // Laporan yang sama (mis. heartbeat busy): cukup perbarui url dan waktunya
                    last[3] = url;
                    last[4] = String.valueOf(now);
                    dup = true;
                }
            }
            if (!dup) {
                PENDING.add(new String[]{accountId, state, text, url, String.valueOf(now)});
                if (PENDING.size() > 20) PENDING.remove(0);
            }
            if (sInstance != null) {
                JSObject data = new JSObject();
                data.put("accountId", accountId);
                data.put("state", state);
                data.put("text", text);
                data.put("url", url);
                data.put("at", now);
                sInstance.notifyListeners("pageText", data);
            }
        }

        @PluginMethod
        public void open(PluginCall call) {
            Intent i = new Intent(getActivity(), GeckoActivity.class);
            i.putExtra("accountId", call.getString("accountId", "default"));
            i.putExtra("url", call.getString("url", "https://claude.ai/new"));
            i.putExtra("email", call.getString("email", ""));
            i.putExtra("command", call.getString("command", ""));
            getActivity().startActivity(i);
            call.resolve();
        }

        // Mode Jawab: tombol ▶ dan 💬 di atas aplikasi lain. ▶ memotret layar, OCR, lalu kirim ke Claude sebagai file .md. Semua fitur lain dijeda selama aktif.
        // Butuh izin "Tampil di atas aplikasi lain" dan izin rekam layar (dialog sistem tiap kali dimulai). TIDAK butuh layanan Aksesibilitas.
        @PluginMethod
        public void answerStart(PluginCall call) {
            Context c = getContext().getApplicationContext();
            if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(c)) {
                call.reject("overlay");
                return;
            }
            try {
                MediaProjectionManager mpm = (MediaProjectionManager) c.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
                startActivityForResult(call, mpm.createScreenCaptureIntent(), "answerProjResult");
            } catch (Throwable e) {
                call.reject("capture");
            }
        }

        @ActivityCallback
        private void answerProjResult(PluginCall call, ActivityResult result) {
            if (call == null) return;
            if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
                call.reject("capture");
                return;
            }
            Context c = getContext().getApplicationContext();
            AnswerCapture.start(c, result.getResultCode(), result.getData());
            float alpha = call.getFloat("alpha", AnswerOverlay.savedAlpha(c));
            AnswerOverlay.setAlpha(c, alpha);
            // Urutan akun (prioritas): kalau akun yang dipakai kena limit, pindah ke akun berikutnya
            ArrayList<String[]> pool = new ArrayList<>();
            try {
                JSArray ja = call.getArray("pool");
                if (ja != null) {
                    for (int i = 0; i < ja.length(); i++) {
                        JSONObject o = ja.getJSONObject(i);
                        pool.add(new String[]{o.optString("id", ""), o.optString("email", ""), o.optString("name", "")});
                    }
                }
            } catch (Throwable ignored) { }
            AnswerOverlay.setPool(pool);
            AnswerOverlay.start(c, call.getString("accountId", "default"), call.getString("email", ""), alpha);
            try { getActivity().moveTaskToBack(true); } catch (Throwable ignored) { }   // kembali ke aplikasi yang tadi dibuka
            call.resolve();
        }

        @PluginMethod
        public void answerStop(PluginCall call) {
            AnswerOverlay.stop();
            call.resolve();
        }

        // Keburaman tombol dan gelembung (0.1 .. 1), berlaku langsung
        @PluginMethod
        public void answerAlpha(PluginCall call) {
            AnswerOverlay.setAlpha(getContext().getApplicationContext(), call.getFloat("alpha", 0.7f));
            call.resolve();
        }

        @PluginMethod
        public void answerState(PluginCall call) {
            Context c = getContext().getApplicationContext();
            JSObject r = new JSObject();
            r.put("active", AnswerOverlay.sActive);
            r.put("a11y", true);   // tidak dipakai lagi (tanpa Aksesibilitas); tetap dikirim supaya tampilan lama tidak salah baca
            r.put("overlay", Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(c));
            r.put("alpha", (double) AnswerOverlay.savedAlpha(c));
            call.resolve(r);
        }

        static void emitAnswerState(boolean active) {
            if (sInstance == null) return;
            JSObject data = new JSObject();
            data.put("active", active);
            sInstance.notifyListeners("answerState", data);
        }

        static void emitAnswerSwitch(String from, String to, String why) {
            if (sInstance == null) return;
            JSObject data = new JSObject();
            data.put("from", from);
            data.put("to", to);
            data.put("why", why);
            sInstance.notifyListeners("answerSwitch", data);
        }

        static void emitAnswerClosed(String why) {
            if (sInstance == null) return;
            JSObject data = new JSObject();
            data.put("why", why);
            sInstance.notifyListeners("answerClosed", data);
        }

        // Simpan teks (backup) sebagai file di folder Download. Android 10+ tanpa izin tambahan.
        @PluginMethod
        public void saveFile(PluginCall call) {
            String name = call.getString("name", "backup.json");
            String content = call.getString("content", "");
            String mime = call.getString("mime", "application/json");
            try {
                byte[] data = content.getBytes(StandardCharsets.UTF_8);
                JSObject r = new JSObject();
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentResolver cr = getContext().getContentResolver();
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                    v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                    v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                    if (uri == null) { call.reject("Tidak bisa membuat file"); return; }
                    OutputStream os = cr.openOutputStream(uri);
                    if (os == null) { call.reject("Tidak bisa menulis file"); return; }
                    try { os.write(data); } finally { os.close(); }
                    r.put("where", "Download/" + name);
                } else {
                    // Android 9 ke bawah: folder khusus aplikasi (tanpa izin penyimpanan)
                    File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) { call.reject("Penyimpanan tidak tersedia"); return; }
                    if (!dir.exists()) dir.mkdirs();
                    File f = new File(dir, name);
                    FileOutputStream os = new FileOutputStream(f);
                    try { os.write(data); } finally { os.close(); }
                    r.put("where", f.getAbsolutePath());
                }
                r.put("saved", true);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Gagal menyimpan: " + e.getMessage());
            }
        }

        // Cek satu akun di belakang layar: muat chat di sesi tersembunyi, tunggu laporan halaman, lalu tutup
        @PluginMethod
        public void check(final PluginCall call) {
            final String accountId = call.getString("accountId", "default");
            final String url = call.getString("url", "https://claude.ai/new");
            Integer t = call.getInt("timeoutMs", 240000);
            final int timeout = t == null ? 240000 : t;
            GeckoActivity.runCheck(getContext().getApplicationContext(), accountId, url, timeout,
                    new CheckCallback() {
                        @Override
                        public void done(JSObject res) {
                            call.resolve(res);
                        }
                    });
        }

        // Batalkan pengecekan / pancingan yang sedang berjalan (sesi tersembunyi ditutup di putaran polling berikutnya)
        @PluginMethod
        public void cancelCheck(final PluginCall call) {
            GeckoActivity.sCancel = true;
            call.resolve();
        }

        // Status perangkat: Wi-Fi, sedang mengisi daya, data seluler (dipakai syarat "hanya saat Wi-Fi / mengisi daya")
        @PluginMethod
        public void deviceState(PluginCall call) {
            call.resolve(DeviceInfo.read(getContext().getApplicationContext()));
        }

        // Pancingan satu akun di sesi tersembunyi.
        // mode "send"  : buka chat baru, kirim "Hi", tunggu kalimat balasan Claude, laporkan limit / free
        // mode "verify": buka chat pancingan (url), baca status limit di dalamnya
        // mode "delete": buka chat pancingan (url) lalu hapus chat itu (setelah pengecekan akun selesai)
        @PluginMethod
        public void bait(final PluginCall call) {
            final String accountId = call.getString("accountId", "default");
            final String url = call.getString("url", "https://claude.ai/new");
            final String rawMode = call.getString("mode", "send");
            final String mode = "verify".equals(rawMode) ? "verify" : "delete".equals(rawMode) ? "delete" : "continue".equals(rawMode) ? "continue"
                    : "work".equals(rawMode) ? "work" : "dump".equals(rawMode) ? "dump" : "collect".equals(rawMode) ? "collect" : "uploadtest".equals(rawMode) ? "uploadtest" : "skill".equals(rawMode) ? "skill" : "send";
            // Lampiran (path relatif terhadap Projects) dan nama zip hasil yang diharapkan (mode "work" / "collect")
            final ArrayList<String> ups = new ArrayList<>();
            try {
                JSArray ja = call.getArray("uploads");
                if (ja != null) for (int i = 0; i < ja.length(); i++) ups.add(ja.getString(i));
            } catch (Exception ignored) {
            }
            GeckoActivity.sNextUploads = ups;
            GeckoActivity.sNextExpect = call.getString("expect", "");
            GeckoActivity.sProjRoot = projRoot();
            GeckoActivity.sNextProject = call.getString("project", "");
            // mode "continue": kirim Continue / command ke chat akun di sesi tersembunyi (tanpa membuka browser)
            // mode "work"    : (estafet) chat baru, kirim prompt langkah, tunggu sampai selesai / limit. Hasil: teks akhir, salinan parsial, data percakapan
            // mode "dump"    : buka chat (url), ambil data percakapan lewat API internal claude.ai, tanpa mengirim apa pun
            final String command = call.getString("command", "");
            Integer t = call.getInt("timeoutMs", 240000);
            final int timeout = t == null ? 240000 : t;
            // Estafet di latar belakang: kalau JS menyertakan "chain", native boleh menyelesaikan tahap-tahap berikutnya sendiri
            // saat aplikasi di belakang (lihat NativeChain). Tanpa "chain" perilaku sama seperti biasa.
            final NativeChain chain = "work".equals(mode) ? NativeChain.create(getContext().getApplicationContext(), call, call.getObject("chain"), projRoot()) : null;
            GeckoActivity.runBait(getContext().getApplicationContext(), accountId, url, mode, command, timeout,
                    new CheckCallback() {
                        @Override
                        public void done(JSObject res) {
                            if (chain != null) chain.onResult(res);
                            else call.resolve(res);
                        }
                    });
        }

        // ---- Penyimpanan proyek (estafet) ----
        // Semua file proyek ada di <files>/Projects/<nama>/{In,Out,State}. Path dari JS selalu relatif terhadap folder Projects.
        private File projRoot() {
            File d = new File(getContext().getFilesDir(), "Projects");
            if (!d.exists()) d.mkdirs();
            return d;
        }

        private File projFile(String rel) throws Exception {
            if (rel == null) rel = "";
            rel = rel.replace('\\', '/');
            if (rel.startsWith("/") || rel.contains("..")) throw new Exception("path tidak valid");
            File root = projRoot();
            File f = rel.isEmpty() ? root : new File(root, rel);
            String rp = root.getCanonicalPath();
            String fp = f.getCanonicalPath();
            if (!fp.equals(rp) && !fp.startsWith(rp + File.separator)) throw new Exception("path tidak valid");
            return f;
        }

        private static byte[] readAll(File f) throws Exception {
            java.io.FileInputStream in = new java.io.FileInputStream(f);
            try {
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
                return bo.toByteArray();
            } finally {
                in.close();
            }
        }

        private static void deleteTree(File f) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTree(k);
            f.delete();
        }

        private static void walk(File dir, String prefix, JSArray out) {
            File[] kids = dir.listFiles();
            if (kids == null) return;
            for (File k : kids) {
                String rel = prefix.isEmpty() ? k.getName() : prefix + "/" + k.getName();
                if (k.isDirectory()) {
                    walk(k, rel, out);
                } else {
                    JSObject o = new JSObject();
                    o.put("path", rel);
                    o.put("size", k.length());
                    o.put("mtime", k.lastModified());
                    out.put(o);
                }
            }
        }

        // Tulis file (teks, atau base64 kalau b64 = true). Ditulis ke file sementara dulu lalu di-rename, supaya file lama tidak rusak kalau terputus.
        @PluginMethod
        public void projWrite(PluginCall call) {
            try {
                File f = projFile(call.getString("path", ""));
                if (f.equals(projRoot())) { call.reject("path kosong"); return; }
                String content = call.getString("content", "");
                boolean b64 = call.getBoolean("b64", false);
                boolean append = call.getBoolean("append", false);
                byte[] data = b64 ? android.util.Base64.decode(content, android.util.Base64.DEFAULT) : content.getBytes(StandardCharsets.UTF_8);
                File dir = f.getParentFile();
                if (dir != null && !dir.exists()) dir.mkdirs();
                if (append) {
                    FileOutputStream os = new FileOutputStream(f, true);
                    try { os.write(data); } finally { os.close(); }
                } else {
                    File tmp = new File(dir, f.getName() + ".tmp");
                    FileOutputStream os = new FileOutputStream(tmp);
                    try { os.write(data); os.getFD().sync(); } finally { os.close(); }
                    if (f.exists()) f.delete();
                    if (!tmp.renameTo(f)) { call.reject("rename gagal"); return; }
                }
                JSObject r = new JSObject();
                r.put("size", f.length());
                call.resolve(r);
            } catch (Exception e) {
                call.reject("projWrite gagal: " + e.getMessage());
            }
        }

        @PluginMethod
        public void projRead(PluginCall call) {
            try {
                File f = projFile(call.getString("path", ""));
                JSObject r = new JSObject();
                if (!f.isFile()) {
                    r.put("exists", false);
                    call.resolve(r);
                    return;
                }
                byte[] data = readAll(f);
                boolean b64 = call.getBoolean("b64", false);
                r.put("exists", true);
                r.put("size", data.length);
                r.put("content", b64 ? android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP) : new String(data, StandardCharsets.UTF_8));
                call.resolve(r);
            } catch (Exception e) {
                call.reject("projRead gagal: " + e.getMessage());
            }
        }

        // Daftar file di bawah satu folder (rekursif). Kalau folder belum ada: daftar kosong. dirs = true: hanya nama sub-folder tingkat pertama.
        @PluginMethod
        public void projList(PluginCall call) {
            try {
                File d = projFile(call.getString("path", ""));
                JSArray arr = new JSArray();
                if (call.getBoolean("dirs", false)) {
                    File[] kids = d.listFiles();
                    if (kids != null) for (File k : kids) if (k.isDirectory()) arr.put(k.getName());
                } else if (d.isDirectory()) {
                    walk(d, "", arr);
                }
                JSObject r = new JSObject();
                r.put("items", arr);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("projList gagal: " + e.getMessage());
            }
        }

        @PluginMethod
        public void projDelete(PluginCall call) {
            try {
                File f = projFile(call.getString("path", ""));
                if (f.equals(projRoot())) { call.reject("tidak boleh menghapus folder utama"); return; }
                if (f.exists()) deleteTree(f);
                call.resolve();
            } catch (Exception e) {
                call.reject("projDelete gagal: " + e.getMessage());
            }
        }

        // Pindahkan / ganti nama satu file proyek (dipakai untuk zip hasil unduhan: _incoming/... -> <proyek>/Out/stage_NN.zip)
        @PluginMethod
        public void projMove(PluginCall call) {
            try {
                File from = projFile(call.getString("from", ""));
                File to = projFile(call.getString("to", ""));
                if (!from.isFile()) { call.reject("file asal tidak ada"); return; }
                File dir = to.getParentFile();
                if (dir != null && !dir.exists()) dir.mkdirs();
                if (to.exists()) to.delete();
                if (!from.renameTo(to)) {
                    FileOutputStream os = new FileOutputStream(to);
                    try { os.write(readAll(from)); } finally { os.close(); }
                    from.delete();
                }
                JSObject r = new JSObject();
                r.put("size", to.length());
                call.resolve(r);
            } catch (Exception e) {
                call.reject("projMove gagal: " + e.getMessage());
            }
        }

        // Jalur manual lama: tidak dipakai lagi oleh unggah otomatis, tapi dipanggil relay.js; cukup diterima.
        @PluginMethod
        public void setUploads(PluginCall call) {
            call.resolve();
        }

        // Salin satu file proyek ke folder Download (Android 10+ tanpa izin tambahan) supaya bisa dibuka aplikasi lain.
        // Disalin per potongan (file besar tidak dimuat utuh ke memori). Hasil: where, uri (content://), size, mime.
        @PluginMethod
        public void projExport(PluginCall call) {
            try {
                File f = projFile(call.getString("path", ""));
                if (!f.isFile()) { call.reject("file tidak ada"); return; }
                String name = call.getString("name", f.getName());
                // Semua hasil unduhan masuk ke Download/Claudex/[subfolder proyek]/ supaya tidak tercampur dengan unduhan lain
                String sub = safeFolder(call.getString("folder", ""));
                String relDir = Environment.DIRECTORY_DOWNLOADS + "/Claudex" + (sub.isEmpty() ? "" : "/" + sub);
                String ext = name.lastIndexOf('.') >= 0 ? name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT) : "";
                String mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (mime == null) mime = "application/octet-stream";
                JSObject r = new JSObject();
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentResolver cr = getContext().getContentResolver();
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                    v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                    v.put(MediaStore.MediaColumns.RELATIVE_PATH, relDir);
                    Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                    if (uri == null) { call.reject("Tidak bisa membuat file"); return; }
                    OutputStream os = cr.openOutputStream(uri);
                    if (os == null) { call.reject("Tidak bisa menulis file"); return; }
                    copyStream(f, os);
                    r.put("where", "Download" + relDir.substring(Environment.DIRECTORY_DOWNLOADS.length()) + "/" + name);
                    r.put("uri", uri.toString());
                } else {
                    File base = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (base == null) { call.reject("Penyimpanan tidak tersedia"); return; }
                    File dir = new File(base, "Claudex" + (sub.isEmpty() ? "" : "/" + sub));
                    if (!dir.exists()) dir.mkdirs();
                    File out = new File(dir, name);
                    copyStream(f, new FileOutputStream(out));
                    r.put("where", out.getAbsolutePath());
                }
                r.put("size", f.length());
                r.put("mime", mime);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("projExport gagal: " + e.getMessage());
            }
        }

        // Nama subfolder aman: tanpa pemisah path dan karakter terlarang, maksimal 80 karakter. Kosong = langsung di Download/Claudex.
        private static String safeFolder(String raw) {
            String t = raw == null ? "" : raw.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
            while (t.startsWith(".")) t = t.substring(1);
            if (t.length() > 80) t = t.substring(0, 80).trim();
            return t;
        }

        private static void copyStream(File src, OutputStream os) throws Exception {
            java.io.FileInputStream in = new java.io.FileInputStream(src);
            try {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                os.flush();
            } finally {
                try { in.close(); } catch (Exception ignore) {}
                os.close();
            }
        }

        // Buka file hasil unduhan dengan aplikasi lain (mode "view") atau bagikan (mode "send"). uri = content:// dari projExport.
        @PluginMethod
        public void openExported(PluginCall call) {
            try {
                String u = call.getString("uri", "");
                if (u == null || u.isEmpty()) { call.reject("uri kosong"); return; }
                String mime = call.getString("mime", "*/*");
                boolean send = "send".equals(call.getString("mode", "view"));
                Uri uri = Uri.parse(u);
                Intent i;
                if (send) {
                    i = new Intent(Intent.ACTION_SEND);
                    i.setType(mime);
                    i.putExtra(Intent.EXTRA_STREAM, uri);
                    i = Intent.createChooser(i, "Bagikan file");
                } else {
                    i = new Intent(Intent.ACTION_VIEW);
                    i.setDataAndType(uri, mime);
                }
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(i);
                call.resolve();
            } catch (Exception e) {
                call.reject("Tidak ada aplikasi untuk membuka file ini: " + e.getMessage());
            }
        }

        // Buka aplikasi pengelola file pada folder Download
        @PluginMethod
        public void openDownloads(PluginCall call) {
            try {
                Intent i = new Intent(android.app.DownloadManager.ACTION_VIEW_DOWNLOADS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(i);
                call.resolve();
            } catch (Exception e) {
                call.reject("Tidak bisa membuka folder Download: " + e.getMessage());
            }
        }

        // ---- Cek saat aplikasi ditutup (lihat BgScheduler) ----
        // JS mengirim pengaturan jadwal + daftar akun. Native memasang alarm sistem dari situ.
        @PluginMethod
        public void bgConfigure(PluginCall call) {
            try {
                Context c = getContext().getApplicationContext();
                JSONObject cfg = BgStore.cfg(c);
                JSObject d = call.getData();
                cfg.put("on", d.optBoolean("on", false));
                cfg.put("autoMin", d.optInt("autoMin", 0));
                cfg.put("quietOn", d.optBoolean("quietOn", false));
                cfg.put("quietStart", d.optString("quietStart", "01:00"));
                cfg.put("quietEnd", d.optString("quietEnd", "05:00"));
                // Yang lebih baru menang: native bisa sudah mengecek saat aplikasi tertutup
                cfg.put("lastAuto", Math.max(cfg.optLong("lastAuto", 0), d.optLong("lastAuto", 0)));
                String ed = d.optString("quietEndDay", "");
                if (ed.compareTo(cfg.optString("quietEndDay", "")) > 0) cfg.put("quietEndDay", ed);
                String pd = d.optString("quietPreDay", "");
                if (pd.compareTo(cfg.optString("quietPreDay", "")) > 0) cfg.put("quietPreDay", pd);
                JSONArray accts = d.optJSONArray("accounts");
                cfg.put("accounts", accts == null ? new JSONArray() : accts);
                BgStore.putCfg(c, cfg);
                BgScheduler.schedule(c);
                call.resolve();
            } catch (Exception e) {
                call.reject("bgConfigure gagal: " + e.getMessage());
            }
        }

        // Ambil hasil cek yang dijalankan native saat aplikasi tertutup (sekali ambil, lalu dikosongkan)
        @PluginMethod
        public void bgTake(PluginCall call) {
            Context c = getContext().getApplicationContext();
            JSONObject cfg = BgStore.cfg(c);
            JSObject r = new JSObject();
            r.put("runs", BgStore.takeRuns(c));
            r.put("lastAuto", cfg.optLong("lastAuto", 0));
            r.put("quietEndDay", cfg.optString("quietEndDay", ""));
            r.put("quietPreDay", cfg.optString("quietPreDay", ""));
            call.resolve(r);
        }

        // Kondisi hidup sesi tersembunyi yang sedang bekerja: salinan balasan Claude yang sedang mengalir, fase, dan lama sesi.
        // Dipakai halaman chat proyek untuk menampilkan kemajuan tanpa menunggu tahap selesai.
        @PluginMethod
        public void workLive(PluginCall call) {
            JSObject r = new JSObject();
            r.put("active", GeckoActivity.sCheckRunning);
            r.put("partial", GeckoActivity.sWorkPartial);
            r.put("fase", GeckoActivity.sPhase);
            r.put("detik", (SystemClock.uptimeMillis() - GeckoActivity.sDiagUp) / 1000);
            call.resolve(r);
        }

        // Status izin yang dibutuhkan cek saat aplikasi tertutup
        @PluginMethod
        public void bgStatus(PluginCall call) {
            Context c = getContext().getApplicationContext();
            JSObject r = new JSObject();
            boolean overlay = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(c);
            boolean battery = true;
            boolean exact = true;
            try {
                PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
                if (Build.VERSION.SDK_INT >= 23 && pm != null) battery = pm.isIgnoringBatteryOptimizations(c.getPackageName());
                AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
                if (Build.VERSION.SDK_INT >= 31 && am != null) exact = am.canScheduleExactAlarms();
            } catch (Exception ignored) {
            }
            r.put("overlay", overlay);
            r.put("battery", battery);
            r.put("exact", exact);
            r.put("next", BgScheduler.nextTrigger(BgStore.cfg(c), System.currentTimeMillis()));
            call.resolve(r);
        }

        // Buka layar pengaturan izin: overlay, battery, exact
        @PluginMethod
        public void bgOpen(PluginCall call) {
            String what = call.getString("what", "overlay");
            Context c = getContext();
            Uri pkg = Uri.parse("package:" + c.getPackageName());
            try {
                Intent i;
                if ("overlay".equals(what)) i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, pkg);
                else if ("a11y".equals(what)) i = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
                else if ("battery".equals(what)) i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkg);
                else if ("exact".equals(what) && Build.VERSION.SDK_INT >= 31) i = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, pkg);
                else i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(i);
                call.resolve();
            } catch (Exception e) {
                try {
                    Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg);
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    c.startActivity(i);
                    call.resolve();
                } catch (Exception e2) {
                    call.reject("Tidak bisa membuka pengaturan: " + e2.getMessage());
                }
            }
        }

        // Uji: jalankan pengecekan native 20 detik lagi (aplikasi boleh ditutup sekarang)
        @PluginMethod
        public void bgTest(PluginCall call) {
            BgScheduler.armAt(getContext().getApplicationContext(), System.currentTimeMillis() + 20000L, "Uji");
            call.resolve();
        }

        // Mengambil dan mengosongkan antrean laporan halaman
        @PluginMethod
        public void takePending(PluginCall call) {
            JSArray arr = new JSArray();
            synchronized (GeckoBrowser.class) {
                for (String[] it : PENDING) {
                    JSObject o = new JSObject();
                    o.put("accountId", it[0]);
                    o.put("state", it[1]);
                    o.put("text", it[2]);
                    o.put("url", it[3]);
                    o.put("at", Long.parseLong(it[4]));
                    arr.put(o);
                }
                PENDING.clear();
            }
            JSObject res = new JSObject();
            res.put("items", arr);
            call.resolve(res);
        }
    }

    // Layanan latar depan: hanya menahan proses tetap hidup (notifikasi kecil + kunci CPU). Logika cek tetap di aplikasi.
    public static class KeepAliveService extends Service {
        private PowerManager.WakeLock wake;

        @Override
        public IBinder onBind(Intent intent) {
            return null;
        }

        @Override
        public int onStartCommand(Intent intent, int flags, int startId) {
            try {
                final String ch = "keepalive";
                if (Build.VERSION.SDK_INT >= 26) {
                    NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                    if (nm != null) nm.createNotificationChannel(new NotificationChannel(ch, "Pengecekan latar belakang", NotificationManager.IMPORTANCE_LOW));
                }
                Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, ch) : new Notification.Builder(this);
                b.setContentTitle("Claudex")
                        .setContentText("Cek otomatis dan pancingan berjalan di latar belakang")
                        .setSmallIcon(android.R.drawable.stat_notify_sync)
                        .setOngoing(true);
                Notification n = b.build();
                if (Build.VERSION.SDK_INT >= 29) startForeground(7101, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
                else startForeground(7101, n);
                if (wake == null) {
                    PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                    if (pm != null) {
                        wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "claudex:keepalive");
                        wake.setReferenceCounted(false);
                        wake.acquire();
                    }
                }
            } catch (Exception ignored) {
            }
            return START_STICKY;
        }

        @Override
        public void onDestroy() {
            try {
                if (wake != null && wake.isHeld()) wake.release();
            } catch (Exception ignored) {
            }
            wake = null;
            super.onDestroy();
        }
    }

    // ======== Status perangkat (Wi-Fi, charger, data seluler) ========
    public static class DeviceInfo {
        static JSObject read(Context c) {
            boolean known = false, wifi = false, metered = false, charging = false;
            try {
                android.net.ConnectivityManager cm = (android.net.ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) {
                    metered = cm.isActiveNetworkMetered();
                    if (Build.VERSION.SDK_INT >= 23) {
                        android.net.Network n = cm.getActiveNetwork();
                        android.net.NetworkCapabilities nc = n == null ? null : cm.getNetworkCapabilities(n);
                        wifi = nc != null && (nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)
                                || nc.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET));
                    } else {
                        android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
                        wifi = ni != null && ni.getType() == android.net.ConnectivityManager.TYPE_WIFI;
                    }
                    known = true;
                }
            } catch (Throwable ignored) {
            }
            try {
                Intent b = c.registerReceiver(null, new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED));
                if (b != null) {
                    int plug = b.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0);
                    int st = b.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1);
                    charging = plug != 0 || st == android.os.BatteryManager.BATTERY_STATUS_CHARGING
                            || st == android.os.BatteryManager.BATTERY_STATUS_FULL;
                }
            } catch (Throwable ignored) {
            }
            JSObject r = new JSObject();
            r.put("known", known);
            r.put("wifi", wifi);
            r.put("charging", charging);
            r.put("metered", metered);
            return r;
        }
    }

    // ======== Teks estafet (cermin relay-core.js dan relay.js; hanya java.*, supaya bisa diuji terpisah) ========
    public static class RelayText {
        private static final java.util.regex.Pattern OPEN = java.util.regex.Pattern.compile("^(`{3,})([\\w+.#-]*)\\s*$");

        // Teks terbaik satu hasil: balasan akhir kalau selesai, kalau tidak salinan parsial (cermin bestText di relay.js)
        static String bestText(String state, String text, String partial) {
            String p = partial == null ? "" : partial;
            if ("limit".equals(state)) return p;
            String t = text == null ? "" : text;
            if (t.startsWith("why:")) t = "";
            return t.length() >= p.length() ? t : p;
        }

        // Blok terakhir berbahasa "state" yang utuh (cermin extractState di relay-core.js)
        static String extractState(String md) {
            if (md == null) return "";
            String[] lines = md.split("\n", -1);
            String last = "";
            int i = 0;
            while (i < lines.length) {
                java.util.regex.Matcher m = OPEN.matcher(lines[i]);
                if (!m.find()) {
                    i++;
                    continue;
                }
                String fence = m.group(1);
                String lang = m.group(2).toLowerCase(Locale.ROOT);
                java.util.regex.Pattern close = java.util.regex.Pattern.compile("^`{" + fence.length() + ",}\\s*$");
                StringBuilder body = new StringBuilder();
                boolean complete = false;
                int j = i + 1;
                for (; j < lines.length; j++) {
                    if (close.matcher(lines[j]).find()) {
                        complete = true;
                        break;
                    }
                    if (j > i + 1) body.append('\n');
                    body.append(lines[j]);
                }
                if (complete && "state".equals(lang)) {
                    String s = body.toString().trim();
                    last = s.length() > 1500 ? s.substring(0, 1500) : s;
                }
                i = complete ? j + 1 : lines.length;
            }
            return last;
        }

        // steps: tiap elemen {id, title, zip, status, note} (cermin buildProgress di relay-core.js)
        static String buildProgress(String name, java.util.List<String[]> steps) {
            ArrayList<String> lines = new ArrayList<String>();
            lines.add("# Progres: " + name);
            lines.add("");
            for (String[] s : steps) {
                lines.add("- " + ("done".equals(s[3]) ? "[x]" : "[ ]") + " " + s[0] + " " + s[1] + " \u2014 zip: " + s[2]);
            }
            boolean header = false;
            for (String[] s : steps) {
                if (s[4] == null || s[4].isEmpty()) continue;
                if (!header) {
                    lines.add("");
                    lines.add("## Catatan dari tahap selesai");
                    header = true;
                }
                lines.add("- " + s[0] + ": " + s[4].replaceAll("\n+", " / "));
            }
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < lines.size(); i++) {
                if (i > 0) sb.append('\n');
                sb.append(lines.get(i));
            }
            return sb.toString();
        }
    }

    // ======== Estafet di latar belakang (tingkat A) ========
    // Dipakai saat aplikasi di belakang / layar mati: JavaScript tampilan utama dibekukan Android, jadi hasil satu tahap baru diterima
    // JS saat layar menyala. Di sini native menangani jalur lancar sendiri (zip terunduh -> simpan -> tahap berikutnya, akun yang sama).
    // Kejadian lain (limit, gagal, zip tidak ada, syarat Wi-Fi/charger, aplikasi dibuka) diserahkan kembali ke JS lewat hasil bait.
    public static class NativeChain {
        private static final java.util.regex.Pattern CHAT_RE = java.util.regex.Pattern.compile("^https://claude\\.ai/chat/[0-9a-fA-F-]{36}");
        private static final String PLACE = "@@PROGRESS@@";

        private final Context ctx;
        private final PluginCall call;
        private final File root;
        private final String project, accountId, accountName, url;
        private final int timeoutMs;
        private final JSONObject prompts;
        private final boolean needWifi, needCharge;
        private final double meteredMb;
        private final JSArray done = new JSArray();
        private String curId, curZip;
        private long attemptStart, lastAt = 0, lastMs = 0;
        private String lastUrl = "";
        private boolean collectTried = false, finished = false, closed = false;

        private NativeChain(Context ctx, PluginCall call, JSObject ch, File root) {
            this.ctx = ctx;
            this.call = call;
            this.root = root;
            project = ch.optString("project", "");
            accountId = ch.optString("accountId", "");
            accountName = ch.optString("accountName", "");
            url = ch.optString("url", "https://claude.ai/new");
            timeoutMs = ch.optInt("timeoutMs", 2400000);
            JSONObject p = ch.optJSONObject("prompts");
            prompts = p == null ? new JSONObject() : p;
            needWifi = ch.optBoolean("wifi", false);
            needCharge = ch.optBoolean("charge", false);
            meteredMb = ch.optDouble("meteredMb", 5);
            curId = ch.optString("step", "");
            curZip = ch.optString("zip", "");
            attemptStart = System.currentTimeMillis();
        }

        static NativeChain create(Context ctx, PluginCall call, JSObject ch, File root) {
            try {
                if (ch == null || root == null) return null;
                String proj = ch.optString("project", "");
                if (proj.isEmpty() || proj.contains("..") || proj.startsWith("/") || proj.contains("\\")) return null;
                if (ch.optString("step", "").isEmpty() || ch.optString("zip", "").isEmpty() || ch.optString("accountId", "").isEmpty()) return null;
                return new NativeChain(ctx, call, ch, root);
            } catch (Throwable t) {
                return null;
            }
        }

        // Hasil satu percobaan bait diterima (thread utama): proses di thread sendiri supaya UI tidak tersendat
        void onResult(final JSObject res) {
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        process(res, null);
                    } catch (Throwable t) {
                        finish(res, "galat native: " + t.getMessage());
                    }
                }
            }, "native-chain").start();
        }

        private void process(JSObject res, JSObject collected) throws Exception {
            long now = System.currentTimeMillis();
            if (collected == null) lastMs = now - attemptStart;
            String state = res.optString("state", "fail");
            boolean bg = !GeckoActivity.sHostVisible;
            // Hanya hasil "selesai" yang bersih dan hanya saat aplikasi di belakang. Selain itu: jalur JS seperti biasa.
            if (!bg || !"done".equals(state) || !res.optString("error", "").isEmpty() || res.optBoolean("timedOut", false)
                    || !res.optString("upload", "").isEmpty()) {
                finish(res, "");
                return;
            }
            JSONObject src = collected != null ? collected : res;
            JSONObject picked = pickZip(src);
            if (picked == null) {
                // Balasan selesai tapi zip belum terunduh: ambil lagi dari chat yang sama (tanpa kirim ulang prompt), satu kali
                if (!collectTried && CHAT_RE.matcher(res.optString("url", "")).find()) {
                    collectTried = true;
                    startCollect(res);
                    return;
                }
                if (collected != null) {
                    res.put("nativeCollect", true);
                    String c2 = collected.optString("cards", "");
                    if (!c2.isEmpty()) res.put("cards", c2);
                }
                finish(res, "");
                return;
            }
            commit(res, src, picked);
        }

        private void startCollect(final JSObject res) {
            GeckoActivity.sNextUploads = new ArrayList<String>();
            GeckoActivity.sNextProject = "";
            GeckoActivity.sNextExpect = curZip;
            GeckoActivity.sProjRoot = root;
            GeckoActivity.runBait(ctx, accountId, res.optString("url", ""), "collect", "", 120000, new CheckCallback() {
                @Override
                public void done(final JSObject r2) {
                    new Thread(new Runnable() {
                        @Override
                        public void run() {
                            try {
                                if (!r2.optString("error", "").isEmpty()) {
                                    finish(res, "");
                                    return;
                                }
                                process(res, r2);
                            } catch (Throwable t) {
                                finish(res, "galat native: " + t.getMessage());
                            }
                        }
                    }, "native-chain").start();
                }
            });
        }

        private JSONObject pickZip(JSONObject r) {
            JSONArray a = r.optJSONArray("downloads");
            if (a == null) return null;
            ArrayList<JSONObject> zs = new ArrayList<JSONObject>();
            for (int i = 0; i < a.length(); i++) {
                JSONObject d = a.optJSONObject(i);
                if (d != null && d.optBoolean("zip", false) && d.optLong("size", 0) > 100) zs.add(d);
            }
            if (zs.isEmpty()) return null;
            String base = curZip.toLowerCase(Locale.ROOT);
            if (base.endsWith(".zip")) base = base.substring(0, base.length() - 4);
            JSONObject pick = zs.get(zs.size() - 1);
            for (JSONObject d : zs) if (d.optString("name", "").toLowerCase(Locale.ROOT).contains(base)) pick = d;
            return pick;
        }

        // Zip diterima: simpan ke Out/, perbarui job.json, progress.md, log, daftar chat. Lalu tahap berikutnya (kalau boleh).
        private void commit(JSObject res, JSONObject src, JSONObject picked) throws Exception {
            long now = System.currentTimeMillis();
            File jf = new File(root, project + "/State/job.json");
            if (!jf.isFile()) {
                finish(res, "");
                return;
            }
            JSONObject job = new JSONObject(readText(jf));
            JSONObject plan = job.optJSONObject("plan");
            JSONObject steps = job.optJSONObject("steps");
            JSONObject split = job.optJSONObject("split");
            JSONObject step = plan == null ? null : findStep(plan, curId);
            if (plan == null || steps == null || step == null || (split != null && split.optBoolean("go", false))) {
                finish(res, "");
                return;
            }
            String relFrom = picked.optString("path", "");
            if (relFrom.isEmpty() || relFrom.contains("..") || relFrom.startsWith("/")) {
                finish(res, "");
                return;
            }
            File from = new File(root, relFrom);
            if (!from.isFile()) {
                finish(res, "");
                return;
            }
            String zipName = step.optString("zip", curZip);
            File to = new File(root, project + "/Out/" + zipName);

            // 1) Pindahkan zip hasil (sama seperti projMove); unduhan zip lain dibuang
            File dir = to.getParentFile();
            if (dir != null && !dir.exists()) dir.mkdirs();
            if (to.exists()) to.delete();
            if (!from.renameTo(to)) {
                java.io.FileInputStream in = new java.io.FileInputStream(from);
                FileOutputStream os = new FileOutputStream(to);
                try {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                } finally {
                    in.close();
                    os.close();
                }
                from.delete();
            }
            JSONArray dls = src.optJSONArray("downloads");
            if (dls != null) {
                for (int i = 0; i < dls.length(); i++) {
                    JSONObject d = dls.optJSONObject(i);
                    if (d == null || d == picked || !d.optBoolean("zip", false) || d.optLong("size", 0) <= 100) continue;
                    String p = d.optString("path", "");
                    if (p.isEmpty() || p.contains("..") || p.startsWith("/")) continue;
                    new File(root, p).delete();
                }
            }

            // 2) Perbarui job.json (sama seperti handleResult di relay.js untuk tahap sukses)
            JSONObject st = steps.optJSONObject(curId);
            if (st == null) {
                st = new JSONObject();
                st.put("status", "pending");
                st.put("got", new JSONArray());
                steps.put(curId, st);
            }
            st.put("ms", st.optLong("ms", 0) + lastMs);
            st.put("status", "done");
            st.put("doneAt", now);
            st.put("accountId", accountId);
            String text = RelayText.bestText(res.optString("state", ""), res.optString("text", ""), res.optString("partial", ""));
            String note = RelayText.extractState(text);
            if (!note.isEmpty()) st.put("note", note);
            JSONObject sf = job.optJSONObject("stageFails");
            if (sf == null) {
                sf = new JSONObject();
                job.put("stageFails", sf);
            }
            sf.put(curId, new JSONArray());
            JSONObject stats = job.optJSONObject("stats");
            if (stats == null) {
                stats = new JSONObject();
                job.put("stats", stats);
            }
            JSONObject streak = stats.optJSONObject("streak");
            if (streak == null) {
                streak = new JSONObject();
                stats.put("streak", streak);
            }
            streak.put(accountId, streak.optInt(accountId, 0) + 1);
            job.put("lastZipSize", to.length());
            job.put("lastAccount", accountName);
            job.put("uploadFails", 0);

            String progress = RelayText.buildProgress(job.optString("name", project), stepRows(plan, steps));
            JSONObject next = nextStep(plan, steps);
            String stopWhy = "";
            if (next == null) {
                job.put("status", "done");
                job.put("current", "");
                tickDone(job, now);
                job.put("doneNotified", true);
            } else if (GeckoActivity.sHostVisible) {
                stopWhy = "aplikasi dibuka";
            } else if (!prompts.has(next.optString("id", "")) || indexOf(plan, next.optString("id", "")) < 1) {
                stopWhy = "prompt tahap berikutnya tidak tersedia";
            } else {
                stopWhy = deviceWhy(to.length());
                if (stopWhy.isEmpty()) job.put("current", next.optString("id", ""));
            }
            writeAtomic(jf, job.toString(1));
            writeAtomic(new File(root, project + "/State/progress.md"), progress);

            log("result", kv("tag", curId, "account", accountName, "ms", lastMs, "state", "done", "sent", true,
                    "chars", text.length(), "dl", 1, "native", true));
            log("zip", kv("zip", zipName, "from", picked.optString("name", ""), "size", to.length()));
            log("step-done", kv("tag", curId, "account", accountName, "ms", st.optLong("ms", 0), "native", true));
            try {
                updateRegistry(res.optString("url", ""), now);
            } catch (Throwable ignored) {
            }

            done.put(kv("tag", curId, "zip", zipName, "ms", lastMs, "at", now));
            lastUrl = res.optString("url", "");
            lastAt = now;

            if (next == null) {
                finished = true;
                post("Proyek \"" + project + "\" selesai", "Semua tahap sudah dikerjakan. Zip terakhir = hasil akhir.");
                finish(null, "");
                return;
            }
            if (!stopWhy.isEmpty()) {
                log("native-stop", kv("why", stopWhy));
                finish(null, stopWhy);
                return;
            }
            startNext(next, plan, progress);
        }

        private void startNext(JSONObject next, JSONObject plan, String progress) {
            String nid = next.optString("id", "");
            String nzip = next.optString("zip", "");
            int idx = indexOf(plan, nid);
            JSONArray ps = plan.optJSONArray("steps");
            String prevZip = ps.optJSONObject(idx - 1).optString("zip", "");
            String prompt = prompts.optString(nid, "").replace(PLACE, progress);
            ArrayList<String> ups = new ArrayList<String>();
            ups.add(project + "/Out/" + prevZip);
            GeckoActivity.sNextUploads = ups;
            GeckoActivity.sNextExpect = nzip;
            GeckoActivity.sProjRoot = root;
            GeckoActivity.sNextProject = project;
            curId = nid;
            curZip = nzip;
            collectTried = false;
            attemptStart = System.currentTimeMillis();
            log("pick", kv("tag", nid, "account", accountName, "skip", 0, "native", true));
            log("send", kv("tag", nid, "account", accountName, "chars", prompt.length(), "attach", 1, "native", true));
            GeckoActivity.runBait(ctx, accountId, url, "work", prompt, timeoutMs, new CheckCallback() {
                @Override
                public void done(JSObject r) {
                    onResult(r);
                }
            });
        }

        // Selesai: kembalikan hasil ke JS. res == null berarti tidak ada hasil baru untuk diproses ("chain-handback").
        private void finish(JSObject res, String why) {
            if (closed) return;
            closed = true;
            JSObject out = res != null ? res : new JSObject();
            if (res == null) out.put("state", "chain-handback");
            if (done.length() > 0 || res == null) {
                JSObject c = new JSObject();
                c.put("done", done);
                c.put("lastAt", lastAt);
                c.put("lastMs", lastMs);
                c.put("lastUrl", lastUrl);
                c.put("finished", finished);
                c.put("why", why);
                out.put("chain", c);
            }
            if (!GeckoActivity.sHostVisible) {
                // JS masih beku: lepas wake lock supaya baterai tidak terkuras, dan beri tahu pengguna
                try {
                    if (!BgStore.cfg(ctx).optBoolean("on", false)) ctx.stopService(new Intent(ctx, KeepAliveService.class));
                } catch (Throwable ignored) {
                }
                if (!finished) notifyStop(res, why);
            }
            try {
                call.resolve(out);
            } catch (Throwable ignored) {
            }
        }

        private void notifyStop(JSObject res, String why) {
            String title = "Proyek \"" + project + "\" berhenti sementara";
            String body;
            if (!why.isEmpty()) {
                body = why + ". Buka aplikasi untuk melanjutkan.";
            } else if (res != null && !res.optString("error", "").isEmpty()) {
                return;
            } else if (res != null && "limit".equals(res.optString("state", ""))) {
                body = "Akun " + accountName + " kena limit. Buka aplikasi untuk melanjutkan.";
            } else {
                body = "Tahap " + curId + " perlu dicek (" + (res == null ? "?" : res.optString("state", "?")) + "). Buka aplikasi.";
            }
            post(title, body);
        }

        private void post(String title, String text) {
            try {
                NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm == null) return;
                final String ch = "relay_bg";
                if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new NotificationChannel(ch, "Estafet di latar belakang", NotificationManager.IMPORTANCE_DEFAULT));
                Intent li = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
                PendingIntent pi = null;
                if (li != null) {
                    int fl = Build.VERSION.SDK_INT >= 23 ? (PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT) : PendingIntent.FLAG_UPDATE_CURRENT;
                    pi = PendingIntent.getActivity(ctx, 0, li, fl);
                }
                Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(ctx, ch) : new Notification.Builder(ctx);
                b.setContentTitle(title).setContentText(text).setSmallIcon(android.R.drawable.stat_notify_sync).setAutoCancel(true);
                if (pi != null) b.setContentIntent(pi);
                nm.notify(9100 + (Math.abs(project.hashCode()) % 500), b.build());
            } catch (Throwable ignored) {
            }
        }

        // Syarat sebelum tahap berikutnya: Wi-Fi / charger sesuai pengaturan, dan zip besar tidak diunggah lewat data seluler
        private String deviceWhy(long prevZipSize) {
            if (!needWifi && !needCharge && meteredMb <= 0) return "";
            JSObject d = DeviceInfo.read(ctx);
            if (!d.optBoolean("known", false) && !needCharge) return "";
            boolean wifi = d.optBoolean("wifi", false);
            boolean charging = d.optBoolean("charging", false);
            boolean metered = d.optBoolean("metered", false);
            if (needWifi && !wifi) return "menunggu Wi-Fi";
            if (needCharge && !charging) return "menunggu charger";
            if (!wifi && metered && meteredMb > 0 && prevZipSize > (long) (meteredMb * 1048576.0)) {
                return "zip " + Math.round(prevZipSize / 1048576.0) + " MB akan diunggah lewat data seluler";
            }
            return "";
        }

        private void updateRegistry(String chatUrl, long now) throws Exception {
            java.util.regex.Matcher m = CHAT_RE.matcher(chatUrl == null ? "" : chatUrl);
            if (!m.find()) return;
            File rf = new File(root, "_chats/registry.json");
            JSONObject reg;
            try {
                reg = rf.isFile() ? new JSONObject(readText(rf)) : new JSONObject();
            } catch (Exception e) {
                reg = new JSONObject();
            }
            JSONArray list = reg.optJSONArray(accountId);
            if (list == null) {
                list = new JSONArray();
                reg.put(accountId, list);
            }
            String u = m.group(0);
            for (int i = 0; i < list.length(); i++) {
                JSONObject x = list.optJSONObject(i);
                if (x != null && u.equals(x.optString("url", ""))) return;
            }
            list.put(kv("url", u, "at", now, "project", project, "fails", 0));
            writeAtomic(rf, reg.toString());
        }

        // Tutup segmen timer seperti timerTick(job, now) di relay-core.js untuk status "done"
        private static void tickDone(JSONObject job, long now) throws Exception {
            JSONObject t = job.optJSONObject("timer");
            if (t == null) {
                t = new JSONObject();
                job.put("timer", t);
            }
            String mode = t.optString("mode", "");
            long since = t.optLong("since", 0);
            if (!mode.isEmpty() && since > 0) {
                long d = Math.max(0, now - since);
                if ("work".equals(mode)) t.put("workMs", t.optLong("workMs", 0) + d);
                else t.put("waitMs", t.optLong("waitMs", 0) + d);
            }
            if (t.optLong("firstAt", 0) == 0) t.put("firstAt", now);
            t.put("mode", "");
            t.put("since", 0);
            t.put("lastAt", now);
            if (t.optLong("endAt", 0) == 0) t.put("endAt", now);
        }

        private static JSONObject findStep(JSONObject plan, String id) {
            JSONArray ps = plan.optJSONArray("steps");
            if (ps == null) return null;
            for (int i = 0; i < ps.length(); i++) {
                JSONObject s = ps.optJSONObject(i);
                if (s != null && id.equals(s.optString("id", ""))) return s;
            }
            return null;
        }

        private static int indexOf(JSONObject plan, String id) {
            JSONArray ps = plan.optJSONArray("steps");
            if (ps == null) return -1;
            for (int i = 0; i < ps.length(); i++) {
                JSONObject s = ps.optJSONObject(i);
                if (s != null && id.equals(s.optString("id", ""))) return i;
            }
            return -1;
        }

        // Tahap pertama yang belum "done" (cermin curStep di relay.js)
        private static JSONObject nextStep(JSONObject plan, JSONObject steps) {
            JSONArray ps = plan.optJSONArray("steps");
            if (ps == null) return null;
            for (int i = 0; i < ps.length(); i++) {
                JSONObject s = ps.optJSONObject(i);
                if (s == null) continue;
                JSONObject st = steps.optJSONObject(s.optString("id", ""));
                if (st == null || !"done".equals(st.optString("status", ""))) return s;
            }
            return null;
        }

        private static java.util.List<String[]> stepRows(JSONObject plan, JSONObject steps) {
            ArrayList<String[]> rows = new ArrayList<String[]>();
            JSONArray ps = plan.optJSONArray("steps");
            if (ps == null) return rows;
            for (int i = 0; i < ps.length(); i++) {
                JSONObject s = ps.optJSONObject(i);
                if (s == null) continue;
                String id = s.optString("id", "");
                JSONObject st = steps.optJSONObject(id);
                rows.add(new String[]{id, s.optString("title", ""), s.optString("zip", ""),
                        st == null ? "" : st.optString("status", ""), st == null ? "" : st.optString("note", "")});
            }
            return rows;
        }

        private static JSONObject kv(Object... a) {
            JSONObject o = new JSONObject();
            try {
                for (int i = 0; i + 1 < a.length; i += 2) o.put(String.valueOf(a[i]), a[i + 1]);
            } catch (Exception ignored) {
            }
            return o;
        }

        // Baris log di State/log.jsonl (format sama dengan logEv di relay.js)
        private void log(String ev, JSONObject extra) {
            try {
                JSONObject o = new JSONObject();
                o.put("t", System.currentTimeMillis());
                o.put("ev", ev);
                if (extra != null) {
                    java.util.Iterator<String> it = extra.keys();
                    while (it.hasNext()) {
                        String k = it.next();
                        o.put(k, extra.get(k));
                    }
                }
                File lf = new File(root, project + "/State/log.jsonl");
                File d = lf.getParentFile();
                if (d != null && !d.exists()) d.mkdirs();
                FileOutputStream os = new FileOutputStream(lf, true);
                try {
                    os.write((o.toString() + "\n").getBytes(StandardCharsets.UTF_8));
                } finally {
                    os.close();
                }
            } catch (Throwable ignored) {
            }
        }

        private static String readText(File f) throws Exception {
            java.io.FileInputStream in = new java.io.FileInputStream(f);
            try {
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
                return new String(bo.toByteArray(), StandardCharsets.UTF_8);
            } finally {
                in.close();
            }
        }

        // Tulis ke file sementara lalu rename, supaya file lama tidak rusak kalau proses terputus
        private static void writeAtomic(File f, String s) throws Exception {
            File dir = f.getParentFile();
            if (dir != null && !dir.exists()) dir.mkdirs();
            File tmp = new File(f.getPath() + ".tmp");
            FileOutputStream os = new FileOutputStream(tmp);
            try {
                os.write(s.getBytes(StandardCharsets.UTF_8));
                os.flush();
            } finally {
                os.close();
            }
            if (!tmp.renameTo(f)) {
                FileOutputStream o2 = new FileOutputStream(f);
                try {
                    o2.write(s.getBytes(StandardCharsets.UTF_8));
                } finally {
                    o2.close();
                }
                tmp.delete();
            }
        }
    }

    // ======== Cek otomatis saat aplikasi ditutup ========
    // Jadwal (berkala, sebelum dan sesudah jam tenang) dihitung di sini, bukan di halaman aplikasi (WebView), karena halaman itu mati
    // begitu aplikasi ditutup. Aplikasi mengirim salinan pengaturan + daftar akun lewat bgConfigure. Alarm sistem membangunkan BgReceiver,
    // lalu BgCheckService mengecek akun yang belum Limit satu per satu di sesi tersembunyi. Hasil disimpan dan diambil aplikasi
    // saat dibuka lagi (bgTake). Kalau aplikasi sedang hidup (sActivityAlive), jadwal dijalankan oleh aplikasi sendiri dan native diam.
    static volatile boolean sActivityAlive = false;

    public static class BgStore {
        static SharedPreferences sp(Context c) {
            return c.getSharedPreferences("bgcheck", Context.MODE_PRIVATE);
        }

        static synchronized JSONObject cfg(Context c) {
            try {
                return new JSONObject(sp(c).getString("cfg", "{}"));
            } catch (Exception e) {
                return new JSONObject();
            }
        }

        static synchronized void putCfg(Context c, JSONObject o) {
            sp(c).edit().putString("cfg", o.toString()).apply();
        }

        static synchronized JSONArray runs(Context c) {
            try {
                return new JSONArray(sp(c).getString("runs", "[]"));
            } catch (Exception e) {
                return new JSONArray();
            }
        }

        static synchronized void addRun(Context c, JSONObject run) {
            try {
                JSONArray old = runs(c);
                JSONArray n = new JSONArray();
                for (int i = Math.max(0, old.length() - 29); i < old.length(); i++) n.put(old.get(i));
                n.put(run);
                sp(c).edit().putString("runs", n.toString()).apply();
            } catch (Exception ignored) {
            }
        }

        static synchronized JSONArray takeRuns(Context c) {
            JSONArray r = runs(c);
            sp(c).edit().putString("runs", "[]").apply();
            return r;
        }
    }

    public static class BgScheduler {
        static final String ACTION_RUN = "com.claudex.app.BG_RUN";

        static int mins(String hhmm) {
            try {
                String[] p = hhmm.split(":");
                return Integer.parseInt(p[0]) * 60 + Integer.parseInt(p[1]);
            } catch (Exception e) {
                return 0;
            }
        }

        static int minOfDay(long ms) {
            Calendar c = Calendar.getInstance();
            c.setTimeInMillis(ms);
            return c.get(Calendar.HOUR_OF_DAY) * 60 + c.get(Calendar.MINUTE);
        }

        static String dayKey(long ms) {
            Calendar c = Calendar.getInstance();
            c.setTimeInMillis(ms);
            return String.format(Locale.US, "%04d-%02d-%02d", c.get(Calendar.YEAR), c.get(Calendar.MONTH) + 1, c.get(Calendar.DAY_OF_MONTH));
        }

        static boolean quietOn(JSONObject cfg) {
            return cfg.optBoolean("quietOn", false)
                    && mins(cfg.optString("quietStart", "01:00")) != mins(cfg.optString("quietEnd", "05:00"));
        }

        static boolean inQuiet(JSONObject cfg, long ms) {
            if (!quietOn(cfg)) return false;
            int s = mins(cfg.optString("quietStart", "01:00"));
            int e = mins(cfg.optString("quietEnd", "05:00"));
            int n = minOfDay(ms);
            return s < e ? (n >= s && n < e) : (n >= s || n < e);
        }

        // Waktu pertama sesudah 'from' pada menit-dalam-hari m
        static long nextAt(long from, int m) {
            Calendar c = Calendar.getInstance();
            c.setTimeInMillis(from);
            c.set(Calendar.HOUR_OF_DAY, m / 60);
            c.set(Calendar.MINUTE, m % 60);
            c.set(Calendar.SECOND, 0);
            c.set(Calendar.MILLISECOND, 0);
            if (c.getTimeInMillis() <= from) c.add(Calendar.DAY_OF_YEAR, 1);
            return c.getTimeInMillis();
        }

        // Pemicu yang jatuh tempo sekarang (label), atau "" kalau tidak ada. Aturannya sama dengan runScheduledTriggers di app.js.
        static String due(JSONObject cfg, long now) {
            if (!cfg.optBoolean("on", false)) return "";
            int s = mins(cfg.optString("quietStart", "01:00"));
            int e = mins(cfg.optString("quietEnd", "05:00"));
            int n = minOfDay(now);
            String today = dayKey(now);
            boolean q = quietOn(cfg);
            if (q && ((n - e + 1440) % 1440) < 20 && !today.equals(cfg.optString("quietEndDay", ""))) return "Selesai jam tenang";
            int until = (s - n + 1440) % 1440;
            if (q && until > 0 && until <= 5 && !today.equals(cfg.optString("quietPreDay", ""))) return "Sebelum jam tenang";
            int autoMin = cfg.optInt("autoMin", 0);
            if (autoMin > 0 && !inQuiet(cfg, now) && now >= cfg.optLong("lastAuto", 0) + autoMin * 60000L - 5000L) return "Otomatis";
            return "";
        }

        static long nextTrigger(JSONObject cfg, long now) {
            if (!cfg.optBoolean("on", false)) return 0;
            if (!due(cfg, now).isEmpty()) return now + 5000L;
            int s = mins(cfg.optString("quietStart", "01:00"));
            int e = mins(cfg.optString("quietEnd", "05:00"));
            long best = Long.MAX_VALUE;
            int autoMin = cfg.optInt("autoMin", 0);
            if (autoMin > 0) {
                long t = Math.max(cfg.optLong("lastAuto", 0) + autoMin * 60000L, now + 5000L);
                if (inQuiet(cfg, t)) t = nextAt(t, e) + 10000L;
                best = Math.min(best, t);
            }
            if (quietOn(cfg)) {
                best = Math.min(best, nextAt(now, e) + 10000L);
                best = Math.min(best, nextAt(now, (s - 5 + 1440) % 1440) + 10000L);
            }
            return best == Long.MAX_VALUE ? 0 : best;
        }

        static PendingIntent pi(Context c, String force) {
            Intent i = new Intent(c, BgReceiver.class).setAction(ACTION_RUN);
            if (force != null) i.putExtra("force", force);
            int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
            return PendingIntent.getBroadcast(c, 7201, i, fl);
        }

        static void armAt(Context c, long t, String force) {
            try {
                AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
                if (am == null) return;
                PendingIntent p = pi(c, force);
                am.cancel(p);
                if (Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, p);
                else if (Build.VERSION.SDK_INT >= 23) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t, p);
                else am.setExact(AlarmManager.RTC_WAKEUP, t, p);
            } catch (Exception ignored) {
            }
        }

        static void schedule(Context c) {
            long t = nextTrigger(BgStore.cfg(c), System.currentTimeMillis());
            if (t > 0) {
                armAt(c, t, null);
            } else {
                try {
                    AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
                    if (am != null) am.cancel(pi(c, null));
                } catch (Exception ignored) {
                }
            }
        }
    }

    // Menerima alarm (dan boot / pembaruan aplikasi: hanya memasang ulang alarm, tanpa mengecek)
    public static class BgReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            try {
                Context app = ctx.getApplicationContext();
                String act = intent == null ? null : intent.getAction();
                if (!BgScheduler.ACTION_RUN.equals(act)) {
                    BgScheduler.schedule(app);
                    return;
                }
                String force = intent.getStringExtra("force");
                long now = System.currentTimeMillis();
                String label = force != null ? force : BgScheduler.due(BgStore.cfg(app), now);
                if (label.isEmpty()) {
                    BgScheduler.schedule(app);
                    return;
                }
                if (AnswerOverlay.sActive) {
                    // Mode Jawab aktif: tidak ada cek latar belakang. Coba lagi nanti.
                    BgScheduler.armAt(app, now + 5 * 60000L, null);
                    return;
                }
                if (force == null && sActivityAlive) {
                    // Aplikasi hidup: jadwal dijalankan oleh aplikasi sendiri. Cek lagi nanti.
                    BgScheduler.armAt(app, now + 5 * 60000L, null);
                    return;
                }
                // Jaring pengaman: kalau layanan gagal jalan, alarm ini mencoba lagi 10 menit kemudian
                BgScheduler.armAt(app, now + 10 * 60000L, null);
                Intent si = new Intent(app, BgCheckService.class);
                si.putExtra("label", label);
                if (Build.VERSION.SDK_INT >= 26) app.startForegroundService(si);
                else app.startService(si);
            } catch (Exception ignored) {
            }
        }
    }

    // Layanan latar depan sementara: mengecek akun yang belum Limit satu per satu, menyimpan hasil, lalu berhenti
    public static class BgCheckService extends Service {
        private static boolean sBusy = false;
        private PowerManager.WakeLock wake;

        @Override
        public IBinder onBind(Intent intent) {
            return null;
        }

        @Override
        public int onStartCommand(Intent intent, int flags, int startId) {
            final String label = intent == null || intent.getStringExtra("label") == null ? "Otomatis" : intent.getStringExtra("label");
            try {
                final String ch = "bgcheck";
                if (Build.VERSION.SDK_INT >= 26) {
                    NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                    if (nm != null) nm.createNotificationChannel(new NotificationChannel(ch, "Cek akun terjadwal", NotificationManager.IMPORTANCE_LOW));
                }
                Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, ch) : new Notification.Builder(this);
                b.setContentTitle("Claudex")
                        .setContentText("Mengecek akun di latar belakang...")
                        .setSmallIcon(android.R.drawable.stat_notify_sync)
                        .setOngoing(true);
                if (Build.VERSION.SDK_INT >= 29) startForeground(7102, b.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
                else startForeground(7102, b.build());
            } catch (Exception ignored) {
            }
            if (sBusy) return START_NOT_STICKY;
            sBusy = true;
            try {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "claudex:bgcheck");
                    wake.setReferenceCounted(false);
                    wake.acquire(30 * 60 * 1000L);
                }
            } catch (Exception ignored) {
            }
            final Context app = getApplicationContext();
            new Handler(Looper.getMainLooper()).post(new Runnable() {
                @Override
                public void run() {
                    begin(app, label);
                }
            });
            return START_NOT_STICKY;
        }

        private void begin(Context app, String label) {
            JSONObject cfg = BgStore.cfg(app);
            JSONArray all = cfg.optJSONArray("accounts");
            JSONArray todo = new JSONArray();
            if (all != null) {
                for (int i = 0; i < all.length(); i++) {
                    JSONObject a = all.optJSONObject(i);
                    if (a != null && !a.optBoolean("limit", false)) todo.put(a);   // akun Limit tidak dibuka, cukup menunggu jam reset
                }
            }
            next(app, label, todo, 0, new JSONArray());
        }

        private void next(final Context app, final String label, final JSONArray todo, final int i, final JSONArray out) {
            if (i >= todo.length()) {
                finish(app, label, out, "");
                return;
            }
            final JSONObject a = todo.optJSONObject(i);
            GeckoActivity.runCheck(app, a.optString("id"), a.optString("url", "https://claude.ai/new"), 240000, new CheckCallback() {
                @Override
                public void done(JSObject res) {
                    String err = res.optString("error", "");
                    if (!err.isEmpty()) {
                        finish(app, label, out, err);
                        return;
                    }
                    try {
                        JSONObject it = new JSONObject();
                        it.put("id", a.optString("id"));
                        it.put("state", res.optString("state", "unknown"));
                        it.put("text", res.optString("text", ""));
                        it.put("url", res.optString("url", ""));
                        it.put("diag", res.optString("diag", ""));
                        it.put("view", res.optString("view", ""));
                        it.put("at", System.currentTimeMillis());
                        out.put(it);
                    } catch (Exception ignored) {
                    }
                    next(app, label, todo, i + 1, out);
                }
            });
        }

        private void finish(Context app, String label, JSONArray out, String err) {
            try {
                long now = System.currentTimeMillis();
                JSONObject cfg = BgStore.cfg(app);
                JSONArray accts = cfg.optJSONArray("accounts");
                int limit = 0;
                int free = 0;
                int other = 0;
                for (int i = 0; i < out.length(); i++) {
                    JSONObject it = out.optJSONObject(i);
                    if (it == null) continue;
                    String st = it.optString("state", "unknown");
                    boolean isLimit = "limit".equals(st);
                    boolean isFree = "idle".equals(st) || "resume".equals(st) || "reset".equals(st) || "busy".equals(st);
                    if (isLimit) limit++;
                    else if (isFree) free++;
                    else other++;
                    if ((isLimit || isFree) && accts != null) {
                        for (int k = 0; k < accts.length(); k++) {
                            JSONObject a = accts.optJSONObject(k);
                            if (a != null && a.optString("id").equals(it.optString("id"))) a.put("limit", isLimit);
                        }
                    }
                }
                if (!"Uji".equals(label) && err.isEmpty()) {
                    if ("Selesai jam tenang".equals(label)) cfg.put("quietEndDay", BgScheduler.dayKey(now));
                    else if ("Sebelum jam tenang".equals(label)) cfg.put("quietPreDay", BgScheduler.dayKey(now));
                    cfg.put("lastAuto", now);
                }
                BgStore.putCfg(app, cfg);
                if (out.length() > 0 || !err.isEmpty()) {
                    JSONObject run = new JSONObject();
                    run.put("at", now);
                    run.put("label", label);
                    run.put("err", err);
                    run.put("items", out);
                    BgStore.addRun(app, run);
                }
                if (out.length() > 0) notifyDone(app, label, limit, free, other);
            } catch (Exception ignored) {
            }
            try {
                BgScheduler.schedule(app);
            } catch (Exception ignored) {
            }
            try {
                if (wake != null && wake.isHeld()) wake.release();
            } catch (Exception ignored) {
            }
            sBusy = false;
            try {
                stopForeground(true);
            } catch (Exception ignored) {
            }
            stopSelf();
        }

        private void notifyDone(Context app, String label, int limit, int free, int other) {
            try {
                final String ch = "bgresult";
                NotificationManager nm = (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm == null) return;
                if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new NotificationChannel(ch, "Hasil cek terjadwal", NotificationManager.IMPORTANCE_LOW));
                Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(app, ch) : new Notification.Builder(app);
                StringBuilder sb = new StringBuilder();
                if (limit > 0) sb.append(limit).append(" Limit");
                if (free > 0) sb.append(sb.length() > 0 ? ", " : "").append(free).append(" Free");
                if (other > 0) sb.append(sb.length() > 0 ? ", " : "").append(other).append(" tidak terbaca");
                b.setContentTitle("Cek akun: " + label)
                        .setContentText(sb.toString())
                        .setSmallIcon(android.R.drawable.stat_notify_sync)
                        .setAutoCancel(true);
                Intent li = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
                if (li != null) {
                    int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
                    b.setContentIntent(PendingIntent.getActivity(app, 7203, li, fl));
                }
                nm.notify(7103, b.build());
            } catch (Exception ignored) {
            }
        }

        @Override
        public void onDestroy() {
            try {
                if (wake != null && wake.isHeld()) wake.release();
            } catch (Exception ignored) {
            }
            super.onDestroy();
        }
    }

    // ===== Mode Jawab =====
    // Tombol ▶ kecil di pojok kiri atas layar (layanan Aksesibilitas AnswerA11y). Ketuk = baca teks soal di layar aplikasi di depan,
    // kirim ke Claude (satu akun, sesi tak terlihat), lalu gambar gelembung di atas pilihan jawaban yang dipilih AI. Tahan 1 detik = keluar.
    // Selama aktif, semua fitur lain dijeda (cek akun, pancingan, estafet, cek latar belakang).
    // Sesi Claude dipasang di jendela overlay 2 px (seperti sesi tersembunyi lain), jadi tidak ada jendela chat yang terlihat.
    // Satu chat dipakai untuk beberapa soal berturut-turut (PER_CHAT), lalu chat baru supaya konteksnya tidak menumpuk.
    public static class AnswerOverlay {
        static volatile boolean sActive = false;
        static volatile long sId = 0;             // nomor permintaan: tiap ketukan ▶ menaikkannya; balasan bernomor lain dibuang
        static volatile String sText = "";        // prompt yang menunggu diambil content script (sekali pakai)
        static volatile long sTextAt = 0;

        private static final String PREFS = "answer_mode";
        private static final String NEW_URL = "https://claude.ai/new";
        private static final int PER_CHAT = 6;
        private static final long WAIT_MS = 80000L;
        // Tersembunyi: tidak menangkap sentuhan. Terlihat (layar chat): menerima sentuhan, tapi tidak mengambil fokus / papan ketik dari aplikasi soal.
        private static final int HIDDEN_FLAGS = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS;
        private static final int SHOWN_FLAGS = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS;
        private static final Handler H = new Handler(Looper.getMainLooper());
        private static WindowManager sWm;
        private static GeckoSession sSession;
        private static GeckoView sView;
        private static FrameLayout sRoot;                 // jendela overlay: sView + (saat layar chat dibuka) bilah geser dan pegangan ubah ukuran
        private static WindowManager.LayoutParams sLp;
        private static TextView sBar, sGrip;
        private static Context sCtx;
        // Urutan akun: {id, email, nama}. sPoolIdx = akun yang sedang dipakai.
        private static ArrayList<String[]> sPool = new ArrayList<>();
        private static int sPoolIdx = 0;
        private static final GeckoSession.ProgressDelegate PROGRESS = new GeckoSession.ProgressDelegate() {
            @Override
            public void onPageStop(GeckoSession session, boolean success) {
                sGate = false;
            }
        };
        // ▶ diketuk: teks layar disalin jadi file .md dan dikirim ke chat Claude (diambil content script lewat noteTake)
        private static volatile boolean sNoteReady = false;   // file siap diambil content script (sekali pakai)
        private static volatile long sNoteId = 0, sNoteAt = 0;
        private static volatile File sNoteFile = null;
        private static volatile boolean sImgDone = true;
        private static volatile File sNoteImg = null;     // foto layar (PNG), dikirim bersama file .md
        private static volatile String sNotePrompt = "";
        private static boolean sPanel = false;            // layar chat sedang terlihat
        private static boolean sBusy = false;
        private static int sCount = 0;                // jumlah soal di chat sekarang
        private static Runnable sTimeout = null;
        private static float sDensity = 3f;
        private static volatile boolean sGate = false;   // chat baru sedang dimuat: teks ditahan sampai halaman selesai (halaman lama tidak boleh mengambilnya)
        private static volatile long sGateAt = 0;

        private static final AnswerA11y.Host HOST = new AnswerA11y.Host() {
            @Override
            public void onTap() { sendScreen(); }

            @Override
            public void onHold() { stop("stop"); }

            @Override
            public void onChat() { togglePanel(); }

            @Override
            public void onAlpha(float a) { if (sCtx != null) setAlpha(sCtx, a); }

        };

        static void start(final Context ctx, final String accountId, final String email, final float alpha) {
            H.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        stopNow();
                        open(ctx, accountId, email, alpha);
                    } catch (Throwable ex) {
                        stopNow();
                        AnswerCapture.stop(ctx);
                        toast(ctx, "Mode Jawab gagal dibuka: " + ex);
                        GeckoBrowser.emitAnswerClosed("error");
                    }
                }
            });
        }

        static void stop() { stop("stop"); }

        static void stop(final String why) {
            H.post(new Runnable() {
                @Override
                public void run() {
                    boolean was = sActive;
                    stopNow();
                    if (sCtx != null) AnswerCapture.stop(sCtx);
                    if (was) GeckoBrowser.emitAnswerClosed(why);
                }
            });
        }

        // Keburaman tombol dan gelembung (0.1 .. 1). Disimpan, dan langsung berlaku kalau Mode Jawab sedang aktif.
        static void setAlpha(Context ctx, float a) {
            final float v = Math.max(0.1f, Math.min(1f, a));
            try { ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putFloat("alpha", v).apply(); } catch (Throwable ignored) { }
            AnswerA11y.setAlpha(v);
            H.post(new Runnable() {
                @Override
                public void run() {
                    // Layar chat ikut transparan bersama tombol (hanya saat sedang terlihat)
                    if (sPanel && sLp != null && sRoot != null && sWm != null) {
                        sLp.alpha = v;
                        try { sWm.updateViewLayout(sRoot, sLp); } catch (Throwable ignored) { }
                    }
                }
            });
        }

        static float savedAlpha(Context ctx) {
            try { return Math.max(0.1f, Math.min(1f, ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getFloat("alpha", 0.7f))); } catch (Throwable e) { return 0.7f; }
        }

        private static void toast(Context c, String t) {
            try { Toast.makeText(c, t, Toast.LENGTH_SHORT).show(); } catch (Throwable ignored) { }
        }

        private static void open(final Context ctx, String accountId, String email, float alpha) {
            if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(ctx)) throw new IllegalStateException("izin overlay belum diberikan");
            sWm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
            if (sWm == null) throw new IllegalStateException("WindowManager tidak ada");
            if (GeckoActivity.sRuntime == null) GeckoActivity.sRuntime = GeckoRuntime.create(ctx);
            sDensity = ctx.getResources().getDisplayMetrics().density;

            // Satu-satunya sesi yang hidup: sesi tersembunyi sisa pengecekan ditutup dulu
            GeckoActivity.sCancel = true;
            GeckoActivity.killStale();
            GeckoActivity.sCheckAccountId = null;
            GeckoActivity.sCheckRunning = false;
            GeckoActivity.sCurrentAccountId = accountId;
            GeckoActivity.sCurrentEmail = email == null ? "" : email;
            GeckoActivity.sPendingCommand = "";
            sText = "";
            sBusy = false;
            sCount = 0;
            sGate = false;
                        sCtx = ctx;
            noteReset();
            if (sPool.isEmpty()) sPool.add(new String[]{accountId, email == null ? "" : email, accountId});
            sPoolIdx = 0;
            for (int i = 0; i < sPool.size(); i++) if (sPool.get(i)[0].equals(accountId)) { sPoolIdx = i; break; }

            // Sesi Claude di jendela overlay penuh layar yang digeser keluar layar (2 px tersisa), tidak menangkap sentuhan
            sView = new GeckoView(ctx);
            GeckoSessionSettings st = new GeckoSessionSettings.Builder().contextId(accountId).build();
            sSession = new GeckoSession(st);
            sSession.setProgressDelegate(PROGRESS);
            sSession.open(GeckoActivity.sRuntime);
            sView.setSession(sSession);
            sSession.setActive(true);
            android.util.DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
            int w = Math.max(dm.widthPixels, 360);
            int h = Math.max(dm.heightPixels, 640);
            sRoot = new FrameLayout(ctx);
            sRoot.addView(sView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            buildPanelChrome(ctx);
            WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                    w, h,
                    Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE,
                    HIDDEN_FLAGS,
                    PixelFormat.TRANSLUCENT);
            lp.gravity = Gravity.TOP | Gravity.START;
            lp.x = w - 2;
            lp.y = 0;
            lp.alpha = 0.01f;
            sLp = lp;
            sPanel = false;
            sWm.addView(sRoot, lp);
            sActive = true;

            AnswerA11y.showUi(ctx, HOST, alpha);
            GeckoActivity.withExtension(new Runnable() {
                @Override
                public void run() {
                    if (sSession != null) sSession.loadUri(NEW_URL);   // chat sudah terbuka sebelum soal pertama
                }
            });
            GeckoBrowser.emitAnswerState(true);
        }

        // ---- Layar chat: jendela melayang berisi chat akun Mode Jawab. Geser lewat bilah atas, ubah ukuran lewat pegangan ◢ di pojok kanan bawah.
        // Posisi dan ukuran diingat. Hanya untuk melihat / menggulir chat (tidak mengambil papan ketik dari aplikasi soal).
        private static int dp(float v) { return (int) (v * sDensity + 0.5f); }

        private static int clamp(int v, int lo, int hi) { return Math.max(lo, Math.min(hi, v)); }

        private static void buildPanelChrome(final Context ctx) {
            final int barH = dp(30);
            sBar = new TextView(ctx);
            sBar.setText("💬 Chat Claude · geser di sini");
            sBar.setTextColor(Color.WHITE);
            sBar.setTextSize(12f);
            sBar.setSingleLine(true);
            sBar.setGravity(Gravity.CENTER_VERTICAL);
            sBar.setPadding(dp(10), 0, dp(44), 0);
            sBar.setBackgroundColor(0xFF0E7490);
            FrameLayout.LayoutParams bl = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, barH, Gravity.TOP);
            sBar.setLayoutParams(bl);
            sBar.setVisibility(View.GONE);

            final TextView close = new TextView(ctx);
            close.setText("✕");
            close.setTextColor(Color.WHITE);
            close.setTextSize(15f);
            close.setGravity(Gravity.CENTER);
            close.setLayoutParams(new FrameLayout.LayoutParams(dp(40), barH, Gravity.TOP | Gravity.END));
            close.setVisibility(View.GONE);
            close.setTag("close");
            close.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) { setPanel(false); }
            });

            sGrip = new TextView(ctx);
            sGrip.setText("◢");
            sGrip.setTextColor(Color.WHITE);
            sGrip.setTextSize(16f);
            sGrip.setGravity(Gravity.CENTER);
            sGrip.setBackgroundColor(0xCC0E7490);
            sGrip.setLayoutParams(new FrameLayout.LayoutParams(dp(40), dp(40), Gravity.BOTTOM | Gravity.END));
            sGrip.setVisibility(View.GONE);

            // View.getResources() lebih aman daripada ctx di thread utama; tetap pakai ctx untuk ukuran layar
            final android.util.DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
            final SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);

            // Geser
            sBar.setOnTouchListener(new View.OnTouchListener() {
                private float dx0, dy0;
                private int sx, sy;

                @Override
                public boolean onTouch(View v, MotionEvent e) {
                    if (sLp == null || sWm == null || !sPanel) return false;
                    switch (e.getActionMasked()) {
                        case MotionEvent.ACTION_DOWN:
                            dx0 = e.getRawX(); dy0 = e.getRawY(); sx = sLp.x; sy = sLp.y;
                            return true;
                        case MotionEvent.ACTION_MOVE:
                            sLp.x = clamp(sx + (int) (e.getRawX() - dx0), 0, Math.max(0, dm.widthPixels - sLp.width));
                            sLp.y = clamp(sy + (int) (e.getRawY() - dy0), 0, Math.max(0, dm.heightPixels - sLp.height));
                            try { sWm.updateViewLayout(sRoot, sLp); } catch (Throwable ignored) { }
                            return true;
                        case MotionEvent.ACTION_UP:
                        case MotionEvent.ACTION_CANCEL:
                            sp.edit().putInt("cx", sLp.x).putInt("cy", sLp.y).apply();
                            return true;
                        default:
                            return true;
                    }
                }
            });

            // Ubah ukuran
            sGrip.setOnTouchListener(new View.OnTouchListener() {
                private float dx0, dy0;
                private int sw, sh;

                @Override
                public boolean onTouch(View v, MotionEvent e) {
                    if (sLp == null || sWm == null || !sPanel) return false;
                    switch (e.getActionMasked()) {
                        case MotionEvent.ACTION_DOWN:
                            dx0 = e.getRawX(); dy0 = e.getRawY(); sw = sLp.width; sh = sLp.height;
                            return true;
                        case MotionEvent.ACTION_MOVE:
                            sLp.width = clamp(sw + (int) (e.getRawX() - dx0), dp(180), Math.max(dp(180), dm.widthPixels - sLp.x));
                            sLp.height = clamp(sh + (int) (e.getRawY() - dy0), dp(160), Math.max(dp(160), dm.heightPixels - sLp.y));
                            try { sWm.updateViewLayout(sRoot, sLp); } catch (Throwable ignored) { }
                            return true;
                        case MotionEvent.ACTION_UP:
                        case MotionEvent.ACTION_CANCEL:
                            sp.edit().putInt("cw", sLp.width).putInt("ch", sLp.height).apply();
                            return true;
                        default:
                            return true;
                    }
                }
            });

            sRoot.addView(sBar);
            sRoot.addView(close);
            sRoot.addView(sGrip);
        }

        private static void togglePanel() { setPanel(!sPanel); }

        private static void setPanel(final boolean on) {
            H.post(new Runnable() {
                @Override
                public void run() {
                    if (!sActive || sRoot == null || sLp == null || sWm == null || sPanel == on) return;
                    android.util.DisplayMetrics dm = sRoot.getResources().getDisplayMetrics();
                    SharedPreferences sp = sRoot.getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                    int barH = dp(30);
                    if (on) {
                        int w = clamp(sp.getInt("cw", (int) (dm.widthPixels * 0.88f)), dp(180), dm.widthPixels);
                        int h = clamp(sp.getInt("ch", (int) (dm.heightPixels * 0.42f)), dp(160), dm.heightPixels);
                        sLp.width = w;
                        sLp.height = h;
                        sLp.x = clamp(sp.getInt("cx", (dm.widthPixels - w) / 2), 0, Math.max(0, dm.widthPixels - w));
                        sLp.y = clamp(sp.getInt("cy", (int) (dm.heightPixels * 0.18f)), 0, Math.max(0, dm.heightPixels - h));
                        sLp.flags = SHOWN_FLAGS;
                        sLp.alpha = savedAlpha(sRoot.getContext());
                        FrameLayout.LayoutParams vl = (FrameLayout.LayoutParams) sView.getLayoutParams();
                        vl.topMargin = barH;
                        sView.setLayoutParams(vl);
                    } else {
                        sLp.width = Math.max(dm.widthPixels, 360);
                        sLp.height = Math.max(dm.heightPixels, 640);
                        sLp.x = sLp.width - 2;
                        sLp.y = 0;
                        sLp.flags = HIDDEN_FLAGS;
                        sLp.alpha = 0.01f;
                        FrameLayout.LayoutParams vl = (FrameLayout.LayoutParams) sView.getLayoutParams();
                        vl.topMargin = 0;
                        sView.setLayoutParams(vl);
                    }
                    int vis = on ? View.VISIBLE : View.GONE;
                    for (int i = 0; i < sRoot.getChildCount(); i++) {
                        View c = sRoot.getChildAt(i);
                        if (c != sView) c.setVisibility(vis);
                    }
                    sPanel = on;
                    try { sWm.updateViewLayout(sRoot, sLp); } catch (Throwable ignored) { }
                    AnswerA11y.setChatOn(on);
                }
            });
        }

        // ---- Catatan materi ----
        static void setPool(ArrayList<String[]> p) { sPool = p == null ? new ArrayList<String[]>() : p; }

        // Akun yang dipakai kena limit / belum login: pindah ke akun berikutnya di urutan, lalu kirim ulang file yang sama
        private static void switchNext(long id, String why) {
            if (sPoolIdx + 1 >= sPool.size()) {
                failNow(id, "limit".equals(why) ? "Semua akun di urutan kena limit." : "Semua akun di urutan tidak bisa dipakai.");
                return;
            }
            String[] from = sPool.get(sPoolIdx);
            sPoolIdx++;
            String[] to = sPool.get(sPoolIdx);
            GeckoBrowser.emitAnswerSwitch(from[0], to[0], why);
            AnswerA11y.toast((from[2].isEmpty() ? from[0] : from[2]) + ("limit".equals(why) ? " kena limit" : " belum login") + ". Pindah ke " + (to[2].isEmpty() ? to[0] : to[2]) + ".");
            try {
                swapAccount(to[0], to[1]);
            } catch (Throwable ex) {
                failNow(id, "Gagal pindah akun: " + ex);
                return;
            }
            sNoteAt = System.currentTimeMillis();
            sNoteReady = true;   // file yang sama dikirim ulang di akun baru
            if (sTimeout != null) {
                H.removeCallbacks(sTimeout);
                H.postDelayed(sTimeout, 240000L);
            }
        }

        // Ganti sesi Claude ke akun lain (contextId sendiri = login sendiri), buka chat baru
        private static void swapAccount(String accountId, String email) {
            try { if (sView != null) sView.releaseSession(); } catch (Throwable ignored) { }
            try { if (sSession != null) sSession.close(); } catch (Throwable ignored) { }
            GeckoActivity.sCurrentAccountId = accountId;
            GeckoActivity.sCurrentEmail = email == null ? "" : email;
            GeckoSession ns = new GeckoSession(new GeckoSessionSettings.Builder().contextId(accountId).build());
            ns.setProgressDelegate(PROGRESS);
            ns.open(GeckoActivity.sRuntime);
            sView.setSession(ns);
            ns.setActive(true);
            sSession = ns;
            sGate = true;
            sGateAt = System.currentTimeMillis();
            GeckoActivity.withExtension(new Runnable() {
                @Override
                public void run() {
                    if (sSession != null) sSession.loadUri(NEW_URL);
                }
            });
        }

        private static void noteReset() {
            sNoteReady = false;
            sNoteFile = null;
            sNoteImg = null;
        }

        // ▶ diketuk: foto layar, OCR jadi teks, tulis ke file .md, buka chat baru, lampirkan dan kirim ke Claude, lalu tampilkan layar chat
        private static void sendScreen() {
            if (!sActive || sBusy || sCtx == null) return;
            if (!AnswerCapture.ready()) { AnswerA11y.toast("Rekam layar belum siap. Tunggu sebentar lalu ketuk lagi."); return; }
            sBusy = true;
            final long id = ++sId;
            AnswerA11y.setBusy(true);
            AnswerA11y.hideResult();   // kartu jawaban soal sebelumnya ditutup
            // Tombol dan layar chat disembunyikan sebentar supaya tidak ikut terbaca OCR
            final long seq0 = AnswerCapture.seq();
            final long t0 = SystemClock.uptimeMillis();
            AnswerA11y.hideForCapture(true);
            if (sRoot != null) sRoot.setVisibility(View.INVISIBLE);
            final Runnable[] poll = new Runnable[1];
            poll[0] = new Runnable() {
                @Override
                public void run() {
                    long dt = SystemClock.uptimeMillis() - t0;
                    boolean enough = AnswerCapture.seq() >= seq0 + 1 && dt >= 90;
                    if (!enough && dt < 500) { H.postDelayed(poll[0], 50); return; }
                    Bitmap bm = AnswerCapture.grab();
                    AnswerA11y.hideForCapture(false);
                    AnswerA11y.showLoading();
                    if (sRoot != null) sRoot.setVisibility(View.VISIBLE);
                    if (id != sId || !sActive) return;
                    if (bm == null) { failNow(id, "Layar belum bisa difoto. Coba lagi."); return; }
                    final Bitmap shot = bm;
                    sNoteImg = null;
                    sImgDone = false;
                    // Simpan foto layar (JPEG) di thread latar, bersamaan dengan OCR
                    new Thread(new Runnable() {
                        @Override
                        public void run() {
                            File img = null;
                            try {
                                File dir = new File(sCtx.getCacheDir(), "notes");
                                dir.mkdirs();
                                img = new File(dir, "layar-" + new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new java.util.Date()) + ".jpg");
                                FileOutputStream fo = new FileOutputStream(img);
                                try { shot.compress(Bitmap.CompressFormat.JPEG, 92, fo); } finally { fo.close(); }
                            } catch (Throwable ex) { img = null; }
                            sNoteImg = img;
                            sImgDone = true;
                        }
                    }).start();
                    AnswerCapture.ocr(shot, new AnswerCapture.TextCb() {
                        @Override
                        public void done(String text, String err) {
                            if (id != sId || !sActive) return;
                            if (err != null && !err.isEmpty()) { failNow(id, "OCR gagal: " + err); return; }
                            afterOcr(id, text == null ? "" : text);
                        }
                    });
                }
            };
            H.postDelayed(poll[0], 30L);
        }

        private static void afterOcr(final long id, final String text) {
            if (!sImgDone) {   // foto JPEG hampir selalu sudah selesai; tunggu sebentar kalau belum
                H.postDelayed(new Runnable() {
                    @Override
                    public void run() { if (id == sId && sActive) afterOcr(id, text); }
                }, 30L);
                return;
            }
            if (text.length() < 20) {
                failNow(id, "Teks layar tidak terbaca. Buka halaman materi dulu.");
                return;
            }
            try {
                java.util.Date now = new java.util.Date();
                String stamp = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(now);
                String md = "# Catatan Materi\n\nDisalin dari layar: " + new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US).format(now) + "\n\n" + text + "\n";
                File dir = new File(sCtx.getCacheDir(), "notes");
                dir.mkdirs();
                File f = new File(dir, "catatan-materi-" + stamp + ".md");
                FileOutputStream fo = new FileOutputStream(f);
                try { fo.write(md.getBytes(StandardCharsets.UTF_8)); } finally { fo.close(); }
                sNoteFile = f;
            } catch (Throwable ex) {
                failNow(id, "Gagal membuat file catatan: " + ex);
                return;
            }
            sNotePrompt = "!SClaudex";   // kode skill: teks pesan HARUS persis ini, bersama file .md terlampir
            sNoteId = id;
            // Chat yang sama dipakai ulang (tanpa memuat halaman, supaya cepat); chat baru tiap PER_CHAT kiriman
            if (sSession != null && sCount >= PER_CHAT) {
                sGate = true;
                sGateAt = System.currentTimeMillis();
                try { sSession.loadUri(NEW_URL); } catch (Throwable ignored) { sGate = false; }
                sCount = 0;
            }
            sCount++;
            sNoteAt = System.currentTimeMillis();
            sNoteReady = true;
            sTimeout = new Runnable() {
                @Override
                public void run() {
                    if (id == sId && sBusy) { sNoteReady = false; failNow(id, "Jawaban tidak datang (waktu habis)."); }
                }
            };
            H.postDelayed(sTimeout, 240000L);
            // Layar chat TIDAK dibuka lagi: yang tampil hanya kartu highlight jawaban utama (lihat reply). 💬 tetap bisa dibuka manual.
            AnswerA11y.toast("Teks layar dikirim. Menunggu jawaban…");
        }

        // Content script mengambil info catatan sekali pakai (berlaku 3 menit); kosong kalau tidak ada
        static JSONObject noteTake() {
            try {
                if (!sActive || !sNoteReady || sNoteFile == null) return null;
                if (sGate && System.currentTimeMillis() - sGateAt < 15000L) return null;
                if (System.currentTimeMillis() - sNoteAt > 180000L) { sNoteReady = false; return null; }
                sNoteReady = false;
                JSONObject o = new JSONObject();
                o.put("id", sNoteId);
                JSONArray fl = new JSONArray();
                JSONObject f0 = new JSONObject();
                f0.put("name", sNoteFile.getName());
                f0.put("size", sNoteFile.length());
                fl.put(f0);
                File im = sNoteImg;
                if (im != null && im.exists()) {   // foto layar ikut dilampirkan (untuk soal bergambar)
                    JSONObject f1 = new JSONObject();
                    f1.put("name", im.getName());
                    f1.put("size", im.length());
                    fl.put(f1);
                }
                o.put("files", fl);
                o.put("prompt", sNotePrompt);
                return o;
            } catch (Throwable e) { return null; }
        }

        // Potongan file catatan (base64) untuk diunggah ke chat
        static JSONObject noteChunk(int idx, long off, int len) throws Exception {
            JSONObject o = new JSONObject();
            File f = idx == 1 ? sNoteImg : sNoteFile;
            if (f == null) { o.put("error", "tidak ada"); return o; }
            len = Math.min(len, 786432);
            java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r");
            try {
                raf.seek(off);
                byte[] buf = new byte[len];
                int n = raf.read(buf);
                if (n < 0) n = 0;
                byte[] part = n == len ? buf : java.util.Arrays.copyOf(buf, n);
                o.put("b64", android.util.Base64.encodeToString(part, android.util.Base64.NO_WRAP));
                o.put("size", f.length());
                o.put("eof", off + n >= f.length());
            } finally {
                raf.close();
            }
            return o;
        }

        // Hasil dari content script: err kosong = file terlampir, terkirim, dan Claude selesai membalas
        static void noteDone(final long id, final String err) {
            H.post(new Runnable() {
                @Override
                public void run() {
                    if (id != sId || !sBusy || id != sNoteId) return;
                    if (err != null && !err.isEmpty()) {
                        if (err.startsWith("limit")) { switchNext(id, "limit"); return; }
                        if (err.startsWith("logout")) { switchNext(id, "logout"); return; }
                        failNow(id, "Catatan gagal dikirim: " + err);
                        return;
                    }
                    // Terkirim. Masih sibuk: jawaban skill menyusul lewat highlight() dan reply(). File tetap disimpan untuk kirim ulang kalau akun kena limit.
                }
            });
        }

        // Baris highlight untuk kartu: satu per jawaban utama. Kalau ada lebih dari satu soal, diberi awalan nomor soal.
        private static String[] highlightLines(AnswerParse.Result r) {
            boolean multi = false;
            for (int i = 1; i < r.items.size(); i++) if (!r.items.get(i).no.equals(r.items.get(0).no)) { multi = true; break; }
            String[] out = new String[r.items.size()];
            for (int i = 0; i < out.length; i++) {
                AnswerParse.Item it = r.items.get(i);
                boolean showNo = multi && !it.no.isEmpty() && !"0".equals(it.no);
                out[i] = (showNo ? it.no + ") " : "") + it.line();
            }
            return out;
        }

        // Kode jawaban sudah terbaca tapi penjelasan masih ditulis: tampilkan highlight dulu, tombol penjelasan menunggu
        static void highlight(final long id, final String text) {
            H.post(new Runnable() {
                @Override
                public void run() {
                    if (!sActive || !sBusy || id != sId || id != sNoteId) return;
                    AnswerParse.Result r = AnswerParse.parse(text);
                    if (r.items.isEmpty()) return;
                    AnswerA11y.showResult(highlightLines(r), "", false);
                }
            });
        }

        // Balasan skill lengkap (atau gagal). Berhasil: kartu berisi highlight + tombol "Lihat penjelasan".
        static void reply(final long id, final String text, final String err) {
            H.post(new Runnable() {
                @Override
                public void run() {
                    if (!sActive || !sBusy || id != sId || id != sNoteId) return;
                    if (err != null && !err.isEmpty()) {
                        if (err.startsWith("limit")) { switchNext(id, "limit"); return; }
                        if (err.startsWith("logout")) { switchNext(id, "logout"); return; }
                        failNow(id, "Jawaban gagal dibaca: " + err);
                        return;
                    }
                    AnswerParse.Result r = AnswerParse.parse(text);
                    if (r.items.isEmpty()) {
                        // Balasan tanpa kode: skill belum terpasang / tidak aktif di akun ini. Buka layar chat supaya balasannya tetap bisa dibaca.
                        finish();
                        noteReset();
                        AnswerA11y.flashError();
                        AnswerA11y.toast("Jawaban tanpa kode. Skill scx-jawab belum terpasang di akun ini? Pasang lewat 🧩 Pasang skill.");
                        setPanel(true);
                        return;
                    }
                    AnswerA11y.showResult(highlightLines(r), r.info, true);
                    finish();
                    noteReset();
                }
            });
        }

        // Mode Jawab lama (prompt soal) sudah diganti kiriman .md: tidak ada teks yang menunggu diambil
        static String take() { return ""; }

        private static void finish() {
            sBusy = false;
            sText = "";
            if (sTimeout != null) H.removeCallbacks(sTimeout);
            sTimeout = null;
            AnswerA11y.setBusy(false);
        }

        private static void failNow(long id, String msg) {
            if (id != sId) return;
            finish();
            AnswerA11y.flashError();
            AnswerA11y.toast(msg);
        }

        // Hasil kirim dari content script: err kosong = terkirim (jawabannya menyusul lewat reply)
        static void result(final long id, final String err) {
            if (err == null || err.isEmpty()) return;
            H.post(new Runnable() {
                @Override
                public void run() {
                    failNow(id, "Gagal mengirim ke chat: " + err);
                }
            });
        }

        private static void stopNow() {
            sActive = false;
            sBusy = false;
            sText = "";
            sGate = false;
            if (sTimeout != null) H.removeCallbacks(sTimeout);
            sTimeout = null;
            sId++;   // balasan yang masih di jalan dibuang
            try { AnswerA11y.hideUi(); } catch (Throwable ignored) { }
            try { if (sView != null) sView.releaseSession(); } catch (Throwable ignored) { }
            try { if (sWm != null && sRoot != null) sWm.removeViewImmediate(sRoot); } catch (Throwable ignored) { }
            try { if (sSession != null) sSession.close(); } catch (Throwable ignored) { }
            sPanel = false;
            noteReset();
            sRoot = null;
            sLp = null;
            sBar = null;
            sGrip = null;
            sView = null;
            sSession = null;
                    }
    }

    // Layar browser (mesin Firefox). Tiap akun = contextId sendiri = cookie/login terpisah.

    public static class GeckoActivity extends Activity {
        private static final String EXT_URI = "resource://android/assets/public/limitwatch/";
        private static final String EXT_ID = "limitwatch@app.local";

        private static GeckoRuntime sRuntime;
        private static boolean sExtReady = false;
        private static volatile String sCurrentAccountId = "default";
        private static volatile String sCurrentEmail = "";
        // Command dari tombol Continue aplikasi. Dikirim ke chat oleh ekstensi, sekali saja (berlaku 3 menit).
        private static volatile String sPendingCommand = "";
        private static volatile long sPendingCommandAt = 0;
        private static volatile long sPasteReqAt = 0;   // waktu tombol Paste email ditekan; content script mengambilnya lewat "pasteCheck"

        // Pengecekan latar belakang: selama sCheckAccountId tidak null, laporan halaman dicatat di sini
        private static volatile String sCheckAccountId = null;
        private static boolean sCheckRunning = false;
        private static volatile long sRunDeadline = 0;   // jam dinding: kunci sesi yang lebih tua dari ini dianggap bocor (sesi sebelumnya mati diam-diam)
        private static volatile GeckoSession sCurSession = null;

        // Sesi tersembunyi gagal karena galat di kode native: lepas kunci dan kembalikan hasil gagal, jangan menggantung selamanya
        private static void failRun(CheckCallback cb, Throwable ex, String state) {
            try { detachHidden(); } catch (Throwable ignored) { }
            try { if (sCurSession != null) sCurSession.close(); } catch (Throwable ignored) { }
            sCurSession = null;
            sBaitMode = "";
            sBaitCmd = "";
            sBaitExpect = "";
            sUploadFiles = new ArrayList<>();
            sCheckAccountId = null;
            sCheckRunning = false;
            JSObject r = new JSObject();
            r.put("state", state);
            r.put("text", "why:error native " + String.valueOf(ex));
            try { cb.done(r); } catch (Throwable ignored) { }
        }

        // Kunci bocor (sesi lama tidak pernah selesai): bersihkan sisa sesi lama sebelum memulai yang baru
        private static void killStale() {
            try { detachHidden(); } catch (Throwable ignored) { }
            try { if (sCurSession != null) sCurSession.close(); } catch (Throwable ignored) { }
            sCurSession = null;
        }
        static volatile boolean sCancel = false;   // diset tombol tahan-batal di aplikasi; dibaca loop pengecekan
        private static String sCheckState = "";
        private static String sCheckText = "";
        private static String sCheckUrl = "";
        private static long sCheckStateAt = 0;

        // Pancingan: mode sesi tersembunyi ("send" / "verify" / "") dan hasil yang dilaporkan halaman
        private static volatile String sBaitMode = "";
        private static volatile String sBaitCmd = "";   // command yang dikirim di mode "continue"
        private static boolean sBaitDone = false;
        private static String sBaitOutcome = "";
        private static String sBaitText = "";
        private static String sBaitUrl = "";
        private static boolean sBaitDeleted = false;
        // Estafet: data tambahan dari halaman (JSON percakapan) dan salinan terakhir teks balasan yang sedang mengalir.
        // Salinan parsial tetap ada walau sesi berakhir karena limit, supaya file yang sudah utuh bisa diselamatkan.
        private static String sBaitData = "";
        private static volatile String sWorkPartial = "";
        // Estafet: lampiran yang diunggah halaman, zip hasil yang diunduh halaman, catatan diagnosis
        static volatile ArrayList<String> sNextUploads = new ArrayList<>();
        static volatile String sNextExpect = "";
        static volatile File sProjRoot = null;
        static volatile String sNextProject = "";
        // Waktu unggah lampiran tidak dihitung ke batas sesi (paling lama UPLOAD_MAX_MS)
        private static final long UPLOAD_MAX_MS = 60L * 60L * 1000L;
        private static volatile long sUpStart = 0;
        private static volatile long sUpTotal = 0;
        private static volatile String sLogProject = "";

        private static long uploadMs() {
            long st = sUpStart;
            return Math.min(UPLOAD_MAX_MS, sUpTotal + (st > 0 ? SystemClock.uptimeMillis() - st : 0));
        }

        // Kejadian dari halaman (unggah, kirim, balasan) langsung ditulis ke log proyek supaya terlihat saat masih berjalan
        private static void projLog(JSONObject msg) {
            String p = sLogProject;
            File root = sProjRoot;
            if (root == null || p.isEmpty() || p.contains("/") || p.contains("..")) return;
            try {
                File dir = new File(new File(root, p), "State");
                if (!dir.isDirectory()) return;
                JSONObject o = msg.optJSONObject("data");
                if (o == null) o = new JSONObject();
                String ev = msg.optString("ev", "");
                o.put("t", System.currentTimeMillis());
                o.put("ev", ev.length() > 30 ? ev.substring(0, 30) : ev);
                try (java.io.FileOutputStream os = new java.io.FileOutputStream(new File(dir, "log.jsonl"), true)) {
                    os.write((o.toString() + "\n").getBytes("UTF-8"));
                }
            } catch (Exception ignored) {
            }
        }
        private static volatile ArrayList<File> sUploadFiles = new ArrayList<>();
        private static volatile String sBaitExpect = "";
        private static boolean sBaitSent = false;
        private static String sBaitCards = "";
        private static final ArrayList<String[]> sDownloads = new ArrayList<>();   // {path relatif, nama, ukuran, "1" kalau zip}

        private static String safeName(String n) {
            String r = n == null ? "" : n.replaceAll("[^A-Za-z0-9._-]", "_");
            if (r.isEmpty()) r = "file.bin";
            return r.length() > 120 ? r.substring(r.length() - 120) : r;
        }

        // Refresh halaman sebelum dibaca (sesi latar belakang).
        // Halaman dimuat, lalu di-refresh (lewati cache) seperti tombol refresh di browser. Laporan halaman
        // sebelum refresh selesai dianggap basi dan dibuang.
        private static volatile boolean sReady = true;

        // Sesi pengecekan dipasang ke GeckoView sungguhan (di bawah layar aplikasi, tidak terlihat) supaya halaman claude.ai
        // mendapat jendela, ukuran layar, dan status "terlihat" persis seperti saat dibuka manual. Tanpa ini halaman bisa tidak
        // merender percakapan dan banner Continue / limit.
        static volatile WeakReference<Activity> sHost = null;
        static volatile boolean sHostVisible = false;
        private static GeckoView sHiddenView = null;
        // Halaman (setelah refresh) sudah selesai dimuat. Pengecekan "idle" baru dianggap pasti setelah ini.
        private static volatile boolean sSettled = false;
        private static volatile long sSettledAt = 0;

        private static GeckoView sOverlayView = null;
        private static WindowManager sOverlayWm = null;
        static volatile String sViewKind = "none";   // tempat sesi tersembunyi dipasang: activity, overlay, none

        // Pasang sesi di GeckoView yang tidak terlihat. Aplikasi terbuka: di bawah layar aplikasi. Aplikasi tertutup atau di belakang:
        // jendela overlay hampir transparan (butuh izin "Tampil di atas aplikasi lain").
        private static void attachHidden(GeckoSession s, Context ctx) {
            sViewKind = "none";
            // Jendela overlay diutamakan sejak awal (selama izin ada) supaya sesi tidak perlu dipindah saat aplikasi ditinggalkan.
            // Overlay hanya 2 px di tepi layar dan tidak menangkap sentuhan.
            if (Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(ctx)) {
                attachOverlay(s, ctx);
                if (!"none".equals(sViewKind)) return;
            }
            try {
                Activity act = sHost == null ? null : sHost.get();
                if (act != null && !act.isFinishing() && sHostVisible) {
                    ViewGroup content = act.findViewById(android.R.id.content);
                    if (content != null) {
                        GeckoView v = new GeckoView(act);
                        v.setSession(s);
                        content.addView(v, 0, new FrameLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                        sHiddenView = v;
                        sViewKind = "activity";
                        return;
                    }
                }
            } catch (Exception e) {
                sHiddenView = null;
            }
            attachOverlay(s, ctx);
        }

        // Pasang sesi di jendela overlay hampir transparan (tetap dirender walau aplikasi di belakang / layar mati)
        private static void attachOverlay(GeckoSession s, Context ctx) {
            try {
                if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(ctx)) return;
                WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
                if (wm == null) return;
                GeckoView v = new GeckoView(ctx);
                v.setSession(s);
                // Ukuran layar penuh supaya halaman dirender normal, tetapi digeser keluar layar: hanya 2 px yang tersisa di tepi kanan.
                // Tidak menutupi aplikasi lain dan tidak menangkap sentuhan.
                android.util.DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
                int w = Math.max(dm.widthPixels, 360);
                int h = Math.max(dm.heightPixels, 640);
                WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                        w, h,
                        Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE,
                        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                        PixelFormat.TRANSLUCENT);
                lp.gravity = Gravity.TOP | Gravity.START;
                lp.x = w - 2;
                lp.alpha = 0.01f;
                lp.y = 0;
                wm.addView(v, lp);
                sOverlayView = v;
                sOverlayWm = wm;
                sViewKind = "overlay";
            } catch (Exception e) {
                sOverlayView = null;
                sOverlayWm = null;
            }
        }

        // Aplikasi ditinggalkan saat sesi tersembunyi sedang bekerja di view activity: pindahkan ke overlay supaya halaman tidak dibekukan.
        static void moveHiddenToOverlay(Context ctx) {
            try {
                GeckoView v = sHiddenView;
                if (v == null || !"activity".equals(sViewKind)) return;
                if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(ctx)) return;
                GeckoSession s = v.getSession();
                if (s == null) return;
                v.releaseSession();
                ViewGroup p = (ViewGroup) v.getParent();
                if (p != null) p.removeView(v);
                sHiddenView = null;
                sViewKind = "none";
                attachOverlay(s, ctx);
                if ("none".equals(sViewKind)) {
                    // Overlay gagal: kembalikan ke activity supaya sesi tidak lepas
                    Activity act = sHost == null ? null : sHost.get();
                    if (act != null && !act.isFinishing()) {
                        ViewGroup content = act.findViewById(android.R.id.content);
                        if (content != null) {
                            GeckoView nv = new GeckoView(act);
                            nv.setSession(s);
                            content.addView(nv, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                            sHiddenView = nv;
                            sViewKind = "activity";
                        }
                    }
                }
            } catch (Throwable ignored) {
            }
        }

        private static void detachHidden() {
            try {
                GeckoView v = sHiddenView;
                sHiddenView = null;
                if (v != null) {
                    v.releaseSession();
                    ViewGroup p = (ViewGroup) v.getParent();
                    if (p != null) p.removeView(v);
                }
            } catch (Exception ignored) {
            }
            try {
                GeckoView ov = sOverlayView;
                WindowManager wm = sOverlayWm;
                sOverlayView = null;
                sOverlayWm = null;
                if (ov != null) {
                    ov.releaseSession();
                    if (wm != null) wm.removeView(ov);
                }
            } catch (Exception ignored) {
            }
        }

        // Diagnosa: apa yang terjadi di sesi tersembunyi. Dikirim ke aplikasi supaya alasan gagal bisa dijelaskan.
        private static volatile String sExtInfo = "";        // hasil pemasangan ekstensi ("ok" atau pesan error)
        private static volatile int sPageStarts = 0;
        private static volatile int sPageStops = 0;
        private static volatile boolean sPageOk = false;
        private static volatile String sLastUrl = "";
        private static volatile boolean sHello = false;       // skrip ekstensi sudah melapor dari dalam halaman
        private static volatile String sHelloInfo = "";

        private static void resetDiag() {
            sPageStarts = 0;
            sPageStops = 0;
            sPageOk = false;
            sLastUrl = "";
            sHello = false;
            sHelloInfo = "";
            synchronized (sTrail) { sTrail.setLength(0); sCounts.clear(); }
            sPhase = "";
            sPhaseAt = 0;
            sHb = "";
            sHbAt = 0;
            sHbN = 0;
            sDiagWall = System.currentTimeMillis();
            sDiagUp = SystemClock.uptimeMillis();
        }
        // Jejak pesan dari halaman untuk diagnosa: fase terakhir, daftar kejadian berikut waktunya, hitungan tiap jenis pesan, dan detak jantung terakhir
        private static final StringBuilder sTrail = new StringBuilder();
        private static final java.util.LinkedHashMap<String, Integer> sCounts = new java.util.LinkedHashMap<>();
        private static volatile String sPhase = "";
        private static volatile long sPhaseAt = 0;
        private static volatile String sHb = "";
        private static volatile long sHbAt = 0;
        private static volatile int sHbN = 0;

        private static void trail(String ev) {
            synchronized (sTrail) {
                sTrail.append((SystemClock.uptimeMillis() - sDiagUp) / 1000).append("d:").append(ev).append(' ');
                if (sTrail.length() > 900) sTrail.delete(0, sTrail.length() - 900);
            }
        }
        private static void count(String type) {
            synchronized (sTrail) {
                Integer n = sCounts.get(type);
                sCounts.put(type, n == null ? 1 : n + 1);
            }
        }
        private static volatile long sDiagWall = 0;
        private static volatile long sDiagUp = 0;

        private static String sCountsText() {
            synchronized (sTrail) { return sCounts.toString(); }
        }
        private static String sTrailText() {
            synchronized (sTrail) { return sTrail.toString(); }
        }

        private static String buildDiag() {
            String load = sPageStarts == 0 ? "tidak mulai" : sPageStops == 0 ? "belum selesai" : sPageOk ? "selesai" : "gagal";
            return "t0=" + sDiagWall + "; t1=" + System.currentTimeMillis() + "; ext=" + (sExtInfo.isEmpty() ? "?" : sExtInfo)
                    + "; muat=" + load
                    + "; hello=" + (sHello ? sHelloInfo : "tidak")
                    + "; url=" + sLastUrl
                    // wall jauh lebih besar dari up = HP / aplikasi dibekukan (tidur) selama sesi. senyap = detik sejak pesan terakhir dari halaman.
                    + "; wall=" + ((System.currentTimeMillis() - sDiagWall) / 1000) + "d"
                    + "; up=" + ((SystemClock.uptimeMillis() - sDiagUp) / 1000) + "d"
                    + "; senyap=" + ((SystemClock.uptimeMillis() - sLastMsgAt) / 1000) + "d"
                    + "; lihat=" + sViewKind
                    + "; fase=" + sPhase + (sPhaseAt > 0 ? "(" + ((SystemClock.uptimeMillis() - sPhaseAt) / 1000) + "d lalu)" : "")
                    + "; hb=" + sHbN + "x" + (sHbAt > 0 ? " terakhir " + ((SystemClock.uptimeMillis() - sHbAt) / 1000) + "d lalu: " + sHb : "")
                    + "; n=" + sCountsText()
                    + "; jejak=" + sTrailText();
        }
        private static volatile long sReadyAt = 0;
        private static volatile long sLastMsgAt = 0;   // pesan terakhir dari halaman (jantung): tahap yang sunyi terlalu lama dianggap macet
        private static int sSessionSeq = 0;   // pewaktu lama dari sesi sebelumnya tidak boleh mengubah sesi yang sekarang

        private static void markReady() {
            resetCheck();
            sReadyAt = SystemClock.uptimeMillis();
            sReady = true;
        }

        // need = true: muat -> tunggu selesai -> refresh -> baru terima laporan. need = false: langsung terima laporan.
        private static void setupSession(final GeckoSession s, final Handler h, final boolean need) {
            sSettled = false;
            sSettledAt = 0;
            if (!need) {
                sSessionSeq++;
                sReadyAt = SystemClock.uptimeMillis();
                sReady = true;
                s.setProgressDelegate(new GeckoSession.ProgressDelegate() {
                    @Override
                    public void onPageStop(GeckoSession session, boolean success) {
                        sPageStops++;
                        sPageOk = success;
                        sSettled = true;
                        sSettledAt = SystemClock.uptimeMillis();
                    }

                    @Override
                    public void onPageStart(GeckoSession session, String url) {
                        sPageStarts++;
                        sLastUrl = url == null ? "" : url;
                    }
                });
                return;
            }
            sReady = false;
            sReadyAt = 0;
            final int seq = ++sSessionSeq;
            final int[] stage = {0};   // 0 = muat awal, 1 = refresh diminta, 2 = halaman hasil refresh sudah mulai
            final Runnable doReload = new Runnable() {
                @Override
                public void run() {
                    if (seq != sSessionSeq || stage[0] != 0) return;
                    stage[0] = 1;
                    try {
                        s.reload(GeckoSession.LOAD_FLAGS_BYPASS_CACHE);
                    } catch (Exception e) {
                        stage[0] = 2;
                        markReady();
                        return;
                    }
                    // Cadangan: kalau awal muat ulang tidak terdeteksi, tetap mulai menerima laporan
                    h.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            if (seq == sSessionSeq && stage[0] != 2) {
                                stage[0] = 2;
                                markReady();
                            }
                        }
                    }, 5000);
                }
            };
            s.setProgressDelegate(new GeckoSession.ProgressDelegate() {
                @Override
                public void onPageStop(GeckoSession session, boolean success) {
                    sPageStops++;
                    sPageOk = success;
                    if (seq == sSessionSeq && stage[0] == 2) {   // halaman hasil refresh selesai dimuat
                        sSettled = true;
                        sSettledAt = SystemClock.uptimeMillis();
                    }
                    if (seq == sSessionSeq && stage[0] == 0) h.postDelayed(doReload, 1500);   // beri waktu halaman menampilkan isi awal
                }

                @Override
                public void onPageStart(GeckoSession session, String url) {
                    sPageStarts++;
                    sLastUrl = url == null ? "" : url;
                    if (seq == sSessionSeq && stage[0] == 1) {
                        stage[0] = 2;
                        markReady();
                    }
                }
            });
            // Cadangan: muat awal terlalu lama, refresh saja
            h.postDelayed(doReload, 12000);
        }

        private static synchronized void resetBait() {
            sBaitDone = false;
            sBaitOutcome = "";
            sBaitText = "";
            sBaitUrl = "";
            sBaitDeleted = false;
            sBaitData = "";
            sWorkPartial = "";
            sBaitSent = false;
            sBaitCards = "";
            sDownloads.clear();
        }

        private static synchronized void recordBait(String outcome, String text, String url, boolean deleted, String data, boolean sent, String cards) {
            sBaitSent = sent;
            sBaitCards = cards == null ? "" : cards;
            sBaitOutcome = outcome;
            sBaitText = text;
            sBaitUrl = url;
            sBaitDeleted = deleted;
            sBaitData = data == null ? "" : data;
            sBaitDone = true;
        }

        private static synchronized void resetCheck() {
            sCheckState = "";
            sCheckText = "";
            sCheckUrl = "";
            sCheckStateAt = 0;
        }

        private static synchronized void recordCheck(String state, String text, String url) {
            if (!state.equals(sCheckState)) {
                sCheckState = state;
                sCheckStateAt = SystemClock.uptimeMillis();
            }
            sCheckText = text;
            sCheckUrl = url;
        }

        // Menerima laporan halaman dan permintaan email login dari ekstensi limitwatch
        private static final WebExtension.MessageDelegate MESSAGE_DELEGATE =
                new WebExtension.MessageDelegate() {
                    @Override
                    public GeckoResult<Object> onMessage(String nativeApp, Object message,
                                                         WebExtension.MessageSender sender) {
                        GeckoResult<Object> out = null;
                        try {
                            if (message instanceof JSONObject) {
                                JSONObject msg = (JSONObject) message;
                                String type = msg.optString("type", "pageState");
                                if (!"hb".equals(type)) sLastMsgAt = SystemClock.uptimeMillis();   // detak jantung bukan kemajuan
                                count(type);
                                if ("upload".equals(type)) {
                                    long nowUp = SystemClock.uptimeMillis();
                                    if (msg.optBoolean("on")) {
                                        if (sUpStart == 0) sUpStart = nowUp;
                                    } else if (sUpStart > 0) {
                                        sUpTotal += nowUp - sUpStart;
                                        sUpStart = 0;
                                    }
                                } else if ("log".equals(type)) {
                                    if (sCheckAccountId != null) {
                                        trail(msg.optString("ev", ""));
                                        projLog(msg);
                                    }
                                } else if ("phase".equals(type)) {
                                    sPhase = msg.optString("p", "");
                                    sPhaseAt = SystemClock.uptimeMillis();
                                    trail("f:" + sPhase);
                                } else if ("hb".equals(type)) {
                                    sHb = msg.optString("s", "");
                                    if (sHb.length() > 200) sHb = sHb.substring(0, 200);
                                    sHbAt = SystemClock.uptimeMillis();
                                    sHbN++;
                                } else if (!"loginHelp".equals(type) && !"answerCheck".equals(type) && !"getUpload".equals(type) && !"getNote".equals(type) && !"workPartial".equals(type) && !"pageState".equals(type)) {
                                    trail(type);
                                }
                                if ("phase".equals(type) || "hb".equals(type) || "upload".equals(type) || "log".equals(type) || "ping".equals(type)) {
                                    // hanya dicatat
                                } else if ("loginHelp".equals(type)) {
                                    // Email akun untuk isi otomatis di halaman login. Kosong saat pengecekan latar belakang,
                                    // supaya pengecekan tidak memicu email login.
                                    JSONObject o = new JSONObject();
                                    o.put("email", sCheckAccountId == null ? sCurrentEmail : "");
                                    boolean cmdFresh = System.currentTimeMillis() - sPendingCommandAt < 180000L;
                                    o.put("command", sCheckAccountId == null && cmdFresh ? sPendingCommand : "");
                                    // Mode pancingan hanya berlaku di sesi latar belakang
                                    o.put("bait", sCheckAccountId == null || !sReady ? "" : sBaitMode);
                                    // Halaman belum di-refresh: content script diminta menunggu dan bertanya lagi
                                    o.put("wait", sCheckAccountId != null && !sReady);
                                    o.put("answer", AnswerOverlay.sActive && sCheckAccountId == null);   // sesi ini = jendela Mode Jawab
                                    o.put("baitCmd", sCheckAccountId != null && sReady ? sBaitCmd : "");
                                    o.put("expect", sCheckAccountId != null && sReady ? sBaitExpect : "");
                                    JSONArray upl = new JSONArray();
                                    if (sCheckAccountId != null && sReady) {
                                        for (File uf : sUploadFiles) {
                                            JSONObject uo = new JSONObject();
                                            uo.put("name", uf.getName());
                                            uo.put("size", uf.length());
                                            upl.put(uo);
                                        }
                                    }
                                    o.put("uploads", upl);
                                    out = new GeckoResult<>();
                                    out.complete(o.toString());   // String: pasti bisa diserialisasi GeckoView; halaman mem-parse JSON-nya
                                } else if ("answerCheck".equals(type)) {
                                    // Mode Jawab: prompt soal dari tombol ▶, sekali pakai
                                    JSONObject o = new JSONObject();
                                    o.put("text", AnswerOverlay.take());
                                    o.put("id", AnswerOverlay.sId);
                                    JSONObject nt = AnswerOverlay.noteTake();
                                    if (nt != null) o.put("note", nt);
                                    out = new GeckoResult<>();
                                    out.complete(o.toString());
                                } else if ("getNote".equals(type)) {
                                    out = new GeckoResult<>();
                                    out.complete(AnswerOverlay.noteChunk(msg.optInt("i", 0), (long) msg.optDouble("off", 0), msg.optInt("len", 262144)).toString());
                                } else if ("noteResult".equals(type)) {
                                    AnswerOverlay.noteDone(msg.optLong("id", 0), msg.optString("err", ""));
                                } else if ("answerResult".equals(type)) {
                                    AnswerOverlay.result(msg.optLong("id", 0), msg.optString("err", ""));
                                } else if ("answerHighlight".equals(type)) {
                                    AnswerOverlay.highlight(msg.optLong("id", 0), msg.optString("text", ""));
                                } else if ("answerReply".equals(type)) {
                                    AnswerOverlay.reply(msg.optLong("id", 0), msg.optString("text", ""), msg.optString("err", ""));
                                } else if ("pasteCheck".equals(type)) {
                                    // Tombol Paste email ditekan: beri email akun sekali saja (tidak untuk sesi pengecekan latar belakang)
                                    JSONObject o = new JSONObject();
                                    boolean fresh = System.currentTimeMillis() - sPasteReqAt < 5000L;
                                    boolean give = fresh && sCheckAccountId == null;
                                    if (give) sPasteReqAt = 0;
                                    o.put("email", give ? sCurrentEmail : "");
                                    o.put("paste", give);
                                    out = new GeckoResult<>();
                                    out.complete(o.toString());   // String: pasti bisa diserialisasi GeckoView; halaman mem-parse JSON-nya
                                } else if ("hello".equals(type)) {
                                    sHello = true;
                                    String hu = msg.optString("url", "");
                                    String ht = msg.optString("title", "");
                                    if (hu.length() > 90) hu = hu.substring(0, 90);
                                    if (ht.length() > 150) ht = ht.substring(0, 150);
                                    sHelloInfo = hu + " | judul: " + ht + (msg.optBoolean("challenge", false) ? " | PEMERIKSAAN KEAMANAN" : "");
                                } else if ("commandDone".equals(type)) {
                                    sPendingCommand = "";
                                } else if ("baitResult".equals(type)) {
                                    if (sCheckAccountId != null && sReady && !sBaitMode.isEmpty()) {
                                        recordBait(msg.optString("outcome", "fail"),
                                                msg.optString("text", ""),
                                                msg.optString("url", ""),
                                                msg.optBoolean("deleted", false),
                                                msg.optString("data", ""),
                                                msg.optBoolean("sent", false),
                                                msg.optString("cards", ""));
                                    }
                                } else if ("getUpload".equals(type)) {
                                    // Halaman meminta sepotong file lampiran (base64) untuk diunggah ke chat
                                    JSONObject o = new JSONObject();
                                    int idx = msg.optInt("i", 0);
                                    long off = (long) msg.optDouble("off", 0);
                                    int len = Math.min(msg.optInt("len", 262144), 786432);
                                    ArrayList<File> fl = sUploadFiles;
                                    if (sCheckAccountId == null || idx < 0 || idx >= fl.size()) {
                                        o.put("error", "tidak ada");
                                    } else {
                                        File f = fl.get(idx);
                                        java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r");
                                        try {
                                            raf.seek(off);
                                            byte[] buf = new byte[len];
                                            int n = raf.read(buf);
                                            if (n < 0) n = 0;
                                            byte[] part = n == len ? buf : java.util.Arrays.copyOf(buf, n);
                                            o.put("b64", android.util.Base64.encodeToString(part, android.util.Base64.NO_WRAP));
                                            o.put("size", f.length());
                                            o.put("eof", off + n >= f.length());
                                        } finally {
                                            raf.close();
                                        }
                                    }
                                    out = new GeckoResult<>();
                                    out.complete(o.toString());
                                } else if ("dlChunk".equals(type)) {
                                    // Halaman mengirim zip hasil (diunduh dengan fetch) sepotong demi sepotong
                                    JSONObject o = new JSONObject();
                                    File root = sProjRoot;
                                    if (sCheckAccountId == null || root == null) {
                                        o.put("error", "tidak aktif");
                                    } else {
                                        String nm = safeName(msg.optString("name", ""));
                                        File dir = new File(root, "_incoming");
                                        if (!dir.exists()) dir.mkdirs();
                                        File f = new File(dir, nm);
                                        boolean first = msg.optBoolean("first", false);
                                        byte[] data = android.util.Base64.decode(msg.optString("b64", ""), android.util.Base64.DEFAULT);
                                        FileOutputStream os = new FileOutputStream(f, !first);
                                        try { os.write(data); } finally { os.close(); }
                                        if (msg.optBoolean("last", false)) {
                                            boolean zip = false;
                                            java.io.FileInputStream in = new java.io.FileInputStream(f);
                                            try { zip = in.read() == 'P' && in.read() == 'K'; } finally { in.close(); }
                                            synchronized (GeckoActivity.class) {
                                                sDownloads.add(new String[]{"_incoming/" + nm, nm, String.valueOf(f.length()), zip ? "1" : "0"});
                                            }
                                        }
                                        o.put("ok", true);
                                    }
                                    out = new GeckoResult<>();
                                    out.complete(o.toString());
                                } else if ("workPartial".equals(type)) {
                                    // Salinan teks balasan yang sedang mengalir (mode "work"). Hanya yang terbaru disimpan.
                                    if (sCheckAccountId != null && sReady && "work".equals(sBaitMode)) {
                                        sWorkPartial = msg.optString("text", "");
                                    }
                                } else {
                                    String state = msg.optString("state", "limit");
                                    String text = msg.optString("text", "");
                                    String url = msg.optString("url", "");
                                    if (sCheckAccountId != null) {
                                        if (sReady) recordCheck(state, text, url);   // sebelum refresh = basi, dibuang
                                    } else if (!"limit".equals(state) || !text.isEmpty()) {
                                        GeckoBrowser.emit(sCurrentAccountId, state, text, url);
                                    }
                                }
                            }
                        } catch (Exception ex) {
                            trail("GALAT:" + ex);
                        }
                        return out;
                    }
                };

        // Pasang ekstensi sekali, lalu jalankan r (di thread utama).
        // Ekstensi lama di profil dicopot dulu (sekali per proses) supaya kode content.js terbaru dari APK pasti yang berjalan,
        // bukan salinan lama yang tertinggal di profil GeckoView.
        private static boolean sExtFresh = false;

        private static void withExtension(final Runnable r) {
            if (sExtReady) {
                r.run();
                return;
            }
            final org.mozilla.geckoview.WebExtensionController c = sRuntime.getWebExtensionController();
            if (sExtFresh) {
                installExt(c, r);
                return;
            }
            sExtFresh = true;
            c.list().accept(
                    list -> {
                        WebExtension old = null;
                        if (list != null) for (WebExtension e : list) if (EXT_ID.equals(e.id)) old = e;
                        if (old == null) {
                            installExt(c, r);
                            return;
                        }
                        c.uninstall(old).accept(v -> installExt(c, r), err -> installExt(c, r));
                    },
                    err -> installExt(c, r));
        }

        private static void installExt(org.mozilla.geckoview.WebExtensionController c, final Runnable r) {
            c.ensureBuiltIn(EXT_URI, EXT_ID)
                    .accept(
                            ext -> {
                                if (ext != null) {
                                    ext.setMessageDelegate(MESSAGE_DELEGATE, "browser");
                                    sExtReady = true;
                                    sExtInfo = "ok";
                                } else {
                                    sExtInfo = "gagal dipasang (kosong)";
                                }
                                r.run();
                            },
                            err -> {
                                sExtInfo = "gagal dipasang: " + String.valueOf(err);
                                r.run();
                            });
        }

        // Cek satu akun di sesi tersembunyi (tanpa layar). Satu pengecekan pada satu waktu.
        static void runCheck(final Context ctx, final String accountId, final String url,
                             final int timeoutMs, final CheckCallback cb) {
            final Handler h = new Handler(Looper.getMainLooper());
            h.post(new Runnable() {
                @Override
                public void run() {
                    try {
                    if (AnswerOverlay.sActive) {   // Mode Jawab aktif: semua cek dijeda
                        JSObject paused = new JSObject();
                        paused.put("state", "unknown");
                        paused.put("error", "paused");
                        cb.done(paused);
                        return;
                    }
                    if (sCheckRunning && System.currentTimeMillis() < sRunDeadline) {
                        JSObject busy = new JSObject();
                        busy.put("state", "unknown");
                        busy.put("error", "busy");
                        cb.done(busy);
                        return;
                    }
                    sCheckRunning = true;
                    sRunDeadline = System.currentTimeMillis() + timeoutMs + 120000L;
                    killStale();
                    sCancel = false;
                    resetCheck();
                    resetDiag();
                    sBaitMode = "";   // pengecekan biasa
                    sCheckAccountId = accountId;
                    if (sRuntime == null) sRuntime = GeckoRuntime.create(ctx);

                    GeckoSessionSettings settings = new GeckoSessionSettings.Builder()
                            .contextId(accountId)
                            .build();
                    final GeckoSession s = new GeckoSession(settings);
                    sCurSession = s;
                    // Tanpa refresh paksa di awal: halaman dibaca apa adanya. Kalau 25 detik belum ada hasil, halaman di-refresh sekali (lihat di bawah).
                    setupSession(s, h, false);
                    final boolean[] reloaded = {false};
                    s.open(sRuntime);
                    attachHidden(s, ctx);
                    s.setActive(true);
                    withExtension(new Runnable() {
                        @Override
                        public void run() {
                            s.loadUri(url);
                        }
                    });

                    final long start = SystemClock.uptimeMillis();
                    h.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            try {
                            long now = SystemClock.uptimeMillis();
                            // Batas waktu dihitung sejak halaman di-refresh; batas total mencegah menggantung
                            long base = sReadyAt > 0 ? sReadyAt : start;
                            boolean expired = now - base > timeoutMs || now - start > timeoutMs + 25000L;
                            String st;
                            long at;
                            synchronized (GeckoActivity.class) {
                                st = sCheckState;
                                at = sCheckStateAt;
                            }
                            // 25 detik belum ada status apa pun (chat belum termuat): refresh halaman sekali, lalu tunggu lagi sampai batas waktu
                            if (!reloaded[0] && st.isEmpty() && now - start >= 25000) {
                                reloaded[0] = true;
                                resetCheck();
                                sSettled = false;
                                try {
                                    s.reload(GeckoSession.LOAD_FLAGS_NONE);
                                } catch (Exception ignored) {
                                }
                            }
                            // Status positif (limit, Continue, busy, belum login) langsung pasti. Idle baru pasti kalau halaman sudah
                            // selesai dimuat dan tidak ada banner / tombol baru selama 9 detik (banner bisa muncul belakangan).
                            boolean conclusive = !st.isEmpty() && (!"idle".equals(st)
                                    || (sSettled && now - Math.max(at, sSettledAt) >= 9000));
                            if (sCancel) {
                                sCancel = false;
                                JSObject r = new JSObject();
                                r.put("state", "unknown");
                                r.put("error", "cancel");
                                detachHidden();
                                try {
                                    s.close();
                                } catch (Exception ignored) {
                                }
                                sCheckAccountId = null;
                                sCheckRunning = false;
                                cb.done(r);
                                return;
                            }
                            if (conclusive || expired) {
                                JSObject r = new JSObject();
                                synchronized (GeckoActivity.class) {
                                    r.put("state", sCheckState.isEmpty() ? "unknown" : sCheckState);
                                    r.put("text", sCheckText);
                                    r.put("url", sCheckUrl);
                                }
                                r.put("diag", buildDiag());
                                r.put("view", sViewKind);
                                detachHidden();
                                try {
                                    s.close();
                                } catch (Exception ignored) {
                                }
                                sCheckAccountId = null;
                                sCheckRunning = false;
                                cb.done(r);
                            } else {
                                h.postDelayed(this, 500);
                            }
                            } catch (Throwable ex) { failRun(cb, ex, "unknown"); }
                        }
                    }, 2000);
                    } catch (Throwable ex) { failRun(cb, ex, "unknown"); }
                }
            });
        }

        // Pancingan satu akun di sesi tersembunyi. Memakai kunci yang sama dengan runCheck (satu sesi latar belakang pada satu waktu).
        // Sesi ditutup segera setelah halaman melapor, jadi respon Claude tidak sempat berjalan.
        static void runBait(final Context ctx, final String accountId, final String url,
                            final String mode, final String command, final int timeoutMs, final CheckCallback cb) {
            final Handler h = new Handler(Looper.getMainLooper());
            h.post(new Runnable() {
                @Override
                public void run() {
                    try {
                    if (AnswerOverlay.sActive) {   // Mode Jawab aktif: semua pancingan / estafet dijeda
                        JSObject paused = new JSObject();
                        paused.put("state", "fail");
                        paused.put("error", "paused");
                        cb.done(paused);
                        return;
                    }
                    if (sCheckRunning && System.currentTimeMillis() < sRunDeadline) {
                        JSObject busy = new JSObject();
                        busy.put("state", "fail");
                        busy.put("error", "busy");
                        cb.done(busy);
                        return;
                    }
                    sCheckRunning = true;
                    sRunDeadline = System.currentTimeMillis() + timeoutMs + 120000L + UPLOAD_MAX_MS;
                    sUpStart = 0;
                    sUpTotal = 0;
                    sLogProject = sNextProject == null ? "" : sNextProject;
                    killStale();
                    sCancel = false;
                    resetCheck();
                    resetBait();
                    resetDiag();
                    sCheckAccountId = accountId;
                    sBaitMode = mode;
                    sLastMsgAt = SystemClock.uptimeMillis();
                    sBaitCmd = command == null ? "" : command;
                    sBaitExpect = sNextExpect == null ? "" : sNextExpect;
                    ArrayList<File> uf = new ArrayList<>();
                    try {
                        File root = sProjRoot;
                        for (String rel : sNextUploads) {
                            if (root == null || rel == null || rel.contains("..") || rel.startsWith("/")) continue;
                            File f = new File(root, rel);
                            if (f.isFile()) uf.add(f);
                        }
                    } catch (Exception ignored) {
                    }
                    sUploadFiles = uf;
                    if (sRuntime == null) sRuntime = GeckoRuntime.create(ctx);

                    GeckoSessionSettings settings = new GeckoSessionSettings.Builder()
                            .contextId(accountId)
                            .build();
                    final GeckoSession s = new GeckoSession(settings);
                    sCurSession = s;
                    // verify / continue: halaman di-refresh dulu sebelum dibaca atau dikirimi pesan. send: chat baru, tidak perlu.
                    // work: chat baru, tidak perlu refresh (seperti send). dump: chat lama, di-refresh dulu.
                    setupSession(s, h, !"send".equals(mode) && !"work".equals(mode) && !"uploadtest".equals(mode) && !"skill".equals(mode));
                    s.open(sRuntime);
                    attachHidden(s, ctx);
                    s.setActive(true);
                    withExtension(new Runnable() {
                        @Override
                        public void run() {
                            s.loadUri(url);
                        }
                    });

                    final long start = SystemClock.uptimeMillis();
                    h.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            try {
                            long now = SystemClock.uptimeMillis();
                            long base = sReadyAt > 0 ? sReadyAt : start;
                            boolean silent = sBaitMode != null && !sBaitMode.isEmpty() && now - Math.max(base, sLastMsgAt) > 240000L;
                            long up = uploadMs();
                            boolean expired = silent || now - base - up > timeoutMs || now - start - up > timeoutMs + 25000L;
                            boolean done;
                            synchronized (GeckoActivity.class) {
                                done = sBaitDone;
                            }
                            if (sCancel) {
                                sCancel = false;
                                JSObject r = new JSObject();
                                r.put("state", "fail");
                                r.put("error", "cancel");
                                detachHidden();
                                try {
                                    s.close();
                                } catch (Exception ignored) {
                                }
                                sBaitMode = "";
                                sBaitCmd = "";
                                sBaitExpect = "";
                                sUploadFiles = new ArrayList<>();
                                sCheckAccountId = null;
                                sCheckRunning = false;
                                cb.done(r);
                                return;
                            }
                            if (done || expired) {
                                JSObject r = new JSObject();
                                synchronized (GeckoActivity.class) {
                                    r.put("state", sBaitDone ? sBaitOutcome : "fail");
                                    r.put("text", sBaitDone ? sBaitText : (silent ? "why:silent fase=" + sPhase : "why:timeout fase=" + sPhase));
                                    r.put("url", sBaitUrl);
                                    r.put("deleted", sBaitDeleted);
                                    r.put("data", sBaitData);
                                    r.put("partial", sWorkPartial);
                                    r.put("timedOut", !sBaitDone);
                                    r.put("sent", sBaitSent);
                                    r.put("cards", sBaitCards);
                                    JSArray dls = new JSArray();
                                    for (String[] d : sDownloads) {
                                        JSObject dj = new JSObject();
                                        dj.put("path", d[0]);
                                        dj.put("name", d[1]);
                                        dj.put("size", Long.parseLong(d[2]));
                                        dj.put("zip", "1".equals(d[3]));
                                        dls.put(dj);
                                    }
                                    r.put("downloads", dls);
                                }
                                r.put("diag", buildDiag());
                                r.put("view", sViewKind);
                                r.put("upSec", uploadMs() / 1000);
                                detachHidden();
                                try {
                                    s.close();
                                } catch (Exception ignored) {
                                }
                                sBaitMode = "";
                                sBaitCmd = "";
                                sBaitExpect = "";
                                sUploadFiles = new ArrayList<>();
                                sCheckAccountId = null;
                                sCheckRunning = false;
                                cb.done(r);
                            } else {
                                h.postDelayed(this, 100);
                            }
                            } catch (Throwable ex) { failRun(cb, ex, "fail"); }
                        }
                    }, 1000);
                    } catch (Throwable ex) { failRun(cb, ex, "fail"); }
                }
            });
        }

        private GeckoSession session;
        private boolean canGoBack = false;

        @Override
        protected void onCreate(Bundle savedInstanceState) {
            super.onCreate(savedInstanceState);

            String accountId = getIntent().getStringExtra("accountId");
            String url = getIntent().getStringExtra("url");
            String email = getIntent().getStringExtra("email");
            if (accountId == null) accountId = "default";
            if (url == null) url = "https://claude.ai/new";
            sCurrentAccountId = accountId;
            sCurrentEmail = email == null ? "" : email;
            String command = getIntent().getStringExtra("command");
            sPendingCommand = command == null ? "" : command;
            sPendingCommandAt = System.currentTimeMillis();

            if (sRuntime == null) {
                sRuntime = GeckoRuntime.create(getApplicationContext());
            }

            GeckoSessionSettings settings = new GeckoSessionSettings.Builder()
                    .contextId(accountId)
                    .build();
            session = new GeckoSession(settings);
            session.setNavigationDelegate(new GeckoSession.NavigationDelegate() {
                @Override
                public void onCanGoBack(GeckoSession s, boolean can) {
                    canGoBack = can;
                }
            });
            session.open(sRuntime);

            GeckoView view = new GeckoView(this);
            view.setSession(session);

            FrameLayout root = new FrameLayout(this);
            root.addView(view, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            setContentView(root);
            buildFloatingMenu(root);

            loadWhenReady(url);
        }

        // Halaman dimuat setelah ekstensi terpasang supaya content script ikut aktif
        private void loadWhenReady(final String url) {
            withExtension(new Runnable() {
                @Override
                public void run() {
                    if (session != null) session.loadUri(url);
                }
            });
        }

        // ===== Tombol melayang gabungan (gaya AssistiveTouch iPhone) =====
        // Satu tombol bulat kecil. Diketuk -> muncul tombol Home dan Refresh di sebelahnya.
        // Bisa digeser ke mana saja dan menempel ke tepi kiri/kanan saat dilepas (posisi diingat).
        // Kalau lama tidak disentuh, warnanya memudar jadi abu-abu (saturasi turun) dan agak transparan.
        private static final long FAB_IDLE_MS = 3000L;    // diam selama ini -> saturasi turun
        private static final long FAB_MENU_MS = 4500L;    // menu terbuka tanpa disentuh -> menutup sendiri
        private static final float FAB_IDLE_SAT = 0.1f;   // 1 = warna penuh, 0 = abu-abu
        private static final float FAB_IDLE_ALPHA = 0.6f;

        private BubbleView fab;
        private TextView fabHome, fabRefresh;
        private View fabPaste;
        private boolean fabOpen = false;
        private float fabSat = 1f;
        private ValueAnimator satAnim;
        private final Handler fabH = new Handler(Looper.getMainLooper());
        private final Runnable fabIdle = new Runnable() {
            @Override
            public void run() {
                if (fab == null) return;
                if (fabOpen) {
                    closeFabMenu();
                    scheduleFabIdle(FAB_IDLE_MS);
                    return;
                }
                animateFabSat(FAB_IDLE_SAT);
                fab.animate().alpha(FAB_IDLE_ALPHA).setDuration(600).start();
            }
        };

        // Tombol utama: kotak membulat gelap + cincin biru langit. Warna biru hilang saat saturasi diturunkan.
        private static class BubbleView extends View {
            private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final Paint edge = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final Paint ring = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final Paint dot = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final Paint layer = new Paint();
            private final ColorMatrix cm = new ColorMatrix();
            private final RectF rect = new RectF();

            BubbleView(Context c) {
                super(c);
                float d = c.getResources().getDisplayMetrics().density;
                fill.setStyle(Paint.Style.FILL);
                fill.setColor(0xE6071524);
                edge.setStyle(Paint.Style.STROKE);
                edge.setStrokeWidth(1.2f * d);
                edge.setColor(0x887DD3FC);
                ring.setStyle(Paint.Style.STROKE);
                ring.setStrokeWidth(2f * d);
                ring.setColor(0xFF7DD3FC);
                dot.setStyle(Paint.Style.FILL);
                dot.setColor(0xFFBAE6FD);
                setLayerType(LAYER_TYPE_HARDWARE, layer);
            }

            void setSaturation(float s) {
                cm.setSaturation(s);
                layer.setColorFilter(new ColorMatrixColorFilter(cm));
                setLayerPaint(layer);
            }

            @Override
            protected void onDraw(Canvas canvas) {
                float w = getWidth(), h = getHeight();
                float inset = edge.getStrokeWidth();
                rect.set(inset, inset, w - inset, h - inset);
                float r = Math.min(w, h) * 0.32f;
                canvas.drawRoundRect(rect, r, r, fill);
                canvas.drawRoundRect(rect, r, r, edge);
                canvas.drawCircle(w / 2f, h / 2f, Math.min(w, h) * 0.26f, ring);
                canvas.drawCircle(w / 2f, h / 2f, Math.min(w, h) * 0.09f, dot);
            }
        }

        // Ikon papan klip (Paste): digambar sendiri supaya warnanya sama dengan tombol lain
        private static class PasteIconView extends View {
            private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final RectF r = new RectF();

            PasteIconView(Context c) {
                super(c);
                float d = c.getResources().getDisplayMetrics().density;
                p.setStyle(Paint.Style.STROKE);
                p.setStrokeWidth(1.8f * d);
                p.setStrokeCap(Paint.Cap.ROUND);
                p.setColor(Color.WHITE);
            }

            @Override
            protected void onDraw(Canvas canvas) {
                float w = getWidth(), h = getHeight();
                float u = Math.min(w, h);
                r.set(w / 2f - u * 0.20f, h / 2f - u * 0.22f, w / 2f + u * 0.20f, h / 2f + u * 0.26f);
                canvas.drawRoundRect(r, u * 0.06f, u * 0.06f, p);
                // penjepit di atas
                r.set(w / 2f - u * 0.10f, h / 2f - u * 0.30f, w / 2f + u * 0.10f, h / 2f - u * 0.15f);
                canvas.drawRoundRect(r, u * 0.05f, u * 0.05f, p);
                // dua garis teks
                canvas.drawLine(w / 2f - u * 0.10f, h / 2f, w / 2f + u * 0.10f, h / 2f, p);
                canvas.drawLine(w / 2f - u * 0.10f, h / 2f + u * 0.12f, w / 2f + u * 0.05f, h / 2f + u * 0.12f, p);
            }
        }

        private TextView buildFabAction(String glyph, String desc, float textSize, int sizePx) {
            float d = getResources().getDisplayMetrics().density;
            TextView b = new TextView(this);
            b.setText(glyph);
            b.setTextSize(textSize);
            b.setTextColor(Color.WHITE);
            b.setGravity(Gravity.CENTER);
            b.setElevation(10 * d);
            GradientDrawable bg = new GradientDrawable();
            bg.setShape(GradientDrawable.OVAL);
            bg.setColor(0xE6071524);
            bg.setStroke((int) (1 * d), 0x887DD3FC);
            b.setBackground(bg);
            b.setContentDescription(desc);
            b.setVisibility(View.GONE);
            b.setLayoutParams(new FrameLayout.LayoutParams(sizePx, sizePx));
            return b;
        }

        private void buildFloatingMenu(final FrameLayout root) {
            final float d = getResources().getDisplayMetrics().density;
            final int fabSize = (int) (48 * d);
            final int btnSize = (int) (44 * d);

            fabHome = buildFabAction("⌂", "Kembali ke beranda aplikasi", 22f, btnSize);
            fabHome.setOnClickListener(v -> finish());

            fabRefresh = buildFabAction("↻", "Muat ulang halaman", 20f, btnSize);
            fabRefresh.setOnClickListener(v -> {
                if (session != null) session.reload();
                scheduleFabIdle(FAB_IDLE_MS);
                // Putar sekali sebagai tanda, lalu menu menutup
                fabRefresh.animate().rotationBy(360f).setDuration(400).withEndAction(new Runnable() {
                    @Override
                    public void run() {
                        fabRefresh.setRotation(0f);
                        closeFabMenu();
                    }
                }).start();
            });

            fabPaste = new PasteIconView(this);
            fabPaste.setElevation(10 * d);
            GradientDrawable pbg = new GradientDrawable();
            pbg.setShape(GradientDrawable.OVAL);
            pbg.setColor(0xE6071524);
            pbg.setStroke((int) (1 * d), 0x887DD3FC);
            fabPaste.setBackground(pbg);
            fabPaste.setContentDescription("Tempel email akun");
            fabPaste.setVisibility(View.GONE);
            fabPaste.setLayoutParams(new FrameLayout.LayoutParams(btnSize, btnSize));
            fabPaste.setOnClickListener(v -> {
                String em = sCurrentEmail == null ? "" : sCurrentEmail;
                if (em.isEmpty()) {
                    Toast.makeText(this, "Email akun belum diisi. Isi di detail akun.", Toast.LENGTH_SHORT).show();
                } else {
                    try {
                        ClipboardManager cb = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                        if (cb != null) cb.setPrimaryClip(ClipData.newPlainText("email", em));   // cadangan kalau kolom tidak terisi otomatis
                    } catch (Exception ignored) {
                    }
                    sPasteReqAt = System.currentTimeMillis();   // content script mengisi kolom yang sedang aktif
                    Toast.makeText(this, "Email ditempel: " + em, Toast.LENGTH_SHORT).show();
                }
                scheduleFabIdle(FAB_IDLE_MS);
                fabH.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        closeFabMenu();
                    }
                }, 250);
            });

            fab = new BubbleView(this);
            fab.setElevation(12 * d);
            fab.setContentDescription("Menu melayang: beranda, muat ulang, tempel email");
            fab.setLayoutParams(new FrameLayout.LayoutParams(fabSize, fabSize));

            root.addView(fabHome);
            root.addView(fabRefresh);
            root.addView(fabPaste);
            root.addView(fab);   // paling atas

            fab.setOnTouchListener(new View.OnTouchListener() {
                private float downX, downY, startX, startY;
                private boolean moved;

                @Override
                public boolean onTouch(View v, MotionEvent e) {
                    View parent = (View) v.getParent();
                    switch (e.getActionMasked()) {
                        case MotionEvent.ACTION_DOWN:
                            wakeFab();
                            v.animate().cancel();
                            downX = e.getRawX();
                            downY = e.getRawY();
                            startX = v.getX();
                            startY = v.getY();
                            moved = false;
                            return true;
                        case MotionEvent.ACTION_MOVE: {
                            float dx = e.getRawX() - downX;
                            float dy = e.getRawY() - downY;
                            if (!moved && Math.abs(dx) + Math.abs(dy) > 10 * d) {
                                moved = true;
                                if (fabOpen) closeFabMenu();
                            }
                            if (moved && parent != null) {
                                float nx = Math.max(0, Math.min(parent.getWidth() - v.getWidth(), startX + dx));
                                float ny = Math.max(0, Math.min(parent.getHeight() - v.getHeight(), startY + dy));
                                v.setX(nx);
                                v.setY(ny);
                            }
                            return true;
                        }
                        case MotionEvent.ACTION_UP:
                            if (moved) snapFab();
                            else toggleFabMenu();
                            scheduleFabIdle(fabOpen ? FAB_MENU_MS : FAB_IDLE_MS);
                            return true;
                        case MotionEvent.ACTION_CANCEL:
                            if (moved) snapFab();
                            scheduleFabIdle(FAB_IDLE_MS);
                            return true;
                        default:
                            return false;
                    }
                }
            });

            // Posisi awal: dari yang tersimpan (tepi kiri/kanan + tinggi). Menunggu layout pertama selesai,
            // karena sebelum itu lebar/tinggi layar masih 0.
            root.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
                @Override
                public void onLayoutChange(View v, int l, int t, int r, int b, int oldL, int oldT, int oldR, int oldB) {
                    if (r - l > 0 && b - t > 0 && fab != null && fab.getWidth() > 0) {
                        root.removeOnLayoutChangeListener(this);
                        placeFab();
                        scheduleFabIdle(FAB_IDLE_MS);
                    }
                }
            });
        }

        private void placeFab() {
            if (fab == null) return;
            View parent = (View) fab.getParent();
            if (parent == null || parent.getWidth() == 0) return;
            float d = getResources().getDisplayMetrics().density;
            SharedPreferences sp = getSharedPreferences("floating_menu", Context.MODE_PRIVATE);
            boolean right = sp.getBoolean("right", false);
            float yf = sp.getFloat("y", 0.5f);
            float margin = 4 * d;
            float x = right ? parent.getWidth() - fab.getWidth() - margin : margin;
            float y = Math.max(0, Math.min(parent.getHeight() - fab.getHeight(), yf * parent.getHeight() - fab.getHeight() / 2f));
            fab.setX(x);
            fab.setY(y);
        }

        // Setelah digeser: menempel ke tepi terdekat (kiri atau kanan) dan menyimpan posisinya
        private void snapFab() {
            if (fab == null) return;
            View parent = (View) fab.getParent();
            if (parent == null) return;
            float d = getResources().getDisplayMetrics().density;
            float margin = 4 * d;
            boolean right = fab.getX() + fab.getWidth() / 2f > parent.getWidth() / 2f;
            float tx = right ? parent.getWidth() - fab.getWidth() - margin : margin;
            fab.animate().x(tx).setDuration(220).setInterpolator(new DecelerateInterpolator()).start();
            float yf = parent.getHeight() > 0 ? (fab.getY() + fab.getHeight() / 2f) / parent.getHeight() : 0.5f;
            getSharedPreferences("floating_menu", Context.MODE_PRIVATE).edit()
                    .putBoolean("right", right).putFloat("y", yf).apply();
        }

        private void scheduleFabIdle(long ms) {
            fabH.removeCallbacks(fabIdle);
            fabH.postDelayed(fabIdle, ms);
        }

        // Disentuh: warna kembali penuh dan tidak transparan
        private void wakeFab() {
            fabH.removeCallbacks(fabIdle);
            animateFabSat(1f);
            if (fab != null) fab.animate().alpha(1f).setDuration(150).start();
        }

        private void animateFabSat(float to) {
            if (fab == null) return;
            if (satAnim != null) satAnim.cancel();
            if (Math.abs(fabSat - to) < 0.001f) return;
            satAnim = ValueAnimator.ofFloat(fabSat, to);
            satAnim.setDuration(to > fabSat ? 150 : 900);
            satAnim.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
                @Override
                public void onAnimationUpdate(ValueAnimator a) {
                    fabSat = (Float) a.getAnimatedValue();
                    if (fab != null) fab.setSaturation(fabSat);
                }
            });
            satAnim.start();
        }

        private void toggleFabMenu() {
            if (fabOpen) closeFabMenu();
            else openFabMenu();
        }

        // Tiga tombol keluar melingkari tombol utama, berurutan:
        //   1. Home    -> ke atas
        //   2. Refresh -> ke samping (ke kanan kalau tombol utama di kiri, ke kiri kalau di kanan)
        //   3. Paste   -> ke bawah
        private void openFabMenu() {
            if (fabOpen || fab == null) return;
            View parent = (View) fab.getParent();
            if (parent == null) return;
            float d = getResources().getDisplayMetrics().density;
            float gap = 10 * d;
            float bs = fabHome.getLayoutParams().width;
            float dist = fab.getWidth() / 2f + gap + bs / 2f;   // jarak pusat tombol utama ke pusat tombol kecil
            boolean toRight = fab.getX() + fab.getWidth() / 2f < parent.getWidth() / 2f;
            float cx = fab.getX() + fab.getWidth() / 2f - bs / 2f;   // posisi kiri-atas tombol kecil saat di pusat
            float cy = fab.getY() + fab.getHeight() / 2f - bs / 2f;
            float maxX = parent.getWidth() - bs;
            float maxY = parent.getHeight() - bs;
            float upY = Math.max(0, Math.min(maxY, cy - dist));
            float downY = Math.max(0, Math.min(maxY, cy + dist));
            float sideX = Math.max(0, Math.min(maxX, toRight ? cx + dist : cx - dist));
            fabOpen = true;
            showFabAction(fabHome, cx, cy, cx, upY, 0);
            showFabAction(fabRefresh, cx, cy, sideX, cy, 70);
            showFabAction(fabPaste, cx, cy, cx, downY, 140);
        }

        private void showFabAction(View b, float fromX, float fromY, float toX, float toY, long delay) {
            b.animate().cancel();
            b.setX(fromX);
            b.setY(fromY);
            b.setAlpha(0f);
            b.setScaleX(0.4f);
            b.setScaleY(0.4f);
            b.setVisibility(View.VISIBLE);
            b.animate().x(toX).y(toY).alpha(1f).scaleX(1f).scaleY(1f).setStartDelay(delay).setDuration(220)
                    .setInterpolator(new DecelerateInterpolator()).start();
        }

        private void closeFabMenu() {
            if (!fabOpen || fab == null) return;
            fabOpen = false;
            float bs = fabHome.getLayoutParams().width;
            float cx = fab.getX() + fab.getWidth() / 2f - bs / 2f;
            float cy = fab.getY() + fab.getHeight() / 2f - bs / 2f;
            hideFabAction(fabPaste, cx, cy, 0);
            hideFabAction(fabRefresh, cx, cy, 30);
            hideFabAction(fabHome, cx, cy, 60);
        }

        private void hideFabAction(final View b, float toX, float toY, long delay) {
            b.animate().cancel();
            b.animate().x(toX).y(toY).alpha(0f).scaleX(0.4f).scaleY(0.4f).setStartDelay(delay).setDuration(160)
                    .withEndAction(new Runnable() {
                        @Override
                        public void run() {
                            if (!fabOpen) b.setVisibility(View.GONE);
                        }
                    }).start();
        }

        @Override
        public void onBackPressed() {
            if (fabOpen) {
                closeFabMenu();
            } else if (canGoBack && session != null) {
                session.goBack();
            } else {
                finish();
            }
        }

        @Override
        protected void onDestroy() {
            fabH.removeCallbacksAndMessages(null);
            if (satAnim != null) satAnim.cancel();
            if (session != null) {
                session.close();
                session = null;
            }
            super.onDestroy();
        }
    }
}
