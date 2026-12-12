package com.claudex.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.BackgroundColorSpan;
import android.text.style.ForegroundColorSpan;
import android.text.style.StyleSpan;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

// Mode Jawab: tombol ▶ dan 💬 kecil di atas aplikasi lain. Jendela overlay biasa (izin "Tampil di atas aplikasi lain"),
// TANPA layanan Aksesibilitas. Teks layar dibaca dengan memotret layar (AnswerCapture) lalu OCR.
// ▶: ketuk = foto layar, OCR, kirim ke Claude sebagai file .md. Tahan 1 detik = keluar. 💬: buka / tutup layar chat.
// (Nama file dipertahankan dari versi lama supaya cukup menimpa file.)
public class AnswerA11y {
    interface Host {
        void onTap();    // ▶ diketuk
        void onHold();   // ▶ ditahan 1 detik
        void onChat();   // 💬 diketuk: buka / tutup layar chat
        void onAlpha(float a);   // garis keburaman digeser (0.1 .. 1), nilai perlu disimpan
    }

    private static final Handler H = new Handler(Looper.getMainLooper());
    private static final String PREFS = "answer_mode";

    // Warna desain: biru muda (garis, bingkai, segitiga), teal gelap (isi kartu, tombol)
    private static final int C_LINE = 0xFF5BC0DE;
    private static final int C_RING = 0xFF2C7A8C;
    private static final int C_CARD = 0xFF365F6A;
    private static final int C_BTN = 0xFF236879;

    private static Host sHost;
    private static Context sCtx;
    private static float sAlpha = 0.7f;
    private static WindowManager sWm;
    private static LinearLayout sRow;                 // satu jendela: ▶ + garis keburaman + 💬
    private static WindowManager.LayoutParams sBtnLp; // posisi baris (nama lama dipertahankan)
    private static TextView sBtn, sChatBtn;
    private static AlphaSlider sSlider;
    private static boolean sBusy = false;
    private static float sDensity = 3f;
    private static int sMinY = 0;

    // Kartu: kotak berbingkai. Judul = "Memuat…" lalu jawaban utama. Segitiga ▼ membuka penjelasan.
    private static LinearLayout sCard;
    private static WindowManager.LayoutParams sCardLp;
    private static TextView sCardAnswers, sCardArrow, sCardInfo;
    private static ScrollView sCardScroll;
    private static boolean sCardOpen = false;
    private static boolean sCardLoading = false;
    private static boolean sCardInfoReady = false;
    private static String sCardInfoText = "";

    // ---------- Garis keburaman ----------
    private static class AlphaSlider extends View {
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        private float value;   // 0.1 .. 1

        AlphaSlider(Context c) {
            super(c);
            value = sAlpha;
        }

        void setValue(float v) {
            value = clampAlpha(v);
            invalidate();
        }

        @Override
        protected void onDraw(Canvas cv) {
            float h = getHeight(), w = getWidth();
            float r = dp(11), track = dp(5);
            float x0 = r, x1 = w - r;
            float cx = x0 + (x1 - x0) * ((value - 0.1f) / 0.9f);
            p.setStyle(Paint.Style.FILL);
            p.setColor(C_LINE);
            cv.drawRoundRect(x0 - r, h / 2 - track / 2, x1 + r, h / 2 + track / 2, track / 2, track / 2, p);
            p.setColor(C_RING);
            cv.drawCircle(cx, h / 2, r, p);
            p.setColor(C_LINE);
            cv.drawCircle(cx, h / 2, r - dp(3.5f), p);
        }

        @Override
        public boolean onTouchEvent(MotionEvent e) {
            int a = e.getActionMasked();
            if (a == MotionEvent.ACTION_DOWN && getParent() != null) getParent().requestDisallowInterceptTouchEvent(true);
            if (a == MotionEvent.ACTION_DOWN || a == MotionEvent.ACTION_MOVE || a == MotionEvent.ACTION_UP) {
                float r = dp(11);
                float f = (e.getX() - r) / Math.max(1f, getWidth() - 2 * r);
                float v = clampAlpha(0.1f + 0.9f * Math.max(0f, Math.min(1f, f)));
                value = v;
                invalidate();
                applyAlpha(v);
                Host h = sHost;
                if (h != null) h.onAlpha(v);
            }
            return true;
        }
    }

    // Keburaman berlaku ke ▶, 💬, dan kartu. Garis sendiri tetap jelas supaya selalu bisa dicari.
    private static void applyAlpha(float v) {
        sAlpha = clampAlpha(v);
        if (sBtn != null) sBtn.setAlpha(sAlpha);
        if (sChatBtn != null) sChatBtn.setAlpha(sAlpha);
        if (sCard != null) sCard.setAlpha(sAlpha);
    }

    // ---------- Tombol ----------
    static void showUi(final Context ctx, final Host host, final float alpha) {
        H.post(new Runnable() {
            @Override
            public void run() {
                try {
                    removeUiNow();
                    sCtx = ctx;
                    sHost = host;
                    sAlpha = clampAlpha(alpha);
                    sBusy = false;
                    buildButton(ctx);
                } catch (Throwable ex) {
                    removeUiNow();
                    toastNow("Tombol Mode Jawab gagal dipasang: " + ex);
                }
            }
        });
    }

    static void hideUi() {
        H.post(new Runnable() {
            @Override
            public void run() {
                sHost = null;
                removeUiNow();
            }
        });
    }

    static void setAlpha(final float a) {
        H.post(new Runnable() {
            @Override
            public void run() {
                applyAlpha(a);
                if (sSlider != null) sSlider.setValue(sAlpha);
            }
        });
    }

    // Sembunyikan baris dan kartu saat layar difoto supaya tidak ikut terbaca OCR (thread utama)
    static void hideForCapture(boolean hide) {
        int v = hide ? View.INVISIBLE : View.VISIBLE;
        if (sRow != null) sRow.setVisibility(v);
        if (sCard != null) sCard.setVisibility(v);
    }

    // ---------- Kartu ----------
    // Tahap 1: "Memuat…" langsung setelah layar difoto.
    static void showLoading() {
        H.post(new Runnable() {
            @Override
            public void run() {
                try {
                    if (sWm == null || sRow == null || sCtx == null) return;
                    if (sCard == null) buildCard();
                    sCardLoading = true;
                    sCardOpen = false;
                    sCardInfoReady = false;
                    sCardInfoText = "";
                    sCardAnswers.setText("Memuat…");
                    sCardInfo.setText("");
                    refreshCard();
                    attachCard();
                } catch (Throwable ex) {
                    toastNow("Kartu jawaban gagal tampil: " + ex);
                }
            }
        });
    }

    // Tahap 2: lines = jawaban utama (satu baris per jawaban). Tahap 3: info = penjelasan, infoReady = sudah lengkap.
    // Status buka/tutup dipertahankan di antara tahap 2 dan 3.
    static void showResult(final String[] lines, final String info, final boolean infoReady) {
        H.post(new Runnable() {
            @Override
            public void run() {
                try {
                    if (sWm == null || sRow == null || sCtx == null) return;
                    if (sCard == null) buildCard();
                    sCardLoading = false;
                    sCardInfoText = info == null ? "" : info;
                    sCardInfoReady = infoReady && !sCardInfoText.isEmpty();
                    StringBuilder sb = new StringBuilder();
                    for (int i = 0; i < lines.length; i++) {
                        if (i > 0) sb.append('\n');
                        sb.append(lines[i] == null ? "" : lines[i]);
                    }
                    sCardAnswers.setText(sb.toString());
                    sCardInfo.setText(sCardInfoReady ? styled(sCardInfoText) : "Penjelasan menyusul…");
                    refreshCard();
                    attachCard();
                } catch (Throwable ex) {
                    toastNow("Kartu jawaban gagal tampil: " + ex);
                }
            }
        });
    }

    static void hideResult() {
        H.post(new Runnable() {
            @Override
            public void run() { removeCardNow(); }
        });
    }

    private static void attachCard() {
        if (!sCard.isAttachedToWindow()) sWm.addView(sCard, sCardLp);
        sCard.setVisibility(View.VISIBLE);
        placeCard();
    }

    private static void spec(TextView t, float sp, boolean bold) {
        t.setTextColor(Color.WHITE);
        t.setTextSize(sp);
        t.setTypeface(bold ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        if (Build.VERSION.SDK_INT >= 21) t.setLetterSpacing(0.08f);
    }

    private static void buildCard() {
        final Context ctx = sCtx;
        DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
        int cardW = Math.max(dp(220), Math.min((int) (dm.widthPixels * 0.62f), dp(380)));

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(10), dp(8), dp(10), dp(8));
        GradientDrawable bg = new GradientDrawable();   // kotak tajam, isi teal, bingkai biru muda
        bg.setShape(GradientDrawable.RECTANGLE);
        bg.setColor(C_CARD);
        bg.setStroke(Math.max(2, dp(2)), C_LINE);
        card.setBackground(bg);
        card.setAlpha(sAlpha);

        LinearLayout head = new LinearLayout(ctx);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        head.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (sCardLoading) return;
                sCardOpen = !sCardOpen;
                refreshCard();
                placeCard();
            }
        });
        sCardAnswers = new TextView(ctx);
        spec(sCardAnswers, 15f, true);
        head.addView(sCardAnswers, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        sCardArrow = new TextView(ctx);
        sCardArrow.setTextColor(C_LINE);
        sCardArrow.setTextSize(18f);
        sCardArrow.setGravity(Gravity.CENTER);
        sCardArrow.setPadding(dp(10), dp(4), dp(2), dp(4));
        head.addView(sCardArrow, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        card.addView(head, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        sCardInfo = new TextView(ctx);
        spec(sCardInfo, 13.5f, false);
        sCardInfo.setLineSpacing(dp(2), 1f);
        sCardInfo.setPadding(dp(2), dp(10), dp(2), dp(2));
        sCardScroll = new ScrollView(ctx);
        sCardScroll.addView(sCardInfo, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        sCardScroll.setVisibility(View.GONE);
        card.addView(sCardScroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(120)));

        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                cardW, ViewGroup.LayoutParams.WRAP_CONTENT, overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.LEFT;
        sCardLp = lp;
        sCard = card;
    }

    private static void refreshCard() {
        if (sCard == null) return;
        sCardArrow.setText(sCardOpen ? "▲" : "▼");
        sCardScroll.setVisibility(!sCardLoading && sCardOpen ? View.VISIBLE : View.GONE);
        if (!sCardLoading && sCardOpen) {
            // Tinggi area penjelasan = tinggi isinya, paling banyak 45% layar (lebih dari itu bisa digulir)
            DisplayMetrics dm = sCard.getResources().getDisplayMetrics();
            int w = sCardLp.width - dp(20) - dp(4);
            sCardInfo.measure(View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            int h = Math.min(sCardInfo.getMeasuredHeight() + dp(4), (int) (dm.heightPixels * 0.45f));
            ViewGroup.LayoutParams sl = sCardScroll.getLayoutParams();
            sl.height = Math.max(dp(48), h);
            sCardScroll.setLayoutParams(sl);
            sCardScroll.scrollTo(0, 0);
        }
    }

    // Kartu di bawah baris tombol; kalau tidak muat di bawah, pindah ke atasnya
    private static void placeCard() {
        if (sCard == null || sCardLp == null || sBtnLp == null || sRow == null || sWm == null || !sCard.isAttachedToWindow()) return;
        DisplayMetrics dm = sCard.getResources().getDisplayMetrics();
        sCard.measure(View.MeasureSpec.makeMeasureSpec(sCardLp.width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
        int h = sCard.getMeasuredHeight();
        int rowH = dp(44);
        int gap = dp(6);
        int x = clampI(sBtnLp.x, dp(8), Math.max(dp(8), dm.widthPixels - sCardLp.width - dp(8)));
        int y = sBtnLp.y + rowH + gap;
        if (y + h > dm.heightPixels - dp(8)) {
            int above = sBtnLp.y - gap - h;
            y = above >= sMinY ? above : Math.max(sMinY, dm.heightPixels - dp(8) - h);
        }
        sCardLp.x = x;
        sCardLp.y = y;
        try { sWm.updateViewLayout(sCard, sCardLp); } catch (Throwable ignored) { }
    }

    // **tebal** jadi huruf tebal, penanda dibuang
    private static CharSequence styled(String s) {
        SpannableStringBuilder sb = new SpannableStringBuilder();
        boolean bold = false;
        int start = 0;
        int i = 0;
        while (i < s.length()) {
            if (s.startsWith("**", i)) {
                if (bold) sb.setSpan(new StyleSpan(Typeface.BOLD), start, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                else start = sb.length();
                bold = !bold;
                i += 2;
                continue;
            }
            sb.append(s.charAt(i));
            i++;
        }
        return sb;
    }

    private static void removeCardNow() {
        try { if (sWm != null && sCard != null && sCard.isAttachedToWindow()) sWm.removeViewImmediate(sCard); } catch (Throwable ignored) { }
        sCard = null;
        sCardLp = null;
        sCardAnswers = null;
        sCardArrow = null;
        sCardInfo = null;
        sCardScroll = null;
        sCardOpen = false;
        sCardLoading = false;
        sCardInfoReady = false;
        sCardInfoText = "";
    }

    private static float clampAlpha(float a) {
        return Math.max(0.1f, Math.min(1f, a));
    }

    private static int dp(float v) {
        return (int) (v * sDensity + 0.5f);
    }

    private static int clampI(int v, int lo, int hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    private static int overlayType() {
        return Build.VERSION.SDK_INT >= 26 ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY : WindowManager.LayoutParams.TYPE_PHONE;
    }

    private static GradientDrawable circle(int fill) {
        GradientDrawable g = new GradientDrawable();
        g.setShape(GradientDrawable.OVAL);
        g.setColor(fill);
        return g;
    }

    // Baris: ▶ (geser / ketuk / tahan 1 detik), garis keburaman, 💬
    private static void buildButton(final Context ctx) {
        DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
        sDensity = dm.density;
        final SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sWm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
        if (sWm == null) throw new IllegalStateException("WindowManager tidak ada");

        final int size = dp(44);
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);

        TextView b = new TextView(ctx);
        b.setText("▶︎");
        b.setTextColor(0xFFD7E3E8);
        b.setTextSize(18f);
        b.setGravity(Gravity.CENTER);
        b.setBackground(circle(C_BTN));
        b.setAlpha(sAlpha);
        row.addView(b, new LinearLayout.LayoutParams(size, size));

        AlphaSlider sl = new AlphaSlider(ctx);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(dp(150), size);
        slp.leftMargin = dp(6);
        row.addView(sl, slp);

        TextView c = new TextView(ctx);
        c.setText("💬");
        c.setTextSize(16f);
        c.setGravity(Gravity.CENTER);
        c.setBackground(circle(0xFF475569));
        c.setAlpha(sAlpha);
        c.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Host h = sHost;
                if (h != null) h.onChat();
            }
        });
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(dp(36), dp(36));
        clp.leftMargin = dp(6);
        row.addView(c, clp);

        int sbId = ctx.getResources().getIdentifier("status_bar_height", "dimen", "android");
        int sb = sbId > 0 ? ctx.getResources().getDimensionPixelSize(sbId) : dp(24);
        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, size, overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.LEFT;
        sMinY = sb + dp(8);
        final int rowW = size + dp(6) + dp(150) + dp(6) + dp(36);
        lp.x = clampI(sp.getInt("bx2", 0), 0, Math.max(0, dm.widthPixels - rowW));
        lp.y = clampI(sp.getInt("by2", dm.heightPixels / 3), sMinY, Math.max(sMinY, dm.heightPixels - size));
        sBtnLp = lp;
        sRow = row;
        sBtn = b;
        sChatBtn = c;
        sSlider = sl;

        final int slop = ViewConfiguration.get(ctx).getScaledTouchSlop();
        b.setOnTouchListener(new View.OnTouchListener() {
            private float downX, downY;
            private int startX, startY;
            private boolean moved, held;
            private final Runnable hold = new Runnable() {
                @Override
                public void run() {
                    held = true;
                    try { sBtn.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS); } catch (Throwable ignored) { }
                    Host h = sHost;
                    if (h != null) h.onHold();
                }
            };

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                if (sBtnLp == null || sWm == null || sRow == null) return false;
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = e.getRawX();
                        downY = e.getRawY();
                        startX = sBtnLp.x;
                        startY = sBtnLp.y;
                        moved = false;
                        held = false;
                        H.postDelayed(hold, 1000L);   // tahan 1 detik = keluar
                        return true;
                    case MotionEvent.ACTION_MOVE: {
                        float dx = e.getRawX() - downX, dy = e.getRawY() - downY;
                        if (!moved && Math.abs(dx) < slop * 2 && Math.abs(dy) < slop * 2) return true;
                        moved = true;
                        H.removeCallbacks(hold);
                        DisplayMetrics m = v.getResources().getDisplayMetrics();
                        sBtnLp.x = clampI(startX + (int) dx, 0, Math.max(0, m.widthPixels - rowW));
                        sBtnLp.y = clampI(startY + (int) dy, sMinY, Math.max(sMinY, m.heightPixels - size));
                        try { sWm.updateViewLayout(sRow, sBtnLp); } catch (Throwable ignored) { }
                        placeCard();
                        return true;
                    }
                    case MotionEvent.ACTION_UP:
                        H.removeCallbacks(hold);
                        if (held) return true;
                        if (moved) {
                            sp.edit().putInt("bx2", sBtnLp.x).putInt("by2", sBtnLp.y).apply();
                        } else {
                            Host h = sHost;
                            if (h != null) h.onTap();
                        }
                        return true;
                    case MotionEvent.ACTION_CANCEL:
                        H.removeCallbacks(hold);
                        return true;
                    default:
                        return true;
                }
            }
        });
        sWm.addView(row, lp);
    }

    // 💬 menyala (biru) saat layar chat terbuka
    static void setChatOn(final boolean on) {
        H.post(new Runnable() {
            @Override
            public void run() {
                if (sChatBtn != null) sChatBtn.setBackground(circle(on ? C_BTN : 0xFF475569));
            }
        });
    }

    // ▶ (siap) atau … (AI sedang bekerja)
    static void setBusy(final boolean busy) {
        H.post(new Runnable() {
            @Override
            public void run() {
                sBusy = busy;
                if (sBtn != null) {
                    sBtn.setText(busy ? "…" : "▶︎");
                    sBtn.setBackground(circle(busy ? 0xFF475569 : C_BTN));
                }
            }
        });
    }

    // Tombol berubah merah "!" sebentar: ada yang gagal
    static void flashError() {
        H.post(new Runnable() {
            @Override
            public void run() {
                if (sBtn == null) return;
                sBtn.setText("!");
                sBtn.setBackground(circle(0xFFB91C1C));
                H.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (sBtn != null && !sBusy) {
                            sBtn.setText("▶︎");
                            sBtn.setBackground(circle(C_BTN));
                        }
                    }
                }, 1500L);
            }
        });
    }

    static void toast(final String t) {
        H.post(new Runnable() {
            @Override
            public void run() {
                toastNow(t);
            }
        });
    }

    private static void toastNow(String t) {
        try {
            if (sCtx != null) Toast.makeText(sCtx, t, Toast.LENGTH_SHORT).show();
        } catch (Throwable ignored) { }
    }

    private static void removeUiNow() {
        try { if (sWm != null && sRow != null) sWm.removeViewImmediate(sRow); } catch (Throwable ignored) { }
        removeCardNow();
        sRow = null;
        sSlider = null;
        sChatBtn = null;
        sBtn = null;
        sBtnLp = null;
        sBusy = false;
    }
}
