# Laporan akhir — putaran otomatis 29 November 2026

Untuk pemilik project PAVEMENT-PINN. Ditulis dengan bahasa sederhana.

## 1. Ringkasan

1. Semua 7 fase di `docs/handoff/MISI_OTOMATIS.md` sudah dikerjakan; Fase 6 selesai sebagian karena
   Docker tidak tersedia di komputer ini.
2. Ditemukan dan diperbaiki satu masalah serius: laporan warga dari HP sungguhan bisa gagal terkirim
   dan membuat server mati, karena angka akurasi GPS ber-koma tidak diterima oleh log audit.
3. Beberapa kebocoran data ditutup: jejak GPS warga bisa dibaca siapa saja, dan kontraktor bisa
   melihat skor risiko serta sinyal perangkat warga.
4. Sekarang ada demo yang bisa diulang dengan satu perintah (`npm run demo:audit`). Demo ini
   membuktikan bahwa mengubah satu byte saja di log audit langsung ketahuan, sampai ke nomor catatannya.
5. Jumlah tes naik dari 703 menjadi 718 (Node) dan dari 81 menjadi 101 (Python); semuanya lulus,
   dan CI di GitHub hijau untuk setiap perubahan.

## 2. Tabel fase

| Fase | Status | Keterangan |
| --- | --- | --- |
| 1. CI modern | Selesai | GitHub Actions dinaikkan ke versi Node 24 (checkout, setup-node, setup-python v7). Peringatan "Node.js 20 deprecated" hilang. |
| 2. Layanan AI Python lokal | Selesai | `inference/.venv` dibuat (Python 3.12). 4 tes yang tadinya dilewati karena venv tidak ada sekarang jalan dan lulus. Venv tidak ikut commit. |
| 3. Uji ujung-ke-ujung (Playwright) | Selesai | Unduhan Chromium Playwright macet, jadi tes memakai Google Chrome yang sudah terpasang. 6/6 dan 13/13 lulus. Satu bug aplikasi diperbaiki, dan beberapa tes yang sudah usang diperbarui (alasannya di bagian 3). |
| 4. Demo laporan audit | Selesai | Skrip `npm run demo:audit`, contoh PDF dan hasil verifikasi di `samples/`, panduan `docs/DEMO_AUDIT_ID.md`. |
| 5. Perbaikan mendalam | Selesai | 4 area diperiksa. 9 commit perbaikan, semuanya dengan tes. Hal yang butuh keputusan pemilik dicatat di bagian 5. |
| 6. Siap produksi | Sebagian | `docker compose build` **tidak diuji** karena Docker tidak terpasang. Yang sudah dikerjakan: Docker secret opsional untuk kunci audit, panduan `docs/DEPLOY_ID.md`, dan perbaikan daftar paket Python untuk image Docker. |
| 7. Penutup | Selesai | Dokumen diperbarui, verifikasi akhir lulus, CI hijau. |

## 3. Perubahan penting (bahasa awam)

**Untuk warga**
- Laporan dari HP sungguhan tidak lagi gagal karena angka akurasi GPS. Sebelumnya server bisa mati
  dan laporan hilang di tengah jalan.
- Laporan tidak pernah ditolak karena data lokasi tambahan yang aneh, misalnya jam HP yang salah
  atau formulir yang terbuka terlalu lama.
- Laporan yang lokasinya dipilih dengan pin di peta tidak lagi diberi tanda "mencurigakan".
- Jejak GPS warga tidak bisa lagi dibaca orang lain lewat alamat foto yang publik.
- Halaman pantau laporan tidak lagi menampilkan nama kejadian internal, seperti pemeriksaan risiko.

**Untuk petugas dan instansi**
- Reviewer sekarang bisa mencatat tindak lanjut pemeriksaan lokasi untuk setiap kasus. Sebelumnya
  tombolnya hanya muncul kalau warga sudah membuka dialog pemeriksaan.
- Kontraktor (badge tamu) hanya melihat pekerjaannya. Skor risiko, sinyal VPN/bot dan jejak GPS
  warga tidak ditampilkan kepadanya.
- Teks bebas yang masuk ke log permanen atau ke halaman publik sekarang diperiksa dengan daftar kata
  terlarang supaya tidak ada tuduhan. Ini berlaku untuk penjelasan warga, catatan reviewer, alasan
  review, dan isi flag.
- Batas jumlah permintaan (rate limit) tidak bisa lagi diakali dengan token karangan.

**Laporan audit PDF**
- Semua baris kronologi sekarang berbahasa Indonesia. Sebelumnya beberapa baris berupa kode mentah
  seperti `routing.inbox`.
- Kode QR dan link verifikasi sekarang menuju alamat yang benar, termasuk saat aplikasi tidak
  dipasang di alamat utama domain.
- Pemeriksa offline (`audit:verify`) tidak lagi memberi centang hijau pada bagian yang mencakup
  catatan yang sudah diubah.

**Layanan AI (foto)**
- File foto kecil yang ternyata berukuran piksel raksasa tidak bisa lagi menghabiskan memori server.
- Foto yang sangat tipis atau kosong mendapat pesan jelas, bukan error server.
- Pesan error untuk petugas tidak lagi berisi teks teknis atau lokasi file server.
- Antrean analisis dibatasi. Kalau penuh, petugas diminta mencoba lagi sebentar.
- Image Docker sekarang ikut memasang Pillow, sehingga foto HEIC dari iPhone bisa dikonversi.

**Baru**
- `npm run demo:audit` untuk presentasi anti-manipulasi (panduan di `docs/DEMO_AUDIT_ID.md`).
- `docs/DEPLOY_ID.md`: langkah memasang aplikasi di VPS.
- `docker-compose.audit-key.yml`: cara opsional menyimpan kunci audit di luar folder data.

**Tes yang diperbarui karena sudah usang** (bukan dilemahkan)
- Tes pilihan dua harga AC-WC hanya berlaku dengan paket data harga asli. Dengan paket data saat
  ini, tes justru memastikan aplikasi tidak mengarang baris harga kedua.
- Tes lama mengharapkan warga tidak melihat catatan pemeriksaan lokasi. Tetapi tes unit di CI,
  dokumentasi, dan catatan perbaikan November semuanya menyatakan catatan itu sengaja ditampilkan.
  Tes sekarang memastikan catatan itu netral dan tidak memuat skor, koordinat, atau kata "ditolak".
- Dua penyesuaian kecil: pemilih elemen di panel reviewer, dan satu jawaban 401 yang memang wajar
  untuk warga yang belum login.

## 4. Angka tes sebelum vs sesudah

| Pemeriksaan | Sebelum | Sesudah |
| --- | --- | --- |
| `npm test` (Node) | 703 tes: 695 lulus, 8 dilewati, 0 gagal | 718 tes: 714 lulus, 4 dilewati, 0 gagal |
| `pytest` (Python, `inference/`) | 81 lulus | 101 lulus |
| Playwright default (`playwright.config.ts`) | 6 gagal (halaman kosong, salah base path build) | 6/6 lulus |
| Playwright v5 (`playwright.v5.config.ts`) | 2 gagal dari 13 | 13/13 lulus |
| `npm run lint` dan `npm run build` | bersih | bersih |
| CI GitHub | hijau, tapi ada 2 peringatan Node 20 | hijau, tanpa peringatan |

4 tes Node yang masih dilewati memang membutuhkan paket data harga asli (lihat `docs/REFERENCE_DATA.md`).

## 5. Hal yang butuh tindakan pemilik

**Perlu dikerjakan**
1. **Uji Docker di VPS cadangan.** Jalankan langkah di `docs/DEPLOY_ID.md`. `docker compose build`
   belum pernah dijalankan pada putaran ini.
2. **Akun staf pertama untuk instansi sungguhan.** Saat ini hanya ada skrip yang membuat workspace
   *uji* (nama "Uji …"). Perlu cara resmi membuat Operations Manager pertama di produksi.
3. **Paket data harga asli.** Tanpa paket ini, 4 tes dilewati dan pilihan dua harga AC-WC Karawang
   tidak muncul.
4. **Kunci audit.** Saat deploy, simpan salinan kunci di tempat aman. Kunci yang hilang tidak bisa
   dibuat ulang.
5. **Chromium Playwright.** Kalau `npx playwright install chromium` tetap macet, set
   `PLAYWRIGHT_CHROMIUM_EXECUTABLE` ke Chrome yang terpasang. Langkah ini juga diperlukan untuk
   membuat PDF di komputer lokal.

**Perlu keputusan** (sengaja tidak diubah tanpa persetujuan Anda)
6. Ukuran panjang dan lebar yang diketik petugas diberi label "PERKIRAAN AI" di PDF. Label ini
   sesuai tes yang ada, tetapi bisa membingungkan pembaca karena angkanya bukan hasil AI.
7. Usulan rencana perbaikan yang dibuat tanpa hitungan biaya menerima luas, tebal, dan volume dari
   isian petugas. Apakah langkah itu harus diwajibkan menghitung biaya dulu?
8. Hal kecil di sisi server:
   - Pengecekan kasus instansi lain menjawab "dilarang", bukan "tidak ditemukan".
   - Link QR badge tamu dibentuk dari alamat permintaan, bukan dari `PUBLIC_URL`.
   - Hash token sesi warga ikut tersimpan di log permanen.
   - Harga desimal pada buku harga menyebabkan error.
   - Peta publik menampilkan koordinat 6 desimal untuk semua kasus.
   - Pengiriman ulang dengan kunci idempotensi yang sama mendapat error 500 yang sama lagi.
   - Jawaban "gagal" dari layanan AI dicatat sebagai hasil normal.

Rincian teknis setiap butir ada di `docs/IMPROVEMENTS_2026-11.md` dan di pesan commit masing-masing.

## 6. Link

- Repo: https://github.com/muhammadkiro516-netizen/pavement-pinn
- Run CI terakhir sebelum laporan ini ditulis (commit `a39be6b`, hijau):
  https://github.com/muhammadkiro516-netizen/pavement-pinn/actions/runs/46205564904
- Semua run CI: https://github.com/muhammadkiro516-netizen/pavement-pinn/actions
