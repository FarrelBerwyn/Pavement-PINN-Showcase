# Location integrity P1: citizen and reviewer integration

Shadow-only. Nothing here rejects a report, changes damage severity, CV output or case state.

## Flow

```
citizen opens report → browser watchPosition collects up to 12 samples (one capture session)
→ "Kirim laporan" freezes a snapshot (point, accuracy, capture time, samples)
→ POST /api/v5/location-integrity/preflight   (same engine as submission, EXIF not yet available)
     → full assessment stored server-side (location-preflight.json, 15 min TTL)
     → citizen gets status + coarse topics only (P1CitizenView)
→ dialog shows the backend status; checkbox is disabled until the backend answers
→ citizen confirms → POST /api/v5/cases with the SAME snapshot and
     locationConfirmation { confirmed, at, assessmentId, assessmentVersion, acknowledgedStatus }
→ server re-runs P1 with EXIF + fingerprint (stage SUBMISSION, version = preflight + 1),
     binds the confirmation, stores case.locationIntegrityP1, event location.integrity_p1_assessed
→ citizen success screen shows the stored submission assessment (same id the reviewer sees)
→ reviewer: GET /api/v5/cases/:id/review-detail → locationIntegrityP1 (current, preflight, binding, confirmation)
→ reviewer actions: POST /api/v5/cases/:id/location-integrity/reviewer-action with the P1 assessment id
     → separate event location_integrity.reviewer_action (assessmentKind P1_SUBMISSION); assessment unchanged
```

## Status mapping (`server/v5/locationIntegrityP1.ts`)

| Status | When | Never |
| --- | --- | --- |
| `MOCK_DETECTED` | A server-verified native claim reports `isMock()` (`MOCK_INDICATED`) **and** native intake is enabled | From the PWA, from a client field, or while `ANDROID_LOCATION_INTEGRITY_ENABLED = false` (today) |
| `SUSPICIOUS` | **Anomaly** points ≥ `warnAt` (3), or a verified cross-layer indicator (Play Integrity, verified GNSS, provider geo-spoofing) | From missing data; from signal quality alone |
| `LOW_QUALITY` | Only quality limits fired: `GPS_ACCURACY_LOW` (>50 m), `LOCATION_TIME_SUSPICIOUS` (clock offset), `GPS_QUALITY_LIMITED` (>100 m samples), `GPS_SAMPLE_STALE` | Treated as risk (fusion score 0), worded as a problem with the report |
| `SIGNAL_UNAVAILABLE` | No GPS samples, not device GPS (map pin / typed), or no capture time — and nothing above fired | Called normal or suspicious |
| `NORMAL` | Checks ran on device-GPS samples, no quality limit, anomaly points < `warnAt` | Presented as proof of authenticity |

Quality and anomaly are two axes. Indoor use, dense alleys, a wrong phone clock and a laptop Wi-Fi fix
are conditions of the place or device: they give `LOW_QUALITY` and the citizen sees a hint to retake
the location outdoors. Before this split they were `SUSPICIOUS`, the same status as a crafted feed.

`SAMPLE_MOVEMENT_IMPLAUSIBLE`: above 70 m/s (after both accuracy radii) the signal is the share of
impossible pairs; one pair above `PHYSICALLY_IMPOSSIBLE_MPS` (300 m/s, faster than an airliner) is
enough for the full signal, so a single multi-kilometre jump among steady readings is not diluted.

Separate fields: `detectionStatus`, `riskLevel` (LOW/MEDIUM/HIGH from **anomaly** points, `UNKNOWN`
when unavailable), `anomalyPoints`, `indicatorPoints` (anomaly + quality, traceability),
`confidenceBps` (highest confidence among raised indicators, null when none),
`evidence` (availability per source), `providers` (provider availability), `missingSignals`.

Weak indicators below `warnAt` (for example a 1-point `ROAD_PROXIMITY_LOW` against a partial road
registry) stay reviewer-only (`weakIndicatorCount`) so the citizen is not warned on noise.

`warnAt`, `mediumAt`, `highAt` are **provisional and uncalibrated** (`location-p1-status-policy/1-provisional`).
They must be calibrated on a labelled pilot dataset before any production use beyond shadow review.

## Binding outcomes (`server/v5/locationPreflight.ts`)

`BOUND`, `BOUND_INPUT_CHANGED` (with `locationChangedM`), `NOT_PROVIDED`, `NOT_FOUND_OR_EXPIRED`,
`ALREADY_USED`, `ACTOR_MISMATCH`, `VERSION_MISMATCH`, `SESSION_MISMATCH`, `BINDING_STORE_UNAVAILABLE`.
None of them refuses the report; each is recorded for the reviewer. Binding runs after every refusal
path of the submission, so a failed attempt never consumes a confirmation.

## Pre-submit check limits (`server/v5/locationPreflight.ts`)

The preflight answer would otherwise be an oracle: a crafted feed could be adjusted and re-checked
until it reads `NORMAL`. Each check is counted **before** it runs (`admit`):

| Limit | Value | Over the limit |
| --- | --- | --- |
| Per actor + capture session | `MAX_PREFLIGHTS_PER_SESSION` = 6 | `429 PREFLIGHT_LIMIT`, no assessment returned, counted as `refused` |
| Per actor (all sessions, 60 min window) | `MAX_PREFLIGHTS_PER_ACTOR` = 20 | same |
| Per IP (in memory) | `V5_PREFLIGHT_IP_LIMIT`, default 120/min | `429 RATE_LIMITED` (generous because of CGNAT) |
| Pending checks in the file | `MAX_PENDING_RECORDS` = 2000 | oldest dropped (their binding reads `NOT_FOUND_OR_EXPIRED`) |

A refused check never blocks the report: the form shows "check unavailable" and the citizen can still
send it. The ledger keeps digests and statuses only (no coordinates, no case id) for 60 minutes.

## Submission-path deviations (`server/v5/locationProtocol.ts`)

Reviewer-only layer about *how* the report reached the server, compared with the official form. It never
changes the P1 status, severity, CV output or case state, is never shown to the citizen, and attaches to
the case. Stored as `locationIntegrityP1.protocol`, written to `location.integrity_p1_assessed`, and fed to
fusion as group `SUBMISSION_PROTOCOL` (one group: one client; outside evidence coverage).

| Code | When | Conf. | Limitation |
| --- | --- | --- | --- |
| `CONFIRMATION_NOT_ISSUED_FOR_THIS_REPORT` | Binding `ACTOR_MISMATCH` / `ALREADY_USED` / `VERSION_MISMATCH` / `SESSION_MISMATCH` | 50% | Restored tab, client defect |
| `LOCATION_CHANGED_AFTER_CHECK` | `BOUND_INPUT_CHANGED` (30% if moved ≥50 m, else 15%) | 15–30% | Refresh racing the confirmation |
| `PRE_SUBMIT_CHECK_SKIPPED` | `NOT_PROVIDED` and no check reached the server for this session | 20% | Old client, network failure |
| `GPS_TRAIL_MISSING_FOR_DEVICE_GPS` | PWA device-GPS point without any sample trail | 15% | Slow GPS start |
| `GPS_TRAIL_REJECTED_BY_SCHEMA` | Trail ignored as invalid | 15% | Clock far off, form left open |
| `PRE_SUBMIT_CHECK_REPEATED` | ≥4 checks with ≥3 distinct inputs in one session; 50% when the result turned `NORMAL` after a flagged one | 30–50% | Moving to find a better fix |

## Normal use vs adversarial profiles

`tests/unit/location-adversarial-profiles.test.ts` (synthetic, rules not rates) pins the separation and
the **known limits**: a mock-location app with realistic jitter still reads `NORMAL` in the browser
path, and a cached fix on a still phone looks like a naive devtools override. Only an attested native
signal (isMock + Play Integrity) or verified GNSS can separate those; history checks are also bypassed
by a new device session (cross-session correlation is not implemented).

Privacy: an unbound preflight holds its assessment, an input digest and the point for at most 15
minutes. Binding replaces it with a used-marker (actor HMAC ref + times, no case id, no coordinates)
kept 24 hours to stop reuse.

## Citizen projection

`P1CitizenView`: assessment id, version, stage, status, time, coarse topics
(`LOCATION_CONSISTENCY`, `LOCATION_QUALITY`, `PIN_POSITION`, `PHOTO_METADATA`). No reason code,
score, basis text or threshold reaches the citizen (asserted in `tests/unit/location-integrity-p1-*.test.ts`).

## P2–P6 additions

| Layer | Module | Notes |
| --- | --- | --- |
| P2 Fingerprint | existing `fingerprintVerification.ts`, `fingerprintEventStore.ts`, `src/services/fingerprintProvider.ts` | Server re-fetches the event; linkedId = sha256(idempotency key + capture session); replay store; status flows into P1 `providers.fingerprint` and fusion. Live provider not validated (no credentials). |
| P3 Native + Play Integrity | `playIntegrity.ts`, existing `nativeIntegrity.ts` | See `docs/ANDROID_NATIVE_CONTRACT.md`. Off unless `ANDROID_NATIVE_INTAKE_ENABLED` and a configured verifier. |
| P4 GNSS | `gnssIntelligence.ts` | Schema + heuristic analyzer; provenance set by the server; synthetic fixtures are never evidence. PWA = UNSUPPORTED. |
| P5 Fusion | `locationRiskFusion.ts`, `fusionCalibration.ts`, `scripts/location/evaluate-fusion.ts` | Correlation groups (max per group) + noisy-OR; missing evidence lowers coverage/confidence only. Deterministic `fusionId`. Provisional, uncalibrated. |
| P6 UI | `P1AssessmentReview.tsx`, `FusionReview.tsx`, `LocationIntegrityStatusNotice.tsx` | Reviewer sees P1 + fusion + native layers; actions incl. ADD_NOTE / REQUEST_MORE_EVIDENCE; citizen retry state. |

Single status rule: the citizen and reviewer see one status, the P1 `detectionStatus`. Fusion adds
risk level, score, confidence, coverage and a recommended reviewer action; it never changes status,
severity, CV output or case state.

Calibration: `npx tsx scripts/location/evaluate-fusion.ts labelled.json` exits 2 unless the rows
are real-world ground truth with ≥30 manipulated and ≥100 genuine rows.

## Runtime and Docker check

```
npx tsx scripts/location/runtime-restart-check.ts verification/location-runtime-restart.json
RESTART_CHECK_MODE=docker npx tsx scripts/location/runtime-restart-check.ts verification/location-runtime-docker.json
```

Docker mode needs the images `pavement-pinn-app:li-check` (`docker build -t pavement-pinn-app:li-check .`)
and `pavement-pinn-inference:li-check` (`docker build -f inference/Dockerfile -t pavement-pinn-inference:li-check .`).
It uses its own network, named volumes and `pp-li-*` containers (removed afterwards), mounts `models/`
read-only, creates the deletion ledger once on its own volume (docs/DEPLOY_ID.md step 6, required by
`V5_DELETION_LEDGER_REQUIRED=true`), binds only 127.0.0.1:5398 and :8197, and never touches `./data`,
`.env` or ports 80/443. Last run: 13/13 PASS (`verification/location-runtime-docker.json`).

## Deferred

Cross-session correlation by network address (P7) is **not** in this release: no client address is
read, stored or scored for location risk. Design, prerequisites and test contract:
`docs/backlog/NETWORK_CORRELATION.md`.
