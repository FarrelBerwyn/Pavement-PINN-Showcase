/**
 * Policy A (GPS required for citizen reports) through the real HTTP API, bypassing the form:
 * the server refuses a citizen report without an eligible device GPS fix before any side effect
 * (no case, no event, photo not consumed), never as a risk point or a mock signal. Staff paths,
 * mock-signal handling, idempotent replay and photo reuse protections are unchanged.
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
import { GPS_FIX_MAX_AGE_MS, checkGpsRequirement } from '../../src/domain/v5/gpsRequirement';
import { TEST_PIN, seedWorkspace } from '../helpers/v6Access';

process.env.INFERENCE_URL = 'http://127.0.0.1:9';
process.env['V5_SESSION-ISSUE_LIMIT'] = '200';
process.env['V5_CASE-SUBMIT_LIMIT'] = '200';

let server: Server;
let base = '';
let store: V5Store;
let dataDir = '';
let codes: Record<string, string> = {};

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gps-required-'));
  codes = seedWorkspace(dataDir);
  const app = express();
  app.use(express.json({ limit: '7mb' }));
  const router = express.Router();
  store = registerV5Routes(router, { dataDir, lenientCapture: true }).store;
  app.use(router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const call = async (url: string, opts: { token?: string; body?: unknown; idempotencyKey?: string } = {}) => {
  const res = await fetch(`${base}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token, 'x-v6-pin': TEST_PIN } : {}), ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  return { status: res.status, body: (await res.json()) as any };
};
const login = async (id: string) => (await call('/api/v6/session', { body: { code: codes[id], pin: TEST_PIN } })).body.data.token as string;
const device = async () => (await call('/api/v5/session/device', { body: {} })).body.data.token as string;

function jpeg(): Buffer {
  const seg = (marker: number, payload: Buffer) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xfe, Buffer.from(randomUUID())), Buffer.from([0xff, 0xda, 0, 4, 1, 2, 9, 9, 0xff, 0xd9])]);
}
async function photo(token: string) {
  const bytes = jpeg();
  const { nonce } = (await call('/api/v5/capture/nonce', { token, body: { action: 'OVERVIEW', evidenceDigest: createHash('sha256').update(bytes).digest('hex') } })).body.data;
  const r = await call('/api/v5/evidence', { token, body: { nonce, image: `data:image/jpeg;base64,${bytes.toString('base64')}`, kind: 'OVERVIEW', gps: { lat: -6.2006, lon: 106.8574, accuracyM: 8, speedMps: 0 }, motionSamples: 1, clientTime: new Date().toISOString() } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data.id as string;
}

const eligible = () => ({ lat: -6.2006, lon: 106.8574, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date(Date.now() - 2_000).toISOString() });
const body = (evidenceId: string, location: Record<string, unknown>) => ({ mode: 'SINGLE', evidenceIds: [evidenceId], ...location, locationConfirmation: { confirmed: true, at: new Date().toISOString() } });
const allEventsCount = () => store.list().reduce((n, c) => n + store.eventsFor(c.id, c.chainId).length, 0);

/** A refused citizen request: 400 with a rule, and nothing stored. Returns the photo id for reuse. */
async function expectRefused(location: Record<string, unknown>, expected: { code: string; rule?: string }) {
  const token = await device();
  const evidenceId = await photo(token);
  const cases = store.list().length;
  const events = allEventsCount();
  const r = await call('/api/v5/cases', { token, body: body(evidenceId, location) });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.code, expected.code, JSON.stringify(r.body));
  if (expected.rule) assert.equal(r.body.error.rule, expected.rule, JSON.stringify(r.body));
  assert.equal(store.list().length, cases, 'no case created');
  assert.equal(allEventsCount(), events, 'no audit event written');
  return { token, evidenceId, response: r };
}

test('no GPS evidence at all: refused (missing coordinates / source keep their existing validation)', async () => {
  await expectRefused({ accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString() }, { code: 'VALIDATION' });
  await expectRefused({ lat: -6.2, lon: 106.8, accuracyM: 8, locationCapturedAt: new Date().toISOString() }, { code: 'VALIDATION' });
});

test('map pin or typed address as the only location: refused with GPS_SOURCE_REQUIRED', async () => {
  for (const locationSource of ['map_pin', 'manual']) {
    await expectRefused({ ...eligible(), locationSource }, { code: 'LOCATION_GPS_REQUIRED', rule: 'GPS_SOURCE_REQUIRED' });
  }
});

test('an unknown location source (invalid location status) is refused', async () => {
  await expectRefused({ ...eligible(), locationSource: 'gps_verified' }, { code: 'VALIDATION' });
});

test('a client "verified" boolean, a client risk score or a client status never replaces the GPS fix', async () => {
  await expectRefused({ ...eligible(), locationSource: 'map_pin', gpsVerified: true, locationVerified: true, riskScore: 0, locationIntegrity: { status: 'NORMAL_SIGNAL' } }, { code: 'LOCATION_GPS_REQUIRED', rule: 'GPS_SOURCE_REQUIRED' });
});

test('invalid coordinates are refused', async () => {
  await expectRefused({ ...eligible(), lat: 91 }, { code: 'VALIDATION' });
  await expectRefused({ ...eligible(), lon: 'x' }, { code: 'VALIDATION' });
});

test('missing or invalid accuracy is refused', async () => {
  const { accuracyM: _a, ...noAccuracy } = eligible();
  await expectRefused(noAccuracy, { code: 'VALIDATION' });
  await expectRefused({ ...eligible(), accuracyM: -1 }, { code: 'VALIDATION' });
});

test('missing, malformed, stale or future capture time is refused with its own rule', async () => {
  const { locationCapturedAt: _t, ...noTime } = eligible();
  await expectRefused(noTime, { code: 'LOCATION_GPS_REQUIRED', rule: 'GPS_TIMESTAMP_MISSING' });
  await expectRefused({ ...eligible(), locationCapturedAt: 'yesterday' }, { code: 'LOCATION_GPS_REQUIRED', rule: 'GPS_TIMESTAMP_MISSING' });
  await expectRefused({ ...eligible(), locationCapturedAt: new Date(Date.now() - GPS_FIX_MAX_AGE_MS - 5_000).toISOString() }, { code: 'LOCATION_GPS_REQUIRED', rule: 'GPS_FIX_STALE' });
  await expectRefused({ ...eligible(), locationCapturedAt: new Date(Date.now() + 5 * 60_000).toISOString() }, { code: 'LOCATION_GPS_REQUIRED', rule: 'GPS_FIX_IN_FUTURE' });
});

test('a refusal consumes nothing: the same photo is accepted once a fresh device fix is sent', async () => {
  const { token, evidenceId } = await expectRefused({ ...eligible(), locationSource: 'map_pin' }, { code: 'LOCATION_GPS_REQUIRED' });
  const ok = await call('/api/v5/cases', { token, body: body(evidenceId, eligible()) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('eligible fresh device GPS: accepted; a GPS refusal earlier never left a risk point or a mock status', async () => {
  const token = await device();
  // A refused attempt first (permission denied in the form = no device fix), then the real one.
  const refused = await call('/api/v5/cases', { token, body: body(await photo(token), { ...eligible(), locationSource: 'map_pin', accuracyM: 999 }) });
  assert.equal(refused.status, 400);
  const sent = await call('/api/v5/cases', { token, body: body(await photo(token), eligible()) });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.state, 'TRIAGE');
  assert.notEqual(sent.body.data.locationIntegrity.status, 'MOCK_DETECTED');
  assert.notEqual(sent.body.data.locationIntegrityP1.status, 'MOCK_DETECTED');
  const stored = store.get(sent.body.data.caseId)!;
  // No sample trail was sent: the trail gap is information for the reviewer, worth zero points.
  const gap = stored.locationRiskAssessment!.reasons.find((r) => r.code === 'GPS_SAMPLES_UNAVAILABLE');
  assert.ok(gap, 'the reviewer still sees the gap');
  assert.equal(gap!.points, 0);
  const p1Gap = stored.locationIntegrityP1!.current.reasons.find((r) => r.code === 'GPS_SAMPLES_UNAVAILABLE');
  assert.ok(p1Gap, 'P1 keeps the diagnostic');
  assert.equal(p1Gap!.points, 0);
  assert.equal(p1Gap!.category, 'UNAVAILABLE', 'missing data never counts as an anomaly');
});

test('mock evidence stays independent: a client mock field cannot create or clear MOCK_DETECTED on the PWA path', async () => {
  const token = await device();
  const sent = await call('/api/v5/cases', { token, body: body(await photo(token), { ...eligible(), mockFlag: true, isMock: true, mockDetected: true }) });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  // Only a server-verified native claim may produce MOCK_DETECTED (native intake is off in this test).
  assert.notEqual(sent.body.data.locationIntegrityP1.status, 'MOCK_DETECTED');
});

test('idempotent replay returns the same case; a claimed photo cannot be reused for a second report', async () => {
  const token = await device();
  const evidenceId = await photo(token);
  const key = `ppGpsReq_${randomUUID().replaceAll('-', '')}`;
  const request = body(evidenceId, eligible());
  const first = await call('/api/v5/cases', { token, body: request, idempotencyKey: key });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const replay = await call('/api/v5/cases', { token, body: request, idempotencyKey: key });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.data.caseId, first.body.data.caseId);
  const reuse = await call('/api/v5/cases', { token, body: body(evidenceId, eligible()) });
  assert.notEqual(reuse.status, 200, 'the photo already belongs to a report');
});

test('staff roles keep their existing location paths (Policy A covers citizen reports only)', async () => {
  const staff = await login('ACC-INSPECT');
  const pin = await call('/api/v5/cases', { token: staff, body: body(await photo(staff), { ...eligible(), locationSource: 'map_pin', accuracyM: 999 }) });
  assert.equal(pin.status, 200, JSON.stringify(pin.body));
});

test('rule unit: freshness boundary, clock skew tolerance and source check', () => {
  const now = Date.parse('2026-12-01T03:00:00.000Z');
  const at = (ms: number) => new Date(now - ms).toISOString();
  const claim = (over: Record<string, unknown> = {}) => ({ locationSource: 'device_gps', lat: -6.2, lon: 106.8, accuracyM: 8, capturedAt: at(1_000), ...over });
  assert.equal(checkGpsRequirement(claim(), now).ok, true);
  assert.equal(checkGpsRequirement(claim({ capturedAt: at(GPS_FIX_MAX_AGE_MS) }), now).ok, true);
  assert.equal(checkGpsRequirement(claim({ capturedAt: at(GPS_FIX_MAX_AGE_MS + 1) }), now).rule, 'GPS_FIX_STALE');
  assert.equal(checkGpsRequirement(claim({ capturedAt: at(-60_000) }), now).ok, true);
  assert.equal(checkGpsRequirement(claim({ capturedAt: at(-60_001) }), now).rule, 'GPS_FIX_IN_FUTURE');
  assert.equal(checkGpsRequirement(claim({ locationSource: 'map_pin' }), now).rule, 'GPS_SOURCE_REQUIRED');
  assert.equal(checkGpsRequirement(claim({ accuracyM: Number.NaN }), now).rule, 'GPS_ACCURACY_MISSING');
  assert.equal(checkGpsRequirement(claim({ lat: 200 }), now).rule, 'GPS_COORDINATES_INVALID');
});
