/** Status mapping contract of the normalized P1 assessment (docs/LOCATION_INTEGRITY_P1.md). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assessLocationRisk, type LocationSample } from '../../server/v5/locationRisk';
import { P1_STATUS_POLICY, buildP1Assessment, citizenP1View, type BuildP1Input } from '../../server/v5/locationIntegrityP1';

const NOW = Date.parse('2026-11-30T03:00:00.000Z');
const at = new Date(NOW).toISOString();
const sample = (sequence: number, t: number, lat = -6.2, lon = 106.8, accuracyM = 8.3): LocationSample => ({ lat: lat + sequence * 0.0000031 + 0.00000017, lon: lon - sequence * 0.0000027, accuracyM: accuracyM + sequence * 0.4, capturedAt: new Date(t).toISOString(), speedMps: null, altitudeM: null, headingDeg: null, sequence });
const fourSamples = [1, 2, 3, 4].map((i) => sample(i, NOW - (5 - i) * 1500));

function build(overrides: Partial<BuildP1Input> & { samples?: LocationSample[]; roadDistanceM?: number | null; exifDistanceM?: number | null } = {}) {
  const samples = overrides.samples ?? fourSamples;
  const roadDistanceM = overrides.roadDistanceM === undefined ? 20 : overrides.roadDistanceM;
  const risk = assessLocationRisk({ samples, receivedAt: at, reportedPoint: samples.length ? [samples.at(-1)!.lat, samples.at(-1)!.lon] : [-6.2, 106.8], roadDistanceM, exifDistanceM: overrides.exifDistanceM ?? null });
  return buildP1Assessment({
    stage: 'PREFLIGHT', assessmentId: 'LIP1-00000000-0000-4000-8000-000000000000', assessmentVersion: 1, previousAssessmentId: null, assessedAt: at,
    captureSessionId: '11111111-1111-4111-8111-111111111111', locationSource: 'device_gps', accuracyM: 9, capturedAt: new Date(NOW - 1000).toISOString(),
    gpsSamplesStatus: samples.length ? 'AVAILABLE' : 'UNAVAILABLE', sampleCount: samples.length, historyCount: 0, roadDistanceM,
    exif: 'NOT_CHECKED_BEFORE_UPLOAD', risk, fingerprintStatus: 'NOT_CONFIGURED', nativeStatus: null, nativeEnabled: false, ...overrides
  });
}

const integersOnly = (value: unknown): boolean => typeof value === 'number' ? Number.isInteger(value)
  : Array.isArray(value) ? value.every(integersOnly) : value && typeof value === 'object' ? Object.values(value).every(integersOnly) : true;

test('clean device GPS with no indicator is NORMAL with LOW risk and no confidence claim', () => {
  const a = build();
  assert.equal(a.detectionStatus, 'NORMAL');
  assert.equal(a.riskLevel, 'LOW');
  assert.equal(a.confidenceBps, null);
  assert.equal(a.checks.impossibleTravel, 'NO_INDICATOR');
  assert.equal(a.checks.exifComparison, 'NOT_RUN');
  assert.ok(a.limitations.some((l) => /not that the device is free of manipulation/.test(l)));
  assert.ok(integersOnly(a), 'audit chain takes integers only');
});

test('a weak indicator below the warning threshold stays reviewer-only (NORMAL for the citizen)', () => {
  const a = build({ roadDistanceM: 171 }); // ROAD_PROXIMITY_LOW contributes 1 point
  assert.ok(a.reasons.some((r) => r.code === 'ROAD_PROXIMITY_LOW'));
  assert.ok(a.indicatorPoints < P1_STATUS_POLICY.warnAt);
  assert.equal(a.detectionStatus, 'NORMAL');
  assert.equal(a.weakIndicatorCount, 1);
  assert.deepEqual(citizenP1View(a).topics, []);
});

test('impossible travel is SUSPICIOUS on an anomaly basis with an explainable reason', () => {
  const samples = [sample(1, NOW - 4000, -6.07, 106.87), sample(2, NOW - 2000)];
  const a = build({ samples });
  assert.equal(a.detectionStatus, 'SUSPICIOUS');
  assert.equal(a.suspicionBasis, 'ANOMALY');
  assert.equal(a.checks.impossibleTravel, 'INDICATOR');
  assert.ok(a.confidenceBps! > 0 && a.confidenceBps! < 10_000);
  assert.deepEqual(citizenP1View(a).topics, ['LOCATION_CONSISTENCY']);
});

test('poor accuracy is LOW_QUALITY, never SUSPICIOUS and never a risk', () => {
  const a = build({ accuracyM: 180 });
  assert.equal(a.detectionStatus, 'LOW_QUALITY');
  assert.equal(a.suspicionBasis, 'QUALITY');
  assert.equal(a.riskLevel, 'LOW');
  assert.equal(a.anomalyPoints, 0);
  assert.deepEqual(citizenP1View(a).topics, ['LOCATION_QUALITY']);
});

test('a device clock offset or coarse (>100 m) samples are LOW_QUALITY, not SUSPICIOUS', () => {
  const late = build({ capturedAt: new Date(NOW - 6 * 60_000).toISOString() });
  assert.equal(late.detectionStatus, 'LOW_QUALITY');
  const coarse = build({ samples: [1, 2, 3, 4].map((i) => sample(i, NOW - (5 - i) * 1500, -6.2, 106.8, 1200)), accuracyM: 1200 });
  assert.equal(coarse.detectionStatus, 'LOW_QUALITY');
  assert.equal(coarse.riskLevel, 'LOW');
});

test('an anomaly together with poor quality is still SUSPICIOUS on an anomaly basis', () => {
  const samples = [sample(1, NOW - 4000, -6.07, 106.87), sample(2, NOW - 2000)];
  const a = build({ samples, accuracyM: 180 });
  assert.equal(a.detectionStatus, 'SUSPICIOUS');
  assert.equal(a.suspicionBasis, 'ANOMALY');
  assert.ok(citizenP1View(a).topics.includes('LOCATION_CONSISTENCY'));
});

test('missing samples, a map pin or missing capture time are SIGNAL_UNAVAILABLE with UNKNOWN risk', () => {
  for (const a of [build({ samples: [] }), build({ locationSource: 'map_pin', accuracyM: 999 }), build({ capturedAt: null })]) {
    assert.equal(a.detectionStatus, 'SIGNAL_UNAVAILABLE');
    assert.equal(a.riskLevel, 'UNKNOWN');
    assert.ok(a.missingSignals.length > 0);
  }
});

test('MOCK_DETECTED only from a verified native result while native intake is enabled', () => {
  assert.notEqual(build({ nativeStatus: 'MOCK_INDICATED', nativeEnabled: false }).detectionStatus, 'MOCK_DETECTED', 'disabled intake never yields MOCK_DETECTED');
  assert.notEqual(build({ nativeStatus: 'NATIVE_SIGNAL_UNVERIFIED', nativeEnabled: true }).detectionStatus, 'MOCK_DETECTED');
  const verified = build({ nativeStatus: 'MOCK_INDICATED', nativeEnabled: true });
  assert.equal(verified.detectionStatus, 'MOCK_DETECTED');
  assert.equal(verified.providers.androidNative, 'MOCK_INDICATED');
});

test('the citizen view carries no code, score, basis or threshold', () => {
  const view = JSON.stringify(citizenP1View(build({ samples: [sample(1, NOW - 4000, -6.07, 106.87), sample(2, NOW - 2000)], roadDistanceM: 700 })));
  assert.doesNotMatch(view, /SAMPLE_|ROAD_PROXIMITY|score|basis|points|bps|warnAt/i);
});
