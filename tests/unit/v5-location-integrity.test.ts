import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePwaLocationIntegrity, ANDROID_LOCATION_INTEGRITY_ENABLED } from '../../server/v5/locationIntegrity';
import { assessCitizenRisk, CITIZEN_RISK_POLICY } from '../../server/v5/riskAssessment';
import { publicCaseView } from '../../server/v5/routes';
import { blankCase } from '../../src/domain/v5/model';

const base = {
  latitude: -6.2,
  longitude: 106.8,
  accuracyM: 8,
  locationTimestamp: '2026-11-21T03:00:00.000Z',
  receivedAt: Date.parse('2026-11-21T03:00:30.000Z'),
  hasRealDamageDetection: true,
  bestDetectionConfidence: 0.8,
  duplicateCaseCount: 0,
  duplicateEvidence: false
};

test('PWA fallback never claims normal or authentic GPS without a native mock flag', () => {
  const preliminary = assessCitizenRisk(base);
  const signal = normalizePwaLocationIntegrity({
    source: 'device_gps', capturedAt: base.locationTimestamp,
    receivedAt: new Date(base.receivedAt).toISOString(), accuracyM: base.accuracyM,
    confirmation: { confirmed: true, at: new Date(base.receivedAt).toISOString() },
    riskSignals: preliminary.signals
  });
  assert.equal(signal.status, 'SIGNAL_UNAVAILABLE');
  assert.equal(signal.adapterSource, 'PWA_BROWSER');
  assert.equal(signal.signalMethod, 'BROWSER_GEOLOCATION_WITHOUT_MOCK_PROVIDER_FLAG');
  assert.equal(signal.signalTrustLevel, 'UNVERIFIED_CLIENT_CLAIM');
  assert.ok(signal.limitations?.some((limitation) => limitation.includes('tidak membuktikan')));
  assert.equal(signal.mockDetected, null);
  assert.equal(signal.locationAgeMs, 30_000);
  assert.ok(signal.reasonCodes?.includes('NATIVE_MOCK_SIGNAL_UNAVAILABLE'));
  assert.equal(signal.warningLevel, 'NORMAL', 'legacy field describes quality warning only, not integrity status');
});

test('poor accuracy becomes suspicious and stays distinct from mock detection', () => {
  const preliminary = assessCitizenRisk({ ...base, accuracyM: 68 });
  const signal = normalizePwaLocationIntegrity({
    source: 'device_gps', capturedAt: base.locationTimestamp,
    receivedAt: new Date(base.receivedAt).toISOString(), accuracyM: 68,
    confirmation: { confirmed: true, at: new Date(base.receivedAt).toISOString() },
    riskSignals: preliminary.signals
  });
  assert.equal(signal.status, 'SUSPICIOUS');
  assert.equal(signal.mockDetected, null);
  assert.ok(signal.reasonCodes?.includes('GPS_ACCURACY_LOW'));
});

test('stale and missing client time stay distinguishable and neither proves spoofing', () => {
  const staleTimestamp = new Date(base.receivedAt - 6 * 60_000).toISOString();
  const staleRisk = assessCitizenRisk({ ...base, locationTimestamp: staleTimestamp });
  const stale = normalizePwaLocationIntegrity({
    source: 'device_gps', capturedAt: staleTimestamp,
    receivedAt: new Date(base.receivedAt).toISOString(), accuracyM: base.accuracyM,
    confirmation: { confirmed: true, at: new Date(base.receivedAt).toISOString() },
    riskSignals: staleRisk.signals
  });
  assert.equal(stale.status, 'SUSPICIOUS');
  assert.ok(stale.reasonCodes?.includes('LOCATION_TIME_SUSPICIOUS'));
  assert.equal(stale.mockDetected, null);

  const missingRisk = assessCitizenRisk({ ...base, locationTimestamp: undefined });
  const missing = normalizePwaLocationIntegrity({
    source: 'device_gps', capturedAt: null,
    receivedAt: new Date(base.receivedAt).toISOString(), accuracyM: base.accuracyM,
    confirmation: { confirmed: true, at: new Date(base.receivedAt).toISOString() },
    riskSignals: missingRisk.signals
  });
  assert.equal(missing.status, 'SIGNAL_UNAVAILABLE');
  assert.ok(missing.reasonCodes?.includes('LOCATION_TIME_UNAVAILABLE'));
});

test('signal unavailable is a neutral risk reason, not a risk score increase', () => {
  const ordinary = assessCitizenRisk(base);
  const unavailable = assessCitizenRisk({ ...base, locationIntegrityStatus: 'SIGNAL_UNAVAILABLE' });
  assert.equal(unavailable.score, ordinary.score);
  assert.equal(unavailable.level, ordinary.level);
  assert.equal(unavailable.action, ordinary.action);
  assert.ok(unavailable.signals.includes('LOCATION_INTEGRITY_UNAVAILABLE'));
});

test('normal signal adds no detector risk point or signal', () => {
  const ordinary = assessCitizenRisk(base);
  const normal = assessCitizenRisk({ ...base, locationIntegrityStatus: 'NORMAL_SIGNAL' });
  assert.equal(normal.score, ordinary.score);
  assert.equal(normal.level, ordinary.level);
  assert.equal(normal.action, ordinary.action);
  assert.equal(normal.signals.some((signal) => signal.startsWith('LOCATION_INTEGRITY') || signal === 'LOCATION_MOCK_REPORTED'), false);
});

test('mock-reported status routes to human review without automatic rejection', () => {
  const result = assessCitizenRisk({ ...base, locationIntegrityStatus: 'MOCK_DETECTED' });
  assert.equal(result.level, 'HIGH');
  assert.equal(result.action, 'MANUAL_REVIEW');
  assert.equal(result.score, CITIZEN_RISK_POLICY.mockLocationReported);
  assert.equal(result.policyVersion, 'citizen-risk-policy/1-provisional');
  assert.equal(result.policyId, 'citizen-risk-policy');
  assert.equal(result.policyStatus, 'PROVISIONAL');
  assert.ok(result.signals.includes('LOCATION_MOCK_REPORTED'));
  assert.notEqual(result.action, 'REJECT');
});

test('mock report does not double count GPS quality and score is capped', () => {
  const mockWithPoorAndStale = assessCitizenRisk({
    ...base,
    accuracyM: 90,
    locationTimestamp: new Date(base.receivedAt - 10 * 60_000).toISOString(),
    locationIntegrityStatus: 'MOCK_DETECTED'
  });
  assert.equal(mockWithPoorAndStale.score, CITIZEN_RISK_POLICY.mockLocationReported);
  assert.ok(mockWithPoorAndStale.signals.includes('GPS_ACCURACY_LOW'));
  assert.ok(mockWithPoorAndStale.signals.includes('LOCATION_TIME_SUSPICIOUS'));

  const capped = assessCitizenRisk({ ...base, duplicateEvidence: true, duplicateCaseCount: 1, hasRealDamageDetection: false, locationIntegrityStatus: 'MOCK_DETECTED' });
  assert.equal(capped.score, CITIZEN_RISK_POLICY.maxScore);
  assert.equal(capped.score, capped.scoreBreakdown.reduce((sum, item) => sum + item.points, 0));
  assert.ok(capped.scoreBreakdown.some((item) => item.requestedPoints > item.points), 'the cap is explicit in the breakdown without dropping reasons');
  assert.equal(new Set(capped.signals).size, capped.signals.length);
});

test('suspicious status is explainable without double-counting existing GPS quality points', () => {
  const ordinary = assessCitizenRisk({ ...base, accuracyM: 68 });
  const suspicious = assessCitizenRisk({ ...base, accuracyM: 68, locationIntegrityStatus: 'SUSPICIOUS' });
  assert.equal(suspicious.score, ordinary.score);
  assert.ok(suspicious.signals.includes('LOCATION_INTEGRITY_SUSPICIOUS'));
});

test('native detector integration gate remains disabled pending Android runtime validation', () => {
  assert.equal(ANDROID_LOCATION_INTEGRITY_ENABLED, false);
});

test('public citizen projection does not expose integrity detail or internal risk history', () => {
  const createdAt = new Date(base.receivedAt).toISOString();
  const c = blankCase({
    id: 'CASE-INTEGRITY-TEST', publicCode: 'PINN-TEST', createdAt,
    createdBy: { kind: 'DEVICE', ref: 'device-ref', personId: null },
    mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 8 },
    captureTrust: 'LIVE_NONCE'
  });
  c.locationIntegrity = normalizePwaLocationIntegrity({
    source: 'device_gps', capturedAt: createdAt, receivedAt: createdAt,
    accuracyM: 8, confirmation: { confirmed: true, at: createdAt }, riskSignals: []
  });
  c.fraudReview = { level: 'LOW', score: 0, signals: ['LOCATION_INTEGRITY_UNAVAILABLE'], action: 'NORMAL_PROCESSING', status: 'NORMAL', explanation: [], history: [] };
  c.riskAssessments = [{ at: createdAt, score: 0, level: 'LOW', signals: [], explanation: [], evidenceIds: [], version: 1, reason: 'test', locationIntegrity: c.locationIntegrity }];
  c.locationRiskAssessment = { mode: 'SHADOW', score: 0, assessedAt: createdAt, reasons: [], limitation: 'shadow only' };
  c.browserDeviceIntelligence = { provider: 'FINGERPRINT', status: 'VERIFIED', verified: true, eventReference: 'pseudo-ref', observedAt: createdAt, signals: {}, limitation: 'shadow only' };
  const publicView = publicCaseView(c, createdAt);
  assert.equal('locationIntegrity' in publicView, false);
  assert.equal('fraudReview' in publicView, false);
  assert.equal('riskAssessments' in publicView, false);
  assert.equal('locationRiskAssessment' in publicView, false);
  assert.equal('browserDeviceIntelligence' in publicView, false);
});
