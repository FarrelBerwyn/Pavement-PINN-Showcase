/**
 * Reviewer view of the normalized P1 assessment that the citizen saw (same assessment id), with its
 * preflight, the citizen confirmation binding, evidence and provider availability, and reviewer
 * actions. Actions are separate audit events: the assessment shown here never changes.
 */
import { useState } from 'react';
import type { P1Assessment, P1CheckResult, V5LocationIntegrityP1Record } from '../../domain/v5/locationIntegrityP1';
import { FusionReview } from './FusionReview';

export const P1_REVIEWER_ACTIONS = ['MARK_REVIEWED', 'REQUEST_CLARIFICATION', 'REQUEST_MORE_EVIDENCE', 'FLAG_POSSIBLE_FALSE_POSITIVE', 'ESCALATE', 'ADD_NOTE'] as const;
export type P1ReviewerAction = typeof P1_REVIEWER_ACTIONS[number];
const ACTION_LABEL: Record<string, string> = {
  MARK_REVIEWED: 'Tandai sudah ditinjau',
  REQUEST_CLARIFICATION: 'Minta klarifikasi',
  FLAG_POSSIBLE_FALSE_POSITIVE: 'Tandai kemungkinan false positive',
  ESCALATE: 'Eskalasi laporan',
  REQUEST_MORE_EVIDENCE: 'Minta bukti tambahan',
  ACCEPT_WITH_REVIEW: 'Lanjutkan dengan review',
  REQUIRE_ALTERNATIVE_VERIFICATION: 'Minta verifikasi alternatif',
  CLOSE: 'Tutup pemeriksaan',
  ADD_NOTE: 'Tambah catatan reviewer'
};
const NOTE_REQUIRED = new Set<string>(['REQUEST_CLARIFICATION', 'FLAG_POSSIBLE_FALSE_POSITIVE', 'ADD_NOTE']);

const STATUS_LABEL: Record<string, string> = {
  NORMAL: 'NORMAL · tidak ada anomali pada sinyal tersedia',
  LOW_QUALITY: 'LOW_QUALITY · kualitas sinyal terbatas (bukan risiko)',
  SUSPICIOUS: 'SUSPICIOUS · ada pola yang perlu diperiksa',
  MOCK_DETECTED: 'MOCK_DETECTED · indikator native terverifikasi',
  SIGNAL_UNAVAILABLE: 'SIGNAL_UNAVAILABLE · data tidak cukup'
};
const CHECK_LABEL: Record<P1CheckResult, string> = { INDICATOR: 'Indikator ditandai', NO_INDICATOR: 'Tidak ditandai', NOT_RUN: 'Tidak dapat dijalankan' };
const BINDING_LABEL: Record<string, string> = {
  BOUND: 'Terikat ke pemeriksaan sebelum kirim; data lokasi sama',
  BOUND_INPUT_CHANGED: 'Terikat, tetapi data lokasi berubah setelah konfirmasi',
  NOT_PROVIDED: 'Tidak ada pemeriksaan sebelum kirim (klien lama atau pemeriksaan gagal)',
  NOT_FOUND_OR_EXPIRED: 'Pemeriksaan yang dikonfirmasi tidak ditemukan atau kedaluwarsa',
  ALREADY_USED: 'Konfirmasi ini sudah dipakai untuk laporan lain',
  ACTOR_MISMATCH: 'Pemeriksaan dibuat oleh sesi lain',
  VERSION_MISMATCH: 'Versi pemeriksaan tidak cocok',
  SESSION_MISMATCH: 'Sesi pengambilan lokasi tidak cocok',
  BINDING_STORE_UNAVAILABLE: 'Penyimpanan pemeriksaan tidak tersedia saat laporan diterima'
};

type WorkflowRow = { kind: string; at: string; assessmentId?: string; assessmentVersion?: number; action?: string; note?: string; assessmentKind?: string };

function when(value: string | null | undefined): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Tidak tersedia';
  return `${new Date(value).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Jakarta' })} WIB`;
}
const pct = (bps: number | null) => bps === null ? 'Tidak tersedia (tidak ada indikator)' : `${Math.round(bps / 100)}%`;

function Field({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return <div className="min-w-0"><dt className="text-xs text-slate-400">{label}</dt><dd className="break-words text-sm font-semibold text-white" data-testid={testId}>{value}</dd></div>;
}

function AssessmentSummary({ a, testPrefix }: { a: P1Assessment; testPrefix: string }) {
  return <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
    <Field label="Integrity status" value={STATUS_LABEL[a.detectionStatus] ?? a.detectionStatus} testId={`${testPrefix}-status`} />
    <Field label="Risk level (provisional)" value={a.riskLevel} testId={`${testPrefix}-risk-level`} />
    <Field label="Anomaly / indicator points / raw shadow score" value={`${a.anomalyPoints ?? a.indicatorPoints} / ${a.indicatorPoints} / ${a.score} (maks ${a.maxScore}; peringatan ≥ ${a.policy.warnAt})`} testId={`${testPrefix}-score`} />
    <Field label="Confidence" value={pct(a.confidenceBps)} testId={`${testPrefix}-confidence`} />
    <Field label="Assessment ID" value={a.assessmentId} testId={`${testPrefix}-id`} />
    <Field label="Versi / tahap" value={`v${a.assessmentVersion} · ${a.stage}`} testId={`${testPrefix}-version`} />
    <Field label="Waktu assessment" value={when(a.assessedAt)} />
    <Field label="Engine / policy" value={`${a.engineVersion} · ${a.policy.version} (${a.policy.status})`} />
  </dl>;
}

export interface P1AssessmentReviewProps {
  record: V5LocationIntegrityP1Record | null | undefined;
  workflow: WorkflowRow[];
  busy: boolean;
  message: string;
  onAction: (request: { assessmentId: string; assessmentVersion: number; action: P1ReviewerAction; note: string }) => void;
}

export function P1AssessmentReview({ record, workflow, busy, message, onAction }: P1AssessmentReviewProps) {
  const [action, setAction] = useState<P1ReviewerAction>('MARK_REVIEWED');
  const [note, setNote] = useState('');
  if (!record) {
    return <section className="rounded-xl border border-slate-700 bg-[#202226] p-4" data-testid="p1-assessment-review" data-state="unavailable">
      <h4 className="font-bold text-white">Assessment P1 laporan</h4>
      <p className="mt-1 text-sm text-slate-300">Tidak tersedia: laporan ini dibuat sebelum assessment P1 ternormalisasi disimpan. Ketiadaan assessment bukan hasil bersih.</p>
    </section>;
  }
  const a = record.current;
  const actions = workflow.filter((w) => w.kind === 'REVIEWER_ACTION' && w.assessmentId === a.assessmentId);
  const noteMissing = NOTE_REQUIRED.has(action) && note.trim().length < 10;
  const history = [
    ...(record.preflight ? [{ at: record.preflight.assessedAt, title: `Pemeriksaan sebelum kirim v${record.preflight.assessmentVersion}`, detail: `${record.preflight.assessmentId} · ${record.preflight.detectionStatus}` }] : []),
    { at: record.confirmation.at, title: 'Konfirmasi lokasi oleh warga', detail: `Status yang dilihat warga: ${record.confirmation.acknowledgedStatus ?? 'tidak ada (tanpa pemeriksaan)'}` },
    { at: a.assessedAt, title: `Assessment saat laporan diterima v${a.assessmentVersion}`, detail: `${a.assessmentId} · ${a.detectionStatus}` },
    ...actions.map((w) => ({ at: w.at, title: `Tindakan reviewer: ${ACTION_LABEL[w.action ?? ''] ?? w.action}`, detail: w.note ? `Alasan: ${w.note}` : 'Tanpa catatan' }))
  ].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));

  return <section aria-labelledby="p1-review-title" className="min-w-0 space-y-5 rounded-xl border border-amber-300/30 bg-[#1d1f22] p-4 [overflow-wrap:anywhere]" data-testid="p1-assessment-review" data-state="available" data-status={a.detectionStatus} data-assessment-id={a.assessmentId}>
    <div>
      <h4 id="p1-review-title" className="text-base font-bold text-white">Assessment P1 laporan (sama dengan yang dilihat warga)</h4>
      <p className="text-sm text-slate-400">Hasil shadow engine yang tersimpan bersama laporan. Terpisah dari tingkat kerusakan, hasil AI, kondisi jalan dan status kasus.</p>
    </div>
    <AssessmentSummary a={a} testPrefix="p1" />

    <FusionReview record={record} />

    <section aria-label="Konfirmasi warga" className="rounded-lg border border-slate-700 p-3" data-testid="p1-confirmation" data-binding={record.binding.outcome}>
      <h5 className="font-semibold text-white">Konfirmasi warga dan pengikatan</h5>
      <dl className="mt-2 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <Field label="Pengikatan" value={BINDING_LABEL[record.binding.outcome] ?? record.binding.outcome} testId="p1-binding" />
        <Field label="Assessment yang dikonfirmasi" value={record.binding.preflightAssessmentId ?? 'Tidak ada'} />
        <Field label="Status yang dilihat warga" value={record.confirmation.acknowledgedStatus ?? 'Tidak ada'} testId="p1-acknowledged-status" />
        <Field label="Waktu konfirmasi" value={when(record.confirmation.at)} />
        <Field label="Perubahan lokasi setelah konfirmasi" value={record.binding.locationChangedM === null ? 'Tidak dapat dihitung' : `${record.binding.locationChangedM} m`} />
        <Field label="Status berubah saat diterima" value={record.binding.statusChangedAtSubmission === null ? 'Tidak dapat dibandingkan' : record.binding.statusChangedAtSubmission ? `Ya (sebelum kirim ${record.binding.preflightStatus})` : 'Tidak'} />
      </dl>
      <p className="mt-2 text-xs text-slate-400">Konfirmasi warga tidak menghapus atau mengubah assessment.</p>
    </section>

    {record.protocol && <section aria-label="Alur pengiriman" className="rounded-lg border border-slate-700 p-3" data-testid="p1-protocol" data-count={record.protocol.indicators.length}>
      <h5 className="font-semibold text-white">Alur pengiriman laporan</h5>
      <p className="text-xs text-slate-400">Membandingkan cara laporan tiba dengan alur aplikasi resmi. Bukan penilaian lokasi dan tidak ditampilkan ke warga.</p>
      {record.protocol.preflight && <p className="mt-2 text-sm text-slate-300" data-testid="p1-protocol-preflight">Pemeriksaan sebelum kirim: {record.protocol.preflight.attempts} dijalankan, {record.protocol.preflight.refused} ditolak karena batas, {record.protocol.preflight.distinctInputs} input lokasi berbeda · status: {record.protocol.preflight.statuses.join(' → ') || 'tidak ada'}</p>}
      {record.protocol.indicators.length ? <ul className="mt-2 space-y-2">
        {record.protocol.indicators.map((i) => <li key={i.code} className="rounded-lg border border-slate-700 p-3 text-sm" data-protocol={i.code}>
          <p className="font-semibold text-white">{i.code} <span className="text-xs font-normal text-slate-400">· confidence {Math.round(i.confidenceBps / 100)}%</span></p>
          <p className="mt-1 text-slate-200">{i.basis}</p>
          <p className="mt-1 text-xs text-slate-400">Batas: {i.limitation}</p>
        </li>)}
      </ul> : <p className="mt-2 text-sm text-slate-300">Tidak ada penyimpangan dari alur resmi yang tercatat.</p>}
    </section>}

    <section aria-label="Hasil pemeriksaan">
      <h5 className="mb-2 font-semibold text-white">Hasil pemeriksaan</h5>
      <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" data-testid="p1-checks">
        <Field label="Konsistensi sampel GPS" value={CHECK_LABEL[a.checks.sampleConsistency]} />
        <Field label="Impossible travel" value={CHECK_LABEL[a.checks.impossibleTravel]} testId="p1-check-travel" />
        <Field label="Pola sinyal sintetis" value={CHECK_LABEL[a.checks.syntheticPattern]} />
        <Field label="Kesegaran waktu" value={CHECK_LABEL[a.checks.timeFreshness]} />
        <Field label="Kedekatan ke jalan" value={CHECK_LABEL[a.checks.roadProximity]} />
        <Field label="Perbandingan EXIF" value={a.evidence.photoExif === 'COMPARED' ? CHECK_LABEL[a.checks.exifComparison] : a.evidence.photoExif === 'NOT_PRESENT' ? 'Foto tidak memuat GPS EXIF (bukan indikasi)' : a.evidence.photoExif === 'NOT_CHECKED_BEFORE_UPLOAD' ? 'Belum diperiksa (foto belum diunggah)' : 'Foto asli tidak dapat dibaca'} />
      </dl>
    </section>

    <section aria-label="Alasan" data-testid="p1-reasons">
      <h5 className="mb-2 font-semibold text-white">Kode alasan dan penjelasan</h5>
      {a.reasons.length ? <ul className="space-y-2">
        {a.reasons.map((r) => <li key={r.code} className="rounded-lg border border-slate-700 p-3 text-sm" data-reason={r.code}>
          <p className="font-semibold text-white">{r.code} <span className="text-xs font-normal text-slate-400">· {r.category} · {r.source} · kontribusi {r.points} · confidence {Math.round(r.confidenceBps / 100)}%</span></p>
          <p className="mt-1 text-slate-200">{r.basis}</p>
          <p className="mt-1 text-xs text-slate-400">Batas: {r.limitation}</p>
        </li>)}
      </ul> : <p className="text-sm text-slate-300">Tidak ada kode alasan. Ini tidak berarti lokasi telah diverifikasi.</p>}
      {a.weakIndicatorCount > 0 && <p className="mt-2 text-xs text-slate-400">{a.weakIndicatorCount} indikator lemah di bawah ambang peringatan warga (≥ {a.policy.warnAt} poin); tetap ditampilkan untuk reviewer.</p>}
      <p className="mt-2 text-xs text-slate-400">{a.confidenceBasis}</p>
    </section>

    <section aria-label="Sumber bukti dan provider">
      <h5 className="mb-2 font-semibold text-white">Sumber bukti dan ketersediaan provider</h5>
      <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="p1-providers">
        <Field label="Sumber lokasi" value={`${a.evidence.locationSource} · browser geolocation ${a.providers.browserGeolocation}`} />
        <Field label="Sampel GPS" value={`${a.evidence.gpsSamples.status} · ${a.evidence.gpsSamples.count} titik`} />
        <Field label="Waktu tangkapan" value={a.evidence.captureTime} />
        <Field label="Riwayat pelapor (pseudonim)" value={`${a.evidence.reporterHistory.status} · ${a.evidence.reporterHistory.count}`} />
        <Field label="Registry jalan" value={a.evidence.roadRegistry} />
        <Field label="Fingerprint" value={a.providers.fingerprint} testId="p1-provider-fingerprint" />
        <Field label="Android native (isMock)" value={a.providers.androidNative} testId="p1-provider-native" />
        <Field label="Play Integrity / raw GNSS" value={`${a.providers.playIntegrity} / ${a.providers.rawGnss}`} />
      </dl>
      <p className="mt-2 text-sm text-slate-300" data-testid="p1-missing-signals">Sinyal tidak tersedia: {a.missingSignals.join(', ') || 'tidak ada'}</p>
    </section>

    <section aria-label="Batas assessment">
      <h5 className="mb-1 font-semibold text-white">Batas assessment</h5>
      <ul className="list-inside list-disc text-sm text-slate-300">{a.limitations.map((l) => <li key={l}>{l}</li>)}</ul>
    </section>

    {record.preflight && <details className="rounded-lg border border-slate-700 p-3" data-testid="p1-preflight">
      <summary className="cursor-pointer font-semibold text-white">Pemeriksaan sebelum kirim yang dilihat warga</summary>
      <div className="mt-3"><AssessmentSummary a={record.preflight} testPrefix="p1-preflight" /></div>
      <p className="mt-2 text-sm text-slate-300">Alasan: {record.preflight.reasons.map((r) => r.code).join(', ') || 'tidak ada'}</p>
    </details>}

    <section aria-label="Riwayat assessment">
      <h5 className="mb-2 font-semibold text-white">Riwayat assessment</h5>
      <ol className="space-y-1 text-sm" data-testid="p1-history">
        {history.map((h, i) => <li key={`${h.at}-${i}`} className="border-l-2 border-amber-300/50 pl-3"><span className="font-semibold text-white">{h.title}</span> <span className="text-xs text-slate-400">· {when(h.at)}</span><br /><span className="break-words text-slate-300">{h.detail}</span></li>)}
      </ol>
    </section>

    <section aria-label="Tindakan reviewer P1" className="rounded-lg border border-amber-300/30 p-3" data-testid="p1-reviewer-actions">
      <h5 className="font-semibold text-white">Tindakan reviewer</h5>
      <p className="text-sm text-slate-400">Dicatat sebagai event audit terpisah, terikat ke {a.assessmentId} v{a.assessmentVersion}. Assessment asli tidak berubah dan laporan tidak ditolak otomatis.</p>
      <label className="mt-2 block text-sm">Tindakan
        <select data-testid="p1-action" value={action} onChange={(e) => setAction(e.target.value as P1ReviewerAction)} className="mt-1 w-full rounded-lg border border-slate-600 bg-[#202226] p-3 sm:w-auto sm:min-w-64">
          {P1_REVIEWER_ACTIONS.map((value) => <option key={value} value={value}>{ACTION_LABEL[value]}</option>)}
        </select>
      </label>
      <label className="mt-2 block text-sm">Alasan reviewer{NOTE_REQUIRED.has(action) ? ' (wajib, min. 10 karakter)' : ' (opsional)'}
        <textarea data-testid="p1-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 block min-h-20 w-full rounded-lg border border-slate-600 bg-[#202226] p-3" />
      </label>
      <button type="button" data-testid="p1-action-submit" disabled={busy || noteMissing} onClick={() => { onAction({ assessmentId: a.assessmentId, assessmentVersion: a.assessmentVersion, action, note: note.trim() }); }} className="mt-2 min-h-11 rounded-lg bg-amber-400 px-4 py-2 font-semibold text-slate-950 disabled:opacity-60">{busy ? 'Menyimpan…' : 'Catat keputusan reviewer'}</button>
      {message && <p role="status" className="mt-2 text-sm" data-testid="p1-action-message">{message}</p>}
    </section>
  </section>;
}
