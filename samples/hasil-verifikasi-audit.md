# Hasil demo audit anti-manipulasi

Dibuat oleh `npm run demo:audit` pada 2026-11-28T23:44:27.656Z. Data demo (staf uji, foto sintetis), bukan data lapangan.

- Kasus: `CASE-8f4f6325a4636ba5` · kode publik `KRW-LFC2JF`
- Dokumen: `DOC-KRW-LFC2JF-v1` · sha256 `c14d951752c4f575e502c202bd06bd484421068e90ca8cf90fa2945eedc7df13` → `samples/laporan-audit-contoh.pdf`
- Sidik jari kunci penanda tangan (sha256): `5ecbdc1293534ceea3bbde8dc0a9f754432a95af4c121ce58fe6bb0d2294c1c8`
- Pemeriksaan publik /api/v5/public/verify/DOC-KRW-LFC2JF-v1: semua bernilai benar → `samples/verifikasi-dokumen.json`

## 1. Export asli → BERHASIL (exit 0)

```text
$ npm run audit:verify -- audit-export-prod.json --expect-key 5ecbdc1293534ceea3bbde8dc0a9f754432a95af4c121ce58fe6bb0d2294c1c8
Keys
  ✔ key srv-2026-01 sha256:5ecbdc1293534ceea3bbde8dc0a9f754432a95af4c121ce58fe6bb0d2294c1c8
  ✔ expected key fingerprint is present
Events
  ✔ 32 events, head d7644af33734b4d984f1df400c82564afd6ffe81dc34d895686f8ef561607eca
Checkpoints
  ✔ #1 (adhoc:2026-11-28T23:44:26.659Z, events 1-31)
Tree head
  ✔ size 32, root 01c084621a77d91010ecd305b0ccf73eb2d7ade3095d31e277e441f88a09b89f

OK: the export is internally consistent and signed.
```

## 2. Salinan dengan 1 byte diubah → GAGAL (exit 1)

Byte yang diubah: digit milidetik terakhir `server_received_at` pada event seq 16 (`work_order.issued`), `4` → `5`. Jumlah byte berbeda: 1.

```text
$ npm run audit:verify -- audit-export-prod.TAMPERED-COPY.json --expect-key 5ecbdc1293534ceea3bbde8dc0a9f754432a95af4c121ce58fe6bb0d2294c1c8
Keys
  ✔ key srv-2026-01 sha256:5ecbdc1293534ceea3bbde8dc0a9f754432a95af4c121ce58fe6bb0d2294c1c8
  ✔ expected key fingerprint is present
Events
  ✘ event log fails at seq 16 (line 16): HASH_MISMATCH
Checkpoints
  ✔ #1 (adhoc:2026-11-28T23:44:26.659Z, events 1-31)
Tree head
  ✔ size 32, root 01c084621a77d91010ecd305b0ccf73eb2d7ade3095d31e277e441f88a09b89f

FAILED: 1 problem(s).
```

Pemeriksa menunjuk tepat seq 16, yaitu event yang diubah.
