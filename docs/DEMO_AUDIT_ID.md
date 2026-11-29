# Demo: laporan audit yang tidak bisa diubah diam-diam

Panduan ini untuk presentasi. Isinya: satu laporan jalan rusak berjalan dari warga sampai perbaikan
diterima, lalu terbit **laporan audit PDF**. Setelah itu kita tunjukkan dua hal:

1. Catatan aslinya **lolos** pemeriksaan.
2. Kalau **satu byte saja** diubah, pemeriksaan **gagal** dan menunjuk tepat catatan mana yang diubah.

Semua data di demo ini adalah data uji (staf uji, foto sintetis berupa kotak abu-abu acak). Ini bukan
data lapangan dan angka yang "dilaporkan" regu hanyalah isian demo.

## Persiapan (sekali saja)

```bash
npm install
# Layanan AI (dipakai untuk menyamarkan wajah di foto dan membuat sidik jari foto)
cd inference
python3.12 -m venv .venv
.venv/bin/pip install numpy scipy fastapi "uvicorn[standard]" pydantic pytest httpx "pillow>=11" pillow-heif opencv-python-headless openvino
cd ..
```

PDF dibuat dengan browser Chromium. Kalau `npx playwright install chromium` tidak bisa (misalnya
internet lambat), pakai Google Chrome yang sudah terpasang. Skrip demo mencarinya sendiri di lokasi
umum. Kalau tidak ketemu, tunjukkan lokasinya:

```bash
export PLAYWRIGHT_CHROMIUM_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

## Cara cepat: satu perintah

```bash
npm run demo:audit
```

Perintah ini:

1. menyiapkan folder data demo baru di `.data/demo-audit/run-<waktu>/` (tidak menyentuh data Anda yang lain);
2. membuat akun staf uji (kode dan PIN hanya tersimpan di folder itu);
3. menyalakan layanan AI (port 8100) dan server aplikasi terpisah (port 3300);
4. menjalankan alur lengkap lewat API: laporan warga → diterima → inspeksi → rencana → disetujui orang
   lain (pemisahan tugas) → perintah kerja → foto tiap tahap perbaikan → diperiksa pengawas → diterima;
5. menerbitkan laporan audit PDF;
6. memeriksa halaman verifikasi publik (semua pemeriksaan harus benar);
7. mengunduh ekspor audit sebagai Auditor, lalu memeriksanya secara offline (harus **OK**);
8. mengubah 1 byte pada **salinan** ekspor, lalu memeriksanya lagi (harus **GAGAL** di nomor catatan yang benar);
9. mematikan server yang tadi dinyalakan.

Hasilnya ada di folder `samples/`:

| Berkas | Isi |
| --- | --- |
| `samples/laporan-audit-contoh.pdf` | Contoh laporan audit yang terbit |
| `samples/verifikasi-dokumen.json` | Jawaban halaman verifikasi publik (semua pemeriksaan `true`) |
| `samples/hasil-verifikasi-audit.md` | Keluaran pemeriksa offline: yang berhasil dan yang gagal |

Ekspor audit lengkap (asli dan salinan yang diubah) disimpan di
`.data/demo-audit/run-<waktu>/demo-exports/` dan tidak ikut di-commit.

## Untuk presentasi di layar: biarkan server menyala

```bash
npm run demo:audit -- --keep
```

Setelah selesai, skrip menuliskan dua alamat:

- aplikasi: `http://127.0.0.1:3300/PavementPinn/`
- halaman verifikasi dokumen: `http://127.0.0.1:3300/PavementPinn/v/DOC-…-v1`

Buka halaman verifikasi, lalu unggah `samples/laporan-audit-contoh.pdf`: sidik jarinya cocok.
Tekan `Ctrl+C` di terminal untuk mematikan semuanya.

## Menjelaskan langkah demi langkah (perintah manual)

Kalau ingin menunjukkan pemeriksaannya sendiri di terminal, pakai berkas dari folder `demo-exports`.
Sidik jari kunci ada di `samples/verifikasi-dokumen.json` (`signingKey.fingerprintSha256`) dan juga
tercetak di halaman terakhir PDF.

**1. Periksa dokumen lewat halaman publik** (server harus menyala, misalnya dengan `--keep`):

```bash
curl -s http://127.0.0.1:3300/api/v5/public/verify/DOC-KRW-XXXXXX-v1 | python3 -m json.tool
```

Lihat bagian `checks`: `eventLogIntact`, `checkpointRootMatches`, `issuedEventFound`,
`storedFileMatchesLog` harus `true`, dan `firstFailure` harus `null`.

**2. Periksa ekspor audit secara offline** (tanpa server):

```bash
npm run audit:verify -- .data/demo-audit/run-<waktu>/demo-exports/audit-export-prod.json --expect-key <sidik-jari>
```

Hasil yang diharapkan: baris terakhir `OK: the export is internally consistent and signed.`

**3. Ubah satu byte pada salinan, lalu periksa lagi:**

```bash
npm run audit:verify -- .data/demo-audit/run-<waktu>/demo-exports/audit-export-prod.TAMPERED-COPY.json --expect-key <sidik-jari>
```

Hasil yang diharapkan: `✘ event log fails at seq <nomor> … HASH_MISMATCH`, lalu titik periksa dan
tree head yang mencakup nomor itu juga ditandai `✘` (tanda tangannya atas hash lama, bukan isi yang
sudah diubah), dan baris terakhir `FAILED`.
Nomor itu sama dengan catatan yang diubah (tertulis di `samples/hasil-verifikasi-audit.md`).

## Menjalankan terhadap server yang sudah menyala

Kalau server dev sudah menyala dengan folder data sendiri yang sudah diisi staf uji:

```bash
npx tsx scripts/v6-create-workspaces.ts .data/demo-audit/manual   # sebelum server dinyalakan
npm run dev -- --independent --data-dir .data/demo-audit/manual --port 3300
npm run demo:audit -- --base http://127.0.0.1:3300 --data-dir .data/demo-audit/manual
```

## Apa yang dibuktikan, dan apa yang tidak

- **Dibuktikan:** dokumen tidak berubah sejak terbit, catatan yang dipakai sudah ada di log saat itu,
  dan setiap perubahan pada log ketahuan, sampai ke nomor catatannya.
- **Tidak dibuktikan:** bahwa pengamatan di lapangan benar. Itu tetap tugas instansi berwenang di lokasi.
- Lokasi dari browser hanya klaim perangkat; sinyal lokasi bersifat pemeriksaan bayangan (shadow-only),
  tidak pernah menolak laporan, dan tidak dipakai untuk menuduh siapa pun.
- `--expect-key` penting: sidik jari kunci harus didapat dari sumber lain (PDF tercetak, rekan kerja),
  supaya ekspor palsu yang ditandatangani kunci lain tidak lolos.
