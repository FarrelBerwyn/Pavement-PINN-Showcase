# Regression report — Policy A

All runs on the combined working tree (this session + two concurrent sessions), production bundle built **once**
before the browser runs (`outputs/build.txt`, `dist/index.html` → `/assets/index-DUWV_n_k.js`), not rebuilt during them.

| # | Run | Command | Result | Output |
|---|---|---|---|---|
| 1 | Focused permission/GPS unit | `npx tsx --test tests/unit/location-permission-notice.test.ts tests/unit/location-gps-required-http.test.ts tests/unit/v5-capture.test.ts tests/unit/fake-gps-warning-modal.test.ts` | 63 pass, 0 fail, 0 skipped | `outputs/focused-unit.txt` |
| 2 | Report submission unit | included in 1 (`v5-capture`, 36) | PASS | same |
| 3 | Backend integration | included in 1 (`location-gps-required-http`, 13) | PASS | same |
| 4 | New browser E2E | `npx playwright test -c playwright.v5.config.ts location-permission location-integrity` (ports 5331/8191) | 2/2 new PASS | `outputs/e2e-location.txt` |
| 5 | Existing location-integrity E2E | same run | 6/6 PASS | same |
| 5b | Golden path E2E (citizen → staff → audit, long damage) | `npx playwright test -c playwright.v5.config.ts golden` | 12/12 PASS | `outputs/e2e-golden.txt` |
| 6 | Full unit suite | `npm test` | **892 tests: 888 pass, 0 fail, 4 skipped**, 0 cancelled | `outputs/npm-test.txt` |
| 7 | Lint | `npm run lint` (`tsc --noEmit`) | exit 0, no diagnostics | `outputs/lint.txt` |
| 8 | Frontend build | `MSYS_NO_PATHCONV=1 VITE_BASE_PATH=/ npm run build` (vite) | exit 0 | `outputs/build.txt` |
| 9 | Server build | same command (esbuild `dist/server.cjs`, `dist/bootstrap-agency.cjs`) | exit 0 | same |
| 10 | Whitespace | `git diff --check` (tracked) + trailing-space scan of new untracked files | clean (CRLF notices only) | `outputs/git-diff-check.txt` |

## Counts

- Unique tests: unit 892 (node:test count) · E2E 20 (8 location + 12 golden).
- Repeated executions in this round: the 63 focused unit tests also ran inside `npm test`. Earlier iterations of
  `location-permission.spec.ts` (previous versions) ran before this round and are not counted.
- Skipped (not passed): 4 — all `needs the original price data pack (docs/REFERENCE_DATA.md)`, pre-existing.
- Flaky: none observed in this round. Earlier in the session one full run showed 2 failures that did not reproduce
  (another session was editing `tests/unit/location-integrity-native-gnss-fusion.test.ts` mid-run); re-run clean.

## Behaviour checks

| Check | Result |
|---|---|
| Mock-location detection unchanged | PASS (native/GNSS/fusion suites green; no code change there by this session) |
| Native Android evidence workflow unchanged | PASS (unit only; not device-validated) |
| Denial creates no mock assessment | PASS (U1, U2, E-real) |
| Reviewer actions intact | PASS (existing E2E "no GPS trail … reviewer acts and every action is audited") |
| Other report types | TRACE (long damage) PASS in golden; staff map-pin path PASS in U2/U3 |
| Direct API bypass | refused (U2) |
| Stale location reuse | refused (U1, U2, U3; form no longer reads the sessionStorage fix) |

## Changed test expectations (intended by Policy A)

`tests/unit/v5-capture.test.ts`:
- "stale location metadata…" split into a citizen refusal test (`GPS_FIX_STALE`, no case, photo reusable) and a staff
  test that keeps the shadow-warning assertions (the citizen-only `AWAITING_EVIDENCE` assertion dropped there; that
  path stays covered by the photo-evidence test).
- "shadow location data never blocks…": citizen map pin now `400 GPS_SOURCE_REQUIRED`; the "map pin is unavailable, not
  suspicious" assertions now run on a staff map pin.

## Not run

`e2e-verify` suite, `npm run verify:all`, Docker runtime check, Python inference tests (no Python change).
