# Cek manual untuk pemilik (±30–45 menit)

Panduan ini supaya Anda bisa membuktikan sendiri, di browser, bahwa aplikasi berjalan dari awal sampai
akhir. Semua langkah juga sudah dibuktikan otomatis (`npm run verify:all`, hasil di
`verification/RINGKASAN.md`); cek manual ini untuk melihat dengan mata sendiri.

Centang ☐ → ☑ setiap kali hasil yang tertulis memang terlihat.

## 0. Persiapan (sekali, ±10 menit)

Buka **tiga jendela Terminal** di folder project.

**Terminal 1 — buat akun uji** (kode dan PIN tersimpan di file lokal, tidak ikut di-commit):

```bash
npx tsx scripts/v6-create-workspaces.ts .data/cek-manual
```

Hasil: `10 staff in 2 workspaces. Codes: .data/cek-manual/test-access.local.json`. Buka file itu
(dengan TextEdit/Notepad). Yang dipakai, semuanya instansi **Dinas PUPR Kabupaten Karawang**:

| Di file (`id`) | Peran di cek ini |
| --- | --- |
| `dpupr-karawang-om1` | Koordinator (menerima laporan, menugaskan, menerbitkan perintah kerja, PDF) |
| `dpupr-karawang-om2` | Pejabat penyetuju (menyetujui rencana dan menerima perbaikan) |
| `dpupr-karawang-fe1` | Petugas inspeksi |
| `dpupr-karawang-fe2` | Pengawas lapangan |
| `dpupr-karawang-auditor` | Auditor (hanya membaca) |

Setiap baris punya `code` (kode masuk) dan `pin`.

**Terminal 2 — layanan AI:**

```bash
cd inference && .venv/bin/python -m uvicorn app.main:app --port 8100
```

Hasil: `Uvicorn running on http://127.0.0.1:8100`. Biarkan menyala.

**Terminal 3 — aplikasi:**

```bash
export PLAYWRIGHT_CHROMIUM_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
npm run dev -- --independent --data-dir .data/cek-manual --port 3300
```

Hasil: alamat `http://localhost:3300/PavementPinn/`. Biarkan menyala.

**Kamera:** pakai webcam laptop. Supaya ada "jalan rusak" di foto, buka salah satu foto di
`tests/fixtures/dataset-reference/rdd2022/D40/` di HP Anda lalu arahkan layar HP ke webcam.

**Lokasi (penting):** laporan harus "berada" di Karawang. Di Google Chrome: buka DevTools
(`Cmd+Option+I`), menu ⋮ → *More tools* → *Sensors* → *Location* → *Other…*, isi
**Latitude `-6.3056`**, **Longitude `107.3006`**. Biarkan DevTools terbuka selama melapor.

Untuk peran berbeda, pakai **jendela berbeda**: satu jendela biasa untuk warga, dan jendela
Incognito/profil lain untuk setiap petugas (supaya login tidak tercampur).

## 1. Lapor sebagai warga (±5 menit)

1. Buka `http://localhost:3300/PavementPinn/beranda/`.
   ☐ Halaman awal tampil dengan tombol **Laporkan jalan rusak**.
2. Klik **Laporkan jalan rusak** → peta terbuka → klik kotak **Ambil foto** (*Foto langsung dari kamera*).
   ☐ Browser meminta izin kamera; setelah diizinkan, gambar kamera tampil.
3. Klik **Ambil Foto Kerusakan Jalan** → **Lanjutkan**.
   ☐ Muncul kartu **Ditangani oleh: Dinas PUPR Kabupaten Karawang**.
4. Pilih **Jenis kerusakan** (mis. Lubang) dan tingkat **Sedang** → **Kirim laporan**.
   ☐ Muncul kotak **Konfirmasi lokasi sebelum mengirim**; tombol kirim baru aktif setelah kotak centang dicentang.
5. Centang → **Konfirmasi dan kirim**.
   ☐ Muncul **kode laporan** seperti `KRW-XXXXXX`. Catat kodenya.
   ☐ Ada kotak **Pemeriksaan lokasi oleh server** yang menulis "bukan bukti lokasi fisik" dan **tidak**
   menuduh apa pun.

## 2. Lacak laporan (±2 menit)

1. Buka `http://localhost:3300/PavementPinn/pantau/KRW-XXXXXX/` (ganti dengan kode Anda).
   ☐ Status laporan dan perjalanannya tampil.
   ☐ Tidak ada nama petugas, nomor perangkat, skor risiko, atau koordinat sangat detail.

## 3. Staf memproses sampai selesai (±15 menit)

Login di jendela petugas: `http://localhost:3300/PavementPinn/login/` → isi **kode** → **Lanjut** →
isi **PIN** → **Masuk**. (Masuk pertama kali: aplikasi meminta Anda membuat PIN; pakai PIN di file.)

| # | Siapa | Lakukan | ☐ Yang harus terlihat |
| --- | --- | --- | --- |
| 1 | OM1 | Buka laporan Anda dari kotak masuk → **Terima dan tugaskan**, pilih **Petugas inspeksi** FE 1 | ☐ Status menjadi "Inspeksi ditugaskan" |
| 2 | FE1 | Buka kasus → ambil 3 foto (**Ambil foto** → **Gunakan foto**): gambaran umum, kartu penanda, penggaris → isi panjang, lebar, kedalaman → **Kirim hasil inspeksi** | ☐ Ukuran tampil dengan label **MASUKAN – tanpa kartu penanda** (bukan "perkiraan AI") |
| 3 | OM1 | **Inspeksi sudah lengkap** (tulis alasan singkat) | ☐ Status "Inspeksi diperiksa" |
| 4 | FE1 | Isi **Beban lalu lintas per tahun (ESAL)** mis. 250000 → **Hitung perkiraan umur**; lalu **Hitung biaya wajar** | ☐ Rentang umur P10–P90 berlabel perkiraan AI ☐ Rentang biaya dalam rupiah |
| 5 | FE1 | Tulis alasan → **Usulkan rencana** (permanen) | ☐ Rencana terkirim. (Tanpa hitung biaya dulu, rencana permanen ditolak dengan pesan berbahasa Indonesia.) |
| 6 | OM2 | **Setujui rencana** | ☐ Disetujui. (Coba juga dengan FE1: tidak boleh menyetujui rencananya sendiri.) |
| 7 | OM1 | **Terbitkan perintah kerja**, pengawas FE 2 | ☐ Muncul **kode tamu kontraktor** dan QR |
| 8 | Kontraktor | Jendela baru → `/PavementPinn/login/` → masukkan kode tamu → foto tiap tahap (sebelum, potong tepi, …, sesudah) → **Mulai perbaikan** → **Kirim bukti** | ☐ Kontraktor hanya melihat kasus ini, tanpa skor risiko atau data warga |
| 9 | FE2 | Ambil foto sendiri → **Perbaikan sudah sesuai** | ☐ Status "Diperiksa pengawas" |
| 10 | OM2 | **Terima perbaikan** (isi masa pemeliharaan, mis. 6 bulan) | ☐ Halaman pantau warga berubah menjadi "diperbaiki, dipantau" |

## 4. Terbitkan laporan audit PDF (±3 menit)

1. Sebagai OM1 (atau Auditor), buka kasus → **Buat PDF**.
   ☐ Muncul **Kode bukti** `DOC-KRW-…-v1`, tombol **Buka PDF** dan **Periksa keasliannya**.
2. **Buka PDF**.
   ☐ Tertulis "LAPORAN INDEPENDEN · BUKAN NASKAH DINAS", tidak ada logo pemerintah.
   ☐ Kronologi berbahasa Indonesia, ada kode QR dan sidik jari kunci.
3. Simpan PDF ke komputer (mis. `laporan.pdf`).

## 5. Cek keaslian PDF di /v/… (±3 menit)

1. Klik **Periksa keasliannya** (atau pindai QR di PDF).
   ☐ Ringkasan: **asli dan tidak berubah**; semua baris pemeriksaan hijau.
2. Unggah `laporan.pdf` di halaman itu.
   ☐ **sama dengan laporan**.
3. Unggah PDF lain (atau buka `laporan.pdf` di Preview, ubah sedikit, simpan sebagai file baru, unggah).
   ☐ **berbeda dari laporan**.

## 6. Coba ubah data, lihat terdeteksi (±5 menit)

Jangan pernah mengubah data asli di `.data/`. Pakai demo yang membuat salinan sendiri:

```bash
npm run demo:audit
```

☐ Langkah "Auditor downloads the export" berakhir dengan **OK: the export is internally consistent and signed.**
☐ Langkah "Change ONE byte" berakhir dengan **FAILED**, dan baris `✘ event log fails at seq <nomor>`
menunjuk nomor yang sama dengan yang diubah (lihat `samples/hasil-verifikasi-audit.md`).

## 7. Lihat panel Fake GPS (±5 menit)

1. Di jendela warga, mulai laporan baru (langkah 1.2). **Saat kamera terbuka**, di DevTools *Sensors*
   ganti lokasi ke Jakarta (`-6.2006`, `106.8574`), tunggu 2 detik, lalu kembalikan ke Karawang
   (`-6.3056`, `107.3006`). Selesaikan laporan.
   ☐ Laporan **tetap diterima** dan warga **tidak** melihat tuduhan apa pun.
2. Sebagai OM1, buka kasus itu dan gulir ke panel **Location Integrity**.
   ☐ **Anomali pergerakan: Anomali heuristik ditandai**.
   ☐ Di daftar alasan ada penjelasan (dasar) dan baris **Batas:** (keterbatasan sinyal).
   ☐ Tidak ada kata seperti "curang", "palsu" atau "fraud".
3. Pilih **Tindakan reviewer** (mis. "Lanjutkan dengan review") → kirim.
   ☐ Tindakan tercatat di **Riwayat investigasi**; status kasus tidak berubah.

## Kalau hasilnya beda, lakukan ini

| Gejala | Coba ini |
| --- | --- |
| Halaman tidak terbuka | Pastikan Terminal 3 masih menyala dan alamatnya `http://localhost:3300/PavementPinn/…`. |
| Foto ditolak / "layanan privasi tidak tersedia" | Terminal 2 (layanan AI) mati. Nyalakan lagi, ulangi foto. |
| Kamera hitam / tidak diminta izin | Izinkan kamera untuk `localhost` di pengaturan situs Chrome; tutup aplikasi lain yang memakai kamera. |
| Laporan masuk ke instansi lain / tidak ada di kotak masuk OM1 | Lokasi DevTools belum Karawang (`-6.3056`, `107.3006`). Ulangi laporan. |
| "Kode tidak dikenal" saat login | Salin kode persis dari `.data/cek-manual/test-access.local.json` (tanpa spasi). |
| PIN salah beberapa kali → terkunci | Tunggu 15 menit (pengaman), atau jalankan ulang langkah 0 di folder baru (mis. `.data/cek-manual-2`). |
| **Buat PDF** gagal | Baris `export PLAYWRIGHT_CHROMIUM_EXECUTABLE=…` belum dijalankan di Terminal 3 sebelum `npm run dev`. |
| Port sudah dipakai | Ganti `--port 3300` dengan `--port 3301` dan pakai alamat yang sesuai. |
| Hasil lain yang aneh | Simpan screenshot dan 50 baris terakhir Terminal 3, lalu kirim ke pengembang. Jangan kirim isi folder `.data/`. |

Selesai: matikan Terminal 2 dan 3 dengan `Ctrl+C`. Folder `.data/cek-manual` boleh dihapus.
