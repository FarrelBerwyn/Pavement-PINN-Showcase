# Final gate — Policy A (GPS required for citizen reports)

Date: 2026-12-01 (WIB). Baseline: `baseline/` (HEAD `0eaa3e1`, working tree with uncommitted work from three sessions).
Nothing committed or pushed. Production Anti-Fraud stays **OFF** (`ANDROID_LOCATION_INTEGRITY_ENABLED = false` unchanged; no signal rejects a report).

## Gate status: **PASS WITH CONDITIONS**

Open conditions after the owner decision: 2–6 below (real-device validation, suites not run, freshness window,
concurrent-edit caveat, permission recheck mechanism). Condition 1 is decided.

| # | Acceptance criterion | Result | Evidence |
|---|---|---|---|
| 1 | Permission-denied notice persists | PASS | E2E `real browser permission` (6 s wait, still visible); `screenshots/policy-a-01-denied-review.png` |
| 2 | Retry without concurrent GPS requests | PASS | E2E `controlled geolocation`: 3 synchronous taps → 1 request, max 1 in flight; unit (ref guard) |
| 3 | Notice correct on input and review steps | PASS | E2E review → input → review round trip; `policy-a-02-denied-input.png`; unit (same state, 2 renders) |
| 4 | Valid GPS restores eligibility | PASS | E2E: notice hidden, `gps-fix-ok` shown, Kirim enabled (`policy-a-03-fix-ok.png`, `policy-a-06-recovered.png`) |
| 5 | Frontend blocks submission without GPS | PASS | E2E: Kirim disabled, 0 `POST /api/v5/cases` before the fix; guard on the sent snapshot (unit) |
| 6 | Backend independently rejects missing GPS | PASS | `tests/unit/location-gps-required-http.test.ts` 13/13 (direct API, no form) |
| 7 | Manual map pin cannot bypass | PASS | API: `map_pin`/`manual` → 400 `GPS_SOURCE_REQUIRED`, no case, no event; E2E: typed address keeps Kirim disabled |
| 8 | Permission denial adds no fraud risk | PASS | `GPS_SAMPLES_UNAVAILABLE` = 0 points, P1 category `UNAVAILABLE`; refused requests write nothing |
| 9 | Existing Fake GPS detection intact | PASS | 6/6 existing location E2E; native `MOCK_INDICATED` → `MOCK_DETECTED` unit; client mock fields ignored |
| 10 | Required tests and regression pass | PASS (scope below) | `npm test` 888 pass / 0 fail / 4 skipped of 892; lint 0; build OK; E2E 8/8 + golden 12/12; `git diff --check` clean |

## Conditions (why not a plain PASS)

1. **Two deliberate deviations from task §4 item 6 — ACCEPTED by the product owner on 2026-12-01 ("Keep both").**
   No longer an open condition; recorded here as the decided behaviour:
   - `MOCK_DETECTED` is **not** a client-side submission block. Task §1 ("no automatic fraud rejection"), §6 ("verification
     challenge and manual review") and `CLAUDE.md` ("signals never reject a report") require review, not refusal. In the
     PWA it cannot occur anyway (native intake off).
   - `SIGNAL_UNAVAILABLE` blocks submission when it means *no eligible fix* (no device GPS, no capture time, stale). When a
     fresh device fix exists but the browser delivered **no sample trail**, P1 still reads `SIGNAL_UNAVAILABLE`; that
     report is accepted and the gap goes to the reviewer (`GPS_TRAIL_MISSING_FOR_DEVICE_GPS`, 0 risk points). Blocking it
     would refuse real fixes on slow GPS starts.
2. **Not validated on real devices.** Denial used Chromium's real permission model; "GPS on, no position" used a
   geolocation stub. Physical Android/iOS browsers, OS-level location off, and indoor fixes are not tested.
3. **Not run:** `e2e-verify` (Playwright verify config), `npm run verify:all`, Docker runtime check. Their citizen
   submissions were checked statically: all send `device_gps` with a fresh `locationCapturedAt`.
4. **Freshness window 120 s** (existing STALE threshold) can block a slow flow (photo check > 2 min). The form then takes
   a new fix automatically and asks the citizen to send again; the report content is kept.
5. **Concurrent sessions.** Two other sessions edited this tree during the work; one overwrite of `server/v5/routes.ts`
   removed the guard once (re-applied, verified at the end). Final regression ran on the combined tree at the time shown in
   `outputs/npm-test.txt`; the peer session was asked to re-run its own regression afterwards.
6. "Coba lagi rechecks permission" is done by the geolocation request itself (the browser answers with its current
   permission) plus a Permissions API `change` listener; there is no separate `permissions.query` call on tap.

## Reports

`IMPLEMENTATION_REPORT.md` · `ACCEPTANCE_TEST_MATRIX.md` · `BACKEND_ENFORCEMENT_AUDIT.md` · `REGRESSION_REPORT.md` ·
`REPOSITORY_INTEGRITY.md` · raw outputs in `outputs/`, screenshots in `screenshots/`.
