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

---

# Putaran 2 — 29 November 2026

## 1. Ringkasan

1. Semua bagian A sampai H di `docs/handoff/MISI_PUTARAN_2.md` sudah dikerjakan; hanya uji Docker yang tidak bisa dilakukan karena Docker tidak terpasang di komputer ini.
2. Keputusan pemilik sudah diterapkan: ukuran ketikan petugas berlabel "MASUKAN – tanpa kartu penanda", rencana permanen wajib estimasi biaya, dan ada skrip untuk membuat Operations Manager pertama setiap instansi.
3. Pembuktian menemukan dan memperbaiki beberapa masalah nyata, antara lain: OM bisa menghapus kasus instansi lain, image Docker tidak bisa mencetak PDF laporan audit, dan layar pemeriksaan lokasi masih memakai kata "fraud".
4. Satu perintah, `npm run verify:all`, sekarang membuktikan 16 alur aplikasi pada build produksi dengan layanan AI asli; perintah ini dijalankan dua kali berturut-turut dan hasilnya sama: semua lulus.
5. Paket serah-terima untuk teman yang mengurus VPS dan daftar cek manual untuk pemilik sudah siap, dan versi ini diberi tag `v1.0.0-rc1`.

## 2. Tabel butir A–H

| Butir | Status | Keterangan |
| --- | --- | --- |
| A. Label ukuran | Selesai | PDF dan layar menulis "MASUKAN – tanpa kartu penanda"; dengan kartu penanda tetap "TERUKUR". Data tersimpan tidak diubah. |
| B. Rencana perbaikan | Selesai | Rencana PERMANENT ditolak tanpa estimasi biaya (pesan bahasa Indonesia; nomor biaya karangan tidak dihitung). TEMPORARY boleh, PDF menulis "tanpa estimasi biaya". |
| C. Perbaikan server (7) | Selesai | 404 untuk kasus instansi lain (sekaligus menutup celah: OM bisa menghapus kasus instansi lain); QR badge memakai `PUBLIC_URL`; tanpa hash token di log; harga desimal disimpan dalam sen; koordinat publik 4 desimal; jawaban 5xx tidak di-cache; jawaban AI gagal dicatat sebagai `MODEL_UNAVAILABLE`. |
| D. OM pertama | Selesai | `npm run bootstrap:agency` (di Docker: `node dist/bootstrap-agency.cjs`): kode tampil sekali, hanya hash disimpan, tercatat di audit, menolak jalan dua kali, menolak saat server memakai data. Dokumentasi di `docs/DEPLOY_ID.md` §9. |
| E. Pembuktian seluruh alur | Selesai | `npm run verify:all` lulus dua kali berturut-turut (10/10 tahap, 16/16 alur). Satu tes yang sempat gagal karena urutan (dua tes memakai foto yang sama) diperbaiki penyebabnya, bukan diberi pengulangan. |
| F. Serah-terima VPS | Sebagian | `docs/HANDOFF_VPS_ID.md`, `npm run smoke` (diuji ke server lokal), dan `.env.example` lengkap sudah siap. **`docker compose build` belum diuji** karena Docker tidak ada di Mac ini. Image sudah diperbaiki supaya bisa mencetak PDF (Chromium), tetapi perbaikan itu juga belum dibangun. |
| G. Cek manual pemilik | Selesai | `docs/CEK_MANUAL_ID.md`: ±30–45 menit, klik demi klik, dengan kotak centang dan bagian "kalau hasilnya beda". |
| H. Penutup | Selesai | README dan `IMPROVEMENTS_2026-11.md` diperbarui, `verify:all` lulus, CI hijau, tag `v1.0.0-rc1` dibuat (tanpa GitHub Release). |

## 3. Matriks alur E2

Semua bukti ada di folder `verification/` (ringkasan: `verification/RINGKASAN.md`).

| # | Alur | Status | Tes yang membuktikan | Lokasi bukti |
| --- | --- | --- | --- | --- |
| 1 | Warga — lapor | LULUS | e2e-verify [E2.1] (foto RDD2022 lewat kamera, 4 sampel GPS, konfirmasi lokasi), e2e-v5 location-integrity-active | `screens/alur-warga-1…5.png`, `logs/flows/E2.1-citizen-report.json` |
| 2 | Warga — lacak, bukti tambahan, konfirmasi, draf pengaduan 30 hari | LULUS | e2e-verify [E2.2] dan [E2.5], tes unit bukti tambahan dan draf pengaduan (sebelum/sesudah 30 hari) | `screens/alur-warga-6-pantau.png` |
| 3 | Fake GPS / integritas lokasi | LULUS | 10 skenario lewat API (`location-integrity-scenarios.test.ts`), e2e-verify [E2.3] panel reviewer, alur tantangan/jawaban di rantai audit | `screens/alur-reviewer-fake-gps.png` |
| 4 | Login staf v6 | LULUS | PIN salah berulang → 423 terkunci, PIN pertama, tombol Kunci (e2e default), Tim & Kode (e2e v5), isolasi instansi | `logs/03-test.log`, `logs/06-e2e-default.log` |
| 5 | Alur kasus lengkap sampai ditutup | LULUS | e2e-verify [E2.5] (PINN lewat AI asli, rencana permanen dengan biaya, SoD, pemantauan, tindak lanjut, tutup), e2e-v5 golden path | `logs/flows/E2.5-happy-path.json` |
| 6 | Jalur alternatif/negatif | LULUS | e2e-verify [E2.6] ×3: inspeksi ulang, rencana dikembalikan, TEMPORARY tanpa biaya, tolak & ulang, buka kembali bergaransi, tunda, tanda bahaya, rujuk SP4N-LAPOR!, gabung duplikat, alih kewenangan dengan SK | `logs/flows/E2.6-*.json` |
| 7 | Penentuan kewenangan | LULUS | e2e-verify [E2.7]: 5 kota Jakarta, tol, jalan nasional/provinsi/kabupaten Karawang, luar pilot → SP4N-LAPOR!, titik ambigu bertanya ke warga | `logs/flows/E2.7-routing.json` |
| 8 | AI/CV | LULUS | e2e-verify [E2.8] (foto RDD2022 → lubang terdeteksi), tes AI gagal, pytest ketahanan gambar, tahap ketahanan (AI dimatikan) | `ai/overlay-Czech_000293.jpg`, `logs/flows/E2.8-ai-cv.json` |
| 9 | PINN/MLET | LULUS | e2e-verify [E2.9] (lalu lintas berat → umur lebih pendek, P10 ≤ P50 ≤ P90), tes skenario kendaraan (motor < mobil < truk), pytest Monte Carlo | `logs/flows/E2.9-pinn.json` |
| 10 | Harga & biaya | LULUS | e2e-verify [E2.10]: impor CSV (OM + PIN, tercatat), FE ditolak, TODO_VERIFY dikonfirmasi, perbandingan opsi, aturan 20 %, harga desimal | `logs/flows/E2.10-prices.json` |
| 11 | Laporan audit & anti-manipulasi | LULUS | e2e-verify [E2.11] ×2: PDF, cek publik, tree head bertanda tangan, bukti inklusi dan konsistensi, ekspor OK; ubah 1 byte, hapus baris terakhir, tukar 2 baris, ubah checkpoint → semua terdeteksi di tempat yang benar; halaman /v/ di browser; OTS dengan kalender tiruan | `pdf/`, `logs/tamper/*.txt`, `screens/alur-verifikasi-*.png` |
| 12 | Privasi | LULUS | e2e-verify [E2.12]: tanpa data pribadi, koordinat 4 desimal, foto publik tanpa EXIF, hapus oleh OM → tombstone dan bukti dibersihkan | `logs/flows/E2.12-privacy.json` |
| 13 | Hak akses | LULUS | e2e-verify [E2.13]: 7 peran × 10 endpoint, semua kode sesuai harapan; Auditor hanya membaca | `logs/matriks-akses.md` |
| 14 | Ketahanan | LULUS | tahap ketahanan: server dimatikan paksa lalu dinyalakan → data dan rantai utuh, kirim ulang idempoten, rate limit 429, AI mati → penolakan jelas, tabel referensi hilang → dilaporkan | `logs/ketahanan.md` |
| 15 | Tampilan | LULUS | e2e-verify [E2.15]: 24 route publik + 10 modul staf, di desktop 1280×800 dan HP 390×844, tanpa error browser dan tanpa aset 404 | `screens/desktop-*.png`, `screens/hp-*.png`, `logs/sapuan-route.md` |
| 16 | Build produksi | LULUS | e2e-verify [E2.16] dan `npm run smoke`: health, tabel referensi, transparansi, aplikasi dan asetnya termuat, login demo benar-benar mati | `logs/flows/E2.16-production.json`, `logs/10-smoke.log` |

## 4. Angka tes sebelum vs sesudah (putaran 2)

| Pemeriksaan | Awal putaran 2 | Akhir putaran 2 |
| --- | --- | --- |
| `npm test` (Node) | 718 tes: 714 lulus, 4 dilewati | 745 tes: 741 lulus, 4 dilewati, 0 gagal |
| `pytest` (Python) | 101 lulus | 101 lulus |
| Playwright | 19 (default 6 + v5 13) | 37 (default 6 + v5 13 + pembuktian alur 18), semua lulus |
| `npm run verify:all` | belum ada | 2× berturut-turut: 10/10 tahap dan 16/16 alur, hasil identik |

4 tes Node yang dilewati tetap yang membutuhkan paket data harga asli.

## 5. Yang masih tersisa

**Perlu cek manual** (tidak bisa dibuktikan otomatis di komputer ini)
- Kamera dan GPS di HP sungguhan. Di HP, kamera hanya berjalan lewat HTTPS, jadi cek di server dengan domain.
- Deteksi mock-location Android native (fitur ini belum tersambung).
- `docker compose build` dan menjalankannya di VPS, termasuk mencetak PDF di dalam image (Chromium).
- Memindai QR di PDF yang dicetak dengan HP.
- OpenTimestamps dengan kalender publik sungguhan (yang diuji: kalender tiruan).
- Cek aksesibilitas (axe tidak dipasang) dan tampilan visual di beberapa HP.
- Langkah klik demi klik untuk pemilik: `docs/CEK_MANUAL_ID.md`.

**Perlu keputusan pemilik**
- Setelah server mati mendadak, kunci "satu proses" harus dihapus manual. Ini sengaja dan dites. Di Docker artinya container terus restart sampai pengelola bertindak (langkahnya di `HANDOFF_VPS_ID.md` §8). Apakah ingin pembersihan otomatis yang aman?
  → **Keputusan pemilik (Putaran 3): ya, pemulihan otomatis yang aman.** Dikerjakan, lihat bagian Putaran 3.
- Sekitar 45 handler lama di `server/routes/*` belum punya penanganan error async. Bug di sana bisa mematikan proses; Docker akan menyalakannya lagi.
  → **Keputusan pemilik (Putaran 3): bungkus semuanya.** Dikerjakan, lihat bagian Putaran 3.
- Warga melihat catatan netral "Pemeriksaan lokasi oleh server" setelah mengirim laporan (diputuskan di putaran 1 mengikuti tes CI dan dokumentasi). Mohon dikonfirmasi.
  → **Keputusan pemilik (Putaran 3): DIPERTAHANKAN** (dikonfirmasi pemilik). Catatan tetap tampil apa adanya (`src/features/community-reports/ReportRoadIssueCard.tsx`, `docs/CEK_MANUAL_ID.md` langkah warga); tidak ada perubahan kode.
- Paket data harga asli masih dibutuhkan untuk 4 tes yang dilewati dan pilihan dua harga AC-WC Karawang.

## 6. Link

- Repo: https://github.com/muhammadkiro516-netizen/pavement-pinn
- Run CI terakhir sebelum bagian ini ditulis (commit `0477c56`, hijau): https://github.com/muhammadkiro516-netizen/pavement-pinn/actions/runs/46212583823
- Tag: `v1.0.0-rc1` — https://github.com/muhammadkiro516-netizen/pavement-pinn/tree/v1.0.0-rc1

# Putaran 3 — 29 November 2026

Mengerjakan keputusan pemilik atas bagian 5 Putaran 2. Setiap butir: lint, `npm test`, build lulus → commit kecil → push → CI hijau.

| # | Butir | Status | Keterangan | Commit · CI |
| --- | --- | --- | --- | --- |
| 1 | Kunci satu-proses pulih otomatis yang aman | Selesai | Kunci basi dihapus otomatis **hanya bila terbukti** pemiliknya sudah berhenti, dan selalu di host/container yang sama: PID tercatat tidak berjalan; atau PID tercatat = PID proses ini sendiri (PID 1 di container yang di-restart) dan kunci ditulis sebelum proses ini mulai; atau boot id Linux berubah (mesin reboot). Kunci dari host/container lain, kunci versi lama tanpa nama host, kunci rusak, atau pemilik yang masih hidup → tetap menolak start. Dua proses tidak bisa "memulihkan" bersamaan (kunci kedua `.recovery`). Setiap pemulihan tercatat di log: `RECOVERED a stale single-instance lock … Previous owner: pid=… hostname=…`. `HANDOFF_VPS_ID.md` §8 ditulis ulang. | `8b0158c` · [46213842428](https://github.com/muhammadkiro516-netizen/pavement-pinn/actions/runs/46213842428) |
| 2 | Penanganan error handler async | Selesai | 71 handler async di `server/routes/*` (perkiraan awal ±45) dibungkus `asyncRoute`, seperti v5/v6. Error handler global baru menjawab JSON 500 tanpa stack trace; error pembacaan body (JSON rusak 400, terlalu besar 413, terkompresi 415) tetap memakai kodenya, kini dalam JSON. | `2ddfdfc` · [46214060561](https://github.com/muhammadkiro516-netizen/pavement-pinn/actions/runs/46214060561) |
| 3 | Catatan "Pemeriksaan lokasi oleh server" untuk warga | Dipertahankan | Keputusan pemilik: **DIPERTAHANKAN** (dikonfirmasi pemilik). Tidak ada perubahan kode; keputusan ditandai di bagian 5 Putaran 2. | `542a542` · [46214106544](https://github.com/muhammadkiro516-netizen/pavement-pinn/actions/runs/46214106544) |
| 4 | `npm run verify:all` sekali lagi | Selesai | **10/10 tahap, 16/16 alur LULUS** pada kode Putaran 3. Tahap ketahanan kini membuktikan: server dimatikan paksa (SIGKILL) → start berikutnya pulih sendiri dan mencatatnya di log; server kedua yang hidup bersamaan tetap ditolak; data dan rantai audit utuh. | `ccfdb84` · [46214561883](https://github.com/muhammadkiro516-netizen/pavement-pinn/actions/runs/46214561883) |
| 5 | Tag `v1.0.0-rc2` dan laporan ini | Selesai | Tag dibuat pada commit laporan ini dan dipush (tanpa GitHub Release). | lihat di bawah |

**Tes baru**
- `tests/unit/file-store-guard.test.ts` (11): setiap kasus kunci, termasuk "dua proses hidup bersamaan → yang kedua ditolak, kunci tidak disentuh" dan "lima proses berebut kunci basi yang sama → tepat satu yang jalan, pemulihan tercatat sekali".
- `tests/integration/multi-port-runtime.test.ts` (+1): server sungguhan di-SIGKILL → start berikutnya pulih dan mencatatnya di log.
- `tests/integration/async-route-errors.test.ts` (3): pemeriksaan kode "tidak ada handler async tanpa `asyncRoute`" di seluruh `server/`; proses server terpisah dengan handler yang gagal → JSON 500 tanpa detail, proses tetap hidup dan tetap melayani; error sinkron dan body rusak → JSON tanpa stack trace. Sudah dicek: tanpa pembungkus, tes ini gagal.

**Angka tes**

| Pemeriksaan | Akhir Putaran 2 | Akhir Putaran 3 |
| --- | --- | --- |
| `npm test` (Node) | 745 tes: 741 lulus, 4 dilewati | 760 tes: 756 lulus, 4 dilewati, 0 gagal |
| `pytest` (Python) | 101 lulus | 101 lulus |
| Playwright | 37 lulus (6 + 13 + 18) | 37 lulus (6 + 13 + 18) |
| `npm run verify:all` | 10/10 tahap, 16/16 alur | 10/10 tahap, 16/16 alur |

**Yang masih tersisa**: sama seperti Putaran 2 bagian 5 "Perlu cek manual" (kamera/GPS HP sungguhan, Android native, `docker compose build` di VPS, QR cetak, OpenTimestamps publik, aksesibilitas) dan paket data harga asli (4 tes dilewati). Tidak ada keputusan pemilik yang tersisa. Satu catatan untuk pengelola VPS: pemulihan otomatis hanya berlaku untuk container yang sama (di-restart oleh `restart: unless-stopped`); container yang dibuat ulang setelah crash tetap perlu langkah manual di `HANDOFF_VPS_ID.md` §8, dan service `app` tidak boleh diberi `hostname:` tetap.

**Link**
- Repo: https://github.com/muhammadkiro516-netizen/pavement-pinn
- Run CI terakhir untuk kode dan bukti Putaran 3 (commit `ccfdb84`, hijau): https://github.com/muhammadkiro516-netizen/pavement-pinn/actions/runs/46214561883
- Tag: `v1.0.0-rc2` — https://github.com/muhammadkiro516-netizen/pavement-pinn/tree/v1.0.0-rc2
