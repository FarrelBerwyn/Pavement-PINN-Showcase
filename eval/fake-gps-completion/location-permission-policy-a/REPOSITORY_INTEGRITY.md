# Repository integrity — Policy A

- No commit, push, reset, clean, stash, checkout of other people's work, or restore. `HEAD` unchanged
  (`baseline/head.txt` = `0eaa3e1`).
- Baseline recorded before changes: `baseline/git-status.txt` (56 entries), `baseline/git-diff-stat.txt`.
  After: `outputs/git-status-after.txt`, `outputs/git-diff-stat-after.txt`.
- The tree holds uncommitted work from **three** Claude sessions. Git cannot attribute per-session changes in shared
  files; this session's files are listed in `IMPLEMENTATION_REPORT.md`.

## Concurrent-edit incident

- ~02:23 WIB: this session added the guard to `server/v5/routes.ts`; a save from the session "PAVEMENT-PINN
  anti-spoofing implementation" overwrote the file (~02:24, size 135,544 → 133,878 bytes) and the guard disappeared.
- That session was messaged; it confirmed it finished with `routes.ts`, and asked to keep its GNSS epoch-time check.
  The guard was re-applied on top of its version (its change kept), and its presence was re-checked after the final
  regression (3 references: import, call, error code).
- The same session also edited `LocationPermissionNotice.tsx` copy and its unit/E2E expectations earlier (GPS required,
  no map-pin promise); kept as-is — consistent with Policy A.

## Other repository changes from this session (earlier turns, same workstream)

- `.gitattributes`: `*.yml` / `*.yaml` → `text eol=lf`. Six tracked YAML files were re-checked-out with LF (no content
  change in Git; they had no local modifications). Fixes the CRLF-only failure of `tests/unit/audit-key-secret.test.ts`.
- `server/v5/locationRisk.ts`: one weight (`GPS_SAMPLES_UNAVAILABLE` 1 → 0 points).

## Secrets and data

- No `.env`, `.data/`, keys or session secrets touched or copied. E2E data lives in `.data/e2e-v5-security-*`
  (gitignored) and `test-results/` (artifacts).
- Evidence JSON (`screenshots/policy-a-real-permission-requests.json`) contains synthetic test coordinates only;
  evidence ids redacted.

## Untracked files added by this session

`src/domain/v5/gpsRequirement.ts`, `tests/unit/location-gps-required-http.test.ts`,
`tests/unit/location-permission-notice.test.ts`, `e2e-v5/location-permission.spec.ts`,
`src/features/location-integrity/LocationPermissionNotice.tsx`, `docs/QA_FAKE_GPS_UI_TRACEABILITY_ID.md`,
`docs/anti-spoofing-ui-evidence/citizen-*.png` (3), `eval/fake-gps-completion/location-permission-policy-a/**`.
