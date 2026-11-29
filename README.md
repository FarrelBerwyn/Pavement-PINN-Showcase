# PAVEMENT-PINN

PAVEMENT-PINN helps residents report damaged roads and helps public works teams review reports, plan repairs, and track outcomes. The application combines computer vision, pavement engineering models, and human review.

## Fake GPS & Anti-Spoofing showcase

The location-integrity flow records browser location samples, creates a server-side shadow assessment, explains unavailable signals to residents, and gives authorized reviewers evidence and review actions. Browser GPS is treated as an unverified claim. The flow does not claim that a browser can prove genuine GPS or detect Android mock locations.

See [the concise before/after summary and final results](docs/SHOWCASE_FAKE_GPS_ANTI_SPOOFING.md).

![Citizen location signal unavailable](docs/anti-spoofing-ui-evidence/citizen-signal-unavailable.png)

## Signed, publicly checkable audit trail

Every case action is an Ed25519-signed, hash-chained event under an RFC 6962 Merkle tree, with
signed checkpoints, consistency proofs, a public transparency API, an offline verifier
(`npm run audit:verify`) and optional OpenTimestamps anchoring into Bitcoin. The report
verification page re-checks the proofs in the reader's browser. See
[docs/AUDIT_TRANSPARENCY.md](docs/AUDIT_TRANSPARENCY.md).

Repeatable tamper-evidence demo (one case to a signed PDF, then a one-byte change that the offline
verifier catches at the right event): `npm run demo:audit`, walkthrough in Indonesian in
[docs/DEMO_AUDIT_ID.md](docs/DEMO_AUDIT_ID.md), example output in `samples/`.

## Run locally

Requirements: Node.js 20 or newer and npm (Python 3.11+ for the optional inference service).

```bash
npm install
npm run dev          # app + API
npm run lint && npm test && npm run build
```

Optional AI service (computer vision + pavement physics):

```bash
cd inference
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt     # torch / openvino-genai are only needed for PINN-1 and the local SLM
python -m uvicorn app.main:app --port 8100
```

Production on one VPS with Docker (HTTPS, audit key as a Docker secret): see
[docs/DEPLOY_ID.md](docs/DEPLOY_ID.md) (Indonesian).

Open the local URL printed by Vite. Configure optional inference or external services through the environment variables described in `.env.example`. Secrets belong on the server and must not be placed in browser variables.

## Reference data

Price, wage and office-directory tables live in `docs/v5` and `docs/v6`. This repository ships a
reconstructed partial pack; see [docs/REFERENCE_DATA.md](docs/REFERENCE_DATA.md). Missing tables
never stop the server; `GET /api/health/reference-data` lists them.

## Project areas

- `src/` — web application and user workflows
- `server/` — API, report workflow, and location-integrity assessment
- `inference/` — image and pavement-model services
- `tests/` — unit, integration, and browser tests
- `docs/` — audit transparency, reference data, improvement log ([docs/IMPROVEMENTS_2026-11.md](docs/IMPROVEMENTS_2026-11.md))
- `CLAUDE.md` — working rules for AI coding assistants

## Validation boundary

The final browser workflow passed its reported checks with conditions. Native Android mock-location detection, physical-device coverage, live provider verification, and a field pilot are not validated. The location assessment is shadow-only and does not reject reports or determine road-damage severity.
