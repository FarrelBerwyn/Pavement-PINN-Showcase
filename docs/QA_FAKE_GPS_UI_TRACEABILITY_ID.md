# QA Fake GPS / Anti-Spoofing — keterlacakan terhadap implementasi

Tanggal: 2026-12-01. Rencana QA acuan: "Pengujian UI Fake GPS Detection / Anti-Spoofing" (bagian 1–8).
Dokumen ini memetakan setiap butir rencana QA ke perilaku sistem saat ini, tes yang membuktikannya,
dan butir yang **sengaja berbeda** karena aturan proyek (`CLAUDE.md`: *location integrity is shadow-only*).

## Hasil eksekusi

| Suite | Perintah | Hasil |
| --- | --- | --- |
| Unit location integrity + modal | `npx tsx --test tests/unit/fake-gps-warning-modal.test.ts tests/unit/location-*.test.ts tests/unit/professional-location-integrity-panel.test.ts tests/unit/v5-location-integrity.test.ts tests/unit/v5-location-risk.test.ts tests/unit/no-fake-claims.test.ts` | **165/165 PASS** |
| Browser e2e (Chrome, viewport 390×844, bundle produksi) | `V5_E2E_APP_PORT=5331 V5_E2E_PY_PORT=8191 npx playwright test -c playwright.v5.config.ts location-integrity` | **5/5 PASS** (2,4 menit) |

Port default e2e (8180) sedang dipakai proses lain di mesin ini; karena itu dijalankan pada port alternatif.

## Perbedaan model: rencana QA vs sistem

| Rencana QA mengasumsikan | Sistem Pavement-PINN | Alasan |
| --- | --- | --- |
| Deteksi berjalan terus selama sesi, pop-up bisa muncul di halaman mana pun | Deteksi berjalan **per laporan**: sampel GPS dikumpulkan saat form laporan dibuka, dinilai server saat "Kirim laporan" (preflight) dan saat laporan diterima | Tidak ada pelacakan lokasi di luar tindakan melapor (privasi) |
| Status SUSPICIOUS → pop-up peringatan | SUSPICIOUS ditampilkan **di dalam dialog modal konfirmasi lokasi** (`role="dialog"`, overlay, z-100) sebelum kirim; warga memeriksa pin lalu mengonfirmasi | Laporan tidak pernah ditolak; warga diberi kesempatan memperbaiki lokasi |
| Fake GPS terkonfirmasi → pop-up khusus | Pop-up app-level `FakeGpsWarningModal` (`role="alertdialog"`, z-5000) hanya untuk `MOCK_DETECTED` dari klaim Android native terverifikasi | PWA tidak bisa membaca `Location.isMock()`; intake native **nonaktif** (`ANDROID_LOCATION_INTEGRITY_ENABLED = false`) |
| Status NORMAL / MONITORING / SUSPICIOUS / HIGH RISK / VERIFIED / UNVERIFIED | Status P1: `NORMAL`, `LOW_QUALITY`, `SIGNAL_UNAVAILABLE`, `SUSPICIOUS`, `MOCK_DETECTED`; terpisah `riskLevel` LOW/MEDIUM/HIGH; tindak lanjut lewat aksi reviewer | Lihat pemetaan di bagian 3 |
| Tombol "Lakukan Verifikasi" | Dialog konfirmasi: "Periksa kembali" (ambil ulang GPS) dan "Konfirmasi dan kirim"; modal native: "Saya Mengerti" | Tidak ada proses verifikasi warga yang membuka/menutup akses |
| Copy "Aktivitas Lokasi Mencurigakan", "nonaktifkan aplikasi manipulasi lokasi" | Copy netral: "Lokasi perlu Anda periksa kembali", "bukan bukti mutlak" | Aturan *neutral wording*: tidak menuduh orang (`banned_words.json`, tes `no-fake-claims`) |
| `networkCorrelation.ts` berjalan di background | **Belum ada** — ditunda (P7), desain di `docs/backlog/NETWORK_CORRELATION.md` | Tidak ada alamat jaringan yang dibaca/disimpan untuk risiko lokasi |

## Bagian 2A — Izin GPS & inisialisasi

| No | Butir | Status | Bukti / catatan |
| --- | --- | --- | --- |
| 1 | Website dibuka tidak langsung memperingatkan | PASS | Tidak ada pemeriksaan sebelum form laporan; e2e "steady location" |
| 2 | Browser meminta izin | PASS | `watchPosition` + `getCurrentPosition` saat form dibuka (`ReportRoadIssueCard.tsx:350-365`) |
| 3 | Allow → lokasi terbaca | PASS | e2e semua skenario (geolocation diizinkan) |
| 4 | Block → info izin diperlukan | **PASS WITH CONDITIONS** (Policy A, 2026-12-01) | Kebijakan pemilik produk: laporan warga **wajib GPS perangkat**. `LocationPermissionNotice` tetap tampil (langkah + "Coba lagi") di langkah isian dan "Periksa laporan" sampai GPS menghasilkan posisi; izin diberikan tetapi GPS mati → pesan "GPS tidak tersedia" tetap tampil; "Kirim laporan" nonaktif tanpa fix; server menolak laporan warga tanpa fix GPS segar (`LOCATION_GPS_REQUIRED`), pin peta tidak bisa menggantikan; penolakan izin 0 poin risiko, tanpa modal peringatan. Keputusan pemilik produk 2026-12-01: `MOCK_DETECTED` diarahkan ke pemeriksaan petugas (tidak memblokir pengiriman), dan fix GPS segar tanpa jejak sampel tetap diterima untuk ditinjau. Bukti dan syarat: [`eval/fake-gps-completion/location-permission-policy-a/FINAL_GATE.md`](../eval/fake-gps-completion/location-permission-policy-a/FINAL_GATE.md) |
| 5 | Menunggu koordinat → status menunggu | PASS | `isGpsLoading`; pin peta dipakai sementara sampai fix tiba |
| 6 | Koordinat tampil di peta | PASS | e2e E2.1 (`e2e-verify/ui-flows.spec.ts`) |
| 7 | Sinyal hilang → status diperbarui | PARTIAL | Pesan `POSITION_UNAVAILABLE`/`TIMEOUT` (5 detik); fallback ke sampel terbaru ≤30 detik |
| 8 | Refresh → inisialisasi ulang benar | PASS | Sesi tangkapan (`captureSessionRef`) baru setiap form dibuka |
| — | GPS belum tersedia ≠ Fake GPS | **PASS** | `SIGNAL_UNAVAILABLE` tidak pernah disebut normal/mencurigakan; e2e "no GPS trail" |

## Bagian 2B — Pemicu deteksi

| No | Kondisi | Status | Bukti |
| --- | --- | --- | --- |
| 1 | GPS normal → tidak ada peringatan | PASS | e2e "steady location"; unit `location-integrity-p1-status` |
| 2 | Fake GPS terdeteksi → pop-up | **BLOCKED (web)** | `MOCK_DETECTED` hanya dari Android native (nonaktif). Logika modal lulus unit `fake-gps-warning-modal` |
| 3 | Mock location → pop-up jika memenuhi aturan | BLOCKED (web) | Idem; checklist P3 item 3.6 di `LOCATION_INTEGRITY_VALIDATION_CHECKLIST.md` |
| 4–5 | Perpindahan / kecepatan tak wajar | PASS | e2e "simulated location jump" → backend `SUSPICIOUS`; `SAMPLE_MOVEMENT_IMPLAUSIBLE` (>70 m/s, satu pasang >300 m/s cukup) |
| 6 | Koordinat tidak konsisten | PASS | Unit: titik akhir vs titik kirim, EXIF vs titik, jarak jalan |
| 7 | Anomali korelasi network–GPS | **NOT IMPLEMENTED** | Ditunda (P7) |
| 8 | Kombinasi indikator | PASS | Poin anomali ≥ `warnAt` (3); fusion noisy-OR per grup (unit `location-fusion-scenarios`) |
| 9 | Satu indikator lemah tidak memicu | PASS | Indikator < `warnAt` hanya untuk reviewer (`weakIndicatorCount`) |
| 10 | Normal → suspicious memicu saat threshold | PASS | e2e jump; preflight ulang terbatas 6×/sesi (anti-oracle) |

Catatan: ambang `warnAt/mediumAt/highAt` **provisional dan belum dikalibrasi**. Akurasi deteksi tidak boleh diklaim sebelum checklist P5 selesai.

## Bagian 2C — Tampilan pop-up

| Butir | Dialog konfirmasi (SUSPICIOUS) | Modal native (MOCK_DETECTED) |
| --- | --- | --- |
| Di tengah, overlay | PASS (`bg-black/80`, `items-center` ≥sm) | PASS (`bg-black/[0.78]` + blur) |
| Di atas semua komponen | z-100 di dalam panel laporan | z-5000 via portal ke `body`; satu-satunya di atasnya z-9999 |
| Responsif desktop/mobile | PASS e2e 390×844; E2.15 desktop+ponsel | PASS visual 390×844 dan 1366×800 (antrean diisi lewat `sessionStorage`, modal teratas di tengah layar setelah splash) — [mobile](anti-spoofing-ui-evidence/citizen-mock-warning-time-mobile.png) · [desktop](anti-spoofing-ui-evidence/citizen-mock-warning-time-desktop.png) |
| Judul/pesan jelas, status benar | PASS (`data-status` = status backend, diuji e2e) | PASS unit |
| Waktu kejadian | PASS (WIB, dari `assessedAt` server) | PASS (diperbaiki 2026-12-01): "Waktu deteksi" dalam WIB dari `assessedAt` server pada ringkasan warga; tanpa waktu valid → "waktu tidak tersedia", tidak pernah jam perangkat. Unit `fake-gps-warning-modal`, `v5-capture` |
| Kode kejadian | ID pemeriksaan + versi ditampilkan | Sengaja disembunyikan (unit "hides assessment identifiers") |
| Tanpa data teknis sensitif | PASS: hanya topik kasar, tanpa kode alasan/skor/ambang (unit `location-integrity-p1-*`) | Menampilkan label alasan dari daftar putih |
| Tidak muncul berulang | PASS (muncul saat kirim saja) | PASS: antrean `sessionStorage` + `dismissedIds` per assessment ID |

## Bagian 2D — Interaksi

| Interaksi | Status | Catatan |
| --- | --- | --- |
| Tombol verifikasi | DIFFERENT | "Periksa kembali" mengambil ulang GPS dan membatalkan preflight lama |
| Close tidak menghapus status | PASS | Menutup modal hanya mengubah antrean UI; status tersimpan di server dan terlihat reviewer |
| Klik luar modal | PASS | Tidak ada handler klik overlay pada kedua dialog |
| ESC | **DIFFERENT** | Modal native menutup dengan ESC. Tidak ada gerbang keamanan yang terlewati (laporan tidak pernah diblokir), tetapi berbeda dari rencana QA |
| Refresh | PARTIAL | Modal native bertahan di tab yang sama (`sessionStorage`); tab/perangkat baru tidak |
| Pindah halaman | PASS | `LocationIntegrityNoticeHost` dipasang di `App.tsx`, bertahan antar-route |
| Login ulang | N/A | Pelaporan warga tidak memakai sesi login status deteksi |
| Kembali ke lokasi normal | PASS | Penilaian ulang saat kirim (versi preflight + 1); perubahan dicatat untuk reviewer |
| Deteksi berulang → tanpa duplikat | PASS | Dedup per `assessmentId` |

## Bagian 3 — Pemetaan status

| Status rencana QA | Padanan di sistem |
| --- | --- |
| NORMAL | `NORMAL` (tidak pernah disajikan sebagai bukti keaslian) |
| MONITORING | Indikator lemah di bawah `warnAt` → hanya reviewer; `LOW_QUALITY` untuk masalah kualitas sinyal (petunjuk ambil ulang di tempat terbuka) |
| SUSPICIOUS | `SUSPICIOUS` |
| HIGH RISK | `riskLevel = HIGH` + `MOCK_DETECTED`; tidak memblokir, diarahkan ke reviewer |
| VERIFIED / UNVERIFIED | Aksi reviewer (`location_integrity.reviewer_action`, termasuk `REQUEST_MORE_EVIDENCE`); penilaian asli tidak diubah |

## Bagian 4–5 — Antarhalaman dan DevTools

- Network: `POST /api/v5/location-integrity/preflight` lalu `POST /api/v5/cases`; e2e memverifikasi UI menampilkan status dan ID yang **sama persis** dengan respons backend, dan reviewer melihat ID yang sama (`GET /api/v5/cases/:id/review-detail`).
- Console: e2e E2.15 gagal bila ada error browser di semua route desktop/ponsel.
- Storage: hanya antrean notifikasi (ID assessment, kode alasan) di `sessionStorage`; tanpa koordinat.
- Audit: event `location.integrity_p1_assessed` dan `location_integrity.reviewer_action` di log hash-chained (e2e "no GPS trail" memeriksa setiap aksi tercatat).

## Bagian 7 — Kriteria kelulusan

| Kriteria | Status |
| --- | --- |
| GPS normal tanpa peringatan | PASS (skenario yang diuji) |
| Fake GPS terkonfirmasi memunculkan modal | **BLOCKED** — butuh aplikasi Android + Play Integrity |
| False positive 0 pada skenario normal | PASS pada skenario sintetis; belum ada data pilot |
| Modal duplikat 0 | PASS |
| Status konsisten setelah refresh | PARTIAL (lihat 2D) |
| Error UI 0 | PASS (E2.15) |
| Responsif | PASS untuk dialog konfirmasi; modal native belum teruji di browser |
| Sinkronisasi engine–UI | PASS (ID dan status identik dengan backend) |

## Keputusan yang perlu diambil pemilik produk

1. **ESC dan tombol "Saya Mengerti" pada modal native**: tetap boleh ditutup (sesuai aturan shadow-only), atau wajib tetap terbuka sampai warga memilih tindakan?
2. ~~Pesan izin lokasi ditolak hilang setelah 5 detik~~ — selesai: pesan tetap dengan langkah dan "Coba lagi".
3. ~~Waktu kejadian belum ada di modal native~~ — selesai: "Waktu deteksi" (WIB, waktu server).
4. Butir yang tidak bisa diuji di web (MOCK_DETECTED, korelasi jaringan) tetap **BLOCKED** sampai aplikasi Android dan P7 tersedia.
