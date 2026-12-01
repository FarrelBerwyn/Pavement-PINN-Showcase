# P7 backlog — cross-session correlation by network address

Status: **DEFERRED** (owner decision, 2026-12-01). Not part of this release. This release reads,
stores and scores **no** client address for location risk; P5 fusion has no network dependency.

## Why it was considered

A device session is free to create, so the per-reporter history check (`HISTORY_TRAVEL_IMPLAUSIBLE`)
is reset by starting a new session ("A7: new-session teleport"). Sessions from one network address
are not independent: one claiming Jakarta and another claiming Surabaya minutes later is worth a look.

## Design that was implemented (preserved, not shipped)

- `server/v5/networkCorrelation.ts` — `FileNetworkActivityStore`:
  - network key = full IPv4 or the IPv6 /64; the address itself is never stored, only
    `HMAC-SHA256(daily random salt, key)`; a new UTC day drops the salt and every record;
  - positions as 0.01° cells (~1.1 km); records kept at most 6 h; bounded per network and globally;
  - `correlate()` returns integers/flags only (`otherSessions`, `maxImpliedSpeedMps`, `farthestKm`,
    `freshSession`, `sessionsIssuedLastHour`, `otherReportingSessionsLastHour`).
- `server/v5/locationProtocol.ts` (network part) — indicators `CROSS_SESSION_TRAVEL_IMPLAUSIBLE`
  (> 83 m/s between sessions, confidence 0.40 fresh / 0.25) and `SESSION_CHURN_FROM_NETWORK`
  (≥ 5 other new reporting sessions in 1 h, 0.20), both with a CGNAT limitation, group
  `NETWORK_CORRELATION` in fusion, reviewer-only, never the citizen status.
- It was **never wired** into `routes.ts`.

Preserved copies: the original files are stored as git blobs (below). Branch
`backlog/p7-network-correlation` is to be created on top of the release commit, so the experimental
code builds against the modules it depends on; until then the blobs are the record:

| Blob | File |
|---|---|
| `5f96af44b0c0ed373ec367e9c430fd2742a03237` | server/v5/networkCorrelation.ts |
| `d61f5af8761712b5a748a723e2786cc4d434389f` | server/v5/locationProtocol.ts (with network part) |
| `5942227b33199b5c57c1d9dd6410b7eb5d43df52` | server/v5/locationRiskFusion.ts (with indicator groups) |
| `71855167aaeabadd8706f4f9d6ad7510b4f9a82d` | src/domain/v5/locationIntegrityP1.ts (with `NetworkCorrelationView`) |
| `340e579b9ce25a843ad3234da586ca5fb9cf660c` | tests/unit/location-adversarial-profiles.test.ts (with 3 network tests) |
| `63aa5c96548355c84e85100eaa40fbd9d8d2f3e9` | tests/unit/location-protocol-http.test.ts (with 4 network HTTP tests) |

`git cat-file -p <blob>` prints a file.

## Prerequisites before P7 can be re-opened

1. **Legal basis and DPIA.** An IP address is personal data under UU No. 27/2022 (PDP). Record the
   purpose (fraud indication for human review only), lawful basis, retention (≤ 6 h, daily salt),
   and inform citizens in the privacy notice.
2. **Correct client address in production.** `server/app.ts` trusts only `loopback`. Behind Caddy in
   a separate container every request carries Caddy's address, so all citizens would look like one
   network and trigger mass false positives. Set `trust proxy` to exactly the Caddy hop (its subnet or
   hop count) and test that `req.ip` is the real client; never trust arbitrary `X-Forwarded-For`.
3. **CGNAT false-positive measurement.** Indonesian mobile carriers put many phones behind one
   address. Measure `CROSS_SESSION_TRAVEL_IMPLAUSIBLE` on pilot traffic before any weight is used.
4. **Calibration** together with P5 (see `docs/LOCATION_INTEGRITY_VALIDATION_CHECKLIST.md`).

## Test contract (restore with the code)

Unit (`location-adversarial-profiles`):
- network keys: full IPv4 (also IPv4-mapped IPv6), IPv6 by /64, unusable input ignored;
- store: own claims excluded, a new UTC day forgets everything, the address is never stored;
- A7: a new session teleport is noted through the network layer; nearby neighbours are not.

HTTP (`location-protocol-http`, needs `trust proxy` + `X-Forwarded-For` in the test harness):
- a new device session on the same address claiming another city minutes later is noted (A7),
  the address never reaches the audit chain or the case record;
- the same two reports from different addresses are not correlated;
- CGNAT-like normal use: neighbours on one address reporting in the same city are not noted;
- many new sessions from one address that all make claims are noted as churn on the next new session.

Release guard kept in this release: `location-protocol-http` — "this release reads no client address
for location risk" (no network evidence, no address in records, events or the preflight store, no
network activity store file).

Note: the per-IP **rate limit** on `/api/v5/location-integrity/preflight` (`V5_PREFLIGHT_IP_LIMIT`,
in memory, same middleware as the other endpoints) is abuse protection, not risk assessment, and stays.
