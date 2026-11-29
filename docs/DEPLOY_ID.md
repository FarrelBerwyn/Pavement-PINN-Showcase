# Deploy ke VPS (bahasa sederhana)

Panduan ini memasang PAVEMENT-PINN di satu server Linux (VPS) dengan Docker. Hasilnya: aplikasi
bisa dibuka di `https://domain-anda`, HTTPS otomatis (Let's Encrypt lewat Caddy), layanan AI berjalan
di server yang sama, dan log audit ditandatangani dengan kunci yang disimpan terpisah.

> Catatan jujur: pada putaran otomatis 2026-11-29, `docker compose build` **belum bisa diuji**
> karena Docker tidak tersedia di mesin pengembang. Langkah di bawah mengikuti `docker-compose.yml`
> dan `Dockerfile` yang ada. Uji dulu di VPS cadangan sebelum dipakai warga.

## 1. Yang perlu disiapkan

- VPS Ubuntu 22.04 atau 24.04, minimal 4 vCPU dan 8 GB RAM (layanan AI butuh memori).
- Nama domain, misalnya `lapor.contoh.id`, dengan **A record** yang menunjuk ke IP publik VPS.
- Port **80** dan **443** terbuka (untuk HTTPS). Port lain tidak perlu dibuka.
- Akses SSH ke VPS.

## 2. Pasang Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"     # lalu keluar dan masuk SSH lagi
docker --version && docker compose version
```

(Atau jalankan `bash scripts/vm_setup.sh` di VPS; skrip itu memasang Docker dan membuka port 80/443.)

## 3. Ambil kode

```bash
git clone https://github.com/muhammadkiro516-netizen/pavement-pinn.git
cd pavement-pinn
mkdir -p data
```

Model deteksi kerusakan dan model penyamar wajah sudah ada di repo (`models/`). Model CLIP dan SLM
bersifat opsional dan tidak ada di git (lihat komentar di `inference/Dockerfile`).

## 4. Isi file `.env` (rahasia, jangan di-commit)

```bash
cp .env.example .env
chmod 600 .env
openssl rand -hex 32        # salin hasilnya untuk SESSION_SECRET
nano .env
```

Isi minimal (hapus tanda `#` di depan baris yang dipakai):

```ini
DOMAIN=lapor.contoh.id
SESSION_SECRET=<hasil openssl rand -hex 32, minimal 32 karakter>
DEMO_AUTH=false
PUBLIC_URL=https://lapor.contoh.id
OTS_ENABLED=false
```

Penjelasan:

| Variabel | Arti |
| --- | --- |
| `DOMAIN` | Domain yang dilayani Caddy; sertifikat HTTPS dibuat otomatis untuk domain ini. |
| `SESSION_SECRET` | Kunci penanda tangan sesi login. **Wajib** di produksi, minimal 32 karakter, rahasia. Kalau diganti, semua orang harus login ulang. |
| `DEMO_AUTH=false` | Mematikan akun contoh tanpa kata sandi. Wajib `false` di produksi (Dockerfile juga sudah mengaturnya). |
| `PUBLIC_URL` | Alamat yang dicetak di QR laporan audit PDF. Isi asal (origin) saja, tanpa garis miring di akhir. |
| `OTS_ENABLED` | `true` = titik periksa log audit dijangkarkan ke Bitcoin lewat kalender OpenTimestamps gratis (hanya hash 32 byte yang dikirim keluar). Biarkan `false` kalau server tidak boleh menghubungi layanan luar. |

`VITE_BASE_PATH` tidak perlu diisi: image Docker dibangun untuk alamat `/`.

## 5. Kunci tanda tangan log audit (sangat disarankan)

Tanpa langkah ini, kunci dibuat otomatis di `data/v5/signing-key.pem`, jadi orang yang bisa mengubah
folder `data/` juga bisa menandatangani ulang log. Simpan kunci di luar `data/` sebagai Docker secret:

```bash
mkdir -p secrets && chmod 700 secrets
openssl genpkey -algorithm ed25519 -out secrets/audit_signing_key.pem
chmod 400 secrets/audit_signing_key.pem
```

(Di macOS, `openssl` bawaan tidak mendukung ed25519. Pakai Node:
`node -e "const c=require('crypto');process.stdout.write(c.generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'}))" > secrets/audit_signing_key.pem`.)

Kalau server sudah pernah berjalan dan Anda ingin **mempertahankan kunci lama** (supaya sidik jari
di PDF lama tetap sama), salin kunci lama alih-alih membuat baru:
`cp data/v5/signing-key.pem secrets/audit_signing_key.pem`.

Folder `secrets/` sudah di-`.gitignore`. Simpan salinan kunci di tempat aman di luar server:
**kunci yang hilang tidak bisa dibuat ulang**, dan sidik jarinya tercetak di setiap laporan.

## 6. Siapkan buku penghapusan (sekali, sebelum start pertama)

Server sengaja menolak start kalau buku catatan penghapusan kasus hilang, supaya volume yang hilang
tidak diam-diam "menghidupkan" kasus yang sudah dihapus. Buat filenya sekali:

```bash
docker compose build
docker compose run --rm --no-deps app sh -c 'test -f /deletion-ledger/case-deletions.jsonl || : > /deletion-ledger/case-deletions.jsonl'
```

## 7. Nyalakan

Dengan kunci audit sebagai secret (langkah 5):

```bash
docker compose -f docker-compose.yml -f docker-compose.audit-key.yml up -d --build
```

Tanpa langkah 5: `docker compose up -d --build`.

## 8. Periksa

```bash
docker compose ps                                  # app, inference, caddy: running
curl -s https://lapor.contoh.id/api/health
curl -s https://lapor.contoh.id/api/health/reference-data
docker compose logs --tail=50 app
```

Buka `https://lapor.contoh.id` di HP. Coba lapor dengan kamera; foto ditolak bila layanan AI mati,
karena wajah harus disamarkan dulu (ini disengaja).

Periksa sidik jari kunci audit yang dipakai server:

```bash
docker compose exec app node -e "const c=require('crypto');const k=c.createPublicKey(c.createPrivateKey(require('fs').readFileSync(process.env.AUDIT_SIGNING_KEY_FILE||'/data/v5/signing-key.pem')));console.log(c.createHash('sha256').update(k.export({type:'spki',format:'der'})).digest('hex'))"
```

Catat sidik jari ini di tempat terpisah. Auditor memakainya untuk
`npm run audit:verify -- <export.json> --expect-key <sidik-jari>`.

## 9. Operations Manager pertama (sekali per instansi)

Staf masuk dengan **kode + PIN**. OM pertama sebuah instansi dibuat dengan skrip `bootstrap:agency`
(di image produksi: `dist/bootstrap-agency.cjs`). Skrip ini:

- membuat instansi, wilayah kewenangannya, dan satu Operations Manager;
- mencetak **kode masuk SEKALI** di layar (yang disimpan hanya hash-nya; PIN dibuat OM sendiri saat masuk pertama);
- mencatat satu event `agency.bootstrapped` di rantai audit (tanpa nama orang);
- menolak jalan kedua kali untuk instansi yang sama;
- menolak jalan selama server memakai folder data yang sama (matikan `app` dulu).

```bash
docker compose stop app
docker compose run --rm --no-deps app node dist/bootstrap-agency.cjs --data-dir /data \
  --id dpupr-karawang --name "Dinas PUPR Kabupaten Karawang" --kind KABUPATEN --region 3215 \
  --authority pemkab-karawang --jurisdiction "Karawang|KABUPATEN|SK Bupati 12/2024" \
  --om-name "Nama OM" --om-title "Kepala Seksi"
docker compose start app
```

| Argumen | Arti |
| --- | --- |
| `--id` | ID instansi, huruf kecil/angka/minus (dipakai di sistem). |
| `--name` | Nama resmi instansi. |
| `--kind` | `NASIONAL`, `PROVINSI`, `KABUPATEN`, `KOTA`, `DESA` atau `TOL`. |
| `--region` | Kode wilayah BPS (mis. `3215` Karawang, `3172` Jakarta Timur). |
| `--authority` | Authority id dari data penentuan kewenangan (pisahkan koma). |
| `--jurisdiction` | `wilayah\|status jalan\|nomor SK`, boleh diulang. Laporan di wilayah itu masuk ke instansi ini. |
| `--om-name`, `--om-title` | Nama dan jabatan OM pertama. |

Berikan kode langsung kepada OM (jangan lewat chat grup). OM membuka `https://domain/login/`, memasukkan
kode, lalu membuat PIN. Anggota tim berikutnya dibuat OM dari menu **Tim & Kode**.

Kalau kode hilang **sebelum** OM pernah masuk: `... node dist/bootstrap-agency.cjs --data-dir /data --reissue-code --id dpupr-karawang`
(kode lama langsung tidak berlaku; tercatat di audit). Setelah OM pernah masuk, kode diperbarui dari aplikasi.

Di luar Docker (komputer pengembang): `npm run bootstrap:agency -- --data-dir .data --id ...` (argumen
sama; kalau ada yang kosong dan dijalankan di terminal, skrip menanyakannya).

## 10. Cadangan (backup)

Yang wajib dicadangkan, minimal harian, ke tempat di luar VPS:

- folder `data/` (kasus, log audit, foto terenkripsi, workspace),
- volume `v5_deletion_ledger` (buku penghapusan),
- `secrets/audit_signing_key.pem` dan `.env` (rahasia, simpan terenkripsi).

Contoh:

```bash
tar -czf backup-$(date +%F).tgz data secrets .env
docker run --rm -v pavement-pinn_v5_deletion_ledger:/l -v "$PWD":/b alpine tar -czf /b/ledger-$(date +%F).tgz -C /l .
```

Log audit bersifat append-only: jangan pernah mengedit atau menghapus baris `events-*.jsonl`.

## 11. Memperbarui aplikasi

```bash
git pull
docker compose -f docker-compose.yml -f docker-compose.audit-key.yml up -d --build
```

## 12. Masalah yang sering terjadi

| Gejala | Penyebab dan solusi |
| --- | --- |
| `app` berhenti dengan `CASE_DELETION_LEDGER_MISSING` | Langkah 6 belum dijalankan. |
| HTTPS gagal, Caddy mencoba terus | A record domain belum menunjuk ke VPS, atau port 80/443 tertutup. |
| Semua orang ter-logout setelah restart | `SESSION_SECRET` kosong atau kurang dari 32 karakter. |
| Foto laporan selalu ditolak | Layanan `inference` mati atau model privasi hilang: `docker compose logs inference`. |
| QR di PDF membuka alamat yang salah | Isi `PUBLIC_URL` dengan alamat publik, lalu terbitkan ulang laporan. |
