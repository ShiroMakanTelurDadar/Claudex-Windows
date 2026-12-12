package com.claudex.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.DisplayMetrics;
import android.view.WindowManager;

import com.google.android.gms.tasks.OnFailureListener;
import com.google.android.gms.tasks.OnSuccessListener;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.nio.ByteBuffer;

// Mode Jawab tanpa layanan Aksesibilitas: layar dipotret lewat MediaProjection (izin rekam layar, muncul dialog sistem tiap Mode Jawab dimulai),
// lalu teksnya dibaca OCR di HP (ML Kit, tanpa internet). Layanan latar depan ini menahan proyeksi layar tetap hidup selama Mode Jawab aktif.
public class AnswerCapture extends Service {
    interface TextCb {
        void done(String text, String err);   // dipanggil di thread utama
    }

    private static final Object LOCK = new Object();
    private static Image sLast;                      // frame terbaru (satu saja yang ditahan)
    private static volatile long sSeq = 0;           // naik tiap frame baru
    private static volatile boolean sReady = false;
    private static volatile int sW = 0, sH = 0;
    private static TextRecognizer sRec;

    private MediaProjection mp;
    private VirtualDisplay vd;
    private ImageReader ir;
    private HandlerThread ht;
    private Handler hh;

    static boolean ready() { return sReady; }

    static long seq() { return sSeq; }

    static void start(Context ctx, int resultCode, Intent data) {
        Intent i = new Intent(ctx, AnswerCapture.class);
        i.putExtra("rc", resultCode);
        i.putExtra("data", data);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    static void stop(Context ctx) {
        try { ctx.stopService(new Intent(ctx, AnswerCapture.class)); } catch (Throwable ignored) { }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @SuppressWarnings("deprecation")
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            final String ch = "answercapture";
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.createNotificationChannel(new NotificationChannel(ch, "Mode Jawab", NotificationManager.IMPORTANCE_LOW));
            }
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, ch) : new Notification.Builder(this);
            b.setContentTitle("Claudex Mode Jawab")
                    .setContentText("Aktif. Ketuk ▶ di layar untuk mengirim teks layar ke Claude.")
                    .setSmallIcon(android.R.drawable.ic_menu_camera)
                    .setOngoing(true);
            Notification n = b.build();
            if (Build.VERSION.SDK_INT >= 29) startForeground(7103, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            else startForeground(7103, n);

            if (intent == null) { stopSelf(); return START_NOT_STICKY; }
            int rc = intent.getIntExtra("rc", 0);
            Intent data = (Intent) intent.getParcelableExtra("data");
            if (data == null) { stopSelf(); return START_NOT_STICKY; }

            teardown();
            MediaProjectionManager mpm = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            ht = new HandlerThread("answer-capture");
            ht.start();
            hh = new Handler(ht.getLooper());
            mp = mpm.getMediaProjection(rc, data);
            mp.registerCallback(new MediaProjection.Callback() {
                @Override
                public void onStop() {
                    sReady = false;
                    MainActivity.AnswerOverlay.stop("capture");
                }
            }, hh);

            DisplayMetrics dm = new DisplayMetrics();
            WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
            wm.getDefaultDisplay().getRealMetrics(dm);
            sW = dm.widthPixels;
            sH = dm.heightPixels;
            ir = ImageReader.newInstance(sW, sH, PixelFormat.RGBA_8888, 3);
            ir.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
                @Override
                public void onImageAvailable(ImageReader r) {
                    Image img = null;
                    try { img = r.acquireLatestImage(); } catch (Throwable ignored) { }
                    if (img == null) return;
                    synchronized (LOCK) {
                        if (sLast != null) { try { sLast.close(); } catch (Throwable ignored) { } }
                        sLast = img;
                        sSeq++;
                    }
                }
            }, hh);
            vd = mp.createVirtualDisplay("claudex-answer", sW, sH, dm.densityDpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, ir.getSurface(), null, hh);
            sReady = true;
            // Pemanasan OCR (model dimuat sekali di awal, supaya ketukan pertama cepat)
            ocr(Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888), new TextCb() {
                @Override
                public void done(String text, String err) { }
            });
        } catch (Throwable ex) {
            sReady = false;
            teardown();
            MainActivity.AnswerOverlay.stop("capture");
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private void teardown() {
        sReady = false;
        try { if (vd != null) vd.release(); } catch (Throwable ignored) { }
        try { if (ir != null) ir.close(); } catch (Throwable ignored) { }
        try { if (mp != null) mp.stop(); } catch (Throwable ignored) { }
        synchronized (LOCK) {
            if (sLast != null) { try { sLast.close(); } catch (Throwable ignored) { } }
            sLast = null;
        }
        try { if (ht != null) ht.quitSafely(); } catch (Throwable ignored) { }
        vd = null; ir = null; mp = null; ht = null; hh = null;
    }

    @Override
    public void onDestroy() {
        teardown();
        super.onDestroy();
    }

    // Salinan frame terbaru sebagai Bitmap (null kalau belum ada frame)
    static Bitmap grab() {
        synchronized (LOCK) {
            if (sLast == null) return null;
            try {
                Image.Plane p = sLast.getPlanes()[0];
                ByteBuffer buf = p.getBuffer();
                int ps = p.getPixelStride(), rs = p.getRowStride();
                int w = sLast.getWidth(), h = sLast.getHeight();
                Bitmap wide = Bitmap.createBitmap(rs / ps, h, Bitmap.Config.ARGB_8888);
                buf.rewind();
                wide.copyPixelsFromBuffer(buf);
                if (wide.getWidth() == w) return wide;
                Bitmap out = Bitmap.createBitmap(wide, 0, 0, w, h);
                wide.recycle();
                return out;
            } catch (Throwable e) {
                return null;
            }
        }
    }

    // OCR di HP (ML Kit, aksara Latin: Indonesia dan Inggris). Hasil: teks per blok, dipisah baris kosong.
    static void ocr(final Bitmap bm, final TextCb cb) {
        try {
            if (sRec == null) sRec = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
            sRec.process(InputImage.fromBitmap(bm, 0))
                    .addOnSuccessListener(new OnSuccessListener<Text>() {
                        @Override
                        public void onSuccess(Text t) {
                            StringBuilder sb = new StringBuilder();
                            for (Text.TextBlock blk : t.getTextBlocks()) {
                                String s = blk.getText();
                                if (s == null || s.trim().isEmpty()) continue;
                                sb.append(s.trim()).append("\n\n");
                            }
                            cb.done(sb.toString().trim(), "");
                        }
                    })
                    .addOnFailureListener(new OnFailureListener() {
                        @Override
                        public void onFailure(Exception e) {
                            cb.done("", String.valueOf(e));
                        }
                    });
        } catch (Throwable e) {
            cb.done("", String.valueOf(e));
        }
    }
}
