/**
 * Normalized P1 location-integrity assessment: the one shape the citizen UI, the submission record
 * and the reviewer dashboard all read. It wraps the existing engines without changing them:
 *   - `assessLocationRisk` (locationRisk.ts) for sample consistency, travel, road, EXIF, patterns;
 *   - `assessCitizenRisk` location signals (riskAssessment.ts) for accuracy / time quality, so the
 *     thresholds stay identical to the ones already used by `normalizePwaLocationIntegrity`.
 *
 * Status mapping (documented contract, see docs/LOCATION_INTEGRITY_P1.md):
 *   MOCK_DETECTED       only from a server-verified native claim (`MOCK_INDICATED`). The PWA never
 *                       produces it; native intake is disabled until the Android build is validated.
 *   SUSPICIOUS          anomaly points ≥ warnAt, or a verified cross-layer indicator. Signal quality
 *                       alone never yields SUSPICIOUS.
 *   LOW_QUALITY         only quality limits fired (accuracy, clock offset, stale or coarse fixes):
 *                       a hint to retake the location, never a risk and never an accusation.
 *   SIGNAL_UNAVAILABLE  not enough evidence to run the checks (no GPS samples, no device GPS source,
 *                       or no capture time). Missing data is never NORMAL and never SUSPICIOUS.
 *   NORMAL              checks ran on device GPS samples and raised no indicator. Not a guarantee.
 *
 * Shadow-only: nothing here rejects a report, changes severity, or changes case state. All numbers
 * are integers (bps / metres / points) because the assessment is written to the audit chain.
 */
import type { LocationRiskAssessment } from './locationRisk';
import { assessCitizenRisk } from './riskAssessment';
import type { P1Assessment, P1CheckResult, P1CitizenTopic, P1CitizenView, P1DetectionStatus, P1ExifStatus, P1Reason, P1ReasonCategory, P1Stage } from '../../src/domain/v5/locationIntegrityP1';

export type { P1Assessment, P1CitizenView, P1DetectionStatus, P1Reason, P1Stage } from '../../src/domain/v5/locationIntegrityP1';


export const P1_SCHEMA_VERSION = 'location-integrity-p1/1';
export const P1_ENGINE_VERSION = 'location-risk-p1/1';
/** Provisional, uncalibrated. Thresholds only bucket the shadow score; they never decide anything. */
export const P1_STATUS_POLICY = Object.freeze({
  id: 'location-p1-status-policy',
  version: 'location-p1-status-policy/1-provisional',
  status: 'PROVISIONAL_UNCALIBRATED' as const,
  /** Indicator points at which the citizen is warned. Below it, weak indicators stay reviewer-only. */
  warnAt: 3,
  mediumAt: 8,
  highAt: 20
});

const REASON_CATEGORY: Record<string, P1ReasonCategory> = {
  SAMPLE_MOVEMENT_IMPLAUSIBLE: 'ANOMALY',
  HISTORY_TRAVEL_IMPLAUSIBLE: 'ANOMALY',
  FINAL_SAMPLE_LOCATION_MISMATCH: 'ANOMALY',
  ROAD_PROXIMITY_LOW: 'ANOMALY',
  PHOTO_EXIF_LOCATION_MISMATCH: 'ANOMALY',
  HISTORY_COORDINATE_REUSE: 'ANOMALY',
  SAMPLE_JITTER_ABSENT: 'ANOMALY',
  ACCURACY_IMPLAUSIBLY_PRECISE: 'ANOMALY',
  COORDINATE_PRECISION_LOW: 'ANOMALY',
  SPEED_FIELD_INCONSISTENT: 'ANOMALY',
  GPS_QUALITY_LIMITED: 'QUALITY',
  GPS_SAMPLE_STALE: 'QUALITY',
  GPS_ACCURACY_LOW: 'QUALITY',
  LOCATION_TIME_SUSPICIOUS: 'QUALITY',
  GPS_SAMPLES_UNAVAILABLE: 'UNAVAILABLE',
  ROAD_DATA_UNAVAILABLE: 'UNAVAILABLE',
  LOCATION_TIME_UNAVAILABLE: 'UNAVAILABLE'
};

/** Coarse topics the citizen may see. Reason codes, scores and thresholds stay with reviewers. */
const CITIZEN_TOPIC: Record<string, P1CitizenTopic> = {
  SAMPLE_MOVEMENT_IMPLAUSIBLE: 'LOCATION_CONSISTENCY',
  HISTORY_TRAVEL_IMPLAUSIBLE: 'LOCATION_CONSISTENCY',
  HISTORY_COORDINATE_REUSE: 'LOCATION_CONSISTENCY',
  SAMPLE_JITTER_ABSENT: 'LOCATION_CONSISTENCY',
  ACCURACY_IMPLAUSIBLY_PRECISE: 'LOCATION_CONSISTENCY',
  COORDINATE_PRECISION_LOW: 'LOCATION_CONSISTENCY',
  SPEED_FIELD_INCONSISTENT: 'LOCATION_CONSISTENCY',
  GPS_QUALITY_LIMITED: 'LOCATION_QUALITY',
  GPS_SAMPLE_STALE: 'LOCATION_QUALITY',
  GPS_ACCURACY_LOW: 'LOCATION_QUALITY',
  LOCATION_TIME_SUSPICIOUS: 'LOCATION_QUALITY',
  FINAL_SAMPLE_LOCATION_MISMATCH: 'PIN_POSITION',
  ROAD_PROXIMITY_LOW: 'PIN_POSITION',
  PHOTO_EXIF_LOCATION_MISMATCH: 'PHOTO_METADATA',
  PLAY_INTEGRITY_REPLAYED: 'DEVICE_INTEGRITY',
  PLAY_INTEGRITY_FAILED: 'DEVICE_INTEGRITY',
  GNSS_SPOOFING_INDICATED: 'DEVICE_INTEGRITY',
  PROVIDER_LOCATION_SPOOFING: 'DEVICE_INTEGRITY'
};

const PWA_QUALITY_TEXT: Record<string, { basis: string; limitation: string }> = {
  GPS_ACCURACY_LOW: {
    basis: 'Reported accuracy of the submitted point is worse than 50 m.',
    limitation: 'Accuracy is a client claim; indoor or dense areas often give poor accuracy without any manipulation.'
  },
  LOCATION_TIME_SUSPICIOUS: {
    basis: 'Client capture time is more than five minutes before, or one minute after, server receipt.',
    limitation: 'Device clocks drift and cached fixes are common; time alone says nothing about the reporter.'
  },
  LOCATION_TIME_UNAVAILABLE: {
    basis: 'No usable client capture time was provided for the submitted point.',
    limitation: 'Some browsers do not expose a capture time; absence is not evidence of manipulation.'
  }
};

export interface BuildP1Input {
  stage: P1Stage;
  assessmentId: string;
  assessmentVersion: number;
  previousAssessmentId: string | null;
  assessedAt: string;
  captureSessionId: string | null;
  locationSource: 'device_gps' | 'map_pin' | 'manual';
  accuracyM: number;
  capturedAt: string | null;
  gpsSamplesStatus: 'AVAILABLE' | 'UNAVAILABLE' | 'IGNORED_INVALID';
  sampleCount: number;
  historyCount: number;
  roadDistanceM: number | null;
  /** NOT_CHECKED_BEFORE_UPLOAD at preflight (no photo yet); UNAVAILABLE when no original could be read. */
  exif: P1ExifStatus;
  risk: LocationRiskAssessment;
  fingerprintStatus: string;
  /** Only a server-verified native assessment. The PWA path always passes null. */
  nativeStatus: 'VERIFIED_NATIVE_SIGNAL' | 'MOCK_INDICATED' | 'NATIVE_SIGNAL_UNAVAILABLE' | 'NATIVE_SIGNAL_UNVERIFIED' | null;
  nativeEnabled: boolean;
  /**
   * Verified indicators from other layers (Play Integrity replay/failure, verified-GNSS spoofing
   * pattern, provider location-spoofing signal). They raise the status to SUSPICIOUS so the single
   * status never reads NORMAL while a verified layer disagrees. Built by `crossLayerIndicators`.
   */
  crossLayer?: { code: string; basis: string; limitation: string; confidenceBps: number }[];
}

const bps = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * 10_000);

/** Accuracy and time quality signals, using exactly the citizen-risk thresholds already in force. */
export function pwaLocationQualitySignals(input: { locationSource: BuildP1Input['locationSource']; accuracyM: number; capturedAt: string | null; receivedAtMs: number }): string[] {
  const result = assessCitizenRisk({
    latitude: 0, longitude: 0,
    // A map pin or typed address has no GPS accuracy; scoring it as poor GPS would turn missing data into suspicion.
    accuracyM: input.locationSource === 'device_gps' ? input.accuracyM : 0,
    locationTimestamp: input.capturedAt, receivedAt: input.receivedAtMs,
    hasRealDamageDetection: true, bestDetectionConfidence: null, duplicateCaseCount: 0, duplicateEvidence: false
  });
  return result.signals.filter((signal) => signal === 'GPS_ACCURACY_LOW' || signal === 'LOCATION_TIME_SUSPICIOUS' || signal === 'LOCATION_TIME_UNAVAILABLE');
}

export function buildP1Assessment(input: BuildP1Input): P1Assessment {
  const reasons: P1Reason[] = input.risk.reasons.map((r) => ({
    code: r.code,
    category: REASON_CATEGORY[r.code] ?? 'ANOMALY',
    source: 'LOCATION_RISK_ENGINE' as const,
    points: Math.round(r.points),
    signalBps: bps(r.signal),
    confidenceBps: bps(r.confidence),
    basis: r.basis,
    limitation: r.limitation
  }));
  const quality = pwaLocationQualitySignals({ locationSource: input.locationSource, accuracyM: input.accuracyM, capturedAt: input.capturedAt, receivedAtMs: Date.parse(input.assessedAt) });
  for (const code of quality) {
    if (reasons.some((r) => r.code === code)) continue;
    // Same 0.25 low-confidence weighting as the engine's own quality reason; never more than a prompt to confirm.
    reasons.push({ code, category: REASON_CATEGORY[code], source: 'PWA_QUALITY_CHECK', points: 0, signalBps: code === 'LOCATION_TIME_UNAVAILABLE' ? 0 : 10_000, confidenceBps: code === 'LOCATION_TIME_UNAVAILABLE' ? 0 : 2_500, ...PWA_QUALITY_TEXT[code] });
  }
  for (const x of input.crossLayer ?? []) {
    reasons.push({ code: x.code, category: 'ANOMALY', source: 'CROSS_LAYER', points: 0, signalBps: 10_000, confidenceBps: x.confidenceBps, basis: x.basis, limitation: x.limitation });
  }
  const has = (code: string) => reasons.some((r) => r.code === code);
  const flagged = (r: P1Reason) => r.category !== 'UNAVAILABLE' && (r.points > 0 || r.source === 'PWA_QUALITY_CHECK' || r.source === 'CROSS_LAYER');
  const anomaly = reasons.filter((r) => r.category === 'ANOMALY' && flagged(r));
  const qualityHits = reasons.filter((r) => r.category === 'QUALITY' && flagged(r));
  const deviceGps = input.locationSource === 'device_gps';
  const captureTime = input.capturedAt && Number.isFinite(Date.parse(input.capturedAt)) ? 'AVAILABLE' as const : 'UNAVAILABLE' as const;
  const insufficient = !deviceGps || input.sampleCount < 1 || captureTime === 'UNAVAILABLE';
  // Indicator points exclude UNAVAILABLE reasons: missing data never adds to the warning.
  const anomalyPoints = anomaly.reduce((sum, r) => sum + r.points, 0);
  const indicatorPoints = Math.min(35, anomalyPoints + qualityHits.reduce((sum, r) => sum + r.points, 0));
  // Two separate axes. Anomaly patterns (movement, synthetic feed, cross-layer) can raise SUSPICIOUS.
  // Quality limits (poor accuracy, clock offset, stale or coarse fixes) are conditions of the
  // environment or the device: they raise LOW_QUALITY, a hint to retake the location, never risk.
  const crossLayerHit = anomaly.some((r) => r.source === 'CROSS_LAYER');
  const anomalyRaised = crossLayerHit || anomalyPoints >= P1_STATUS_POLICY.warnAt;
  const qualityRaised = qualityHits.length > 0;

  let detectionStatus: P1DetectionStatus;
  if (input.nativeEnabled && input.nativeStatus === 'MOCK_INDICATED') detectionStatus = 'MOCK_DETECTED';
  else if (anomalyRaised) detectionStatus = 'SUSPICIOUS';
  else if (qualityRaised) detectionStatus = 'LOW_QUALITY';
  else if (insufficient) detectionStatus = 'SIGNAL_UNAVAILABLE';
  else detectionStatus = 'NORMAL';
  const raised = detectionStatus === 'SUSPICIOUS' || detectionStatus === 'MOCK_DETECTED';

  const score = input.risk.score;
  const riskPoints = Math.min(35, anomalyPoints);
  const riskLevel = detectionStatus === 'SIGNAL_UNAVAILABLE' ? 'UNKNOWN'
    : riskPoints >= P1_STATUS_POLICY.highAt ? 'HIGH' : riskPoints >= P1_STATUS_POLICY.mediumAt ? 'MEDIUM' : 'LOW';
  const contributing = [...anomaly, ...qualityHits];
  const confidenceBps = contributing.length ? Math.max(...contributing.map((r) => r.confidenceBps)) : null;
  const check = (codes: string[], ran: boolean): P1CheckResult => codes.some(has) ? 'INDICATOR' : ran ? 'NO_INDICATOR' : 'NOT_RUN';
  const samplesRan = input.sampleCount > 0;

  const missingSignals = [
    ...(input.sampleCount < 1 ? ['GPS_SAMPLES'] : []),
    ...(input.sampleCount < 2 ? ['MULTI_SAMPLE_MOVEMENT'] : []),
    ...(captureTime === 'UNAVAILABLE' ? ['CAPTURE_TIME'] : []),
    ...(!deviceGps ? ['DEVICE_GPS_SOURCE'] : []),
    ...(input.historyCount < 1 ? ['REPORTER_HISTORY'] : []),
    ...(input.roadDistanceM === null ? ['ROAD_REGISTRY'] : []),
    ...(input.exif === 'COMPARED' ? [] : input.exif === 'NOT_CHECKED_BEFORE_UPLOAD' ? ['PHOTO_EXIF_NOT_YET_CHECKED'] : ['PHOTO_EXIF_GPS']),
    'ANDROID_NATIVE_MOCK_FLAG',
    'PLAY_INTEGRITY_VERDICT',
    'RAW_GNSS_MEASUREMENTS',
    ...(input.fingerprintStatus === 'VERIFIED' ? [] : ['FINGERPRINT_SIGNALS'])
  ];

  return {
    schemaVersion: P1_SCHEMA_VERSION,
    assessmentId: input.assessmentId,
    assessmentVersion: input.assessmentVersion,
    previousAssessmentId: input.previousAssessmentId,
    stage: input.stage,
    mode: 'SHADOW',
    detectionStatus,
    suspicionBasis: detectionStatus === 'SUSPICIOUS' ? 'ANOMALY' : detectionStatus === 'LOW_QUALITY' ? 'QUALITY' : null,
    riskLevel,
    score,
    indicatorPoints,
    anomalyPoints: riskPoints,
    // Anomalies below the warning threshold stay reviewer-only (quality hits are shown as LOW_QUALITY).
    weakIndicatorCount: raised ? 0 : anomaly.length,
    maxScore: 35,
    confidenceBps,
    confidenceBasis: confidenceBps === null
      ? 'No indicator contributed; confidence applies only to raised indicators.'
      : 'Highest evidence confidence among raised indicators. Browser signals are unverified client claims, so confidence stays low.',
    engineVersion: P1_ENGINE_VERSION,
    policy: { id: P1_STATUS_POLICY.id, version: P1_STATUS_POLICY.version, status: P1_STATUS_POLICY.status, warnAt: P1_STATUS_POLICY.warnAt, mediumAt: P1_STATUS_POLICY.mediumAt, highAt: P1_STATUS_POLICY.highAt },
    assessedAt: input.assessedAt,
    captureSessionId: input.captureSessionId,
    reasons,
    checks: {
      sampleConsistency: check(['FINAL_SAMPLE_LOCATION_MISMATCH'], samplesRan),
      impossibleTravel: check(['SAMPLE_MOVEMENT_IMPLAUSIBLE', 'HISTORY_TRAVEL_IMPLAUSIBLE'], input.sampleCount > 1 || (samplesRan && input.historyCount > 0)),
      syntheticPattern: check(['SAMPLE_JITTER_ABSENT', 'ACCURACY_IMPLAUSIBLY_PRECISE', 'COORDINATE_PRECISION_LOW', 'SPEED_FIELD_INCONSISTENT', 'HISTORY_COORDINATE_REUSE'], samplesRan),
      timeFreshness: check(['GPS_SAMPLE_STALE', 'LOCATION_TIME_SUSPICIOUS'], samplesRan || captureTime === 'AVAILABLE'),
      roadProximity: check(['ROAD_PROXIMITY_LOW'], input.roadDistanceM !== null),
      exifComparison: check(['PHOTO_EXIF_LOCATION_MISMATCH'], input.exif === 'COMPARED')
    },
    evidence: {
      locationSource: input.locationSource,
      gpsSamples: { status: input.gpsSamplesStatus, count: input.sampleCount },
      captureTime,
      reporterHistory: { status: input.historyCount > 0 ? 'AVAILABLE' : 'NONE', count: input.historyCount },
      roadRegistry: input.roadDistanceM === null ? 'UNAVAILABLE' : 'AVAILABLE',
      photoExif: input.exif
    },
    providers: {
      browserGeolocation: deviceGps && input.sampleCount > 0 ? 'AVAILABLE' : 'UNAVAILABLE',
      fingerprint: input.fingerprintStatus,
      androidNative: !input.nativeEnabled ? 'DISABLED'
        : input.nativeStatus === null || input.nativeStatus === 'NATIVE_SIGNAL_UNAVAILABLE' ? 'NOT_SUBMITTED'
          : input.nativeStatus === 'NATIVE_SIGNAL_UNVERIFIED' ? 'UNVERIFIED'
            : input.nativeStatus === 'MOCK_INDICATED' ? 'MOCK_INDICATED' : 'VERIFIED',
      playIntegrity: 'NOT_INTEGRATED',
      rawGnss: 'UNSUPPORTED_ON_PWA'
    },
    missingSignals,
    limitations: [
      'Browser coordinates, accuracy and timestamps are client claims; this assessment does not prove physical location.',
      'NORMAL means no indicator was raised by the available signals, not that the device is free of manipulation.',
      'A missing signal is recorded as unavailable and is never treated as manipulation.',
      'LOW_QUALITY means poor accuracy, clock offset or stale fixes; these are conditions of the place or device and add no risk.',
      `Risk level uses provisional, uncalibrated thresholds (${P1_STATUS_POLICY.version}); no labelled dataset has calibrated them yet.`,
      'Shadow-only: this assessment never rejects a report, never changes damage severity and never changes case state.'
    ]
  };
}

/** Citizen projection: status and coarse topics only. Scores, codes and basis texts stay internal. */
export function citizenP1View(a: P1Assessment): P1CitizenView {
  const topics: P1CitizenTopic[] = a.detectionStatus === 'SUSPICIOUS'
    ? [...new Set(a.reasons.filter((r) => r.category !== 'UNAVAILABLE' && (r.points > 0 || r.source === 'PWA_QUALITY_CHECK' || r.source === 'CROSS_LAYER')).map((r) => CITIZEN_TOPIC[r.code]).filter((t): t is P1CitizenTopic => !!t))]
    : a.detectionStatus === 'LOW_QUALITY' ? ['LOCATION_QUALITY'] : [];
  return { assessmentId: a.assessmentId, assessmentVersion: a.assessmentVersion, stage: a.stage, status: a.detectionStatus, assessedAt: a.assessedAt, topics, confirmationRequired: true };
}
