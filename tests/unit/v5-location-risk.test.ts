import test from 'node:test';
import assert from 'node:assert/strict';
import { assessLocationRisk, validateLocationSamples, type LocationSample } from '../../server/v5/locationRisk';
import { RoadRegistry } from '../../server/v5/routing';
import { assessCitizenRisk } from '../../server/v5/riskAssessment';
import { applyCommand, isV5Failure } from '../../src/domain/v5/stateMachine';
import { ACTORS, NOW as WORKFLOW_NOW, caseAt, ev } from '../helpers/v5Fixtures';

const NOW = Date.parse('2026-11-25T03:00:00.000Z');
const sample = (sequence: number, t: number, lat = -6.2, lon = 106.8, accuracyM = 12): LocationSample => ({
  lat, lon, accuracyM, capturedAt: new Date(t).toISOString(), speedMps: null,
  altitudeM: null, headingDeg: null, sequence
});

test('normal multi-sample GPS is a neutral shadow assessment and accepts unavailable sensors', () => {
  const samples = [sample(1, NOW - 10_000), sample(2, NOW - 5_000, -6.20005, 106.80004)];
  assert.equal(validateLocationSamples(samples, NOW), true);
  const result = assessLocationRisk({ samples, receivedAt: new Date(NOW).toISOString() });
  assert.equal(result.mode, 'SHADOW');
  assert.equal(result.score, 0);
  assert.deepEqual(result.reasons, []);
  assert.match(result.limitation, /never rejects/i);
});

test('poor GPS accuracy is a low-confidence quality reason, not a fraud verdict', () => {
  const result = assessLocationRisk({ samples: [sample(1, NOW - 1_000, -6.2, 106.8, 180)], receivedAt: new Date(NOW).toISOString() });
  assert.equal(result.mode, 'SHADOW');
  assert.ok(result.score > 0 && result.score < 5);
  assert.equal(result.reasons[0].code, 'GPS_QUALITY_LIMITED');
  assert.ok(result.reasons[0].confidence < 0.5);
});

test('network/capture gap is inconclusive and not called impossible movement', () => {
  const samples = [sample(1, NOW - 20 * 60_000), sample(2, NOW - 60_000, -6.4, 107.0)];
  const result = assessLocationRisk({ samples, receivedAt: new Date(NOW).toISOString() });
  assert.equal(result.reasons.some((r) => r.code === 'SAMPLE_MOVEMENT_IMPLAUSIBLE'), false);
  assert.equal(result.mode, 'SHADOW');
});

test('implausible adjacent travel is explainable and uncertainty adjusted', () => {
  const samples = [sample(1, NOW - 2_000), sample(2, NOW, -6.1, 106.9)];
  const result = assessLocationRisk({ samples, receivedAt: new Date(NOW).toISOString() });
  const signal = result.reasons.find((r) => r.code === 'SAMPLE_MOVEMENT_IMPLAUSIBLE');
  assert.ok(signal);
  assert.ok(signal.confidence > 0 && signal.confidence < 1);
  assert.match(signal.limitation, /untrusted/i);
  assert.equal(result.mode, 'SHADOW');
});

test('history, road proximity, and EXIF mismatch expose bounded reasoned signals', () => {
  const result = assessLocationRisk({
    samples: [sample(1, NOW - 1_000, -6.4, 107.0)], receivedAt: new Date(NOW).toISOString(),
    history: [{ lat: -6.2, lon: 106.8, accuracyM: 5, receivedAt: new Date(NOW - 60_000).toISOString() }],
    roadDistanceM: 700, exifDistanceM: 3_000
  });
  assert.ok(result.reasons.some((r) => r.code === 'HISTORY_TRAVEL_IMPLAUSIBLE'));
  assert.ok(result.reasons.some((r) => r.code === 'ROAD_PROXIMITY_LOW'));
  assert.ok(result.reasons.some((r) => r.code === 'PHOTO_EXIF_LOCATION_MISMATCH'));
  assert.ok(result.score <= 35);
  assert.ok(result.reasons.every((r) => r.basis.length > 0 && r.limitation.length > 0));
});

test('final sample and submitted point mismatch is recorded as a limited confidence signal', () => {
  const result = assessLocationRisk({ samples: [sample(1, NOW - 1_000)], receivedAt: new Date(NOW).toISOString(), reportedPoint: [-6.4, 107.0] });
  const reason = result.reasons.find((r) => r.code === 'FINAL_SAMPLE_LOCATION_MISMATCH');
  assert.ok(reason);
  assert.equal(reason.confidence, 0.35);
  assert.match(reason.limitation, /client-controlled/i);
});

test('road registry returns server-side nearest-road distance and explicit unavailable result', () => {
  const roads = new RoadRegistry();
  assert.equal(roads.nearestRoadDistanceM(-6.1754, 106.8272) !== null, true);
  const unavailable = roads.nearestRoadDistanceM(0, 0);
  assert.equal(unavailable, null);
  const assessment = assessLocationRisk({ samples: [sample(1, NOW)], receivedAt: new Date(NOW).toISOString(), roadDistanceM: unavailable });
  const reason = assessment.reasons.find((item) => item.code === 'ROAD_DATA_UNAVAILABLE');
  assert.equal(reason?.points, 0);
});

test('high shadow location risk does not alter citizen decision or reject a valid report', () => {
  const high = assessLocationRisk({ samples: [sample(1, NOW - 2_000), sample(2, NOW, -6.1, 106.9)], receivedAt: new Date(NOW).toISOString(), roadDistanceM: 1_500, exifDistanceM: 5_000 });
  assert.ok(high.score > 0);
  const existingDecision = assessCitizenRisk({ latitude: -6.2, longitude: 106.8, accuracyM: 12, locationTimestamp: NOW, receivedAt: NOW, hasRealDamageDetection: true, bestDetectionConfidence: 0.9, duplicateCaseCount: 0, duplicateEvidence: false });
  assert.equal(existingDecision.action, 'NORMAL_PROCESSING');
  assert.equal(high.mode, 'SHADOW');
});

test('missing EXIF is neutral, and unavailable road data has zero fraud points', () => {
  const result = assessLocationRisk({ samples: [sample(1, NOW - 1_000)], receivedAt: new Date(NOW).toISOString(), roadDistanceM: null, exifDistanceM: null });
  assert.equal(result.reasons.some((r) => r.code === 'PHOTO_EXIF_LOCATION_MISMATCH'), false);
  assert.equal(result.reasons.find((r) => r.code === 'ROAD_DATA_UNAVAILABLE')?.points, 0);
  assert.equal(result.score, 0);
});

test('hazard workflow is independent of the shadow fraud assessment', () => {
  const ordinary = { ...caseAt('ACCEPTED'), screening: { status: 'REAL' as const, modelId: 'cv-model-v1', label: 'POTHOLE', score: 0.91 } };
  const annotated = { ...ordinary, locationRiskAssessment: { mode: 'SHADOW' as const, score: 35, assessedAt: new Date(NOW).toISOString(), reasons: [], limitation: 'test only' } };
  const command = { action: 'MARK_HAZARD' as const, evidence: [ev('HAZARD_SIGN')] };
  const run = (c: typeof ordinary) => applyCommand(c, command, { actor: ACTORS.coordinator, now: WORKFLOW_NOW, expectedVersion: c.version });
  const first = run(ordinary), second = run(annotated);
  assert.equal(isV5Failure(first), false);
  assert.equal(isV5Failure(second), false);
  if (isV5Failure(first) || isV5Failure(second)) return;
  assert.equal(first.next.hazard, true);
  assert.equal(second.next.hazard, true);
  assert.equal(second.next.state, first.next.state);
  assert.equal(second.next.damageClass, first.next.damageClass);
  assert.deepEqual(second.next.screening, first.next.screening, 'shadow assessment leaves the CV result unchanged');
});

test('sample validation rejects malformed ranges, reordered times, and duplicate sequence', () => {
  assert.equal(validateLocationSamples([sample(1, NOW - 2_000), sample(2, NOW - 1_000)], NOW), true);
  assert.equal(validateLocationSamples([sample(1, NOW - 1_000), sample(2, NOW - 1_000)], NOW), true, 'cached browser fixes can share a timestamp');
  assert.equal(validateLocationSamples([{ ...sample(1, NOW - 1_000), lat: 91 }], NOW), false);
  assert.equal(validateLocationSamples([sample(1, NOW - 1_000), sample(2, NOW - 2_000)], NOW), false);
  assert.equal(validateLocationSamples([sample(1, NOW - 1_000), sample(1, NOW)], NOW), false);
  assert.equal(validateLocationSamples([{ ...sample(1, NOW), headingDeg: 360 }], NOW), false);
});
