/** Shared types of the multi-layer location fusion (server/v5/locationRiskFusion.ts). Integers only. */
// Type-only cycle with locationIntegrityP1.ts is erased at compile time.
import type { P1DetectionStatus } from './locationIntegrityP1';

/** SUBMISSION_PROTOCOL describes how the report arrived, not the location; it is outside evidence coverage. */
export type FusionLayer = 'P1_LOCATION' | 'FINGERPRINT' | 'ANDROID_NATIVE' | 'PLAY_INTEGRITY' | 'GNSS' | 'SUBMISSION_PROTOCOL';
export type FusionSourceClass = 'BROWSER_CLIENT_CLAIM' | 'PHOTO_METADATA' | 'SERVER_DERIVED' | 'PROVIDER_VERIFIED' | 'NATIVE_MEASUREMENT' | 'NATIVE_VERIFIED';
export type FusionAvailability = 'AVAILABLE' | 'UNAVAILABLE' | 'UNSUPPORTED' | 'NOT_COLLECTED' | 'VERIFICATION_FAILED';

export interface FusionEvidence {
  id: string;
  layer: FusionLayer;
  type: string;
  reasonCode: string;
  /** Correlation group: items in one group come from one source and count once. */
  group: string;
  source: string;
  sourceClass: FusionSourceClass;
  provenance: string;
  observedAt: string | null;
  availability: FusionAvailability;
  direction: 'RISK' | 'NEUTRAL' | 'QUALITY_LIMITATION';
  strengthBps: number;
  confidenceBps: number;
  reliabilityBps: number;
  /** strength × confidence × reliability × relevance, only for AVAILABLE RISK items. */
  effectiveBps: number;
  basis: string;
  limitation: string;
}

export interface FusionAssessment {
  schemaVersion: 'location-fusion/1';
  /** Deterministic: same inputs give the same id. */
  fusionId: string;
  modelVersion: string;
  modelStatus: 'PROVISIONAL_UNCALIBRATED';
  platform: 'PWA' | 'ANDROID_NATIVE';
  basedOnAssessmentId: string;
  /** The single status shown everywhere: the P1 detection status. */
  assessmentStatus: P1DetectionStatus;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNKNOWN';
  score: number;
  confidenceBps: number;
  coverageBps: number;
  layers: { applicable: FusionLayer[]; collected: FusionLayer[] };
  contributing: { group: string; evidenceId: string; effectiveBps: number }[];
  recommendedReviewerAction: 'ROUTINE' | 'REVIEW' | 'PRIORITY_REVIEW';
  qualityLimited: boolean;
  evidence: FusionEvidence[];
  missingSignals: string[];
  assessedAt: string;
  limitations: string[];
}
