import test from 'node:test';
import assert from 'node:assert/strict';
import { assessCitizenRisk, validateCoordinates } from '../../server/v5/riskAssessment';

test('coordinate validation rejects invalid ranges and non-finite values', () => {
  assert.equal(validateCoordinates(-6.2, 106.8), true);
  assert.equal(validateCoordinates(91, 106.8), false);
  assert.equal(validateCoordinates(-6.2, 181), false);
  assert.equal(validateCoordinates(Number.NaN, 0), false);
});

test('risk assessment keeps missing GPS time as a review signal, not a hard rejection', () => {
  const result = assessCitizenRisk({ latitude: -6.2, longitude: 106.8, accuracyM: 8, locationTimestamp: undefined, receivedAt: 1000, hasRealDamageDetection: true, bestDetectionConfidence: 0.8, duplicateCaseCount: 0, duplicateEvidence: false });
  assert.equal(result.level, 'LOW');
  assert.equal(result.action, 'NORMAL_PROCESSING');
  assert.deepEqual(result.signals, ['LOCATION_TIME_UNAVAILABLE']);
});

test('poor location accuracy is an explainable signal and does not automatically reject a report', () => {
  const result = assessCitizenRisk({ latitude: -6.2, longitude: 106.8, accuracyM: 120, locationTimestamp: 1000, receivedAt: 1000, hasRealDamageDetection: true, bestDetectionConfidence: 0.8, duplicateCaseCount: 0, duplicateEvidence: false });
  assert.ok(result.signals.includes('GPS_ACCURACY_LOW'));
  assert.equal(result.action, 'NORMAL_PROCESSING', 'a single weak location signal does not block an urgent or otherwise valid report');
});

test('stale location time raises a review signal without proving spoofing', () => {
  const result = assessCitizenRisk({ latitude: -6.2, longitude: 106.8, accuracyM: 8, locationTimestamp: 1_000, receivedAt: 10 * 60_000, hasRealDamageDetection: true, bestDetectionConfidence: 0.8, duplicateCaseCount: 0, duplicateEvidence: false });
  assert.ok(result.signals.includes('LOCATION_TIME_SUSPICIOUS'));
  assert.equal(result.action, 'NORMAL_PROCESSING', 'a stale client timestamp alone cannot reject or hold a report');
});

test('nearby duplicate and weak evidence produce human review without deleting report', () => {
  const result = assessCitizenRisk({ latitude: -6.2, longitude: 106.8, accuracyM: 8, locationTimestamp: 1000, receivedAt: 1000, hasRealDamageDetection: false, bestDetectionConfidence: null, duplicateCaseCount: 1, duplicateEvidence: false });
  assert.equal(result.level, 'HIGH');
  assert.equal(result.action, 'MANUAL_REVIEW');
  assert.ok(result.signals.includes('NEARBY_OPEN_CASE'));
  assert.ok(result.signals.includes('DAMAGE_NOT_CONFIRMED_BY_CV'));
});

test('risk assessment is deterministic without an evaluation timestamp and preserves unique reasons', () => {
  const input = { latitude: -6.2, longitude: 106.8, accuracyM: 90, locationTimestamp: '2026-11-21T03:00:00.000Z', hasRealDamageDetection: false, bestDetectionConfidence: null, duplicateCaseCount: 2, duplicateEvidence: true };
  const first = assessCitizenRisk(input);
  const second = assessCitizenRisk(input);
  assert.deepEqual(first, second);
  assert.ok(first.signals.includes('LOCATION_TIME_UNAVAILABLE'), 'no server evaluation time means freshness cannot be asserted');
  assert.equal(new Set(first.signals).size, first.signals.length);
  assert.ok(first.score >= 0 && first.score <= 100);
  assert.equal(first.score, first.scoreBreakdown.reduce((sum, item) => sum + item.points, 0));
  assert.ok(first.scoreBreakdown.every((item) => item.points <= item.requestedPoints));
});

test('provisional policy is explicit and risk route matches its score band', () => {
  const low = assessCitizenRisk({ latitude: 0, longitude: 0, accuracyM: 1, receivedAt: 1_000, locationTimestamp: 1_000, hasRealDamageDetection: true, bestDetectionConfidence: 0.9, duplicateCaseCount: 0, duplicateEvidence: false });
  const high = assessCitizenRisk({ latitude: 0, longitude: 0, accuracyM: 1, receivedAt: 1_000, locationTimestamp: 1_000, hasRealDamageDetection: true, bestDetectionConfidence: 0.9, duplicateCaseCount: 0, duplicateEvidence: false, locationIntegrityStatus: 'MOCK_DETECTED' });
  assert.equal(low.policyId, 'citizen-risk-policy');
  assert.equal(low.policyVersion, 'citizen-risk-policy/1-provisional');
  assert.equal(low.policyStatus, 'PROVISIONAL');
  assert.equal(low.action, 'NORMAL_PROCESSING');
  assert.equal(high.level, 'HIGH');
  assert.equal(high.action, 'MANUAL_REVIEW');
  assert.ok(high.scoreBreakdown.some((item) => item.category === 'MOCK_LOCATION_REPORTED' && item.points === 45));
});
