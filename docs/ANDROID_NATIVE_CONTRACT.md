# Android native location claim — server contract (P3/P4)

Status: **server side implemented and tested; Android client NOT IMPLEMENTED.** This repository has
no Android project, and the build machine has no JDK, Gradle or Android SDK. Nothing here claims a
working native app.

## What the Android app must send

`POST /api/v5/cases` (same session, evidence and confirmation as the PWA) with two extra fields:

```jsonc
{
  "captureSessionId": "<uuid, same as the claim>",
  "nativeLocationClaim": {
    "version": 1,
    "platform": "ANDROID_NATIVE",
    "captureSessionId": "<uuid>",
    "sequence": 1,
    "capturedAt": "<ISO time of Location.getTime()>",
    "latitude": -6.2006213, "longitude": 106.8574412, "accuracyM": 6.5,
    "speedMps": null, "altitudeM": null, "headingDeg": null,
    "mockFlag": false,                 // Location.isMock() (API 31+) / isFromMockProvider() earlier; null if unknown
    "gnssSha256": "<hex sha256 of JSON.stringify(gnssMeasurements)>",   // optional
    "integrityToken": "<standard Play Integrity token>"
  },
  "gnssMeasurements": { "schemaVersion": "gnss-measurements/1", ... }   // optional, see server/v5/gnssIntelligence.ts
}
```

The integrity token must be requested with
`StandardIntegrityTokenRequest.builder().setRequestHash(requestHash)` where `requestHash` is
`nativeClaimRequestHash(claim)` from `server/v5/playIntegrity.ts`:

```
base64url( sha256( "pavement-pinn:native-claim:v1:" + JSON.stringify([
  version, platform, captureSessionId, sequence, capturedAt,
  latitude, longitude, accuracyM, speedMps, altitudeM, headingDeg, mockFlag,
  gnssSha256 or null
]) ) )
```

Test vectors (claim: session `3f1c2a7e-9b4d-4e8a-8c1f-2d6b7a9e0c11`, sequence 1,
`2026-11-30T03:00:00.000Z`, -6.2006213, 106.8574412, accuracy 6.5, speed/alt/heading null, mockFlag false):

| Case | requestHash |
| --- | --- |
| no GNSS | `CMcGiny0WP73Tkdy8aLRNASJuv4vr4UcNkHCUhx1B4o` |
| GNSS `{"schemaVersion":"gnss-measurements/1","platform":"ANDROID_NATIVE","androidApiLevel":33,"rawMeasurementsSupported":true,"epochs":[]}` (sha256 `a0f874a0…7c5eff`) | `-H9zcx3phz5bJfVRcb0RAXgqEu8TDufYZejMdeDazSI` |

Number formatting must match JavaScript `JSON.stringify` (for example `6.5`, not `6.50`).

## What the server does

1. `assessNativeLocationClaim` (existing) validates the claim shape and capture-session binding.
2. `createPlayIntegrityVerifier` decodes the token **server-side** via `decodeIntegrityToken`
   (OAuth with the service account), refuses a replayed token (`play-integrity-tokens.json`,
   token hash only, 30 min), checks package, `requestHash`, freshness (≤5 min), `PLAY_RECOGNIZED`
   and `MEETS_DEVICE_INTEGRITY`/`MEETS_STRONG_INTEGRITY`.
3. Only then `isMock()==true` becomes `MOCK_INDICATED` → P1 status `MOCK_DETECTED`. A client
   boolean, a client verdict or a replayed token never does.
4. GNSS is `ANDROID_NATIVE_VERIFIED` only when its digest is inside the verified claim; otherwise
   `ANDROID_NATIVE_UNVERIFIED`. The server sets provenance; a client field cannot.
5. Nothing rejects the report.

## Configuration

```
ANDROID_NATIVE_INTAKE_ENABLED=true          # also needs a working verifier below
PLAY_INTEGRITY_ENABLED=true
PLAY_INTEGRITY_PACKAGE_NAME=id.example.app
PLAY_INTEGRITY_SERVICE_ACCOUNT_FILE=/run/secrets/play_integrity.json   # or _JSON
PLAY_INTEGRITY_TIMEOUT_MS=3000
```

`GET /api/v5/location-integrity/providers` (staff) shows what is active, without secrets.

## Needed for live validation

- An Android app (Kotlin) in the Play Console with Play Integrity enabled, linked Cloud project.
- A service account with the Play Integrity API scope (JSON key, kept outside the repo).
- Signing configuration and an internal-testing track build.
- Physical devices: one normal, one with a mock-location app enabled, one rooted/unlocked.
- For GNSS: devices with raw measurement support (GnssStatus/GnssMeasurement, API 24+, AGC API 26+).
