export interface CitizenRiskInput {
  latitude: number;
  longitude: number;
  accuracyM: number;
  locationTimestamp?: unknown;
  receivedAt?: number;
  hasRealDamageDetection: boolean;
  bestDetectionConfidence: number | null;
  duplicateCaseCount: number;
  duplicateEvidence: boolean;
  /** Server-normalized only. Never copy this value directly from the citizen request body. */
  locationIntegrityStatus?: 'NORMAL_SIGNAL' | 'MOCK_DETECTED' | 'SUSPICIOUS' | 'SIGNAL_UNAVAILABLE';
}

export interface CitizenRiskAssessment {
  score: number;
  level: 'LOW' | 'MEDIUM' | 'HIGH';
  signals: string[];
  action: 'NORMAL_PROCESSING' | 'REQUEST_EVIDENCE' | 'MANUAL_REVIEW';
  policyId: string;
  policyVersion: string;
  policyStatus: 'PROVISIONAL';
  scoreBreakdown: { category: string; points: number; requestedPoints: number; reasonCodes: string[] }[];
}

/** Provisional operational policy. These weights are not statistically calibrated. */
export const CITIZEN_RISK_POLICY = Object.freeze({
  id: 'citizen-risk-policy',
  version: 'citizen-risk-policy/1-provisional',
  status: 'PROVISIONAL' as const,
  maxScore: 100,
  manualReviewAt: 45,
  requestEvidenceAt: 20,
  gpsQualitySignal: 15,
  mockLocationReported: 45,
  duplicateEvidence: 35,
  nearbyOpenCase: 25,
  cvNoDamage: 20,
  cvLowConfidence: 15
});

/** Signals are only those verified or observable server-side; no claim of authentic GPS. */
export function assessCitizenRisk(input: CitizenRiskInput): CitizenRiskAssessment {
  const signals: string[] = [];
  const requestedBreakdown: { category: string; points: number; reasonCodes: string[] }[] = [];
  const addContribution = (category: string, points: number, reasonCodes: string[]) => {
    const safePoints = Number.isFinite(points) ? Math.max(0, points) : 0;
    if (safePoints > 0) requestedBreakdown.push({ category, points: safePoints, reasonCodes: [...new Set(reasonCodes)] });
  };
  let locationQualityPoints = 0;
  if (input.accuracyM > 50) { locationQualityPoints = Math.max(locationQualityPoints, CITIZEN_RISK_POLICY.gpsQualitySignal); signals.push('GPS_ACCURACY_LOW'); }
  const ts = typeof input.locationTimestamp === 'number' ? input.locationTimestamp : Date.parse(String(input.locationTimestamp ?? ''));
  // Browser/PWA may not expose a trustworthy capture time. Absence is unavailable, not fraud.
  if (!Number.isFinite(ts) || !Number.isFinite(input.receivedAt)) signals.push('LOCATION_TIME_UNAVAILABLE');
  else {
    const age = input.receivedAt! - ts;
    if (age < -60_000 || age > 5 * 60_000) { locationQualityPoints = Math.max(locationQualityPoints, CITIZEN_RISK_POLICY.gpsQualitySignal); signals.push('LOCATION_TIME_SUSPICIOUS'); }
  }
  if (input.duplicateEvidence) { signals.push('DUPLICATE_EVIDENCE'); addContribution('DUPLICATE_EVIDENCE', CITIZEN_RISK_POLICY.duplicateEvidence, ['DUPLICATE_EVIDENCE']); }
  if (input.duplicateCaseCount > 0) { signals.push('NEARBY_OPEN_CASE'); addContribution('NEARBY_OPEN_CASE', CITIZEN_RISK_POLICY.nearbyOpenCase, ['NEARBY_OPEN_CASE']); }
  if (!input.hasRealDamageDetection) { signals.push('DAMAGE_NOT_CONFIRMED_BY_CV'); addContribution('CV_NO_DAMAGE_DETECTION', CITIZEN_RISK_POLICY.cvNoDamage, ['DAMAGE_NOT_CONFIRMED_BY_CV']); }
  else if (input.bestDetectionConfidence !== null && input.bestDetectionConfidence < 0.35) { signals.push('CV_CONFIDENCE_LOW'); addContribution('CV_LOW_CONFIDENCE', CITIZEN_RISK_POLICY.cvLowConfidence, ['CV_CONFIDENCE_LOW']); }
  // Only a server-normalized platform mock report increases risk. This is still evidence for
  // human review, not proof of physical-location fraud and never an automatic rejection.
  if (input.locationIntegrityStatus === 'MOCK_DETECTED') {
    // Do not stack poor/stale location quality points on top of this higher-severity location signal.
    signals.push('LOCATION_MOCK_REPORTED');
    addContribution('MOCK_LOCATION_REPORTED', Math.max(locationQualityPoints, CITIZEN_RISK_POLICY.mockLocationReported), ['LOCATION_MOCK_REPORTED']);
  } else {
    if (locationQualityPoints > 0) addContribution('LOCATION_QUALITY', locationQualityPoints, signals.filter((signal) => signal === 'GPS_ACCURACY_LOW' || signal === 'LOCATION_TIME_SUSPICIOUS'));
    if (input.locationIntegrityStatus === 'SUSPICIOUS') signals.push('LOCATION_INTEGRITY_SUSPICIOUS');
    else if (input.locationIntegrityStatus === 'SIGNAL_UNAVAILABLE') signals.push('LOCATION_INTEGRITY_UNAVAILABLE');
  }
  // NORMAL_SIGNAL adds no risk signal. Missing/unavailable signals are neutral and add no points.
  let remaining = CITIZEN_RISK_POLICY.maxScore;
  const scoreBreakdown = requestedBreakdown.map((item) => {
    const points = Math.min(item.points, remaining);
    remaining -= points;
    return { category: item.category, points, requestedPoints: item.points, reasonCodes: item.reasonCodes };
  });
  const score = Math.max(0, scoreBreakdown.reduce((sum, item) => sum + item.points, 0));
  const uniqueSignals = [...new Set(signals)];
  const level = score >= CITIZEN_RISK_POLICY.manualReviewAt ? 'HIGH' : score >= CITIZEN_RISK_POLICY.requestEvidenceAt ? 'MEDIUM' : 'LOW';
  return { score, level, signals: uniqueSignals, action: level === 'HIGH' ? 'MANUAL_REVIEW' : level === 'MEDIUM' ? 'REQUEST_EVIDENCE' : 'NORMAL_PROCESSING', policyId: CITIZEN_RISK_POLICY.id, policyVersion: CITIZEN_RISK_POLICY.version, policyStatus: CITIZEN_RISK_POLICY.status, scoreBreakdown };
}

export function validateCoordinates(latitude: number, longitude: number): boolean {
  return Number.isFinite(latitude) && Number.isFinite(longitude) && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180;
}
