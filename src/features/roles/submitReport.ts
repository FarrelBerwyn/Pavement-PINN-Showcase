/** A citizen report through the real path: one-time code, evidence checks, then the case. */
import { ensureDeviceSession, v5 } from './api';
import { fingerprintEventId } from '../../services/fingerprintProvider';
import type { P1CitizenView, P1DetectionStatus } from '../../domain/v5/locationIntegrityP1';

const MAX_BYTES = 500 * 1024;
const MAX_EDGE = 1600;

/** Every photo goes up as a JPEG of at most 500 KB. */
async function toUploadJpeg(dataUrl: string): Promise<string> {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const ratio = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * ratio);
  canvas.height = Math.round(img.height * ratio);
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.82, 0.7, 0.6, 0.5, 0.4]) {
    const url = canvas.toDataURL('image/jpeg', quality);
    if ((url.length * 3) / 4 <= MAX_BYTES) return url;
  }
  return canvas.toDataURL('image/jpeg', 0.3);
}

async function digestJpeg(dataUrl: string): Promise<string> {
  const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ReportSubmission {
  photo: string;
  extraEvidenceIds: string[];
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  locationSource: 'device_gps' | 'map_pin' | 'manual';
  locationCapturedAt: string | null;
  /** Bound server-side to the preflight assessment the citizen saw; omitted fields mean "no preflight". */
  locationConfirmation: { confirmed: boolean; at: string; assessmentId?: string; assessmentVersion?: number; acknowledgedStatus?: P1DetectionStatus };
  captureSessionId?: string;
  gpsSamples?: { lat: number; lon: number; accuracyM: number; t: number; speedMps: number | null; altitudeM: number | null; headingDeg: number | null; sequence: number }[];
  classGuess: string | null;
  sizeBand: string | null;
  note: string;
  trace: { points: { lat: number; lon: number; accuracyM: number; t: number }[] } | null;
}

export interface CitizenLocationIntegritySummary {
  assessmentId: string | null;
  assessmentVersion: number | null;
  /** Server time of the assessment (ISO). Optional: older servers and stored replies lack it. */
  assessedAt?: string | null;
  status: 'NORMAL_SIGNAL' | 'MOCK_DETECTED' | 'SUSPICIOUS' | 'SIGNAL_UNAVAILABLE';
  quality: 'LOW_ACCURACY' | 'NOT_ASSESSED';
  freshness: 'STALE_OR_INVALID' | 'UNAVAILABLE' | 'NOT_ASSESSED';
  reasonCodes: string[];
}

/** Persisted submission assessment (citizen projection) plus the preflight id the confirmation was bound to. */
export type SubmittedP1View = P1CitizenView & { confirmedAssessmentId: string | null };

export interface SubmittedReport { caseId: string; publicCode: string; locationIntegrity: CitizenLocationIntegritySummary; locationIntegrityP1?: SubmittedP1View | null }

export async function submitReport(r: ReportSubmission): Promise<SubmittedReport> {
  await ensureDeviceSession();
  const captureSessionId = r.captureSessionId ?? crypto.randomUUID();
  const idempotencyKey = crypto.randomUUID().replaceAll('-', '');
  // Provider failure is deliberately non-blocking; the server independently verifies any event ID.
  const fingerprintRequestId = await fingerprintEventId(idempotencyKey, captureSessionId);
  const accuracyM = r.accuracyM ?? 999;
  const image = await toUploadJpeg(r.photo);
  const kind = r.trace ? 'TRACE_POINT' : 'OVERVIEW';
  const evidenceDigest = await digestJpeg(image);
  const { nonce } = await v5<{ nonce: string }>('/capture/nonce', { action: kind, evidenceDigest });
  const evidence = await v5<{ id: string }>('/evidence', {
    nonce,
    kind,
    image,
    gps: { lat: r.latitude, lon: r.longitude, accuracyM },
    gpsSamples: r.gpsSamples,
    clientTime: r.locationCapturedAt ?? new Date().toISOString()
  });
  return v5<SubmittedReport>('/cases', {
    mode: r.trace ? 'TRACE' : 'SINGLE',
    evidenceIds: [evidence.id, ...r.extraEvidenceIds],
    lat: r.latitude,
    lon: r.longitude,
    accuracyM,
    locationSource: r.locationSource,
    locationCapturedAt: r.locationCapturedAt,
    locationConfirmation: r.locationConfirmation,
    captureSessionId,
    gpsSamples: r.gpsSamples,
    fingerprintEventId: fingerprintRequestId,
    classGuess: r.classGuess,
    sizeBand: r.sizeBand,
    note: r.note,
    tracePoints: r.trace?.points
  }, idempotencyKey);
}
