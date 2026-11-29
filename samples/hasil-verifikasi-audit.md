# Hasil demo audit anti-manipulasi

Dibuat oleh `npm run demo:audit` pada 2026-11-29T00:14:57.941Z. Data demo (staf uji, foto sintetis), bukan data lapangan.

- Kasus: `CASE-eece4a5c8127b1da` · kode publik `KRW-QPX7CX`
- Dokumen: `DOC-KRW-QPX7CX-v1` · sha256 `2ca51269848ecd56235afe10837d677b4e81923def2b663e871acc234dda4ceb` → `samples/laporan-audit-contoh.pdf`
- Sidik jari kunci penanda tangan (sha256): `15c5e94cd645184cb80291f22850e818ab5976c573d209fee9be0ee5a1825f0f`
- Pemeriksaan publik /api/v5/public/verify/DOC-KRW-QPX7CX-v1: semua bernilai benar → `samples/verifikasi-dokumen.json`

## 1. Export asli → BERHASIL (exit 0)

```text
$ npm run audit:verify -- audit-export-prod.json --expect-key 15c5e94cd645184cb80291f22850e818ab5976c573d209fee9be0ee5a1825f0f
Keys
  ✔ key srv-2026-01 sha256:15c5e94cd645184cb80291f22850e818ab5976c573d209fee9be0ee5a1825f0f
  ✔ expected key fingerprint is present
Events
  ✔ 32 events, head 7c6c376f50fc5a72395f2343549ce586c04254d1e34916a177b79d4a8eed78e0
Checkpoints
  ✔ #1 (adhoc:2026-11-29T00:14:56.976Z, events 1-31)
Tree head
  ✔ size 32, root fc9b697a433891f948aa626ae49526458554a7fe8c62ece5246a5aa800be1c64

OK: the export is internally consistent and signed.
```

## 2. Salinan dengan 1 byte diubah → GAGAL (exit 1)

Byte yang diubah: digit milidetik terakhir `server_received_at` pada event seq 16 (`work_order.issued`), `3` → `4`. Jumlah byte berbeda: 1.

```text
$ npm run audit:verify -- audit-export-prod.TAMPERED-COPY.json --expect-key 15c5e94cd645184cb80291f22850e818ab5976c573d209fee9be0ee5a1825f0f
Keys
  ✔ key srv-2026-01 sha256:15c5e94cd645184cb80291f22850e818ab5976c573d209fee9be0ee5a1825f0f
  ✔ expected key fingerprint is present
Events
  ✘ event log fails at seq 16 (line 16): HASH_MISMATCH
Checkpoints
  ✘ #1 (adhoc:2026-11-29T00:14:56.976Z, events 1-31): signed over event hashes, but event seq 16 no longer matches its hash, so this checkpoint does not cover the exported content
Tree head
  ✘ tree head is signed over event hashes, but event seq 16 no longer matches its hash

FAILED: 3 problem(s).
```

Pemeriksa menunjuk tepat seq 16, yaitu event yang diubah.
