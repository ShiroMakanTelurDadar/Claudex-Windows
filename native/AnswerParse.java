package com.claudex.app;

import java.util.ArrayList;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

// Membaca balasan skill scx-jawab. Format (satu baris per kode, urutan tetap):
//   [[SCX|no|kunci|isi]]   jawaban utama (satu atau lebih)
//   [[SCX-INFO]]           penjelasan mulai di bawah baris ini
//   [[SCX-END]]            penutup
// Kelas ini murni Java (tanpa kelas Android) supaya bisa diuji dengan javac saja.
final class AnswerParse {
    static final class Item {
        final String no, key, text;
        Item(String no, String key, String text) { this.no = no; this.key = key; this.text = text; }
        // Teks highlight satu baris, mis. "B. 12 km/jam" atau "isi jawaban" untuk soal isian
        String line() {
            boolean noKey = key.isEmpty() || key.equals("-");
            return noKey ? text : (text.isEmpty() ? key : key + ". " + text);
        }
    }

    static final class Result {
        final ArrayList<Item> items = new ArrayList<>();
        String info = "";          // penjelasan (markdown ringan, sudah dibersihkan dari penanda)
        boolean infoDone = false;  // penutup [[SCX-END]] sudah terbaca
        boolean hasInfo = false;   // ada isi penjelasan
    }

    // Tiga kolom tidak boleh memuat | ] atau baris baru, sesuai aturan skill
    private static final Pattern CODE = Pattern.compile("\\[\\[SCX\\|([^|\\]\\n]{0,12})\\|([^|\\]\\n]{0,24})\\|([^\\]\\n]{0,300})\\]\\]");
    private static final String INFO = "[[SCX-INFO]]";
    private static final String END = "[[SCX-END]]";
    private static final Pattern ANY_TOKEN = Pattern.compile("\\[\\[SCX[^\\]\\n]*\\]\\]");

    // Ada minimal satu kode jawaban yang lengkap? (dipakai untuk menampilkan highlight lebih awal selagi penjelasan masih ditulis)
    static boolean hasCode(String reply) {
        return reply != null && CODE.matcher(reply).find();
    }

    static Result parse(String reply) {
        Result r = new Result();
        if (reply == null) return r;
        String s = reply.replace("\r", "").replace('​', ' ');
        Matcher m = CODE.matcher(s);
        int lastEnd = -1;
        while (m.find()) {
            String no = clean(m.group(1), 12);
            String key = clean(m.group(2), 24);
            String text = clean(m.group(3), 160);
            boolean dup = false;
            for (Item it : r.items) if (it.no.equals(no) && it.key.equals(key) && it.text.equals(text)) { dup = true; break; }
            if (!dup) r.items.add(new Item(no, key, text));
            lastEnd = m.end();
        }
        if (r.items.isEmpty()) return r;

        String rest;
        int at = s.indexOf(INFO, Math.max(0, lastEnd));
        if (at >= 0) {
            rest = s.substring(at + INFO.length());
        } else {
            // Penanda INFO hilang: ambil sisa setelah kode terakhir, tanpa baris highlight
            rest = lastEnd >= 0 ? s.substring(lastEnd) : "";
            StringBuilder sb = new StringBuilder();
            for (String ln : rest.split("\n", -1)) {
                if (ln.contains("JAWABAN UTAMA") || ln.trim().startsWith(">")) continue;
                sb.append(ln).append('\n');
            }
            rest = sb.toString();
        }
        int e = rest.indexOf(END);
        if (e >= 0) { r.infoDone = true; rest = rest.substring(0, e); }
        r.info = plain(rest);
        r.hasInfo = !r.info.isEmpty();
        return r;
    }

    private static String clean(String v, int max) {
        String t = v == null ? "" : v.replaceAll("[\\s\\u00a0]+", " ").trim();
        t = t.replace("**", "").replace("`", "");
        return t.length() > max ? t.substring(0, max).trim() : t;
    }

    // Markdown ringan jadi teks tampilan. Penanda tebal ** dipertahankan: kartu aplikasi mengubahnya jadi huruf tebal.
    static String plain(String md) {
        if (md == null) return "";
        String s = ANY_TOKEN.matcher(md.replace("\r", "")).replaceAll("");
        StringBuilder out = new StringBuilder();
        for (String ln : s.split("\n", -1)) {
            String t = ln.replaceAll("[ \\t]+$", "");
            if (t.trim().startsWith("```")) continue;
            t = t.replaceFirst("^\\s*#{1,6}\\s+", "");
            t = t.replaceFirst("^(\\s*)[-*]\\s+", "$1• ");
            t = t.replace("`", "");
            out.append(t).append('\n');
        }
        return out.toString().replaceAll("\n{3,}", "\n\n").trim();
    }
}
