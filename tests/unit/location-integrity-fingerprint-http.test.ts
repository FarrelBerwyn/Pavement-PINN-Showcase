/**
 * P2 through the real HTTP submission path: the real Fingerprint verifier and the real replay store,
 * with only the provider's Server API simulated. Every failure mode must leave the report accepted,
 * add no risk, keep provider data away from the citizen and never persist the raw visitor ID.
 * This is NOT live provider validation (no credentials): it proves the server-side handling only.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';
import { registerV5Routes } from '../../server/v5/routes';
import type { V5Store } from '../../server/v5/store';
import { createFingerprintVerificationService } from '../../server/v5/fingerprintVerification';
import { FileFingerprintEventStore } from '../../server/v5/fingerprintEventStore';
import type { FingerprintHmacKeyring } from '../../server/v5/fingerprintReferences';

process.env.INFERENCE_URL = 'http://127.0.0.1:9';
process.env['V5_SESSION-ISSUE_LIMIT'] = '200';

const RAW_VISITOR = 'raw-visitor-id-must-not-persist';
const keyring: FingerprintHmacKeyring = { activeVersion: 'v1', keys: { v1: Buffer.from('p2-http-test-key-material-at-least-32-bytes') } };
type Mode = 'VERIFIED_VPN' | 'TIMEOUT' | 'HTTP_500' | 'LINK_MISMATCH' | 'STALE' | 'NON_BROWSER';
let mode: Mode = 'VERIFIED_VPN';
const linkFor = (key: string, session: string) => createHash('sha256').update(`pavement-pinn:fingerprint-link:v1:${key}:${session}`).digest('hex');
let expectedLink = '';

/** Simulated Fingerprint Server API v4 (`GET /v4/events/{id}`). */
const providerFetch = (input: string | URL, init?: RequestInit): Promise<Response> => {
  const eventId = decodeURIComponent(String(input).split('/v4/events/')[1] ?? '');
  if (mode === 'TIMEOUT') return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  if (mode === 'HTTP_500') return Promise.resolve(new Response('{}', { status: 500 }));
  const event = {
    event_id: eventId,
    linked_id: mode === 'LINK_MISMATCH' ? '0'.repeat(64) : expectedLink,
    timestamp: mode === 'STALE' ? Date.now() - 31 * 60_000 : Date.now(),
    source: mode === 'NON_BROWSER' ? 'device' : 'browser',
    sdk: { platform: mode === 'NON_BROWSER' ? 'android' : 'js' },
    identification: { visitor_id: RAW_VISITOR, visitor_found: true, confidence: { score: 0.93 } },
    bot: 'not_detected', vpn: true, vpn_confidence: 'high', proxy: false, tampering: false
  };
  return Promise.resolve(new Response(JSON.stringify(event), { status: 200 }));
};

let server: Server;
let base = '';
let store: V5Store;
let dataDir = '';

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-p2-http-'));
  const events = new FileFingerprintEventStore(path.join(dataDir, 'fp-events.json'), keyring);
  const fingerprintVerification = createFingerprintVerificationService({ enabled: true, secretKey: 'server-only-test-secret', region: 'ap', timeoutMs: 200 }, providerFetch, Date.now, events);
  const app = express();
  app.use(express.json({ limit: '7mb' }));
  const router = express.Router();
  store = registerV5Routes(router, { dataDir, lenientCapture: true, fingerprintVerification }).store;
  app.use(router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const call = async (url: string, opts: { token?: string; body?: unknown; key?: string } = {}) => {
  const res = await fetch(`${base}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token } : {}), ...(opts.key ? { 'Idempotency-Key': opts.key } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  return { status: res.status, body: (await res.json()) as any };
};
const device = async () => (await call('/api/v5/session/device', { body: {} })).body.data.token as string;
async function photo(token: string) {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0, 38]), Buffer.from(randomUUID()), Buffer.from([0xff, 0xd9])]);
  const { nonce } = (await call('/api/v5/capture/nonce', { token, body: { action: 'OVERVIEW', evidenceDigest: createHash('sha256').update(bytes).digest('hex') } })).body.data;
  return (await call('/api/v5/evidence', { token, body: { nonce, image: `data:image/jpeg;base64,${bytes.toString('base64')}`, kind: 'OVERVIEW', gps: { lat: -6.2006, lon: 106.8574, accuracyM: 8 }, clientTime: new Date().toISOString() } })).body.data.id as string;
}
async function submit(eventId: string, key = randomUUID().replaceAll('-', '')) {
  const token = await device();
  const session = randomUUID();
  expectedLink = linkFor(key, session);
  const point = [-6.2106 + Math.random() * 0.01, 106.8474] as const;
  const samples = [0, 1, 2, 3].map((i) => ({ sequence: i + 1, lat: point[0] + i * 0.0000031, lon: point[1] - i * 0.0000027, accuracyM: 8 + i * 0.7, t: Date.now() - (4 - i) * 1500, speedMps: null, altitudeM: null, headingDeg: null }));
  const sent = await call('/api/v5/cases', { token, key, body: {
    mode: 'SINGLE', evidenceIds: [await photo(token)], lat: point[0], lon: point[1], accuracyM: 8, locationSource: 'device_gps',
    locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() },
    captureSessionId: session, gpsSamples: samples, fingerprintEventId: eventId
  } });
  return { sent, key, session };
}

const CASES: { mode: Mode; status: string; riskFromProvider: boolean }[] = [
  { mode: 'VERIFIED_VPN', status: 'VERIFIED', riskFromProvider: true },
  { mode: 'TIMEOUT', status: 'FAILED', riskFromProvider: false },
  { mode: 'HTTP_500', status: 'FAILED', riskFromProvider: false },
  { mode: 'LINK_MISMATCH', status: 'INVALID', riskFromProvider: false },
  { mode: 'STALE', status: 'INVALID', riskFromProvider: false },
  { mode: 'NON_BROWSER', status: 'INVALID', riskFromProvider: false }
];

for (const c of CASES) {
  test(`P2 ${c.mode}: report accepted, provider status ${c.status}, ${c.riskFromProvider ? 'verified VPN is weak reviewer evidence' : 'no risk from the provider'}`, async () => {
    mode = c.mode;
    const { sent } = await submit(`evt_${randomUUID().replaceAll('-', '').slice(0, 20)}`);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.data.state, 'TRIAGE', 'provider failure never blocks a report');
    const record = store.get(sent.body.data.caseId)!;
    // TIMEOUT is reported by the verifier as FAILED (aborted request) or TIMEOUT: both are failures, never VERIFIED.
    assert.ok(c.mode === 'TIMEOUT' ? ['FAILED', 'TIMEOUT'].includes(record.browserDeviceIntelligence!.status) : record.browserDeviceIntelligence!.status === c.status, record.browserDeviceIntelligence!.status);
    assert.equal(record.locationIntegrityP1!.current.providers.fingerprint, record.browserDeviceIntelligence!.status, 'P1 records the same provider status');
    const groups = record.locationIntegrityP1!.fusion!.contributing.map((g) => g.group);
    assert.equal(groups.includes('PROVIDER_NETWORK'), c.riskFromProvider);
    assert.ok(groups.every((g) => !g.startsWith('PROVIDER_') || c.riskFromProvider));
    assert.doesNotMatch(JSON.stringify(sent.body.data.locationIntegrityP1), /vpn|fingerprint|visitor|PROVIDER/i, 'the citizen sees no provider data');
  });
}

test('P2 replay: one provider event reused for another submission is INVALID and adds no risk', async () => {
  mode = 'VERIFIED_VPN';
  const eventId = `evt_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const first = await submit(eventId);
  assert.equal(store.get(first.sent.body.data.caseId)!.browserDeviceIntelligence!.status, 'VERIFIED');
  const second = await submit(eventId);
  assert.equal(second.sent.status, 200);
  const rec = store.get(second.sent.body.data.caseId)!;
  assert.equal(rec.browserDeviceIntelligence!.status, 'INVALID');
  assert.equal(rec.locationIntegrityP1!.fusion!.contributing.some((g) => g.group.startsWith('PROVIDER_')), false);
});

test('P2 privacy: the raw visitor ID and the server secret are never persisted', () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
  walk(dataDir);
  for (const f of files.filter((p) => /\.(json|jsonl)$/.test(p))) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, new RegExp(RAW_VISITOR), f);
    assert.doesNotMatch(text, /server-only-test-secret/, f);
  }
});
