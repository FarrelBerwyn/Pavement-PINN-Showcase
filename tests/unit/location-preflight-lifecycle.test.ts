/**
 * Pre-submit assessment lifecycle at the store level (deterministic clock): an assessment is bound
 * only to the report of the same actor, capture session and version, only once, and only while fresh.
 * A mismatch is recorded as a binding outcome (shadow-only: the report itself is never refused) and
 * the stale or foreign assessment is never carried into the new report.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileLocationPreflightStore, PREFLIGHT_TTL_MS, type PreflightInput } from '../../server/v5/locationPreflight';
import { assessLocationRisk } from '../../server/v5/locationRisk';
import { buildP1Assessment } from '../../server/v5/locationIntegrityP1';

const T0 = Date.parse('2026-12-01T03:00:00.000Z');

function setup(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-preflight-life-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const store = new FileLocationPreflightStore(path.join(dir, 'p.json'), () => clock);
  return { store, advance: (ms: number) => { clock += ms; } };
}
function input(session: string): PreflightInput {
  const samples = [0, 1, 2].map((i) => ({ lat: -6.2 + i * 0.0000031, lon: 106.8, accuracyM: 8 + i * 0.5, capturedAt: new Date(T0 - (3 - i) * 1500).toISOString(), speedMps: null, altitudeM: null, headingDeg: null, sequence: i + 1 }));
  return { captureSessionId: session, lat: -6.2, lon: 106.8, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date(T0 - 1000).toISOString(), samples };
}
function assessment(session: string, version = 1) {
  const i = input(session);
  const risk = assessLocationRisk({ samples: i.samples, receivedAt: new Date(T0).toISOString(), reportedPoint: [i.lat, i.lon], roadDistanceM: 20 });
  return buildP1Assessment({ stage: 'PREFLIGHT', assessmentId: `LIP1-${randomUUID()}`, assessmentVersion: version, previousAssessmentId: null, assessedAt: new Date(T0).toISOString(), captureSessionId: session, locationSource: 'device_gps', accuracyM: 8, capturedAt: i.locationCapturedAt, gpsSamplesStatus: 'AVAILABLE', sampleCount: 3, historyCount: 0, roadDistanceM: 20, exif: 'NOT_CHECKED_BEFORE_UPLOAD', risk, fingerprintStatus: 'NOT_CHECKED_AT_PREFLIGHT', nativeStatus: null, nativeEnabled: false });
}
const ref = (a: { assessmentId: string; assessmentVersion: number }) => ({ assessmentId: a.assessmentId, assessmentVersion: a.assessmentVersion });

test('fresh: the same actor, session and evidence bind once (BOUND)', async (t) => {
  const { store } = setup(t);
  const session = randomUUID();
  const a = assessment(session);
  await store.save('dev:a', input(session), a);
  const b = await store.bind('dev:a', ref(a), input(session));
  assert.equal(b.outcome, 'BOUND');
  assert.equal(b.preflight!.assessmentId, a.assessmentId);
});

test('stale: past the TTL the assessment is gone (NOT_FOUND_OR_EXPIRED) and nothing is carried over', async (t) => {
  const { store, advance } = setup(t);
  const session = randomUUID();
  const a = assessment(session);
  await store.save('dev:a', input(session), a);
  advance(PREFLIGHT_TTL_MS + 1);
  const b = await store.bind('dev:a', ref(a), input(session));
  assert.equal(b.outcome, 'NOT_FOUND_OR_EXPIRED');
  assert.equal(b.preflight, null, 'no stale assessment reaches the report');
  assert.equal(await store.latestFor('dev:a', session), null, 'the expired check is not reused as the base for a new version');
});

test('another capture session cannot use the assessment (SESSION_MISMATCH), and it stays usable for its own session', async (t) => {
  const { store } = setup(t);
  const session = randomUUID();
  const a = assessment(session);
  await store.save('dev:a', input(session), a);
  const other = await store.bind('dev:a', ref(a), input(randomUUID()));
  assert.equal(other.outcome, 'SESSION_MISMATCH');
  assert.equal(other.preflight, null);
  assert.equal((await store.bind('dev:a', ref(a), input(session))).outcome, 'BOUND', 'a foreign attempt does not consume it');
});

test('replay: a bound confirmation cannot be bound again, even within the TTL (ALREADY_USED)', async (t) => {
  const { store, advance } = setup(t);
  const session = randomUUID();
  const a = assessment(session);
  await store.save('dev:a', input(session), a);
  assert.equal((await store.bind('dev:a', ref(a), input(session))).outcome, 'BOUND');
  advance(60_000);
  const again = await store.bind('dev:a', ref(a), input(session));
  assert.equal(again.outcome, 'ALREADY_USED');
  assert.equal(again.preflight, null);
});

test('another actor and a wrong version are refused as bindings and do not consume the check', async (t) => {
  const { store } = setup(t);
  const session = randomUUID();
  const a = assessment(session);
  await store.save('dev:a', input(session), a);
  assert.equal((await store.bind('dev:b', ref(a), input(session))).outcome, 'ACTOR_MISMATCH');
  assert.equal((await store.bind('dev:a', { assessmentId: a.assessmentId, assessmentVersion: 9 }, input(session))).outcome, 'VERSION_MISMATCH');
  assert.equal((await store.bind('dev:a', ref(a), input(session))).outcome, 'BOUND');
});

test('a newer check of the same session supersedes the older one for confirmation', async (t) => {
  const { store } = setup(t);
  const session = randomUUID();
  const v1 = assessment(session, 1);
  const v2 = assessment(session, 2);
  await store.save('dev:a', input(session), v1);
  await store.save('dev:a', input(session), v2);
  assert.equal((await store.latestFor('dev:a', session))!.assessmentId, v2.assessmentId);
});
