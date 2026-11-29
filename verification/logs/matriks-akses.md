# Matriks hak akses (E2.13)

Kode HTTP sebenarnya dari server produksi (bukan perkiraan). Auditor hanya membaca: semua aksi tulis ditolak. Area staf v6 menjawab 401 untuk sesi warga (sesi warga bukan login staf). 400 = peran boleh, isi permintaan sengaja kosong.

| Endpoint | tanpa login | warga | FE | OM | Auditor | Kontraktor | OM instansi lain |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GET /api/v5/public/track/:code | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
| GET /api/v5/cases/:id | 401 | 403 | 200 | 200 | 200 | 404 | 404 |
| GET /api/v5/cases/:id/review-detail | 401 | 403 | 200 | 200 | 403 | 403 | 404 |
| POST transitions SET_PENDING | 401 | 403 | 403 | 200 | 403 | 404 | 404 |
| POST /api/v5/documents/audit-report | 401 | 403 | 403 | 200 | 200 | 403 | 404 |
| GET /api/v5/audit/export/prod | 401 | 403 | 403 | 200 | 200 | 403 | 200 |
| POST /api/v6/team (buat kode) | 401 | 401 | 403 | 200 | 403 | 403 | 200 |
| POST /api/v6/prices/import | 401 | 401 | 403 | 400 | 403 | 403 | 400 |
| DELETE /api/v5/cases/:id | 401 | 403 | 403 | 400 | 403 | 403 | 404 |
| GET /api/v5/documents/:id/pdf (publik) | 200 | 200 | 200 | 200 | 200 | 200 | 200 |
