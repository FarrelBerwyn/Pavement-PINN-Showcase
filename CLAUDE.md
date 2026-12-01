# PAVEMENT-PINN — guide for Claude Code

Road-damage reporting and repair accountability for Indonesian public works: residents report,
agencies triage, inspect, plan, repair and verify; every step is a signed audit event.
UI text is Indonesian; code, comments and API errors are English.

## Commands

```bash
npm install                 # Node 20+ (CI uses 22)
npm run dev                 # Vite + Express on one port (see scripts/dev/launch.ts)
npm run lint                # tsc --noEmit — must stay clean
npm test                    # node:test over tests/**/*.test.ts (~700 tests)
npx tsx --test tests/unit/<file>.test.ts   # one file
npm run build && npm start  # production bundle (dist/server.cjs)
npm run audit:verify -- <export.json> --expect-key <sha256>   # offline audit check
cd inference && python -m pytest -q        # Python service (FastAPI + OpenVINO)
```

Run `npm run lint` and the affected test files after every change; run `npm test` and
`npm run build` before you say a task is done.

## Map

| Path | What |
| --- | --- |
| `src/` | React 19 + Vite SPA. `src/domain/` is pure logic shared with the server (state machine, cost, roles). |
| `server/v5/` | Case workflow API: `routes.ts` (all v5 endpoints), `store.ts` (case snapshot), `chain.ts` (signed hash-chained log), `merkle.ts` (RFC 6962), `transparency.ts` (public proofs, audit export), `anchoring.ts` (OpenTimestamps), `documents.ts` (PDF report), `locationRisk.ts` / `locationIntegrity.ts` / `riskAssessment.ts` (fake-GPS shadow signals), `locationIntegrityP1.ts` / `locationPreflight.ts` (normalized P1 status, pre-submit check and confirmation binding; see `docs/LOCATION_INTEGRITY_P1.md`), `routing.ts` (road owner) |
| `server/v6/` | Agency workspaces, price book, insights |
| `server/runtime/referenceData.ts` | Fail-soft loader for `docs/v5`, `docs/v6` data tables |
| `inference/` | Python service: MLET + Monte Carlo life (PINN surrogate), CV engine (YOLOv8 on OpenVINO), decision rules |
| `docs/` | `AUDIT_TRANSPARENCY.md`, `REFERENCE_DATA.md`, data pack, report template |
| `tests/` | `unit/`, `integration/`, `helpers/`; `optional/` is not run (needs `native-poc/`) |

## Rules that must hold (tests enforce most of them)

* **Audit log**: append-only. Never rewrite or delete lines in `events-*.jsonl`. Payload numbers
  are integers. No personal data in events (actors are HMAC refs). New event types go through
  `store.record` / `store.apply`, never a direct file write.
* **Neutral wording**: free text in flags, events and documents passes `bannedWordsIn`
  (`config/wording/banned_words.json`). Never accuse a person; indications attach to a case.
* **Report template** (`docs/v5/templates/audit_report_independent.html`): no government kop,
  emblem or `<img>`; says "bukan naskah dinas"; every `{{placeholder}}` is supplied by
  `buildPlaceholders` in `server/v5/documents.ts`.
* **Location integrity is shadow-only**: browser GPS is an unverified client claim. Signals may
  route a case to human review; they never reject a report, never change damage severity, and
  are never shown to the citizen as an accusation. Every reason carries `basis` and `limitation`.
* **No invented numbers**: prices, wages and indices come from a sourced row with a status
  (`OFFICIAL`, `ASSUMED`, `TODO_VERIFY`, …). Missing data → "not available", never a guess.
* **AI outputs are labelled** (`AI_ESTIMATE`) and never decide state transitions; the inference
  service down → explicit `INFERENCE_UNAVAILABLE`, never a local fake result.
* Separation of duties and role rules live in `src/domain/v5/stateMachine.ts` and `sod.ts`;
  `docs/v5/data/roles.json` is generated from them (`npm run reference-data:roles`).

## Data and secrets

* Local data lives in `.data/` (gitignored). Never commit `.env`, `.data/`, `signing-key.pem`,
  `session-secret`, `log-pepper`.
* Production needs `SESSION_SECRET` (≥32 chars), `DEMO_AUTH=false`, and preferably
  `AUDIT_SIGNING_KEY_FILE` outside the data dir. See `.env.example`.
* The reference data pack is `reconstructed-partial`; tests that need the original pack are
  skipped with a reason (see `docs/REFERENCE_DATA.md`).
