# Ketahanan (E2.14)

Build produksi (dist/server.cjs, NODE_ENV=production, DEMO_AUTH=false, batas bawaan) + layanan inference asli.

| Langkah | Hasil | Rincian |
| --- | --- | --- |
| 1. Server dimatikan paksa di tengah alur, lalu dinyalakan lagi | LULUS | kasus CASE-d3cc1b42872ada22: setelah SIGKILL start berikutnya membuktikan kunci basi (PID 85594 tidak berjalan), menghapusnya dan mencatat di log; server kedua yang hidup bersamaan tetap ditolak; state ACCEPTED v4 utuh; rantai 9 event valid; transisi berikutnya HTTP 200; rantai 10 event valid |
| 2. Kirim ulang dengan Idempotency-Key yang sama | LULUS | dua kiriman → satu kasus CASE-26c09a5fcc30c4c6 |
| 3. Batas permintaan (rate limit) sesi perangkat | LULUS | kode: 200, 200, 200, 200, 200, 200, 200, 200, 200, 429, 429, 429 (batas produksi 10/menit per IP; percobaan sebelumnya ikut dihitung) |
| 4. Layanan AI dimatikan | LULUS | foto ditolak HTTP 422 (PRIVACY_UNAVAILABLE); live HTTP 503 INFERENCE_UNAVAILABLE; PINN HTTP 200 PINN_UNAVAILABLE; tidak ada hasil palsu |
| 5. Tabel referensi hilang | LULUS | server tetap jalan (/api/health 200); /api/health/reference-data melaporkan hilang: v5/data/authorities_jakarta.csv |
