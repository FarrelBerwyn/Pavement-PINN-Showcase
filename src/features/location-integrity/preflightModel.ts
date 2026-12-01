/** Pure part of the citizen pre-submit check: types, response validation and the confirmation shape. */
import { P1_DETECTION_STATUSES, type P1CitizenTopic, type P1CitizenView, type P1DetectionStatus } from '../../domain/v5/locationIntegrityP1';
import type { ReportSubmission } from '../roles/submitReport';

/** The exact location evidence assessed; the submission sends this same snapshot. */
export interface PreflightSnapshot {
  lat: number;
  lon: number;
  accuracyM: number;
  locationSource: ReportSubmission['locationSource'];
  locationCapturedAt: string | null;
  captureSessionId?: string;
  gpsSamples?: NonNullable<ReportSubmission['gpsSamples']>;
}

export type PreflightState =
  | { kind: 'IDLE' }
  | { kind: 'CHECKING'; requestId: number; snapshot: PreflightSnapshot }
  | { kind: 'RESULT'; requestId: number; snapshot: PreflightSnapshot; assessment: P1CitizenView }
  | { kind: 'UNAVAILABLE'; requestId: number; snapshot: PreflightSnapshot; message: string };

const TOPICS: readonly P1CitizenTopic[] = ['LOCATION_CONSISTENCY', 'LOCATION_QUALITY', 'PIN_POSITION', 'PHOTO_METADATA', 'DEVICE_INTEGRITY'];

/** Accept only a well-formed server assessment; anything else is treated as unavailable. */
export function parsePreflightAssessment(value: unknown): P1CitizenView {
  const a = value as Partial<P1CitizenView> | null;
  if (!a || typeof a !== 'object'
    || typeof a.assessmentId !== 'string' || !/^LIP1-[0-9a-f-]{36}$/.test(a.assessmentId)
    || !Number.isInteger(a.assessmentVersion) || Number(a.assessmentVersion) < 1
    || !P1_DETECTION_STATUSES.includes(a.status as P1DetectionStatus)
    || (a.stage !== 'PREFLIGHT' && a.stage !== 'SUBMISSION')
    || typeof a.assessedAt !== 'string' || !Number.isFinite(Date.parse(a.assessedAt))
    || !Array.isArray(a.topics) || !a.topics.every((t) => TOPICS.includes(t))) {
    throw new Error('Hasil pemeriksaan lokasi dari server tidak lengkap.');
  }
  return a as P1CitizenView;
}

/** The confirmation names the exact assessment the citizen saw, so the server can bind it. */
export function confirmationFor(state: PreflightState, at: string): ReportSubmission['locationConfirmation'] {
  if (state.kind !== 'RESULT') return { confirmed: true, at };
  return { confirmed: true, at, assessmentId: state.assessment.assessmentId, assessmentVersion: state.assessment.assessmentVersion, acknowledgedStatus: state.assessment.status };
}
