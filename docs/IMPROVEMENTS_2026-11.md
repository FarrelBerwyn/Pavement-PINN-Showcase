# Improvement pass — November 2026

Continues the showcase release; nothing was rewritten from scratch.

## Baseline found

* `npm run lint` failed: a test imported `native-poc/`, which is not in the repository.
* The server **crashed on start**: `docs/v5/data`, `docs/v6/data/prices` and the report template
  were not published. ~150 tests failed (every API, audit-chain, routing and price suite);
  one suite hung until timeout.
* One UI regression: the citizen success screen no longer showed the server's location-integrity
  result after submitting.

## Result

* `npm run lint` clean · `npm test`: **0 failures** (≈700 tests; 8 skipped that need the original
  price pack) · `npm run build` OK · production server boots · Python `pytest`: 81 passed.

## Changes

### Runs again
* `server/runtime/referenceData.ts`: one fail-soft loader for every reference table; missing
  files are reported at `GET /api/health/reference-data` and in the admin overview, never thrown.
* Reconstructed partial data pack with provenance (`docs/REFERENCE_DATA.md`); `roles.json`
  generated from the state machine.
* Price book: a missing wage or rental row now yields "labour/equipment not included" instead of
  a crash (`!` assertions removed); atomic price-book writes.
* Native-lab test moved to `tests/optional/` with instructions.

### Audit log ("blockchain" done in context)
* RFC 6962 **consistency proofs** and verification (`merkle.ts`).
* **Checkpoint history verification**: signed text, hash, signature, `prev` links, monotonic size,
  root-in-log, and consistency between consecutive checkpoints (`store.verifyCheckpoints`).
* Stricter event verification: chain id, format version, algorithm, unique event ids, key lookup
  by `key_id` (new statuses `BAD_FORMAT`, `UNKNOWN_KEY`, `DUPLICATE_EVENT_ID`).
* **Key management**: signing key from `AUDIT_SIGNING_KEY_FILE` / `_PEM` (outside the data dir),
  configurable key id, retired-key keyring for rotation, public key fingerprints.
* **Public transparency API**: signed tree head, inclusion and consistency proofs, checkpoints,
  keys; rate-limited (`server/v5/transparency.ts`).
* **Auditor export** + offline verifier CLI `npm run audit:verify` (exit code for CI/scripts).
* **OpenTimestamps anchoring** of checkpoints into Bitcoin (opt-in `OTS_ENABLED`), standard `.ots`
  proofs downloadable; status is reported honestly as PENDING until confirmed.
* Performance: parsed-event cache and O(1) idempotency lookup (was a full re-read per append);
  verification result reused only for byte-identical files.
* `/v/<docId>` page now re-verifies the Merkle inclusion proof and the checkpoint signature **in
  the browser** (WebCrypto), and shows the key fingerprint to compare with the PDF.

### Audit report (PDF)
* Rewritten template: numbered sections, summary grid, source-status legend, new
  **evidence-quality** section (capture method, GPS accuracy, sample count, AI screening),
  signing-key fingerprint, step-by-step verification box, page-break rules.

### Fake GPS / location integrity (still shadow-only)
* New explainable signals: `SAMPLE_JITTER_ABSENT`, `ACCURACY_IMPLAUSIBLY_PRECISE`,
  `COORDINATE_PRECISION_LOW`, `SPEED_FIELD_INCONSISTENT`, `HISTORY_COORDINATE_REUSE`, each with
  basis, limitation and low confidence; the overall cap is unchanged.
* History now considers the reporter's last five reports (was one).
* Reviewer panel: "Pola sinyal sintetis" indicator.
* Citizen success screen shows the server's location-integrity summary again.

### AI / computer vision
* Area-cracking severity divided mask area by `w×w` instead of `w×h` (portrait phone photos were
  over-graded, landscape under-graded) — fixed, with tests.
* Class-aware NMS offset now scales with the image size (fixed 10 000 px could merge classes on
  very large photos).
* Live preview uses the same quality rules as the evidence path (no false "BLURRY" on sharp
  high-resolution frames); messages use the configured acceptance threshold.
* `inference/requirements.txt` was missing `opencv-python-headless` and `openvino`.
* CI: new Python job running the inference test suite.

## Still open (needs people, data or devices)
* Original price/wage/equipment pack and verified office addresses.
* Field calibration of the CV severity thresholds and the location-risk weights.
* Native Android mock-location adapter and physical-device validation.

## Putaran otomatis (automated round, 2026-11-29)

Unattended pass following `docs/handoff/MISI_OTOMATIS.md`. Plain-language report:
[docs/LAPORAN_AKHIR_ID.md](LAPORAN_AKHIR_ID.md).

**Result:** `npm test` 703 → 718 tests (0 failures, 4 skipped that need the original price pack;
the 4 that skipped for a missing `inference/.venv` now run) · Python `pytest` 81 → 101 ·
Playwright: default 6/6, v5 13/13 · CI green on every push.

### CI and environment
* GitHub Actions on their Node 24 majors (checkout/setup-node/setup-python v7); the Node 20
  deprecation warnings are gone.
* Playwright configs stop early when `dist/` was not built with `VITE_BASE_PATH=/`.
* `inference/requirements.lock` (the Docker image's install list) lacked Pillow and pillow-heif:
  HEIC conversion never worked in the image. Pinned, with a test.

### Fixed (each with a test that failed first)
* **Citizen reports from real phones failed:** fractional GPS accuracy (e.g. 14.736) reached the
  integer-only audit chain, which threw mid-submission; Express 4 did not catch the async
  rejection, so the citizen got no answer and Node exited. Accuracy is logged in whole metres and
  every async route answers 500 JSON instead of crashing the process (`server/http/asyncRoute.ts`).
* **Public data:** `GET /api/v5/evidence/:id` (unauthenticated) returned the citizen's GPS sample
  trail; the public timeline listed internal events (`case.fraud_review`, `location.*`). Both are
  allowlists now. Contractor guest badges no longer see risk scores, device signals or the GPS
  trail.
* **Rate limits:** keyed by the verified session (or IP), not the raw header; tokens accepted
  only in canonical `body.signature` form; public reads limited.
* **Location integrity stays shadow-only:** unusable GPS samples no longer refuse a report;
  map-pin reports are "unavailable", not "suspicious"; travel history ignores map pins; the word
  "fraud" left the logged limitation text; citizen explanations, reviewer notes, review reasons
  and flag values pass the neutral-wording check.
* Reviewers can act on the location check of every case (the action form needed a citizen
  dialog first).
* **Audit report:** every chronology row has an Indonesian label; the QR/verify link includes the
  base path; `audit:verify` no longer shows a tick on checkpoints covering a changed event.
* **Inference:** pixel-count guard before decoding (a 0.45 MB PNG decoded to ~1.8 GB), very thin
  or empty photos give 4xx not 500, no raw OpenCV text to officers, bounded CV job queue (429),
  video analysis off the event loop.

### New
* `npm run demo:audit` — repeatable tamper-evidence demo (report → PDF → public verify →
  offline verify OK → one changed byte FAILS at that seq); `docs/DEMO_AUDIT_ID.md`, `samples/`.
* `docker-compose.audit-key.yml` — optional Docker secret for `AUDIT_SIGNING_KEY_FILE`;
  `docs/DEPLOY_ID.md` — VPS guide in Indonesian.

### Still open after this round
* `docker compose build` not run (no Docker on the build machine).
* No production path to create an agency's first Operations Manager (only test workspaces).
* Design questions listed in `docs/LAPORAN_AKHIR_ID.md` §5.

## Putaran 2 (automated round 2, 2026-11-29)

Following `docs/handoff/MISI_PUTARAN_2.md` (local); plain-language report in
[docs/LAPORAN_AKHIR_ID.md](LAPORAN_AKHIR_ID.md) ("Putaran 2"); proof in
[verification/RINGKASAN.md](../verification/RINGKASAN.md).

### Owner decisions implemented
* A size typed without a marker card is labelled **MASUKAN – tanpa kartu penanda** (PDF + UI), never
  "PERKIRAAN AI"; stored `areaStatus` unchanged.
* A PERMANENT plan needs a recorded cost run (Indonesian message; a client-sent estimate id does not
  count); TEMPORARY may go without, and the PDF says "tanpa estimasi biaya".
* `npm run bootstrap:agency` creates an agency's first OM (code printed once, HMAC only, audited,
  refuses twice, refuses while a server holds the data; `--reissue-code` before first sign-in).

### Fixed (each with a test)
* Another agency's case is 404 everywhere; **an OM could delete another agency's case** (DELETE had no
  visibility check).
* Guest/team badge QR links use `PUBLIC_URL` and the base path (were built from the Host header).
* No hash of the citizen's bearer token in the append-only log (challenge bound to the HMAC actor ref).
* Decimal prices kept as written; audit payloads store integer sen (a decimal submitted value broke the
  chain). Six more async v6 routes wrapped in `asyncRoute`.
* Public coordinates rounded to 4 decimals; 5xx answers are not replayed by the idempotency journal;
  a failed or refused AI analysis is `MODEL_UNAVAILABLE` with its reason, not zero detections.
* Found by the new suites: the cost message is shown before the quantity check; the location-integrity
  screens used "fraud", "pasti", "kecurangan" (also in the citizen dialog); `navigationTimeout` sat at
  the top level of `playwright.v5.config.ts` (ignored).
* **The Docker image could not print the audit PDF** (playwright was dev-only, no Chromium): runtime
  dependency + `chromium` package.

### New
* `npm run verify:all` (scripts/verify/), `playwright.verify.config.ts` + `e2e-verify/` (13 API + 5
  browser flow proofs against the production bundle and the real inference service),
  `scripts/verify/resilience.ts`, `npm run smoke` (scripts/smoke/), `tsconfig.e2e.json`.
* Fake-GPS scenarios through the HTTP API (10), PIN lockout over HTTP, access matrix (7 roles).
* `docs/HANDOFF_VPS_ID.md`, `docs/CEK_MANUAL_ID.md`, complete `.env.example`.
* Test-only rate-limit overrides `V5_WRITE_LIMIT`, `V5_PUBLIC_HEAVY_LIMIT`, `V6_PRICES_LIMIT`,
  `V6_WRITE_LIMIT`, `V6_LOGIN_LIMIT` (production defaults unchanged).

### Still open
* `docker compose build` not run (no Docker here).
* After a crash the single-instance lock must be removed by hand (by design, tested); with Docker's
  restart policy that means a restart loop until an operator acts — owner decision. *(Resolved in
  Putaran 3: proven-stale locks recover automatically.)*
* About 45 legacy async handlers in `server/routes/*` have no try/catch. *(Resolved in Putaran 3: all
  71 wrapped in `asyncRoute`, plus a global JSON error handler.)*
