# Backend enforcement audit — Policy A

## Submission path inspected

- Only one endpoint creates a report: `POST /api/v5/cases` (`server/v5/routes.ts`). Searched `server/` for other
  `router.post` report/case creators: none (`/api/v5/documents/audit-report` issues documents, not reports).
- Middleware order: `caseSubmissionLimit` → `caseIdempotency` → handler.
- Roles allowed to send: `CITIZEN` (device session, `deviceActor` in `server/v5/staffAccounts.ts`), `FIELD_INSPECTOR`,
  `COORDINATOR`. Policy A applies to `CITIZEN`; staff paths unchanged and tested (U2 "staff roles keep…").

## Order of checks in the handler (citizen)

1. Session and role (existing).
2. Coordinates `validateCoordinates` → `400 VALIDATION` (existing).
3. Accuracy finite ≥ 0 → `400 VALIDATION` (existing).
4. Location confirmation present and recent → `400 LOCATION_CONFIRMATION_REQUIRED` (existing).
5. Source in `device_gps | map_pin | manual` → `400 VALIDATION` (existing).
6. **New:** `checkGpsRequirement` (source = `device_gps`, coordinates, accuracy, capture time, 120 s freshness, 60 s
   future tolerance) → `400 LOCATION_GPS_REQUIRED` with `rule`.
7. Only then: fingerprint lookup, routing, case creation, evidence claim, risk assessment, audit events.

So a refused request leaves no case, no event and an unclaimed photo (asserted by counting cases and events before and
after each refusal in U2, and by re-sending the same photo successfully).

## Trust

- Inputs read for the rule: `locationSource`, `lat`, `lon`, `accuracyM`, `locationCapturedAt`. No client boolean
  (`gpsVerified`, `locationVerified`), client score (`riskScore`) or client status (`locationIntegrity.status`) is read;
  sending them with a map pin is still refused (U2).
- The server clock decides freshness (`Date.now()`), not the client.
- Browser GPS remains an unverified client claim after passing the rule (unchanged wording and P1 limitations). Policy A
  is an eligibility rule; it does not authenticate the position.

## Mock and native workflow

- Unchanged: `MOCK_DETECTED` only from a server-verified native claim with native intake enabled
  (`ANDROID_LOCATION_INTEGRITY_ENABLED = false` today). Client mock fields are ignored (U2).
- A refusal never writes a risk point, a mock status or an event. `GPS_SAMPLES_UNAVAILABLE` is worth 0 points.

## Error contract

`400 { success: false, error: { code: 'LOCATION_GPS_REQUIRED', message: <English>, rule: <GpsRequirementRule> } }`.
The client (`V5ApiError.code/rule`) maps `rule` to `GPS_REQUIREMENT_COPY` and, for stale/missing time, takes a new fix.

## Bypass attempts tested (all refused)

map pin · typed address · unknown source · map pin + "verified" flags + client score/status · invalid coordinates ·
missing/negative accuracy · missing/garbage/stale/future capture time. Replay with the same Idempotency-Key returns the
original case; a claimed photo cannot be reused.

## Not covered

Native Android submissions are not exercised end-to-end (no device). They use the same route and must send
`device_gps` with a fresh capture time to be accepted as citizen reports — consistent with Policy A, but not validated.
