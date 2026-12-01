/**
 * Phase 1 integration: the P1 engine reaches the citizen before submission (preflight), the
 * citizen's confirmation is bound to that backend assessment, the submission persists the bound
 * assessment, and the reviewer reads the same assessment. Real HTTP API, isolated data dir.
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
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-p1-binding-'));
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
const jittered = (n: number, lat: number, lon: number): Sample[] =>
  Array.from({ length: n }, (_, i) => ({ sequence: i + 1, lat: lat + i * 0.0000031 + 0.00000017, lon: lon - i * 0.0000027 + 0.00000013, accuracyM: 8 + i * 0.7, t: Date.now() - (n - i) * 1_500, speedMps: null, altitudeM: null, headingDeg: null }));
/** Two fixes ~15 km apart two seconds apart: impossible movement after accuracy radii. */
const teleport = (lat: number, lon: number): Sample[] => [
  { sequence: 1, lat: lat + 0.13, lon: lon + 0.07, accuracyM: 9.4, t: Date.now() - 4_000, speedMps: null, altitudeM: null, headingDeg: null },
  { sequence: 2, lat: lat + 0.0000021, lon: lon - 0.0000013, accuracyM: 8.7, t: Date.now() - 2_000, speedMps: null, altitudeM: null, headingDeg: null }
];

const location = (point: [number, number], samples: Sample[] | null, sessionId: string | null) => ({
  lat: point[0], lon: point[1], accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(),
  ...(samples && sessionId ? { captureSessionId: sessionId, gpsSamples: samples } : {})
});
const preflight = (token: string, body: Record<string, unknown>) => call('/api/v5/location-integrity/preflight', { token, body });
async function submit(token: string, body: Record<string, unknown>, confirmation: Record<string, unknown> = {}) {
  const evidenceId = await photo(token);
  return call('/api/v5/cases', { token, body: { mode: 'SINGLE', evidenceIds: [evidenceId], ...body, locationConfirmation: { confirmed: true, at: new Date().toISOString(), ...confirmation } } });
}

// Same rule as the E2.3 scenarios: the citizen never sees a reason code, score or accusation.
const CITIZEN_FORBIDDEN = /SAMPLE_|GPS_QUALITY|GPS_SAMPLE|ACCURACY_IMPLAUSIBLY|COORDINATE_PRECISION|SPEED_FIELD|HISTORY_|PHOTO_EXIF|JITTER|ROAD_PROXIMITY|FINAL_SAMPLE|locationRisk|riskAssessment|fraudReview|browserDevice|"score"|"reasons"|"basis"|fraud|palsu|curang/i;

test('preflight on jittered device GPS returns a backend NORMAL assessment with an id and version', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.20061, 106.85741];
  const r = await preflight(token, location(point, jittered(4, ...point), sessionId));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = r.body.data.assessment;
  assert.equal(a.status, 'NORMAL');
  assert.equal(a.stage, 'PREFLIGHT');
  assert.match(a.assessmentId, /^LIP1-[0-9a-f-]{36}$/);
  assert.equal(a.assessmentVersion, 1);
  assert.deepEqual(a.topics, []);
  assert.doesNotMatch(JSON.stringify(r.body), CITIZEN_FORBIDDEN);

  // A second check of the same capture session is a new linked version, never a silent overwrite.
  const again = await preflight(token, location(point, jittered(4, ...point), sessionId));
  assert.equal(again.body.data.assessment.assessmentVersion, 2);
  assert.notEqual(again.body.data.assessment.assessmentId, a.assessmentId);
});

test('impossible travel: SUSPICIOUS preflight, confirmation bound, reviewer sees the same assessment', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.23061, 106.82741];
  const body = location(point, teleport(...point), sessionId);
  const pre = await preflight(token, body);
  assert.equal(pre.status, 200, JSON.stringify(pre.body));
  const seen = pre.body.data.assessment;
  assert.equal(seen.status, 'SUSPICIOUS');
  assert.ok(seen.topics.includes('LOCATION_CONSISTENCY'), `topics ${seen.topics}`);
  assert.doesNotMatch(JSON.stringify(pre.body), CITIZEN_FORBIDDEN, 'citizen preflight carries no internals');

  const sent = await submit(token, body, { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.state, 'TRIAGE', 'a SUSPICIOUS location never rejects the report');
  const citizen = sent.body.data.locationIntegrityP1;
  assert.equal(citizen.stage, 'SUBMISSION');
  assert.equal(citizen.status, 'SUSPICIOUS');
  assert.equal(citizen.assessmentVersion, seen.assessmentVersion + 1);
  assert.equal(citizen.confirmedAssessmentId, seen.assessmentId);
  assert.doesNotMatch(JSON.stringify({ ...sent.body.data, routing: undefined, screening: undefined, handledBy: undefined }), CITIZEN_FORBIDDEN);

  const caseId = sent.body.data.caseId as string;
  const stored = store.get(caseId)!.locationIntegrityP1!;
  assert.equal(stored.binding.outcome, 'BOUND');
  assert.equal(stored.binding.preflightAssessmentId, seen.assessmentId);
  assert.equal(stored.binding.locationChangedM, 0);
  assert.equal(stored.binding.statusChangedAtSubmission, false);
  assert.equal(stored.preflight!.assessmentId, seen.assessmentId);
  assert.equal(stored.current.assessmentId, citizen.assessmentId);
  assert.equal(stored.current.previousAssessmentId, seen.assessmentId);
  assert.equal(stored.confirmation.acknowledgedStatus, 'SUSPICIOUS');
  assert.equal(stored.confirmation.acknowledgedAssessmentId, seen.assessmentId);
  assert.ok(stored.current.reasons.some((r) => r.code === 'SAMPLE_MOVEMENT_IMPLAUSIBLE'));
  assert.equal(stored.current.checks.impossibleTravel, 'INDICATOR');
  assert.equal(stored.current.providers.androidNative, 'DISABLED');
  assert.equal(stored.current.providers.playIntegrity, 'NOT_INTEGRATED');
  assert.ok(stored.current.missingSignals.includes('ANDROID_NATIVE_MOCK_FLAG'));
  assert.equal(store.get(caseId)!.hazard, false, 'severity untouched');

  // The confirmation and the assessment are in the signed audit chain, integers only, neutral text.
  const events = store.eventsFor(caseId, store.get(caseId)!.chainId);
  const p1Event = events.find((e) => e.type === 'location.integrity_p1_assessed');
  assert.ok(p1Event, 'P1 event recorded');
  assert.deepEqual(bannedWordsIn(JSON.stringify(p1Event!.payload)), []);
  assert.equal((p1Event!.payload as any).binding.outcome, 'BOUND');

  const detail = await call(`/api/v5/cases/${caseId}/review-detail`, { token: await login('ACC-COORD') });
  assert.equal(detail.status, 200);
  const reviewer = detail.body.data.locationIntegrityP1;
  assert.equal(reviewer.current.assessmentId, citizen.assessmentId, 'reviewer and citizen see the same assessment');
  assert.equal(reviewer.current.detectionStatus, citizen.status, 'reviewer and citizen see the same status');
  assert.equal(reviewer.preflight.assessmentId, seen.assessmentId);
  for (const reason of reviewer.current.reasons) assert.ok(reason.basis.length > 10 && reason.limitation.length > 10, reason.code);

  // The public tracking view stays free of the assessment.
  const tracked = await call(`/api/v5/public/track/${sent.body.data.publicCode}`);
  assert.doesNotMatch(JSON.stringify(tracked.body), /locationIntegrityP1|LIP1-|SAMPLE_MOVEMENT/);
});

test('no samples: SIGNAL_UNAVAILABLE, never NORMAL or SUSPICIOUS; an old client without a preflight still files', async () => {
  const token = await device();
  const point: [number, number] = [-6.24061, 106.81741];
  const pre = await preflight(token, location(point, null, null));
  assert.equal(pre.status, 200);
  assert.equal(pre.body.data.assessment.status, 'SIGNAL_UNAVAILABLE');

  const sent = await submit(token, location(point, null, null));
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.state, 'TRIAGE');
  assert.equal(sent.body.data.locationIntegrityP1.status, 'SIGNAL_UNAVAILABLE');
  const stored = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(stored.binding.outcome, 'NOT_PROVIDED');
  assert.equal(stored.preflight, null);
  assert.equal(stored.current.riskLevel, 'UNKNOWN');
  assert.ok(stored.current.missingSignals.includes('GPS_SAMPLES'));
});

test('a map pin is SIGNAL_UNAVAILABLE, not poor GPS', async () => {
  const token = await device();
  const pre = await preflight(token, { lat: -6.25061, lon: 106.80741, accuracyM: 999, locationSource: 'map_pin', locationCapturedAt: null });
  assert.equal(pre.body.data.assessment.status, 'SIGNAL_UNAVAILABLE');
});

test('a browser cannot claim MOCK_DETECTED or NORMAL: client status fields are ignored', async () => {
  const token = await device();
  const point: [number, number] = [-6.26061, 106.79741];
  const pre = await preflight(token, { ...location(point, null, null), status: 'MOCK_DETECTED', mockFlag: true, locationIntegrityStatus: 'MOCK_DETECTED', detectionStatus: 'NORMAL' });
  assert.equal(pre.body.data.assessment.status, 'SIGNAL_UNAVAILABLE');
  const sent = await submit(token, { ...location(point, null, null), mockFlag: true, locationIntegrityStatus: 'NORMAL_SIGNAL' }, { acknowledgedStatus: 'NORMAL' });
  assert.equal(sent.body.data.locationIntegrityP1.status, 'SIGNAL_UNAVAILABLE');
  assert.notEqual(store.get(sent.body.data.caseId)!.locationIntegrityP1!.current.detectionStatus, 'MOCK_DETECTED');
});

test('location changed after confirmation is recorded with its distance, not hidden', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.27061, 106.78741];
  const pre = await preflight(token, location(point, jittered(4, ...point), sessionId));
  const seen = pre.body.data.assessment;
  const moved: [number, number] = [point[0] + 0.009, point[1]];
  const sent = await submit(token, location(moved, jittered(4, ...moved), sessionId), { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status });
  assert.equal(sent.status, 200);
  const stored = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(stored.binding.outcome, 'BOUND_INPUT_CHANGED');
  assert.ok(stored.binding.locationChangedM! > 900 && stored.binding.locationChangedM! < 1100, `moved ${stored.binding.locationChangedM}`);
});

test('a confirmation cannot be reused for a second report or by another session', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.28061, 106.77741];
  const body = location(point, jittered(4, ...point), sessionId);
  const seen = (await preflight(token, body)).body.data.assessment;
  const ref = { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status };

  const other = await submit(await device(), body, ref);
  assert.equal(other.status, 200, 'never refused');
  assert.equal(store.get(other.body.data.caseId)!.locationIntegrityP1!.binding.outcome, 'ACTOR_MISMATCH');

  const first = await submit(token, body, ref);
  assert.equal(store.get(first.body.data.caseId)!.locationIntegrityP1!.binding.outcome, 'BOUND');
  const second = await submit(token, body, ref);
  assert.equal(second.status, 200, 'never refused');
  assert.equal(store.get(second.body.data.caseId)!.locationIntegrityP1!.binding.outcome, 'ALREADY_USED');

  const wrongVersion = (await preflight(token, body)).body.data.assessment;
  const third = await submit(token, body, { assessmentId: wrongVersion.assessmentId, assessmentVersion: wrongVersion.assessmentVersion + 5 });
  assert.equal(store.get(third.body.data.caseId)!.locationIntegrityP1!.binding.outcome, 'VERSION_MISMATCH');
});

test('reviewer actions on P1 are separate audit events and never change the assessment', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.29061, 106.76741];
  const body = location(point, teleport(...point), sessionId);
  const seen = (await preflight(token, body)).body.data.assessment;
  const sent = await submit(token, body, { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status });
  const caseId = sent.body.data.caseId as string;
  const before = JSON.stringify(store.get(caseId)!.locationIntegrityP1);
  const { assessmentId, assessmentVersion } = sent.body.data.locationIntegrityP1;
  const coord = await login('ACC-COORD');
  const act = (payload: Record<string, unknown>) => call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token: coord, body: { assessmentId, assessmentVersion, ...payload } });

  assert.equal((await act({ action: 'MARK_REVIEWED' })).status, 200);
  assert.equal((await act({ action: 'FLAG_POSSIBLE_FALSE_POSITIVE' })).status, 400, 'a false-positive flag needs a reason');
  assert.equal((await act({ action: 'FLAG_POSSIBLE_FALSE_POSITIVE', note: 'Pelapor naik kereta; dua titik dari stasiun berbeda.' })).status, 200);
  assert.equal((await act({ action: 'REQUEST_CLARIFICATION', note: 'Mohon foto papan nama jalan di sekitar lokasi.' })).status, 200);
  assert.equal((await act({ action: 'ESCALATE', note: 'Perlu pemeriksaan supervisor.' })).status, 200);
  assert.equal((await call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token: coord, body: { assessmentId, assessmentVersion: assessmentVersion + 1, action: 'MARK_REVIEWED' } })).status, 409, 'stale version refused');
  assert.equal((await call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token, body: { assessmentId, assessmentVersion, action: 'MARK_REVIEWED' } })).status, 403, 'citizen cannot act as reviewer');

  assert.equal(JSON.stringify(store.get(caseId)!.locationIntegrityP1), before, 'original assessment preserved');
  const actions = store.eventsFor(caseId, store.get(caseId)!.chainId).filter((e) => e.type === 'location_integrity.reviewer_action').map((e) => e.payload as any);
  assert.deepEqual(actions.map((a) => a.action), ['MARK_REVIEWED', 'FLAG_POSSIBLE_FALSE_POSITIVE', 'REQUEST_CLARIFICATION', 'ESCALATE']);
  assert.ok(actions.every((a) => a.assessmentKind === 'P1_SUBMISSION' && a.originalAssessmentPreserved === true && a.riskChanged === false));
  const detail = await call(`/api/v5/cases/${caseId}/review-detail`, { token: coord });
  assert.equal(detail.body.data.integrityWorkflow.filter((w: any) => w.kind === 'REVIEWER_ACTION').length, 4);
});

test('preflight store failure never blocks a report: binding is recorded as unavailable', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.30061, 106.75741];
  const body = location(point, jittered(4, ...point), sessionId);
  const seen = (await preflight(token, body)).body.data.assessment;
  const file = path.join(dataDir, 'v5', 'location-preflight.json');
  fs.rmSync(file, { force: true });
  fs.mkdirSync(file); // reading a directory fails: the store is unavailable
  try {
    const failed = await preflight(token, body);
    assert.equal(failed.status, 500, 'preflight reports its own failure; the client shows "check unavailable"');
    const sent = await submit(token, body, { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.data.state, 'TRIAGE');
    assert.equal(store.get(sent.body.data.caseId)!.locationIntegrityP1!.binding.outcome, 'BINDING_STORE_UNAVAILABLE');
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
  }
});

test('payload tampering: invalid input is refused or ignored and recorded, never trusted', async () => {
  const token = await device();
  for (const bad of [{ lat: 91, lon: 0 }, { lat: 'x', lon: 106 }, { lat: -6.2, lon: 106.8, accuracyM: -1 }, { lat: -6.2, lon: 106.8, accuracyM: 8, locationSource: 'satellite' }]) {
    const r = await preflight(token, { accuracyM: 8, locationSource: 'device_gps', ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal((await call('/api/v5/location-integrity/preflight', { body: location([-6.2, 106.8], null, null) })).status, 401, 'no session, no check');
  // Out-of-order sample sequence: the sample set is ignored and the gap recorded, not used.
  const sessionId = randomUUID();
  const point: [number, number] = [-6.31061, 106.74741];
  const reordered = jittered(4, ...point).reverse();
  const pre = await preflight(token, location(point, reordered, sessionId));
  assert.equal(pre.body.data.assessment.status, 'SIGNAL_UNAVAILABLE');
  // A forged confirmation reference is not echoed into the audit log.
  const sent = await submit(token, location(point, null, null), { assessmentId: '<script>alert(1)</script>', assessmentVersion: 1.5, acknowledgedStatus: 'TOTALLY_SAFE' });
  assert.equal(sent.status, 200);
  const stored = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(stored.binding.outcome, 'NOT_PROVIDED');
  assert.equal(stored.confirmation.acknowledgedAssessmentId, null);
  assert.equal(stored.confirmation.acknowledgedAssessmentVersion, null);
  assert.equal(stored.confirmation.acknowledgedStatus, null);
});

test('a capture session without a sample trail still binds (reproduced: SESSION_MISMATCH before the fix)', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.32061, 106.73741];
  const body = { ...location(point, null, null), captureSessionId: sessionId };
  const seen = (await preflight(token, body)).body.data.assessment;
  assert.equal(seen.status, 'SIGNAL_UNAVAILABLE');
  const sent = await submit(token, body, { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status });
  const stored = store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  assert.equal(stored.binding.outcome, 'BOUND');
  assert.equal(stored.current.evidence.gpsSamples.status, 'UNAVAILABLE', 'no samples is unavailable, not invalid input');
});

test('privacy: the P1 audit event holds no coordinates, sample trail or provider reference', async () => {
  const token = await device();
  const sessionId = randomUUID();
  const point: [number, number] = [-6.33061, 106.72741];
  const body = location(point, jittered(4, ...point), sessionId);
  const seen = (await preflight(token, body)).body.data.assessment;
  const sent = await submit(token, body, { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status });
  const c = store.get(sent.body.data.caseId)!;
  const event = store.eventsFor(c.id, c.chainId).find((e) => e.type === 'location.integrity_p1_assessed')!;
  const payload = JSON.stringify(event.payload);
  // Identifier fields only: the word "visitor" legitimately appears in provider reason texts.
  assert.doesNotMatch(payload, /-6\.3306|106\.727|"lat"|"lon"|latE6|eventReference|visitor_?id|visitorRef|linked_?id/i);
  assert.equal(event.actor.role, 'SYSTEM');
});

test('a citizen confirmation never lowers risk: same evidence with and without a confirmed check scores the same', async () => {
  const point: [number, number] = [-6.34061, 106.71741];
  const run = async (withConfirmation: boolean) => {
    const token = await device();
    const sessionId = randomUUID();
    const body = location(point, teleport(...point), sessionId);
    const seen = (await preflight(token, body)).body.data.assessment;
    const sent = await submit(token, body, withConfirmation ? { assessmentId: seen.assessmentId, assessmentVersion: seen.assessmentVersion, acknowledgedStatus: seen.status } : {});
    return store.get(sent.body.data.caseId)!.locationIntegrityP1!;
  };
  const confirmed = await run(true);
  const unconfirmed = await run(false);
  assert.equal(confirmed.binding.outcome, 'BOUND');
  assert.equal(confirmed.current.detectionStatus, 'SUSPICIOUS');
  assert.equal(confirmed.current.detectionStatus, unconfirmed.current.detectionStatus);
  assert.equal(confirmed.current.indicatorPoints, unconfirmed.current.indicatorPoints);
  assert.equal(confirmed.fusion!.score, unconfirmed.fusion!.score, 'confirming the warning does not reduce the score');
});
