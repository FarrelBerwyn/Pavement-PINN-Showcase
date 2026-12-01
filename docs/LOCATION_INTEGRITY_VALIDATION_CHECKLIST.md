# Location integrity — external validation checklist (P2–P5)

Use this when the external dependency exists. Each item names the action, the expected result and
the evidence to keep. An item is PASS only with that evidence from the **real** service or device;
a mock, fixture or simulator result stays PARTIAL. Status on 2026-11-30: every item below is
**BLOCKED** (dependency not available) unless marked otherwise.

Staging only. Never use production citizen data. Keep all keys out of the repo and the data dir.
`GET /api/v5/location-integrity/providers` (staff session) shows which layers the server can use.

## P2 — Fingerprint (needs: workspace, public key, secret API key, region, HMAC keyring)

| # | Action | Expected | Evidence |
|---|---|---|---|
| 2.1 | Set `FINGERPRINT_ENABLED=true`, `FINGERPRINT_SHADOW_MODE=true`, `FINGERPRINT_API_KEY`, `FINGERPRINT_REGION`, `FINGERPRINT_PSEUDONYM_KEYS_JSON` on the server; `VITE_FINGERPRINT_*` at build time | providers endpoint: `fingerprint.status = CONFIGURED_NOT_LIVE_VALIDATED` | endpoint JSON |
| 2.2 | `npx tsx --test tests/unit/location-integrity-secrets.test.ts` after building | secret names absent from `dist/assets` | test output |
| 2.3 | Submit a report from a real browser | case `browserDeviceIntelligence.status = VERIFIED`; P1 `providers.fingerprint = VERIFIED` | reviewer screenshot, event `location.shadow_assessed` |
| 2.4 | Server-side retrieval | server calls `GET /v4/events/{id}` with the secret key; the browser sends only `fingerprintEventId` | server access log, HAR of the browser request |
| 2.5 | linkedId binding | provider event `linked_id` = sha256(`pavement-pinn:fingerprint-link:v1:{Idempotency-Key}:{captureSessionId}`) | provider dashboard event, case record |
| 2.6 | Replay: reuse the event ID with a new Idempotency-Key | status `INVALID` (REPLAY_CONFLICT); report still accepted | case record |
| 2.7 | Mismatch: send another session's event ID | `INVALID`; report accepted | case record |
| 2.8 | Provider failure: block `api.fpjs.io` / wrong key / timeout 100 ms | `FAILED` or `TIMEOUT`; signals `VERIFICATION_FAILED`; report accepted; fusion score unchanged | case record |
| 2.9 | Privacy | no raw visitor ID, IP or UA in `cases.json`, events or `fingerprint-integrity.json`; case deletion removes references | file grep, deletion test |

## P3 — Android native + Play Integrity (needs: JDK 17, Android SDK, Gradle, app in Play Console, service account, signing, devices)

Contract: `docs/ANDROID_NATIVE_CONTRACT.md` (request hash test vectors included).

| # | Action | Expected | Evidence |
|---|---|---|---|
| 3.1 | Build the Kotlin app; unit-test `requestHash` against both published test vectors | identical hashes | test report |
| 3.2 | Read `Location.isMock()` (API 31+) / `isFromMockProvider()` from the same `Location` used for lat/lon/time | claim fields come from one fix | code review |
| 3.3 | Standard integrity token with `setRequestHash(requestHash)` | server `playIntegrity.status = VERIFIED`, `requestBound = true` | case record |
| 3.4 | Server config `ANDROID_NATIVE_INTAKE_ENABLED=true`, `PLAY_INTEGRITY_*` | providers: `androidNativeIntake = ENABLED`, `playIntegrity = CONFIGURED_NOT_LIVE_VALIDATED` | endpoint JSON |
| 3.5 | Device A, normal | P1 `NORMAL` or location-based status; native `VERIFIED_NATIVE_SIGNAL` | case record |
| 3.6 | Device B, mock-location app active | `MOCK_INDICATED` → status `MOCK_DETECTED`; citizen sees the mock notice; report **not** rejected | screenshots, case record |
| 3.7 | Device C, rooted / unlocked bootloader | `playIntegrity.status = FAILED` (device verdict missing); status `SUSPICIOUS`; no `MOCK_DETECTED` from the claim | case record |
| 3.8 | Replay: resend the same token | `REPLAYED`; status `SUSPICIOUS`; report accepted | case record |
| 3.9 | Tamper: change lat or `mockFlag` after the token | `requestBound = false` → `NATIVE_SIGNAL_UNVERIFIED` | case record |
| 3.10 | Stale token (> 5 min) | `NATIVE_SIGNAL_UNVERIFIED` | case record |

## P4 — GNSS raw measurements (needs: devices with `GnssMeasurement` support; AGC needs API 26+)

| # | Action | Expected | Evidence |
|---|---|---|---|
| 4.1 | Check `GnssCapabilities` / `hasMeasurements()` per device model | record support per model | device table |
| 4.2 | Send `gnssMeasurements` with `gnssSha256` inside the token-bound claim | `gnss.provenance = ANDROID_NATIVE_VERIFIED`, `synthetic = false` | case record |
| 4.3 | Send measurements with a wrong or missing digest | `ANDROID_NATIVE_UNVERIFIED`; indicators never counted as risk | case record |
| 4.4 | Collect labelled sessions: open sky, urban canyon, indoor, vehicle, multipath near buildings | hypothesis per session, compared with the label | dataset with labels |
| 4.5 | Controlled spoofing/jamming only in a shielded lab or licensed test range (transmitting GNSS signals is regulated) | `SPOOFING_INDICATED` / `JAMMING_INDICATED` rates | lab report |
| 4.6 | Re-tune `gnss-heuristics/1-provisional` thresholds per device model; bump the analyzer version | new version string | change log |

Known limits: C/N0 and AGC scales differ per chipset; urban canyon and multipath can look like
interference; one indicator alone never decides anything.

## P5 — Fusion calibration (needs: labelled ground truth)

| # | Action | Expected | Evidence |
|---|---|---|---|
| 5.1 | Collect rows `{ score, label, provenance }` from the pilot; label from field checks or controlled trials, never from the score itself | ≥ 30 `MANIPULATED`, ≥ 100 `GENUINE`, provenance `REAL_WORLD_PILOT` / `CONTROLLED_FIELD_TRIAL` | dataset file (no personal data) |
| 5.2 | `npx tsx scripts/location/evaluate-fusion.ts labelled.json` | exit 0 and `validated: true` only then | report JSON |
| 5.3 | Choose thresholds from the precision/recall table; record the accepted false-positive rate | decision record | signed-off note |
| 5.4 | Bump `location-fusion/1-provisional` and `location-p1-status-policy/1-provisional` | new versions in records | change log |

Until 5.1–5.3 are done, production calibration is **BLOCKED** and no accuracy figure may be quoted.
`scripts/location/fusion-scenarios.ts` only checks the rules on synthetic scenarios.
