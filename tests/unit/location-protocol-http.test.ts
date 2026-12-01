/**
 * Submission-path deviations through the real HTTP API: a normal citizen flow records none; a
 * skipped pre-submit check, a reused confirmation and repeated checks (tuning a location until it
 * comes back NORMAL) are recorded for the reviewer. None of them refuses the report, changes the
 * citizen status, or reaches the citizen.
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
import { MAX_PREFLIGHTS_PER_SESSION } from '../../server/v5/locationPreflight';
import type { V5Store } from '../../server/v5/store';
import { bannedWordsIn } from '../../src/domain/v5/wording';
import { TEST_PIN, seedWorkspace } from '../helpers/v6Access';

process.env.INFERENCE_URL = 'http://127.0.0.1:9';
process.env['V5_SESSION-ISSUE_LIMIT'] = '200';

let server: Server;
let base = '';
let store: V5Store;
let dataDir = '';
let codes: Record<string, string> = {};

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-protocol-'));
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

const call = async (url: string, opts: { token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${base}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token, 'x-v6-pin': TEST_PIN } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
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

type Sample = { sequence: number; lat: number; lon: number; accuracyM: number; t: number; speedMps: number | null; altitudeM: number | null; headingDeg: number | null };
const jittered = (n: number, lat: number, lon: number, shift = 0): Sample[] =>
  Array.from({ length: n }, (_, i) => ({ sequence: i + 1, lat: lat + i * 0.0000031 + 0.00000017 + shift * 1e-7, lon: lon - i * 0.0000027 + 0.00000013, accuracyM: 8 + i * 0.7, t: Date.now() - (n - i) * 1_500, speedMps: null, altitudeM: null, headingDeg: null }));
const teleport = (lat: number, lon: number): Sample[] => [
  { sequence: 1, lat: lat + 0.13, lon: lon + 0.07, accuracyM: 9.4, t: Date.now() - 4_000, speedMps: null, altitudeM: null, headingDeg: null },
  { sequence: 2, lat: lat + 0.0000021, lon: lon - 0.0000013, accuracyM: 8.7, t: Date.now() - 2_000, speedMps: null, altitudeM: null, headingDeg: null }
];
const location = (point: [number, number], samples: Sample[] | null, sessionId: string | null) => ({
  lat: point[0], lon: point[1], accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(),
  ...(sessionId ? { captureSessionId: sessionId } : {}), ...(samples ? { gpsSamples: samples } : {})
});
const preflight = (token: string, body: Record<string, unknown>) => call('/api/v5/location-integrity/preflight', { token, body });
async function submit(token: string, body: Record<string, unknown>, confirmation: Record<string, unknown> = {}) {
  const evidenceId = await photo(token);
  return call('/api/v5/cases', { token, body: { mode: 'SINGLE', evidenceIds: [evidenceId], ...body, locationConfirmation: { confirmed: true, at: new Date().toISOString(), ...confirmation } } });
}
const confirm = (a: { assessmentId: string; assessmentVersion: number; status: string }) => ({ assessmentId: a.assessmentId, assessmentVersion: a.assessmentVersion, acknowledgedStatus: a.status });
const protocolCodes = (caseId: string) => (store.get(caseId)!.locationIntegrityP1!.protocol?.indicators ?? []).map((i) => i.code);
const CITIZEN_FORBIDDEN = /PRE_SUBMIT|CONFIRMATION_NOT|GPS_TRAIL|LOCATION_CHANGED_AFTER|protocol|SUBMISSION_PROTOCOL/i;

function assertNeutralReviewerOnly(sent: { body: any }) {
  assert.equal(sent.body.data.state, 'TRIAGE', 'the report is never refused');
  assert.doesNotMatch(JSON.stringify({ ...sent.body.data, routing: undefined, screening: undefined, handledBy: undefined }), CITIZEN_FORBIDDEN, 'the citizen sees no submission-path indicator');
  const p1 = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  for (const i of p1.protocol!.indicators) {
    assert.ok(i.basis.length > 10 && i.limitation.length > 10, i.code);
    assert.deepEqual(bannedWordsIn(`${i.basis} ${i.limitation}`), [], i.code);
    assert.ok(Number.isInteger(i.confidenceBps));
  }
}

test('normal flow (check, confirm, send the same snapshot) records no submission-path deviation', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.21061, 106.84741];
  const body = location(point, jittered(4, ...point), sessionId);
  const pre = await preflight(token, body);
  assert.equal(pre.body.data.assessment.status, 'NORMAL');
  const sent = await submit(token, body, confirm(pre.body.data.assessment));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assertNeutralReviewerOnly(sent);
  assert.deepEqual(protocolCodes(sent.body.data.caseId), []);
  const p1 = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(p1.protocol!.preflight!.attempts, 1);
  assert.ok(!p1.fusion!.contributing.some((c) => c.group === 'SUBMISSION_PROTOCOL'));
  assert.equal(p1.fusion!.recommendedReviewerAction, 'ROUTINE');
});

test('a scripted submission without any pre-submit check and without the GPS trail is noted for review', async () => {
  const token = await device();
  const point: [number, number] = [-6.31061, 106.74741];
  const sent = await submit(token, location(point, null, randomUUID()));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assertNeutralReviewerOnly(sent);
  assert.equal(sent.body.data.locationIntegrityP1.status, 'SIGNAL_UNAVAILABLE', 'the citizen status is unchanged');
  assert.deepEqual(protocolCodes(sent.body.data.caseId).sort(), ['GPS_TRAIL_MISSING_FOR_DEVICE_GPS', 'PRE_SUBMIT_CHECK_SKIPPED']);
  // Reviewer context only: missing data (no check reached the server, no GPS trail) never adds risk.
  const fusion = store.get(sent.body.data.caseId)!.locationIntegrityP1!.fusion!;
  assert.ok(fusion.evidence.filter((e) => e.layer === 'SUBMISSION_PROTOCOL').every((e) => e.direction === 'NEUTRAL' && e.effectiveBps === 0));
  assert.equal(fusion.contributing.some((c) => c.group === 'SUBMISSION_PROTOCOL'), false);
  assert.equal(fusion.score, 0);
});

test('a confirmation reused for a second report is noted (ALREADY_USED)', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.32061, 106.73741];
  const body = location(point, jittered(4, ...point), sessionId);
  const pre = await preflight(token, body);
  const first = await submit(token, body, confirm(pre.body.data.assessment));
  assert.deepEqual(protocolCodes(first.body.data.caseId), []);
  const second = await submit(token, location([-6.32561, 106.73241], jittered(4, -6.32561, 106.73241), sessionId), confirm(pre.body.data.assessment));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assertNeutralReviewerOnly(second);
  assert.equal(store.get(second.body.data.caseId)!.locationIntegrityP1!.binding.outcome, 'ALREADY_USED');
  assert.ok(protocolCodes(second.body.data.caseId).includes('CONFIRMATION_NOT_ISSUED_FOR_THIS_REPORT'));
});

test('repeated checks that tune a location until it reads NORMAL hit the limit and are noted; the report still files', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.21061, 106.84741];
  const first = await preflight(token, location(point, teleport(...point), sessionId));
  assert.equal(first.body.data.assessment.status, 'SUSPICIOUS');
  let last = first.body.data.assessment;
  let lastBody: Record<string, unknown> = {};
  for (let i = 1; i < MAX_PREFLIGHTS_PER_SESSION; i++) {
    lastBody = location(point, jittered(4, ...point, i), sessionId);
    const r = await preflight(token, lastBody);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    last = r.body.data.assessment;
  }
  assert.equal(last.status, 'NORMAL');
  const refused = await preflight(token, location(point, jittered(4, ...point, 99), sessionId));
  assert.equal(refused.status, 429);
  assert.equal(refused.body.error.code, 'PREFLIGHT_LIMIT');
  assert.equal(refused.body.data, undefined, 'a refused check returns no assessment');

  const sent = await submit(token, lastBody, confirm(last));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assertNeutralReviewerOnly(sent);
  assert.equal(sent.body.data.locationIntegrityP1.status, 'NORMAL', 'the citizen status is the location status only');
  const p1 = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(p1.binding.outcome, 'BOUND');
  const repeated = p1.protocol!.indicators.find((i) => i.code === 'PRE_SUBMIT_CHECK_REPEATED');
  assert.ok(repeated, `indicators ${protocolCodes(sent.body.data.caseId)}`);
  assert.equal(repeated!.confidenceBps, 5000, 'flagged then NORMAL weighs more');
  assert.equal(p1.protocol!.preflight!.refused, 1);
  assert.equal(p1.protocol!.preflight!.statuses[0], 'SUSPICIOUS');
  assert.notEqual(p1.fusion!.recommendedReviewerAction, 'ROUTINE');

  const event = store.eventsFor(sent.body.data.caseId, store.get(sent.body.data.caseId)!.chainId).find((e) => e.type === 'location.integrity_p1_assessed');
  assert.ok((event!.payload as any).protocol.indicators.length > 0, 'deviations are in the signed audit chain');

  const detail = await call(`/api/v5/cases/${sent.body.data.caseId}/review-detail`, { token: await login('ACC-COORD') });
  assert.equal(detail.status, 200);
  assert.ok(detail.body.data.locationIntegrityP1.protocol.indicators.some((i: { code: string }) => i.code === 'PRE_SUBMIT_CHECK_REPEATED'));
});

// Cross-session correlation by network address (A7 and its CGNAT/churn contract) is deferred to a
// later release: see docs/backlog/NETWORK_CORRELATION.md and the backlog/p7-network-correlation branch.

test('this release reads no client address for location risk: no network evidence, no address in records or stores', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.21061, 106.84741];
  const body = location(point, jittered(4, ...point), sessionId);
  const pre = await preflight(token, body);
  const sent = await submit(token, body, confirm(pre.body.data.assessment));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const rec = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal('network' in (rec.protocol ?? {}), false, 'no network view in the protocol assessment');
  assert.ok(rec.fusion!.evidence.every((e) => !/NETWORK_CORRELATION|CROSS_SESSION|SESSION_CHURN/.test(`${e.group} ${e.reasonCode}`)));
  const event = store.eventsFor(sent.body.data.caseId, store.get(sent.body.data.caseId)!.chainId).find((e) => e.type === 'location.integrity_p1_assessed')!;
  const preflightStore = fs.readFileSync(path.join(dataDir, 'v5', 'location-preflight.json'), 'utf8');
  for (const text of [JSON.stringify(rec), JSON.stringify(event.payload), preflightStore]) {
    assert.doesNotMatch(text, /127\.0\.0\.1|::1|ip:|x-forwarded|networkRef/i);
  }
  assert.equal(fs.existsSync(path.join(dataDir, 'v5', 'network-activity.json')), false, 'no network activity store exists');
});
