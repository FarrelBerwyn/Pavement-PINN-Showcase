# Audit log: signed, append-only, publicly checkable

PAVEMENT-PINN records every case action (report, inspection, plan, work order, verification,
document issue) as one event in an append-only log. This page explains what protects that log,
what anyone can check, and what it does **not** prove.

## Why not "a blockchain"

The app does not need tokens, smart contracts or a consensus network. It needs two properties:

1. **Tamper evidence** — nobody, including the operator, can edit, reorder or delete a past event
   without it showing.
2. **Independent time evidence** — someone outside the operator can show a given state of the log
   existed by a certain time, so history cannot be quietly rewritten later.

That is the *transparency log* model used by Certificate Transparency (RFC 6962/9162) and Sigstore,
plus optional anchoring of checkpoints into Bitcoin with OpenTimestamps. It gives the useful
guarantees of a blockchain with no fees, no wallets and no personal data on-chain.

## Layers

| Layer | What it is | Where |
| --- | --- | --- |
| Event hash | SHA-256 over the RFC 8785 canonical JSON of the event, domain-separated (`PPINN-EVT-v1`) | `server/v5/chain.ts` |
| Hash chain | Each event carries `prev_hash`; `seq` has no gaps; event ids are unique | `chain.ts` `verifyChainText` |
| Signature | Ed25519 over every `event_hash`, with a `key_id` (rotation-ready keyring) | `chain.ts` |
| Head record | The case snapshot records the chain head, so removing the newest events is caught | `store.ts` `verify` |
| Merkle tree | RFC 6962 tree over all event hashes; inclusion proof per event | `server/v5/merkle.ts` |
| Checkpoints | Signed text `{chain, range, root, prev, time}` linked by `prev`; made when a report is issued | `store.ts` `addCheckpoint` |
| Consistency | RFC 6962 consistency proof between consecutive checkpoints: the log only grew | `merkle.ts`, `store.verifyCheckpoints` |
| Tree head | Signed head over the whole current log, served publicly | `server/v5/transparency.ts` |
| Time anchor | Checkpoint hash submitted to OpenTimestamps calendars → standard `.ots` proofs | `server/v5/anchoring.ts` |

Personal data never enters the log: actors are HMAC references, payloads hold ids, codes and
integers, free text passes the neutral-wording checker.

## Public endpoints (no login)

| Endpoint | Returns |
| --- | --- |
| `GET /api/v5/public/transparency/prod` | Signed tree head, public keys + fingerprints, event-log and checkpoint checks |
| `GET /api/v5/public/transparency/prod/inclusion?seq=N[&size=M]` | Inclusion proof of event `N` in the tree of size `M` |
| `GET /api/v5/public/transparency/prod/consistency?first=M[&second=N]` | Consistency proof between log sizes |
| `GET /api/v5/public/transparency/prod/checkpoints` | All checkpoints, their verification and anchor receipts |
| `GET /api/v5/public/anchors/<checkpointHash>/<i>.ots` | Detached OpenTimestamps proof for that checkpoint |
| `GET /api/v5/public/verify/<docId>` | Everything the `/v/<docId>` page shows for one report PDF |
| `GET /api/v5/public/chain/prod/verify` | Full event-log verification result |

The `/v/<docId>` page re-checks the Merkle inclusion proof and the checkpoint's Ed25519 signature
**in the reader's browser** with WebCrypto, and shows the key fingerprint to compare with the one
printed in the PDF.

## Offline verification (auditors)

1. Sign in as an Auditor or Operations Manager and download
   `GET /api/v5/audit/export/prod` (JSON with the byte-exact log, checkpoints, keys, tree head).
2. Run:

   ```bash
   npm run audit:verify -- pavement-pinn-audit-prod-2026-11-29.json --expect-key <fingerprint>
   ```

   Take `<fingerprint>` from a printed report or another channel you trust, not from the export.
   Exit code 0 means every event, checkpoint and the tree head verify.

3. Timestamp proofs (when `OTS_ENABLED=true`): save the checkpoint's `signedText` as
   `checkpoint.txt`, download its `.ots`, then with the OpenTimestamps client:

   ```bash
   pip install opentimestamps-client
   ots upgrade checkpoint.txt.ots   # after the calendar has committed (usually a few hours)
   ots verify checkpoint.txt.ots
   ```

## Keys

* Production: set `AUDIT_SIGNING_KEY_FILE` (for example a Docker secret) so the key does not live
  next to the log. Without it a key is generated once in `DATA_DIR/signing-key.pem`.
* Rotation: set a new key and a new `AUDIT_SIGNING_KEY_ID`, and put the old public key in
  `AUDIT_RETIRED_PUBLIC_KEYS_JSON` so older events keep verifying.

## What this does not prove

* It does not prove that what was reported in the field is true. Agencies verify on site.
* A server that holds its own key could re-sign an entirely forged history. What rules that out
  is evidence held by others: tree heads or reports already given to someone, and OpenTimestamps
  anchors. Turn anchoring on for any deployment where that matters.
