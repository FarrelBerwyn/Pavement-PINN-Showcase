# Implementation report — Policy A

## Rule (one implementation, two enforcement points)

`src/domain/v5/gpsRequirement.ts` (new, pure): `checkGpsRequirement(claim, nowMs)` →
`{ ok, rule, ageMs }`. Rules, in order:

| Rule | When |
|---|---|
| `GPS_SOURCE_REQUIRED` | `locationSource !== 'device_gps'` (map pin, typed address, anything else) |
| `GPS_COORDINATES_INVALID` | lat/lon not finite or out of range |
| `GPS_ACCURACY_MISSING` | accuracy not a finite number ≥ 0 |
| `GPS_TIMESTAMP_MISSING` | capture time missing or unparseable |
| `GPS_FIX_IN_FUTURE` | capture time > 60 s ahead of the server clock (existing tolerance) |
| `GPS_FIX_STALE` | capture time > 120 s old (existing STALE threshold in `routes.ts`) |

Citizen copy (`GPS_REQUIREMENT_COPY`, Indonesian, neutral; banned-word and "fake/manipulasi" checks in unit tests) and
English API messages (`GPS_REQUIREMENT_API_MESSAGE`).

## Backend — `server/v5/routes.ts`, `POST /api/v5/cases`

For `actor.role === 'CITIZEN'` (device sessions), right after the existing coordinate / accuracy / confirmation /
source validation and **before** fingerprint lookup, evidence claim, case creation or any audit event:
`400 { error: { code: 'LOCATION_GPS_REQUIRED', message, rule } }`. Staff roles (`FIELD_INSPECTOR`, `COORDINATOR`) keep
their existing paths (checked: they use the same route; Policy A names citizen reports). No client boolean, score or
status is read. Details: `BACKEND_ENFORCEMENT_AUDIT.md`.

## Risk engine — `server/v5/locationRisk.ts`

`GPS_SAMPLES_UNAVAILABLE` (no sample trail: denied permission, provider off, slow start) now carries **0 points**
(was 1). The reason, its basis and limitation stay for the reviewer. P1 already classified it `UNAVAILABLE` and excluded
it from anomaly points; the legacy shadow score now matches. No other weight or threshold changed.

State separation (verified by tests):

| State | Behaviour |
|---|---|
| Permission denied (browser) | No fix → submission blocked in the form; server refuses non-GPS claims; 0 risk; never `MOCK_DETECTED` |
| Provider unavailable / timeout | Persistent "GPS tidak tersedia" notice; blocked until a fix; 0 risk |
| `SIGNAL_UNAVAILABLE` (P1) | Blocked when no eligible fix; accepted for review when only the sample trail is missing (owner decision 2026-12-01, FINAL_GATE condition 1) |
| `NO_MOCK_SIGNAL_REPORTED` | Browser path reports `NATIVE_MOCK_SIGNAL_UNAVAILABLE`; never presented as proof of authentic GPS (unchanged copy) |
| `MOCK_DETECTED` | Only from a server-verified native claim with native intake on; manual review, no automatic refusal (unchanged; owner decision 2026-12-01) |

## Frontend — `src/features/community-reports/ReportRoadIssueCard.tsx`

- **Denied:** `LocationPermissionNotice` (persistent, steps, "Coba lagi") on the input **and** review steps. The
  Permissions API `granted` event no longer clears it by itself; the GPS answer does (fix → cleared; provider error →
  replaced by the unavailable notice).
- **Provider unavailable / timeout:** message stays until a fix arrives or the next try (no 5 s timer); shown on both
  steps (review: `gps-error-review` with "Perbarui GPS").
- **Retry:** `gpsRequestInFlightRef` guard: repeated taps never start a second request. "Coba lagi" also restarts the
  sample watch (it stops on a denial). A recovered watch stream triggers one fix request when the session has none.
- **Success:** `gps-fix-ok` line (accuracy, WIB time) on review; Kirim enabled.
- **Submission guard:** Kirim disabled until this session has a device fix (`hasDeviceFix`); on Kirim and again on
  "Konfirmasi dan kirim" the rule runs on the exact snapshot that is sent. A stale/missing time starts a new fix
  automatically. Server refusals are shown by rule. Report content is never cleared.
- **No reuse:** `lastDeviceFix` (sessionStorage cache) is no longer used by the form; a `device_gps` location left from
  an earlier form session is downgraded to a map point on open.

## Files changed for this task

`src/domain/v5/gpsRequirement.ts` (new) · `server/v5/routes.ts` (import + guard, 8 lines) · `server/v5/locationRisk.ts`
(1 weight) · `src/features/community-reports/ReportRoadIssueCard.tsx` · `src/features/location-integrity/LocationPermissionNotice.tsx`
(earlier turn; copy later edited by another session) · `tests/unit/location-gps-required-http.test.ts` (new) ·
`tests/unit/location-permission-notice.test.ts` · `tests/unit/v5-capture.test.ts` (two tests moved to Policy A) ·
`e2e-v5/location-permission.spec.ts` · `.gitattributes` (LF for `*.yml`/`*.yaml`, earlier turn) ·
`docs/QA_FAKE_GPS_UI_TRACEABILITY_ID.md` (row 2A.4) · this folder.
