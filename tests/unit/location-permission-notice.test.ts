/** The denied-permission notice: persistent steps and a retry, never a risk or accusation wording. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { LOCATION_PERMISSION_COPY, LocationPermissionNotice } from '../../src/features/location-integrity/LocationPermissionNotice';
import { bannedWordsIn } from '../../src/domain/v5/wording';
import { assessLocationRisk } from '../../server/v5/locationRisk';
import { buildP1Assessment } from '../../server/v5/locationIntegrityP1';
import { GPS_REQUIREMENT_COPY, checkGpsRequirement } from '../../src/domain/v5/gpsRequirement';

test('denied notice shows the title, the steps to allow location and a retry button', () => {
  const html = renderToStaticMarkup(createElement(LocationPermissionNotice, { onRetry: () => undefined }));
  assert.match(html, /role="alert"/);
  assert.match(html, /data-testid="location-permission-denied"/);
  assert.ok(html.includes(LOCATION_PERMISSION_COPY.title));
  for (const step of LOCATION_PERMISSION_COPY.steps) assert.ok(html.includes(step), step);
  assert.match(html, /data-testid="location-permission-retry"/);
  assert.doesNotMatch(html, /disabled=""/);
});

test('retry button is disabled while a GPS request is running', () => {
  const html = renderToStaticMarkup(createElement(LocationPermissionNotice, { onRetry: () => undefined, retrying: true }));
  assert.match(html, /disabled=""/);
});

test('copy is neutral: no banned words, no fake-GPS or suspicion wording, and the report still goes through', () => {
  const all = [LOCATION_PERMISSION_COPY.title, LOCATION_PERMISSION_COPY.body, ...LOCATION_PERMISSION_COPY.steps, LOCATION_PERMISSION_COPY.deviceHint].join(' ');
  assert.deepEqual(bannedWordsIn(all), []);
  assert.doesNotMatch(all.toLowerCase(), /fake|palsu|manipulasi|mencurigakan|tiruan|mock/);
  // The form refuses a report without a device GPS fix: the copy must say so, never promise a map-pin path.
  assert.match(LOCATION_PERMISSION_COPY.body, /memerlukan GPS perangkat/);
  assert.doesNotMatch(LOCATION_PERMISSION_COPY.body, /pin peta/);
});

test('report form routes a denied permission to the persistent notice, not the self-clearing message', () => {
  const source = fs.readFileSync('src/features/community-reports/ReportRoadIssueCard.tsx', 'utf8');
  assert.match(source, /err\.code === err\.PERMISSION_DENIED\) \{\s*\/\/[^\n]*\n\s*setGpsPermissionDenied\(true\);\s*return;/);
  assert.doesNotMatch(source, /Izin lokasi ditolak/);
  // Same state on both steps (form and review), so moving between them cannot change it.
  const notices = source.match(/\{gpsPermissionDenied && <LocationPermissionNotice onRetry=\{retryGpsAfterPermission\} retrying=\{isGpsLoading\} \/>\}/g) ?? [];
  assert.equal(notices.length, 2, 'the notice renders on the INPUT step and on the review step');
  // No GPS message clears itself on a timer while there is still no fix.
  assert.doesNotMatch(source, /setTimeout\(\(\) => setGpsError\(null\)/);
  // Repeated taps cannot start a second request.
  assert.match(source, /if \(isGpsLoading \|\| gpsRequestInFlightRef\.current\) return;/);
});

test('Policy A in the form: Kirim needs this session\'s device fix; the guard checks the snapshot that is sent', () => {
  const source = fs.readFileSync('src/features/community-reports/ReportRoadIssueCard.tsx', 'utf8');
  // 5. One state drives both steps; the submit button is gated on a device fix of this session.
  assert.match(source, /const hasDeviceFix = reportLocation\.source === 'device_gps' && !!reportLocation\.capturedAt && !gpsPermissionDenied;/);
  assert.match(source, /disabled=\{isSubmitting \|\| !hasDeviceFix \|\|/);
  // 6/7. The final guard runs the shared rule on the frozen snapshot (source, accuracy, time, freshness).
  assert.match(source, /gpsBlocked\(\{ locationSource: snapshot\.locationSource, lat, lon: lng, accuracyM: snapshot\.accuracyM, capturedAt: snapshot\.locationCapturedAt \}\)/);
  // No cached fix from storage, and a fix from an earlier form session is downgraded to a map point.
  assert.doesNotMatch(source, /lastDeviceFix/);
  assert.match(source, /prev\.source === 'device_gps' \? \{ latitude: prev\.latitude, longitude: prev\.longitude, source: 'map_pin'/);
  // 2. Granted permission alone does not clear the notice; the GPS answer does.
  const onChange = source.slice(source.indexOf('const onChange = () => {'), source.indexOf('navigator.permissions.query({ name: \'geolocation\' })'));
  assert.doesNotMatch(onChange, /setGpsPermissionDenied\(false\)/);
  // The server's refusal is shown by rule, never as a generic error.
  assert.match(source, /e\.code === 'LOCATION_GPS_REQUIRED'/);
});

test('rule: a stale earlier fix, a map pin and a typed address never satisfy Policy A', () => {
  const now = Date.parse('2026-12-01T03:00:00.000Z');
  const base = { lat: -6.2006, lon: 106.8574, accuracyM: 8 };
  assert.equal(checkGpsRequirement({ ...base, locationSource: 'device_gps', capturedAt: new Date(now - 10 * 60_000).toISOString() }, now).rule, 'GPS_FIX_STALE');
  assert.equal(checkGpsRequirement({ ...base, locationSource: 'map_pin', capturedAt: new Date(now).toISOString() }, now).rule, 'GPS_SOURCE_REQUIRED');
  assert.equal(checkGpsRequirement({ ...base, locationSource: 'manual', capturedAt: new Date(now).toISOString() }, now).rule, 'GPS_SOURCE_REQUIRED');
  assert.equal(checkGpsRequirement({ ...base, locationSource: 'device_gps', capturedAt: new Date(now - 5_000).toISOString() }, now).ok, true);
  for (const text of Object.values(GPS_REQUIREMENT_COPY)) {
    assert.deepEqual(bannedWordsIn(text), [], text);
    assert.doesNotMatch(text.toLowerCase(), /fake|palsu|manipulasi|mencurigakan|tiruan|mock/, text);
  }
});

test('provider unavailable (device GPS point, no sample trail) adds no anomaly point and is not MOCK_DETECTED', () => {
  const at = '2026-12-01T03:00:00.000Z';
  const risk = assessLocationRisk({ samples: [], receivedAt: at, reportedPoint: [-6.2006, 106.8574], roadDistanceM: 20, exifDistanceM: null });
  const p1 = buildP1Assessment({
    stage: 'SUBMISSION', assessmentId: 'LIP1-00000000-0000-4000-8000-000000000002', assessmentVersion: 1, previousAssessmentId: null, assessedAt: at,
    captureSessionId: '11111111-1111-4111-8111-111111111112', locationSource: 'device_gps', accuracyM: 8, capturedAt: at,
    gpsSamplesStatus: 'UNAVAILABLE', sampleCount: 0, historyCount: 0, roadDistanceM: 20,
    exif: 'NOT_PRESENT', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: null, nativeEnabled: false
  });
  assert.equal(p1.anomalyPoints, 0);
  assert.equal(p1.detectionStatus, 'SIGNAL_UNAVAILABLE');
  // Mock detection stays a separate, server-verified native path: only MOCK_INDICATED with native intake on.
  const mock = buildP1Assessment({
    stage: 'SUBMISSION', assessmentId: 'LIP1-00000000-0000-4000-8000-000000000003', assessmentVersion: 1, previousAssessmentId: null, assessedAt: at,
    captureSessionId: '11111111-1111-4111-8111-111111111113', locationSource: 'device_gps', accuracyM: 8, capturedAt: at,
    gpsSamplesStatus: 'UNAVAILABLE', sampleCount: 0, historyCount: 0, roadDistanceM: 20,
    exif: 'NOT_PRESENT', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: 'MOCK_INDICATED', nativeEnabled: true
  });
  assert.equal(mock.detectionStatus, 'MOCK_DETECTED');
});

// QA item 6: a denied permission reaches the server as a report without device GPS. It must read as
// "not enough signal", never as a risk indicator or MOCK_DETECTED.
test('no device GPS (permission denied) is SIGNAL_UNAVAILABLE with zero risk points, never MOCK_DETECTED', () => {
  const at = '2026-12-01T03:00:00.000Z';
  const risk = assessLocationRisk({ samples: [], receivedAt: at, reportedPoint: [-6.2006, 106.8574], roadDistanceM: 20, exifDistanceM: null });
  assert.equal(risk.score, 0);
  assert.deepEqual(risk.reasons.filter((r) => r.points > 0), []);
  for (const locationSource of ['map_pin', 'manual'] as const) {
    const p1 = buildP1Assessment({
      stage: 'SUBMISSION', assessmentId: 'LIP1-00000000-0000-4000-8000-000000000001', assessmentVersion: 1, previousAssessmentId: null, assessedAt: at,
      captureSessionId: '11111111-1111-4111-8111-111111111111', locationSource, accuracyM: 999, capturedAt: null,
      gpsSamplesStatus: 'UNAVAILABLE', sampleCount: 0, historyCount: 0, roadDistanceM: 20,
      exif: 'NOT_PRESENT', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: null, nativeEnabled: false
    });
    assert.equal(p1.detectionStatus, 'SIGNAL_UNAVAILABLE', locationSource);
    assert.notEqual(p1.detectionStatus, 'MOCK_DETECTED');
    assert.equal(p1.anomalyPoints, 0, locationSource);
    assert.equal(p1.riskLevel, 'UNKNOWN', locationSource);
  }
});
