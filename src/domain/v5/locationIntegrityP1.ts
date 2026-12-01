/**
 * Shared types for the normalized P1 location-integrity assessment (server/v5/locationIntegrityP1.ts
 * builds it). The citizen UI reads only `P1CitizenView`; reviewers read the full `P1Assessment`.
 * Every number is an integer because the assessment is written to the audit chain.
 */
import type { FusionAssessment } from './locationFusion';
/**
 * LOW_QUALITY: only signal-quality limits fired (poor accuracy, clock offset, stale or coarse fixes).
 * Those are conditions of the environment or the device, so they stay apart from SUSPICIOUS, which
 * needs an anomaly pattern (inconsistent movement, synthetic feed, cross-layer indicator).
 */
export type P1DetectionStatus = 'NORMAL' | 'LOW_QUALITY' | 'SUSPICIOUS' | 'MOCK_DETECTED' | 'SIGNAL_UNAVAILABLE';
export type P1Stage = 'PREFLIGHT' | 'SUBMISSION';
export type P1ReasonCategory = 'ANOMALY' | 'QUALITY' | 'UNAVAILABLE';
export type P1CheckResult = 'NO_INDICATOR' | 'INDICATOR' | 'NOT_RUN';
export type P1ExifStatus = 'COMPARED' | 'NOT_PRESENT' | 'NOT_CHECKED_BEFORE_UPLOAD' | 'UNAVAILABLE';
export type P1CitizenTopic = 'LOCATION_CONSISTENCY' | 'LOCATION_QUALITY' | 'PIN_POSITION' | 'PHOTO_METADATA' | 'DEVICE_INTEGRITY';

export const P1_DETECTION_STATUSES: readonly P1DetectionStatus[] = ['NORMAL', 'LOW_QUALITY', 'SUSPICIOUS', 'MOCK_DETECTED', 'SIGNAL_UNAVAILABLE'];

export interface P1Reason {
  code: string;
  category: P1ReasonCategory;
  /** CROSS_LAYER: a verified indicator from Play Integrity, GNSS or the provider, copied so the one status reflects it. */
  source: 'LOCATION_RISK_ENGINE' | 'PWA_QUALITY_CHECK' | 'CROSS_LAYER';
  points: number;
  signalBps: number;
  confidenceBps: number;
  basis: string;
  limitation: string;
}

export interface P1Assessment {
  schemaVersion: 'location-integrity-p1/1';
  assessmentId: string;
  assessmentVersion: number;
  previousAssessmentId: string | null;
  stage: P1Stage;
  mode: 'SHADOW';
  detectionStatus: P1DetectionStatus;
  /**
   * Why the status was raised: ANOMALY for SUSPICIOUS, QUALITY for LOW_QUALITY, null otherwise.
   * Records written before LOW_QUALITY existed may hold SUSPICIOUS with basis QUALITY.
   */
  suspicionBasis: 'ANOMALY' | 'QUALITY' | null;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN';
  /** Raw shadow score of the P1 engine (includes unavailable-data reasons), kept for traceability. */
  score: number;
  maxScore: 35;
  /** Points of raised anomaly + quality indicators (traceability; capped at maxScore). */
  indicatorPoints: number;
  /**
   * Points of raised anomaly indicators only: drives SUSPICIOUS and the risk level, because poor
   * signal quality is not a risk. Absent on records written before this field existed.
   */
  anomalyPoints?: number;
  /** Indicators present but below the warning threshold; reviewer-only. */
  weakIndicatorCount: number;
  confidenceBps: number | null;
  confidenceBasis: string;
  engineVersion: 'location-risk-p1/1';
  policy: { id: string; version: string; status: 'PROVISIONAL_UNCALIBRATED'; warnAt: number; mediumAt: number; highAt: number };
  assessedAt: string;
  captureSessionId: string | null;
  reasons: P1Reason[];
  checks: {
    sampleConsistency: P1CheckResult;
    impossibleTravel: P1CheckResult;
    syntheticPattern: P1CheckResult;
    timeFreshness: P1CheckResult;
    roadProximity: P1CheckResult;
    exifComparison: P1CheckResult;
  };
  evidence: {
    locationSource: 'device_gps' | 'map_pin' | 'manual';
    gpsSamples: { status: 'AVAILABLE' | 'UNAVAILABLE' | 'IGNORED_INVALID'; count: number };
    captureTime: 'AVAILABLE' | 'UNAVAILABLE';
    reporterHistory: { status: 'AVAILABLE' | 'NONE'; count: number };
    roadRegistry: 'AVAILABLE' | 'UNAVAILABLE';
    photoExif: P1ExifStatus;
  };
  providers: {
    browserGeolocation: 'AVAILABLE' | 'UNAVAILABLE';
    fingerprint: string;
    androidNative: 'DISABLED' | 'NOT_SUBMITTED' | 'UNVERIFIED' | 'VERIFIED' | 'MOCK_INDICATED';
    playIntegrity: 'NOT_INTEGRATED';
    rawGnss: 'UNSUPPORTED_ON_PWA';
  };
  missingSignals: string[];
  limitations: string[];
}

export interface P1CitizenView {
  assessmentId: string;
  assessmentVersion: number;
  stage: P1Stage;
  status: P1DetectionStatus;
  assessedAt: string;
  /** Coarse topics to re-check; no reason code, value or threshold. */
  topics: P1CitizenTopic[];
  confirmationRequired: true;
}

export type P1BindingOutcome = 'BOUND' | 'BOUND_INPUT_CHANGED' | 'NOT_PROVIDED' | 'NOT_FOUND_OR_EXPIRED' | 'ALREADY_USED' | 'ACTOR_MISMATCH' | 'VERSION_MISMATCH' | 'SESSION_MISMATCH' | 'BINDING_STORE_UNAVAILABLE';

/** Native Android evidence as recorded (P3). Confidence in bps: the record goes to the audit chain. */
export interface NativeEvidenceRecord {
  status: 'VERIFIED_NATIVE_SIGNAL' | 'MOCK_INDICATED' | 'NATIVE_SIGNAL_UNAVAILABLE' | 'NATIVE_SIGNAL_UNVERIFIED';
  confidenceBps: number | null;
  reason: string;
  limitation: string;
  assessedAt: string;
  intakeEnabled: boolean;
}
export interface PlayIntegrityRecord {
  status: 'VERIFIED' | 'FAILED' | 'REPLAYED' | 'STALE' | 'UNAVAILABLE';
  appIntegrity: string;
  deviceIntegrity: string[];
  requestBound: boolean;
  packageMatches: boolean;
  tokenIssuedAt: number | null;
  reason: string;
}
export interface GnssRecord {
  schemaVersion: 'gnss-assessment/1';
  availability: 'AVAILABLE' | 'PARTIAL' | 'UNSUPPORTED' | 'UNAVAILABLE';
  provenance: string;
  synthetic: boolean;
  hypothesis: string;
  indicators: { code: string; hypothesis: string; confidenceBps: number; basis: string; limitation: string }[];
  summary: { epochs: number; satellites: number; constellations: number; meanCn0DeciDbHz: number | null; cn0SpreadDeciDbHz: number | null; agcAvailable: boolean; dopplerAvailable: boolean };
  limitations: string[];
  analyzerVersion: string;
}

/** Pre-submit checks of one actor and capture session, as counted by the server (integers only). */
export interface PreflightLedgerView {
  /** Checks that were run and answered. */
  attempts: number;
  /** Checks refused because a per-session or per-actor limit was reached. */
  refused: number;
  /** Distinct location inputs among the answered checks. */
  distinctInputs: number;
  /** Statuses returned, in order (at most 12). */
  statuses: P1DetectionStatus[];
}

/**
 * Submission-path deviations: how the report reached the server, compared with what the official
 * client does. Reviewer intelligence about the case, never about a person, never citizen-facing,
 * never a status, severity or case-state change.
 */
export interface SubmissionProtocolIndicator { code: string; confidenceBps: number; basis: string; limitation: string }
export interface SubmissionProtocolAssessment {
  schemaVersion: 'location-protocol/1';
  mode: 'SHADOW';
  indicators: SubmissionProtocolIndicator[];
  preflight: PreflightLedgerView | null;
  limitations: string[];
}

/** What the case keeps: the submission assessment, the preflight the citizen saw, and how they were bound. */
export interface V5LocationIntegrityP1Record {
  /** Submission-path deviations (reviewer-only). Absent on records written before it existed. */
  protocol?: SubmissionProtocolAssessment;
  /** P5 fusion of every layer; reviewer intelligence. Absent on records written before P5. */
  fusion?: FusionAssessment;
  native?: NativeEvidenceRecord | null;
  playIntegrity?: PlayIntegrityRecord | null;
  gnss?: GnssRecord;
  platform?: 'PWA' | 'ANDROID_NATIVE';
  current: P1Assessment;
  preflight: P1Assessment | null;
  binding: {
    outcome: P1BindingOutcome;
    preflightAssessmentId: string | null;
    preflightStatus: P1DetectionStatus | null;
    /** Distance between the confirmed preflight point and the submitted point (whole metres). */
    locationChangedM: number | null;
    statusChangedAtSubmission: boolean | null;
  };
  confirmation: {
    confirmed: true;
    at: string;
    acknowledgedAssessmentId: string | null;
    acknowledgedAssessmentVersion: number | null;
    acknowledgedStatus: P1DetectionStatus | null;
  };
}
