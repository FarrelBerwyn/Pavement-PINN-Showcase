/** Component coverage for every location-integrity UI state (server-rendered markup). */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { LocationIntegrityStatusNotice, LocationPreflightPanel } from '../../src/features/location-integrity/LocationIntegrityStatusNotice';
import { P1AssessmentReview } from '../../src/features/location-integrity/P1AssessmentReview';
import { confirmationFor, parsePreflightAssessment, type PreflightSnapshot } from '../../src/features/location-integrity/preflightModel';
import type { P1CitizenView, V5LocationIntegrityP1Record } from '../../src/domain/v5/locationIntegrityP1';
import { assessLocationRisk } from '../../server/v5/locationRisk';
import { buildP1Assessment, citizenP1View } from '../../server/v5/locationIntegrityP1';
import { fuseLocationEvidence } from '../../server/v5/locationRiskFusion';
import { unavailableGnss } from '../../server/v5/gnssIntelligence';
import { bannedWordsIn } from '../../src/domain/v5/wording';

const NOW = Date.now();
const view = (status: P1CitizenView['status'], topics: P1CitizenView['topics'] = []): P1CitizenView => ({ assessmentId: `LIP1-${randomUUID()}`, assessmentVersion: 1, stage: 'PREFLIGHT', status, assessedAt: new Date(NOW).toISOString(), topics, confirmationRequired: true });
const snapshot: PreflightSnapshot = { lat: -6.2, lon: 106.8, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date(NOW).toISOString(), captureSessionId: randomUUID(), gpsSamples: [] };
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

test('citizen notice: each backend status has its own wording, never an accusation or a guarantee', () => {
  const normal = html(createElement(LocationIntegrityStatusNotice, { assessment: view('NORMAL'), testId: 't' }));
  assert.match(normal, /data-status="NORMAL"/);
  assert.match(normal, /tidak menjamin lokasi 100% autentik/);
  const suspicious = html(createElement(LocationIntegrityStatusNotice, { assessment: view('SUSPICIOUS', ['LOCATION_CONSISTENCY', 'PIN_POSITION']), testId: 't' }));
  assert.match(suspicious, /role="alert"/);
  assert.match(suspicious, /Lokasi perlu Anda periksa kembali/);
  assert.match(suspicious, /Pergerakan atau pola titik GPS tidak konsisten/);
  const mock = html(createElement(LocationIntegrityStatusNotice, { assessment: view('MOCK_DETECTED'), testId: 't' }));
  assert.match(mock, /bukan bukti mutlak/);
  const unavailable = html(createElement(LocationIntegrityStatusNotice, { assessment: view('SIGNAL_UNAVAILABLE'), testId: 't' }));
  assert.match(unavailable, /tidak berarti perangkat aman dan tidak berarti lokasi dimanipulasi/);
  for (const markup of [normal, suspicious, mock, unavailable]) {
    assert.deepEqual(bannedWordsIn(markup.replace(/<[^>]+>/g, ' ')), [], 'neutral wording');
    assert.doesNotMatch(markup, /score|skor|SAMPLE_|ditolak|curang|palsu/i);
  }
});

test('preflight panel: idle renders nothing; checking is busy; result shows the backend id; unavailable offers retry', () => {
  assert.equal(html(createElement(LocationPreflightPanel, { state: { kind: 'IDLE' } })), '');
  const checking = html(createElement(LocationPreflightPanel, { state: { kind: 'CHECKING', requestId: 1, snapshot } }));
  assert.match(checking, /aria-busy="true"/);
  assert.match(checking, /Akurasi GPS ±8 m/);
  const v = view('SUSPICIOUS', ['LOCATION_QUALITY']);
  const result = html(createElement(LocationPreflightPanel, { state: { kind: 'RESULT', requestId: 1, snapshot, assessment: v } }));
  assert.match(result, new RegExp(`data-assessment-id="${v.assessmentId}"`));
  const failed = html(createElement(LocationPreflightPanel, { state: { kind: 'UNAVAILABLE', requestId: 1, snapshot, message: 'server tidak menjawab' }, onRetry: () => undefined }));
  assert.match(failed, /tetap dapat mengirim laporan/);
  assert.match(failed, /location-preflight-retry/);
  assert.doesNotMatch(failed, /data-status=/, 'a failed check never shows a status');
});

test('preflight client: a malformed or invented server answer is refused; the confirmation names the seen assessment', () => {
  assert.throws(() => parsePreflightAssessment({ ...view('NORMAL'), status: 'SAFE' }));
  assert.throws(() => parsePreflightAssessment({ ...view('NORMAL'), assessmentId: 'made-up' }));
  assert.throws(() => parsePreflightAssessment({ ...view('NORMAL'), topics: ['SAMPLE_MOVEMENT_IMPLAUSIBLE'] }));
  const v = parsePreflightAssessment(view('SUSPICIOUS'));
  const at = new Date(NOW).toISOString();
  assert.deepEqual(confirmationFor({ kind: 'RESULT', requestId: 1, snapshot, assessment: v }, at), { confirmed: true, at, assessmentId: v.assessmentId, assessmentVersion: 1, acknowledgedStatus: 'SUSPICIOUS' });
  assert.deepEqual(confirmationFor({ kind: 'UNAVAILABLE', requestId: 1, snapshot, message: 'x' }, at), { confirmed: true, at }, 'no assessment, no binding claim');
});

function record(withFusion: boolean): V5LocationIntegrityP1Record {
  const samples = [{ lat: -6.07, lon: 106.87, t: NOW - 4000 }, { lat: -6.2, lon: 106.8, t: NOW - 2000 }].map((x, i) => ({ lat: x.lat, lon: x.lon, accuracyM: 8.5, capturedAt: new Date(x.t).toISOString(), speedMps: null, altitudeM: null, headingDeg: null, sequence: i + 1 }));
  const at = new Date(NOW).toISOString();
  const risk = assessLocationRisk({ samples, receivedAt: at, reportedPoint: [-6.2, 106.8], roadDistanceM: 20, exifDistanceM: null });
  const current = buildP1Assessment({ stage: 'SUBMISSION', assessmentId: `LIP1-${randomUUID()}`, assessmentVersion: 2, previousAssessmentId: null, assessedAt: at, captureSessionId: randomUUID(), locationSource: 'device_gps', accuracyM: 8, capturedAt: at, gpsSamplesStatus: 'AVAILABLE', sampleCount: 2, historyCount: 0, roadDistanceM: 20, exif: 'NOT_PRESENT', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: null, nativeEnabled: false });
  const gnss = unavailableGnss('UNSUPPORTED', 'PWA');
  return {
    platform: 'PWA', current, preflight: null, native: null, playIntegrity: null, gnss,
    ...(withFusion ? { fusion: fuseLocationEvidence({ platform: 'PWA', p1: current, fingerprint: null, native: null, playIntegrity: null, gnss, assessedAt: at }) } : {}),
    binding: { outcome: 'NOT_PROVIDED', preflightAssessmentId: null, preflightStatus: null, locationChangedM: null, statusChangedAtSubmission: null },
    confirmation: { confirmed: true, at, acknowledgedAssessmentId: null, acknowledgedAssessmentVersion: null, acknowledgedStatus: null }
  };
}
const review = (rec: V5LocationIntegrityP1Record | null) => html(createElement(P1AssessmentReview, { record: rec, workflow: [], busy: false, message: '', onAction: () => undefined }));

test('reviewer: empty state says unavailable is not a clean result', () => {
  const empty = review(null);
  assert.match(empty, /data-state="unavailable"/);
  assert.match(empty, /bukan hasil bersih/);
});

test('reviewer: P1 fields, fusion, native layers and actions all render from the stored record', () => {
  const rec = record(true);
  const markup = review(rec);
  for (const id of ['p1-status', 'p1-risk-level', 'p1-confidence', 'p1-confirmation', 'p1-checks', 'p1-reasons', 'p1-providers', 'p1-missing-signals', 'p1-history', 'p1-reviewer-actions', 'fusion-review', 'fusion-risk-level', 'fusion-score', 'fusion-confidence', 'fusion-coverage', 'fusion-evidence', 'fusion-native', 'fusion-play-integrity', 'fusion-gnss']) {
    assert.match(markup, new RegExp(`data-testid="${id}"`), id);
  }
  assert.match(markup, new RegExp(`data-assessment-id="${rec.current.assessmentId}"`));
  assert.match(markup, /SAMPLE_MOVEMENT_IMPLAUSIBLE/);
  assert.match(markup, /UNSUPPORTED \(PWA\)/);
  assert.match(markup, /Tidak ada pemeriksaan sebelum kirim/);
  for (const action of ['MARK_REVIEWED', 'REQUEST_CLARIFICATION', 'REQUEST_MORE_EVIDENCE', 'FLAG_POSSIBLE_FALSE_POSITIVE', 'ESCALATE', 'ADD_NOTE']) assert.match(markup, new RegExp(`value="${action}"`));
  assert.match(citizenP1ViewText(rec), /SUSPICIOUS/);
});

test('reviewer: a record from before P5 shows fusion as unavailable instead of inventing one', () => {
  const markup = review(record(false));
  assert.match(markup, /data-testid="fusion-review" data-state="unavailable"/);
});

function citizenP1ViewText(rec: V5LocationIntegrityP1Record) { return JSON.stringify(citizenP1View(rec.current)); }
