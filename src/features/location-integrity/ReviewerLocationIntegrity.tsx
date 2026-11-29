import { useState } from 'react';

export const REVIEWER_LOCATION_ACTIONS = [
  'REQUEST_MORE_EVIDENCE',
  'ACCEPT_WITH_REVIEW',
  'REQUIRE_ALTERNATIVE_VERIFICATION',
  'ESCALATE',
  'CLOSE'
] as const;

export type ReviewerLocationAction = typeof REVIEWER_LOCATION_ACTIONS[number];
export type LocationSignalValue = 'DETECTED' | 'NOT_DETECTED' | 'UNAVAILABLE' | 'ACCEPTABLE' | 'LOW' | 'FRESH' | 'STALE' | 'AVAILABLE' | 'DENIED' | 'GRANTED' | 'UNKNOWN' | 'NOT_ASSESSED' | string;

export interface ReviewerLocationSignals {
  nativeMockFlag?: LocationSignalValue;
  legacyMockProvider?: LocationSignalValue;
  locationQuality?: LocationSignalValue;
  locationFreshness?: LocationSignalValue;
  providerStatus?: LocationSignalValue;
  permissionStatus?: LocationSignalValue;
  consistencyStatus?: LocationSignalValue;
  runtimeIntegrity?: LocationSignalValue;
  mockConfigurationStatus?: LocationSignalValue;
}

export interface ReviewerLocationAssessment {
  caseId: string;
  assessmentId: string;
  assessmentVersion: number;
  evidenceId: string;
  status: 'NORMAL_SIGNAL' | 'MOCK_DETECTED' | 'SUSPICIOUS' | 'SIGNAL_UNAVAILABLE' | string;
  signals: ReviewerLocationSignals;
  reasonCodes: readonly string[];
  capturedAt?: string | null;
  receivedAt?: string | null;
  detectorVersion?: string | null;
  apiLevel?: number | null;
  trust?: string | null;
  physicalLocationVerified?: false;
  limitations: readonly string[];
  riskSummary?: {
    score?: number;
    level?: string;
    reviewRouting?: string;
  } | null;
}

export interface ReviewerLocationAuthorization {
  /** Values returned by the reviewer API; these are presentation hints, not authorization enforcement. */
  authorized: boolean;
  reviewerRole: string | null;
  allowedActions: readonly string[];
}

export interface ReviewerLocationResponse {
  at: string;
  action: string;
  explanation?: string | null;
  trust?: string | null;
}

export interface ReviewerLocationPriorAssessment {
  assessmentId: string;
  assessmentVersion: number;
  status: string;
  receivedAt?: string | null;
}

export interface ReviewerLocationDecision {
  at: string;
  reviewerId?: string | null;
  assessmentId: string;
  assessmentVersion: number;
  action: ReviewerLocationAction;
  note?: string | null;
}

export interface ReviewerLocationIntegrityProps {
  assessment: ReviewerLocationAssessment;
  /** Authorization and action list must be supplied by the server response. The server remains authoritative. */
  serverAuthorization: ReviewerLocationAuthorization;
  userResponses: readonly ReviewerLocationResponse[];
  priorAssessments: readonly ReviewerLocationPriorAssessment[];
  decisions?: readonly ReviewerLocationDecision[];
  pendingAction?: ReviewerLocationAction | null;
  error?: string | null;
  onAction: (request: {
    assessmentId: string;
    assessmentVersion: number;
    action: ReviewerLocationAction;
    note?: string;
  }) => void;
}

const ACTION_LABELS: Record<ReviewerLocationAction, string> = {
  REQUEST_MORE_EVIDENCE: 'Minta bukti tambahan',
  ACCEPT_WITH_REVIEW: 'Lanjutkan dengan review',
  REQUIRE_ALTERNATIVE_VERIFICATION: 'Minta verifikasi alternatif',
  ESCALATE: 'Eskalasi pemeriksaan',
  CLOSE: 'Tutup pemeriksaan'
};

const STATUS_LABELS: Record<string, string> = {
  NORMAL_SIGNAL: 'Tidak ada mock flag yang dilaporkan',
  MOCK_DETECTED: 'Perangkat melaporkan mock-location flag',
  SUSPICIOUS: 'Kualitas atau kesegaran sinyal perlu ditinjau',
  SIGNAL_UNAVAILABLE: 'Sinyal integritas tidak tersedia'
};

const SIGNAL_LABELS: Record<keyof ReviewerLocationSignals, string> = {
  nativeMockFlag: 'Mock flag Android',
  legacyMockProvider: 'Mock provider kompatibilitas',
  locationQuality: 'Kualitas lokasi',
  locationFreshness: 'Kesegaran lokasi',
  providerStatus: 'Status provider',
  permissionStatus: 'Status izin',
  consistencyStatus: 'Konsistensi antar-fix',
  runtimeIntegrity: 'Integritas runtime',
  mockConfigurationStatus: 'Konfigurasi mock'
};

function displayValue(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'Tidak tersedia';
  const labels: Record<string, string> = {
    DETECTED: 'Terdeteksi',
    NOT_DETECTED: 'Tidak dilaporkan',
    UNAVAILABLE: 'Tidak tersedia',
    ACCEPTABLE: 'Memadai menurut heuristik POC',
    LOW: 'Rendah menurut heuristik POC',
    FRESH: 'Segar menurut heuristik POC',
    STALE: 'Stale menurut heuristik POC',
    AVAILABLE: 'Tersedia',
    DENIED: 'Ditolak',
    GRANTED: 'Diberikan',
    UNKNOWN: 'Belum diketahui',
    NOT_ASSESSED: 'Tidak dinilai'
  };
  return labels[String(value)] ?? String(value);
}

function hasServerReviewerAccess(authorization: ReviewerLocationAuthorization): boolean {
  return authorization.authorized === true && typeof authorization.reviewerRole === 'string' && authorization.reviewerRole.trim().length > 0;
}

export function ReviewerLocationIntegrity({
  assessment,
  serverAuthorization,
  userResponses,
  priorAssessments,
  decisions = [],
  pendingAction = null,
  error = null,
  onAction
}: ReviewerLocationIntegrityProps) {
  const [note, setNote] = useState('');
  const isAuthorized = hasServerReviewerAccess(serverAuthorization);
  const allowedActions = isAuthorized
    ? REVIEWER_LOCATION_ACTIONS.filter((action) => serverAuthorization.allowedActions.includes(action))
    : [];
  const signals = Object.entries(SIGNAL_LABELS) as [keyof ReviewerLocationSignals, string][];
  const explanations = userResponses.filter((response) => response.action === 'PROVIDE_EXPLANATION' && response.explanation?.trim());
  const rechecks = userResponses.filter((response) => response.action === 'REQUEST_RECHECK');

  return (
    <section aria-labelledby="location-integrity-review-title" className="rounded-xl border border-line-subtle bg-card p-5 text-ink" data-testid="location-integrity-reviewer">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-ink-3">Pemeriksaan non-production</p>
          <h2 id="location-integrity-review-title" className="text-lg font-semibold">Location Integrity</h2>
        </div>
        <span className="rounded-full border border-line-subtle px-3 py-1 text-sm" data-testid="location-integrity-status">
          {STATUS_LABELS[assessment.status] ?? assessment.status}
        </span>
      </header>

      <p className="mb-4 text-sm text-ink-2">
        Sinyal perangkat adalah klaim teknis untuk membantu pemeriksaan. Sinyal ini bukan bukti lokasi fisik, bukan penilaian terhadap pelapor, dan tidak memicu penolakan otomatis.
      </p>

      <section aria-labelledby="location-integrity-evidence-title" className="mb-5 rounded-lg border border-line-subtle bg-panel p-4">
        <h3 id="location-integrity-evidence-title" className="mb-3 font-semibold">Assessment dan ringkasan bukti</h3>
        <dl className="grid gap-x-5 gap-y-2 text-sm sm:grid-cols-2">
          <div><dt className="text-ink-3">Kasus</dt><dd>{assessment.caseId}</dd></div>
          <div><dt className="text-ink-3">Assessment</dt><dd>{assessment.assessmentId} · versi {assessment.assessmentVersion}</dd></div>
          <div><dt className="text-ink-3">Evidence</dt><dd>{assessment.evidenceId}</dd></div>
          <div><dt className="text-ink-3">Sumber kepercayaan</dt><dd>{assessment.trust ?? 'Klaim client; belum terautentikasi sebagai bukti perangkat'}</dd></div>
          <div><dt className="text-ink-3">Detector / API</dt><dd>{assessment.detectorVersion ?? 'Tidak tersedia'} / {assessment.apiLevel ?? 'Tidak tersedia'}</dd></div>
          <div><dt className="text-ink-3">Waktu diterima server</dt><dd>{assessment.receivedAt ?? 'Tidak tersedia'}</dd></div>
          <div className="sm:col-span-2"><dt className="text-ink-3">Waktu tangkapan client (tidak tepercaya)</dt><dd>{assessment.capturedAt ?? 'Tidak tersedia'}</dd></div>
        </dl>
        {assessment.riskSummary && <p className="mt-3 text-sm">Ringkasan routing server: {assessment.riskSummary.reviewRouting ?? 'Tidak tersedia'} · level {assessment.riskSummary.level ?? 'Tidak tersedia'}{assessment.riskSummary.score === undefined ? '' : ` · skor ${assessment.riskSummary.score}`}. Bukan peluang kesalahan pelapor.</p>}

        <h4 className="mb-2 mt-4 font-medium">Sinyal yang tersedia</h4>
        <dl className="grid gap-x-5 gap-y-2 text-sm sm:grid-cols-2">
          {signals.map(([key, label]) => <div key={key}><dt className="text-ink-3">{label}</dt><dd>{displayValue(assessment.signals[key])}</dd></div>)}
        </dl>
        <h4 className="mb-2 mt-4 font-medium">Kode alasan</h4>
        {assessment.reasonCodes.length ? <ul className="list-inside list-disc text-sm">{assessment.reasonCodes.map((reason, index) => <li key={`${reason}-${index}`}>{reason}</li>)}</ul> : <p className="text-sm text-ink-2">Tidak ada kode alasan yang disertakan.</p>}
      </section>

      <section aria-labelledby="location-integrity-limitations-title" className="mb-5">
        <h3 id="location-integrity-limitations-title" className="mb-2 font-semibold">Batas pemeriksaan</h3>
        <ul className="list-inside list-disc text-sm text-ink-2">
          {assessment.limitations.map((limitation, index) => <li key={`${limitation}-${index}`}>{limitation}</li>)}
          <li>Tidak ada sinyal mock yang dilaporkan bukan jaminan GPS asli atau perangkat bebas manipulasi.</li>
          <li>Root, hooking, OS yang dimodifikasi, dan metode spoofing lain tidak dijamin terdeteksi.</li>
        </ul>
      </section>

      <section aria-labelledby="location-integrity-user-context-title" className="mb-5">
        <h3 id="location-integrity-user-context-title" className="mb-2 font-semibold">Penjelasan pengguna</h3>
        {explanations.length ? <ol className="space-y-2 text-sm">
          {explanations.map((response, index) => <li key={`${response.at}-${index}`} className="rounded-lg border border-line-subtle bg-panel p-3">
            <p>{response.explanation}</p><p className="mt-1 text-xs text-ink-3">{response.at} · {response.trust ?? 'Konteks pengguna, bukan bukti detector'}</p>
          </li>)}
        </ol> : <p className="text-sm text-ink-2">Belum ada penjelasan pengguna.</p>}
      </section>

      <section aria-labelledby="location-integrity-history-title" className="mb-5">
        <h3 id="location-integrity-history-title" className="mb-2 font-semibold">Riwayat recheck dan assessment</h3>
        {priorAssessments.length || rechecks.length ? <ol className="space-y-2 text-sm">
          {priorAssessments.map((prior) => <li key={prior.assessmentId} className="rounded-lg border border-line-subtle p-3">
            Assessment sebelumnya v{prior.assessmentVersion} · {prior.assessmentId} · {STATUS_LABELS[prior.status] ?? prior.status}{prior.receivedAt ? ` · diterima ${prior.receivedAt}` : ''}
          </li>)}
          {rechecks.map((recheck, index) => <li key={`${recheck.at}-${index}`} className="rounded-lg border border-line-subtle p-3">Permintaan recheck dicatat pada {recheck.at}; respons ini tidak mengubah sinyal assessment.</li>)}
        </ol> : <p className="text-sm text-ink-2">Belum ada recheck atau assessment sebelumnya.</p>}
      </section>

      <section aria-labelledby="location-integrity-decisions-title" className="mb-5">
        <h3 id="location-integrity-decisions-title" className="mb-2 font-semibold">Riwayat keputusan reviewer</h3>
        {decisions.length ? <ol className="space-y-2 text-sm">
          {decisions.map((decision, index) => <li key={`${decision.at}-${index}`} className="rounded-lg border border-line-subtle p-3">
            {decision.at} · {decision.reviewerId ?? 'Reviewer'} · {ACTION_LABELS[decision.action]} · assessment v{decision.assessmentVersion} ({decision.assessmentId}){decision.note ? ` · catatan: ${decision.note}` : ''}
          </li>)}
        </ol> : <p className="text-sm text-ink-2">Belum ada keputusan reviewer tercatat.</p>}
      </section>

      <section aria-labelledby="location-integrity-actions-title" className="border-t border-line-subtle pt-4">
        <h3 id="location-integrity-actions-title" className="mb-2 font-semibold">Tindakan pemeriksaan</h3>
        <p className="mb-3 text-sm text-ink-2">Tindakan berikut hanya ditampilkan jika diizinkan oleh server untuk peran reviewer ini. Server tetap memvalidasi ulang aksi, kasus, dan versi assessment.</p>
        {!isAuthorized && <p role="status" className="rounded-lg border border-status-watch/40 bg-status-watch/10 p-3 text-sm">Akses reviewer belum dikonfirmasi oleh server. Tidak ada tindakan yang dapat dikirim.</p>}
        {isAuthorized && !allowedActions.length && <p role="status" className="text-sm text-ink-2">Peran {serverAuthorization.reviewerRole} tidak memiliki tindakan yang diizinkan pada assessment ini.</p>}
        {isAuthorized && allowedActions.length > 0 && <>
          <p className="mb-3 text-xs text-ink-3">Peran dari server: {serverAuthorization.reviewerRole}. Dasar tindakan: assessment {assessment.assessmentId}, versi {assessment.assessmentVersion}.</p>
          <label className="mb-3 block text-sm">Catatan reviewer (opsional)
            <textarea className="mt-1 min-h-20 w-full rounded-lg border border-line-subtle bg-panel p-3 text-ink" maxLength={500} value={note} onChange={(event) => setNote(event.currentTarget.value)} />
          </label>
          {error && <p role="alert" className="mb-3 text-sm text-status-heavy">{error}</p>}
          <div className="flex flex-wrap gap-2">
            {allowedActions.map((action) => <button
              key={action}
              type="button"
              className="rounded-lg border border-line-active bg-raised px-3 py-2 text-sm font-medium hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-wait disabled:opacity-60"
              disabled={pendingAction !== null}
              aria-busy={pendingAction === action}
              onClick={() => onAction({
                assessmentId: assessment.assessmentId,
                assessmentVersion: assessment.assessmentVersion,
                action,
                ...(note.trim() ? { note: note.trim() } : {})
              })}
            >{pendingAction === action ? 'Mengirim…' : ACTION_LABELS[action]}</button>)}
          </div>
        </>}
      </section>
    </section>
  );
}
