# Reference data pack

Several features read tables that are data, not code:

| File (under `docs/`) | Used by |
| --- | --- |
| `v5/data/authorities_jakarta.csv`, `v5/data/authorities_national_balai.csv` | Office names and contacts in routing, report PDFs |
| `v5/data/toll_operators_jakarta.csv` | Matching a toll road to its operator (BUJT) |
| `v5/data/material_prices.csv`, `ump_2026.csv`, `umk_2026.csv`, `ikk_2025.csv` | Cost engine, admin overview, regional scaling |
| `v5/data/roles.json` | Permission matrix mirror (generated from the state machine) |
| `v5/templates/audit_report_independent.html` | Independent repair audit report (PDF) |
| `v6/data/prices/*.csv` | Regional price book, wages, equipment, QA tests, market signals |

## What is in this repository

The showcase repository was published **without** the original `docs/v5` and `docs/v6` pack, which
made the server crash on start. This repository now ships a **reconstructed partial pack**
(`docs/REFERENCE_DATA_MANIFEST.json` → `"pack": "reconstructed-partial"`):

* Every number comes from a value the code or its test suite already recorded with a source
  (for example Perbup Karawang 28/2025 p.6, p.230), or from published UMP 2026 figures with the
  source URL in the row.
* Office and toll-operator rows carry public institution names only; addresses and phone numbers are
  empty and marked `TODO_VERIFY`, so reports say "belum terverifikasi" instead of guessing.
* Nothing was estimated. Rows whose values were not recorded anywhere (for example the second
  Karawang AC-WC line and the equipment rental split) are left out; the cost tools then show
  "price not available" for those parts.
* `roles.json` is generated: `npm run reference-data:roles`.
* The report template was rewritten (structure, evidence-quality section, key fingerprint,
  verification steps) and keeps every rule the tests check.

## Missing files never crash the server

`server/runtime/referenceData.ts` reads every table. A missing file reads as an empty table and is
listed at `GET /api/health/reference-data`. The admin overview shows the same status.

## Installing the original pack

If you have the original `docs/v5/data`, `docs/v6/data/prices` and template:

1. Copy them over the reconstructed files (same paths).
2. Set `"pack": "original-full"` in `docs/REFERENCE_DATA_MANIFEST.json`.
3. Run `npm test`: the tests marked "needs the original price data pack" now run instead of
   being skipped (59 regional price rows, the Karawang worked example, Jakarta Timur × IKK).

Or keep the pack elsewhere and point `REFERENCE_DATA_DIR` at a folder that contains `v5/` and `v6/`.
