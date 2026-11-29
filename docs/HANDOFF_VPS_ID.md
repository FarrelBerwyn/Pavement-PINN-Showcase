# Serah-terima VPS — untuk pengelola server

Dokumen ini untuk orang teknis yang akan memasang dan merawat PAVEMENT-PINN di satu VPS, tanpa perlu
mengenal isi kodenya. Langkah klik-demi-klik pemasangan ada di [`DEPLOY_ID.md`](DEPLOY_ID.md); dokumen ini
merangkum **apa yang harus dijaga**.

> Status pengujian: semua alur aplikasi terbukti otomatis pada build produksi (`npm run verify:all`,
> lihat [`verification/RINGKASAN.md`](../verification/RINGKASAN.md)). `docker compose build` **belum
> diuji** karena Docker tidak tersedia di mesin pengembang. Uji dulu di VPS cadangan.

## 1. Gambaran singkat

PAVEMENT-PINN adalah aplikasi lapor jalan rusak: warga memotret, instansi memeriksa dan memperbaiki,
setiap langkah menjadi catatan audit bertanda tangan digital (Ed25519, rantai hash, pohon Merkle).

```
Internet ──HTTPS──► caddy (80/443, sertifikat otomatis)
                       │
                       ▼
                    app (Node 22, port 3100, web + API, menyimpan data di /data)
                       │ HTTP internal
                       ▼
                    inference (Python 3.11, port 8100: penyamar wajah, deteksi kerusakan, fisika jalan)
```

Tiga layanan di `docker-compose.yml`. Hanya Caddy yang membuka port ke luar.

## 2. Kebutuhan server

| Sumber daya | Minimum | Disarankan | Catatan |
| --- | --- | --- | --- |
| CPU | 4 vCPU x86-64 | 8 vCPU | Layanan AI berjalan di CPU (OpenVINO). |
| RAM | 8 GB | 16 GB | inference ±2–3 GB, app ±0,5 GB, Chromium saat cetak PDF ±0,3 GB. |
| Disk | 40 GB SSD | 80 GB | Image ±4 GB; foto bukti terenkripsi tumbuh ±0,5 MB per foto. |
| OS | Ubuntu 22.04/24.04 | | Docker Engine + compose plugin. |
| Jaringan | IP publik, port 80 dan 443 | | Domain dengan A record ke IP ini. |

## 3. Variabel lingkungan

Semua diisi di `.env` di samping `docker-compose.yml` (izin `chmod 600`). Contoh lengkap tanpa nilai
rahasia: [`.env.example`](../.env.example). Jangan pernah commit `.env`.

| Variabel | Wajib? | Contoh | Penjelasan |
| --- | --- | --- | --- |
| `DOMAIN` | **wajib** | `lapor.contoh.id` | Domain yang dilayani Caddy (HTTPS otomatis). |
| `SESSION_SECRET` | **wajib** | (64 karakter hex) | Kunci tanda tangan sesi login, ≥ 32 karakter. Ganti = semua orang login ulang. |
| `DEMO_AUTH` | **wajib `false`** | `false` | Akun demo tanpa sandi. Image sudah `false`; jangan diubah. |
| `PUBLIC_URL` | disarankan | `https://lapor.contoh.id` | Alamat yang dicetak di QR laporan PDF dan badge kode. Origin saja, tanpa `/` di akhir. |
| `AUDIT_SIGNING_KEY_FILE` | disarankan | `/run/secrets/audit_signing_key` | Diisi otomatis oleh `docker-compose.audit-key.yml`. Lihat §4. |
| `AUDIT_SIGNING_KEY_ID` | opsional | `srv-2026-01` | Ganti hanya saat rotasi kunci. |
| `AUDIT_RETIRED_PUBLIC_KEYS_JSON` | opsional | `{"srv-2026-01":"-----BEGIN PUBLIC KEY-----\n…"}` | Kunci publik lama setelah rotasi, supaya catatan lama tetap terverifikasi. |
| `OTS_ENABLED` | opsional | `false` | `true` = hash titik periksa dijangkarkan ke Bitcoin lewat kalender OpenTimestamps (hanya 32 byte hash keluar). |
| `OTS_CALENDARS` | opsional | (bawaan 3 kalender publik) | Daftar URL kalender, pisahkan koma. |
| `INFERENCE_URL` | sudah diatur | `http://inference:8100` | Diatur di compose; jangan diubah. |
| `DATA_DIR` | sudah diatur | `/data` | Diatur di compose (volume `./data`). |
| `V5_DELETION_LEDGER_PATH` / `_REQUIRED` | sudah diatur | `/deletion-ledger/case-deletions.jsonl` / `true` | Buku penghapusan di volume terpisah (§6). |
| `INFERENCE_MAX_CONCURRENCY` / `INFERENCE_MAX_QUEUE` | opsional | `2` / `8` | Batas panggilan AI bersamaan dari app. |
| `AUTHORITY_LOOKUP` | opsional | `off` | `off` mematikan pencarian wilayah daring (OpenStreetMap); bawaan menyala. |
| `REFERENCE_DATA_DIR` | opsional | (bawaan `docs/` di image) | Folder tabel harga/upah/kantor bila memakai paket data asli. |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE` | sudah diatur di image | `/usr/bin/chromium` | Browser untuk mencetak PDF laporan audit. |
| `FINGERPRINT_*`, `VITE_FINGERPRINT_*` | opsional | (mati) | Penyedia sinyal perangkat pihak ketiga (shadow-only). Biarkan mati kecuali ada kontrak. |
| `V5_*_LIMIT`, `V6_*_LIMIT` | **jangan diisi** | – | Hanya untuk tes otomatis (menaikkan batas permintaan). Di produksi biarkan kosong. |

## 4. Membuat rahasia

```bash
openssl rand -hex 32                                    # SESSION_SECRET
mkdir -p secrets && chmod 700 secrets
openssl genpkey -algorithm ed25519 -out secrets/audit_signing_key.pem   # kunci audit Ed25519
chmod 400 secrets/audit_signing_key.pem
```

Jalankan dengan secret: `docker compose -f docker-compose.yml -f docker-compose.audit-key.yml up -d --build`.
Catat sidik jari kunci (perintah di `DEPLOY_ID.md` §8) dan berikan ke pemilik/auditor; sidik jari itu
juga tercetak di setiap PDF.

## 5. Langkah pemasangan (ringkas)

1. Pasang Docker; `git clone`; `cp .env.example .env`; isi §3.
2. Buat kunci audit (§4).
3. `docker compose build`
4. Buku penghapusan, sekali: `docker compose run --rm --no-deps app sh -c 'test -f /deletion-ledger/case-deletions.jsonl || : > /deletion-ledger/case-deletions.jsonl'`
5. `docker compose -f docker-compose.yml -f docker-compose.audit-key.yml up -d`
6. OM pertama tiap instansi: `docker compose stop app` lalu `docker compose run --rm --no-deps app node dist/bootstrap-agency.cjs --data-dir /data --id … --name … --kind … --region … --authority … --jurisdiction "…|…|…" --om-name "…"`, lalu `docker compose start app`. Kode masuk tampil sekali; serahkan ke OM. Rincian: `DEPLOY_ID.md` §9.
7. Dari komputer mana pun: `npm run smoke -- https://lapor.contoh.id --expect-key <sidik-jari>` → harus `OK`.

## 6. Data yang WAJIB dipertahankan dan dicadangkan

| Lokasi | Isi | Kalau hilang |
| --- | --- | --- |
| `./data/` (volume app `/data`) | Kasus, **log audit** `v5/events-*.jsonl`, titik periksa, foto bukti terenkripsi, workspace instansi, kunci sesi/HMAC | Semua laporan dan bukti hilang; log audit tidak bisa dibuat ulang. |
| volume `pavement-pinn_v5_deletion_ledger` | Buku penghapusan kasus (tombstone) | Server menolak start (sengaja); kasus terhapus bisa "hidup lagi" dari cadangan lama. |
| `./secrets/audit_signing_key.pem` | Kunci tanda tangan audit | Catatan baru ditandatangani kunci lain; sidik jari di PDF lama tidak cocok lagi dengan server. |
| `.env` | Rahasia sesi dan konfigurasi | Semua orang login ulang; konfigurasi harus diisi ulang. |
| `./models/` | Model AI (di repo, bisa diambil ulang) | Ambil ulang dari git. |

### Jadwal cadangan

- **Harian** (mis. 02.00 WIB, cron): `data/`, volume buku penghapusan, `secrets/`, `.env` → arsip terenkripsi
  di luar VPS (object storage / server lain). Simpan minimal 30 harian + 12 bulanan.
- **Sebelum setiap update** versi: cadangan manual yang sama.

```bash
# contoh skrip cadangan (jalankan sebagai root lewat cron)
cd /opt/pavement-pinn
ts=$(date +%F-%H%M)
tar -czf /backup/pp-data-$ts.tgz data secrets .env
docker run --rm -v pavement-pinn_v5_deletion_ledger:/l -v /backup:/b alpine tar -czf /b/pp-ledger-$ts.tgz -C /l .
```

### Restore dan uji restore (lakukan sebulan sekali di VPS cadangan)

1. `docker compose down` (di VPS cadangan).
2. Ekstrak `pp-data-*.tgz` ke folder project; pulihkan volume buku penghapusan dari `pp-ledger-*.tgz`.
3. `docker compose -f docker-compose.yml -f docker-compose.audit-key.yml up -d`.
4. `npm run smoke -- https://domain-cadangan --expect-key <sidik-jari>` → `OK`, dan jumlah event di
   `/api/v5/public/chain/prod/verify` sama dengan saat cadangan dibuat.
5. Unduh ekspor audit sebagai Auditor dan jalankan `npm run audit:verify -- <file> --expect-key <sidik-jari>` → `OK`.

## 7. Update versi tanpa kehilangan data

1. Cadangan manual (§6).
2. `git fetch && git checkout <tag baru>` (mis. `v1.0.0-rc1`).
3. `docker compose -f docker-compose.yml -f docker-compose.audit-key.yml up -d --build`
4. `npm run smoke -- https://lapor.contoh.id --expect-key <sidik-jari>`.

Data ada di volume dan folder `data/`, jadi build ulang image tidak menyentuhnya.

### Rollback

`git checkout <tag lama>` lalu `docker compose … up -d --build`. Kalau versi baru sudah menulis data
yang tidak dikenal versi lama, pulihkan cadangan yang dibuat sebelum update (§6). Jangan pernah
"memperbaiki" log audit dengan mengedit file.

## 8. Log dan pemantauan

- Log: `docker compose logs -f app`, `docker compose logs -f inference`, `docker compose logs caddy`.
- Kesehatan (pantau tiap 1–5 menit dari luar, mis. Uptime Kuma/UptimeRobot): `GET https://domain/api/health` → 200.
- Integritas: `GET https://domain/api/v5/public/chain/prod/verify` → `"ok": true` (cek harian).
- Tabel referensi: `GET https://domain/api/health/reference-data` → daftar `missing` kosong.
- Disk: peringatan bila sisa < 20 %.

### Setelah server mati mendadak (crash, OOM, listrik)

Server menyimpan kunci `data/.pavement-pinn-single-instance.lock` supaya dua proses tidak menulis data
yang sama. Kunci itu mencatat PID, nama host (di Docker: ID container), boot id Linux, dan waktu.
Setelah mati mendadak, start berikutnya **menghapus kunci basi secara otomatis hanya bila terbukti**
pemiliknya sudah tidak berjalan, dan selalu di host/container yang sama:

| Keadaan kunci lama | Hasil |
| --- | --- |
| Host sama, PID tercatat tidak berjalan | dipulihkan otomatis |
| Host sama, PID tercatat = PID proses baru (container yang di-restart, PID 1 lagi) dan kunci ditulis sebelum proses baru mulai | dipulihkan otomatis |
| Host sama, boot id berubah (mesin sudah reboot) | dipulihkan otomatis |
| PID tercatat masih berjalan (server lain hidup) | **ditolak** |
| Host/container lain (mis. container kedua dengan volume `data/` yang sama) | **ditolak** |
| Kunci rusak, atau dari versi lama tanpa nama host | **ditolak** |

Setiap pemulihan tercatat di log app sebagai satu baris
`[file-store-guard] RECOVERED a stale single-instance lock in … Previous owner: pid=… hostname=…`.
Cek dengan `docker compose logs app | grep RECOVERED`. Dua pemulihan sekaligus dicegah oleh kunci kedua
`….lock.recovery` (tes: lima proses berebut kunci basi yang sama → tepat satu yang jalan).

Dengan `restart: unless-stopped`, container yang crash di-restart dengan ID yang sama, jadi pulih sendiri.
**Jangan** memberi service `app` `hostname:` tetap atau `network_mode`/`uts: host`, dan jangan menjalankan
dua container app pada `data/` yang sama: pemeriksaan "PID 1 = PID 1" hanya aman karena setiap
container punya nama host sendiri.

Bila start tetap ditolak (pesan *"remove the stale lock manually"*, misalnya container dibuat ulang
dengan `docker compose up` setelah crash sehingga ID-nya berganti), lakukan langkah manual:

1. `docker compose stop app` dan pastikan tidak ada proses app lain yang memakai `data/` (`docker ps`).
2. Hapus kunci: `rm data/.pavement-pinn-single-instance.lock` (dan `data/.pavement-pinn-single-instance.lock.recovery` bila ada).
3. `docker compose start app`, lalu cek `/api/v5/public/chain/prod/verify` → `"ok": true`.

Bukti: `tests/unit/file-store-guard.test.ts`, `tests/integration/multi-port-runtime.test.ts`, dan tahap
ketahanan `verification/logs/ketahanan.md` (server di-SIGKILL → start berikutnya pulih otomatis,
server kedua yang hidup bersamaan ditolak).

## 9. Yang DILARANG

- Menghapus atau mengedit isi `data/` (terutama `v5/events-*.jsonl`). Log audit bersifat append-only;
  satu byte berubah membuat semua pemeriksaan gagal.
- Membuat ulang kunci audit "karena hilang" tanpa memberi tahu pemilik — sidik jari di semua PDF lama
  tidak akan cocok. Rotasi kunci hanya dengan `AUDIT_SIGNING_KEY_ID` baru dan kunci lama di
  `AUDIT_RETIRED_PUBLIC_KEYS_JSON`.
- `DEMO_AUTH=true` di produksi (membuka akun tanpa sandi).
- Mengisi `V5_*_LIMIT` / `V6_*_LIMIT` di produksi (mematikan perlindungan banjir permintaan).
- Membuka port 3100 atau 8100 ke internet; hanya Caddy (80/443) yang boleh terbuka.
- Menjalankan dua container app pada folder `data/` yang sama.
- Commit `.env`, `secrets/`, atau isi `data/` ke git.

## 10. Kontak masalah

Kirim ke pemilik: keluaran `npm run smoke`, `docker compose ps`, 200 baris terakhir `docker compose logs app`,
dan hasil `/api/v5/public/chain/prod/verify`. Jangan kirim isi `.env`, `secrets/` atau `data/`.
