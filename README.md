# PAVEMENT-PINN

PAVEMENT-PINN helps residents report damaged roads and helps public works teams review reports, plan repairs, and track outcomes. The application combines computer vision, pavement engineering models, and human review.

## Fake GPS & Anti-Spoofing showcase

The location-integrity flow records browser location samples, creates a server-side shadow assessment, explains unavailable signals to residents, and gives authorized reviewers evidence and review actions. Browser GPS is treated as an unverified claim. The flow does not claim that a browser can prove genuine GPS or detect Android mock locations.

See [the concise before/after summary and final results](docs/SHOWCASE_FAKE_GPS_ANTI_SPOOFING.md).

![Citizen location signal unavailable](docs/anti-spoofing-ui-evidence/citizen-signal-unavailable.png)

## Run locally

Requirements: Node.js 20 or newer and npm.

```powershell
npm install
npm run dev
```

Open the local URL printed by Vite. Configure optional inference or external services through the environment variables described in `.env.example`. Secrets belong on the server and must not be placed in browser variables.

## Project areas

- `src/` — web application and user workflows
- `server/` — API, report workflow, and location-integrity assessment
- `inference/` — image and pavement-model services
- `tests/` — unit, integration, and browser tests

## Validation boundary

The final browser workflow passed its reported checks with conditions. Native Android mock-location detection, physical-device coverage, live provider verification, and a field pilot are not validated. The location assessment is shadow-only and does not reject reports or determine road-damage severity.
