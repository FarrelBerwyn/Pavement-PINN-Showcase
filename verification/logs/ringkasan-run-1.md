# Ringkasan verifikasi menyeluruh (`npm run verify:all`)

Dijalankan: run 1/2 2026-11-29T01:32:27Z · selesai 2026-11-29T01:38:17.557Z · commit `3549c6f` · Node v26.13.1

**Hasil: SEMUA LULUS** — 10/10 tahap, 16/16 alur.

Jumlah tes: Node 741/741 lulus · Python 101/101 · Playwright default 6/6 · v5 13/13 · pembuktian alur 18/18.

## Tahap

| # | Tahap | Hasil | Durasi | Perintah | Log |
| --- | --- | --- | --- | --- | --- |
| 1 | Lint (tsc --noEmit) | LULUS | 4 s | `npm run lint` | verification/logs/01-lint.log |
| 2 | Typecheck termasuk suite e2e | LULUS | 4 s | `npx tsc -p tsconfig.e2e.json` | verification/logs/02-typecheck.log |
| 3 | npm test (unit + integrasi) | LULUS | 14 s | `/usr/local/bin/node ./node_modules/tsx/dist/cli.mjs --test --test-reporter=spec tests/**/*.test.ts` | verification/logs/03-test.log |
| 4 | pytest inference/ | LULUS | 7 s | `./inference/.venv/bin/python -m pytest -q -rA -p no:cacheprovider` | verification/logs/04-pytest.log |
| 5 | Build produksi (base "/") | LULUS | 2 s | `npm run build` | verification/logs/05-build.log |
| 6 | Playwright default (staf v6) | LULUS | 37 s | `npx playwright test --reporter=list,json` | verification/logs/06-e2e-default.log |
| 7 | Playwright v5 (golden path + integritas lokasi) | LULUS | 146 s | `npx playwright test -c playwright.v5.config.ts --reporter=list,json` | verification/logs/07-e2e-v5.log |
| 8 | Playwright pembuktian alur (e2e-verify, API + browser) | LULUS | 122 s | `npx playwright test -c playwright.verify.config.ts` | verification/logs/08-e2e-verify.log |
| 9 | Ketahanan (restart, AI mati, tabel hilang, rate limit) | LULUS | 7 s | `/usr/local/bin/node ./node_modules/tsx/dist/cli.mjs scripts/verify/resilience.ts` | verification/logs/09-ketahanan.log |
| 10 | Smoke test pasca-deploy (npm run smoke) ke server produksi lokal | LULUS | 6 s | `/usr/local/bin/node ./node_modules/tsx/dist/cli.mjs scripts/smoke/smoke.ts http://127.0.0.1:5397` | verification/logs/10-smoke.log |

## Matriks alur (E2)

| Alur | Hasil | Dibuktikan oleh (jumlah tes) | Bukti | Perlu cek manual |
| --- | --- | --- | --- | --- |
| E2.1 Warga — lapor (kamera, GPS, konfirmasi lokasi, kode lacak, ringkasan integritas) | LULUS | ✔ e2e-verify [E2.1] (1)<br>✔ e2e-v5 location-integrity-active (1)<br>✔ citizen submit presents an explicit location warning (1) | verification/screens/alur-warga-*.png, logs/flows/E2.1-citizen-report.json | Kamera dan GPS HP sungguhan |
| E2.2 Warga — lacak, bukti tambahan, konfirmasi pemantauan, draf pengaduan 30 hari | LULUS | ✔ e2e-verify [E2.2] (1)<br>✔ additional citizen evidence appends (1)<br>✔ complaint draft opens after 30 real days (1)<br>✔ a connected agency has no complaint draft before 30 days (1)<br>✔ e2e-verify [E2.5] (konfirmasi warga) (1) | verification/screens/alur-warga-6-pantau.png | – |
| E2.3 Fake GPS / integritas lokasi (10 skenario, panel reviewer, tanpa tuduhan, tidak ditolak) | LULUS | ✔ \[E2\.3\] normal (1)<br>✔ \[E2\.3\] EXIF elsewhere (1)<br>✔ \[E2\.3\] reused coordinate (1)<br>✔ active PINN location workflow binds citizen challenges (1)<br>✔ e2e-verify [E2.3] panel reviewer (1) | tests/unit/location-integrity-scenarios.test.ts, verification/screens/alur-reviewer-fake-gps.png | Mock-location Android native (belum tersambung) |
| E2.4 Login staf v6 (kode+PIN, terkunci, Kunci, kelola kode, isolasi instansi) | LULUS | ✔ \[E2\.4\] repeated wrong PINs (1)<br>✔ sign-in: first time makes a PIN (1)<br>✔ locking requires the remembered-device PIN (1)<br>✔ Team & Codes (1)<br>✔ another agency's case answers 404 (1) | logs/03-test.log, logs/06-e2e-default.log | – |
| E2.5 Alur kasus lengkap (jalur bahagia) sampai ditutup, PINN lewat inference asli | LULUS | ✔ e2e-verify [E2.5] (1)<br>✔ golden path (1)<br>✔ API walkthrough: report to accepted repair (1) | logs/flows/E2.5-happy-path.json | – |
| E2.6 Jalur alternatif/negatif (tolak & ulang, inspeksi ulang, rencana kembali, alih SK, gabung, rujuk SP4N-LAPOR!, tunda, bahaya, buka kembali bergaransi, TEMPORARY tanpa biaya) | LULUS | ✔ \[E2\.6\] alternative paths (1)<br>✔ \[E2\.6\] rework resubmitted (1)<br>✔ \[E2\.6\] triage paths (1)<br>✔ a PERMANENT plan needs a cost estimate (1) | logs/flows/E2.6-*.json | – |
| E2.7 Penentuan kewenangan (5 kota Jakarta, tol, Karawang, luar pilot, ambigu) | LULUS | ✔ e2e-verify [E2.7] (1)<br>✔ toll over an arterial: the citizen is asked (1)<br>✔ outside the pilot goes to SP4N-LAPOR (1) | logs/flows/E2.7-routing.json | – |
| E2.8 AI/CV (RDD2022 lewat Express, overlay, live, layanan mati) | LULUS | ✔ e2e-verify [E2.8] (1)<br>✔ a failed or refused AI analysis is recorded as unavailable (1)<br>✔ without the AI service nothing is made up (1)<br>✔ pytest test_cv_robustness (20)<br>✔ tahap ketahanan (AI dimatikan) (1) | verification/ai/overlay-*.jpg, logs/flows/E2.8-ai-cv.json, logs/ketahanan.md | – |
| E2.9 PINN/MLET (skenario kendaraan, regangan, P10 ≤ P50 ≤ P90) | LULUS | ✔ e2e-verify [E2.9] (1)<br>✔ vehicle scenario: each preset reaches MLET per axle (1)<br>✔ pytest test_api (Monte Carlo) (4) | logs/flows/E2.9-pinn.json | – |
| E2.10 Harga & biaya (impor CSV, TODO_VERIFY, opsi, aturan 20 %, desimal) | LULUS | ✔ e2e-verify [E2.10] (1)<br>✔ the price book takes decimal prices (1)<br>✔ a price import is validated, OM only (1) | logs/flows/E2.10-prices.json | – |
| E2.11 Laporan audit & anti-manipulasi (PDF, /v/, transparansi, ekspor, 4 manipulasi, OTS) | LULUS | ✔ \[E2\.11\] audit report (1)<br>✔ \[E2\.11\] verification page (1)<br>✔ offline verifier: an untouched export passes (1)<br>✔ OpenTimestamps: detached \.ots file (1) | verification/pdf/, logs/tamper/*.txt, screens/alur-verifikasi-*.png | – |
| E2.12 Privasi (tanpa data pribadi, 4 desimal, foto tanpa EXIF, hapus → tombstone) | LULUS | ✔ e2e-verify [E2.12] (1)<br>✔ public coordinates are rounded to 4 decimals (1)<br>✔ DELETE case HTTP authorization (1) | logs/flows/E2.12-privacy.json | – |
| E2.13 Hak akses (7 peran × endpoint penting) | LULUS | ✔ e2e-verify [E2.13] (1)<br>✔ another agency's case answers 404 (1) | logs/matriks-akses.md | – |
| E2.14 Ketahanan (restart, idempoten, rate limit, AI mati, tabel hilang) | LULUS | ✔ tahap ketahanan (1)<br>✔ e2e-verify [E2.14] (1)<br>✔ a 5xx answer is not kept (1) | logs/ketahanan.md | – |
| E2.15 Tampilan: semua route, desktop & HP, tanpa error console/aset 404 | LULUS | ✔ e2e-verify [E2.15] (1) | verification/screens/desktop-*.png, hp-*.png, logs/sapuan-route.md | Cek visual di HP sungguhan |
| E2.16 Build produksi (health, referensi, transparansi, SPA, demo mati) | LULUS | ✔ e2e-verify [E2.16] (1)<br>✔ npm run smoke (1) | logs/flows/E2.16-production.json, logs/10-smoke.log | – |

Semua server dijalankan dari `dist/server.cjs` dengan `NODE_ENV=production`, `DEMO_AUTH=false`, `SESSION_SECRET` acak dan `DATA_DIR` sementara; layanan AI asli (FastAPI + OpenVINO) di port 8100. Isi `.data/` tidak disimpan.
