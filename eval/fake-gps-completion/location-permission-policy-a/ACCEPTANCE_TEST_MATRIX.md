# Acceptance test matrix — Policy A

Files: U1 = `tests/unit/location-permission-notice.test.ts` (8) · U2 = `tests/unit/location-gps-required-http.test.ts` (13) ·
U3 = `tests/unit/v5-capture.test.ts` (36) · E = `e2e-v5/location-permission.spec.ts` (2 tests: E-real, E-stub).
Outputs: `outputs/focused-unit.txt`, `outputs/npm-test.txt`, `outputs/e2e-location.txt`.

## Unit (task §7)

| # | Case | Test | Result |
|---|---|---|---|
| 1 | Denied keeps notice visible | U1 "denied notice shows…", "report form routes a denied permission…" (no timer, persistent render) | PASS |
| 2 | Granted + GPS off keeps unavailable notice | U1 "Policy A in the form…" (granted event does not clear); E-stub | PASS |
| 3 | Valid fresh fix removes notice | U1 structure (fix clears both states) + E-real/E-stub | PASS |
| 4 | Retry prevents concurrent requests | U1 (`gpsRequestInFlightRef` guard) + E-stub measurement | PASS |
| 5 | Review preserves location status | U1 (same state rendered on both steps, `hasDeviceFix`) | PASS |
| 6 | Stale previous coordinates cannot satisfy | U1 "rule: a stale earlier fix…", U2 stale/future, U3 citizen stale | PASS |
| 7 | Manual map pin cannot satisfy | U1 rule test, U2 map pin/manual, U3 citizen pin | PASS |
| 8 | Denial contributes zero fraud risk | U1 "no device GPS (permission denied)…", U2 eligible case (gap 0 points, `UNAVAILABLE`) | PASS |
| 9 | Provider unavailable adds no automatic risk | U1 "provider unavailable…" (anomaly 0) | PASS |
| 10 | Mock detection independent of denial | U1 (native `MOCK_INDICATED` → `MOCK_DETECTED`), U2 client mock fields ignored | PASS |

## Browser E2E (task §7)

| # | Case | Where | Result |
|---|---|---|---|
| 1 | Deny → persistent notice | E-real (visible after 6 s) · `policy-a-01` | PASS |
| 2 | "Coba lagi" retry | E-real (still denied → notice stays) · E-stub (3 taps → 1 request) | PASS |
| 3 | Granted, GPS unavailable → blocked | E-stub (unavailable notice 6 s, Kirim disabled) · `policy-a-05` | PASS |
| 4 | Valid fix → notice disappears | E-real, E-stub · `policy-a-03`, `policy-a-06` | PASS |
| 5 | Input ↔ review consistency | E-real round trip · `policy-a-02` | PASS |
| 6 | Submit without GPS → no report | E-real: Kirim disabled, 0 case requests | PASS |
| 7 | Manual pin only → rejected | E-real: typed address keeps Kirim disabled; direct API in U2 | PASS (UI blocks before the API; API refusal proven in U2) |
| 8 | Valid GPS → report created | E-real: 200, `device_gps`, coordinates = granted fix, capture time < 120 s · `policy-a-04`, `policy-a-real-permission-requests.json` | PASS |
| 9 | Denial → no Fake GPS popup | E-real (before and after sending) | PASS |
| 10 | Denial does not change risk score | E-real: no `MOCK_DETECTED`; score effect proven in U2 (gap 0 points) | PASS (score asserted at API level) |

## Backend integration (task §7, direct API)

| Case | U2 test | Result |
|---|---|---|
| No GPS evidence | "no GPS evidence at all" (existing VALIDATION) | PASS |
| `map_pin` only (and `manual`) | `GPS_SOURCE_REQUIRED` | PASS |
| Invalid coordinates | VALIDATION | PASS |
| Missing accuracy | VALIDATION | PASS |
| Missing timestamp | `GPS_TIMESTAMP_MISSING` | PASS |
| Stale timestamp | `GPS_FIX_STALE` (+ future `GPS_FIX_IN_FUTURE`) | PASS |
| Invalid location status | unknown source → VALIDATION; client `gpsVerified`/`riskScore`/status ignored | PASS |
| Valid eligible GPS | 200, TRIAGE, no `MOCK_DETECTED` | PASS |
| Mock evidence | client mock fields cannot create `MOCK_DETECTED` | PASS |
| Replay / duplicate | same Idempotency-Key → same case; claimed photo cannot be reused | PASS |
| Every refusal | no case, no audit event, photo still usable | PASS |
