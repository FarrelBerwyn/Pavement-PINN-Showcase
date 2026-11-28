# Prompt siap pakai untuk Claude Code

Jalankan `claude` di folder project, lalu tempel satu prompt per langkah. Tunggu sampai selesai
sebelum prompt berikutnya. Claude Code membaca `CLAUDE.md` sendiri, jadi aturan project sudah ikut.

---

## Prompt 1 — Kenali project dan pastikan hijau

```text
Baca CLAUDE.md, README.md, docs/IMPROVEMENTS_2026-11.md, docs/AUDIT_TRANSPARENCY.md dan
docs/REFERENCE_DATA.md. Lalu jalankan berurutan: npm install, npm run lint, npm test,
npm run build. Kalau ada yang gagal di mesin saya (Mac), cari penyebabnya dan perbaiki
tanpa melemahkan atau menghapus tes. Terakhir, jalankan npm run dev sebentar dan pastikan
http://localhost:3000/PavementPinn/ menjawab 200, lalu hentikan.
Laporkan dalam bahasa Indonesia: jumlah tes lulus/gagal/dilewati, hasil build, dan apa
pun yang kamu ubah (dengan alasan).
```

## Prompt 2 — Push ke repo GitHub milik saya

```text
Saya ingin project ini menjadi repo GitHub milik saya sendiri.
1. Pastikan tidak ada rahasia yang akan ikut: cek .gitignore mencakup .env, .data/,
   node_modules/, dist/, signing-key.pem, session-secret, log-pepper. Cari juga string yang
   mirip API key/token di seluruh repo dan laporkan kalau ada.
2. Kalau folder ini belum repo git: git init -b main, add, dan commit dengan pesan
   "PAVEMENT-PINN: final version".
3. Cek `gh auth status`. Kalau belum login, berhenti dan beri tahu saya perintahnya.
4. Buat repo private bernama pavement-pinn di akun saya dengan
   `gh repo create pavement-pinn --private --source=. --remote=origin --push`.
   Kalau nama sudah dipakai, pakai pavement-pinn-final.
5. Tunggu workflow CI di GitHub Actions selesai (`gh run watch`). Kalau gagal, perbaiki,
   commit, push lagi sampai hijau.
Beri saya URL repo di akhir.
```

## Prompt 3 — Demo end-to-end dan cek UI

```text
Jalankan aplikasi (npm run dev) dan, kalau bisa, layanan inference Python di port 8100
(lihat README). Lalu jalankan uji end-to-end Playwright yang relevan
(playwright.v5.config.ts dan playwright.config.ts). Kalau browser Playwright belum ada,
pasang dengan `npx playwright install chromium`. Perbaiki tes yang gagal karena bug nyata
di aplikasi; kalau tesnya yang usang terhadap perilaku yang memang disengaja, jelaskan
dulu sebelum mengubahnya. Laporkan alur yang lulus: lapor warga, triase, inspeksi,
rencana, perintah kerja, verifikasi, terbit laporan audit PDF, dan halaman /v/<docId>.
```

## Prompt 4 — Terbitkan contoh laporan audit dan uji verifikasinya

```text
Dengan server dev berjalan, buat satu kasus contoh sampai laporan audit PDF terbit
(pakai akun demo dan alur di tests/unit/v5-capture.test.ts sebagai acuan). Lalu:
1. Buka /api/v5/public/verify/<docId> dan pastikan semua checks true.
2. Login sebagai Auditor, unduh /api/v5/audit/export/prod, dan jalankan
   npm run audit:verify -- <file> --expect-key <fingerprint dari PDF>. Harus OK.
3. Ubah satu byte di salinan export, jalankan lagi, pastikan GAGAL di seq yang benar.
Simpan PDF contoh ke folder samples/ (jangan commit data .data/). Laporkan hasilnya.
```

## Prompt 5 — Siap produksi (Docker + kunci audit + jangkar waktu)

```text
Siapkan deployment produksi dengan docker compose sesuai Dockerfile, docker-compose.yml,
Caddyfile dan .env.example:
1. Buat .env (JANGAN di-commit) dengan SESSION_SECRET acak 64 hex, DEMO_AUTH=false,
   PUBLIC_URL, OTS_ENABLED=true.
2. Buat kunci Ed25519 untuk audit di luar folder data dan pasang lewat Docker secret
   sebagai AUDIT_SIGNING_KEY_FILE; ubah docker-compose.yml seperlunya.
3. Build dan jalankan `docker compose up -d --build` secara lokal, cek /api/health,
   /api/health/reference-data dan /api/v5/public/transparency/prod.
4. Tulis docs/DEPLOY_ID.md singkat (bahasa Indonesia) berisi langkah deploy ke VPS.
Jangan pernah menaruh kunci privat atau .env di git.
```

## Prompt 6 — Pasang data pack asli (hanya kalau Anda punya)

```text
Saya punya folder data asli docs/v5/data, docs/v6/data/prices dan template laporan di
<PATH-FOLDER>. Salin ke posisi yang sama di repo ini (timpa versi rekonstruksi), ubah
docs/REFERENCE_DATA_MANIFEST.json menjadi "pack": "original-full", jalankan npm test dan
pastikan tes yang sebelumnya "skipped: needs the original price data pack" sekarang lulus.
Jangan ubah angka di file data. Commit dan push.
```

## Prompt 7 — Putaran perbaikan berikutnya (boleh diulang)

```text
Lakukan review mendalam atas area berikut, satu per satu, dan perbaiki kelemahan yang kamu
temukan beserta tesnya: (a) server/v5/routes.ts — otorisasi per endpoint, validasi input,
rate limit; (b) location integrity — kualitas sinyal dan penjelasan untuk reviewer, tetap
shadow-only; (c) audit log dan laporan PDF — keterbacaan, struktur, verifikasi;
(d) inference/app/cv — robustnes dan pesan untuk petugas.
Aturan: ikuti CLAUDE.md; jangan menghapus atau melemahkan tes; tidak boleh mengarang angka
harga atau data; semua sinyal AI/GPS tetap berlabel dan tidak memutuskan sendiri.
Setelah tiap area: npm run lint, tes terkait, lalu commit dengan pesan yang jelas.
Di akhir: npm test, npm run build, push, dan ringkas perubahan dalam bahasa Indonesia.
```

---

### Tips

* `Shift + Tab` di Claude Code: mode auto-accept edits.
* `/clear` untuk memulai topik baru tanpa konteks lama; `Esc` untuk menghentikan langkah.
* Minta "buat rencana dulu sebelum mengubah kode" untuk perubahan besar.
